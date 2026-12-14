import { inboundCardParts } from './cardParts.js';
import { normalizeInboundMentions } from './mentionParts.js';
import { withoutPollParts } from './polls.js';
import { stripIncomingMediaPaths } from './privateMedia.js';
import { normalizeInboundStickers } from './stickers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function emojiName(emoji: Record<string, any>): string {
  const name = typeof emoji.name === 'string' ? emoji.name.replace(/:/g, '').trim() : '';
  return name || 'emoji';
}

/**
 * Emoji parts with the sending instance's emojis.id carry `remote:<name>` instead: that uuid
 * names no row here, or another emoji's. Other ids (IRIs, `remote:` forms) are kept.
 */
export function withRemoteEmojiIds(content: any[]): any[] {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    const emoji = part && typeof part === 'object' && part.type === 'emoji' ? part.emoji : null;
    if (!emoji || typeof emoji !== 'object' || typeof emoji.id !== 'string' || !UUID.test(emoji.id)) return part;
    return { ...part, emoji: { ...emoji, id: `remote:${emojiName(emoji)}` } };
  });
}

/**
 * Emoji parts of a remote channel message in the URL form the Discord bridge also writes: id
 * `remote:<name>`, the image url, the sender's domain, is_remote. Remote emoji uuids name no row
 * here.
 */
export function urlFormEmojis(content: any, domain: string): any {
  if (!Array.isArray(content)) return content;
  return content.map((item: any) => {
    if (!item || item.type !== 'emoji' || !item.emoji) return item;
    return {
      type: 'emoji',
      emoji: {
        id: `remote:${emojiName(item.emoji)}`,
        name: item.emoji.name || 'emoji',
        url: item.emoji.url,
        domain,
        is_remote: true,
      },
    };
  });
}

// /d/<token> (base64url, 16 to 64 characters) or /drive/file/<uuid>: activitypub/driveLinkFiles.ts.
const DRIVE_LINK_PATH = /^\/(?:d\/[A-Za-z0-9_-]{16,64}|drive\/file\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** `value` is a Drive link of the instance at `senderHost` (URL hostname, lowercased), over https. */
export function senderDriveUrl(value: unknown, senderHost: string | null): boolean {
  if (typeof value !== 'string' || !senderHost) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === senderHost
      && DRIVE_LINK_PATH.test(url.pathname) && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/**
 * File parts keep `driveUrl`, the Drive link a file part stands for (activitypub/driveLinkFiles.ts),
 * only when it is a Drive link of the sending instance over https.
 */
export function inboundDriveUrls(content: any[], senderHost: string | null): any[] {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (!part || typeof part !== 'object' || part.type !== 'file' || !('driveUrl' in part)) return part;
    const { driveUrl, ...rest } = part;
    return senderDriveUrl(driveUrl, senderHost) ? part : rest;
  });
}

/**
 * Incoming `harmony:rawContent` as stored here: file parts lose `path` and poll parts are
 * dropped (both name rows of the sending instance only), mention locality is re-derived for
 * this instance, sticker parts are checked and marked with their instance, emoji parts lose the
 * sending instance's row ids, and a file part's driveUrl stays only on the sending instance's
 * host. Card parts are kept, reduced, only with `cards`: a Note of the Group hosting the channel
 * for a bot (cardParts.ts inboundCardParts); their accounts stay actor URLs until
 * cardUsers.ts withKnownCardUsers.
 */
export function inboundRawContent(content: any[], senderHost: string | null, cards = false): any[] {
  return withRemoteEmojiIds(normalizeInboundStickers(
    normalizeInboundMentions(
      withoutPollParts(inboundDriveUrls(stripIncomingMediaPaths(inboundCardParts(content, cards)), senderHost)),
      senderHost,
    ),
    senderHost,
  ));
}
