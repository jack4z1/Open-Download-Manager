# Open Download Manager

A **Manifest V3** browser extension for **Chrome 121+, Edge, Brave, Opera, Vivaldi, and Firefox 121+** — saves images, GIFs, direct videos, and (with the optional local helper) **non-DRM streaming videos** from YouTube, Pinterest HLS, Reddit, X/Twitter, Instagram, TikTok, Vimeo, and more.

100% free, open-source, private, zero ads, zero tracking, zero API keys, and zero external JS libraries.

## Features
- **Direct media downloads:** JPG, JPEG, PNG, WEBP, BMP, AVIF, GIF, MP4, WEBM, MOV, MKV, AVI, M4V, OGV (no SVG).
- **Streaming video engine (optional, local on your PC):** connects to `native-host/odm_host.py` running official **`yt-dlp` + `ffmpeg`** over Chrome/Firefox Native Messaging. Works with right-click on streaming videos, **"Download page video with Open Download Manager"** on any page, or the **Page video** button in the popup. *(DRM-protected streams like Netflix, Disney+, or Prime Video are not supported.)*
- **Pinterest direct MP4 fast-path:** on Pinterest Pin pages, checks for a direct `https://*.pinimg.com/videos/...mp4` link first; falls back to the local `yt-dlp` + `ffmpeg` helper for HLS-only pins.
- **Queue & full dashboard (`dashboard.html`):** download limit (1–6), progress, speed, status, pause/resume, cancel (including during checks), retry, duplicate skipping, show in folder, search, sort, filters, and startup recovery.
- **Optional per-type subfolders** (`Images/`, `GIFs/`, `Videos/`) under your chosen subfolder inside `Downloads/` without changing your browser's own download folder.
- **Right-click on media links** via a separate context menu item (`targetUrlPatterns` limited to allowed media extensions so endpoints like `/image.php` and `/render.jsp` keep their menu item).
- **Threat-list warning banner** when the HaGeZi TIF Mini list is empty or more than 3 days old.

---

## How to Use

1. Right-click any image, GIF, or video on a webpage.
2. Select **`Download with "Open Download Manager"`**.
3. Open the toolbar popup (or **Dashboard**) to see progress, speed, status, history, **Pause / Resume**, **Cancel**, **Retry**, **Remove**, and **Show in folder**.

Files save as standard **single-stream downloads** into your browser's default Downloads folder, or into a subfolder you choose inside Downloads (without changing your browser's own download folder setting).

### Allowed Formats
- **Images & GIF:** `JPG`, `JPEG`, `PNG`, `WEBP`, `BMP`, `AVIF`, `GIF`
- **Videos:** `MP4`, `WEBM`, `MOV`, `MKV`, `AVI`, `M4V`, `OGV`
- **Not allowed:** `SVG`, generic `blob:` streams, DRM-protected videos, and non-base64 `data:` URLs.
- **Pinterest videos:** Because Pinterest's web player uses `blob:`/HLS streams, right-clicking a video on a **Pinterest Pin page** (`pinterest.com/pin/...` or `pin.it/...`) looks up that Pin's official direct `https://*.pinimg.com/videos/...mp4` link and runs it through all the exact same safety checks. (On the home feed, open the Pin in its own tab first.) All other `blob:`/DRM sites remain blocked.

---

## Security Checks (Free, Open-Source, No API Key)

1. **HaGeZi Threat Intelligence Feed (Mini)** — checked against both the original URL domain and any redirected domain. Cached locally (`tifRaw` stored separately from `tifMeta`, memoized in memory). Updates reject non-OK statuses, unexpected redirects, HTML/JSON/XML responses, excessive non-domain lines, and tiny responses (< 20,000 domains) without overwriting a good cached list.
2. **Raw Filename & URL Sanitizing** — checks the *original* uncleaned filename (from URL path and `Content-Disposition`) for direction-override and invisible spoofing characters, dangerous final extensions, and suspicious double extensions (e.g. `photo.exe.jpg`, `photo.e\u200Dxe.jpg`). Allows legitimate emoji/script joiners (e.g. `👨‍👩‍👧.jpg` — stripping ZWJ/ZWNJ only as a fallback if Chrome rejects them with `"Invalid filename"`), middle dot (`col·lecció.jpg`), domain-style names (`www.site.com.jpg`), and server endpoints ending in `.php`/`.asp`/`.aspx`/`.jsp` (naming the saved file from its detected type).
3. **File Signature (Magic-Byte) Pre-Check + Post-Download Extension Check** — optional strict toggle (ON by default). Reads up to the first 256 bytes, rejects executables/archives/PDFs/HTML/SVG/XML/scripts, and names the download from the detected type. When **Strict signature check** is ON, any HTTP error (such as 403/500), timeout, or network error during the check blocks the file and reports the HTTP status clearly instead of a generic signature mismatch. **After completion**, the extension also checks the real filename returned by `downloads.search`: if a server swapped `Content-Type` so the browser saved a disallowed extension (e.g. `.pdf`, `.html`, `.apk`), the file is deleted via `removeFile` and marked blocked; if the saved extension is allowed but differs (e.g. `.jpg` instead of `.webp`), it is kept and the UI updates to show the real saved filename.
4. **Browser Safe Browsing Monitoring** — explicitly maps all 24 documented Chrome `downloads.DangerType` values (plus unknown future values). Confirmed malicious/policy-blocked files are canceled and removed. Safe, accepted, `deepScannedSafe`, `allowlistedByPolicy`, `asyncScanning`, and warning/cloud-redirect statuses are **never** blindly deleted.

