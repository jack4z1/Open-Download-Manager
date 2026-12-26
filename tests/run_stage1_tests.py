"""Stage 1 real-browser verification for Open Download Manager."""
import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import quote
from aiohttp import web, ClientSession

sys.path.insert(0, str(Path(__file__).parent))
from test_server import make_app, JPG_1X1, WEBP_1X1
from run_chrome_tests import CDPClient, wait_for_targets, find_sw_target, wait_for_item_terminal

EXT_DIR = r"H:\Projects\Open Download Manager\extension"
CHROME_EXE = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
FIREFOX_EXE = r"C:\Program Files\Mozilla Firefox\firefox.exe"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def run_chrome_stage1(base_url):
    cdp_port = free_port()
    tmp_root = tempfile.mkdtemp(prefix="odm_s1_chrome_")
    profile_dir = os.path.join(tmp_root, "profile")
    dl_dir = os.path.join(tmp_root, "downloads")
    os.makedirs(os.path.join(profile_dir, "Default"), exist_ok=True)
    os.makedirs(dl_dir, exist_ok=True)

    prefs = {
        "download": {
            "default_directory": dl_dir,
            "prompt_for_download": False,
            "directory_upgrade": True,
        },
        "safebrowsing": {"enabled": True},
    }
    with open(os.path.join(profile_dir, "Default", "Preferences"), "w", encoding="utf-8") as f:
        json.dump(prefs, f)

    proc = subprocess.Popen(
        [
            CHROME_EXE,
            f"--user-data-dir={profile_dir}",
            f"--remote-debugging-port={cdp_port}",
            "--enable-unsafe-extension-debugging",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-popup-blocking",
            "--headless=new",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    results = []

    def record(name, passed, detail):
        results.append({"browser": "chrome159", "name": name, "passed": bool(passed), "detail": detail})
        print(f"[{'PASS' if passed else 'FAIL'}] [Chrome] {name}: {detail}")

    try:
        await wait_for_targets(cdp_port)
        async with ClientSession() as session:
            async with session.get(f"http://127.0.0.1:{cdp_port}/json/version") as resp:
                ver = await resp.json()
        browser_cdp = CDPClient(ver["webSocketDebuggerUrl"])
        await browser_cdp.connect()
        load_res = await browser_cdp.call("Extensions.loadUnpacked", {"path": EXT_DIR})
        ext_id = load_res["id"]
        await browser_cdp.close()

        sw_target = await find_sw_target(cdp_port, ext_id)
        sw = CDPClient(sw_target["webSocketDebuggerUrl"])
        await sw.connect()
        await sw.call("Runtime.enable")
        await asyncio.sleep(0.5)

        await sw.eval_js(
            """(async () => {
                await saveSettings({ subfolder: "s1", strictScan: true, maxConcurrent: 3, skipDuplicates: true });
                await api.storage.local.set({ history: [], downloadMap: {} });
                return true;
            })()"""
        )
        test_dl_dir = os.path.join(dl_dir, "s1")

        # S1 #6: isFirefox must be FALSE in Chrome 159 even if globalThis.browser exists
        ff_flag = await sw.eval_js("({ isFirefox, hasBrowser: typeof globalThis.browser !== 'undefined', scheme: api.runtime.getURL('') })")
        record(
            "S1 #6: isFirefox false in Chrome 159",
            ff_flag["isFirefox"] is False and ff_flag["scheme"].startswith("chrome-extension://"),
            f"{ff_flag}",
        )

        # S1 #1: Content-Type swap between pre-check (PNG) and actual download (.pdf, .html, .apk)
        for endpoint, bad_ext in [
            ("/ct-swap-pdf.png", "pdf"),
            ("/ct-swap-html.png", "html"),
            ("/ct-swap-apk.png", "apk"),
        ]:
            res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + endpoint)})")
            item = await wait_for_item_terminal(sw, res["id"])
            dl_rec = await sw.eval_js(
                f"(async () => (await api.downloads.search({{ id: {json.dumps(item.get('downloadId'))} }}))[0] || null)()"
            )
            saved_path = dl_rec.get("filename", "") if dl_rec else ""
            still_on_disk = bool(saved_path and os.path.exists(saved_path))
            disk_files_with_ext = [
                f for f in (os.listdir(test_dl_dir) if os.path.isdir(test_dl_dir) else [])
                if f.lower().endswith(f".{bad_ext}")
            ]
            # Wait briefly in case browser finishes unlinking
            if still_on_disk:
                await asyncio.sleep(0.3)
                still_on_disk = os.path.exists(saved_path)
            record(
                f"S1 #1: Content-Type swap to .{bad_ext} removed & blocked",
                item["status"] == "blocked" and not still_on_disk and len(disk_files_with_ext) == 0,
                f"status={item['status']}, saved={os.path.basename(saved_path)}, still_on_disk={still_on_disk}, reason={item.get('reason','')}",
            )

        # S1 #1 (allowed mismatch): WEBP served as .jpg with Content-Type: image/jpeg -> kept & UI shows real saved name!
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/fake-jpg.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        dl_rec = await sw.eval_js(
            f"(async () => (await api.downloads.search({{ id: {json.dumps(item.get('downloadId'))} }}))[0] || null)()"
        )
        saved_path = dl_rec.get("filename", "") if dl_rec else ""
        saved_base = os.path.basename(saved_path)
        exists = bool(saved_path and os.path.exists(saved_path))
        record(
            "S1 #1: Allowed extension swap (.webp -> .jpg) kept & real name shown",
            item["status"] == "complete" and exists and item["filename"] == saved_base and saved_base.endswith(".jpg"),
            f"status={item['status']}, ui_filename={item['filename']}, disk_filename={saved_base}, exists={exists}, reason={item.get('reason','')}",
        )

        # S1 #2: Retry & duplicate check on URL > 2048 chars
        long_pad = "a" * 2300
        long_url = f"{base_url}/long-image.jpg?pad={long_pad}"
        long_res = await sw.eval_js(
            f"""(async () => {{
                const url = {json.dumps(long_url)};
                const first = await handleDownloadRequest(url);
                // Duplicate check while active/waiting or right after start
                const slowLongUrl = {json.dumps(base_url + '/slow.jpg?pad=' + long_pad)};
                const p1 = handleDownloadRequest(slowLongUrl);
                await new Promise(r => setTimeout(r, 250));
                const dup = await handleDownloadRequest(slowLongUrl);
                await cancelItem({{ itemId: dup.id }});
                await p1;

                // Retry the >2048 char URL (should succeed using fullUrl, NOT truncated url!)
                const stored = (await getHistory()).find(x => x.id === first.id);
                const retryRes = await handleMessage({{ type: 'retry', itemId: first.id }});
                return {{
                    urlLen: url.length,
                    displayTruncated: stored ? (stored.url.length < url.length && stored.url.endsWith('…')) : false,
                    fullUrlKept: stored ? stored.fullUrl === url : false,
                    dupSkipped: dup.duplicate === true,
                    retryOk: retryRes.ok,
                    retryId: retryRes.id
                }};
            }})()"""
        )
        retried_item = await wait_for_item_terminal(sw, long_res["retryId"])
        record(
            "S1 #2: URL > 2048 chars duplicate check & Retry succeed",
            long_res["urlLen"] > 2048
            and long_res["displayTruncated"]
            and long_res["fullUrlKept"]
            and long_res["dupSkipped"]
            and long_res["retryOk"]
            and retried_item["status"] == "complete",
            f"{long_res}, retried_status={retried_item['status']}",
        )

        # S1 #3: Family emoji & middle dot ALLOWED; RTLO, ZWSP, joiner-split .exe BLOCKED
        family_emoji = "\U0001F468\u200D\U0001F469\u200D\U0001F467"
        res_emoji = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/' + quote(family_emoji + '.jpg'))})")
        item_emoji = await wait_for_item_terminal(sw, res_emoji["id"])
        emoji_path = os.path.join(test_dl_dir, item_emoji.get("filename", ""))
        record(
            "S1 #3: Family emoji filename allowed & saved on disk",
            item_emoji["status"] == "complete" and os.path.exists(emoji_path),
            f"status={item_emoji['status']}, filename={item_emoji.get('filename','')}, exists={os.path.exists(emoji_path)}, reason={item_emoji.get('reason','')}",
        )

        res_cdot = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/' + quote('col·lecció.jpg'))})")
        item_cdot = await wait_for_item_terminal(sw, res_cdot["id"])
        cdot_path = os.path.join(test_dl_dir, item_cdot.get("filename", ""))
        record(
            "S1 #3: col·lecció.jpg allowed & saved on disk",
            item_cdot["status"] == "complete" and os.path.exists(cdot_path),
            f"status={item_cdot['status']}, filename={item_cdot.get('filename','')}, exists={os.path.exists(cdot_path)}",
        )

        # Joiner trying to disguise .exe.jpg MUST STILL BE BLOCKED
        res_jexe = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/' + quote('photo.e\u200Dxe.jpg'))})")
        item_jexe = await wait_for_item_terminal(sw, res_jexe["id"])
        record(
            "S1 #3: Joiner-split photo.e\\u200Dxe.jpg still blocked",
            item_jexe["status"] == "blocked",
            f"status={item_jexe['status']}, reason={item_jexe.get('reason','')}",
        )

        # S1 #4: /render.jsp and /render.asp returning real JPEG allowed
        res_jsp = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/render.jsp')})")
        item_jsp = await wait_for_item_terminal(sw, res_jsp["id"])
        jsp_path = os.path.join(test_dl_dir, item_jsp.get("filename", ""))
        res_asp = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/render.asp')})")
        item_asp = await wait_for_item_terminal(sw, res_asp["id"])
        asp_path = os.path.join(test_dl_dir, item_asp.get("filename", ""))
        record(
            "S1 #4: /render.jsp and /render.asp returning JPEG allowed",
            item_jsp["status"] == "complete"
            and item_jsp["filename"].endswith(".jpg")
            and os.path.exists(jsp_path)
            and item_asp["status"] == "complete"
            and item_asp["filename"].endswith(".jpg")
            and os.path.exists(asp_path),
            f"jsp={item_jsp['status']}/{item_jsp['filename']}/{os.path.exists(jsp_path)}, asp={item_asp['status']}/{item_asp['filename']}/{os.path.exists(asp_path)}",
        )

        # S1 #5: sanitizeSubfolder removes ALL hidden characters, not just the first
        sub_res = await sw.eval_js(
            "sanitizeSubfolder('\\u200Bmy\\u202Efolder\\uFEFF/\\u200Bsub\\u2066dir\\u2069')"
        )
        record(
            "S1 #5: sanitizeSubfolder strips ALL hidden chars",
            sub_res == "myfolder/subdir",
            f"result={sub_res!r}",
        )

        await sw.close()
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except Exception: proc.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)
    return results


