"""End-to-end Firefox test runner for Open Download Manager via Firefox RDP."""
import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from aiohttp import web

sys.path.insert(0, str(Path(__file__).parent))
from test_server import make_app, PNG_1X1

EXT_DIR = r"H:\Projects\Open Download Manager\extension"
FIREFOX_EXE = r"C:\Program Files\Mozilla Firefox\firefox.exe"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def write_rdp(sock, obj):
    raw = json.dumps(obj).encode("utf-8")
    sock.sendall(f"{len(raw)}:".encode("ascii") + raw)


def read_rdp(sock):
    buf = b""
    while b":" not in buf:
        ch = sock.recv(1)
        if not ch:
            raise ConnectionError("RDP closed")
        buf += ch
    length = int(buf.split(b":", 1)[0])
    data = b""
    while len(data) < length:
        ch = sock.recv(length - len(data))
        if not ch:
            raise ConnectionError("RDP closed reading body")
        data += ch
    return json.loads(data.decode("utf-8"))


def find_extension_console(sock, addon_desc_actor, addon_id):
    """Use Firefox watcher protocol to obtain the extension background page consoleActor."""
    write_rdp(sock, {"to": addon_desc_actor, "type": "getWatcher", "isServerTargetSwitchingEnabled": True})
    watcher_res = read_rdp(sock)
    watcher_actor = watcher_res.get("actor")
    if not watcher_actor:
        return None, f"No watcher actor: {watcher_res}"

    write_rdp(sock, {"to": watcher_actor, "type": "watchTargets", "targetType": "frame"})
    # Drain messages looking for target-available-form belonging to our extension
    deadline = time.time() + 10
    sock.settimeout(1.5)
    found = None
    seen = []
    while time.time() < deadline:
        try:
            msg = read_rdp(sock)
        except socket.timeout:
            if found:
                break
            continue
        mtype = msg.get("type", "")
        if mtype == "target-available-form":
            target = msg.get("target", {})
            seen.append(target.get("url", ""))
            url = target.get("url", "")
            if url.startswith("moz-extension://") and ("_generated_background_page" in url or "background" in url):
                found = target
                break
        elif mtype == "error":
            return None, f"watchTargets error: {msg}"
    sock.settimeout(25)
    if found and found.get("consoleActor"):
        return found["consoleActor"], f"url={found.get('url')}"
    return None, f"No background frame target found (seen={seen})"


def eval_ff_promise(sock, console_actor, js_expr):
    """Evaluate an async JS expression in Firefox extension background context and return parsed JSON."""
    write_rdp(
        sock,
        {
            "to": console_actor,
            "type": "evaluateJSAsync",
            "text": js_expr,
            "mapped": {"await": True},
        },
    )
    deadline = time.time() + 25
    while time.time() < deadline:
        msg = read_rdp(sock)
        if msg.get("type") == "evaluationResult":
            if msg.get("exception"):
                raise RuntimeError(f"Firefox JS exception: {msg.get('exceptionMessage') or msg.get('exception')}")
            return msg.get("result")
    raise TimeoutError("Timed out waiting for Firefox evaluationResult")


