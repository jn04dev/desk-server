import { Schema } from "effect";
import type { Context } from "hono";
import type { DeskSnapshot, Space } from "@desk-v2/schema";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";
import { readJsonBounded } from "./agendaRoutes.js";
import type { CallerAccess } from "./callerAccess.js";

/** What the routes that change something about a Space have in common (inbox and groups). */

const MAX_BODY_BYTES = 4 * 1024;

export type Refusal = { readonly status: 400 | 403 | 404 | 409 | 413 | 500 | 503; readonly error: string };

export const UNPAIRED: Refusal = { status: 403, error: "Device credential is no longer active." };
export const HERDR_AWAY: Refusal = {
  status: 503,
  error: "Desk cannot read Herdr right now, so it cannot tell which Spaces are private. Try again in a moment.",
};

export const refuse = (c: Context, { status, error }: Refusal) => c.json({ ok: false, error }, status);

type Refused = { readonly ok: false; readonly refusal: Refusal };

export async function readBody<T, I>(
  c: Context,
  schema: Schema.Schema<T, I>
): Promise<{ readonly ok: true; readonly value: T } | Refused> {
  const body = await readJsonBounded(c.req.raw, MAX_BODY_BYTES);
  if (!body.ok) return { ok: false, refusal: { status: body.status, error: "A valid JSON body is required." } };
  const decoded = Schema.decodeUnknownEither(schema)(body.value);
  return decoded._tag === "Right"
    ? { ok: true, value: decoded.right }
    : { ok: false, refusal: { status: 400, error: "The body of this request is not valid." } };
}

/** The live Space with this key, when the caller may change it. */
export function findSpaceToChange(
  spaceKey: string | undefined,
  snap: DeskSnapshot,
  caller: CallerAccess
): { readonly ok: true; readonly space: Space } | Refused {
  const no = (refusal: Refusal): Refused => ({ ok: false, refusal });
  if (!caller.isPaired()) return no(UNPAIRED);
  if (!snap.herdrOnline) return no(HERDR_AWAY);
  const space = snap.spaces.find((s) => s.spaceKey === spaceKey);
  if (!space) return no({ status: 404, error: "Space not found" });
  if (isSpacePrivateForRemote(space) && !caller.isUnlocked()) {
    return no({ status: 403, error: "Private local Spaces require local access or unlock." });
  }
  return { ok: true, space };
}
