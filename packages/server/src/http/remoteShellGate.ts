import type http from "node:http";
import type { Context } from "hono";
import type { SecuritySettingsController } from "../configPersistence.js";
import {
  BIOMETRIC_CHALLENGE_HEADER,
  BIOMETRIC_SIGNATURE_HEADER,
  type BiometricStepUpResult,
  type HardwareAuthController,
} from "../security/cryptoAuth.js";
import type { PortKind } from "../security/guard.js";
import { requireRemoteBiometricStepUp } from "./authHandshakeRoutes.js";

/** Why a remote caller may not use a plain shell now. */
export interface ShellRefusal {
  readonly reason: string;
  readonly error: string;
}

export interface RemoteShellGate {
  readonly portKind: PortKind;
  readonly securitySettings?: SecuritySettingsController;
  readonly hardwareAuth?: HardwareAuthController;
}

const isGateOn = ({ portKind, securitySettings }: RemoteShellGate): boolean =>
  portKind === "remote" && securitySettings?.getRequireBiometricForRemoteShell() === true;

/** A device without a biometric key passes the general check unverified. Here that is not enough. */
function refusalOf(proof: BiometricStepUpResult): ShellRefusal | null {
  if (!proof.ok) return { reason: proof.reason, error: proof.error };
  if (proof.verified) return null;
  return {
    reason: "hardware_key_required",
    error: "Remote shell access needs a biometric check, and this device has no biometric key. Pair it again from the Desk app.",
  };
}

/**
 * Null when this request may use a plain shell. While `requireBiometricForRemoteShell` is on, each remote
 * request needs its own proof. A proof works once, so ask only after every other check has passed.
 */
export function refuseRemoteShellRequest(c: Context, gate: RemoteShellGate): ShellRefusal | null {
  return isGateOn(gate) ? refusalOf(requireRemoteBiometricStepUp(c, gate.portKind, gate.hardwareAuth)) : null;
}

/**
 * The same for a terminal WebSocket. Nobody can give a proof per keystroke, so the one signed for the upgrade
 * request (`GET` and its path, which names the pane) counts for that connection. A connection without one can
 * still watch. The returned check is live: it follows the setting while the connection is open.
 */
export function createShellUpgradeCheck(
  gate: RemoteShellGate,
  upgrade: {
    readonly headers: http.IncomingHttpHeaders;
    readonly paths: ReadonlyArray<string>;
    readonly deviceId: string | null;
    readonly deviceSource: "sqlite" | "legacy_v1" | null;
  }
): () => ShellRefusal | null {
  const header = (name: string): string | undefined => {
    const value = upgrade.headers[name];
    return typeof value === "string" ? value : undefined;
  };
  const refusal =
    gate.portKind === "remote" && gate.hardwareAuth
      ? refusalOf(
          gate.hardwareAuth.verifyBiometricStepUp({
            deviceId: upgrade.deviceId,
            deviceSource: upgrade.deviceSource,
            challengeId: header(BIOMETRIC_CHALLENGE_HEADER),
            signature: header(BIOMETRIC_SIGNATURE_HEADER),
            method: "GET",
            paths: upgrade.paths,
          })
        )
      : { reason: "biometric_unavailable", error: "Biometric checks are not available on this server." };
  return () => (isGateOn(gate) ? refusal : null);
}
