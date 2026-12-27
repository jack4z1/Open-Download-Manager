"use strict";

if (typeof importScripts === "function") {
  importScripts("shared.js", "icons.js");
}

const api = globalThis.browser ?? globalThis.chrome;
// Chrome 148+ exposes globalThis.browser, so detect Firefox via extension URL scheme.
const isFirefox = (() => {
  try {
    return Boolean(api?.runtime?.getURL && api.runtime.getURL("").startsWith("moz-extension://"));
  } catch {
    return false;
  }
})();
const S = globalThis.ODMShared;
const ICONS = globalThis.ODMIcons;

// In-memory state (never persisted as bloated blobs)
let tifSet = null;
let tifLoadPromise = null;
let tifRefreshPromise = null;
let stateLock = Promise.resolve();
let badgeTimer = null;
let pumping = false;
let pumpAgain = false;
let progressPollTimer = null;

const preflightControllers = new Map(); // itemId -> AbortController
const activeScans = new Set(); // itemId currently running pre-scan
const activeStreams = new Set(); // itemId currently downloading via native yt-dlp host
const streamLiveProgress = new Map(); // itemId -> { bytesReceived, totalBytes, speedBps, percent }
const canceledItems = new Set(); // itemId canceled before/during start
const pendingDataUrls = new Map(); // itemId -> raw data: URL (in-memory only!)
const firefoxObjectUrls = new Map(); // downloadId -> { url, itemId }

let nativePort = null;
let nativePortReady = null;
const pendingPings = [];

// ---------- Native Messaging Bridge (optional local yt-dlp + ffmpeg helper) ----------

function connectNativePort() {
  if (nativePort) return nativePort;
  if (!api.runtime?.connectNative) return null;
  try {
    const port = api.runtime.connectNative(S.NATIVE_HOST_NAME);
    port.onMessage.addListener((msg) => {
      handleNativeEvent(msg).catch(() => {});
    });
    port.onDisconnect.addListener(() => {
      const errMsg = api.runtime?.lastError?.message || "Local stream engine disconnected.";
      nativePort = null;
      nativePortReady = null;
      while (pendingPings.length > 0) {
        pendingPings.shift().resolve({ available: false, error: errMsg });
      }
      if (activeStreams.size > 0) {
        const dropped = Array.from(activeStreams);
        activeStreams.clear();
        for (const id of dropped) streamLiveProgress.delete(id);
        withLock(async () => {
          const history = await readHistoryRaw();
          let changed = false;
          for (let i = 0; i < history.length; i++) {
            if (!dropped.includes(history[i].id) || !S.isOpenStatus(history[i].status)) continue;
            history[i] = {
              ...history[i],
              status: "interrupted",
              reason: "Local stream engine disconnected. Use Retry to try again.",
              speedBps: 0,
              updatedAt: Date.now()
            };
            changed = true;
          }
          if (changed) await writeHistoryRaw(history);
        }).then(() => broadcast({ type: "state-updated" }));
      }
    });
    nativePort = port;
    return port;
  } catch {
    return null;
  }
}

function pingNativeHost(timeoutMs = 2500) {
  const port = connectNativePort();
  if (!port) {
    return Promise.resolve({ available: false, error: "Native Messaging unavailable." });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const idx = pendingPings.findIndex((p) => p.resolve === done);
      if (idx !== -1) pendingPings.splice(idx, 1);
      resolve({ available: false, error: "Local stream engine did not respond." });
    }, timeoutMs);
    function done(result) {
      clearTimeout(timer);
      resolve(result);
    }
    pendingPings.push({ resolve: done });
    try {
      port.postMessage({ action: "ping" });
    } catch (err) {
      const idx = pendingPings.findIndex((p) => p.resolve === done);
      if (idx !== -1) pendingPings.splice(idx, 1);
      clearTimeout(timer);
      resolve({ available: false, error: String(err?.message || err) });
    }
  });
}

async function handleNativeEvent(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.event === "pong") {
    nativePortReady = msg;
    while (pendingPings.length > 0) pendingPings.shift().resolve(msg);
    return;
  }
  const itemId = msg.id;
  if (!itemId) return;

  if (msg.event === "started") {
    await updateHistoryItem((x) => x.id === itemId, {
      status: "downloading",
      reason: msg.hasFfmpeg ? "Downloading stream (yt-dlp + ffmpeg)..." : "Downloading stream (yt-dlp)..."
    }, (cur) => cur.status !== "canceled");
    broadcast({ type: "state-updated" });
    return;
  }

  if (msg.event === "progress") {
    streamLiveProgress.set(itemId, {
      bytesReceived: msg.bytesReceived || 0,
      totalBytes: msg.totalBytes || -1,
      speedBps: msg.speedBps || 0,
      percent: Number.isFinite(msg.percent) ? msg.percent : 0
    });
    return;
  }

  // Terminal events clean up tracking maps cleanly (zero leaks)
  activeStreams.delete(itemId);
  streamLiveProgress.delete(itemId);
  canceledItems.delete(itemId);

  if (msg.event === "complete") {
    const ext = (msg.ext || "mp4").toLowerCase();
    await updateHistoryItem((x) => x.id === itemId, {
      filename: msg.filename || `video.${ext}`,
      savedPath: msg.savedPath || "",
      format: ext.toUpperCase(),
      category: S.ALLOWED_EXTS[ext] || "video",
      status: "complete",
      reason: "",
      totalBytes: msg.totalBytes || 0,
      bytesReceived: msg.totalBytes || 0,
      speedBps: 0
    });
    await setBadge("✓", "#16a34a", 4000);
    broadcast({ type: "state-updated" });
    return;
  }

  if (msg.event === "canceled") {
    await updateHistoryItem((x) => x.id === itemId, {
      status: "canceled",
      reason: "Canceled by user.",
      speedBps: 0
    });
    broadcast({ type: "state-updated" });
    return;
  }

  if (msg.event === "blocked") {
    const reason = msg.error || "Blocked: disallowed output file type.";
    await updateHistoryItem((x) => x.id === itemId, { status: "blocked", reason, speedBps: 0 });
    await setBadge("!", "#dc2626");
    await notify("Stream Blocked", reason, true);
    broadcast({ type: "state-updated" });
    return;
  }

  if (msg.event === "error") {
    const reason = msg.error || "Stream download failed.";
    await updateHistoryItem((x) => x.id === itemId, { status: "interrupted", reason, speedBps: 0 });
    await setBadge("!", "#dc2626");
    await notify("Stream Failed", reason, true);
    broadcast({ type: "state-updated" });
  }
}

async function startStreamDownload(pageUrl, { sourcePageUrl = "", isRetry = false } = {}) {
  let parsed;
  try {
    parsed = new URL(pageUrl);
  } catch {
    return { ok: false, error: "Invalid page URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Open a regular http/https webpage with a video to download." };
  }

  const settings = await getSettings();
  if (settings.skipDuplicates && !isRetry) {
    const history = await getHistory();
    const existing = history.find((x) => x.isStream && (x.fullUrl || x.url) === pageUrl && S.isOpenStatus(x.status));
    if (existing) {
      broadcast({ type: "state-updated", focusId: existing.id, toast: "Already downloading this stream." });
      return { ok: true, duplicate: true, id: existing.id };
    }
  }

  const blockedHost = await isDomainBlocked(parsed.hostname);
  const baseSubfolder = sanitizeSubfolder(settings.subfolder);
  const targetSubfolder = resolveTargetSubfolder(baseSubfolder, "video", settings.perTypeSubfolders);
  const itemId = makeItemId();

  if (blockedHost) {
    const reason = `Blocked: domain matched HaGeZi Threat Intelligence Feed (${blockedHost}).`;
    await addHistoryItem({
      id: itemId, downloadId: null, filename: parsed.hostname, subfolder: targetSubfolder,
      url: pageUrl, fullUrl: pageUrl, downloadUrl: "", sourcePageUrl,
      isDataUrl: false, isStream: true, format: "STREAM", category: "video",
      status: "blocked", reason, createdAt: Date.now()
    });
    await setBadge("!", "#dc2626");
    await notify("Download Blocked", reason, true);
    broadcast({ type: "state-updated" });
    return { ok: false, id: itemId, error: reason };
  }

  const hostStatus = await pingNativeHost();
  if (!hostStatus.available) {
    const reason = "Streaming video needs the local helper (yt-dlp + ffmpeg). Run native-host\\install.ps1, then reload the extension.";
    await addHistoryItem({
      id: itemId, downloadId: null, filename: parsed.hostname, subfolder: targetSubfolder,
      url: pageUrl, fullUrl: pageUrl, downloadUrl: "", sourcePageUrl,
      isDataUrl: false, isStream: true, format: "STREAM", category: "video",
      status: "blocked", reason, createdAt: Date.now()
    });
    await setBadge("!", "#dc2626");
    broadcast({ type: "state-updated" });
    return { ok: false, id: itemId, error: reason };
  }

  activeStreams.add(itemId);
  await addHistoryItem({
    id: itemId, downloadId: null, filename: `Video from ${parsed.hostname}`, subfolder: targetSubfolder,
    url: pageUrl, fullUrl: pageUrl, downloadUrl: "", sourcePageUrl,
    isDataUrl: false, isStream: true, format: "MP4", category: "video",
    status: "downloading", reason: "Starting local stream engine...", createdAt: Date.now(), cancelRequested: false
  });
  await setBadge("↓", "#2563eb");
  broadcast({ type: "state-updated" });

  try {
    connectNativePort().postMessage({
      action: "download",
      id: itemId,
      url: pageUrl,
      subfolder: targetSubfolder
    });
    return { ok: true, id: itemId, stream: true };
  } catch (err) {
    activeStreams.delete(itemId);
    const reason = `Could not contact local stream engine: ${String(err?.message || err)}`;
    await updateHistoryItem((x) => x.id === itemId, { status: "interrupted", reason });
    broadcast({ type: "state-updated" });
    return { ok: false, id: itemId, error: reason };
  }
}

class PreflightCanceledError extends Error {
  constructor() {
    super("Canceled");
    this.name = "PreflightCanceledError";
  }
}

function withLock(fn) {
  const next = stateLock.then(fn, fn);
  stateLock = next.catch(() => {});
  return next;
}

