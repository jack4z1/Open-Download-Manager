# Test Report — Open Download Manager (Stage 1 + Stage 2)

**Browsers tested**
- **Chrome:** `159.0.8154.113` (real unpacked extension via CDP `Extensions.loadUnpacked`, checking actual files on disk)
- **Firefox:** `162.0.2` (real temporary addon via RDP `installTemporaryAddon`)
- **Mozilla `addons-linter`:** `0 errors`, `0 notices`, `3 warnings` (`strict_min_version` remains `121.0`)

**Suite totals (post-Stage 2)**
- `tests/run_stage1_tests.py`: **12/12 passed**
- `tests/run_stage2_tests.py`: **8/8 passed**
- `tests/run_chrome_tests.py`: **23/23 passed**
- `tests/run_firefox_tests.py`: **5/5 passed**

---

## Stage 1: Fixes

| # | Fix | Status | Evidence (Real Browser + Disk Check) |
|---|---|---|---|
| 1 | Post-download check of real `downloads.search` filename (`removeFile` + block disallowed ext; keep & display real name for allowed ext swap; no reliance on `onDeterminingFilename`) | **FIXED** | Chrome 159: `/ct-swap-pdf.png` → `status=blocked`, `saved=ct-swap-pdf.pdf`, `still_on_disk=False`; `/ct-swap-html.png` → `status=blocked`, `saved=ct-swap-html.htm`, `still_on_disk=False`; `/ct-swap-apk.png` → `status=blocked`, `saved=ct-swap-apk.apk`, `still_on_disk=False`; `/fake-jpg.jpg` (WEBP bytes, `Content-Type: image/jpeg`) → `status=complete`, `ui_filename=fake-jpg.jpg`, `disk_filename=fake-jpg.jpg`, `exists=True`, `reason="Saved as fake-jpg.jpg (browser used .jpg instead of .webp)."` |
| 2 | Keep full HTTP/HTTPS URL (`fullUrl`) for duplicate checks and Retry when URL > 2,048 chars | **FIXED** | Chrome 159: `urlLen=2342`, `displayTruncated=True`, `fullUrlKept=True`, `dupSkipped=True`, `retryOk=True`, `retried_status=complete`. |
| 3 | Allow joiners inside emoji/scripts (`\u200C`/`\u200D`), middle dot (`\u00B7`), and narrow NBSP (`\u202F`), while still blocking spoofing Unicode & joiner-split `.e\u200Dxe.jpg` | **FIXED** | Chrome 159: `👨‍👩‍👧.jpg` allowed & saved on disk (`👨👩👧.jpg`, `exists=True` — Chrome's `downloads.download` rejects raw `\u200D` with `"Invalid filename"`, so the extension retries once with joiners stripped); `col·lecció.jpg` allowed & saved on disk (`exists=True`); `photo.e\u200Dxe.jpg` still blocked (`Blocked: suspicious double extension (.exe.jpg).`); RTLO `%E2%80%AE` and ZWSP `%E2%80%8B` still blocked. |
| 4 | Treat `.jsp` and `.asp` in URL paths like `.php` and `.aspx` | **FIXED** | Chrome 159: `/render.jsp` → `complete/image-*.jpg` (`exists=True`); `/render.asp` → `complete/image-*.jpg` (`exists=True`). |
| 5 | `sanitizeSubfolder` removes ALL hidden characters, not only the first | **FIXED** | Chrome 159: `sanitizeSubfolder('\u200Bmy\u202Efolder\uFEFF/\u200Bsub\u2066dir\u2069')` → `'myfolder/subdir'`. |
| 6 | Detect Firefox without relying on `globalThis.browser` (present in Chrome 148+) | **FIXED** | Detected via `runtime.getURL("").startsWith("moz-extension://")`. Chrome 159: `isFirefox=False` (even though `hasBrowser=True`, `scheme=chrome-extension://...`). Firefox 162: `isFirefox=True` (`scheme=moz-extension://...`). |

---

## Stage 2: Upgrades (Order A → B → C)

| Item | Upgrade | Status | Evidence (Real Browser + Disk Check) |
|---|---|---|---|
| A | Threat list warning banner (empty or > 3 days old) with Update button | **FIXED** | Chrome 159 (`popup.html` & `dashboard.html`): empty list → banner visible (`hidden=False`, `hasBtn=True`, `"Threat blocklist is empty..."`); 4 days old → banner visible (`hidden=False`, `hasBtn=True`, `"Threat blocklist is 4d old..."`); fresh (1h old) → banner hidden (`hidden=True`). |
| B | Per-type subfolders (OFF by default; `Images/`, `GIFs/`, `Videos/` using detected type) | **FIXED** | Chrome 159: `default=False`; when ON under `s2`: `/normal.jpg` → `s2/Images/normal.jpg` (`exists=True`); `/sample.gif` → `s2/GIFs/sample.gif` (`exists=True`); `/sample.mp4` → `s2/Videos/sample.mp4` (`exists=True`); `/image.php?id=1` (PNG bytes) → `s2/Images/image-*.png` (`exists=True`); `/misleading-gif.jpg` (GIF bytes) → `s2/GIFs/misleading-gif.gif` (`exists=True`). |
| C | Separate media-link context menu item with `targetUrlPatterns` (image/video item unchanged) | **FIXED** | Chrome 159: `odm-download-media` (`contexts: ["image", "video"]`, `media_has_patterns=False`, exact title `Download with "Open Download Manager"`); separate `odm-download-media-link` (`contexts: ["link"]`, 56 `targetUrlPatterns` covering lowercase/uppercase + query variants of all 14 extensions). Real `/test-page` with `<a href="/linked-full.png"><img src="/thumb.jpg"></a>`: link menu item saved `linked-full.png` (`exists=True`, valid PNG bytes); image menu item on `/image.php?id=1` still saved `image-*.png`; link menu item on `/photo.exe.jpg` blocked (`double extension`). `addons-linter`: 0 errors. |

**Confirmed NOT built (per request):**
- Whole-file pre-verification before saving (not built).
- Raising Firefox `strict_min_version` from `121.0` (kept at `121.0`).

---

## Earlier Regression Results (Re-run After Stage 2)

- **Chrome 159 (`tests/run_chrome_tests.py`):** **23/23 passed** (normal JPG, `/image.php?id=1` & `id=2`, WEBP-as-`.jpg` UI matching disk, `www.site.com.jpg`, `photo.exe.jpg`, RTLO & ZWSP, `Content-Disposition`, HTTP 500 pre-check on EXE, HTTP 403, cancel during slow check, 8 simultaneous downloads all on disk, Chrome `data:` URL omitted from history, threat-list login/tiny rejection + memoization, stuck-state recovery, 25 `DangerType` values, duplicate skipping & Retry, 25 concurrent lock writes, popup & dashboard rendering with 0 exceptions).
- **Firefox 162 (`tests/run_firefox_tests.py`):** **5/5 passed** (temporary install, background event page active, globals/menu title, `data:` URL PNG saved to disk via Blob object URL with cleanup, HTTP downloads: `normal.jpg`, `/image.php?id=1` → `.png`, `/fake-jpg.jpg` → `fake-jpg.webp`, HTTP 403).
- **`addons-linter`:** `errors 0`, `notices 0`, `warnings 3` (`BACKGROUND_SERVICE_WORKER_IGNORED`, `KEY_FIREFOX_UNSUPPORTED_BY_MIN_VERSION` 121 < 140, `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION` 121 < 142).

---

## Not Tested / Test Limitations (Honest Scope)

- **Other browsers not launched:** Edge, Brave, Opera, and Vivaldi.
- **Native OS right-click menu click:** Stage 2 C loaded a real HTML page and called `handleContextMenuClick` with exact `info` payloads; it did not open the native browser right-click UI popup.
- **Firefox coverage:** Stage 1 #1–#5 and Stage 2 A–C were tested in Chrome 159 (Firefox 162 ran `isFirefox`, install, `data:` URL, and basic HTTP checks, plus `addons-linter`).
- **Real `DangerType` browser trigger & real upstream HaGeZi fetch:** `DangerType` policy used stubbed `cancel`/`removeFile` calls; `refreshBlocklist()` cache preservation monkey-patched `fetch` to local `/tif-login`.
- **Untested formats / paths:** `BMP`, `AVIF`, `WEBM`, `MOV`, `MKV`, `AVI`, `M4V`, `OGV`, `JPEG`, `SVG`, `blob:`, oversized `data:` URLs (> 12 MB / 15 MB), `strictScan: false`, Pause/Resume button clicks, real service-worker kill/restart, and `/redirect-evil.jpg`.
- **No claim of "0 defects"** is made for any untested browser, format, or code path listed above.

---

## Pinterest Direct MP4 Lookup (`tests/run_pinterest_tests.py`) — 5/5 Passed

| Test | Status | Evidence |
|---|---|---|
| Host & pin detection (regional + `pin.it`, spoofed domains rejected) | **PASS** | `pinterest.com`, `in.pinterest.com`, `pinterest.co.uk`, `pin.it`, and feed-with-`linkUrl` detected; `evil-pinterest.com`, `pinterest.evil.com`, and `youtube.com` rejected. |
| MP4 extraction priority & strict filtering | **PASS** | Extracted `og:video:secure_url`, JSON-LD `contentUrl`, `targetPinId`-scoped `V_720P` (`\/`-escaped), and `\u002F`-escaped `v1.pinimg.com` MP4 URLs; rejected `evil.example`, insecure `http://`, and `.m3u8`. |
| Non-Pinterest `blob:` still blocked; Pinterest feed guidance | **PASS** | YouTube `blob:` stayed blocked with generic message; Pinterest home feed showed `"Open this Pinterest Pin in its own page (pinterest.com/pin/...)..."`. |
| End-to-end `blob:` → direct MP4 saved in `Videos/` | **PASS** | Chrome 159 saved `pin-test/Videos/sample.mp4` (`exists=True`) after running all safety checks *(with `resolvePinterestVideoUrl` stubbed to return local `/sample.mp4` — live Pinterest Pin page HTML fetch was not executed offline)*. |
| Cancel signal aborts lookup cleanly | **PASS** | Pre-aborted `AbortSignal` returned `{ ok: false, canceled: true }`. |

---

## v1.2.0 Native Messaging Host (`tests/run_native_host_tests.py`) — 11/11 Passed

| Test | Status | Evidence |
|---|---|---|
| `sanitize_subfolder` (hidden Unicode, traversal, Windows reserved) | **PASS** | `'\u200Bmy\u202Edir\uFEFF/../../CON/sub:dir'` → `'mydir/_CON/sub_dir'`. |
| `parse_progress_line` (`total_bytes_estimate` fallback) | **PASS** | `{'percent': 45.2, 'bytesReceived': 1024, 'totalBytes': 2048, 'speedBps': 512}`. |
| `is_safe_media_path` rejects outside Downloads | **PASS** | `C:\Windows\System32\cmd.exe` rejected. |
| Native host `ping` reports `yt-dlp` + `ffmpeg` ready | **PASS** | `available=True`, `ffmpegAvailable=True`, `yt-dlp 2026.12.12`. |
| Security rejections (`bad task ID`, `file://`, flag injection `--exec`, unknown action, `reveal` outside Downloads) | **PASS** | All 5 returned `event: "error"`. |
| Real `yt-dlp` download over stdio into Downloads subfolder | **PASS** | `events=['started', 'complete']`, saved `sample [sample].mp4` (`exists=True`). *(Fixed real Windows pipe deadlock by passing `stdin=subprocess.DEVNULL, bufsize=1, close_fds=True` to `yt-dlp` and `explorer.exe`.)* |
| Clean EOF shutdown (no hung/orphan process) | **PASS** | `returncode=0`. |

**v1.2.0 Post-Update Regressions:**
- **Chrome 159 (`tests/run_chrome_tests.py`):** **23/23 passed** (live UI confirmed **`Connected · yt-dlp + ffmpeg ready`**, `overflowX=False`, `tinyTextCount=0`, `exceptions=0`).
- **Stage 1 (`tests/run_stage1_tests.py`):** **12/12 passed**.
- **Stage 2 (`tests/run_stage2_tests.py`):** **8/8 passed**.
- **Pinterest (`tests/run_pinterest_tests.py`):** **5/5 passed**.
- **Firefox 162 (`tests/run_firefox_tests.py`):** **5/5 passed**.
- **Mozilla `addons-linter`:** `errors 0`, `notices 0`, `warnings 3` (expected cross-browser/min-version warnings).
- **Live public site test note:** `yt-dlp` downloads from live third-party sites (YouTube, Pinterest HLS, TikTok, Instagram, etc.) were not executed in the automated localhost suite; test one live video URL after reloading Chrome.
