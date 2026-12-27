import fs from "node:fs";
import path from "node:path";
import type { FeedItem, Space } from "@desk-v2/schema";
import { openValidatedRegularFd, verifyNoSymlinkPathInsideRoot } from "../adapters/filePreviewSafeOpen.js";
import { isLocalRecord, isPrivatePath, sanitizeForDisplay, stripAnsi } from "../privacy.js";
import { isSpacePrivateForRemote } from "../remotePrivacy.js";

const MAX_MESSAGES = 12;
const MAX_MESSAGE_BYTES = 600;
const MAX_MESSAGES_BYTES = 6_000;
const MAX_NOTES_BYTES = 1_500;
const NOTES_READ_BYTES = 16 * 1024;
const NOTES_FILE = "AGENTS.md";
const NOTES_FILE_MAX_BYTES = 256 * 1024;

const SPEAKER: Readonly<Partial<Record<FeedItem["role"], string>>> = {
  user: "owner",
  assistant: "agent",
  activity: "desk",
};

/** Text that may leave the Mac: no secrets, no terminal codes, one line, at most `maxBytes` of UTF-8. */
export function sharableText(raw: string, maxBytes: number): string {
  const clean = sanitizeForDisplay(stripAnsi(raw)).replace(/\s+/g, " ").trim();
  const bytes = Buffer.from(clean, "utf8");
  if (bytes.byteLength <= maxBytes) return clean;
  return `${bytes.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/, "").trimEnd()}...`;
}

/** The newest public feed messages that fit, oldest first. */
export function recentPublicMessages(
  feed: ReadonlyArray<FeedItem>,
  limits: { readonly count: number; readonly bytesEach: number; readonly bytesTotal: number }
): Array<{ from: string; at: string; text: string }> {
  const out: Array<{ from: string; at: string; text: string }> = [];
  let total = 0;
  for (let i = feed.length - 1; i >= 0 && out.length < limits.count; i--) {
    const item = feed[i]!;
    const from = SPEAKER[item.role];
    if (!from || item.turnReceipt || isLocalRecord(item)) continue;
    const text = sharableText(item.text, limits.bytesEach);
    if (!text) continue;
    total += Buffer.byteLength(text, "utf8");
    if (total > limits.bytesTotal) break;
    out.unshift({ from, at: item.at, text });
  }
  return out;
}

/** The start of `AGENTS.md` in the lead pane's folder, or null. Never through a symlink or from a sealed path. */
function readWorkspaceNotes(space: Space, isSealedPath: (p: string) => boolean): string | null {
  const lead = space.panes.find((p) => p.paneId === space.primaryPaneId);
  if (!lead?.cwd || lead.local || !path.isAbsolute(lead.cwd) || isSealedPath(lead.cwd)) return null;
  let fd: number | null = null;
  try {
    const root = fs.realpathSync(lead.cwd);
    const file = path.join(root, NOTES_FILE);
    if (isSealedPath(root) || isSealedPath(file)) return null;
    const opened = openValidatedRegularFd(file, NOTES_FILE_MAX_BYTES, (target) =>
      verifyNoSymlinkPathInsideRoot(root, target)
    );
    if (!opened.ok) return null;
    fd = opened.fd;
    const buf = Buffer.alloc(Math.min(NOTES_READ_BYTES, opened.sizeBytes));
    const read = fs.readSync(fd, buf, 0, buf.byteLength, 0);
    return sharableText(buf.subarray(0, read).toString("utf8"), MAX_NOTES_BYTES) || null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * What a cloud voice may know about a Space when a call opens, so that a call that was cut off and started again
 * remembers what was said. Undefined for a private Space, and when there is nothing to tell.
 */
export function buildVoiceContext(
  space: Space | undefined,
  isSealedPath: (p: string) => boolean = (p) => isPrivatePath(p)
): string | undefined {
  if (!space || isSpacePrivateForRemote(space)) return undefined;
  const notes = readWorkspaceNotes(space, isSealedPath);
  const messages = recentPublicMessages(space.feed, {
    count: MAX_MESSAGES,
    bytesEach: MAX_MESSAGE_BYTES,
    bytesTotal: MAX_MESSAGES_BYTES,
  });
  const lines = [...(notes ? [{ workspaceNotes: notes }] : []), ...messages].map((entry) => JSON.stringify(entry));
  return lines.length > 0 ? lines.join("\n") : undefined;
}