function makeItemId() {
  return `odm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------- Badge, Notifications & Broadcast ----------

async function setBadge(text, color, clearAfterMs = 0) {
  if (badgeTimer) {
    clearTimeout(badgeTimer);
    badgeTimer = null;
  }
  try {
    await api.action.setBadgeText({ text });
    if (color) await api.action.setBadgeBackgroundColor({ color });
    if (clearAfterMs > 0) {
      badgeTimer = setTimeout(() => {
        api.action.setBadgeText({ text: "" }).catch(() => {});
      }, clearAfterMs);
    }
  } catch {
    // Ignore badge errors
  }
}

async function notify(title, message, isError = false) {
  try {
    const iconUrl = await ICONS.createIconDataUrl(
      isError ? "#dc2626" : "#2563eb",
      isError ? "blocked" : "download"
    );
    await api.notifications.create({
      type: "basic",
      iconUrl,
      title,
      message
    });
  } catch {
    // Badge still reflects status if notifications are blocked
  }
}

function broadcast(msg) {
  try {
    const res = api.runtime.sendMessage(msg);
    if (res && typeof res.catch === "function") res.catch(() => {});
  } catch {
    // No popup/dashboard open
  }
}

function revokeFirefoxObjectUrl(downloadId) {
  const entry = firefoxObjectUrls.get(downloadId);
  if (!entry) return;
  firefoxObjectUrls.delete(downloadId);
  try {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(entry.url);
    }
  } catch {
    // Ignore revoke error
  }
}

// ---------- Locked Storage Helpers ----------

function clampMaxConcurrent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return S.DEFAULT_SETTINGS.maxConcurrent;
  return Math.min(6, Math.max(1, Math.round(num)));
}

async function readSettingsRaw() {
  const data = await api.storage.local.get("settings");
  const merged = { ...S.DEFAULT_SETTINGS, ...(data.settings || {}) };
  merged.subfolder = sanitizeSubfolder(merged.subfolder || "");
  merged.strictScan = merged.strictScan !== false;
  merged.skipDuplicates = merged.skipDuplicates !== false;
  merged.perTypeSubfolders = Boolean(merged.perTypeSubfolders);
  merged.maxConcurrent = clampMaxConcurrent(merged.maxConcurrent);
  return merged;
}

async function getSettings() {
  return readSettingsRaw();
}

const ALLOWED_SETTING_KEYS = new Set([
  "subfolder",
  "strictScan",
  "maxConcurrent",
  "skipDuplicates",
  "perTypeSubfolders"
]);

async function saveSettings(partial) {
  return withLock(async () => {
    const current = await readSettingsRaw();
    const safePartial = {};
    if (partial && typeof partial === "object") {
      for (const key of ALLOWED_SETTING_KEYS) {
        if (Object.prototype.hasOwnProperty.call(partial, key)) {
          safePartial[key] = partial[key];
        }
      }
    }
    const updated = { ...current, ...safePartial };
    updated.subfolder = sanitizeSubfolder(updated.subfolder || "");
    updated.strictScan = Boolean(updated.strictScan);
    updated.skipDuplicates = Boolean(updated.skipDuplicates);
    updated.perTypeSubfolders = Boolean(updated.perTypeSubfolders);
    updated.maxConcurrent = clampMaxConcurrent(updated.maxConcurrent);
    await api.storage.local.set({ settings: updated });
    return updated;
  });
}

async function readHistoryRaw() {
  const data = await api.storage.local.get("history");
  return Array.isArray(data.history) ? data.history : [];
}

async function writeHistoryRaw(history) {
  const trimmed = history.slice(0, S.MAX_HISTORY);
  await api.storage.local.set({ history: trimmed });
  return trimmed;
}

async function readDownloadMapRaw() {
  const data = await api.storage.local.get("downloadMap");
  return data.downloadMap && typeof data.downloadMap === "object" ? data.downloadMap : {};
}

async function getHistory() {
  return withLock(() => readHistoryRaw());
}

async function getHistoryItem(itemId) {
  return withLock(async () => {
    const history = await readHistoryRaw();
    return history.find((x) => x.id === itemId) || null;
  });
}

async function findItemByDownloadId(downloadId) {
  if (downloadId == null) return null;
  return withLock(async () => {
    const map = await readDownloadMapRaw();
    const history = await readHistoryRaw();
    const mappedId = map[String(downloadId)];
    if (mappedId) {
      const hit = history.find((x) => x.id === mappedId);
      if (hit) return hit;
    }
    return history.find((x) => x.downloadId === downloadId) || null;
  });
}

async function addHistoryItem(item) {
  return withLock(async () => {
    const history = await readHistoryRaw();
    const safeItem = { ...item, url: S.summarizeHistoryUrl(item.url) };
    history.unshift(safeItem);
    await writeHistoryRaw(history);
    return safeItem;
  });
}

async function updateHistoryItem(matcher, patch, guardFn = null) {
  return withLock(async () => {
    const history = await readHistoryRaw();
    const idx = history.findIndex(matcher);
    if (idx === -1) return null;
    if (guardFn && !guardFn(history[idx])) return null;
    const safePatch =
      "url" in patch ? { ...patch, url: S.summarizeHistoryUrl(patch.url) } : patch;
    history[idx] = { ...history[idx], ...safePatch, updatedAt: Date.now() };
    await writeHistoryRaw(history);
    return history[idx];
  });
}

async function registerDownloadMapping(itemId, downloadId, patch) {
  return withLock(async () => {
    const [history, map] = await Promise.all([readHistoryRaw(), readDownloadMapRaw()]);
    const idx = history.findIndex((x) => x.id === itemId);
    if (idx === -1) return null;
    map[String(downloadId)] = itemId;
    const safePatch =
      "url" in patch ? { ...patch, url: S.summarizeHistoryUrl(patch.url) } : patch;
    history[idx] = { ...history[idx], ...safePatch, downloadId, updatedAt: Date.now() };
    await api.storage.local.set({ history: history.slice(0, S.MAX_HISTORY), downloadMap: map });
    return history[idx];
  });
}

async function unregisterDownloadMapping(downloadId) {
  if (downloadId == null) return;
  return withLock(async () => {
    const map = await readDownloadMapRaw();
    if (!(String(downloadId) in map)) return;
    delete map[String(downloadId)];
    await api.storage.local.set({ downloadMap: map });
  });
}

async function pruneBloatedHistoryUrls() {
  return withLock(async () => {
    const history = await readHistoryRaw();
    let changed = false;
    for (let i = 0; i < history.length; i++) {
      const u = history[i]?.url;
      if (typeof u !== "string") continue;
      const isBloatedData = /^data:/i.test(u) && u.length > 128;
      const isLongHttp = u.length > S.MAX_HISTORY_URL_LEN + 1;
      if (isBloatedData || isLongHttp) {
        history[i] = { ...history[i], url: S.summarizeHistoryUrl(u) };
        changed = true;
      }
    }
    if (changed) await writeHistoryRaw(history);
  });
}

async function getTifMeta() {
  const data = await api.storage.local.get("tifMeta");
  return (
    data.tifMeta || {
      count: 0,
      updatedAt: null,
      status: "idle",
      error: ""
    }
  );
}

// ---------- HaGeZi Threat Blocklist (Memoized, Strict Validation) ----------

async function loadTifSet() {
  if (tifSet) return tifSet;
  if (tifLoadPromise) return tifLoadPromise;

  tifLoadPromise = (async () => {
    try {
      const { tifRaw } = await api.storage.local.get("tifRaw");
      const set = new Set();
      if (typeof tifRaw === "string" && tifRaw.length > 0) {
        const lines = tifRaw.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]) set.add(lines[i]);
        }
      }
      tifSet = set;
      return set;
    } finally {
      tifLoadPromise = null;
    }
  })();

  return tifLoadPromise;
}

async function isDomainBlocked(hostname) {
  if (!hostname) return false;
  const set = await loadTifSet();
  if (set.size === 0) return false;

  const clean = hostname.toLowerCase().replace(/\.$/, "");
  const parts = clean.split(".");
  if (parts.length < 2) return set.has(clean) ? clean : false;

  for (let i = 0; i <= parts.length - 2; i++) {
    const candidate = parts.slice(i).join(".");
    if (set.has(candidate)) return candidate;
  }
  return false;
}

function isAllowedTifRedirect(finalUrl) {
  try {
    const host = new URL(finalUrl).hostname.toLowerCase();
    return S.TIF_ALLOWED_HOSTS.test(host);
  } catch {
    return false;
  }
}

async function fetchAndValidateTifUrl(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), S.TIF_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };

    if (res.redirected && !isAllowedTifRedirect(res.url)) {
      return { ok: false, error: "Unexpected redirect away from official threat list host." };
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (
      contentType.includes("text/html") ||
      contentType.includes("application/xhtml") ||
      contentType.includes("application/json") ||
      contentType.includes("text/xml")
    ) {
      return { ok: false, error: `Server returned ${contentType.split(";")[0]} instead of a domain list.` };
    }

    const text = await res.text();
    const parsed = S.parseAndValidateThreatList(text);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return { ok: true, set: parsed.set };
  } catch (err) {
    const msg = err?.name === "AbortError" ? "Request timed out." : String(err?.message || err);
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function refreshBlocklist() {
  if (tifRefreshPromise) return tifRefreshPromise;

  const promise = (async () => {
    const prevMeta = await getTifMeta();
    const prevCount = prevMeta.count || 0;
    const prevUpdatedAt = prevMeta.updatedAt || null;

    await api.storage.local.set({
      tifMeta: {
        count: prevCount,
        updatedAt: prevUpdatedAt,
        status: "updating",
        error: "",
        startedAt: Date.now()
      }
    });
    broadcast({ type: "state-updated" });

    let lastError = "Could not download blocklist.";
    for (const url of S.TIF_URLS) {
      const result = await fetchAndValidateTifUrl(url);
      if (!result.ok) {
        lastError = result.error;
        continue;
      }

      const raw = Array.from(result.set).join("\n");
      const meta = {
        count: result.set.size,
        updatedAt: Date.now(),
        status: "ready",
        error: ""
      };
      await api.storage.local.set({ tifRaw: raw, tifMeta: meta });
      tifSet = result.set;
      broadcast({ type: "state-updated" });
      return meta;
    }

    // Preserve previous cached tifRaw / tifSet intact on any failure
    const failedMeta = {
      count: prevCount,
      updatedAt: prevUpdatedAt,
      status: prevCount > 0 ? "stale" : "error",
      error: lastError
    };
    await api.storage.local.set({ tifMeta: failedMeta });
    broadcast({ type: "state-updated" });
    return failedMeta;
  })();

  tifRefreshPromise = promise;
  try {
    return await promise;
  } finally {
    if (tifRefreshPromise === promise) tifRefreshPromise = null;
  }
}

// ---------- Filename & Subfolder Sanitization ----------

function sanitizeSubfolder(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(S.HIDDEN_UNICODE_STRIP_REGEX, "")
    .split(/[/\\]+/)
    .map((seg) => seg.trim())
    .filter(Boolean)
    .filter((seg) => seg !== "." && seg !== ".." && !seg.endsWith(":"))
    .map((seg) => seg.replace(/[<>:"|?*]/g, "_").replace(/^\.+|\.+$/g, "").trim())
    .filter(Boolean)
    .map((seg) => (S.WINDOWS_RESERVED.test(seg) ? `_${seg}` : seg))
    .slice(0, 4)
    .join("/");
}

function safeDecodeComponent(value) {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/%[0-9a-fA-F]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function parseContentDisposition(header) {
  if (!header) return "";
  const utf8Match = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (utf8Match) {
    return safeDecodeComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ""));
  }
  const plainMatch =
    header.match(/filename\s*=\s*"((?:[^"\\]|\\.)*)"/i) ||
    header.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (!plainMatch) return "";
  const raw = plainMatch[1] !== undefined ? plainMatch[1].replace(/\\(.)/g, "$1") : plainMatch[2];
  return safeDecodeComponent((raw || "").trim().replace(/^["']|["']$/g, ""));
}

function extractRawFilename(urlString, contentDisposition = "") {
  const fromHeader = parseContentDisposition(contentDisposition);
  if (fromHeader) return fromHeader;

  try {
    const parsed = new URL(urlString);
    const segment = parsed.pathname.split("/").filter(Boolean).pop() || "";
    return safeDecodeComponent(segment);
  } catch {
    return "";
  }
}

// Checks raw, uncleaned name for hidden Unicode & dangerous/double extensions FIRST.
function inspectAndSanitizeName(rawName, { fromUrl = false } = {}) {
  if (rawName && S.HIDDEN_UNICODE_REGEX.test(rawName)) {
    return {
      ok: false,
      reason: "Blocked: hidden Unicode or control characters (filename spoofing) detected."
    };
  }

  const leaf = String(rawName || "").split(/[/\\]+/).pop() || "";
  const trimmed = leaf.trim();
  const dotParts = trimmed.split(".").map((p) => p.trim()).filter(Boolean);

  let urlExt = "";
  let stem = trimmed;
  let useContentName = false;
  let hasExplicitStem = Boolean(trimmed);

  if (dotParts.length >= 2) {
    const lastExtRaw = dotParts[dotParts.length - 1];
    const lastExt = lastExtRaw.replace(S.JOINER_CHARS_REGEX, "").toLowerCase();
    const isIgnoredEndpoint = fromUrl && S.URL_ENDPOINT_EXTS.has(lastExt);

    if (S.DANGEROUS_FINAL_EXTS.has(lastExt) && !isIgnoredEndpoint) {
      return {
        ok: false,
        reason: `Blocked: dangerous or disallowed file extension (.${lastExt}).`
      };
    }

    // Block dangerous inner extensions (e.g. photo.exe.jpg, photo.e\u200Dxe.jpg),
    // while allowing domains like www.site.com.jpg
    for (let i = 1; i < dotParts.length - 1; i++) {
      const inner = dotParts[i].replace(S.JOINER_CHARS_REGEX, "").toLowerCase();
      if (S.DANGEROUS_INNER_EXTS.has(inner)) {
        return {
          ok: false,
          reason: `Blocked: suspicious double extension (.${inner}.${lastExt}).`
        };
      }
    }

    if (isIgnoredEndpoint) {
      useContentName = true;
      hasExplicitStem = false;
      stem = dotParts.slice(0, -1).join(".");
    } else if (S.ALLOWED_EXTS[lastExt]) {
      urlExt = lastExt === "jpeg" ? "jpg" : lastExt;
      stem = dotParts.slice(0, -1).join(".");
    }
  }

  stem = stem
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^\.+|\.+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);

  if (!stem || S.WINDOWS_RESERVED.test(stem)) {
    stem = `media-${Date.now()}`;
    hasExplicitStem = false;
  }

  return { ok: true, stem, urlExt, useContentName, hasExplicitStem };
}

// ---------- Magic-Byte Inspection ----------

function matchBytes(bytes, offset, seq) {
  if (bytes.length < offset + seq.length) return false;
  for (let i = 0; i < seq.length; i++) {
    if (bytes[offset + i] !== seq[i]) return false;
  }
  return true;
}

function readAscii(bytes, offset, length) {
  if (bytes.length < offset + length) return "";
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

function readLatin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function readUint32BE(bytes, offset) {
  if (bytes.length < offset + 4) return 0;
  return (
    ((bytes[offset] << 24) >>> 0) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  );
}

function isDangerousBinaryMagic(bytes) {
  if (matchBytes(bytes, 0, [0x4d, 0x5a])) return "Windows executable (MZ/PE)";
  if (matchBytes(bytes, 0, [0x7f, 0x45, 0x4c, 0x46])) return "Linux executable (ELF)";
  if (
    matchBytes(bytes, 0, [0xcf, 0xfa, 0xed, 0xfe]) ||
    matchBytes(bytes, 0, [0xfe, 0xed, 0xfa, 0xcf]) ||
    matchBytes(bytes, 0, [0xce, 0xfa, 0xed, 0xfe]) ||
    matchBytes(bytes, 0, [0xfe, 0xed, 0xfa, 0xce]) ||
    matchBytes(bytes, 0, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return "executable binary or Java class";
  }
  if (matchBytes(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) return "ZIP/JAR/APK archive";
  if (matchBytes(bytes, 0, [0x52, 0x61, 0x72, 0x21])) return "RAR archive";
  if (matchBytes(bytes, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "7z archive";
  if (matchBytes(bytes, 0, [0x25, 0x50, 0x44, 0x46])) return "PDF document";
  return "";
}

function detectFtypMagic(bytes) {
  const rawSize = readUint32BE(bytes, 0);
  const boxEnd = rawSize >= 12 ? Math.min(rawSize, bytes.length) : bytes.length;
  const major = readAscii(bytes, 8, 4);
  const brands = [major];
  for (let i = 16; i + 4 <= boxEnd; i += 4) brands.push(readAscii(bytes, i, 4));

  if (major === "avif" || major === "avis") return { ok: true, ext: "avif", category: "image", label: "AVIF" };
  if (major === "qt  ") return { ok: true, ext: "mov", category: "video", label: "MOV" };
  if (S.M4V_BRANDS.has(major)) return { ok: true, ext: "m4v", category: "video", label: "M4V" };
  if (brands.includes("avif") || brands.includes("avis")) return { ok: true, ext: "avif", category: "image", label: "AVIF" };
  if (S.MP4_BRANDS.has(major) || brands.some((b) => S.MP4_BRANDS.has(b))) {
    return { ok: true, ext: "mp4", category: "video", label: "MP4" };
  }
  if (brands.includes("qt  ")) return { ok: true, ext: "mov", category: "video", label: "MOV" };
  if (brands.some((b) => S.M4V_BRANDS.has(b))) return { ok: true, ext: "m4v", category: "video", label: "M4V" };
  return { ok: false, reason: `Blocked: unsupported media container (${major.trim() || "unknown"}).` };
}

function detectMagicBytes(bytes) {
  if (!bytes || bytes.length < 4) {
    return { ok: false, reason: "File is empty or too small to verify." };
  }

  const badBinary = isDangerousBinaryMagic(bytes);
  if (badBinary) return { ok: false, reason: `Blocked: file is a ${badBinary}, not media.` };

  let start = matchBytes(bytes, 0, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  while (start < bytes.length && bytes[start] <= 0x20) start++;
  const headText = readAscii(bytes, start, Math.min(32, bytes.length - start)).toLowerCase();
  if (
    headText.startsWith("<svg") ||
    headText.startsWith("<?xml") ||
    headText.startsWith("<!doctype") ||
    headText.startsWith("<html") ||
    headText.startsWith("<script") ||
    headText.startsWith("#!")
  ) {
    return { ok: false, reason: "Blocked: file is HTML, SVG, XML, or a script." };
  }

  if (matchBytes(bytes, 0, [0xff, 0xd8, 0xff])) return { ok: true, ext: "jpg", category: "image", label: "JPG" };
  if (matchBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { ok: true, ext: "png", category: "image", label: "PNG" };
  }
  if (
    matchBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    matchBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return { ok: true, ext: "gif", category: "gif", label: "GIF" };
  }
  if (matchBytes(bytes, 0, [0x42, 0x4d])) return { ok: true, ext: "bmp", category: "image", label: "BMP" };

  if (matchBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46])) {
    if (matchBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])) return { ok: true, ext: "webp", category: "image", label: "WEBP" };
    if (matchBytes(bytes, 8, [0x41, 0x56, 0x49, 0x20])) return { ok: true, ext: "avi", category: "video", label: "AVI" };
    return { ok: false, reason: "Blocked: unsupported RIFF container (not WEBP or AVI)." };
  }

  if (readAscii(bytes, 4, 4) === "ftyp" && bytes.length >= 12) return detectFtypMagic(bytes);

  if (matchBytes(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const raw = readLatin1(bytes).toLowerCase();
    if (raw.includes("webm")) return { ok: true, ext: "webm", category: "video", label: "WEBM" };
    if (raw.includes("matroska")) return { ok: true, ext: "mkv", category: "video", label: "MKV" };
    return { ok: false, hint: "ebml", reason: "Could not confirm WEBM or MKV header." };
  }

  if (matchBytes(bytes, 0, [0x4f, 0x67, 0x67, 0x53])) {
    const raw = readLatin1(bytes);
    const hasVideoCodec = raw.includes("theora") || raw.includes("fishead") || raw.includes("OVP80");
    return { ok: true, ext: "ogv", category: "video", label: "OGV", needsOggVideoCheck: !hasVideoCodec };
  }

  return { ok: false, reason: "Blocked: file does not match any allowed image, GIF, or video format." };
}

function decodeBase64DataUrl(srcUrl, { decodeFull = false } = {}) {
  if (srcUrl.length > S.MAX_DATA_URL_LENGTH) {
    return { ok: false, reason: "Blocked: inline data URL exceeds the size limit (15 MB encoded)." };
  }
  const commaIdx = srcUrl.indexOf(",");
  if (commaIdx === -1) return { ok: false, reason: "Invalid inline data URL." };

  const meta = srcUrl.slice(5, commaIdx).toLowerCase();
  if (meta.includes("svg") || meta.includes("html") || meta.includes("javascript")) {
    return { ok: false, reason: "Blocked: SVG, HTML, and script data URLs are not allowed." };
  }
  if (!meta.includes(";base64")) {
    return { ok: false, reason: "Blocked: only base64-encoded media data URLs are supported." };
  }

  const payload = srcUrl.slice(commaIdx + 1);
  // Rough decoded byte cap check before allocating full buffer
  const approxDecoded = Math.floor((payload.length * 3) / 4);
  if (approxDecoded > S.MAX_DATA_BYTES + 1024) {
    return { ok: false, reason: "Blocked: inline data URL exceeds the 12 MB decoded size limit." };
  }

  try {
    const sourceSlice = decodeFull ? payload : payload.slice(0, 1200).replace(/%[0-9a-fA-F]?$/, "");
    const cleaned = safeDecodeComponent(sourceSlice).replace(/\s+/g, "");
    const toDecode = decodeFull
      ? cleaned
      : cleaned.slice(0, Math.floor(Math.min(cleaned.length, 400) / 4) * 4);
    const bin = atob(toDecode);
    if (decodeFull && bin.length > S.MAX_DATA_BYTES) {
      return { ok: false, reason: "Blocked: inline data URL exceeds the 12 MB decoded size limit." };
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { ok: true, meta, bytes };
  } catch {
    return { ok: false, reason: "Could not decode inline base64 media." };
  }
}

async function peekRemoteMedia(url, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), S.FETCH_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      return { ok: false, canceled: true, errorType: "canceled", reason: "Canceled by user." };
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Range: `bytes=0-${S.PEEK_BYTES - 1}` },
      credentials: "include",
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal
    });

    if (!res.ok && res.status !== 206) {
      controller.abort();
      const label = res.statusText ? ` ${res.statusText}` : "";
      return {
        ok: false,
        errorType: "http",
        httpStatus: res.status,
        reason: `HTTP error ${res.status}${label}: server refused or failed the request.`
      };
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const contentDisposition = res.headers.get("content-disposition") || "";
    const finalUrl = res.url || url;

    if (
      contentType.includes("text/html") ||
      contentType.includes("application/xhtml") ||
      contentType.includes("application/json") ||
      contentType.includes("text/plain")
    ) {
      controller.abort();
      return {
        ok: false,
        errorType: "error-page",
        reason: `Server returned ${contentType.split(";")[0]} instead of a media file.`
      };
    }

    if (!res.body || typeof res.body.getReader !== "function") {
      const full = new Uint8Array(await res.arrayBuffer());
      const bytes = full.subarray(0, Math.min(full.length, S.PEEK_BYTES));
      return { ok: true, bytes, finalUrl, contentType, contentDisposition };
    }

    const reader = res.body.getReader();
    const chunks = [];
    let collected = 0;

    while (collected < S.PEEK_BYTES) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      collected += value.byteLength;
    }

    reader.cancel().catch(() => {});
    controller.abort();

    const bytes = new Uint8Array(Math.min(collected, S.PEEK_BYTES));
    let offset = 0;
    for (const chunk of chunks) {
      const take = Math.min(chunk.byteLength, bytes.length - offset);
      bytes.set(chunk.subarray(0, take), offset);
      offset += take;
      if (offset >= bytes.length) break;
    }

    return { ok: true, bytes, finalUrl, contentType, contentDisposition };
  } catch (err) {
    if (externalSignal && externalSignal.aborted) {
      return { ok: false, canceled: true, errorType: "canceled", reason: "Canceled by user." };
    }
    const reason =
      err?.name === "AbortError"
        ? "Signature check timed out before the server sent file bytes."
        : `Network error during signature check: ${String(err?.message || err)}`;
    return { ok: false, errorType: "network", reason };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

// ---------- State Reconciliation & Safe Browsing ----------

async function reconcileStaleTasks() {
  return withLock(async () => {
    const now = Date.now();
    const history = await readHistoryRaw();
    let changed = false;

    for (let i = 0; i < history.length; i++) {
      const item = history[i];
      if (item.isStream && item.status === "downloading" && !activeStreams.has(item.id)) {
        history[i] = {
          ...item,
          status: "interrupted",
          reason: "Stream interrupted (background process restarted). Use Retry to try again.",
          speedBps: 0,
          updatedAt: now
        };
        changed = true;
        continue;
      }
      if (item.status !== "scanning") continue;
      const inFlight = activeScans.has(item.id);
      const age = now - (item.createdAt || 0);
      if (!inFlight || age > S.SCAN_STALE_MS) {
        activeScans.delete(item.id);
        pendingDataUrls.delete(item.id);
        const displayName = item.filename === "Scanning..." ? "Interrupted scan" : item.filename;
        history[i] = {
          ...item,
          filename: displayName,
          status: "interrupted",
          reason: inFlight
            ? "Safety check timed out. Use Retry to try again."
            : "Safety check interrupted (background process restarted). Use Retry to try again.",
          updatedAt: now
        };
        changed = true;
      }
    }

    if (changed) await writeHistoryRaw(history);

    const tifMeta = await getTifMeta();
    if (tifMeta.status === "updating") {
      const startedAt = tifMeta.startedAt || 0;
      const timedOut = startedAt > 0 && now - startedAt > S.TIF_STALE_MS;
      if (!tifRefreshPromise || timedOut) {
        await api.storage.local.set({
          tifMeta: {
            count: tifMeta.count || 0,
            updatedAt: tifMeta.updatedAt || null,
            status: tifMeta.count > 0 ? "stale" : "error",
            error: timedOut
              ? "Update timed out."
              : "Update interrupted (background process restarted)."
          }
        });
      }
    }
  });
}

async function applyDownloadRecord(item, dl, { updateBadge = false, notifyOnDanger = false } = {}) {
  if (!dl) {
    revokeFirefoxObjectUrl(item.downloadId);
    pendingDataUrls.delete(item.id);
    if (canceledItems.has(item.id) || item.cancelRequested) {
      return {
        patch: { status: "canceled", reason: "Canceled by user.", speedBps: 0 },
        liveInfo: null,
        terminal: true
      };
    }
    return {
      patch: { status: "interrupted", reason: "Download is no longer in browser history.", speedBps: 0 },
      liveInfo: null,
      terminal: true
    };
  }

  const dangerPolicy = S.classifyDangerType(dl.danger);

  if (dangerPolicy.action === "block") {
    try {
      await api.downloads.cancel(dl.id);
    } catch {
      // Already ended
    }
    try {
      if (api.downloads.removeFile) await api.downloads.removeFile(dl.id);
    } catch {
      // File may not exist yet
    }
    revokeFirefoxObjectUrl(dl.id);
    pendingDataUrls.delete(item.id);
    const reason = `Blocked by browser Safe Browsing (${dl.danger}: ${dangerPolicy.label}).`;
    if (notifyOnDanger && item.status !== "blocked") {
      await setBadge("!", "#dc2626");
      await notify("Malicious Download Blocked", `${item.filename}: ${reason}`, true);
    }
    return {
      patch: item.status === "blocked" ? null : { status: "blocked", reason, danger: dl.danger, speedBps: 0 },
      liveInfo: null,
      terminal: true
    };
  }

  if (dangerPolicy.action === "pending") {
    const patch =
      item.status === "checking_browser" && item.danger === dl.danger
        ? null
        : { status: "checking_browser", reason: dangerPolicy.label, danger: dl.danger };
    return {
      patch,
      liveInfo: {
        bytesReceived: dl.bytesReceived || 0,
        totalBytes: dl.totalBytes ?? -1,
        state: dl.state,
        paused: dl.paused,
        canResume: dl.canResume
      },
      terminal: false
    };
  }

  if (dl.state === "complete") {
    revokeFirefoxObjectUrl(dl.id);
    pendingDataUrls.delete(item.id);

    // Stage 1 #1: Check the REAL filename written on disk via downloads.search.
    // Servers can swap Content-Type between pre-check and download, causing browsers
    // to save a dangerous extension (.apk, .html, .pdf, etc.) despite the pre-check.
    const savedBasename = dl.filename ? dl.filename.split(/[/\\]+/).pop() || "" : "";
    let actualExt = "";
    if (savedBasename) {
      const dotIdx = savedBasename.lastIndexOf(".");
      actualExt = dotIdx > 0 && dotIdx < savedBasename.length - 1
        ? savedBasename.slice(dotIdx + 1).toLowerCase()
        : "";

      if (!S.ALLOWED_EXTS[actualExt]) {
        try {
          if (api.downloads.removeFile) await api.downloads.removeFile(dl.id);
        } catch {
          // File may already be gone
        }
        const reason = `Blocked: browser saved disallowed file type "${savedBasename}" (extension .${actualExt || "none"}). File removed.`;
        if (updateBadge || notifyOnDanger) {
          await setBadge("!", "#dc2626");
          await notify("Disallowed Download Removed", `${savedBasename}: ${reason}`, true);
        }
        return {
          patch:
            item.status === "blocked" && item.reason === reason
              ? null
              : {
                  filename: savedBasename,
                  format: actualExt ? actualExt.toUpperCase() : "BLOCKED",
                  status: "blocked",
                  reason,
                  danger: dl.danger || "safe",
                  speedBps: 0
                },
          liveInfo: null,
          terminal: true
        };
      }
    }

    const finalFilename = savedBasename || item.filename;
    const finalFormat = actualExt ? (actualExt === "jpeg" ? "JPEG" : actualExt.toUpperCase()) : item.format;
    const finalCategory = actualExt ? S.ALLOWED_EXTS[actualExt] : item.category;

    const plannedExt = (item.filename || "").includes(".")
      ? item.filename.slice(item.filename.lastIndexOf(".") + 1).toLowerCase()
      : "";
    const extChanged = Boolean(actualExt && plannedExt && actualExt !== plannedExt);

    const noteParts = [];
    if (dangerPolicy.action === "warn" || dangerPolicy.action === "cloud") {
      noteParts.push(dangerPolicy.label);
    }
    if (extChanged) {
      noteParts.push(`Saved as ${finalFilename} (browser used .${actualExt} instead of .${plannedExt}).`);
    }
    const note = noteParts.join(" ");

    if (item.status === "complete" && item.filename === finalFilename && (item.reason || "") === note) {
      return { patch: null, liveInfo: null, terminal: true };
    }
    if (updateBadge) await setBadge("✓", "#16a34a", 4000);
    return {
      patch: {
        filename: finalFilename,
        format: finalFormat,
        category: finalCategory,
        status: "complete",
        reason: note,
        danger: dl.danger || "safe",
        bytesReceived: dl.bytesReceived || item.bytesReceived || 0,
        totalBytes: dl.totalBytes ?? item.totalBytes ?? -1,
        speedBps: 0
      },
      liveInfo: null,
      terminal: true
    };
  }

  if (dl.state === "interrupted") {
    revokeFirefoxObjectUrl(dl.id);
    pendingDataUrls.delete(item.id);
    const isUserCancel =
      canceledItems.has(item.id) || item.cancelRequested || dl.error === "USER_CANCELED";
    const nextStatus = isUserCancel ? "canceled" : "interrupted";
    const reason = isUserCancel
      ? "Canceled by user."
      : dl.error
        ? `Interrupted: ${dl.error}`
        : "Download interrupted.";
    if (item.status === nextStatus && item.reason === reason) {
      return { patch: null, liveInfo: null, terminal: true };
    }
    if (updateBadge) {
      if (isUserCancel) await setBadge("", "");
      else await setBadge("!", "#dc2626");
    }
    return {
      patch: { status: nextStatus, reason, speedBps: 0 },
      liveInfo: null,
      terminal: true
    };
  }

  const nextStatus = dl.paused ? "paused" : "downloading";
  const nextReason = dangerPolicy.action === "warn" ? dangerPolicy.label : "";
  const changed =
    item.status !== nextStatus ||
    (item.danger || "") !== (dl.danger || "") ||
    (item.reason || "") !== nextReason;

  return {
    patch: changed
      ? {
          status: nextStatus,
          reason: nextReason,
          danger: dl.danger || "",
          bytesReceived: dl.bytesReceived || 0,
          totalBytes: dl.totalBytes ?? -1
        }
      : null,
    liveInfo: {
      bytesReceived: dl.bytesReceived || 0,
      totalBytes: dl.totalBytes ?? -1,
      state: dl.state,
      paused: dl.paused,
      canResume: dl.canResume
    },
    terminal: false
  };
}

async function syncSingleDownload(itemId, downloadId, opts = {}) {
  let dl = null;
  try {
    const results = await api.downloads.search({ id: downloadId });
    dl = results?.[0] || null;
  } catch {
    return;
  }

  const item = await getHistoryItem(itemId);
  if (!item) {
    await unregisterDownloadMapping(downloadId);
    return;
  }
  if (!S.isActiveStatus(item.status) && item.status !== "waiting") return;

  const { patch, terminal } = await applyDownloadRecord(item, dl, opts);
  if (patch) {
    await updateHistoryItem(
      (x) => x.id === itemId,
      patch,
      (cur) => cur.status !== "canceled" && cur.status !== "blocked"
    );
  }
  if (terminal) {
    await unregisterDownloadMapping(downloadId);
    canceledItems.delete(itemId);
    broadcast({ type: "state-updated" });
    pumpQueue();
  }
}

async function reconcileActiveDownloads() {
  const history = await getHistory();
  const activeItems = history.filter(
    (x) => x.downloadId != null && S.isActiveStatus(x.status)
  );
  if (activeItems.length === 0) return {};

  const lookups = await Promise.all(
    activeItems.map(async (item) => {
      try {
        const results = await api.downloads.search({ id: item.downloadId });
        return { item, ok: true, dl: results?.[0] || null };
      } catch {
        return { item, ok: false, dl: null };
      }
    })
  );

  const live = {};
  const patches = new Map();
  const finishedIds = [];

  for (const { item, ok, dl } of lookups) {
    if (!ok) continue;
    const { patch, liveInfo, terminal } = await applyDownloadRecord(item, dl, {
      updateBadge: false,
      notifyOnDanger: true
    });
    if (patch) patches.set(item.id, patch);
    if (liveInfo) live[item.downloadId] = liveInfo;
    if (terminal) finishedIds.push({ itemId: item.id, downloadId: item.downloadId });
  }

  if (patches.size > 0 || finishedIds.length > 0) {
    await withLock(async () => {
      const [latest, map] = await Promise.all([readHistoryRaw(), readDownloadMapRaw()]);
      let changed = false;
      for (let i = 0; i < latest.length; i++) {
        const patch = patches.get(latest[i].id);
        if (!patch) continue;
        if (!S.isActiveStatus(latest[i].status)) continue;
        latest[i] = { ...latest[i], ...patch, updatedAt: Date.now() };
        changed = true;
      }
      for (const f of finishedIds) {
        delete map[String(f.downloadId)];
        canceledItems.delete(f.itemId);
      }
      if (changed) {
        await api.storage.local.set({ history: latest.slice(0, S.MAX_HISTORY), downloadMap: map });
      } else if (finishedIds.length > 0) {
        await api.storage.local.set({ downloadMap: map });
      }
    });
    if (finishedIds.length > 0) {
      broadcast({ type: "state-updated" });
      pumpQueue();
    }
  }

  return live;
}

async function rebuildDownloadMapOnStartup() {
  try {
    const records = await api.downloads.search({ limit: 1000 });
    const byId = new Map();
    for (const r of records) byId.set(String(r.id), r);

    await withLock(async () => {
      const history = await readHistoryRaw();
      const freshMap = {};
      let changed = false;

      for (let i = 0; i < history.length; i++) {
        const item = history[i];
        if (item.downloadId != null && byId.has(String(item.downloadId))) {
          freshMap[String(item.downloadId)] = item.id;
        }
        if (S.isActiveStatus(item.status) && (item.downloadId == null || !byId.has(String(item.downloadId)))) {
          history[i] = {
            ...item,
            status: item.cancelRequested ? "canceled" : "interrupted",
            reason: item.cancelRequested
              ? "Canceled by user."
              : "Download interrupted (browser restarted or record removed). Use Retry to try again.",
            updatedAt: Date.now()
          };
          changed = true;
        }
        if (item.status === "waiting" && item.isDataUrl && !pendingDataUrls.has(item.id)) {
          history[i] = {
            ...item,
            status: "interrupted",
            reason: "Inline image queue item was cleared when the background process restarted. Right-click the image again.",
            updatedAt: Date.now()
          };
          changed = true;
        }
      }

      const payload = { downloadMap: freshMap };
      if (changed) payload.history = history.slice(0, S.MAX_HISTORY);
      await api.storage.local.set(payload);
    });
  } catch {
    // Non-fatal; active reconciliation will retry
  }
}

// ---------- Progress Polling (keeps active items live) ----------

function scheduleProgressPoll(delayMs = 800) {
  if (progressPollTimer) return;
  progressPollTimer = setTimeout(async () => {
    progressPollTimer = null;
    try {
      await reconcileActiveDownloads();
      const history = await getHistory();
      if (history.some((x) => S.isActiveStatus(x.status))) {
        scheduleProgressPoll(800);
      }
    } catch {
      // Stop polling cleanly on unexpected error
    }
  }, delayMs);
}

// ---------- Concurrency Queue ----------

async function pumpQueue() {
  if (pumping) {
    pumpAgain = true;
    return;
  }
  pumping = true;
  try {
    do {
      pumpAgain = false;
      const settings = await getSettings();
      const history = await getHistory();

      let activeCount = history.filter((x) => S.isActiveStatus(x.status)).length;
      const waiting = history.filter((x) => x.status === "waiting").reverse(); // oldest first

      for (const item of waiting) {
        if (activeCount >= settings.maxConcurrent) break;
        if (canceledItems.has(item.id) || item.cancelRequested) {
          pendingDataUrls.delete(item.id);
          await updateHistoryItem((x) => x.id === item.id, {
            status: "canceled",
            reason: "Canceled by user."
          });
          continue;
        }
        const started = await launchQueuedDownload(item);
        if (started) activeCount++;
      }

      if (activeCount > 0) scheduleProgressPoll(600);
    } while (pumpAgain);
  } finally {
    pumping = false;
  }
}

async function prepareDownloadUrl(item) {
  if (!item.isDataUrl) {
    if (!item.downloadUrl || typeof item.downloadUrl !== "string") {
      return { ok: false, reason: "Missing download URL. Use Retry to start again." };
    }
    return { ok: true, url: item.downloadUrl, objectUrl: "" };
  }

  const rawDataUrl = pendingDataUrls.get(item.id);
  if (!rawDataUrl) {
    return {
      ok: false,
      reason: "Inline image data is no longer in memory. Right-click the image again."
    };
  }

  // Firefox rejects data: URLs in browser.downloads.download(), so convert to Blob object URL.
  if (isFirefox && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const decoded = decodeBase64DataUrl(rawDataUrl, { decodeFull: true });
    if (!decoded.ok) return { ok: false, reason: decoded.reason };
    const ext = item.format ? item.format.toLowerCase() : "";
    const mime = S.EXT_TO_MIME[ext] || "application/octet-stream";
    const blob = new Blob([decoded.bytes], { type: mime });
    const objectUrl = URL.createObjectURL(blob);
    return { ok: true, url: objectUrl, objectUrl };
  }

  return { ok: true, url: rawDataUrl, objectUrl: "" };
}

async function launchQueuedDownload(item) {
  const prepared = await prepareDownloadUrl(item);
  if (!prepared.ok) {
    pendingDataUrls.delete(item.id);
    await updateHistoryItem((x) => x.id === item.id, {
      status: "interrupted",
      reason: prepared.reason
    });
    broadcast({ type: "state-updated" });
    return false;
  }

  // Check cancel right before calling browser download API
  const latest = await getHistoryItem(item.id);
  if (!latest || canceledItems.has(item.id) || latest.cancelRequested) {
    if (prepared.objectUrl) {
      try { URL.revokeObjectURL(prepared.objectUrl); } catch {}
    }
    pendingDataUrls.delete(item.id);
    return false;
  }

  const targetPath = item.subfolder ? `${item.subfolder}/${item.filename}` : item.filename;
  let downloadId;
  let chosenFilename = item.filename;
  try {
    downloadId = await api.downloads.download({
      url: prepared.url,
      filename: targetPath,
      conflictAction: "uniquify",
      saveAs: false
    });
  } catch (err) {
    const msg = String(err?.message || err);
    // Chrome rejects filenames containing ZWJ/ZWNJ (\u200D/\u200C) with "Invalid filename".
    // Retry once with joiners removed from the filename stem so emoji/script downloads succeed.
    const stripped = item.filename.replace(S.JOINER_CHARS_REGEX, "").trim();
    const canStripJoiners = /invalid filename/i.test(msg) && stripped !== item.filename;
    if (!canStripJoiners) {
      if (prepared.objectUrl) {
        try { URL.revokeObjectURL(prepared.objectUrl); } catch {}
      }
      pendingDataUrls.delete(item.id);
      const reason = `Download failed: ${msg}`;
      await updateHistoryItem((x) => x.id === item.id, { status: "interrupted", reason });
      await setBadge("!", "#dc2626");
      await notify("Download Failed", `${item.filename}: ${reason}`, true);
      broadcast({ type: "state-updated" });
      return false;
    }

    const dotPos = item.filename.lastIndexOf(".");
    const fallbackExt = dotPos > 0 ? item.filename.slice(dotPos) : "";
    const strippedStem = dotPos > 0 ? stripped.slice(0, stripped.lastIndexOf(".")) : stripped;
    if (!stripped || stripped.startsWith(".") || !strippedStem) {
      chosenFilename = `media-${Date.now()}${fallbackExt}`;
    } else if (S.WINDOWS_RESERVED.test(strippedStem)) {
      chosenFilename = `_${stripped}`;
    } else {
      chosenFilename = stripped;
    }
    const fallbackPath = item.subfolder ? `${item.subfolder}/${chosenFilename}` : chosenFilename;
    try {
      downloadId = await api.downloads.download({
        url: prepared.url,
        filename: fallbackPath,
        conflictAction: "uniquify",
        saveAs: false
      });
    } catch (retryErr) {
      if (prepared.objectUrl) {
        try { URL.revokeObjectURL(prepared.objectUrl); } catch {}
      }
      pendingDataUrls.delete(item.id);
      const reason = `Download failed: ${String(retryErr?.message || retryErr)}`;
      await updateHistoryItem((x) => x.id === item.id, { status: "interrupted", reason });
      await setBadge("!", "#dc2626");
      await notify("Download Failed", `${chosenFilename}: ${reason}`, true);
      broadcast({ type: "state-updated" });
      return false;
    }
  }

  if (prepared.objectUrl) {
    firefoxObjectUrls.set(downloadId, { url: prepared.objectUrl, itemId: item.id });
  }

  // Handle race where Cancel arrived while api.downloads.download() was resolving
  const afterStart = await getHistoryItem(item.id);
  if (!afterStart || canceledItems.has(item.id) || afterStart.cancelRequested) {
    try { await api.downloads.cancel(downloadId); } catch {}
    revokeFirefoxObjectUrl(downloadId);
    pendingDataUrls.delete(item.id);
    canceledItems.delete(item.id);
    await updateHistoryItem((x) => x.id === item.id, {
      downloadId,
      status: "canceled",
      reason: "Canceled by user."
    });
    broadcast({ type: "state-updated" });
    return false;
  }

  await registerDownloadMapping(item.id, downloadId, {
    filename: chosenFilename,
    status: "downloading",
    reason: "",
    danger: ""
  });
  await setBadge("↓", "#2563eb");
  broadcast({ type: "state-updated" });

  // Immediately re-check in case small local file completed instantly
  await syncSingleDownload(item.id, downloadId, { updateBadge: true, notifyOnDanger: true });
  return true;
}

// ---------- Core Download Flow ----------

function assertNotCanceled(itemId) {
  if (canceledItems.has(itemId)) throw new PreflightCanceledError();
}

async function failItem(itemId, filename, reason) {
  pendingDataUrls.delete(itemId);
  if (canceledItems.has(itemId)) return;
  await updateHistoryItem(
    (x) => x.id === itemId,
    { filename, status: "blocked", reason },
    (cur) => cur.status !== "canceled"
  );
  await setBadge("!", "#dc2626");
  await notify("Download Blocked", `${filename}: ${reason}`, true);
  broadcast({ type: "state-updated" });
}

function resolveTargetSubfolder(baseSubfolder, category, perTypeSubfolders) {
  if (!perTypeSubfolders) return baseSubfolder;
  const typeFolder = S.CATEGORY_SUBFOLDERS[category];
  if (!typeFolder) return baseSubfolder;
  return baseSubfolder ? `${baseSubfolder}/${typeFolder}` : typeFolder;
}

async function enqueueDownload(itemId, { downloadUrl, filename, subfolder, format, category, isDataUrl }) {
  assertNotCanceled(itemId);
  const settings = await getSettings();
  const targetSubfolder = resolveTargetSubfolder(subfolder, category, settings.perTypeSubfolders);
  const patched = await updateHistoryItem(
    (x) => x.id === itemId,
    {
      filename,
      subfolder: targetSubfolder,
      format,
      category,
      downloadUrl: isDataUrl ? "" : downloadUrl,
      isDataUrl: Boolean(isDataUrl),
      status: "waiting",
      reason: "Waiting in queue..."
    },
    (cur) => cur.status !== "canceled" && !cur.cancelRequested
  );
  if (!patched) {
    pendingDataUrls.delete(itemId);
    throw new PreflightCanceledError();
  }
  broadcast({ type: "state-updated" });
  pumpQueue();
  return { ok: true, id: itemId };
}

async function handleDataUrlDownload(itemId, srcUrl, subfolder) {
  const decoded = decodeBase64DataUrl(srcUrl, { decodeFull: false });
  if (!decoded.ok) {
    await failItem(itemId, "inline-media", decoded.reason);
    return { ok: false, id: itemId, error: decoded.reason };
  }
  const sig = detectMagicBytes(decoded.bytes);
  if (!sig.ok) {
    await failItem(itemId, "inline-media", sig.reason);
    return { ok: false, id: itemId, error: sig.reason };
  }

  pendingDataUrls.set(itemId, srcUrl);
  const filename = `${sig.category}-${Date.now()}.${sig.ext}`;
  return enqueueDownload(itemId, {
    downloadUrl: "",
    filename,
    subfolder,
    format: sig.label,
    category: sig.category,
    isDataUrl: true
  });
}

// ---------- Pinterest Direct MP4 Lookup (keeps general blob:/DRM blocking intact) ----------

const PINTEREST_HOST_REGEX = /^(?:[a-z0-9-]+\.)?pinterest\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;
const PIN_IT_HOST_REGEX = /^(?:www\.)?pin\.it$/i;
const PINIMG_VIDEO_HOST_REGEX = /^[a-z0-9-]+\.pinimg\.com$/i;
const PINTEREST_PIN_ID_REGEX = /\/pin\/(?:[^/?#]*--)?(\d{6,})(?:[/?#]|$)/i;
const MAX_PIN_HTML_BYTES = 2.5 * 1024 * 1024;

function isPinterestHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return PINTEREST_HOST_REGEX.test(h) || PIN_IT_HOST_REGEX.test(h);
}

function parsePinterestPinCandidate(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!isPinterestHost(parsed.hostname)) return null;

  const isShort = PIN_IT_HOST_REGEX.test(parsed.hostname) && parsed.pathname.length > 1;
  const pinMatch = parsed.pathname.match(PINTEREST_PIN_ID_REGEX);
  if (!isShort && !pinMatch) return null;

  return {
    url: `https://${parsed.hostname}${parsed.pathname}`,
    pinId: pinMatch ? pinMatch[1] : ""
  };
}

