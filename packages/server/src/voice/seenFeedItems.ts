import type { FeedItem, Space } from "@desk-v2/schema";

/** Ids kept after they leave the feed, so an item that drops out and comes back is not new again. */
const MAX_REMEMBERED_GONE = 150;

/** Which feed items a call already knows, per Space: one busy Space must not make it forget another. */
export class SeenFeedItems {
  private readonly bySpace = new Map<string, Set<string>>();

  /** Items of the Space not seen before, in feed order. They count as seen from now on. */
  takeNew(space: Pick<Space, "spaceKey" | "feed">): FeedItem[] {
    const seen = this.bySpace.get(space.spaceKey) ?? new Set<string>();
    this.bySpace.set(space.spaceKey, seen);
    const fresh: FeedItem[] = [];
    for (const item of space.feed) {
      // Re-adding moves the id to the end, so trimming from the front never drops one still in the feed.
      if (!seen.delete(item.id)) fresh.push(item);
      seen.add(item.id);
    }
    for (const id of seen) {
      if (seen.size <= space.feed.length + MAX_REMEMBERED_GONE) break;
      seen.delete(id);
    }
    return fresh;
  }
}
