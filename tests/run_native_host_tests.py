"""Security, protocol, and real yt-dlp E2E tests for native-host/odm_host.py."""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from aiohttp import web

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent / "native-host"))
from test_server import make_app
import odm_host

HOST_SCRIPT = str(Path(__file__).parent.parent / "native-host" / "odm_host.py")


def send_nm(proc, obj):
    raw = json.dumps(obj).encode("utf-8")
    proc.stdin.write(struct.pack("<I", len(raw)) + raw)
    proc.stdin.flush()


def recv_nm(proc, timeout=20):
    res = {}
    def reader():
        hdr = proc.stdout.read(4)
        if len(hdr) < 4:
            res["msg"] = None
            return
        ln = struct.unpack("<I", hdr)[0]
        body = proc.stdout.read(ln)
        res["msg"] = json.loads(body.decode("utf-8"))
    t = threading.Thread(target=reader, daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        raise TimeoutError("Timed out reading from Native Messaging host")
    return res.get("msg")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server():
    port = free_port()
    ready = threading.Event()
    def serve():
        import asyncio
        async def run():
            runner = web.AppRunner(make_app())
            await runner.setup()
            await web.TCPSite(runner, "127.0.0.1", port).start()
            ready.set()
            while True:
                await asyncio.sleep(1)
        asyncio.run(run())
    t = threading.Thread(target=serve, daemon=True)
    t.start()
    ready.wait(5)
    return f"http://127.0.0.1:{port}"


def main():
    results = []
    def record(name, passed, detail):
        results.append({"name": name, "passed": bool(passed), "detail": detail})
        print(f"[{'PASS' if passed else 'FAIL'}] {name}: {detail}")

    # 1. Unit security checks on helpers
    sub = odm_host.sanitize_subfolder("\u200Bmy\u202Edir\uFEFF/../../CON/sub:dir")
    record("sanitize_subfolder strips all hidden chars, traversal, reserved", sub == "mydir/_CON/sub_dir", repr(sub))

    prog = odm_host.parse_progress_line("__ODM_PROG__| 45.2%|1024|0|2048|512")
    record(
        "parse_progress_line handles total_bytes_estimate fallback",
        prog is not None and prog["percent"] == 45.2 and prog["totalBytes"] == 2048 and prog["speedBps"] == 512,
        str(prog),
    )

    dl_root = odm_host.get_downloads_root()
    record(
        "is_safe_media_path rejects outside Downloads",
        not odm_host.is_safe_media_path(Path(r"C:\Windows\System32\cmd.exe"), dl_root),
        "cmd.exe rejected",
    )

    # 2. Live Native Messaging stdio protocol test
    base_url = start_server()
    proc = subprocess.Popen(
        [sys.executable, "-u", HOST_SCRIPT],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    created_files = []
    test_subfolder = f"odm-host-test-{int(time.time())}"
    try:
        send_nm(proc, {"action": "ping"})
        pong = recv_nm(proc)
        record(
            "Native host ping reports yt-dlp + ffmpeg ready",
            pong and pong.get("event") == "pong" and pong.get("available") is True and pong.get("ffmpegAvailable") is True,
            str(pong),
        )

        # Security rejections
        for label, bad_msg in [
            ("bad task ID", {"action": "download", "id": "../evil;whoami", "url": f"{base_url}/sample.mp4"}),
            ("file:// URL", {"action": "download", "id": "t1", "url": "file:///C:/Windows/win.ini"}),
            ("flag injection URL", {"action": "download", "id": "t2", "url": "--exec=calc.exe"}),
            ("unknown action", {"action": "shell", "cmd": "whoami"}),
            ("reveal outside Downloads", {"action": "reveal", "path": r"C:\Windows\System32\notepad.exe"}),
        ]:
            send_nm(proc, bad_msg)
            resp = recv_nm(proc)
            record(f"Security reject: {label}", bool(resp and resp.get("event") == "error"), str(resp))

        # Real yt-dlp download from local HTTP server
        send_nm(proc, {"action": "download", "id": "real1", "url": f"{base_url}/sample.mp4", "subfolder": f"{test_subfolder}/Videos"})
        events = []
        final = None
        for _ in range(40):
            try:
                m = recv_nm(proc, timeout=30)
            except TimeoutError:
                print("HOST STDERR:", proc.stderr.read().decode("utf-8", "replace") if proc.poll() is not None else "(still running)")
                raise
            if not m:
                break
            events.append(m.get("event"))
            if m.get("event") in ("complete", "error", "blocked", "canceled"):
                final = m
                break
        saved_path = final.get("savedPath", "") if final else ""
        if saved_path:
            created_files.append(saved_path)
        exists = bool(saved_path and os.path.exists(saved_path))
        record(
            "Real yt-dlp download saves MP4 into Downloads subfolder",
            bool(final and final.get("event") == "complete" and exists and saved_path.lower().endswith(".mp4")),
            f"events={events}, final={final}, exists={exists}",
        )

        # Clean EOF shutdown
        proc.stdin.close()
        rc = proc.wait(timeout=5)
        record("Clean EOF shutdown (no hung process)", rc == 0, f"returncode={rc}")
    finally:
        if proc.poll() is None:
            proc.kill()
        test_dir = dl_root / test_subfolder
        if test_dir.exists():
            shutil.rmtree(test_dir, ignore_errors=True)

    passed = sum(1 for r in results if r["passed"])
    print(f"\nNATIVE HOST SUMMARY: {passed}/{len(results)} passed")
    (Path(__file__).parent / "native_host_results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
