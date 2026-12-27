"""Real Chrome 159 verification for Pinterest direct MP4 lookup & safety guards."""
import asyncio, json, os, shutil, socket, subprocess, sys, tempfile
from pathlib import Path
from aiohttp import web, ClientSession

sys.path.insert(0, str(Path(__file__).parent))
from test_server import make_app
from run_chrome_tests import CDPClient, wait_for_targets, find_sw_target, wait_for_item_terminal

EXT_DIR = r"H:\Projects\Open Download Manager\extension"
CHROME_EXE = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


def fp():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def main():
    sp, cp = fp(), fp()
    base_url = f"http://127.0.0.1:{sp}"
    app = make_app()
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", sp).start()

    tmp_root = tempfile.mkdtemp(prefix="odm_pin_")
    prof = os.path.join(tmp_root, "profile")
    dl_dir = os.path.join(tmp_root, "downloads")
    os.makedirs(os.path.join(prof, "Default"), exist_ok=True)
    os.makedirs(dl_dir, exist_ok=True)
    with open(os.path.join(prof, "Default", "Preferences"), "w", encoding="utf-8") as f:
        json.dump({"download": {"default_directory": dl_dir, "prompt_for_download": False}}, f)

    proc = subprocess.Popen(
        [
            CHROME_EXE,
            f"--user-data-dir={prof}",
            f"--remote-debugging-port={cp}",
            "--enable-unsafe-extension-debugging",
            "--no-first-run",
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
        await wait_for_targets(cp)
        async with ClientSession() as s:
            ver = await (await s.get(f"http://127.0.0.1:{cp}/json/version")).json()
        b = CDPClient(ver["webSocketDebuggerUrl"])
        await b.connect()
        eid = (await b.call("Extensions.loadUnpacked", {"path": EXT_DIR}))["id"]
        await b.close()

        sw = CDPClient((await find_sw_target(cp, eid))["webSocketDebuggerUrl"])
        await sw.connect()
        await sw.call("Runtime.enable")
        await asyncio.sleep(0.5)

        # 1. Host & pin context matching (including spoofed host rejection)
        ctx = await sw.eval_js(
            """({
                comPin: findPinterestPinContext('https://www.pinterest.com/pin/123456789012/', ''),
                inPin: findPinterestPinContext('https://in.pinterest.com/pin/987654321/', ''),
                ukPin: findPinterestPinContext('https://www.pinterest.co.uk/pin/1122334455/', ''),
                shortPin: findPinterestPinContext('https://pin.it/abc123', ''),
                feedOnly: findPinterestPinContext('https://www.pinterest.com/', ''),
                feedWithLink: findPinterestPinContext('https://www.pinterest.com/', 'https://www.pinterest.com/pin/555666777/'),
                youtube: findPinterestPinContext('https://www.youtube.com/watch?v=dQw4w9WgXcQ', ''),
                spoof1: findPinterestPinContext('https://evil-pinterest.com/pin/123456789/', ''),
                spoof2: findPinterestPinContext('https://pinterest.evil.com/pin/123456789/', '')
            })"""
        )
        ok_ctx = (
            ctx["comPin"]["kind"] == "pin" and ctx["comPin"]["pinId"] == "123456789012"
            and ctx["inPin"]["kind"] == "pin"
            and ctx["ukPin"]["kind"] == "pin"
            and ctx["shortPin"]["kind"] == "pin"
            and ctx["feedOnly"]["kind"] == "feed"
            and ctx["feedWithLink"]["kind"] == "pin" and ctx["feedWithLink"]["pinId"] == "555666777"
            and ctx["youtube"]["kind"] == "none"
            and ctx["spoof1"]["kind"] == "none"
            and ctx["spoof2"]["kind"] == "none"
        )
        record("Pinterest host & pin detection (spoofs rejected)", ok_ctx, str(ctx))

        # 2. HTML/JSON MP4 extraction priority & security filtering
        ext = await sw.eval_js(
            """(() => {
                const ogHtml = '<meta content="https://v1.pinimg.com/videos/iht/expMp4/og_720w.mp4" property="og:video:secure_url">'
                    + '<script>{"V_720P":{"url":"https://v1.pinimg.com/videos/iht/expMp4/other.mp4"}}</script>';
                const ldHtml = '<script type="application/ld+json">{"contentUrl":"https://v1.pinimg.com/videos/mc/720p/ld.mp4"}</script>';
                const pwsHtml = '{"sidebar":{"V_720P":{"url":"https://v1.pinimg.com/videos/mc/720p/sidebar.mp4"}},'
                    + '"123456789":{"video_list":{"V_HLSV4":{"url":"https://v1.pinimg.com/videos/iht/hls/a.m3u8"},'
                    + '"V_720P":{"url":"https:\\/\\/v1.pinimg.com\\/videos\\/iht\\/expMp4\\/target_720w.mp4"}}}}';
                const u2fHtml = '{"video_list":{"V_720P":{"url":"https:\\u002F\\u002Fv1.pinimg.com\\u002Fvideos\\u002Fiht\\u002FexpMp4\\u002Fesc.mp4"}}}';
                const evilHtml = '<meta property="og:video" content="https://evil.example/videos/x.mp4">'
                    + '<meta property="og:video" content="http://v1.pinimg.com/videos/insecure.mp4">'
                    + '<meta property="og:video" content="https://v1.pinimg.com/videos/stream.m3u8">';
                return {
                    og: extractPinterestMp4Url(ogHtml, ''),
                    ld: extractPinterestMp4Url(ldHtml, ''),
                    pwsScoped: extractPinterestMp4Url(pwsHtml, '123456789'),
                    u2f: extractPinterestMp4Url(u2fHtml, ''),
                    evil: extractPinterestMp4Url(evilHtml, '')
                };
            })()"""
        )
        ok_ext = (
            ext["og"] == "https://v1.pinimg.com/videos/iht/expMp4/og_720w.mp4"
            and ext["ld"] == "https://v1.pinimg.com/videos/mc/720p/ld.mp4"
            and ext["pwsScoped"] == "https://v1.pinimg.com/videos/iht/expMp4/target_720w.mp4"
            and ext["u2f"] == "https://v1.pinimg.com/videos/iht/expMp4/esc.mp4"
            and ext["evil"] == ""
        )
        record("Pinterest MP4 extraction & strict URL filtering", ok_ext, str(ext))

        # 3. Non-Pinterest blob: still blocked identically; Pinterest feed gives helpful message
        await sw.eval_js("saveSettings({ subfolder: 'pin-test', strictScan: true, perTypeSubfolders: true })")
        r_yt = await sw.eval_js("handleDownloadRequest('blob:https://www.youtube.com/1111', { sourcePageUrl: 'https://www.youtube.com/watch?v=abc' })")
        r_feed = await sw.eval_js("handleDownloadRequest('blob:https://www.pinterest.com/2222', { sourcePageUrl: 'https://www.pinterest.com/' })")
        record(
            "YouTube blob: still blocked; Pinterest feed gives clear guidance",
            r_yt.get("ok") is False and "streaming/blob" in r_yt.get("error", "").lower()
            and r_feed.get("ok") is False and "pinterest.com/pin/" in r_feed.get("error", "").lower(),
            f"yt={r_yt.get('error')}; feed={r_feed.get('error')}",
        )

        # 4. End-to-end blob -> resolved direct MP4 -> safety checks -> saved to Videos/sample.mp4 on disk!
        e2e = await sw.eval_js(
            f"""(async () => {{
                const origResolve = resolvePinterestVideoUrl;
                resolvePinterestVideoUrl = async (pinUrl, pinId) => ({{ ok: true, url: {json.dumps(base_url + '/sample.mp4')} }});
                try {{
                    return await handleDownloadRequest(
                        'blob:https://www.pinterest.com/3333',
                        {{ sourcePageUrl: 'https://www.pinterest.com/pin/123456789012/' }}
                    );
                }} finally {{
                    resolvePinterestVideoUrl = origResolve;
                }}
            }})()"""
        )
        item = await wait_for_item_terminal(sw, e2e["id"])
        dl_rec = await sw.eval_js(
            f"(async () => (await api.downloads.search({{ id: {json.dumps(item.get('downloadId'))} }}))[0] || null)()"
        )
        disk_path = dl_rec.get("filename", "") if dl_rec else ""
        expected_dir = os.path.join(dl_dir, "pin-test", "Videos")
        ok_e2e = (
            item["status"] == "complete"
            and os.path.exists(disk_path)
            and os.path.normcase(os.path.dirname(disk_path)) == os.path.normcase(expected_dir)
            and disk_path.lower().endswith(".mp4")
        )
        record(
            "End-to-end Pinterest blob -> direct MP4 saved in Videos/sample.mp4",
            ok_e2e,
            f"status={item['status']}, disk={disk_path}, exists={os.path.exists(disk_path)}",
        )

        # 5. Pre-aborted cancel signal during lookup returns canceled cleanly
        cancel_res = await sw.eval_js(
            """(() => {
                const c = new AbortController();
                c.abort();
                return resolvePinterestVideoUrl('https://www.pinterest.com/pin/123456789012/', '123456789012', c.signal);
            })()"""
        )
        record(
            "Cancel signal aborts Pinterest lookup cleanly",
            cancel_res.get("ok") is False and cancel_res.get("canceled") is True,
            str(cancel_res),
        )

        await sw.close()
    finally:
        proc.terminate()
        try: proc.wait(timeout=4)
        except Exception: proc.kill()
        await runner.cleanup()
        shutil.rmtree(tmp_root, ignore_errors=True)

    passed = sum(1 for r in results if r["passed"])
    print(f"\nPINTEREST SUMMARY: {passed}/{len(results)} passed")
    (Path(__file__).parent / "pinterest_results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
