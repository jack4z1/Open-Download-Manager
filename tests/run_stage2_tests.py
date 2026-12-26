"""Stage 2 real-browser verification (Upgrades A, B, C) for Open Download Manager."""
import asyncio
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path
from aiohttp import web, ClientSession

sys.path.insert(0, str(Path(__file__).parent))
from test_server import make_app, GIF_1X1, PNG_1X1, JPG_1X1, MP4_STUB
from run_chrome_tests import CDPClient, wait_for_targets, find_sw_target, wait_for_item_terminal

EXT_DIR = r"H:\Projects\Open Download Manager\extension"
CHROME_EXE = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def match_pattern(pattern, url):
    """Exact Chrome match pattern evaluator for verifying targetUrlPatterns."""
    m = re.match(r"^(\*|https?|file|ftp)://(\*|\*\.[^/]+|[^/]+)(/.*)$", pattern)
    if not m:
        return False
    scheme_p, host_p, path_p = m.groups()
    try:
        from urllib.parse import urlsplit
        parts = urlsplit(url)
    except Exception:
        return False
    if scheme_p == "*":
        if parts.scheme not in ("http", "https"):
            return False
    elif parts.scheme != scheme_p:
        return False
    if host_p != "*":
        if host_p.startswith("*."):
            suffix = host_p[2:]
            if parts.hostname != suffix and not (parts.hostname or "").endswith("." + suffix):
                return False
        elif parts.hostname != host_p:
            return False
    full_path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
    regex = "^" + re.escape(path_p).replace(r"\*", ".*") + "$"
    return bool(re.match(regex, full_path))


