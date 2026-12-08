import crypto from "node:crypto";
import { Effect } from "effect";
import type { Context, Hono } from "hono";
import type { DeviceLookup, PortKind, SecurityGuardApi } from "../security/guard.js";
import { LOCAL_ADMIN_SCRIPT } from "./adminPageClient.js";

function normalizeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function makeNonce(): string {
  return crypto.randomBytes(16).toString("base64");
}

function applyHtmlSecurityHeaders(c: Context, csp: string): void {
  c.header("Content-Type", "text/html; charset=utf-8");
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", csp);
}

const SHARED_CSS = `
:root {
  --bg: #f6f4ef;
  --surface: #ffffff;
  --inset: #efece4;
  --border: #e5dfd3;
  --border-strong: #d4ccbd;
  --ink: #1c1917;
  --ink-2: #57534e;
  --ink-3: #78716c;
  --amber: #b45309;
  --amber-on: #ffffff;
  --amber-bg: #fef3c7;
  --green: #15803d;
  --green-bg: #dcfce7;
  --red: #b91c1c;
  --red-bg: #fee2e2;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131210;
    --surface: #1c1a17;
    --inset: #25221e;
    --border: #2d2924;
    --border-strong: #3e3830;
    --ink: #f5f2eb;
    --ink-2: #bdb6aa;
    --ink-3: #8b8378;
    --amber: #f59e0b;
    --amber-on: #131210;
    --amber-bg: rgba(245, 158, 11, 0.16);
    --green: #4ade80;
    --green-bg: rgba(74, 222, 128, 0.14);
    --red: #f87171;
    --red-bg: rgba(248, 113, 113, 0.16);
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
.wrap {
  max-width: 880px;
  margin: 0 auto;
  padding: 28px 20px 56px;
}
.wrap-remote {
  max-width: 520px;
  margin: 64px auto 0;
  padding: 0 20px;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 20px;
  flex-wrap: wrap;
}
.title {
  margin: 0;
  font-size: 22px;
  font-weight: 650;
  letter-spacing: -0.02em;
}
.subtitle {
  margin: 3px 0 0;
  font-size: 13px;
  color: var(--ink-2);
}
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 18px 20px;
  margin-bottom: 16px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}
.card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--inset);
  color: var(--ink-2);
}
.pill-ok { background: var(--green-bg); color: var(--green); }
.pill-warn { background: var(--amber-bg); color: var(--amber); }
.pill-err { background: var(--red-bg); color: var(--red); }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 10px;
}
.metric {
  background: var(--inset);
  border-radius: 10px;
  padding: 10px 12px;
  min-width: 0;
}
.metric-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3);
  margin-bottom: 4px;
}
.metric-val {
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  word-break: break-word;
}
.metric-sub {
  font-size: 12px;
  color: var(--ink-2);
  margin-top: 2px;
  word-break: break-word;
}
.form-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
.input {
  flex: 1 1 220px;
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid var(--border-strong);
  background: var(--bg);
  color: var(--ink);
  font-size: 14px;
}
.input:focus {
  outline: 2px solid var(--amber);
  outline-offset: 1px;
}
.btn {
  appearance: none;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink);
  border-radius: 9px;
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.btn:hover:not(:disabled) { border-color: var(--ink-2); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-primary {
  background: var(--amber);
  border-color: var(--amber);
  color: var(--amber-on);
}
.btn-primary:hover:not(:disabled) { filter: brightness(0.95); }
.btn-danger {
  border-color: var(--red);
  color: var(--red);
  background: transparent;
}
.btn-danger:hover:not(:disabled) { background: var(--red-bg); }
.btn-sm { padding: 5px 10px; font-size: 12px; }
.pair-box {
  margin-top: 16px;
  padding: 16px;
  border-radius: 12px;
  background: var(--inset);
  border: 1px solid var(--border);
  display: grid;
  grid-template-columns: 200px 1fr;
  gap: 18px;
  align-items: start;
}
@media (max-width: 640px) {
  .pair-box { grid-template-columns: 1fr; }
}
.qr-frame {
  background: #ffffff;
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  padding: 10px;
  width: 200px;
  height: 200px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.qr-frame svg {
  width: 100%;
  height: 100%;
  display: block;
}
.mono {
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
}
.code-box {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  margin: 6px 0 10px;
}
.btn-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.status-msg {
  margin-top: 10px;
  font-size: 13px;
  color: var(--ink-2);
}
.status-err { color: var(--red); }
.table-wrap {
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
th, td {
  text-align: left;
  padding: 9px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
th {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3);
  font-weight: 600;
}
tr:last-child td { border-bottom: none; }
.muted { color: var(--ink-2); font-size: 13px; }
.actions-cell { white-space: nowrap; text-align: right; }
.confirm-inline {
  display: inline-flex;
  gap: 6px;
  align-items: center;
}
details summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 15px;
  font-weight: 600;
}
details summary::-webkit-details-marker { display: none; }
.audit-body { margin-top: 12px; }
.hidden { display: none; }
.sr-only {
  position: fixed;
  top: -9999px;
  left: -9999px;
  opacity: 0;
}
`;

