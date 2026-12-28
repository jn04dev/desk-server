# Attendance (JND-146)

While somebody works at a Mac that runs Desk, the Mac shows every alert. The phone then does not need to ring for the same thing. The server tells the phone when that is so.

## How it works

1. The Mac app sends `POST /api/presence` with `state: "active"` every 30 seconds while the Mac is in use, awake and unlocked. When that ends it sends `away` once.
2. The server keeps the last report of each Mac for 90 seconds, in memory only.
3. Every snapshot carries `attendance.macActive`. When it changes, connected apps get it at once.

## It fails towards ringing

`macActive` is a hint, and never the reason that an alert is lost:

- A Mac that crashes, sleeps or loses its network stops reporting, and counts as away after 90 seconds.
- After a server restart nobody is there until a Mac reports again.
- No `attendance` in a snapshot (an older server) means "alert as usual".
- The phone does not drop an alert while the Mac is active. It gives it to iOS with a delay, and moves that delay forward while the server keeps saying that the Mac is active. If the phone sleeps or loses the server, iOS rings by itself.

## API

On both listeners, behind the usual `/api/*` checks. It names no Space, so a locked remote device may use it.

| Route | Body | Purpose |
| --- | --- | --- |
| `POST /api/presence` | `{clientId, state}` | `clientId`: 1 to 64 characters, made up by the app when it starts. `state`: `active` or `away` |

The server remembers at most 16 apps. It does not store or log when somebody was at a Mac.