function findPinterestPinContext(pageUrl, linkUrl) {
  const fromPage = parsePinterestPinCandidate(pageUrl);
  if (fromPage) return { kind: "pin", ...fromPage };
  const fromLink = parsePinterestPinCandidate(linkUrl);
  if (fromLink) return { kind: "pin", ...fromLink };

  try {
    const parsed = new URL(pageUrl);
    if (isPinterestHost(parsed.hostname)) {
      return { kind: "feed", url: "", pinId: "" };
    }
  } catch {
    // Not a Pinterest page
  }
  return { kind: "none", url: "", pinId: "" };
}

function normalizePinimgMp4Url(raw) {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = raw
    .replace(/\\u002[fF]/g, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .trim();
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:") return "";
  if (!PINIMG_VIDEO_HOST_REGEX.test(parsed.hostname)) return "";
  if (!parsed.pathname.toLowerCase().endsWith(".mp4")) return "";
  return parsed.href;
}

function extractUrlsFromPattern(text, regex) {
  const found = [];
  const seen = new Set();
  let match;
  while ((match = regex.exec(text)) !== null) {
    const normalized = normalizePinimgMp4Url(match[1]);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      found.push(normalized);
    }
  }
  return found;
}

function extractPinterestMp4Url(html, targetPinId = "") {
  if (!html || typeof html !== "string") return "";

  // 1. Open Graph meta tags (point directly to the opened Pin's video)
  const ogPatterns = [
    /<meta[^>]+(?:property|name)=["']og:video:secure_url["'][^>]+content=["']([^"']+)["']/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:video:secure_url["']/gi,
    /<meta[^>]+(?:property|name)=["']og:video["'][^>]+content=["']([^"']+)["']/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:video["']/gi
  ];
  for (const re of ogPatterns) {
    const hits = extractUrlsFromPattern(html, re);
    if (hits.length > 0) return hits[0];
  }

  // 2. JSON-LD VideoObject contentUrl
  const contentUrls = extractUrlsFromPattern(html, /"contentUrl"\s*:\s*"([^"]+)"/gi);
  if (contentUrls.length > 0) return contentUrls[0];

  // 3. Pinterest video_list keys (prefer highest progressive MP4 quality near targetPinId)
  let scopedHtml = html;
  if (targetPinId) {
    const pinIdx = html.indexOf(`"${targetPinId}"`);
    if (pinIdx !== -1) {
      scopedHtml = html.slice(pinIdx, Math.min(html.length, pinIdx + 60000));
    }
  }

  const qualityKeys = ["V_1080P", "V_720P", "V_EXP7", "V_480P", "V_360P", "V_240P"];
  for (const key of qualityKeys) {
    const re = new RegExp(`"${key}"\\s*:\\s*\\{[^}]{0,600}?"url"\\s*:\\s*"([^"]+)"`, "gi");
    const scopedHits = extractUrlsFromPattern(scopedHtml, re);
    if (scopedHits.length > 0) return scopedHits[0];
  }
  if (scopedHtml !== html) {
    for (const key of qualityKeys) {
      const re = new RegExp(`"${key}"\\s*:\\s*\\{[^}]{0,600}?"url"\\s*:\\s*"([^"]+)"`, "gi");
      const allHits = extractUrlsFromPattern(html, re);
      if (allHits.length > 0) return allHits[0];
    }
  }

  // 4. Fallback: any valid https://*.pinimg.com/videos/...mp4 URL (prefer 1080/720)
  const fallbackHits = extractUrlsFromPattern(
    scopedHtml,
    /(https:(?:\\\/\\\/|\\u002[fF]\\u002[fF]|\/\/)[a-z0-9-]+\.pinimg\.com(?:\\\/|\\u002[fF]|\/)videos(?:\\\/|\\u002[fF]|\/)[^"'\\<>\s]*?\.mp4)/gi
  );
  const allFallback = fallbackHits.length > 0
    ? fallbackHits
    : extractUrlsFromPattern(
        html,
        /(https:(?:\\\/\\\/|\\u002[fF]\\u002[fF]|\/\/)[a-z0-9-]+\.pinimg\.com(?:\\\/|\\u002[fF]|\/)videos(?:\\\/|\\u002[fF]|\/)[^"'\\<>\s]*?\.mp4)/gi
      );
  if (allFallback.length === 0) return "";

  const best =
    allFallback.find((u) => /1080/.test(u)) ||
    allFallback.find((u) => /720/.test(u)) ||
    allFallback[0];
  return best;
}

async function readResponseTextCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    return text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < maxBytes) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    const take = Math.min(value.byteLength, maxBytes - total);
    chunks.push(take === value.byteLength ? value : value.subarray(0, take));
    total += take;
  }
  reader.cancel().catch(() => {});
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

async function resolvePinterestVideoUrl(pinUrl, pinId, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), S.FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      return { ok: false, canceled: true, reason: "Canceled by user." };
    }
    externalSignal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const res = await fetch(pinUrl, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal
    });
    if (!res.ok) {
      return { ok: false, reason: `Could not read Pinterest Pin page (HTTP ${res.status}).` };
    }
    const finalHost = (() => {
      try { return new URL(res.url).hostname; } catch { return ""; }
    })();
    if (finalHost && !isPinterestHost(finalHost)) {
      return { ok: false, reason: "Pinterest Pin page redirected to an unexpected domain." };
    }

    const html = await readResponseTextCapped(res, MAX_PIN_HTML_BYTES);
    const mp4Url = extractPinterestMp4Url(html, pinId);
    if (!mp4Url) {
      return {
        ok: false,
        reason: "Could not find a direct MP4 link on this Pinterest Pin (it may only offer HLS streaming)."
      };
    }
    return { ok: true, url: mp4Url };
  } catch (err) {
    if (externalSignal && externalSignal.aborted) {
      return { ok: false, canceled: true, reason: "Canceled by user." };
    }
    const msg =
      err?.name === "AbortError"
        ? "Timed out looking up the Pinterest Pin's direct MP4 link."
        : `Could not look up Pinterest MP4 link: ${String(err?.message || err)}`;
    return { ok: false, reason: msg };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

async function handleDownloadRequest(srcUrl, { sourcePageUrl = "", linkUrl = "", isRetry = false } = {}) {
  if (!srcUrl || typeof srcUrl !== "string") {
    return { ok: false, error: "No URL provided." };
  }

  const settings = await getSettings();
  const subfolder = sanitizeSubfolder(settings.subfolder);
  const isDataUrl = /^data:/i.test(srcUrl);

  // Duplicate skipping (applies to http/https URLs while an identical item is open)
  if (settings.skipDuplicates && !isRetry && !isDataUrl && !srcUrl.startsWith("blob:")) {
    const history = await getHistory();
    const existing = history.find(
      (x) => (x.fullUrl || x.downloadUrl || x.url) === srcUrl && S.isOpenStatus(x.status)
    );
    if (existing) {
      broadcast({
        type: "state-updated",
        focusId: existing.id,
        toast: "Already in queue — jumped to existing download."
      });
      return { ok: true, duplicate: true, id: existing.id };
    }
  }

  const itemId = makeItemId();

  if (srcUrl.startsWith("blob:") || srcUrl.startsWith("filesystem:")) {
    const pinCtx = srcUrl.startsWith("blob:")
      ? findPinterestPinContext(sourcePageUrl, linkUrl)
      : { kind: "none" };

    if (pinCtx.kind === "pin") {
      const lookupController = new AbortController();
      preflightControllers.set(itemId, lookupController);
      activeScans.add(itemId);

      await addHistoryItem({
        id: itemId,
        downloadId: null,
        filename: "Pinterest video",
        subfolder,
        url: pinCtx.url,
        fullUrl: pinCtx.url,
        downloadUrl: "",
        sourcePageUrl,
        isDataUrl: false,
        format: "MP4",
        category: "video",
        status: "scanning",
        reason: "Looking up direct MP4 link on Pinterest Pin...",
        cancelRequested: false,
        createdAt: Date.now()
      });
      await setBadge("...", "#2563eb");
      broadcast({ type: "state-updated" });

      let resolved;
      try {
        resolved = await resolvePinterestVideoUrl(pinCtx.url, pinCtx.pinId, lookupController.signal);
      } finally {
        preflightControllers.delete(itemId);
        activeScans.delete(itemId);
      }

      if (resolved.canceled || canceledItems.has(itemId)) {
        canceledItems.delete(itemId);
        await updateHistoryItem((x) => x.id === itemId, {
          status: "canceled",
          reason: "Canceled by user.",
          filename: "Canceled"
        });
        broadcast({ type: "state-updated" });
        return { ok: false, id: itemId, canceled: true };
      }

      if (!resolved.ok) {
        // Fallback: HLS-only Pinterest pin -> try local yt-dlp + ffmpeg engine if installed
        await withLock(async () => {
          const history = await readHistoryRaw();
          await writeHistoryRaw(history.filter((x) => x.id !== itemId));
        });
        const hostCheck = await pingNativeHost(1500);
        if (hostCheck.available) {
          return startStreamDownload(pinCtx.url, { sourcePageUrl, isRetry });
        }
        await addHistoryItem({
          id: itemId, downloadId: null, filename: "pinterest-video", subfolder,
          url: pinCtx.url, fullUrl: pinCtx.url, downloadUrl: "", sourcePageUrl,
          isDataUrl: false, isStream: true, format: "STREAM", category: "video",
          status: "blocked", reason: `${resolved.reason} Run native-host\\install.ps1 to enable HLS streaming downloads.`,
          createdAt: Date.now()
        });
        broadcast({ type: "state-updated" });
        return { ok: false, id: itemId, error: resolved.reason };
      }

      // Remove the temporary lookup card and run the resolved MP4 through EVERY normal check
      await withLock(async () => {
        const history = await readHistoryRaw();
        await writeHistoryRaw(history.filter((x) => x.id !== itemId));
      });
      broadcast({ type: "state-updated" });
      return handleDownloadRequest(resolved.url, { sourcePageUrl, isRetry });
    }

    // Non-Pinterest blob: video -> hand off to local yt-dlp + ffmpeg engine if installed
    if (srcUrl.startsWith("blob:") && sourcePageUrl && /^https?:/i.test(sourcePageUrl)) {
      const hostCheck = await pingNativeHost(1500);
      if (hostCheck.available) {
        return startStreamDownload(sourcePageUrl, { sourcePageUrl, isRetry });
      }
    }

    const reason =
      pinCtx.kind === "feed"
        ? "Open this Pinterest Pin in its own page (pinterest.com/pin/...) and right-click the video again — Pinterest doesn't expose direct MP4 links on the feed."
        : "Streaming/blob videos need the local helper (yt-dlp + ffmpeg). Run native-host\\install.ps1 and reload the extension to download them.";
    await addHistoryItem({
      id: itemId,
      downloadId: null,
      filename: "stream-video",
      subfolder,
      url: srcUrl,
      fullUrl: "",
      downloadUrl: "",
      sourcePageUrl,
      isDataUrl: false,
      format: "BLOB",
      category: "video",
      status: "blocked",
      reason,
      createdAt: Date.now()
    });
    await setBadge("!", "#dc2626");
    await notify("Unsupported Video Stream", reason, true);
    broadcast({ type: "state-updated" });
    return { ok: false, id: itemId, error: reason };
  }

  const controller = new AbortController();
  preflightControllers.set(itemId, controller);
  activeScans.add(itemId);

  try {
    await addHistoryItem({
      id: itemId,
      downloadId: null,
      filename: "Scanning...",
      subfolder,
      url: srcUrl,
      fullUrl: isDataUrl ? "" : srcUrl,
      downloadUrl: isDataUrl ? "" : srcUrl,
      sourcePageUrl,
      isDataUrl,
      format: "—",
      category: "image",
      status: "scanning",
      reason: "Checking security and file format...",
      cancelRequested: false,
      createdAt: Date.now()
    });
    await setBadge("...", "#2563eb");
    broadcast({ type: "state-updated" });

    assertNotCanceled(itemId);

    if (isDataUrl) {
      return await handleDataUrlDownload(itemId, srcUrl, subfolder);
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(srcUrl);
    } catch {
      await failItem(itemId, "unknown", "Invalid download URL.");
      return { ok: false, id: itemId, error: "Invalid download URL." };
    }

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      const reason = `Blocked: unsupported protocol (${parsedUrl.protocol}).`;
      await failItem(itemId, "unknown", reason);
      return { ok: false, id: itemId, error: reason };
    }

    // Layer 1: Original domain vs HaGeZi TIF Mini
    const blockedHost = await isDomainBlocked(parsedUrl.hostname);
    assertNotCanceled(itemId);
    if (blockedHost) {
      const reason = `Blocked: domain matched HaGeZi Threat Intelligence Feed (${blockedHost}).`;
      await failItem(itemId, parsedUrl.hostname, reason);
      return { ok: false, id: itemId, error: reason };
    }

    // Layer 2: Pre-check raw URL filename BEFORE cleaning
    const initialRawName = extractRawFilename(srcUrl);
    const initialNameCheck = inspectAndSanitizeName(initialRawName, { fromUrl: true });
    if (!initialNameCheck.ok) {
      await failItem(itemId, "suspicious-file", initialNameCheck.reason);
      return { ok: false, id: itemId, error: initialNameCheck.reason };
    }

    let finalUrl = srcUrl;
    let stem = initialNameCheck.stem;
    let finalExt = initialNameCheck.urlExt;
    let useContentName = initialNameCheck.useContentName;
    let formatLabel = finalExt ? finalExt.toUpperCase() : "MEDIA";
    let category = S.ALLOWED_EXTS[finalExt] || "image";

    // Layer 3: Magic-byte header pre-check (best-effort; strictly blocks on error when enabled)
    if (settings.strictScan) {
      const peek = await peekRemoteMedia(srcUrl, controller.signal);
      assertNotCanceled(itemId);
      if (peek.canceled) throw new PreflightCanceledError();

      if (!peek.ok) {
        const displayName = `${stem}${finalExt ? "." + finalExt : ""}`;
        const reason =
          peek.errorType === "http"
            ? `Blocked: ${peek.reason}`
            : `Blocked (strict check): ${peek.reason}`;
        await failItem(itemId, displayName, reason);
        return { ok: false, id: itemId, error: reason };
      }

      finalUrl = peek.finalUrl;

      // Ensure redirect stayed on http:/https:
      let redirectedUrlObj;
      try {
        redirectedUrlObj = new URL(finalUrl);
      } catch {
        const reason = "Blocked: server redirected to an invalid URL.";
        await failItem(itemId, "suspicious-file", reason);
        return { ok: false, id: itemId, error: reason };
      }
      if (redirectedUrlObj.protocol !== "http:" && redirectedUrlObj.protocol !== "https:") {
        const reason = `Blocked: unsupported redirect protocol (${redirectedUrlObj.protocol}).`;
        await failItem(itemId, "suspicious-file", reason);
        return { ok: false, id: itemId, error: reason };
      }

      // Re-check redirected host against HaGeZi TIF Mini
      try {
        const redirectedHost = redirectedUrlObj.hostname;
        if (redirectedHost !== parsedUrl.hostname) {
          const blockedRedirect = await isDomainBlocked(redirectedHost);
          assertNotCanceled(itemId);
          if (blockedRedirect) {
            const reason = `Blocked: redirect destination matched HaGeZi Threat Intelligence Feed (${blockedRedirect}).`;
            await failItem(itemId, redirectedHost, reason);
            return { ok: false, id: itemId, error: reason };
          }
        }
      } catch {
        // Keep finalUrl check safe
      }

      // Check redirected URL filename if redirected and no Content-Disposition
      if (finalUrl !== srcUrl && !peek.contentDisposition) {
        const redirectCheck = inspectAndSanitizeName(extractRawFilename(finalUrl), { fromUrl: true });
        if (!redirectCheck.ok) {
          await failItem(itemId, "suspicious-file", redirectCheck.reason);
          return { ok: false, id: itemId, error: redirectCheck.reason };
        }
        if (useContentName && !redirectCheck.useContentName && redirectCheck.hasExplicitStem) {
          stem = redirectCheck.stem;
          useContentName = false;
        }
        if (!finalExt && redirectCheck.urlExt) finalExt = redirectCheck.urlExt;
      }

      // Check Content-Disposition filename BEFORE cleaning (.php/.aspx NOT exempted here)
      const cdFilename = parseContentDisposition(peek.contentDisposition);
      if (cdFilename) {
        const cdCheck = inspectAndSanitizeName(cdFilename, { fromUrl: false });
        if (!cdCheck.ok) {
          await failItem(itemId, "suspicious-file", cdCheck.reason);
          return { ok: false, id: itemId, error: cdCheck.reason };
        }
        stem = cdCheck.stem;
        useContentName = false;
        if (!finalExt) finalExt = cdCheck.urlExt;
      }

      let sig = detectMagicBytes(peek.bytes);

      if (!sig.ok && sig.hint === "ebml") {
        if (peek.contentType.includes("video/webm") || finalExt === "webm") {
          sig = { ok: true, ext: "webm", category: "video", label: "WEBM" };
        } else if (peek.contentType.includes("matroska") || finalExt === "mkv") {
          sig = { ok: true, ext: "mkv", category: "video", label: "MKV" };
        }
      }

      if (sig.ok && sig.needsOggVideoCheck) {
        const isOggVideo = peek.contentType.includes("video/ogg") || finalExt === "ogv";
        if (!isOggVideo) {
          sig = { ok: false, reason: "Blocked: Ogg file does not appear to be an OGV video." };
        }
      }

      if (!sig.ok) {
        await failItem(itemId, stem, sig.reason);
        return { ok: false, id: itemId, error: sig.reason };
      }

      // Always name files from their detected content type (e.g. WEBP served as .jpg -> .webp)
      finalExt = sig.ext;
      formatLabel = sig.label;
      category = sig.category;
      if (useContentName) stem = `${sig.category}-${Date.now()}`;
    } else if (!finalExt || !S.ALLOWED_EXTS[finalExt]) {
      const reason = useContentName
        ? 'Blocked: URL ends in a script endpoint (.php/.asp/.aspx/.jsp). Enable "Strict signature check" to inspect and save it by its detected type.'
        : "Blocked: unknown file extension (only allowed image, GIF, and video formats can be downloaded).";
      await failItem(itemId, stem, reason);
      return { ok: false, id: itemId, error: reason };
    } else {
      formatLabel = finalExt.toUpperCase();
      category = S.ALLOWED_EXTS[finalExt];
    }

    const filename = `${stem}.${finalExt}`;
    return await enqueueDownload(itemId, {
      downloadUrl: finalUrl,
      filename,
      subfolder,
      format: formatLabel,
      category,
      isDataUrl: false
    });
  } catch (err) {
    if (err instanceof PreflightCanceledError || canceledItems.has(itemId)) {
      pendingDataUrls.delete(itemId);
      canceledItems.delete(itemId);
      await updateHistoryItem((x) => x.id === itemId, {
        status: "canceled",
        reason: "Canceled by user.",
        filename: "Canceled"
      });
      broadcast({ type: "state-updated" });
      return { ok: false, id: itemId, canceled: true };
    }
    const reason = `Unexpected error during scan: ${String(err?.message || err)}`;
    pendingDataUrls.delete(itemId);
    await updateHistoryItem((x) => x.id === itemId && x.status === "scanning", {
      filename: "Interrupted scan",
      status: "interrupted",
      reason
    });
    await setBadge("!", "#dc2626");
    broadcast({ type: "state-updated" });
    return { ok: false, id: itemId, error: reason };
  } finally {
    preflightControllers.delete(itemId);
    activeScans.delete(itemId);
  }
}

