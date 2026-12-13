/**
 * Drive links of this instance in outgoing message content, as the files they name.
 *
 * A url part linking to /d/<token> or /drive/file/<id> on this instance (APP_URL or
 * INSTANCE_DOMAIN) names a Drive file; src/services/drive/driveLinks.ts reads the same two
 * forms. public.federation_drive_link_files (20261213100001) answers the files the message's
 * room reads: public ones, and in a channel those a live share admits the room through. Each
 * becomes a file part with the object's path, which federateContentParts and fileAttachmentsToAp
 * turn into the audience's capability URL; federation_media_access admits the audience while the
 * share stands.
 *
 * A link that is the whole message gives way to its file, as the sender's own client draws it
 * (src/utils/driveLinkContent.ts soleDriveLinkPart); a link among other content keeps its text
 * and its file follows the content.
 */

import config from '../config/index.js';
import { logger } from '../utils/logger.js';

type DriveLinkRef = { kind: 'file'; id: string } | { kind: 'token'; token: string };

/** A linked file the room reads: the url as written, and the file part that stands for it. */
export interface DriveLinkFile {
  url: string;
  part: Record<string, unknown>;
}

const FILE_PATH = /^\/drive\/file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;
// drive_files.link_token: base64url of 18 random bytes; the /d/ route accepts 16 to 64.
const TOKEN_PATH = /^\/d\/([A-Za-z0-9_-]{16,64})\/?$/;

function ownHosts(): Set<string> {
  const hosts = new Set<string>([config.INSTANCE_DOMAIN.toLowerCase()]);
  if (config.APP_URL) {
    try {
      hosts.add(new URL(config.APP_URL).host.toLowerCase());
    } catch {
      // APP_URL is validated as a URL at load.
    }
  }
  return hosts;
}

/** The Drive file a URL on this instance names, or null for any other host or path. */
export function driveLinkRef(href: unknown): DriveLinkRef | null {
  if (typeof href !== 'string') return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!ownHosts().has(url.host.toLowerCase())) return null;
  const file = FILE_PATH.exec(url.pathname);
  if (file) return { kind: 'file', id: file[1].toLowerCase() };
  const token = TOKEN_PATH.exec(url.pathname);
  if (token) return { kind: 'token', token: token[1] };
  return null;
}

function isLinkPart(part: unknown): part is { type: 'url'; url: string; preview?: unknown } {
  return !!part && typeof part === 'object'
    && (part as { type?: unknown }).type === 'url'
    && typeof (part as { url?: unknown }).url === 'string';
}

function fileTypeOf(mimeType: string | null | undefined): 'image' | 'video' | 'audio' | 'file' {
  const type = String(mimeType ?? '').toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  return 'file';
}

/**
 * The Drive links of content, by url part, in order. A link whose preview the sender turned off
 * stays a link, as src/utils/driveLinkContent.ts isDriveLinkPart reads it.
 */
function linksIn(content: unknown): Array<{ url: string; ref: DriveLinkRef }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ url: string; ref: DriveLinkRef }> = [];
  for (const part of content) {
    if (!isLinkPart(part) || part.preview === false || part.preview === 'false') continue;
    const ref = driveLinkRef(part.url);
    if (ref) out.push({ url: part.url, ref });
  }
  return out;
}

/**
 * Sets `drive_link_files` on rows whose content links to Drive files of this instance: one
 * federation_drive_link_files read per such row. A failed read leaves the row without files:
 * the message federates as it did before 1.9.10, its links as text.
 */
export async function withDriveLinkFiles(supabase: any, rows: any[]): Promise<void> {
  for (const row of rows) {
    const links = linksIn(row?.content);
    if (links.length === 0) continue;
    const tokens = [...new Set(links.flatMap((l) => (l.ref.kind === 'token' ? [l.ref.token] : [])))];
    const fileIds = [...new Set(links.flatMap((l) => (l.ref.kind === 'file' ? [l.ref.id] : [])))];
    const { data, error } = await supabase.rpc('federation_drive_link_files', {
      p_channel_id: row.channel_id ?? null,
      p_conversation_id: row.channel_id ? null : row.conversation_id ?? null,
      p_tokens: tokens,
      p_file_ids: fileIds,
    });
    if (error) {
      logger.warn(`Drive links of message ${row.id} not read: ${error.message}`);
      continue;
    }
    const files: DriveLinkFile[] = [];
    for (const link of links) {
      const file = (data ?? []).find((f: any) =>
        link.ref.kind === 'token' ? f.link_token === link.ref.token : f.file_id === link.ref.id);
      if (!file || files.some((f) => f.url === link.url)) continue;
      files.push({
        url: link.url,
        part: {
          type: 'file',
          url: '',
          path: file.path,
          fileType: fileTypeOf(file.mime_type),
          ...(typeof file.name === 'string' && file.name ? { fileName: file.name } : {}),
          ...(typeof file.mime_type === 'string' && file.mime_type ? { mimeType: file.mime_type } : {}),
          ...(Number.isFinite(Number(file.size_bytes)) && Number(file.size_bytes) > 0
            ? { fileSize: Number(file.size_bytes) } : {}),
        },
      });
    }
    if (files.length > 0) row.drive_link_files = files;
  }
}

/**
 * Content with the files of its Drive links (withDriveLinkFiles). A link that is the whole
 * message, beside blank text, is replaced by its file; otherwise each file follows the content.
 * A file already in the content as a file part with the same path is not added twice.
 */
export function contentWithDriveFiles<T>(content: T, files: DriveLinkFile[] | null | undefined): T {
  if (!Array.isArray(content) || !files || files.length === 0) return content;
  const byUrl = new Map(files.map((f) => [f.url, f.part]));
  const held = new Set(content.flatMap((p: any) => (p?.type === 'file' && typeof p.path === 'string' ? [p.path] : [])));
  const fresh = (part: Record<string, unknown>) => !held.has(String(part.path));

  const substantive = content.filter((p: any) => !(p?.type === 'text' && !String(p.text ?? '').trim()));
  if (substantive.length === 1 && isLinkPart(substantive[0]) && byUrl.has(substantive[0].url)) {
    const part = byUrl.get(substantive[0].url)!;
    return (fresh(part) ? [part] : content) as T;
  }

  const added: Record<string, unknown>[] = [];
  for (const part of content) {
    if (!isLinkPart(part)) continue;
    const file = byUrl.get(part.url);
    if (file && fresh(file) && !added.includes(file)) added.push(file);
  }
  return (added.length > 0 ? [...content, ...added] : content) as T;
}
