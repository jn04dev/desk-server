import type { DeviceLookup, PairedDevice } from "./guard.js";

export interface WsClose {
  readonly code: number;
  readonly reason: string;
}

/** Why an open connection has to end now, or null while it may stay. */
export type WsLiveCheck = () => WsClose | null;

/** The app forgets its pairing on 4401, so send it only when the pairing itself is gone. */
export const WS_DEVICE_REVOKED: WsClose = { code: 4401, reason: "device revoked or expired" };
/** The pairing still stands: the app fetches a new session token and connects again. */
export const WS_SESSION_EXPIRED: WsClose = { code: 4408, reason: "session expired, re-authenticate" };
export const WS_STOPPING: WsClose = { code: 1001, reason: "Desk Server stopping" };

/**
 * An open connection lasts no longer than the credential that opened it. A session token (15 minutes) that
 * was stolen would otherwise keep a stream open for as long as the device stays paired.
 *
 * Pass no key or device for the local port, where only a stop ends a connection.
 */
export function createWsLiveCheck(opts: {
  readonly deviceLookup: DeviceLookup;
  readonly rawKey: string | null;
  readonly deviceId: string | null;
  readonly isStopping: () => boolean;
}): WsLiveCheck {
  const { deviceLookup, rawKey, deviceId, isStopping } = opts;
  const whileRunning = (check: WsLiveCheck): WsLiveCheck => () => (isStopping() ? WS_STOPPING : check());
  if (!rawKey || !deviceId) return whileRunning(() => null);

  const paired = (device: PairedDevice | null | undefined): device is PairedDevice =>
    Boolean(device && device.id === deviceId && device.expiresAt > Date.now());

  if (deviceLookup.lookupByRawKey(rawKey)) {
    return whileRunning(() => {
      const device = deviceLookup.lookupByRawKey(rawKey);
      // S1: a device that has since enrolled a hardware key must use session tokens, never its pairing key.
      return paired(device) && !device.devicePublicKey ? null : WS_DEVICE_REVOKED;
    });
  }

  // Not a pairing key, so the guard let it in as a session token.
  const admitted = deviceLookup.getDeviceById?.(deviceId);
  return whileRunning(() => {
    const device = deviceLookup.getDeviceById?.(deviceId);
    const samePairing =
      paired(device) &&
      device.keyHash === admitted?.keyHash &&
      device.devicePublicKey === admitted.devicePublicKey;
    if (!samePairing) return WS_DEVICE_REVOKED;
    // Expired, pruned, or pushed out by newer sessions: the token is finished, the pairing is not.
    const sess = deviceLookup.lookupSessionToken?.(rawKey);
    return sess?.status === "valid" && (!sess.device || sess.device.id === deviceId) ? null : WS_SESSION_EXPIRED;
  });
}