async function cancelItem({ itemId, downloadId }) {
  let item = null;
  if (itemId) item = await getHistoryItem(itemId);
  else if (downloadId != null) item = await findItemByDownloadId(downloadId);

  if (!item) {
    if (downloadId != null) {
      try { await api.downloads.cancel(downloadId); } catch {}
      revokeFirefoxObjectUrl(downloadId);
      await unregisterDownloadMapping(downloadId);
    }
    return { ok: true };
  }

  canceledItems.add(item.id);
  const controller = preflightControllers.get(item.id);
  if (controller) controller.abort();
  pendingDataUrls.delete(item.id);

  if (item.isStream && activeStreams.has(item.id) && nativePort) {
    try { nativePort.postMessage({ action: "cancel", id: item.id }); } catch {}
    activeStreams.delete(item.id);
    streamLiveProgress.delete(item.id);
  }

  await updateHistoryItem((x) => x.id === item.id, {
    cancelRequested: true,
    status: "canceled",
    reason: "Canceled by user.",
    speedBps: 0
  });

  const dlId = item.downloadId != null ? item.downloadId : downloadId;
  if (dlId != null) {
    try { await api.downloads.cancel(dlId); } catch {}
    revokeFirefoxObjectUrl(dlId);
    await unregisterDownloadMapping(dlId);
  }

  if (!activeScans.has(item.id)) canceledItems.delete(item.id);
  broadcast({ type: "state-updated" });
  pumpQueue();
  return { ok: true };
}

