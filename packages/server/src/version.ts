import crypto from "node:crypto";
import type { BackendMode, ServerIdentity } from "@desk-v2/schema";

/** Must match `packages/server/package.json`; a test compares them. A bundled server has no package.json to read. */
export const SERVER_VERSION = "0.1.0";

export const createServerIdentity = (backendMode: BackendMode = "external"): ServerIdentity => ({
  instanceId: crypto.randomUUID(),
  version: SERVER_VERSION,
  backendMode,
});