export function renderLocalAdminHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Desk Server Admin</title>
  <style nonce="${nonce}">${SHARED_CSS}</style>
</head>
<body>
  <main class="wrap">
    <header class="header">
      <div>
        <h1 class="title">Desk Server</h1>
        <p class="subtitle">Local loopback admin and Desk OS device pairing</p>
      </div>
      <div class="btn-row">
        <span id="server-status-pill" class="pill">Loading</span>
        <button id="refresh-btn" type="button" class="btn btn-sm">Refresh</button>
      </div>
    </header>

    <section class="card" aria-labelledby="health-heading">
      <div class="card-head">
        <h2 id="health-heading" class="card-title">Server Health</h2>
      </div>
      <div class="grid">
        <div class="metric">
          <div class="metric-label">Uptime</div>
          <div id="m-uptime" class="metric-val">...</div>
          <div class="metric-sub">SHA: <span id="m-sha" class="mono">...</span></div>
        </div>
        <div class="metric">
          <div class="metric-label">Herdr</div>
          <div id="m-herdr" class="metric-val">...</div>
          <div id="m-herdr-sub" class="metric-sub"></div>
        </div>
        <div class="metric">
          <div class="metric-label">Spaces</div>
          <div id="m-spaces" class="metric-val">...</div>
          <div id="m-spaces-sub" class="metric-sub"></div>
        </div>
        <div class="metric">
          <div class="metric-label">Tailscale Remote URL</div>
          <div id="m-tailnet" class="metric-val mono">...</div>
          <div id="m-tailnet-sub" class="metric-sub"></div>
        </div>
        <div class="metric">
          <div class="metric-label">Live Voice Audio Route</div>
          <div id="m-audio" class="metric-val">...</div>
          <div id="m-audio-sub" class="metric-sub"></div>
        </div>
      </div>
    </section>

    <section class="card" aria-labelledby="pair-heading">
      <div class="card-head">
        <h2 id="pair-heading" class="card-title">Pair a Desk OS Device</h2>
      </div>
      <form id="pair-form" class="form-row">
        <input
          id="device-label-input"
          class="input"
          type="text"
          maxlength="64"
          placeholder="Device label (e.g. My iPhone, MacBook)"
          aria-label="Device label"
          autocomplete="off"
        >
        <button id="pair-submit-btn" type="submit" class="btn btn-primary">Generate Pairing QR</button>
      </form>
      <p id="pair-status" class="status-msg"></p>
      <div id="pair-result" class="pair-box hidden">
        <div id="pair-qr" class="qr-frame"></div>
        <div>
          <div class="card-head">
            <strong id="pair-label-out"></strong>
            <span id="pair-expiry" class="pill pill-warn">Expires in 5m 00s</span>
          </div>
          <div class="metric-label">One-Time Pairing Code</div>
          <div id="pair-code-out" class="code-box mono"></div>
          <div id="pair-link-wrap" class="hidden">
            <div class="metric-label">Desk OS Pairing Link (scan QR or paste in Desk OS app)</div>
            <div id="pair-link-out" class="code-box mono"></div>
          </div>
          <div class="btn-row">
            <button id="copy-link-btn" type="button" class="btn btn-sm">Copy Pairing Link</button>
            <button id="copy-code-btn" type="button" class="btn btn-sm">Copy Code</button>
          </div>
        </div>
      </div>
    </section>

    <section class="card" aria-labelledby="devices-heading">
      <div class="card-head">
        <h2 id="devices-heading" class="card-title">Paired Devices</h2>
        <span id="devices-count" class="pill">0 paired</span>
      </div>
      <p id="devices-status" class="status-msg"></p>
      <p id="devices-empty" class="muted">No remote devices paired yet.</p>
      <div id="devices-table-wrap" class="table-wrap hidden">
        <table>
          <thead>
            <tr>
              <th>Device</th>
              <th>Auth</th>
              <th>Paired</th>
              <th>Last Used</th>
              <th class="actions-cell">Action</th>
            </tr>
          </thead>
          <tbody id="devices-tbody"></tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <details id="audit-details">
        <summary>
          <span>Recent Audit Log</span>
          <span class="muted">Click to expand</span>
        </summary>
        <div class="audit-body">
          <p id="audit-empty" class="muted">No audit events recorded yet.</p>
          <div id="audit-table-wrap" class="table-wrap hidden">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Event</th>
                  <th>Summary</th>
                  <th>Device</th>
                  <th>Port</th>
                </tr>
              </thead>
              <tbody id="audit-tbody"></tbody>
            </table>
          </div>
        </div>
      </details>
    </section>
  </main>
  <script nonce="${nonce}">${LOCAL_ADMIN_SCRIPT}</script>