async def run_firefox_stage1():
    from run_firefox_tests import write_rdp, read_rdp, find_extension_console, eval_ff_promise
    rdp_port = free_port()
    tmp_root = tempfile.mkdtemp(prefix="odm_s1_ff_")
    profile_dir = os.path.join(tmp_root, "profile")
    os.makedirs(profile_dir, exist_ok=True)
    with open(os.path.join(profile_dir, "user.js"), "w", encoding="utf-8") as f:
        f.write(
            'user_pref("devtools.debugger.remote-enabled", true);\n'
            'user_pref("devtools.debugger.prompt-connection", false);\n'
            'user_pref("devtools.chrome.enabled", true);\n'
            'user_pref("xpinstall.signatures.required", false);\n'
        )
    proc = subprocess.Popen(
        [FIREFOX_EXE, "-headless", "-no-remote", "-profile", profile_dir, "-start-debugger-server", str(rdp_port), "about:blank"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    results = []
    try:
        sock = None
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                sock = socket.create_connection(("127.0.0.1", rdp_port), timeout=2)
                break
            except OSError:
                await asyncio.sleep(0.3)
        sock.settimeout(25)
        read_rdp(sock)
        write_rdp(sock, {"to": "root", "type": "getRoot"})
        root = read_rdp(sock)
        write_rdp(sock, {"to": root["addonsActor"], "type": "installTemporaryAddon", "addonPath": EXT_DIR})
        install_res = read_rdp(sock)
        addon_id = install_res["addon"]["id"]
        await asyncio.sleep(1.8)
        write_rdp(sock, {"to": "root", "type": "listAddons"})
        addons = read_rdp(sock)
        desc = next(a for a in addons["addons"] if a["id"] == addon_id)
        console_actor, note = await asyncio.to_thread(find_extension_console, sock, desc["actor"], addon_id)
        info = json.loads(await asyncio.to_thread(
            eval_ff_promise, sock, console_actor,
            "JSON.stringify({ isFirefox, scheme: api.runtime.getURL('') })"
        ))
        ok = info["isFirefox"] is True and info["scheme"].startswith("moz-extension://")
        results.append({"browser": "firefox162", "name": "S1 #6: isFirefox true in Firefox 162", "passed": ok, "detail": str(info)})
        print(f"[{'PASS' if ok else 'FAIL'}] [Firefox] S1 #6: isFirefox true in Firefox 162: {info}")
        sock.close()
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except Exception: proc.kill()
        shutil.rmtree(tmp_root, ignore_errors=True)
    return results


async def main():
    srv_port = free_port()
    base_url = f"http://127.0.0.1:{srv_port}"
    app = make_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", srv_port)
    await site.start()
    try:
        r_chrome = await run_chrome_stage1(base_url)
        r_ff = await run_firefox_stage1()
        all_res = r_chrome + r_ff
    finally:
        await runner.cleanup()

    passed = sum(1 for r in all_res if r["passed"])
    print(f"\nSTAGE 1 SUMMARY: {passed}/{len(all_res)} passed")
    (Path(__file__).parent / "stage1_results.json").write_text(json.dumps(all_res, indent=2), encoding="utf-8")
    return 0 if passed == len(all_res) else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
