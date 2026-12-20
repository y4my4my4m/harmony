import type { SupabaseClient } from '@supabase/supabase-js';
import { asNoteObject, extractMediaAttachments, isPostObjectType, noteToContent } from './converters/fromActivityPub.js';
import { authorActorUrl } from './audience.js';
import { sameUrl, type FetchedDocument } from '../utils/apOrigin.js';

export interface BackfillContentOptions {
  dryRun: boolean;
  /** 0: no limit. */
  limit: number;
  fetchDoc: (url: string) => Promise<FetchedDocument | null>;
  batchSize?: number;
  delayMs?: number;
  log?: (line: string) => void;
}

export interface BackfillContentTotals {
  processed: number;
  updated: number;
  failed: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The columns a re-read of a stored remote post rewrites. */
export interface RefetchedPost {
  content: any[];
  media_attachments: any[];
}

/**
 * A stored remote post re-read from its origin, as the inbox would store it now. Null unless
 * the document is a post type, has the stored ap_id as its id, was served from that id, and
 * is attributed to the stored author: the first `attributedTo` entry that is no Group
 * (PeerTube lists the channel after the account). Null too without text and media.
 */
export function refetchedPost(
  apId: string,
  authorFederatedId: string | null | undefined,
  fetched: FetchedDocument | null,
): RefetchedPost | null {
  const doc = fetched?.doc;
  if (!doc || !isPostObjectType(doc.type)) return null;
  if (!sameUrl(doc.id, apId) || !sameUrl(fetched!.finalUrl, apId)) return null;
  if (!authorFederatedId || authorActorUrl(doc) !== authorFederatedId) return null;
  const note = asNoteObject(doc);
  const media_attachments = extractMediaAttachments(note.attachment);
  if (!note.content && media_attachments.length === 0) return null;
  return { content: noteToContent(note), media_attachments };
}

const videoRowOf = (rows: unknown): any | null =>
  Array.isArray(rows) ? rows.find((row) => String(row?.type ?? '').toLowerCase() === 'video') ?? null : null;

/** Fields of a Video row read from the object around its files (extractMediaAttachments). */
const VIDEO_TRACK_FIELDS = ['captions', 'storyboard', 'chapters_url'] as const;
const videoTracks = (row: any): string =>
  JSON.stringify(VIDEO_TRACK_FIELDS.map((field) => row?.[field] ?? null));

/** `metadata` without the stored previews of links `before` held and `after` does not. */
function withoutDroppedPreviews(metadata: any, before: unknown, after: any[]): any {
  if (!metadata?.embeds || !Array.isArray(before)) return metadata;
  const links = (parts: any[]) => parts.filter((part) => part?.type === 'url').map((part) => part.url as string);
  const kept = new Set(links(after));
  const embeds = { ...metadata.embeds };
  for (const url of links(before)) if (!kept.has(url)) delete embeds[url];
  return { ...metadata, embeds };
}

/**
 * A Video stored before 1.9.10 holds its thumbnail, its page link and that page's preview; the
 * same document now reads as one playable attachment. Rewrites such a row from `fetched`, the
 * document read from its ap_id. A Video stored before 1.9.11 holds its player without captions,
 * storyboard or chapters: only its `media_attachments` is rewritten, when those differ. A row
 * whose document has no playable file (a live broadcast) is left. True when the row was
 * rewritten.
 */
export async function upgradeStoredVideo(
  supabase: SupabaseClient,
  postId: string,
  fetched: FetchedDocument | null,
): Promise<boolean> {
  if (fetched?.doc?.type !== 'Video') return false;
  const { data: row } = await supabase
    .from('posts')
    .select('id, ap_id, ap_type, is_deleted, content, metadata, updated_at, media_attachments, author:profiles!posts_author_id_fkey(federated_id)')
    .eq('id', postId)
    .maybeSingle();
  if (!row || row.is_deleted || row.ap_type !== 'Video') return false;
  const stored = videoRowOf(row.media_attachments);
  const reread = refetchedPost(row.ap_id, (row as any).author?.federated_id, fetched);
  const rereadVideo = videoRowOf(reread?.media_attachments);
  if (!reread || !rereadVideo) return false;
  if (stored && videoTracks(stored) === videoTracks(rereadVideo)) return false;
  const update = stored
    ? { media_attachments: reread.media_attachments }
    : { ...reread, metadata: withoutDroppedPreviews(row.metadata, row.content, reread.content) };
  const { error } = await supabase.from('posts').update(update).eq('id', postId);
  if (error) return false;
  // handle_posts_updated_at stamps a content change, and the post then reads as edited. An
  // update of updated_at alone is kept as given.
  await supabase.from('posts').update({ updated_at: row.updated_at }).eq('id', postId);
  return true;
}

/**
 * Re-reads each live stored remote post from its ap_id and rewrites `content` and
 * `media_attachments` when either differs. Deleted posts are skipped: a moderator removal is
 * not reverted by the origin still serving it.
 */
export async function backfillPostContent(
  supabase: SupabaseClient,
  options: BackfillContentOptions,
): Promise<BackfillContentTotals> {
  const { dryRun, limit, fetchDoc, batchSize = 50, delayMs = 500, log = () => {} } = options;
  const totals: BackfillContentTotals = { processed: 0, updated: 0, failed: 0 };
  let offset = 0;

  for (;;) {
    const { data: posts, error } = await supabase
      .from('posts')
      .select('id, ap_id, content, media_attachments, author:profiles!posts_author_id_fkey(federated_id)')
      .eq('is_local', false)
      .eq('is_deleted', false)
      .not('ap_id', 'is', null)
      .order('created_at', { ascending: false })
      .range(offset, offset + batchSize - 1);

    if (error) {
      log(`Error fetching posts: ${error.message}`);
      break;
    }
    if (!posts || posts.length === 0) break;

    for (const post of posts as any[]) {
      if (limit > 0 && totals.processed >= limit) break;
      totals.processed++;
      log(`[${totals.processed}] Processing post ${post.id} (ap_id: ${post.ap_id})`);

      const reread = refetchedPost(post.ap_id, post.author?.federated_id, await fetchDoc(post.ap_id));
      if (!reread) {
        log('  No post at this ap_id by its stored author, skipping');
        totals.failed++;
        await sleep(delayMs);
        continue;
      }

      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      if (same(post.content, reread.content) && same(post.media_attachments ?? [], reread.media_attachments)) {
        log('  Content unchanged, skipping');
      } else if (dryRun) {
        log('  Content differs - would update');
        totals.updated++;
      } else {
        const { error: updateError } = await supabase
          .from('posts')
          .update(reread)
          .eq('id', post.id);
        if (updateError) {
          log(`  Update failed: ${updateError.message}`);
          totals.failed++;
        } else {
          log('  Content differs - updated');
          totals.updated++;
        }
      }

      await sleep(delayMs);
    }

    if (limit > 0 && totals.processed >= limit) break;
    if (posts.length < batchSize) break;
    offset += batchSize;
  }

  return totals;
}
