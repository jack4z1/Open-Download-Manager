(function () {
  "use strict";

  const api = globalThis.browser ?? globalThis.chrome;
  const S = globalThis.ODMShared;
  const $ = (id) => document.getElementById(id);
  const IS_DASHBOARD = document.body.dataset.mode === "dashboard";

  const STATUS_LABELS = {
    scanning: "Checking",
    waiting: "Queued",
    downloading: "Downloading",
    paused: "Paused",
    checking_browser: "Browser scan",
    complete: "Complete",
    blocked: "Blocked",
    interrupted: "Interrupted",
    canceled: "Canceled"
  };

  let currentFilter = "all";
  let searchQuery = "";
  let sortBy = "newest";
  let pollTimer = null;
  let toastTimer = null;
  let settingsInitialized = false;
  let settingsDirty = false;
  let lastState = null;
  const speedSamples = new Map();

  function send(msg) {
    return api.runtime.sendMessage(msg);
  }

  function renderNativeStatus(status) {
    const el = $("nativeStatus");
    if (!el) return;
    if (!status) {
      el.textContent = "Click Check to verify local helper.";
      el.className = "hint";
      return;
    }
    if (status.available) {
      const ff = status.ffmpegAvailable ? "yt-dlp + ffmpeg ready" : "yt-dlp ready (ffmpeg missing)";
      el.textContent = `Connected · ${ff}`;
      el.className = "hint ok";
    } else {
      el.textContent = "Not installed — run native-host\\install.ps1 for YouTube & HLS streams.";
      el.className = "hint warn";
    }
  }

  function showToast(text) {
    const el = $("toast");
    if (!el) return;
    el.textContent = text;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatTimeAgo(ts) {
    if (!ts) return "never";
    const mins = Math.floor((Date.now() - ts) / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  }

  function computeSpeed(id, bytesReceived) {
    const now = Date.now();
    const prev = speedSamples.get(id);
    speedSamples.set(id, { bytes: bytesReceived, time: now });
    if (!prev || now <= prev.time) return "";
    const rate = ((bytesReceived - prev.bytes) / (now - prev.time)) * 1000;
    return rate > 0 ? `${formatBytes(rate)}/s` : "";
  }

  function updateFolderHint(subfolder, perType = false) {
    const base = subfolder ? `Downloads/${subfolder}/` : "Downloads/";
    const target = perType ? `${base}{Images,GIFs,Videos}/` : base;
    $("folderHint").textContent = `Saving to ${target} (does not change browser settings)`;
  }

  function renderTifWarning(meta) {
    const banner = $("tifWarningBanner");
    const text = $("tifWarningText");
    const btn = $("tifWarningBtn");
    if (!banner || !text || !btn) return;

    const count = Number(meta?.count) || 0;
    const updatedAt = Number(meta?.updatedAt) || 0;
    const ageMs = updatedAt > 0 ? Date.now() - updatedAt : Infinity;
    const isUpdating = meta?.status === "updating";
    const isEmpty = count === 0;
    const isOld = count > 0 && ageMs > S.TIF_WARN_AGE_MS;

    if (!isEmpty && !isOld) {
      banner.hidden = true;
      return;
    }

    banner.hidden = false;
    btn.disabled = isUpdating;
    btn.textContent = isUpdating ? "Updating..." : "Update";

    if (isUpdating) {
      text.textContent = isEmpty
        ? "Downloading threat blocklist..."
        : "Updating outdated threat blocklist...";
    } else if (isEmpty) {
      text.textContent = "Threat blocklist is empty — domain blocking isn't active yet.";
    } else {
      const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
      text.textContent = `Threat blocklist is ${days}d old — update recommended.`;
    }
  }

  function renderTifMeta(meta) {
    renderTifWarning(meta);
    const btn = $("refreshTifBtn");
    const status = $("tifStatus");
    if (!btn || !status) return;

    const updating = meta.status === "updating";
    btn.disabled = updating;
    btn.textContent = updating ? "Updating..." : "Update";

    if (updating) {
      status.textContent = "Downloading HaGeZi TIF Mini...";
      status.className = "hint";
    } else if (meta.status === "ready") {
      status.textContent = `${meta.count.toLocaleString()} domains • updated ${formatTimeAgo(meta.updatedAt)}`;
      status.className = "hint ok";
    } else if (meta.status === "stale") {
      status.textContent = `${meta.count.toLocaleString()} domains (kept cached; update failed: ${meta.error})`;
      status.className = "hint warn";
    } else if (meta.status === "error") {
      status.textContent = `Not loaded (${meta.error})`;
      status.className = "hint err";
    } else {
      status.textContent = "Waiting for initial sync...";
      status.className = "hint";
    }
  }

  function makeButton(label, onClick, variant = "", disabled = false, title = "") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = variant ? `mini-btn ${variant}` : "mini-btn";
    btn.textContent = label;
    btn.disabled = disabled;
    if (title) btn.title = title;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function buildActions(item, liveInfo) {
    const actions = document.createElement("div");
    actions.className = "item-actions";

    if (item.status === "scanning" || item.status === "waiting") {
      actions.appendChild(
        makeButton("Cancel", async () => {
          await send({ type: "cancel", itemId: item.id, downloadId: item.downloadId });
          await refresh();
        }, "danger")
      );
      return actions;
    }

    if (item.status === "downloading" || item.status === "checking_browser") {
      if (item.downloadId != null && !item.isStream) {
        actions.appendChild(
          makeButton("Pause", async () => {
            await send({ type: "pause", downloadId: item.downloadId });
            await refresh();
          })
        );
      }
      actions.appendChild(
        makeButton("Cancel", async () => {
          await send({ type: "cancel", itemId: item.id, downloadId: item.downloadId });
          await refresh();
        }, "danger")
      );
      return actions;
    }

    if (item.status === "paused") {
      if (item.downloadId != null && (!liveInfo || liveInfo.canResume)) {
        actions.appendChild(
          makeButton("Resume", async () => {
            await send({ type: "resume", downloadId: item.downloadId });
            await refresh();
          }, "alt")
        );
      }
      actions.appendChild(
        makeButton("Cancel", async () => {
          await send({ type: "cancel", itemId: item.id, downloadId: item.downloadId });
          await refresh();
        }, "danger")
      );
      return actions;
    }

    if (item.status === "complete" && item.downloadId != null) {
      actions.appendChild(
        makeButton("Show in folder", async () => {
          await send({ type: "show", downloadId: item.downloadId });
        }, "alt")
      );
    } else if (item.status === "complete" && item.isStream && item.savedPath) {
      actions.appendChild(
        makeButton("Show in folder", async () => {
          const res = await send({ type: "revealFile", itemId: item.id });
          if (res && !res.ok && res.error) showToast(res.error);
        }, "alt")
      );
    }

    if (item.status === "interrupted" || item.status === "canceled" || item.status === "blocked") {
      const canRetry = !item.isDataUrl;
      actions.appendChild(
        makeButton(
          "Retry",
          async () => {
            const res = await send({ type: "retry", itemId: item.id });
            if (res && res.error) showToast(res.error);
            await refresh();
          },
          "alt",
          !canRetry,
          canRetry ? "" : "Inline data: URLs are not stored in history; right-click the image again."
        )
      );
    }

    if (S.isFinishedOrFailedStatus(item.status)) {
      actions.appendChild(
        makeButton("Remove", async () => {
          await send({ type: "removeItem", itemId: item.id });
          await refresh();
        })
      );
    }

    return actions;
  }

  function filterAndSortHistory(history) {
    let items = history.filter((item) => {
      if (currentFilter === "active") return S.isOpenStatus(item.status);
      if (currentFilter === "complete") return item.status === "complete";
      if (currentFilter === "blocked") {
        return item.status === "blocked" || item.status === "interrupted" || item.status === "canceled";
      }
      return true;
    });

    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      items = items.filter(
        (item) =>
          (item.filename || "").toLowerCase().includes(q) ||
          (item.url || "").toLowerCase().includes(q)
      );
    }

    if (sortBy === "oldest") {
      items = items.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    } else if (sortBy === "name") {
      items = items.slice().sort((a, b) => (a.filename || "").localeCompare(b.filename || ""));
    }
    return items;
  }

  function renderItemCard(item, live, focusId) {
    const card = document.createElement("div");
    let cls = `item ${item.status}`;
    if (focusId && focusId === item.id) cls += " flash";
    card.className = cls;
    card.dataset.itemId = item.id;

    const top = document.createElement("div");
    top.className = "item-top";

    const name = document.createElement("div");
    name.className = "filename";
    name.textContent = item.filename || "download";
    name.title = item.filename || "";

    const badge = document.createElement("span");
    badge.className = `badge ${item.status}`;
    badge.textContent =
      item.status === "complete"
        ? item.format || "Done"
        : STATUS_LABELS[item.status] || item.status;

    top.append(name, badge);
    card.appendChild(top);

    const liveInfo =
      item.downloadId != null
        ? live[item.downloadId]
        : (item.isStream ? live[item.id] : null);
    const meta = document.createElement("div");
    meta.className = "item-meta";

    const leftMeta = document.createElement("span");
    leftMeta.textContent = item.subfolder ? `Downloads/${item.subfolder}` : "Downloads";

    const rightMeta = document.createElement("span");
    if (liveInfo && S.isActiveStatus(item.status)) {
      const sizeStr =
        liveInfo.totalBytes > 0
          ? `${formatBytes(liveInfo.bytesReceived)} / ${formatBytes(liveInfo.totalBytes)}`
          : formatBytes(liveInfo.bytesReceived);
      const speed =
        item.status === "downloading" || item.status === "checking_browser"
          ? (item.isStream && liveInfo.speedBps > 0
              ? `${formatBytes(liveInfo.speedBps)}/s`
              : computeSpeed(item.downloadId || item.id, liveInfo.bytesReceived))
          : "";
      rightMeta.textContent = speed ? `${sizeStr} • ${speed}` : sizeStr;
    } else if (item.status === "complete" && item.totalBytes > 0) {
      rightMeta.textContent = `${formatBytes(item.totalBytes)} • ${formatTimeAgo(item.createdAt)}`;
    } else {
      rightMeta.textContent = `${item.format || "—"} • ${formatTimeAgo(item.createdAt)}`;
    }

    meta.append(leftMeta, rightMeta);
    card.appendChild(meta);

    if (S.isActiveStatus(item.status)) {
      const track = document.createElement("div");
      track.className = "progress-track";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      let pct = 15;
      if (liveInfo && Number.isFinite(liveInfo.percent) && liveInfo.percent > 0) {
        pct = Math.min(100, Math.round(liveInfo.percent));
      } else if (liveInfo && liveInfo.totalBytes > 0) {
        pct = Math.min(100, Math.round((liveInfo.bytesReceived / liveInfo.totalBytes) * 100));
      }
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      card.appendChild(track);
    }

    if (item.reason) {
      const reason = document.createElement("div");
      if (item.status === "scanning" || item.status === "waiting" || item.status === "checking_browser") {
        reason.className = "reason info";
      } else if (item.status === "complete" || item.status === "downloading" || item.status === "paused") {
        reason.className = "reason warn";
      } else {
        reason.className = "reason";
      }
      reason.textContent = item.reason;
      card.appendChild(reason);
    }

    const actions = buildActions(item, liveInfo);
    if (actions.childElementCount > 0) card.appendChild(actions);

    return card;
  }

  function renderStats(history) {
    $("statActive").textContent = history.filter((x) => S.isOpenStatus(x.status)).length;
    $("statDone").textContent = history.filter((x) => x.status === "complete").length;
    $("statBlocked").textContent = history.filter(
      (x) => x.status === "blocked" || x.status === "interrupted" || x.status === "canceled"
    ).length;
    if ($("statTotal")) $("statTotal").textContent = history.length;
    const clearBtn = $("clearBtn");
    if (clearBtn) {
      const hasFinished = history.some((x) => S.isFinishedOrFailedStatus(x.status));
      clearBtn.disabled = !hasFinished;
    }
  }

  function renderList(history, live, focusId) {
    const listEl = $("list");
    listEl.textContent = "";
    const filtered = filterAndSortHistory(history);

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent =
        history.length === 0
          ? 'No downloads yet. Right-click any image, GIF, or video and pick Download with "Open Download Manager".'
          : "No matching downloads.";
      listEl.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      listEl.appendChild(renderItemCard(item, live, focusId));
    }

    if (focusId) {
      const el = listEl.querySelector(`[data-item-id="${focusId}"]`);
      if (el) el.scrollIntoView({ block: "center" });
    }
  }

  async function refresh(event) {
    let res;
    try {
      res = await send({ type: "getState" });
    } catch {
      return;
    }
    if (!res?.ok) return;
    lastState = res;

    for (const id of speedSamples.keys()) {
      if (!res.live || !(id in res.live)) speedSamples.delete(id);
    }

    if (!settingsInitialized || !settingsDirty) {
      $("subfolderInput").value = res.settings.subfolder || "";
      $("strictToggle").checked = res.settings.strictScan !== false;
      $("maxConcurrentSelect").value = String(res.settings.maxConcurrent || 3);
      $("skipDuplicatesToggle").checked = res.settings.skipDuplicates !== false;
      if ($("perTypeSubfoldersToggle")) {
        $("perTypeSubfoldersToggle").checked = Boolean(res.settings.perTypeSubfolders);
      }
      updateFolderHint(res.settings.subfolder || "", Boolean(res.settings.perTypeSubfolders));
      settingsInitialized = true;
    }

    renderTifMeta(res.tifMeta);
    renderNativeStatus(res.nativeHost);
    renderStats(res.history);
    renderList(res.history, res.live || {}, event?.focusId);
    if (event?.toast) showToast(event.toast);

    const hasActive =
      res.tifMeta.status === "updating" ||
      res.history.some((x) => S.isOpenStatus(x.status));

    if (hasActive && !pollTimer) {
      pollTimer = setInterval(() => refresh(), 650);
    } else if (!hasActive && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // Tabs (with ARIA state & ArrowLeft/ArrowRight keyboard support)
  const tabEls = Array.from(document.querySelectorAll(".tab"));
  function activateTab(tab) {
    tabEls.forEach((t) => {
      const isSelected = t === tab;
      t.classList.toggle("active", isSelected);
      t.setAttribute("aria-selected", String(isSelected));
      t.tabIndex = isSelected ? 0 : -1;
    });
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    $(`view-${tab.dataset.view}`).classList.add("active");
  }
  tabEls.forEach((tab, idx) => {
    tab.addEventListener("click", () => activateTab(tab));
    tab.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      const dir = e.key === "ArrowRight" ? 1 : -1;
      const next = tabEls[(idx + dir + tabEls.length) % tabEls.length];
      activateTab(next);
      next.focus();
    });
  });

  // Filter chips
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll(".chip").forEach((c) => {
        const active = c === chip;
        c.classList.toggle("active", active);
        c.setAttribute("aria-pressed", String(active));
      });
      currentFilter = chip.dataset.filter;
      if (lastState) renderList(lastState.history, lastState.live || {});
    });
  });

  // Settings controls
  function markSettingsDirty() {
    settingsDirty = true;
    const note = $("savedNote");
    if (note) {
      note.textContent = "Unsaved changes";
      note.className = "saved-note dirty";
    }
  }
  ["subfolderInput", "strictToggle", "maxConcurrentSelect", "skipDuplicatesToggle", "perTypeSubfoldersToggle"].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener("input", markSettingsDirty);
    el.addEventListener("change", markSettingsDirty);
  });

  $("saveSettingsBtn").addEventListener("click", async () => {
    const res = await send({
      type: "saveSettings",
      settings: {
        subfolder: $("subfolderInput").value,
        strictScan: $("strictToggle").checked,
        maxConcurrent: Number($("maxConcurrentSelect").value) || 3,
        skipDuplicates: $("skipDuplicatesToggle").checked,
        perTypeSubfolders: Boolean($("perTypeSubfoldersToggle")?.checked)
      }
    });
    if (res?.ok) {
      settingsDirty = false;
      $("subfolderInput").value = res.settings.subfolder;
      updateFolderHint(res.settings.subfolder, Boolean(res.settings.perTypeSubfolders));
      const note = $("savedNote");
      note.textContent = "Settings saved.";
      note.className = "saved-note";
      showToast("Settings saved");
      setTimeout(() => {
        if (!settingsDirty && note.textContent === "Settings saved.") note.textContent = "";
      }, 2200);
    }
  });

  $("subfolderInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("saveSettingsBtn").click();
  });

  async function triggerBlocklistRefresh() {
    renderTifMeta({ status: "updating", count: lastState?.tifMeta?.count || 0, updatedAt: lastState?.tifMeta?.updatedAt || 0 });
    try {
      const res = await send({ type: "refreshBlocklist" });
      if (res?.ok && res.tifMeta?.status === "ready") {
        showToast(`Blocklist updated (${res.tifMeta.count.toLocaleString()} domains)`);
      } else if (res?.tifMeta?.error) {
        showToast(`Update failed — ${res.tifMeta.error}`);
      }
    } catch {
      showToast("Update interrupted — try again.");
    } finally {
      await refresh();
    }
  }

  const refreshTifBtn = $("refreshTifBtn");
  if (refreshTifBtn) {
    refreshTifBtn.addEventListener("click", triggerBlocklistRefresh);
  }
  if ($("tifWarningBtn")) {
    $("tifWarningBtn").addEventListener("click", triggerBlocklistRefresh);
  }

  $("clearBtn").addEventListener("click", async () => {
    await send({ type: "clearHistory" });
    await refresh();
  });

  const openDashBtn = $("openDashboardBtn");
  if (openDashBtn) {
    openDashBtn.addEventListener("click", () => {
      send({ type: "openDashboard" }).catch(() => {});
    });
  }

  const pageVideoBtn = $("pageVideoBtn");
  if (pageVideoBtn) {
    pageVideoBtn.addEventListener("click", async () => {
      try {
        const tabs = await api.tabs.query({ active: true, currentWindow: true });
        const tabUrl = tabs?.[0]?.url || "";
        if (!/^https?:/i.test(tabUrl)) {
          showToast("Open a webpage with a video first.");
          return;
        }
        const res = await send({ type: "downloadPageVideo", url: tabUrl });
        if (res && !res.ok && res.error) showToast(res.error);
        else if (res?.duplicate) showToast("Already downloading this stream.");
        else showToast("Starting stream download...");
        await refresh();
      } catch {
        showToast("Could not read active tab URL.");
      }
    });
  }

  const recheckNativeBtn = $("recheckNativeBtn");
  if (recheckNativeBtn) {
    recheckNativeBtn.addEventListener("click", async () => {
      recheckNativeBtn.disabled = true;
      try {
        const res = await send({ type: "checkNativeHost" });
        if (res?.ok) renderNativeStatus(res.status);
      } finally {
        recheckNativeBtn.disabled = false;
      }
    });
  }

  if (IS_DASHBOARD) {
    $("queueSearch").addEventListener("input", (e) => {
      searchQuery = e.target.value.trim();
      if (lastState) renderList(lastState.history, lastState.live || {});
    });
    $("queueSort").addEventListener("change", (e) => {
      sortBy = e.target.value;
      if (lastState) renderList(lastState.history, lastState.live || {});
    });
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "state-updated") refresh(msg);
  });

  window.addEventListener("pagehide", () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  });

  send({ type: "clearBadge" }).catch(() => {});
  if ($("nativeStatus")) {
    send({ type: "checkNativeHost" }).then((r) => r?.ok && renderNativeStatus(r.status)).catch(() => {});
  }
  refresh();
})();