async def run_firefox_tests():
    rdp_port = free_port()
    srv_port = free_port()
    base_url = f"http://127.0.0.1:{srv_port}"

    app = make_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", srv_port)
    await site.start()

    tmp_root = tempfile.mkdtemp(prefix="odm_ff_test_")
    profile_dir = os.path.join(tmp_root, "profile")
    dl_dir = os.path.join(tmp_root, "downloads")
    os.makedirs(profile_dir, exist_ok=True)
    os.makedirs(dl_dir, exist_ok=True)

    dl_dir_esc = dl_dir.replace("\\", "\\\\")
    user_js = f"""
user_pref("devtools.debugger.remote-enabled", true);
user_pref("devtools.debugger.prompt-connection", false);
user_pref("devtools.chrome.enabled", true);
user_pref("browser.download.folderList", 2);
user_pref("browser.download.dir", "{dl_dir_esc}");
user_pref("browser.download.useDownloadDir", true);
user_pref("browser.helperApps.neverAsk.saveToDisk", "image/png,image/jpeg,image/webp,image/gif,application/octet-stream");
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.manifestV3.enabled", true);
"""
    with open(os.path.join(profile_dir, "user.js"), "w", encoding="utf-8") as f:
        f.write(user_js)

    ff_args = [
        FIREFOX_EXE,
        "-headless",
        "-no-remote",
        "-profile",
        profile_dir,
        "-start-debugger-server",
        str(rdp_port),
        "about:blank",
    ]
    proc = subprocess.Popen(ff_args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    results = []

    def record(name, passed, detail):
        results.append({"name": name, "passed": bool(passed), "detail": detail})
        print(f"[{'PASS' if passed else 'FAIL'}] {name}: {detail}")

    try:
        sock = None
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                sock = socket.create_connection(("127.0.0.1", rdp_port), timeout=2)
                break
            except OSError:
                await asyncio.sleep(0.3)
        if not sock:
            raise TimeoutError("Firefox RDP server did not start")
        sock.settimeout(25)

        read_rdp(sock)  # greeting
        write_rdp(sock, {"to": "root", "type": "getRoot"})
        root = read_rdp(sock)
        addons_actor = root.get("addonsActor")

        # Install unpacked MV3 extension temporarily in Firefox
        write_rdp(
            sock,
            {
                "to": addons_actor,
                "type": "installTemporaryAddon",
                "addonPath": EXT_DIR,
            },
        )
        install_res = read_rdp(sock)
        addon_id = install_res.get("addon", {}).get("id")
        record(
            "Firefox 162 temporary addon install (background.scripts)",
            bool(addon_id) and "error" not in install_res,
            f"id={addon_id}, res_keys={list(install_res.keys())}",
        )
        if not addon_id:
            return 1

        await asyncio.sleep(2.0)
        write_rdp(sock, {"to": "root", "type": "listAddons"})
        addons_list = read_rdp(sock)
        addon_desc = next(
            (a for a in addons_list.get("addons", []) if a.get("id") == addon_id),
            None,
        )
        console_actor, note = await asyncio.to_thread(find_extension_console, sock, addon_desc["actor"], addon_id)
        record(
            "Firefox background event page active",
            bool(console_actor),
            note,
        )

        if console_actor:
            # Verify globals & context menu title
            info = json.loads(
                eval_ff_promise(
                    sock,
                    console_actor,
                    "JSON.stringify({ isFirefox, hasCreateObjectURL: typeof URL.createObjectURL === 'function', menuTitle: ODMShared.MENU_TITLE, hasBrowser: Boolean(globalThis.browser) })",
                )
            )
            record(
                "Firefox runtime globals & menu title",
                info["isFirefox"] and info["hasCreateObjectURL"] and info["menuTitle"] == 'Download with "Open Download Manager"',
                f"{info}",
            )

            # Test data: URL PNG download in real Firefox (Bug #13) + history omission (Bug #11)
            png_b64 = base64.b64encode(PNG_1X1).decode("ascii")
            data_url = f"data:image/png;base64,{png_b64}"
            ff_data_raw = await asyncio.to_thread(
                eval_ff_promise,
                sock,
                console_actor,
                f"""(async () => {{
                    await saveSettings({{ subfolder: "odm-ff-test", strictScan: true, maxConcurrent: 3 }});
                    await api.storage.local.set({{ history: [], downloadMap: {{}} }});
                    const out = await handleDownloadRequest({json.dumps(data_url)});
                    const deadline = Date.now() + 10000;
                    let item = null;
                    while (Date.now() < deadline) {{
                        await reconcileActiveDownloads();
                        const raw = await api.storage.local.get('history');
                        item = (raw.history || []).find(x => x.id === out.id);
                        if (item && ['complete','blocked','interrupted','canceled'].includes(item.status)) break;
                        await new Promise(r => setTimeout(r, 150));
                    }}
                    const dl = item?.downloadId != null ? (await api.downloads.search({{ id: item.downloadId }}))[0] : null;
                    return JSON.stringify({{
                        status: item?.status,
                        filename: item?.filename,
                        reason: item?.reason,
                        storedUrl: item?.url,
                        downloadUrl: item?.downloadUrl,
                        savedPath: dl?.filename || '',
                        blobMapSize: firefoxObjectUrls.size
                    }});
                }})()""",
            )
            ff_data = json.loads(ff_data_raw)
            saved_path = ff_data.get("savedPath", "")
            saved_exists = bool(saved_path and os.path.exists(saved_path))
            saved_magic = open(saved_path, "rb").read(8) if saved_exists else b""
            record(
                "Firefox data: URL PNG downloads to disk via Blob object URL",
                ff_data["status"] == "complete"
                and saved_exists
                and saved_magic == PNG_1X1[:8]
                and "[inline omitted]" in (ff_data.get("storedUrl") or "")
                and ff_data.get("blobMapSize") == 0,
                f"status={ff_data['status']}, saved={os.path.basename(saved_path)}, exists={saved_exists}, magic_png={saved_magic == PNG_1X1[:8]}, blobMapCleaned={ff_data.get('blobMapSize') == 0}",
            )

            # Test normal JPG + /image.php?id=1 + /fake-jpg.jpg + HTTP 403 in real Firefox too
            ff_http_raw = await asyncio.to_thread(
                eval_ff_promise,
                sock,
                console_actor,
                f"""(async () => {{
                    const r1 = await handleDownloadRequest({json.dumps(base_url + '/normal.jpg')});
                    const r2 = await handleDownloadRequest({json.dumps(base_url + '/image.php?id=1')});
                    const r3 = await handleDownloadRequest({json.dumps(base_url + '/fake-jpg.jpg')});
                    const r4 = await handleDownloadRequest({json.dumps(base_url + '/forbidden.jpg')});
                    const deadline = Date.now() + 10000;
                    let items = [];
                    while (Date.now() < deadline) {{
                        await reconcileActiveDownloads();
                        const h = await getHistory();
                        items = [r1.id, r2.id, r3.id, r4.id].map(id => h.find(x => x.id === id)).filter(Boolean);
                        if (items.length === 4 && items.every(x => ['complete','blocked','interrupted','canceled'].includes(x.status))) break;
                        await new Promise(r => setTimeout(r, 150));
                    }}
                    const saved = [];
                    for (const x of items) {{
                        const dl = x.downloadId != null ? (await api.downloads.search({{ id: x.downloadId }}))[0] : null;
                        saved.push({{ filename: x.filename, savedAs: dl?.filename ? dl.filename.split(/[\\\\/]/).pop() : '', status: x.status, reason: x.reason }});
                    }}
                    return JSON.stringify(saved);
                }})()""",
            )
            ff_http = json.loads(ff_http_raw)
            ok_ff_http = (
                ff_http[0]["status"] == "complete"
                and ff_http[1]["status"] == "complete"
                and ff_http[1]["filename"].endswith(".png")
                and ff_http[2]["status"] == "complete"
                and ff_http[2]["filename"] == "fake-jpg.webp"
                and ff_http[3]["status"] == "blocked"
                and "403" in ff_http[3]["reason"]
            )
            record(
                "Firefox HTTP downloads (normal JPG, image.php->PNG, WEBP-as-jpg, HTTP 403)",
                ok_ff_http,
                f"{ff_http}",
            )

        sock.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        await runner.cleanup()
        shutil.rmtree(tmp_root, ignore_errors=True)

    passed = sum(1 for r in results if r["passed"])
    print(f"\nSUMMARY: {passed}/{len(results)} Firefox tests passed")
    out_path = Path(__file__).parent / "firefox_results.json"
    out_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
    return 0 if passed == len(results) and results else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(run_firefox_tests()))