### Important Limitation — Signature Check Is Not a Guarantee

> **Read carefully:** The file signature (magic-byte) pre-check is a **best-effort filter, not a security guarantee**.
> It inspects only the first bytes returned by a separate pre-check request. A malicious server can return valid image or video bytes to the pre-check and send a completely different (even malicious) file to the actual browser download (*time-of-check / time-of-use*). Keep your browser's Safe Browsing and operating system antivirus enabled.

---

## Installation

### Chrome / Edge / Brave / Opera / Vivaldi
1. Unzip `open-download-manager-merged.zip` into a permanent folder (or point to `extension/`).
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`, etc.).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the folder containing `manifest.json`.

### Firefox 121+ (Temporary Install)
1. Unzip `open-download-manager-merged.zip` (or point to `extension/`).
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `manifest.json`.

> **Firefox compatibility note:** `manifest.json` includes `browser_specific_settings.gecko.data_collection_permissions: { "required": ["none"] }`, which Mozilla introduced in Firefox 140 (Android 142), while keeping `strict_min_version: "121.0"` per requirements. Because the single package also includes Chrome's `background.service_worker`, `addons-linter` reports **0 errors, 0 notices, and 3 expected cross-browser/min-version warnings**.
>
> **Firefox `data:` URLs:** Firefox rejects raw `data:` URIs in `downloads.download()`, so on Firefox the extension converts validated base64 `data:` images/videos into temporary `Blob` object URLs in the background event page and revokes them as soon as the download completes, fails, or is canceled.

---

## Known Notes

- **Browser MIME renaming:** When a server serves WEBP bytes from a `.jpg` URL *and* explicitly sends `Content-Type: image/jpeg`, Chrome 159 saves `fake-jpg.jpg` on disk (Firefox 162 keeps `fake-jpg.webp`). The extension keeps the allowed file and updates the queue/history display to show the real filename saved on disk. If the browser instead saves a *disallowed* extension (e.g. `.pdf`, `.html`, `.apk`), the extension deletes it and marks the item blocked.
- **Emoji joiners on Chrome:** Chrome's `downloads.download({ filename })` rejects ZWJ/ZWNJ (`\u200D`/`\u200C`) with `"Invalid filename"`, so the extension tries the exact name first and retries once with joiners stripped (e.g. `👨‍👩‍👧.jpg` → `👨👩👧.jpg`).
- **Inline `data:` URLs & Retry:** Full `data:` URLs are never persisted in `storage.local` (history displays `[inline omitted]`). Regular HTTP/HTTPS URLs over 2,048 characters are truncated only for display (`url`) while the full URL is kept (`fullUrl`) for duplicate checks and Retry.

---

## Enable Streaming Videos (Optional Local Helper)

1. Install **`yt-dlp`** and **`ffmpeg`** (already installed via `winget` on this setup, or run: `winget install yt-dlp.yt-dlp`).
2. Run PowerShell in `native-host\`:
   ```powershell
   .\install.ps1 -ExtensionId YOUR_CHROME_EXTENSION_ID
   ```
   *(Replace `YOUR_CHROME_EXTENSION_ID` with the 32-letter ID shown on `chrome://extensions`.)*
3. Reload **Open Download Manager** in `chrome://extensions`. The **Protection** tab should show **`Connected · yt-dlp + ffmpeg ready`**.
4. To remove the helper later, run `.\native-host\uninstall.ps1`.

> **Safety guarantees in the local helper:** Strict `http`/`https` URL checks, `--` argument separator, `shell=False`, `--no-config`, `--no-exec`, `--no-cookies-from-browser`, `--no-playlist`, `--max-filesize 2G`, subfolder path-traversal blocking (`is_relative_to(Downloads)`), post-download allowed-extension enforcement (deletes unexpected file types), `stdin=DEVNULL` / `close_fds=True`, and full process-tree cleanup on cancel or browser exit.

## Files in the Extension Zip

Only the runtime files needed to run the extension are packaged:
- `manifest.json`
- `shared.js`
- `icons.js`
- `background.js`
- `ui.js`
- `styles.css`
- `popup.html`
- `dashboard.html`
- `icons/icon16.png`, `icons/icon32.png`, `icons/icon48.png`, `icons/icon128.png`
