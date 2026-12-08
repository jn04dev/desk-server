/**
 * Self-contained browser controller script for the local Desk Server admin page.
 * Executed strictly on 127.0.0.1 with a per-request CSP nonce; zero external deps, zero innerHTML.
 */
export const LOCAL_ADMIN_SCRIPT = `
(function () {
  "use strict";

  var SVG_NS = "http://www.w3.org/2000/svg";
  var SAFE_SVG_PATH_RE = /^[MmHhVvZz0-9.\\s-]+$/;
  var activePairing = null;
  var expiryTimer = null;
  var pendingRevokeId = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function setText(id, value) {
    var el = byId(id);
    if (el) el.textContent = value;
  }

  function formatUptime(sec) {
    if (typeof sec !== "number" || !isFinite(sec) || sec < 0) return "Unknown";
    var s = Math.floor(sec);
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    var rem = s % 60;
    if (d > 0) return d + "d " + h + "h";
    if (h > 0) return h + "h " + m + "m";
    if (m > 0) return m + "m " + rem + "s";
    return rem + "s";
  }

  function formatDate(ts) {
    if (typeof ts !== "number" || !isFinite(ts) || ts <= 0) return "Never";
    try {
      return new Date(ts).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch (_) {
      return new Date(ts).toISOString();
    }
  }

  function copyText(text, btn) {
    if (!text) return;
    var orig = btn.textContent;
    function done(ok) {
      btn.textContent = ok ? "Copied" : "Copy failed";
      setTimeout(function () {
        btn.textContent = orig;
      }, 1600);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { done(true); },
        function () { fallbackCopy(text, done); }
      );
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, cb) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.className = "sr-only";
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(ta);
      cb(Boolean(ok));
    } catch (_) {
      cb(false);
    }
  }

  function renderQr(container, qr) {
    while (container.firstChild) container.removeChild(container.firstChild);
    if (
      !qr ||
      typeof qr.size !== "number" ||
      qr.size <= 0 ||
      typeof qr.pathData !== "string" ||
      !SAFE_SVG_PATH_RE.test(qr.pathData)
    ) {
      var msg = document.createElement("span");
      msg.className = "muted";
      msg.textContent = "QR unavailable";
      container.appendChild(msg);
      return;
    }
    var svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + String(qr.size) + " " + String(qr.size));
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "One-time device pairing QR code");
    svg.setAttribute("shape-rendering", "crispEdges");

    var bg = document.createElementNS(SVG_NS, "rect");
    bg.setAttribute("width", String(qr.size));
    bg.setAttribute("height", String(qr.size));
    bg.setAttribute("fill", "#ffffff");
    svg.appendChild(bg);

    var path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", qr.pathData);
    path.setAttribute("fill", "#1c1917");
    svg.appendChild(path);

    container.appendChild(svg);
  }

  function updateExpiryTicker() {
    var badge = byId("pair-expiry");
    if (!badge || !activePairing) return;
    var remMs = activePairing.expiresAt - Date.now();
    if (remMs <= 0) {
      badge.textContent = "Expired";
      badge.className = "pill pill-err";
      if (expiryTimer) {
        clearInterval(expiryTimer);
        expiryTimer = null;
      }
      return;
    }
    var totalS = Math.ceil(remMs / 1000);
    var m = Math.floor(totalS / 60);
    var s = totalS % 60;
    badge.textContent = "Expires in " + m + "m " + (s < 10 ? "0" : "") + s + "s";
    badge.className = "pill pill-warn";
  }

  function showPairing(data) {
    activePairing = data;
    var box = byId("pair-result");
    box.classList.remove("hidden");
    renderQr(byId("pair-qr"), data.qr);
    setText("pair-label-out", data.label || "Remote device");
    setText("pair-code-out", data.code || "");
    var linkWrap = byId("pair-link-wrap");
    var copyLinkBtn = byId("copy-link-btn");
    if (data.pairUrl) {
      linkWrap.classList.remove("hidden");
      setText("pair-link-out", data.pairUrl);
      copyLinkBtn.disabled = false;
    } else {
      linkWrap.classList.add("hidden");
      setText("pair-link-out", "");
      copyLinkBtn.disabled = true;
    }
    if (expiryTimer) clearInterval(expiryTimer);
    updateExpiryTicker();
    expiryTimer = setInterval(updateExpiryTicker, 1000);
  }

  function renderDevices(devices) {
    var tbody = byId("devices-tbody");
    var empty = byId("devices-empty");
    var tableWrap = byId("devices-table-wrap");
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);

    if (!Array.isArray(devices) || devices.length === 0) {
      empty.classList.remove("hidden");
      tableWrap.classList.add("hidden");
      setText("devices-count", "0 paired");
      return;
    }
    empty.classList.add("hidden");
    tableWrap.classList.remove("hidden");
    setText("devices-count", String(devices.length) + " paired");

    devices.forEach(function (dev) {
      var tr = document.createElement("tr");

      var tdLabel = document.createElement("td");
      var strong = document.createElement("strong");
      strong.textContent = dev.label || "Unnamed device";
      tdLabel.appendChild(strong);
      var br = document.createElement("br");
      tdLabel.appendChild(br);
      var idSpan = document.createElement("span");
      idSpan.className = "mono muted";
      idSpan.textContent = dev.id || "";
      tdLabel.appendChild(idSpan);
      tr.appendChild(tdLabel);

      var tdAuth = document.createElement("td");
      var authPill = document.createElement("span");
      var isExpired = typeof dev.expiresAt === "number" && dev.expiresAt <= Date.now();
      authPill.className = isExpired ? "pill pill-err" : (dev.hasDeviceKey ? "pill pill-ok" : "pill");
      authPill.textContent = isExpired ? "Expired" : (dev.hasDeviceKey ? "ES256" : "Token");
      tdAuth.appendChild(authPill);
      tr.appendChild(tdAuth);

      var tdPaired = document.createElement("td");
      tdPaired.textContent = formatDate(dev.pairedAt);
      tr.appendChild(tdPaired);

      var tdUsed = document.createElement("td");
      tdUsed.textContent = formatDate(dev.lastUsedAt);
      tr.appendChild(tdUsed);

      var tdAct = document.createElement("td");
      tdAct.className = "actions-cell";

      if (pendingRevokeId === dev.id) {
        var wrap = document.createElement("span");
        wrap.className = "confirm-inline";

        var confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "btn btn-danger btn-sm";
        confirmBtn.textContent = "Confirm revoke";
        confirmBtn.addEventListener("click", function () {
          revokeDevice(dev.id);
        });

        var cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "btn btn-sm";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", function () {
          pendingRevokeId = null;
          loadDevices();
        });

        wrap.appendChild(confirmBtn);
        wrap.appendChild(cancelBtn);
        tdAct.appendChild(wrap);
      } else {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-danger btn-sm";
        btn.textContent = "Revoke";
        btn.addEventListener("click", function () {
          pendingRevokeId = dev.id;
          loadDevices();
        });
        tdAct.appendChild(btn);
      }
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    });
  }

  function renderAudit(events) {
    var tbody = byId("audit-tbody");
    var empty = byId("audit-empty");
    var wrap = byId("audit-table-wrap");
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);

    if (!Array.isArray(events) || events.length === 0) {
      empty.classList.remove("hidden");
      wrap.classList.add("hidden");
      return;
    }
    empty.classList.add("hidden");
    wrap.classList.remove("hidden");

    events.forEach(function (ev) {
      var tr = document.createElement("tr");

      var tdTime = document.createElement("td");
      tdTime.className = "mono";
      tdTime.textContent = formatDate(ev.createdAt);
      tr.appendChild(tdTime);

      var tdKind = document.createElement("td");
      tdKind.className = "mono";
      tdKind.textContent = ev.kind || "";
      tr.appendChild(tdKind);

      var tdSummary = document.createElement("td");
      tdSummary.textContent = ev.summary || "";
      tr.appendChild(tdSummary);

      var tdDev = document.createElement("td");
      tdDev.className = "mono muted";
      tdDev.textContent = ev.deviceId || "local";
      tr.appendChild(tdDev);

      var tdPort = document.createElement("td");
      tdPort.textContent = ev.portKind || "";
      tr.appendChild(tdPort);

      tbody.appendChild(tr);
    });
  }

  function setStatus(elId, msg, isErr) {
    var el = byId(elId);
    if (!el) return;
    el.textContent = msg || "";
    el.className = isErr ? "status-msg status-err" : "status-msg";
  }

  function safeJson(res) {
    return res.json().catch(function () { return null; });
  }

  function loadHealthAndSnapshot() {
    return Promise.all([
      fetch("/api/health").then(safeJson),
      fetch("/api/snapshot").then(safeJson),
    ]).then(function (results) {
      var health = results[0] || {};
      var snap = results[1] || {};
      var stats = (snap.telemetry && snap.telemetry.techStats) || null;
      var audio = (snap.telemetry && snap.telemetry.audioRoute) || null;
      var voice = snap.voice || null;

      var statusBadge = byId("server-status-pill");
      if (health.ok) {
        statusBadge.textContent = health.herdrOnline ? "Healthy" : "Herdr offline";
        statusBadge.className = health.herdrOnline ? "pill pill-ok" : "pill pill-warn";
      } else {
        statusBadge.textContent = "Degraded";
        statusBadge.className = "pill pill-err";
      }

      setText("m-uptime", stats ? formatUptime(stats.serverUptimeS) : "Online");
      setText("m-sha", stats && stats.serverGitSha ? stats.serverGitSha : "Unknown");
      setText("m-herdr", health.herdrOnline ? "Connected" : "Offline");
      setText("m-herdr-sub", snap.herdrError ? String(snap.herdrError) : "Port " + String(health.port || ""));

      var spaceCount = typeof health.spaces === "number" ? health.spaces : (Array.isArray(snap.spaces) ? snap.spaces.length : 0);
      setText("m-spaces", String(spaceCount));
      if (stats && stats.panesByStatus) {
        setText(
          "m-spaces-sub",
          String(stats.panesByStatus.working || 0) + " working, " +
          String(stats.panesByStatus.blocked || 0) + " blocked"
        );
      }

      if (audio) {
        var inDev = audio.input || "Default mic";
        var outDev = audio.output || "Default speaker";
        setText("m-audio", audio.blackholeActive ? "Bridged (BlackHole)" : outDev);
        setText("m-audio-sub", "In: " + inDev + " | Out: " + outDev);
      } else if (voice) {
        setText("m-audio", voice.label || voice.engine || "Standby");
        setText("m-audio-sub", voice.hint || "");
      } else {
        setText("m-audio", "Standby");
        setText("m-audio-sub", "");
      }
    }).catch(function () {
      var statusBadge = byId("server-status-pill");
      statusBadge.textContent = "Offline";
      statusBadge.className = "pill pill-err";
    });
  }

  function loadDevices() {
    return fetch("/api/devices")
      .then(safeJson)
      .then(function (data) {
        if (!data || !data.ok) {
          setStatus("devices-status", (data && data.error) || "Unable to load paired devices.", true);
          return;
        }
        setStatus("devices-status", "", false);
        var remoteUrl = data.tailnet && data.tailnet.remoteUrl;
        setText("m-tailnet", remoteUrl || "Not configured");
        setText(
          "m-tailnet-sub",
          data.tailnet && data.tailnet.enabled
            ? (data.tailnet.https ? "Tailscale HTTPS active" : "Tailscale HTTP active")
            : "Local loopback only"
        );
        renderDevices(data.devices || []);
      })
      .catch(function () {
        setStatus("devices-status", "Failed to load paired devices.", true);
      });
  }

  function loadAudit() {
    return fetch("/api/audit?limit=40")
      .then(safeJson)
      .then(function (data) {
        if (!data || !data.ok) return;
        renderAudit(data.events || []);
      })
      .catch(function () {
        // ignore transient audit fetch errors
      });
  }

  function revokeDevice(id) {
    setStatus("devices-status", "Revoking device...", false);
    fetch("/api/devices/" + encodeURIComponent(id) + "/forget", {
      method: "POST",
    })
      .then(safeJson)
      .then(function (data) {
        pendingRevokeId = null;
        if (!data || !data.ok) {
          setStatus("devices-status", (data && data.error) || "Revoke failed.", true);
          return;
        }
        setStatus("devices-status", "Device revoked.", false);
        loadDevices();
        if (byId("audit-details").open) loadAudit();
      })
      .catch(function () {
        pendingRevokeId = null;
        setStatus("devices-status", "Revoke request failed.", true);
      });
  }

  function refreshAll() {
    loadHealthAndSnapshot();
    loadDevices();
    if (byId("audit-details").open) loadAudit();
  }

  byId("pair-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var input = byId("device-label-input");
    var submitBtn = byId("pair-submit-btn");
    var label = (input.value || "").trim() || "Remote device";
    submitBtn.disabled = true;
    setStatus("pair-status", "Generating one-time pairing code...", false);
    fetch("/api/devices/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: label }),
    })
      .then(safeJson)
      .then(function (data) {
        submitBtn.disabled = false;
        if (!data || !data.ok) {
          setStatus("pair-status", (data && data.error) || "Could not create pairing code.", true);
          return;
        }
        setStatus("pair-status", "Scan this QR code in Desk OS on Mac or iPhone within 5 minutes.", false);
        showPairing(data);
        if (byId("audit-details").open) loadAudit();
      })
      .catch(function () {
        submitBtn.disabled = false;
        setStatus("pair-status", "Failed to reach local Desk Server.", true);
      });
  });

  byId("copy-link-btn").addEventListener("click", function () {
    if (activePairing && activePairing.pairUrl) {
      copyText(activePairing.pairUrl, byId("copy-link-btn"));
    }
  });

  byId("copy-code-btn").addEventListener("click", function () {
    if (activePairing && activePairing.code) {
      copyText(activePairing.code, byId("copy-code-btn"));
    }
  });

  byId("refresh-btn").addEventListener("click", refreshAll);

  byId("audit-details").addEventListener("toggle", function (ev) {
    if (ev.target && ev.target.open) loadAudit();
  });

  refreshAll();
  setInterval(function () {
    if (!document.hidden) refreshAll();
  }, 15000);
})();
`;