// ---------- Browser Download Listeners ----------

api.downloads.onChanged.addListener(async (delta) => {
  if (!delta || delta.id == null) return;
  const item = await findItemByDownloadId(delta.id);
  if (!item) return;
  await syncSingleDownload(item.id, delta.id, {
    updateBadge: true,
    notifyOnDanger: true
  });
});

if (api.downloads.onErased) {
  api.downloads.onErased.addListener(async (downloadId) => {
    revokeFirefoxObjectUrl(downloadId);
    const item = await findItemByDownloadId(downloadId);
    await unregisterDownloadMapping(downloadId);
    if (!item || !S.isActiveStatus(item.status)) return;
    pendingDataUrls.delete(item.id);
    const isCancel = canceledItems.has(item.id) || item.cancelRequested;
    canceledItems.delete(item.id);
    await updateHistoryItem((x) => x.id === item.id, {
      status: isCancel ? "canceled" : "interrupted",
      reason: isCancel ? "Canceled by user." : "Download removed from browser history.",
      speedBps: 0
    });
    broadcast({ type: "state-updated" });
    pumpQueue();
  });
}

// ---------- Setup & Lifecycle ----------

async function registerContextMenu() {
  const mediaProps = {
    id: S.MENU_ID,
    title: S.MENU_TITLE,
    contexts: ["image", "video"]
  };
  // Separate link item with targetUrlPatterns so images like /image.php never lose their menu item.
  const linkProps = {
    id: S.MENU_LINK_ID,
    title: S.MENU_LINK_TITLE,
    contexts: ["link"],
    targetUrlPatterns: S.LINK_TARGET_URL_PATTERNS
  };
  const pageProps = {
    id: S.MENU_PAGE_ID,
    title: S.MENU_PAGE_TITLE,
    contexts: ["page"],
    documentUrlPatterns: ["http://*/*", "https://*/*"]
  };

  if (isFirefox) {
    await api.contextMenus.removeAll().catch(() => {});
    try { api.contextMenus.create(mediaProps); } catch {}
    try { api.contextMenus.create(linkProps); } catch {}
    try { api.contextMenus.create(pageProps); } catch {}
    return;
  }

  await new Promise((resolve) => {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create(mediaProps, () => {
        void chrome.runtime.lastError;
        chrome.contextMenus.create(linkProps, () => {
          void chrome.runtime.lastError;
          chrome.contextMenus.create(pageProps, () => {
            void chrome.runtime.lastError;
            resolve();
          });
        });
      });
    });
  });
}

