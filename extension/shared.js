(function (root) {
  "use strict";

  const MENU_ID = "odm-download-media";
  const MENU_TITLE = 'Download with "Open Download Manager"';
  const MENU_LINK_ID = "odm-download-media-link";
  const MENU_LINK_TITLE = 'Download linked media with "Open Download Manager"';
  const MENU_PAGE_ID = "odm-download-page-video";
  const MENU_PAGE_TITLE = 'Download page video with "Open Download Manager"';
  const NATIVE_HOST_NAME = "com.open_download_manager.host";
  const ALARM_TIF = "odm-refresh-tif";
  const ALARM_QUEUE = "odm-queue-housekeeping";

  const MAX_HISTORY = 150;
  const MAX_HISTORY_URL_LEN = 2048;
  const PEEK_BYTES = 256;
  const FETCH_TIMEOUT_MS = 12000;
  const TIF_FETCH_TIMEOUT_MS = 30000;
  const SCAN_STALE_MS = 60000;
  const TIF_STALE_MS = 90000;
  const TIF_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const TIF_WARN_AGE_MS = 3 * 24 * 60 * 60 * 1000; // Warn when threat list > 3 days old
  const MIN_TIF_DOMAINS = 20000;

  // Guard rails for inline base64 data: URLs (~12 MB decoded max)
  const MAX_DATA_URL_LENGTH = 15 * 1024 * 1024;
  const MAX_DATA_BYTES = 12 * 1024 * 1024;

  // HaGeZi Threat Intelligence Feed (Mini) — domains-only, free, open-source, no API key
  const TIF_URLS = [
    "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/tif.mini-onlydomains.txt",
    "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/tif.mini-onlydomains.txt"
  ];
  const TIF_ALLOWED_HOSTS = /(^|\.)(githubusercontent\.com|jsdelivr\.net)$/i;

  const DEFAULT_SETTINGS = {
    subfolder: "", // Empty = default browser Downloads folder
    strictScan: true, // Best-effort magic-byte header pre-check
    maxConcurrent: 3, // 1..6 simultaneous downloads
    skipDuplicates: true, // Skip adding the same URL while already open in queue
    perTypeSubfolders: false // Off by default; saves into Images/, GIFs/, or Videos/
  };

  const CATEGORY_SUBFOLDERS = {
    image: "Images",
    gif: "GIFs",
    video: "Videos"
  };

  const ALLOWED_EXTS = {
    jpg: "image",
    jpeg: "image",
    png: "image",
    webp: "image",
    bmp: "image",
    avif: "image",
    gif: "gif",
    mp4: "video",
    webm: "video",
    mov: "video",
    mkv: "video",
    avi: "video",
    m4v: "video",
    ogv: "video"
  };

  // Match patterns used ONLY on the separate media-link context menu item
  // (never on the image/video item, so /image.php and /render.jsp keep their menu item).
  const LINK_TARGET_URL_PATTERNS = [];
  for (const ext of Object.keys(ALLOWED_EXTS)) {
    const up = ext.toUpperCase();
    LINK_TARGET_URL_PATTERNS.push(`*://*/*.${ext}`, `*://*/*.${ext}?*`);
    LINK_TARGET_URL_PATTERNS.push(`*://*/*.${up}`, `*://*/*.${up}?*`);
  }

  const EXT_TO_MIME = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    bmp: "image/bmp",
    avif: "image/avif",
    gif: "image/gif",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    m4v: "video/x-m4v",
    ogv: "video/ogg"
  };

  const DANGEROUS_FINAL_EXTS = new Set([
    "exe", "dll", "bat", "cmd", "com", "scr", "pif", "msi", "msp", "mst",
    "ps1", "psm1", "vbs", "vbe", "js", "jse", "mjs", "wsf", "wsh",
    "hta", "cpl", "jar", "sh", "bash", "zsh", "ksh", "command", "apk",
    "dmg", "pkg", "deb", "rpm", "appimage", "lnk", "iso", "img", "sys",
    "reg", "inf", "scf", "url", "gadget", "action", "bin",
    "svg", "svgz", "html", "htm", "xhtml", "php", "asp", "aspx", "jsp"
  ]);

  // Server-side script endpoints in URLs often serve real media (e.g. /image.php?id=1, /render.jsp).
  // Ignored ONLY when checking URL paths — still blocked in Content-Disposition filenames.
  const URL_ENDPOINT_EXTS = new Set(["php", "asp", "aspx", "jsp"]);

  // Blocked when appearing as an inner extension (e.g. photo.exe.jpg, photo.svg.jpg).
  // Deliberately excludes "com" so domain-style names like www.site.com.jpg are allowed.
  const DANGEROUS_INNER_EXTS = new Set([
    "exe", "dll", "bat", "cmd", "scr", "pif", "msi", "msp", "mst",
    "ps1", "psm1", "vbs", "vbe", "js", "jse", "mjs", "wsf", "wsh",
    "hta", "cpl", "jar", "sh", "bash", "zsh", "ksh", "command", "apk",
    "dmg", "pkg", "deb", "rpm", "appimage", "lnk", "iso", "img", "sys",
    "reg", "inf", "scf", "url", "gadget", "action",
    "svg", "svgz", "html", "htm", "xhtml", "php", "asp", "aspx", "jsp"
  ]);

  const MP4_BRANDS = new Set([
    "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
    "mp41", "mp42", "avc1", "mp71", "f4v ", "dash",
    "MSNV", "mmp4", "ndas", "ndsc", "ndsh", "ndsm",
    "ndsp", "ndss", "ndxc", "ndxh", "ndxm", "ndxp", "ndxs"
  ]);

  const M4V_BRANDS = new Set(["M4V ", "M4VH", "M4VP"]);

  // Catches BiDi overrides/isolates, zero-width space, BOM, C0/C1 controls, soft hyphen,
  // line/paragraph separators, and visually deceptive dot substitutes.
  // Deliberately ALLOWS ZWJ (\u200D) / ZWNJ (\u200C) (used in emoji like 👨‍👩‍👧 and scripts),
  // middle dot (\u00B7, e.g. col·lecció.jpg), and narrow NBSP (\u202F, macOS screenshots).
  const HIDDEN_UNICODE_REGEX = /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B\u200E\u200F\u2024\u2028-\u202E\u2060-\u206F\u2219\u3164\uFEFF\uFFA0]/;
  const HIDDEN_UNICODE_STRIP_REGEX = new RegExp(HIDDEN_UNICODE_REGEX.source, "g");
  const JOINER_CHARS_REGEX = /[\u200C\u200D]/g;
  const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
  const DOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

  // Full Chrome downloads.DangerType policy table (24 documented enum values).
  // Actions:
  //   "allow"   — safe / accepted / verified safe / allowlisted
  //   "pending" — browser is still scanning or awaiting scan prompt (never delete!)
  //   "warn"    — cautionary/informational (warn user, keep file intact)
  //   "block"   — confirmed danger or security policy block (cancel + removeFile)
  //   "cloud"   — enterprise redirect to Drive/OneDrive (do not delete)
  const DANGER_POLICY = {
    safe: { action: "allow", label: "" },
    accepted: { action: "allow", label: "Accepted by user" },
    deepScannedSafe: { action: "allow", label: "Safe Browsing deep scan passed" },
    allowlistedByPolicy: { action: "allow", label: "Allowlisted by browser policy" },

    asyncScanning: { action: "pending", label: "Safe Browsing scan in progress..." },
    asyncLocalPasswordScanning: { action: "pending", label: "Local password scan in progress..." },
    promptForScanning: { action: "pending", label: "Browser is asking to scan this file..." },
    promptForLocalPasswordScanning: { action: "pending", label: "Browser is asking to scan this password-protected file..." },

    uncommon: { action: "warn", label: "Browser warning: uncommon download (kept — review before opening)." },
    passwordProtected: { action: "warn", label: "Browser warning: password-protected file could not be scanned." },
    sensitiveContentWarning: { action: "warn", label: "Enterprise policy warning: sensitive content flagged." },
    deepScannedFailed: { action: "warn", label: "Browser deep scan could not complete (file kept — review before opening)." },

    forceSaveToGdrive: { action: "cloud", label: "Routed to Google Drive by browser enterprise policy." },
    forceSaveToOnedrive: { action: "cloud", label: "Routed to OneDrive by browser enterprise policy." },

    file: { action: "block", label: "suspicious filename" },
    url: { action: "block", label: "known malicious URL" },
    content: { action: "block", label: "known malicious file content" },
    host: { action: "block", label: "known malware-distributing host" },
    unwanted: { action: "block", label: "potentially unwanted software" },
    deepScannedOpenedDangerous: { action: "block", label: "deep scan flagged this file as dangerous" },
    accountCompromise: { action: "block", label: "account compromise protection alert" },
    sensitiveContentBlock: { action: "block", label: "blocked by enterprise sensitive-content policy" },
    blockedTooLarge: { action: "block", label: "blocked because file exceeds browser scan size limit" },
    blockedScanFailed: { action: "block", label: "blocked because required browser security scan failed" }
  };

  function classifyDangerType(danger) {
    if (!danger) return { action: "allow", label: "" };
    if (Object.prototype.hasOwnProperty.call(DANGER_POLICY, danger)) {
      return DANGER_POLICY[danger];
    }
    return {
      action: "warn",
      label: `Browser protection status "${danger}" (file kept — check your browser's Downloads page).`
    };
  }

  function isOpenStatus(status) {
    return (
      status === "scanning" ||
      status === "waiting" ||
      status === "downloading" ||
      status === "paused" ||
      status === "checking_browser"
    );
  }

  function isActiveStatus(status) {
    return status === "downloading" || status === "paused" || status === "checking_browser";
  }

  function isFinishedOrFailedStatus(status) {
    return !isOpenStatus(status);
  }

  function summarizeHistoryUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return "";
    if (/^data:/i.test(rawUrl)) {
      const commaIdx = rawUrl.indexOf(",");
      const header = commaIdx !== -1 ? rawUrl.slice(0, Math.min(commaIdx, 64)) : "data:";
      return `${header},[inline omitted]`;
    }
    if (rawUrl.length > MAX_HISTORY_URL_LEN) {
      return `${rawUrl.slice(0, MAX_HISTORY_URL_LEN)}…`;
    }
    return rawUrl;
  }

  function parseAndValidateThreatList(text) {
    if (typeof text !== "string" || !text.trim()) {
      return { ok: false, error: "Empty blocklist response." };
    }
    const lead = text.slice(0, 512).replace(/^\uFEFF/, "").trimStart().toLowerCase();
    if (
      lead.startsWith("<!doctype") ||
      lead.startsWith("<html") ||
      lead.startsWith("<head") ||
      lead.startsWith("<body") ||
      lead.startsWith("<?xml") ||
      lead.startsWith("<script") ||
      lead.startsWith("{")
    ) {
      return { ok: false, error: "Server returned HTML/JSON instead of a domain list." };
    }

    const lines = text.split(/\r?\n/);
    const set = new Set();
    let invalidLines = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim().toLowerCase();
      if (!line || line.startsWith("#") || line.startsWith("!")) continue;
      const cleaned = line.replace(/^\*\./, "").replace(/\.$/, "");
      if (/\s/.test(cleaned) || !DOMAIN_REGEX.test(cleaned)) {
        invalidLines++;
        continue;
      }
      set.add(cleaned);
    }

    const totalDataLines = set.size + invalidLines;
    if (totalDataLines > 0 && invalidLines / totalDataLines > 0.1) {
      return { ok: false, error: "Response contained too many non-domain lines." };
    }
    if (set.size < MIN_TIF_DOMAINS) {
      return {
        ok: false,
        error: `Unexpectedly small blocklist response (${set.size.toLocaleString()} domains).`
      };
    }
    return { ok: true, set };
  }

  root.ODMShared = {
    MENU_ID,
    MENU_TITLE,
    MENU_LINK_ID,
    MENU_LINK_TITLE,
    MENU_PAGE_ID,
    MENU_PAGE_TITLE,
    NATIVE_HOST_NAME,
    LINK_TARGET_URL_PATTERNS,
    ALARM_TIF,
    ALARM_QUEUE,
    MAX_HISTORY,
    MAX_HISTORY_URL_LEN,
    PEEK_BYTES,
    FETCH_TIMEOUT_MS,
    TIF_FETCH_TIMEOUT_MS,
    SCAN_STALE_MS,
    TIF_STALE_MS,
    TIF_MAX_AGE_MS,
    TIF_WARN_AGE_MS,
    MIN_TIF_DOMAINS,
    MAX_DATA_URL_LENGTH,
    MAX_DATA_BYTES,
    TIF_URLS,
    TIF_ALLOWED_HOSTS,
    DEFAULT_SETTINGS,
    CATEGORY_SUBFOLDERS,
    ALLOWED_EXTS,
    EXT_TO_MIME,
    DANGEROUS_FINAL_EXTS,
    URL_ENDPOINT_EXTS,
    DANGEROUS_INNER_EXTS,
    MP4_BRANDS,
    M4V_BRANDS,
    HIDDEN_UNICODE_REGEX,
    HIDDEN_UNICODE_STRIP_REGEX,
    JOINER_CHARS_REGEX,
    WINDOWS_RESERVED,
    DOMAIN_REGEX,
    DANGER_POLICY,
    classifyDangerType,
    isOpenStatus,
    isActiveStatus,
    isFinishedOrFailedStatus,
    summarizeHistoryUrl,
    parseAndValidateThreatList
  };
})(globalThis);
