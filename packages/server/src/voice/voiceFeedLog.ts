import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FeedItem, Space } from "@desk-v2/schema";
import { MAX_EVENT_TEXT, truncateEventText } from "../adapters/transcriptParser.js";
import { sanitizeForDisplay, stripAnsi } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";

/** Marks feed rows that a voice call wrote. A call never reads these aloud: they are its own words. */
const VOICE_FEED_ID_PREFIX = "voice-";
const SAFE_SPACE_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isVoiceFeedId(id: string): boolean {
  return id.startsWith(VOICE_FEED_ID_PREFIX);
}

/**
 * Adds one row to the feed file of a public Space, in a single append. Does nothing without a state directory,
 * or when the Space is private or not in the current snapshot. Returns whether the row was written.
 */
export function appendVoiceFeedRow(
  feedStateDir: string | undefined,
  space: Space | undefined,
  row: { readonly role: FeedItem["role"]; readonly text: string; readonly atMs: number }
): boolean {
  if (!feedStateDir || !space || isSpacePrivateForRemote(space) || !SAFE_SPACE_KEY_RE.test(space.spaceKey)) return false;
  const text = truncateEventText(sanitizeForDisplay(stripAnsi(row.text)).trim());
  if (!text) return false;
  const item: FeedItem = {
    id: `${VOICE_FEED_ID_PREFIX}${row.atMs}-${crypto.randomBytes(4).toString("hex")}`,
    paneId: null,
    role: row.role,
    text,
    at: new Date(row.atMs).toISOString(),
    local: false,
  };
  try {
    const dir = path.join(feedStateDir, "feeds");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(path.join(dir, `${space.spaceKey}.jsonl`), O_WRONLY | O_APPEND | O_CREAT | (O_NOFOLLOW ?? 0), 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(item)}\n`, null, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false; // the call goes on without it
  }
}

interface SpokenTurn {
  readonly spaceKey: string | null;
  readonly atMs: number;
  text: string;
}

/**
 * Joins the pieces Gemini transcribes into one feed row per speaker and turn. A turn belongs to the Space the
 * call was on when it began, also when the call moves on before it ends.
 */
export class VoiceTranscriptLog {
  private readonly open = new Map<"user" | "assistant", SpokenTurn>();

  constructor(
    private readonly write: (spaceKey: string, row: { role: "user" | "assistant"; text: string; atMs: number }) => void,
    private readonly clock: () => number
  ) {}

  add(role: "user" | "assistant", text: string, final: boolean, spaceKey: string | null): void {
    const turn = this.open.get(role) ?? { spaceKey, atMs: this.clock(), text: "" };
    if (turn.text.length < MAX_EVENT_TEXT) turn.text += text;
    this.open.set(role, turn);
    if (final) this.finish(role);
  }

  /** Writes what both sides said so far, the user first. */
  flush(): void {
    this.finish("user");
    this.finish("assistant");
  }

  private finish(role: "user" | "assistant"): void {
    const turn = this.open.get(role);
    if (!turn) return;
    this.open.delete(role);
    const text = turn.text.replace(/\s+/g, " ").trim();
    if (text && turn.spaceKey) this.write(turn.spaceKey, { role, text, atMs: turn.atMs });
  }
}