function setupAlarms() {
  try {
    api.alarms.create(S.ALARM_TIF, { periodInMinutes: 1440 });
    api.alarms.create(S.ALARM_QUEUE, { periodInMinutes: 1 });
  } catch {
    // Ignore alarm error
  }
}

async function initExtension(checkBlocklist = false) {
  await registerContextMenu();
  await pruneBloatedHistoryUrls();
  await rebuildDownloadMapOnStartup();
  await reconcileStaleTasks();
  await reconcileActiveDownloads();
  await pumpQueue();
  setupAlarms();

  if (checkBlocklist) {
    const meta = await getTifMeta();
    const ageMs = meta.updatedAt ? Date.now() - meta.updatedAt : Infinity;
    if (meta.count === 0 || ageMs > S.TIF_MAX_AGE_MS) {
      refreshBlocklist();
    }
  }
}

api.runtime.onInstalled.addListener(() => {
  initExtension(true);
});

api.runtime.onStartup.addListener(() => {
  initExtension(true);
});

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === S.ALARM_TIF) {
    refreshBlocklist();
  } else if (alarm.name === S.ALARM_QUEUE) {
    reconcileStaleTasks()
      .then(() => reconcileActiveDownloads())
      .then(() => pumpQueue())
      .catch(() => {});
  }
});