</body>
</html>`;
}

export function renderRemoteStatusHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Desk Server</title>
  <style nonce="${nonce}">${SHARED_CSS}</style>
</head>
<body>
  <main class="wrap-remote">
    <section class="card">
      <div class="card-head">
        <h1 class="title">Desk Server</h1>
        <span class="pill pill-ok">Online</span>
      </div>
      <p class="muted">
        The Desk OS native app for Mac or iPhone is required to connect to this server.
      </p>
      <p class="muted">
        Device pairing and local administration are only available directly on the host Mac.
      </p>
    </section>
  </main>
</body>
</html>`;
}

export function registerAdminPageRoutes(
  app: Hono,
  ctx: {
    readonly portKind: PortKind;
    readonly guard: SecurityGuardApi;
    readonly deviceLookup: DeviceLookup;
    readonly isStopping: () => boolean;
  }
): void {
  const { portKind, guard, deviceLookup, isStopping } = ctx;

  const checkPageGuard = async (c: Context, checkPath: string): Promise<Response | null> => {
    if (isStopping()) {
      return c.text("Desk Server is stopping", 503);
    }
    const hdrs = normalizeHeaders(c.req.raw.headers);
    const checked = await Effect.runPromise(
      guard.checkHttp(portKind, c.req.method, checkPath, hdrs, deviceLookup).pipe(Effect.either)
    );
    if (checked._tag === "Left") {
      return c.text(checked.left.reason, checked.left.status as 403);
    }
    return null;
  };

  const serveRootPage = async (c: Context): Promise<Response> => {
    const blocked = await checkPageGuard(c, "/");
    if (blocked) return blocked;
    const nonce = makeNonce();
    if (portKind === "remote") {
      const remoteCsp = [
        "default-src 'none'",
        `style-src 'nonce-${nonce}'`,
        "script-src 'none'",
        "img-src 'none'",
        "connect-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; ");
      applyHtmlSecurityHeaders(c, remoteCsp);
      return c.body(renderRemoteStatusHtml(nonce));
    }
    const localCsp = [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "img-src 'self' data:",
      "connect-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join("; ");
    applyHtmlSecurityHeaders(c, localCsp);
    return c.body(renderLocalAdminHtml(nonce));
  };

  app.get("/", serveRootPage);
  if (portKind === "local") {
    app.get("/index.html", serveRootPage);
    app.get("/favicon.ico", async (c) => {
      const blocked = await checkPageGuard(c, "/");
      if (blocked) return blocked;
      c.header("Cache-Control", "no-store");
      return c.body(null, 204);
    });
  }

  app.notFound(async (c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "Not Found" }, 404);
    }
    const blocked = await checkPageGuard(c, c.req.path);
    if (blocked) return blocked;
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
    return c.text("Not Found", 404);
  });
}
