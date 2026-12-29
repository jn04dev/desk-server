import type { DeskConfig } from "../config.js";
import { acquireInstanceLock, type InstanceLock } from "./instanceLock.js";
import { reservePort, type PortReservation } from "./portReservation.js";

export interface InstanceHold {
  readonly local: PortReservation;
  /** Null when remote access is off. */
  readonly remote: PortReservation | null;
  readonly release: () => Promise<void>;
}

/** Everything a second Desk Server would clash on. Taken before any database is opened, so a clash changes nothing. */
export async function holdInstance(cfg: DeskConfig, demo: boolean): Promise<InstanceHold> {
  // The demo keeps nothing on disk, so it may run beside the real server.
  const lock: InstanceLock | null = demo ? null : await acquireInstanceLock(cfg.stateDir);
  let local: PortReservation | null = null;
  try {
    local = await reservePort(cfg.port, cfg.host);
    const { tailnet } = cfg;
    const wantsRemote =
      !demo &&
      tailnet.enabled &&
      Boolean(tailnet.host) &&
      tailnet.logins.length > 0 &&
      tailnet.port > 0 &&
      tailnet.port !== local.port;
    const held = local;
    const remote = wantsRemote ? await reservePort(tailnet.port, "127.0.0.1") : null;
    return {
      local: held,
      remote,
      async release() {
        await Promise.all([held.release(), remote?.release()]);
        lock?.release();
      },
    };
  } catch (err) {
    await local?.release();
    lock?.release();
    throw err;
  }
}