function handleContextMenuClick(info, tab) {
  const sourcePageUrl = info.pageUrl || tab?.url || "";
  if (info.menuItemId === S.MENU_ID && info.srcUrl) {
    return handleDownloadRequest(info.srcUrl, { sourcePageUrl, linkUrl: info.linkUrl || "" });
  }
  if (info.menuItemId === S.MENU_LINK_ID && info.linkUrl) {
    return handleDownloadRequest(info.linkUrl, { sourcePageUrl });
  }
  if (info.menuItemId === S.MENU_PAGE_ID && sourcePageUrl) {
    return startStreamDownload(sourcePageUrl, { sourcePageUrl });
  }
  return null;
}

api.contextMenus.onClicked.addListener((info, tab) => {
  handleContextMenuClick(info, tab);
});

// Run lightweight recovery whenever the background worker wakes up
rebuildDownloadMapOnStartup()
  .then(() => reconcileStaleTasks())
  .then(() => reconcileActiveDownloads())
  .then(() => pumpQueue())
  .catch(() => {});

// ---------- Popup / Dashboard Message Bridge ----------

async function handleMessage(msg) {
  switch (msg?.type) {
    case "getState": {
      await reconcileStaleTasks();
      const live = await reconcileActiveDownloads();
      for (const [streamId, info] of streamLiveProgress.entries()) {
        live[streamId] = info;
      }
      const [settings, history, tifMeta] = await Promise.all([
        getSettings(),
        getHistory(),
        getTifMeta()
      ]);
      return { ok: true, settings, history, tifMeta, live, nativeHost: nativePortReady };
    }

    case "checkNativeHost": {
      const status = await pingNativeHost();
      return { ok: true, status };
    }

    case "downloadPageVideo": {
      const tabUrl = msg.url || "";
      if (!tabUrl) return { ok: false, error: "No active page URL." };
      return startStreamDownload(tabUrl, { sourcePageUrl: tabUrl });
    }

    case "revealFile": {
      const item = await getHistoryItem(msg.itemId);
      if (!item || !item.savedPath) return { ok: false, error: "Saved file path not found." };
      const port = connectNativePort();
      if (!port) return { ok: false, error: "Local stream engine is not connected." };
      try {
        port.postMessage({ action: "reveal", path: item.savedPath });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    }

    case "clearBadge":
      await setBadge("", "");
      return { ok: true };

    case "saveSettings": {
      const settings = await saveSettings(msg.settings || {});
      broadcast({ type: "state-updated" });
      pumpQueue();
      return { ok: true, settings };
    }

    case "refreshBlocklist": {
      const tifMeta = await refreshBlocklist();
      return { ok: true, tifMeta };
    }

    case "pause": {
      const dlId = msg.downloadId;
      if (!Number.isInteger(dlId)) return { ok: false, error: "Invalid download ID." };
      const item = await findItemByDownloadId(dlId);
      if (!item) return { ok: false, error: "Download not managed by this extension." };
      await api.downloads.pause(dlId);
      await syncSingleDownload(item.id, dlId);
      return { ok: true };
    }

    case "resume": {
      const dlId = msg.downloadId;
      if (!Number.isInteger(dlId)) return { ok: false, error: "Invalid download ID." };
      const item = await findItemByDownloadId(dlId);
      if (!item) return { ok: false, error: "Download not managed by this extension." };
      await api.downloads.resume(dlId);
      await syncSingleDownload(item.id, dlId);
      return { ok: true };
    }

    case "cancel":
      return cancelItem({ itemId: msg.itemId, downloadId: msg.downloadId });

    case "retry": {
      const item = await getHistoryItem(msg.itemId);
      if (!item) return { ok: false, error: "Download item not found." };
      if (item.isDataUrl) {
        return {
          ok: false,
          error: "Inline base64 images aren't saved in history. Right-click the image to download it again."
        };
      }
      const retryUrl = item.fullUrl || item.downloadUrl || item.url;
      const res = item.isStream
        ? await startStreamDownload(retryUrl, { sourcePageUrl: item.sourcePageUrl || "", isRetry: true })
        : await handleDownloadRequest(retryUrl, { sourcePageUrl: item.sourcePageUrl || "", isRetry: true });
      if (res?.id && res.id !== item.id) {
        await withLock(async () => {
          const history = await readHistoryRaw();
          const filtered = history.filter((x) => x.id !== item.id);
          await writeHistoryRaw(filtered);
        });
        broadcast({ type: "state-updated" });
      }
      return res;
    }

    case "removeItem":
      await withLock(async () => {
        const history = await readHistoryRaw();
        const filtered = history.filter((x) => x.id !== msg.itemId || S.isOpenStatus(x.status));
        await writeHistoryRaw(filtered);
      });
      broadcast({ type: "state-updated" });
      return { ok: true };

    case "show": {
      const dlId = msg.downloadId;
      if (!Number.isInteger(dlId)) return { ok: false, error: "Invalid download ID." };
      const item = await findItemByDownloadId(dlId);
      if (!item) return { ok: false, error: "Download not managed by this extension." };
      await api.downloads.show(dlId);
      return { ok: true };
    }

    case "clearHistory":
      await reconcileStaleTasks();
      await reconcileActiveDownloads();
      await withLock(async () => {
        const history = await readHistoryRaw();
        const keep = history.filter((x) => S.isOpenStatus(x.status));
        await writeHistoryRaw(keep);
      });
      broadcast({ type: "state-updated" });
      return { ok: true };

    case "openDashboard":
      if (api.tabs && api.tabs.create) {
        await api.tabs.create({ url: api.runtime.getURL("dashboard.html") });
      }
      return { ok: true };

    default:
      return { ok: false, error: "Unknown message type." };
  }
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender && sender.id && sender.id !== api.runtime.id) {
    sendResponse({ ok: false, error: "Unauthorized sender." });
    return false;
  }
  handleMessage(msg)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});
