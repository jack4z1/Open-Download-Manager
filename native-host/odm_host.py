"""Open Download Manager — local Native Messaging host (yt-dlp + ffmpeg).

Runs locally on the user's PC with zero third-party servers, zero pip dependencies,
and strict validation at every trust boundary.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
from pathlib import Path
from urllib.parse import urlparse

HOST_VERSION = "1.0.0"
MAX_MSG_BYTES = 1024 * 1024
MAX_CONCURRENT_STREAMS = 3

ALLOWED_EXTS = {
    "jpg", "jpeg", "png", "webp", "bmp", "avif", "gif",
    "mp4", "webm", "mov", "mkv", "avi", "m4v", "ogv",
}

HIDDEN_RE = re.compile(
    r"[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5"
    r"\u180E\u200B\u200E\u200F\u2024\u2028-\u202E\u2060-\u206F\u2219\u3164\uFEFF\uFFA0]"
)
RESERVED_WIN_RE = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])$", re.I)
SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
DRM_HINT_RE = re.compile(r"(drm[- ]?protected|widevine|fairplay|playready|this video is drm)", re.I)
PROGRESS_PREFIX = "__ODM_PROG__|"
FILE_PREFIX = "__ODM_FILE__|"

write_lock = threading.Lock()
procs_lock = threading.Lock()
active_procs: dict[str, dict] = {}


def send_msg(payload: dict) -> None:
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    with write_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(raw)))
        sys.stdout.buffer.write(raw)
        sys.stdout.buffer.flush()


def read_msg() -> dict | None:
    header = sys.stdin.buffer.read(4)
    if len(header) < 4:
        return None
    length = struct.unpack("<I", header)[0]
    if length == 0 or length > MAX_MSG_BYTES:
        raise ValueError(f"Invalid message size: {length}")
    body = b""
    while len(body) < length:
        chunk = sys.stdin.buffer.read(length - len(body))
        if not chunk:
            return None
        body += chunk
    return json.loads(body.decode("utf-8"))


def find_tool(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    local_app = os.environ.get("LOCALAPPDATA", "")
    if not local_app:
        return None
    exe = f"{name}.exe" if os.name == "nt" else name
    link_path = Path(local_app) / "Microsoft" / "WinGet" / "Links" / exe
    if link_path.is_file():
        return str(link_path)
    pkgs_dir = Path(local_app) / "Microsoft" / "WinGet" / "Packages"
    if pkgs_dir.is_dir():
        for match in pkgs_dir.glob(f"yt-dlp.*/**/{exe}"):
            if match.is_file():
                return str(match)
    return None


def get_downloads_root() -> Path:
    return (Path.home() / "Downloads").resolve()


def sanitize_subfolder(raw: str) -> str:
    if not raw:
        return ""
    cleaned = HIDDEN_RE.sub("", str(raw))
    parts = []
    for seg in re.split(r"[/\\]+", cleaned):
        s = seg.strip()
        if not s or s in (".", "..") or s.endswith(":"):
            continue
        s = re.sub(r'[<>:"|?*]', "_", s).strip(". ")
        if not s:
            continue
        if RESERVED_WIN_RE.match(s):
            s = f"_{s}"
        parts.append(s)
    return "/".join(parts[:4])


def resolve_target_dir(subfolder: str) -> Path:
    root = get_downloads_root()
    safe_sub = sanitize_subfolder(subfolder)
    target = (root / safe_sub).resolve() if safe_sub else root
    if not target.is_relative_to(root):
        raise ValueError("Blocked: subfolder escapes Downloads directory.")
    target.mkdir(parents=True, exist_ok=True)
    return target


def validate_http_url(raw_url: str) -> str:
    if not isinstance(raw_url, str):
        raise ValueError("URL must be a string.")
    url = raw_url.strip()
    if not url or url.startswith("-"):
        raise ValueError("Invalid URL.")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Only http:// and https:// URLs are supported.")
    return url


def is_safe_media_path(file_path: Path, root: Path) -> bool:
    try:
        resolved = file_path.resolve()
    except OSError:
        return False
    if not resolved.is_relative_to(root) or not resolved.is_file():
        return False
    ext = resolved.suffix.lstrip(".").lower()
    return ext in ALLOWED_EXTS


def kill_process_tree(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        return
    try:
        proc.terminate()
        proc.wait(timeout=3)
    except Exception:
        proc.kill()


def parse_progress_line(line: str) -> dict | None:
    if not line.startswith(PROGRESS_PREFIX):
        return None
    parts = line[len(PROGRESS_PREFIX):].split("|", 4)
    if len(parts) < 5:
        return None
    pct_raw, dl_raw, total_raw, est_raw, speed_raw = parts

    def to_num(val: str) -> float:
        try:
            v = float(val)
            return v if v > 0 else 0.0
        except ValueError:
            return 0.0

    total = int(to_num(total_raw) or to_num(est_raw))
    return {
        "percent": min(100.0, to_num(pct_raw.strip().rstrip("%"))),
        "bytesReceived": int(to_num(dl_raw)),
        "totalBytes": total,
        "speedBps": int(to_num(speed_raw)),
    }


def cleanup_temp_files(target_dir: Path, before_names: set[str], canceled: bool) -> None:
    if not canceled:
        return
    for entry in target_dir.iterdir():
        if entry.name in before_names or not entry.is_file():
            continue
        if entry.suffix.lower() in (".part", ".ytdl", ".temp"):
            try:
                entry.unlink(missing_ok=True)
            except OSError:
                pass


def build_ytdlp_cmd(yt_dlp: str, ffmpeg: str | None, url: str, target_dir: Path) -> list[str]:
    cmd = [
        yt_dlp,
        "--no-config",
        "--ignore-config",
        "--no-exec",
        "--no-cookies-from-browser",
        "--no-playlist",
        "--no-warnings",
        "--windows-filenames",
        "--max-filesize", "2G",
        "--newline",
        "--progress-template",
        f"download:{PROGRESS_PREFIX}%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes|0)s|%(progress.total_bytes_estimate|0)s|%(progress.speed|0)s",
        "--print", f"after_move:{FILE_PREFIX}%(filepath)s",
        "-f", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best[ext=mp4]/best",
        "--merge-output-format", "mp4",
        "-P", str(target_dir),
        "-o", "%(title).90B [%(id)s].%(ext)s",
    ]
    if ffmpeg:
        cmd.extend(["--ffmpeg-location", str(Path(ffmpeg).parent)])
    cmd.extend(["--", url])
    return cmd


def run_download(item_id: str, url: str, subfolder: str) -> None:
    yt_dlp = find_tool("yt-dlp")
    ffmpeg = find_tool("ffmpeg")
    if not yt_dlp:
        send_msg({
            "event": "error",
            "id": item_id,
            "error": "yt-dlp is not installed. Run native-host\\install.ps1 first.",
        })
        return

    try:
        safe_url = validate_http_url(url)
        target_dir = resolve_target_dir(subfolder)
    except ValueError as exc:
        send_msg({"event": "error", "id": item_id, "error": str(exc)})
        return

    with procs_lock:
        if len(active_procs) >= MAX_CONCURRENT_STREAMS:
            send_msg({"event": "error", "id": item_id, "error": "Stream queue full; try again shortly."})
            return

    before_names = {p.name for p in target_dir.iterdir()}
    cmd = build_ytdlp_cmd(yt_dlp, ffmpeg, safe_url, target_dir)
    creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            shell=False,
            close_fds=True,
            creationflags=creationflags,
        )
    except OSError as exc:
        send_msg({"event": "error", "id": item_id, "error": f"Could not start yt-dlp: {exc}"})
        return

    state = {"proc": proc, "canceled": False}
    with procs_lock:
        active_procs[item_id] = state

    send_msg({"event": "started", "id": item_id, "hasFfmpeg": bool(ffmpeg)})
    saved_path = ""
    last_error = ""
    downloads_root = get_downloads_root()

    try:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            prog = parse_progress_line(line)
            if prog:
                send_msg({"event": "progress", "id": item_id, **prog})
                continue
            if line.startswith(FILE_PREFIX):
                saved_path = line[len(FILE_PREFIX):].strip()
                continue
            if "ERROR:" in line or DRM_HINT_RE.search(line):
                last_error = line
        rc = proc.wait()
    finally:
        with procs_lock:
            active_procs.pop(item_id, None)

    cleanup_temp_files(target_dir, before_names, state["canceled"])

    if state["canceled"]:
        send_msg({"event": "canceled", "id": item_id})
        return

    if rc != 0 or not saved_path:
        msg = last_error or f"yt-dlp exited with code {rc}."
        if DRM_HINT_RE.search(msg):
            msg = "DRM-protected streams cannot be downloaded."
        send_msg({"event": "error", "id": item_id, "error": msg[:400]})
        return

    final_file = Path(saved_path)
    if not is_safe_media_path(final_file, downloads_root):
        try:
            if final_file.resolve().is_relative_to(downloads_root):
                final_file.unlink(missing_ok=True)
        except OSError:
            pass
        send_msg({
            "event": "blocked",
            "id": item_id,
            "error": f"Blocked: disallowed output file type ({final_file.suffix or 'none'}). File removed.",
        })
        return

    resolved = final_file.resolve()
    send_msg({
        "event": "complete",
        "id": item_id,
        "filename": resolved.name,
        "savedPath": str(resolved),
        "ext": resolved.suffix.lstrip(".").lower(),
        "totalBytes": resolved.stat().st_size,
    })


def handle_request(msg: dict) -> None:
    action = msg.get("action")
    if action == "ping":
        yt_dlp = find_tool("yt-dlp")
        ffmpeg = find_tool("ffmpeg")
        send_msg({
            "event": "pong",
            "version": HOST_VERSION,
            "available": bool(yt_dlp),
            "ytDlpPath": yt_dlp or "",
            "ffmpegAvailable": bool(ffmpeg),
            "downloadsDir": str(get_downloads_root()),
        })
        return

    if action == "download":
        item_id = str(msg.get("id", ""))
        if not SAFE_ID_RE.match(item_id):
            send_msg({"event": "error", "id": item_id, "error": "Invalid task ID."})
            return
        try:
            safe_url = validate_http_url(str(msg.get("url", "")))
        except ValueError as exc:
            send_msg({"event": "error", "id": item_id, "error": str(exc)})
            return
        subfolder = str(msg.get("subfolder", ""))

        def safe_worker():
            try:
                run_download(item_id, safe_url, subfolder)
            except Exception as exc:
                send_msg({"event": "error", "id": item_id, "error": f"Unexpected host error: {exc}"})

        t = threading.Thread(target=safe_worker, daemon=True)
        t.start()
        return

    if action == "cancel":
        item_id = str(msg.get("id", ""))
        with procs_lock:
            entry = active_procs.get(item_id)
            if entry:
                entry["canceled"] = True
                kill_process_tree(entry["proc"])
        send_msg({"event": "cancel_ack", "id": item_id})
        return

    if action == "reveal":
        raw_path = str(msg.get("path", ""))
        target = Path(raw_path)
        if not is_safe_media_path(target, get_downloads_root()):
            send_msg({"event": "error", "id": "", "error": "File is missing or outside Downloads."})
            return
        if os.name == "nt":
            subprocess.Popen(
                ["explorer.exe", f"/select,{target.resolve()}"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                shell=False,
                close_fds=True,
            )
        send_msg({"event": "reveal_ack", "ok": True})
        return

    send_msg({"event": "error", "id": "", "error": f"Unknown action: {action}"})


def shutdown_all() -> None:
    with procs_lock:
        entries = list(active_procs.values())
    for entry in entries:
        entry["canceled"] = True
        kill_process_tree(entry["proc"])


def main() -> int:
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

    try:
        while True:
            msg = read_msg()
            if msg is None:
                break
            handle_request(msg)
    except (ValueError, json.JSONDecodeError) as exc:
        send_msg({"event": "error", "id": "", "error": str(exc)})
        return 1
    finally:
        shutdown_all()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
