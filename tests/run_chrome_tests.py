"""End-to-end Chrome test runner for Open Download Manager using CDP."""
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
from aiohttp import web, ClientSession
import websockets

sys.path.insert(0, str(Path(__file__).parent))
from test_server import make_app, PNG_1X1, JPG_1X1, WEBP_1X1

EXT_DIR = r"H:\Projects\Open Download Manager\extension"
CHROME_EXE = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class CDPClient:
    def __init__(self, ws_url):
        self.ws_url = ws_url
        self.ws = None
        self.next_id = 1
        self.pending = {}
        self.events = []
        self.reader_task = None

    async def connect(self):
        self.ws = await websockets.connect(self.ws_url, max_size=20 * 1024 * 1024)
        self.reader_task = asyncio.create_task(self._read_loop())

    async def _read_loop(self):
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                if "id" in msg and msg["id"] in self.pending:
                    fut = self.pending.pop(msg["id"])
                    if not fut.done():
                        fut.set_result(msg)
                else:
                    self.events.append(msg)
        except Exception:
            pass

    async def call(self, method, params=None, timeout=30):
        cid = self.next_id
        self.next_id += 1
        fut = asyncio.get_event_loop().create_future()
        self.pending[cid] = fut
        payload = {"id": cid, "method": method}
        if params:
            payload["params"] = params
        await self.ws.send(json.dumps(payload))
        res = await asyncio.wait_for(fut, timeout=timeout)
        if "error" in res:
            raise RuntimeError(f"CDP {method} error: {res['error']}")
        return res.get("result", {})

    async def eval_js(self, expr, await_promise=True, timeout=30):
        res = await self.call(
            "Runtime.evaluate",
            {
                "expression": expr,
                "awaitPromise": await_promise,
                "returnByValue": True,
            },
            timeout=timeout,
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {res['exceptionDetails']}")
        val = res.get("result", {})
        return val.get("value")

    async def close(self):
        if self.reader_task:
            self.reader_task.cancel()
        if self.ws:
            await self.ws.close()


async def wait_for_targets(cdp_port, timeout=15):
    deadline = time.time() + timeout
    async with ClientSession() as session:
        while time.time() < deadline:
            try:
                async with session.get(f"http://127.0.0.1:{cdp_port}/json/list") as resp:
                    if resp.status == 200:
                        return await resp.json()
            except Exception:
                pass
            await asyncio.sleep(0.25)
    raise TimeoutError("Chrome CDP endpoint did not come up")


async def find_sw_target(cdp_port, ext_id, timeout=20):
    deadline = time.time() + timeout
    needle = f"chrome-extension://{ext_id}/"
    async with ClientSession() as session:
        while time.time() < deadline:
            try:
                async with session.get(f"http://127.0.0.1:{cdp_port}/json/list") as resp:
                    targets = await resp.json()
                    for t in targets:
                        if t.get("type") == "service_worker" and needle in t.get("url", ""):
                            return t
            except Exception:
                pass
            await asyncio.sleep(0.25)
    raise TimeoutError(f"Extension service worker target not found for {ext_id}")


async def wait_for_item_terminal(sw, item_id, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        item = await sw.eval_js(
            f"(async () => {{ await reconcileActiveDownloads(); const h = await getHistory(); return h.find(x => x.id === {json.dumps(item_id)}) || null; }})()"
        )
        if item and item["status"] in ("complete", "blocked", "interrupted", "canceled"):
            return item
        await asyncio.sleep(0.15)
    return await sw.eval_js(
        f"(async () => {{ const h = await getHistory(); return h.find(x => x.id === {json.dumps(item_id)}) || null; }})()"
    )


async def run_tests():
    srv_port = free_port()
    cdp_port = free_port()
    base_url = f"http://127.0.0.1:{srv_port}"

    app = make_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", srv_port)
    await site.start()

    tmp_root = tempfile.mkdtemp(prefix="odm_chrome_test_")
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

    chrome_args = [
        CHROME_EXE,
        f"--user-data-dir={profile_dir}",
        f"--remote-debugging-port={cdp_port}",
        "--enable-unsafe-extension-debugging",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-popup-blocking",
        "--disable-background-timer-throttling",
        "--headless=new",
        "about:blank",
    ]

    proc = subprocess.Popen(chrome_args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    results = []

    def record(name, passed, detail):
        results.append({"name": name, "passed": bool(passed), "detail": detail})
        status = "PASS" if passed else "FAIL"
        print(f"[{status}] {name}: {detail}")

    try:
        await wait_for_targets(cdp_port)
        async with ClientSession() as session:
            async with session.get(f"http://127.0.0.1:{cdp_port}/json/version") as resp:
                ver = await resp.json()
        print(f"Browser: {ver.get('Browser')}")
        browser_cdp = CDPClient(ver["webSocketDebuggerUrl"])
        await browser_cdp.connect()
        load_res = await browser_cdp.call("Extensions.loadUnpacked", {"path": EXT_DIR})
        ext_id = load_res["id"]
        await browser_cdp.close()

        sw_target = await find_sw_target(cdp_port, ext_id)
        print(f"Loaded extension {ext_id} in Chrome")

        sw = CDPClient(sw_target["webSocketDebuggerUrl"])
        await sw.connect()
        await sw.call("Runtime.enable")
        await asyncio.sleep(0.8)
        for ev in sw.events:
            if ev.get("method") in ("Runtime.exceptionThrown", "Runtime.consoleAPICalled"):
                print("SW EVENT:", ev["method"], ev.get("params"))
        ext_check = await sw.eval_js("typeof saveSettings + ' | ' + typeof ODMShared + ' | ' + location.href")
        print("SW CHECK:", ext_check)

        # Give init a moment and ensure clean settings + clear test history
        await sw.eval_js(
            """(async () => {
                await saveSettings({ subfolder: "odm-test", strictScan: true, maxConcurrent: 3, skipDuplicates: true });
                await api.storage.local.set({ history: [], downloadMap: {} });
                return true;
            })()"""
        )

        # Ensure test subfolder directory check
        test_dl_dir = os.path.join(dl_dir, "odm-test")

        # 1. Context menu registration title check (exact text required)
        menu_info = await sw.eval_js("({ menuId: ODMShared.MENU_ID, menuTitle: ODMShared.MENU_TITLE })")
        record(
            "Context menu exact title",
            menu_info["menuTitle"] == 'Download with "Open Download Manager"',
            f"title={menu_info['menuTitle']!r}",
        )

        # 2. Check popup.html & dashboard.html load with zero errors and TOCTOU disclaimer
        async with ClientSession() as session:
            async with session.put(f"http://127.0.0.1:{cdp_port}/json/new?chrome-extension://{ext_id}/popup.html") as resp:
                popup_target = await resp.json()
            async with session.put(f"http://127.0.0.1:{cdp_port}/json/new?chrome-extension://{ext_id}/dashboard.html") as resp:
                dash_target = await resp.json()

        popup = CDPClient(popup_target["webSocketDebuggerUrl"])
        await popup.connect()
        await popup.call("Runtime.enable")
        await asyncio.sleep(0.5)
        popup_check = await popup.eval_js(
            """(() => {
                const tabs = Array.from(document.querySelectorAll('.tab')).map(t => t.textContent.trim());
                document.querySelector('[data-view="settings"]').click();
                return {
                    title: document.title,
                    tabs,
                    hasAboutTab: Boolean(document.querySelector('[data-view="about"]')),
                    expandAriaLabel: document.getElementById('openDashboardBtn')?.getAttribute('aria-label') || '',
                    expandHasSvg: Boolean(document.getElementById('openDashboardBtn')?.querySelector('svg')),
                    logoWidth: document.querySelector('.logo')?.width || 0,
                    hasCaveat: document.body.innerText.toLowerCase().includes('not a guarantee'),
                    hasNoExternalScripts: Array.from(document.scripts).every(s => !s.src || s.src.startsWith('chrome-extension://'))
                };
            })()"""
        )
        popup_errors = [e for e in popup.events if e.get("method") == "Runtime.exceptionThrown"]
        record(
            "Popup renders (Dashboard + Settings only, no About) + no errors",
            popup_check["tabs"] == ["Dashboard", "Settings"]
            and not popup_check["hasAboutTab"]
            and popup_check["hasCaveat"]
            and popup_check["hasNoExternalScripts"]
            and "expand" in popup_check["expandAriaLabel"].lower()
            and popup_check["expandHasSvg"]
            and len(popup_errors) == 0,
            f"{popup_check}, exceptions={len(popup_errors)}",
        )

        dash = CDPClient(dash_target["webSocketDebuggerUrl"])
        await dash.connect()
        await dash.call("Runtime.enable")
        await asyncio.sleep(0.5)
        dash_check = await dash.eval_js(
            """(() => {
                const tabs = Array.from(document.querySelectorAll('.tab')).map(t => t.textContent.trim());
                document.querySelector('[data-view="about"]').click();
                return {
                    mode: document.body.dataset.mode,
                    tabs,
                    hasAboutTab: Boolean(document.querySelector('[data-view="about"]')),
                    hasTifBtn: Boolean(document.getElementById('refreshTifBtn')),
                    hasNativeBtn: Boolean(document.getElementById('recheckNativeBtn')),
                    hasSearch: Boolean(document.getElementById('queueSearch')),
                    hasSort: Boolean(document.getElementById('queueSort')),
                    hasCaveat: document.body.innerText.toLowerCase().includes('not a guarantee')
                        && document.body.innerText.toLowerCase().includes('different file')
                };
            })()"""
        )
        dash_errors = [e for e in dash.events if e.get("method") == "Runtime.exceptionThrown"]
        record(
            "Expanded view renders + Dashboard/Settings/About + search/sort + caveat",
            dash_check["mode"] == "dashboard"
            and dash_check["tabs"] == ["Dashboard", "Settings", "About"]
            and dash_check["hasAboutTab"]
            and dash_check["hasTifBtn"]
            and dash_check["hasNativeBtn"]
            and dash_check["hasSearch"]
            and dash_check["hasSort"]
            and dash_check["hasCaveat"]
            and len(dash_errors) == 0,
            f"{dash_check}, exceptions={len(dash_errors)}",
        )

        # 3. Normal JPG
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/normal.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        disk_path = os.path.join(test_dl_dir, item.get("filename", ""))
        record(
            "Normal JPG",
            item["status"] == "complete" and item["filename"] == "normal.jpg" and os.path.exists(disk_path),
            f"status={item['status']}, filename={item['filename']}, exists={os.path.exists(disk_path)}",
        )

        # 4. /image.php?id=1 returning PNG
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/image.php?id=1')})")
        item = await wait_for_item_terminal(sw, res["id"])
        disk_path = os.path.join(test_dl_dir, item.get("filename", ""))
        first_bytes = open(disk_path, "rb").read(8) if os.path.exists(disk_path) else b""
        record(
            "/image.php?id=1 returning PNG",
            item["status"] == "complete" and item["filename"].endswith(".png") and first_bytes == PNG_1X1[:8],
            f"status={item['status']}, filename={item['filename']}, magic_png={first_bytes == PNG_1X1[:8]}",
        )

        # 5. /image.php?id=2 with Content-Disposition: inline (no filename) returning PNG
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/image.php?id=2')})")
        item = await wait_for_item_terminal(sw, res["id"])
        record(
            "/image.php?id=2 (Content-Disposition: inline)",
            item["status"] == "complete" and item["filename"].endswith(".png"),
            f"status={item['status']}, filename={item['filename']}, reason={item.get('reason','')}",
        )

        # 6. WEBP served as .jpg
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/fake-jpg.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        dl_rec = await sw.eval_js(
            f"(async () => (await api.downloads.search({{ id: {json.dumps(item.get('downloadId'))} }}))[0] || null)()"
        )
        actual_path = dl_rec.get("filename", "") if dl_rec else ""
        actual_exists = bool(actual_path and os.path.exists(actual_path))
        actual_magic = open(actual_path, "rb").read(12) if actual_exists else b""
        record(
            "WEBP served as .jpg renamed to .webp (UI matches disk)",
            item["status"] == "complete"
            and actual_exists
            and item["filename"] == os.path.basename(actual_path)
            and actual_magic[:4] == b"RIFF"
            and actual_magic[8:12] == b"WEBP",
            f"status={item['status']}, ext_filename={item['filename']}, browser_saved={os.path.basename(actual_path)}, exists={actual_exists}",
        )

        # 7. www.site.com.jpg (allow)
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/www.site.com.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        record(
            "www.site.com.jpg allowed",
            item["status"] == "complete" and item["filename"] == "www.site.com.jpg",
            f"status={item['status']}, filename={item['filename']}, reason={item.get('reason','')}",
        )

        # 8. photo.exe.jpg (block)
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/photo.exe.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        record(
            "photo.exe.jpg blocked",
            item["status"] == "blocked" and "double extension" in item.get("reason", "").lower(),
            f"status={item['status']}, reason={item.get('reason','')}",
        )

        # 9. Hidden Unicode RTLO in URL (%E2%80%AE)
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/photo%E2%80%AEgpj.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        record(
            "Hidden Unicode RTLO in URL blocked",
            item["status"] == "blocked" and "unicode" in item.get("reason", "").lower(),
            f"status={item['status']}, reason={item.get('reason','')}",
        )

        # 10. Zero-width space in URL (%E2%80%8B)
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/photo-zwsp%E2%80%8B.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        record(
            "Hidden zero-width space in URL blocked",
            item["status"] == "blocked" and "unicode" in item.get("reason", "").lower(),
            f"status={item['status']}, reason={item.get('reason','')}",
        )

        # 11. Content-Disposition hidden Unicode & .php blocked, good renamed
        res_h = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/cd-hidden')})")
        item_h = await wait_for_item_terminal(sw, res_h["id"])
        res_p = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/cd-php')})")
        item_p = await wait_for_item_terminal(sw, res_p["id"])
        res_g = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/cd-good')})")
        item_g = await wait_for_item_terminal(sw, res_g["id"])
        record(
            "Content-Disposition checks (hidden/php blocked, good renamed)",
            item_h["status"] == "blocked"
            and item_p["status"] == "blocked"
            and item_g["status"] == "complete"
            and item_g["filename"] == "holiday-photo.png",
            f"hidden={item_h['status']}, php={item_p['status']}, good={item_g['status']}/{item_g['filename']}",
        )

        # 12. Check request fails (HTTP 500) while full GET serves EXE -> BLOCKED in strict mode
        async with ClientSession() as session:
            await session.get(f"{base_url}/__clear_log")
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/exe-on-full.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        async with ClientSession() as session:
            async with session.get(f"{base_url}/__log") as r:
                logs = await r.json()
        served_exe = any(x.get("note") == "FULL-EXE-SERVED" for x in logs)
        record(
            "Strict mode blocks when check fails & full file is EXE",
            item["status"] == "blocked" and not served_exe,
            f"status={item['status']}, served_exe={served_exe}, reason={item.get('reason','')}",
        )

        # 13. HTTP 403 shown as HTTP error, NOT signature mismatch
        res = await sw.eval_js(f"handleDownloadRequest({json.dumps(base_url + '/forbidden.jpg')})")
        item = await wait_for_item_terminal(sw, res["id"])
        reason_l = item.get("reason", "").lower()
        record(
            "HTTP 403 reported as HTTP error (not signature mismatch)",
            item["status"] == "blocked" and "403" in reason_l and "http" in reason_l and "signature" not in reason_l,
            f"status={item['status']}, reason={item.get('reason','')}",
        )

        # 14. Cancel during slow pre-check
        t0 = time.time()
        cancel_res = await sw.eval_js(
            f"""(async () => {{
                const p = handleDownloadRequest({json.dumps(base_url + '/slow.jpg')});
                await new Promise(r => setTimeout(r, 400));
                const h1 = await getHistory();
                const slowItem = h1.find(x => (x.url || '').includes('/slow.jpg'));
                const statusDuring = slowItem ? slowItem.status : 'missing';
                if (!slowItem) return {{ ok: false, error: 'slow item missing' }};
                await cancelItem({{ itemId: slowItem.id, downloadId: slowItem.downloadId }});
                const out = await p;
                const h2 = await getHistory();
                const finalItem = h2.find(x => x.id === slowItem.id);
                return {{ statusDuring, finalStatus: finalItem?.status, downloadId: finalItem?.downloadId ?? null, out }};
            }})()"""
        )
        elapsed = time.time() - t0
        record(
            "Cancel during slow check aborts promptly",
            cancel_res.get("statusDuring") == "scanning"
            and cancel_res.get("finalStatus") == "canceled"
            and cancel_res.get("downloadId") is None
            and elapsed < 2.5,
            f"elapsed={elapsed:.2f}s, {cancel_res}",
        )

        # 15. 8 downloads started at the exact same instant (concurrency limit 3)
        batch_urls = [f"{base_url}/batch/{i}.jpg" for i in range(1, 9)]
        batch_res = await sw.eval_js(
            f"""(async () => {{
                const urls = {json.dumps(batch_urls)};
                const starts = await Promise.all(urls.map(u => handleDownloadRequest(u)));
                const ids = starts.map(s => s.id);
                const deadline = Date.now() + 25000;
                let maxActiveSeen = 0;
                let maxWaitingSeen = 0;
                let items = [];
                while (Date.now() < deadline) {{
                    await reconcileActiveDownloads();
                    const h = await getHistory();
                    items = ids.map(id => h.find(x => x.id === id)).filter(Boolean);
                    const active = items.filter(x => x.status === 'downloading').length;
                    const waiting = items.filter(x => x.status === 'waiting').length;
                    if (active > maxActiveSeen) maxActiveSeen = active;
                    if (waiting > maxWaitingSeen) maxWaitingSeen = waiting;
                    if (items.length === 8 && items.every(x => ['complete', 'blocked', 'interrupted', 'canceled'].includes(x.status))) break;
                    await new Promise(r => setTimeout(r, 80));
                }}
                return {{
                    count: items.length,
                    completed: items.filter(x => x.status === 'complete').length,
                    statuses: items.map(x => [x.filename, x.status]),
                    maxActiveSeen,
                    maxWaitingSeen
                }};
            }})()"""
        )
        batch_files_on_disk = sum(
            1 for fname, st in batch_res["statuses"]
            if os.path.exists(os.path.join(test_dl_dir, fname))
        )
        record(
            "8 simultaneous downloads all complete (limit=3)",
            batch_res["count"] == 8 and batch_res["completed"] == 8 and batch_res["maxActiveSeen"] <= 3 and batch_files_on_disk == 8,
            f"completed={batch_res['completed']}/8, on_disk={batch_files_on_disk}/8, maxActiveSeen={batch_res['maxActiveSeen']}, maxWaitingSeen={batch_res['maxWaitingSeen']}",
        )

        # 16. data: URL download works AND does NOT store full data: URL in history
        png_b64 = base64.b64encode(PNG_1X1).decode("ascii")
        # Pad comment-like harmless bytes or make larger data URL to verify truncation clearly
        big_data_url = f"data:image/png;base64,{png_b64}"
        data_res = await sw.eval_js(
            f"""(async () => {{
                const out = await handleDownloadRequest({json.dumps(big_data_url)});
                const deadline = Date.now() + 10000;
                let item = null;
                while (Date.now() < deadline) {{
                    await reconcileActiveDownloads();
                    const raw = await api.storage.local.get('history');
                    item = (raw.history || []).find(x => x.id === out.id);
                    if (item && item.status !== 'scanning' && item.status !== 'waiting' && item.status !== 'downloading') break;
                    await new Promise(r => setTimeout(r, 100));
                }}
                return {{ status: item?.status, filename: item?.filename, storedUrl: item?.url, downloadUrl: item?.downloadUrl }};
            }})()"""
        )
        record(
            "Chrome data: URL downloads & omitted from history",
            data_res["status"] == "complete"
            and "[inline omitted]" in (data_res.get("storedUrl") or "")
            and png_b64 not in (data_res.get("storedUrl") or "")
            and data_res.get("downloadUrl") == "",
            f"{data_res}",
        )

        # 17. Threat list: login page & tiny response must NOT replace cached good list
        tif_res = await sw.eval_js(
            f"""(async () => {{
                // Seed a valid cached threat list (25k domains)
                const goodRes = await fetchAndValidateTifUrl({json.dumps(base_url + '/tif-good')});
                const rawGood = Array.from(goodRes.set).join('\\n');
                const origMeta = {{ count: goodRes.set.size, updatedAt: Date.now() - 5000, status: 'ready', error: '' }};
                await api.storage.local.set({{ tifRaw: rawGood, tifMeta: origMeta }});
                tifSet = null;
                const set1 = await loadTifSet();
                const set2 = await loadTifSet();
                const memoSameRef = (set1 === set2);

                // Validate login page & tiny list against real fetchAndValidateTifUrl
                const loginRes = await fetchAndValidateTifUrl({json.dumps(base_url + '/tif-login')});
                const tinyRes = await fetchAndValidateTifUrl({json.dumps(base_url + '/tif-tiny')});

                // Monkey-patch fetch ONLY during this test call to confirm refreshBlocklist() preserves cache
                const origFetch = globalThis.fetch;
                globalThis.fetch = async (url, opts) => origFetch({json.dumps(base_url + '/tif-login')}, opts);
                let afterMeta;
                try {{
                    afterMeta = await refreshBlocklist();
                }} finally {{
                    globalThis.fetch = origFetch;
                }}

                const stillBlocked = await isDomainBlocked('sub.cached-evil.example');
                const storedAfter = await api.storage.local.get(['tifRaw', 'tifMeta']);
                return {{
                    memoSameRef,
                    origCount: origMeta.count,
                    loginOk: loginRes.ok,
                    loginErr: loginRes.error,
                    tinyOk: tinyRes.ok,
                    tinyErr: tinyRes.error,
                    afterStatus: afterMeta.status,
                    afterCount: storedAfter.tifMeta.count,
                    rawPreserved: storedAfter.tifRaw === rawGood,
                    stillBlocked
                }};
            }})()"""
        )
        record(
            "Threat list rejects login page/tiny list & preserves cache",
            tif_res["rawPreserved"]
            and not tif_res["loginOk"]
            and not tif_res["tinyOk"]
            and tif_res["afterCount"] == tif_res["origCount"]
            and tif_res["stillBlocked"] == "cached-evil.example",
            f"{tif_res}",
        )
        record(
            "Threat list memoized (same Set reference)",
            tif_res["memoSameRef"],
            f"memoSameRef={tif_res['memoSameRef']}",
        )

        # 18. Startup/restart stuck status reconciliation (scanning, downloading, updating)
        stuck_res = await sw.eval_js(
            """(async () => {
                await api.storage.local.set({
                    history: [
                        { id: 'stuck-scan', filename: 'Scanning...', status: 'scanning', createdAt: Date.now() - 1000, downloadId: null },
                        { id: 'stuck-dl', filename: 'lost.jpg', status: 'downloading', createdAt: Date.now() - 1000, downloadId: 9999999 }
                    ],
                    tifMeta: { count: 25000, updatedAt: Date.now() - 5000, status: 'updating', startedAt: Date.now() - 1000, error: '' }
                });
                activeScans.clear();
                tifRefreshPromise = null;
                await reconcileStaleTasks();
                await reconcileActiveDownloads();
                const data = await api.storage.local.get(['history', 'tifMeta']);
                return {
                    scanStatus: data.history.find(x => x.id === 'stuck-scan')?.status,
                    scanName: data.history.find(x => x.id === 'stuck-scan')?.filename,
                    dlStatus: data.history.find(x => x.id === 'stuck-dl')?.status,
                    tifStatus: data.tifMeta?.status,
                    tifCount: data.tifMeta?.count
                };
            })()"""
        )
        record(
            "Stuck scanning/downloading/updating recover cleanly",
            stuck_res["scanStatus"] == "interrupted"
            and stuck_res["scanName"] != "Scanning..."
            and stuck_res["dlStatus"] == "interrupted"
            and stuck_res["tifStatus"] == "stale"
            and stuck_res["tifCount"] == 25000,
            f"{stuck_res}",
        )

        # 19. All 24 Chrome DangerType values + unknown future value
        danger_res = await sw.eval_js(
            """(async () => {
                const values = [
                    'safe','accepted','deepScannedSafe','allowlistedByPolicy',
                    'asyncScanning','asyncLocalPasswordScanning','promptForScanning','promptForLocalPasswordScanning',
                    'uncommon','passwordProtected','sensitiveContentWarning','deepScannedFailed',
                    'forceSaveToGdrive','forceSaveToOnedrive',
                    'file','url','content','host','unwanted','deepScannedOpenedDangerous',
                    'accountCompromise','sensitiveContentBlock','blockedTooLarge','blockedScanFailed',
                    'futureUnknownStatus'
                ];
                const shouldDelete = new Set([
                    'file','url','content','host','unwanted','deepScannedOpenedDangerous',
                    'accountCompromise','sensitiveContentBlock','blockedTooLarge','blockedScanFailed'
                ]);
                const origCancel = api.downloads.cancel;
                const origRemove = api.downloads.removeFile;
                const failures = [];
                for (const d of values) {
                    let deleted = false;
                    api.downloads.cancel = async () => { deleted = true; };
                    api.downloads.removeFile = async () => { deleted = true; };
                    const out = await applyDownloadRecord(
                        { id: 't', filename: 'x.jpg', status: 'downloading' },
                        { id: 1, danger: d, state: 'complete', bytesReceived: 10, totalBytes: 10 }
                    );
                    const expectDelete = shouldDelete.has(d);
                    if (deleted !== expectDelete) {
                        failures.push({ danger: d, deleted, expectDelete, status: out.patch?.status });
                    }
                    if (d === 'deepScannedSafe' && out.patch?.status !== 'complete') failures.push({ danger: d, wrongStatus: out.patch?.status });
                    if (d === 'asyncScanning' && out.patch?.status !== 'checking_browser') failures.push({ danger: d, wrongStatus: out.patch?.status });
                }
                api.downloads.cancel = origCancel;
                api.downloads.removeFile = origRemove;
                return { tested: values.length, failures };
            })()"""
        )
        record(
            "All 24 Chrome DangerType values + unknown handled correctly",
            danger_res["tested"] == 25 and len(danger_res["failures"]) == 0,
            f"tested={danger_res['tested']}, failures={danger_res['failures']}",
        )

        # 20. Duplicate skipping & Retry
        dup_retry_res = await sw.eval_js(
            f"""(async () => {{
                await saveSettings({{ skipDuplicates: true }});
                const slowUrl = {json.dumps(base_url + '/slow.jpg')};
                const p1 = handleDownloadRequest(slowUrl);
                await new Promise(r => setTimeout(r, 250));
                const dup = await handleDownloadRequest(slowUrl);
                const h = await getHistory();
                const firstItem = h.find(x => x.url === slowUrl && x.status === 'scanning');
                if (firstItem) await cancelItem({{ itemId: firstItem.id }});
                await p1;
                const retryOut = await handleMessage({{ type: 'retry', itemId: firstItem.id }});
                await new Promise(r => setTimeout(r, 200));
                if (retryOut?.id) await cancelItem({{ itemId: retryOut.id }});
                return {{ duplicate: dup.duplicate, sameId: dup.id === firstItem?.id, retryOk: retryOut.ok }};
            }})()"""
        )
        record(
            "Duplicate skipping & Retry work",
            dup_retry_res["duplicate"] is True and dup_retry_res["sameId"] is True and dup_retry_res["retryOk"] is True,
            f"{dup_retry_res}",
        )

        # 21. Queue lock concurrency stress test (25 simultaneous writes)
        lock_res = await sw.eval_js(
            """(async () => {
                await api.storage.local.set({ history: [] });
                const tasks = [];
                for (let i = 0; i < 25; i++) {
                    tasks.push(addHistoryItem({ id: 'lock-' + i, filename: 'f' + i + '.jpg', url: 'http://example.test/' + i + '.jpg', status: 'complete', createdAt: Date.now() }));
                }
                await Promise.all(tasks);
                const h = await getHistory();
                const ids = new Set(h.filter(x => x.id.startsWith('lock-')).map(x => x.id));
                return { savedCount: ids.size };
            })()"""
        )
        record(
            "Queue lock prevents lost updates (25 concurrent writes)",
            lock_res["savedCount"] == 25,
            f"savedCount={lock_res['savedCount']}/25",
        )

        await popup.close()
        await dash.close()
        await sw.close()

    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        await runner.cleanup()
        shutil.rmtree(tmp_root, ignore_errors=True)

    passed = sum(1 for r in results if r["passed"])
    total = len(results)
    print(f"\nSUMMARY: {passed}/{total} Chrome tests passed")
    out_path = Path(__file__).parent / "chrome_results.json"
    out_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(run_tests()))