async def main():
    srv_port = free_port()
    cdp_port = free_port()
    base_url = f"http://127.0.0.1:{srv_port}"

    app = make_app()
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", srv_port).start()

    tmp_root = tempfile.mkdtemp(prefix="odm_s2_chrome_")
    profile_dir = os.path.join(tmp_root, "profile")
    dl_dir = os.path.join(tmp_root, "downloads")
    os.makedirs(os.path.join(profile_dir, "Default"), exist_ok=True)
    os.makedirs(dl_dir, exist_ok=True)
    with open(os.path.join(profile_dir, "Default", "Preferences"), "w", encoding="utf-8") as f:
        json.dump(
            {
                "download": {
                    "default_directory": dl_dir,
                    "prompt_for_download": False,
                    "directory_upgrade": True,
                }
            },
            f,
        )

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
        results.append({"name": name, "passed": bool(passed), "detail": detail})
        print(f"[{'PASS' if passed else 'FAIL'}] {name}: {detail}")

    try:
        await wait_for_targets(cdp_port)
        async with ClientSession() as session:
            ver = await (await session.get(f"http://127.0.0.1:{cdp_port}/json/version")).json()
        b = CDPClient(ver["webSocketDebuggerUrl"])
        await b.connect()
        ext_id = (await b.call("Extensions.loadUnpacked", {"path": EXT_DIR}))["id"]
        await b.close()

        sw = CDPClient((await find_sw_target(cdp_port, ext_id))["webSocketDebuggerUrl"])
        await sw.connect()
        await sw.call("Runtime.enable")
        await asyncio.sleep(0.5)

        async with ClientSession() as session:
            popup_target = await (await session.put(f"http://127.0.0.1:{cdp_port}/json/new?chrome-extension://{ext_id}/popup.html")).json()
            dash_target = await (await session.put(f"http://127.0.0.1:{cdp_port}/json/new?chrome-extension://{ext_id}/dashboard.html")).json()

        popup = CDPClient(popup_target["webSocketDebuggerUrl"])
        await popup.connect()
        await popup.call("Runtime.enable")
        dash = CDPClient(dash_target["webSocketDebuggerUrl"])
        await dash.connect()
        await dash.call("Runtime.enable")
        await asyncio.sleep(0.5)

        # ---------- UPGRADE A: Threat list warning banner ----------
        async def check_banner(label, meta_obj, expect_hidden, expect_substr=""):
            await sw.eval_js(
                f"(async () => {{ await api.storage.local.set({{ tifMeta: {json.dumps(meta_obj)} }}); broadcast({{ type: 'state-updated' }}); }})()"
            )
            await asyncio.sleep(0.35)
            p_info = await popup.eval_js(
                """(() => {
                    const b = document.getElementById('tifWarningBanner');
                    return { hidden: b.hidden, text: document.getElementById('tifWarningText').textContent, hasBtn: Boolean(document.getElementById('tifWarningBtn')) };
                })()"""
            )
            d_info = await dash.eval_js(
                """(() => {
                    const b = document.getElementById('tifWarningBanner');
                    return { hidden: b.hidden, text: document.getElementById('tifWarningText').textContent, hasBtn: Boolean(document.getElementById('tifWarningBtn')) };
                })()"""
            )
            ok = (
                p_info["hidden"] is expect_hidden
                and d_info["hidden"] is expect_hidden
                and p_info["hasBtn"]
                and d_info["hasBtn"]
                and (not expect_substr or expect_substr in p_info["text"].lower())
            )
            record(f"Upgrade A: Banner ({label})", ok, f"popup={p_info}, dash={d_info}")

        now_ms = int((await sw.eval_js("Date.now()")))
        await check_banner("empty list", {"count": 0, "updatedAt": None, "status": "idle", "error": ""}, False, "empty")
        await check_banner("4 days old", {"count": 25000, "updatedAt": now_ms - 4 * 86400 * 1000, "status": "ready", "error": ""}, False, "4d old")
        await check_banner("fresh (1h old)", {"count": 25000, "updatedAt": now_ms - 3600 * 1000, "status": "ready", "error": ""}, True)

        # ---------- UPGRADE B: Per-type subfolders (default OFF, Images/GIFs/Videos by detected type) ----------
        default_per_type = await sw.eval_js("(async () => { await api.storage.local.remove('settings'); return (await getSettings()).perTypeSubfolders; })()")
        record("Upgrade B: perTypeSubfolders defaults to OFF", default_per_type is False, f"default={default_per_type}")

        await sw.eval_js(
            """(async () => {
                await saveSettings({ subfolder: "s2", strictScan: true, maxConcurrent: 3, skipDuplicates: true, perTypeSubfolders: true });
                await api.storage.local.set({ history: [], downloadMap: {} });
                return true;
            })()"""
        )

        # Check JPG -> s2/Images/normal.jpg, GIF -> s2/GIFs/sample.gif, MP4 -> s2/Videos/sample.mp4,
        # /image.php?id=1 (PNG) -> s2/Images/*.png, /misleading-gif.jpg (GIF bytes) -> s2/GIFs/*.gif
        per_type_cases = [
            ("/normal.jpg", "Images", ".jpg"),
            ("/sample.gif", "GIFs", ".gif"),
            ("/sample.mp4", "Videos", ".mp4"),
            ("/image.php?id=1", "Images", ".png"),
            ("/misleading-gif.jpg", "GIFs", ".gif"),
        ]
        all_per_type_ok = True
        details = []
        for path, expected_dir, expected_ext in per_type_cases:
            res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + path)})")
            item = await wait_for_item_terminal(sw, res["id"])
            dl_rec = await sw.eval_js(
                f"(async () => (await api.downloads.search({{ id: {json.dumps(item.get('downloadId'))} }}))[0] || null)()"
            )
            disk_path = dl_rec.get("filename", "") if dl_rec else ""
            expected_folder = os.path.join(dl_dir, "s2", expected_dir)
            in_right_dir = os.path.normcase(os.path.dirname(disk_path)) == os.path.normcase(expected_folder)
            exists = bool(disk_path and os.path.exists(disk_path))
            ok = item["status"] == "complete" and in_right_dir and exists and disk_path.lower().endswith(expected_ext)
            if not ok:
                all_per_type_ok = False
            details.append(f"{path}->{expected_dir}/{os.path.basename(disk_path)}(exists={exists},ok={ok})")
        record(
            "Upgrade B: Files sorted into Images/, GIFs/, Videos/ by detected type",
            all_per_type_ok,
            "; ".join(details),
        )

        # ---------- UPGRADE C: Separate media-link context menu item ----------
        menu_cfg = await sw.eval_js(
            """(async () => {
                const origCreate = chrome.contextMenus.create.bind(chrome.contextMenus);
                const created = [];
                chrome.contextMenus.create = (props, cb) => {
                    created.push(props);
                    return origCreate(props, cb);
                };
                try {
                    await registerContextMenu();
                } finally {
                    chrome.contextMenus.create = origCreate;
                }
                return created;
            })()"""
        )
        media_item = next((m for m in menu_cfg if m.get("id") == "odm-download-media"), None)
        link_item = next((m for m in menu_cfg if m.get("id") == "odm-download-media-link"), None)
        patterns = link_item.get("targetUrlPatterns", []) if link_item else []

        menu_ok = (
            media_item is not None
            and media_item.get("contexts") == ["image", "video"]
            and "targetUrlPatterns" not in media_item
            and media_item.get("title") == 'Download with "Open Download Manager"'
            and link_item is not None
            and link_item.get("contexts") == ["link"]
            and len(patterns) > 0
            and any(match_pattern(p, f"{base_url}/linked-full.png") for p in patterns)
            and any(match_pattern(p, f"{base_url}/photo.JPG?size=full") for p in patterns)
            and any(match_pattern(p, f"{base_url}/clip.mp4") for p in patterns)
            and not any(match_pattern(p, f"{base_url}/page.html") for p in patterns)
            and not any(match_pattern(p, f"{base_url}/image.php?id=1") for p in patterns)
        )
        record(
            "Upgrade C: Separate link menu item with targetUrlPatterns (image/video unchanged)",
            menu_ok,
            f"media_has_patterns={'targetUrlPatterns' in (media_item or {})}, link_pattern_count={len(patterns)}",
        )

        # Load real HTML page containing an image wrapped in a link + /image.php image
        async with ClientSession() as session:
            page_target = await (await session.put(f"http://127.0.0.1:{cdp_port}/json/new?{base_url}/test-page")).json()
        page = CDPClient(page_target["webSocketDebuggerUrl"])
        await page.connect()
        await asyncio.sleep(0.4)
        dom_check = await page.eval_js(
            """(() => ({
                imgHref: document.getElementById('imglink').href,
                imgSrc: document.querySelector('#imglink img').src,
                phpSrc: document.getElementById('phpimg').src
            }))()"""
        )
        await page.close()

        # Click LINK menu item on the image-that-is-also-a-link -> must download linked-full.png (NOT thumb.jpg!)
        res_link = await sw.eval_js(
            f"handleContextMenuClick({{ menuItemId: 'odm-download-media-link', linkUrl: {json.dumps(dom_check['imgHref'])}, srcUrl: {json.dumps(dom_check['imgSrc'])}, pageUrl: {json.dumps(base_url + '/test-page')} }}, {{ url: {json.dumps(base_url + '/test-page')} }})"
        )
        item_link = await wait_for_item_terminal(sw, res_link["id"])
        dl_link = await sw.eval_js(
            f"(async () => (await api.downloads.search({{ id: {json.dumps(item_link.get('downloadId'))} }}))[0] || null)()"
        )
        link_disk = dl_link.get("filename", "") if dl_link else ""
        link_ok = (
            item_link["status"] == "complete"
            and os.path.basename(link_disk) == "linked-full.png"
            and os.path.exists(link_disk)
            and open(link_disk, "rb").read(8) == PNG_1X1[:8]
        )

        # Click IMAGE menu item on /image.php?id=1 -> must still work!
        res_php = await sw.eval_js(
            f"handleContextMenuClick({{ menuItemId: 'odm-download-media', srcUrl: {json.dumps(dom_check['phpSrc'])}, pageUrl: {json.dumps(base_url + '/test-page')} }}, {{ url: {json.dumps(base_url + '/test-page')} }})"
        )
        item_php = await wait_for_item_terminal(sw, res_php["id"])
        php_ok = item_php["status"] == "complete" and item_php["filename"].endswith(".png")

        # Click LINK menu item on photo.exe.jpg -> all same safety checks block it!
        res_bad = await sw.eval_js(
            f"handleContextMenuClick({{ menuItemId: 'odm-download-media-link', linkUrl: {json.dumps(base_url + '/photo.exe.jpg')}, pageUrl: {json.dumps(base_url + '/test-page')} }}, {{ url: {json.dumps(base_url + '/test-page')} }})"
        )
        item_bad = await wait_for_item_terminal(sw, res_bad["id"])
        bad_ok = item_bad["status"] == "blocked" and "double extension" in item_bad.get("reason", "").lower()

        record(
            "Upgrade C: Image-that-is-a-link downloads link URL; /image.php still works; unsafe link blocked",
            link_ok and php_ok and bad_ok,
            f"link={os.path.basename(link_disk)}/{link_ok}, php={item_php['filename']}/{php_ok}, bad_link={item_bad['status']}/{bad_ok}",
        )

        popup_errs = [e for e in popup.events if e.get("method") == "Runtime.exceptionThrown"]
        dash_errs = [e for e in dash.events if e.get("method") == "Runtime.exceptionThrown"]
        record(
            "Upgrade UI: Popup & Dashboard zero JS exceptions",
            len(popup_errs) == 0 and len(dash_errs) == 0,
            f"popup_exceptions={len(popup_errs)}, dash_exceptions={len(dash_errs)}",
        )

        await popup.close()
        await dash.close()
        await sw.close()
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except Exception: proc.kill()
        await runner.cleanup()
        shutil.rmtree(tmp_root, ignore_errors=True)

    passed = sum(1 for r in results if r["passed"])
    print(f"\nSTAGE 2 SUMMARY: {passed}/{len(results)} passed")
    (Path(__file__).parent / "stage2_results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
