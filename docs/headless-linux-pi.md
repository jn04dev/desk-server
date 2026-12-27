# Headless Linux / Raspberry Pi host and companion sync

Run Desk Server on an always-on Linux box (tested target: 64-bit Raspberry Pi OS on a Pi 5) next to your Mac.
The Mac stays your workstation. The Pi answers your iPhone when the Mac is asleep or away.

## What you need on the Pi

- 64-bit Linux with systemd
- Node.js 24 or newer, pnpm 10, git, Python 3
- `herdr` and your agent CLIs (`agy`, `claude`, `codex`), each signed in once
- Tailscale, logged in to the same Tailnet as your iPhone and Mac

## 1. Build and install the services

```bash
git clone <your desk-server remote> ~/Repos/desk-server
cd ~/Repos/desk-server
pnpm install --frozen-lockfile && pnpm build

scripts/install-headless-systemd.sh --dry-run   # read what it will write
scripts/install-headless-systemd.sh
sudo loginctl enable-linger $USER               # services keep running after logout
```

The installer writes four user units: `herdr-server.service`, `desk-server.service`,
`desk-companion-sync.service` and `desk-companion-sync.timer`. A unit file that differs from a previous one
is copied to `<name>.bak-<date>` first. The timer is enabled only when `~/.desk-v2/companion.json` exists on
this host.

**Agent sign-in without a desktop keyring.** On a host with no `org.freedesktop.secrets` service, `agy`
panes stay at "not signed in" even with a valid token file. The installer detects this and adds
`Environment="SSH_CONNECTION=127.0.0.1 22 127.0.0.1 22"` to `herdr-server.service`, which makes `agy` use
its token file. Force it either way with `--keyring absent` or `--keyring present`.

## 2. Allow your iPhone in

In `~/.desk-v2/config.json` on the Pi:

```json
{
  "tailnet": { "enabled": true, "host": "<pi-name>.<tailnet>.ts.net", "https": true, "logins": ["you@example.com"] }
}
```

Then restart and publish the remote port inside your Tailnet:

```bash
systemctl --user restart desk-server
tailscale serve --bg --https=443 http://127.0.0.1:8766
```

Use `tailscale serve`, never `tailscale funnel`: Desk Server refuses Funnel requests, because Funnel exposes
the port to the public internet.

## 3. Pair from the terminal

```bash
ln -s ~/Repos/desk-server/bin/desk-server-pair ~/.local/bin/desk-server-pair
desk-server-pair --headless --label "My iPhone"
```

It prints a one-time code (5 minutes), a QR code and the claim URL. It calls the same loopback endpoint as
the admin page, with the `Origin` and `Host` headers the server already requires.

In Desk on the iPhone, pair the Mac as usual, then add the Pi under **Companion Host** in Settings with a
second code from this command. Each host has its own pairing and token. See the `desk-os` release notes for
the app version that has this setting.

## 4. Sync feeds and the Agenda (optional)

Sync runs on one host and reaches the other over SSH. Choose one driver, normally the Mac.
On the driving host, create `~/.desk-v2/companion.json`:

```json
{
  "host": "me@pi-name.local",
  "fallbackHost": "me@pi-name.<tailnet>.ts.net",
  "remoteCommand": "~/.local/bin/desk-companion-sync",
  "excludeSpaces": []
}
```

On the other host, make the command available and check that key-based SSH works without a prompt:

```bash
ln -s ~/Repos/desk-server/bin/desk-companion-sync ~/.local/bin/desk-companion-sync
ssh -o BatchMode=yes me@pi-name.local true      # run from the driving host
```

Then:

```bash
desk-companion-sync --dry-run    # counts only, writes nothing
desk-companion-sync
```

If the host running Node is a Mac reached over SSH, Node must be in `/opt/homebrew/bin`, `/usr/local/bin`
or the non-interactive `PATH`.

### What syncs, and what never does

| Syncs | Never syncs |
| --- | --- |
| Feed records marked `local: false`, the newest 200 per Space | Any record not marked `local: false` |
| Agenda items with a `sourceRef` (web and Linear links only) | Private Spaces, on either host |
| Status, title, details, priority, rank and horizon changes | Private or dismissed Agenda items, deletions, file links |
| | Feeds and Agenda items of a Space named in `excludeSpaces` |

- A Space counts as private if either host sees it as sealed, or if it is not open and its newest record is
  private. Add any other Space label to `excludeSpaces`.
- An Agenda item assigned to a Space syncs only while that Space is open and public on the receiving host.
- If Herdr is offline on either host, nothing syncs.
- Feeds are only ever appended to. Older history is not back-filled.
- A Space is matched by its label, so keep labels the same on both hosts.

### Run it every minute

On a Linux driver, rerun the installer after creating `companion.json`; it enables the timer.

On a Mac driver, save this as `~/Library/LaunchAgents/local.desk-companion-sync.plist` (change the two paths):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!-- cost: one SSH sync per minute while the Mac is awake; review_by: 2027-05-18 -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.desk-companion-sync</string>
  <key>ProgramArguments</key><array><string>/Users/you/.local/bin/desk-companion-sync</string></array>
  <key>StartInterval</key><integer>60</integer>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/desk-companion-sync.log</string>
</dict></plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.desk-companion-sync.plist
launchctl bootout gui/$(id -u)/local.desk-companion-sync      # to stop
```

## Checks and common problems

```bash
systemctl --user status herdr-server desk-server desk-companion-sync.timer
curl -s http://127.0.0.1:8765/api/health        # "herdrOnline": true
journalctl --user -u desk-server -u desk-companion-sync -n 50
```

| Symptom | Cause and fix |
| --- | --- |
| `agy` panes say "not signed in" | No keyring: rerun the installer with `--keyring absent`, then `systemctl --user restart herdr-server` |
| `Origin header is required` | A hand-written call to the pairing route: use `desk-server-pair` |
| `Host header is not an allowed loopback address` | Call `127.0.0.1:<port>`, not the machine name |
| `Herdr is offline, so private Spaces cannot be identified` | Start `herdr-server` on the host named in the message |
| Phone gets `Tailscale Funnel requests are refused` | `tailscale funnel off`, then `tailscale serve` as above |
