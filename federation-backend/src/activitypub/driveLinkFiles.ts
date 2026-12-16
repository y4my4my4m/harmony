/**
 * Drive links of this instance in outgoing message content, as the files they name.
 *
 * A url part linking to /d/<token> or /drive/file/<id> on this instance (APP_URL or
 * INSTANCE_DOMAIN) names a Drive file; src/services/drive/driveLinks.ts reads the same two
 * forms. public.federation_drive_link_files (20261213100001) answers the files the message's
 * room reads: public ones linked by token, and in a channel those a live share admits the room
 * through. A Drive link is a link, as on this instance: its author needs no ATTACH_FILES. Each
 * becomes a file part with the object's path, which federateContentParts and fileAttachmentsToAp
 * turn into the audience's capability URL; federation_media_access admits the audience while
 * the share stands. A file a server share alone admits is not attached for the public audience,
 * which federation_media_access refuses.
 *
 * A server hosted elsewhere takes the files only when its Group says it counts them as links
 * (HARMONY_DRIVE_LINKS, servers.federation_metadata.drive_links) and its host's NodeInfo, at
 * most an hour old, names Harmony 1.9.10 or later (instanceSoftware.ts harmonyHostsSince): a
 * host before 1.9.10, one rolled back to it included, counts the file as an upload and refuses
 * the message of an author without ATTACH_FILES there. To any other host the link leaves as a
 * link (hostTakesDriveFiles).
 *
 * The part carries `driveUrl`: the link on this instance, https://<INSTANCE_DOMAIN>/d/<token> or
 * /drive/file/<id>, which a receiver shows once the file stops loading. A file linked under
 * several spellings is attached once.
 *
 * A link that is the whole message gives way to its file, as the sender's own client draws it
 * (src/utils/driveLinkContent.ts soleDriveLinkPart); a link among other content keeps its text
 * and its file follows the content.
 */

import config from '../config/index.js';
import { logger } from '../utils/logger.js';
import { PUBLIC_AUDIENCE } from '../utils/privateMedia.js';
import { urlHost } from '../utils/apOrigin.js';
import { harmonyHostsSince } from './instanceSoftware.js';

type DriveLinkRef = { kind: 'file'; id: string } | { kind: 'token'; token: string };

/** Group property: the server's host counts a Drive link's file part as a link, not an upload (1.9.10). */
export const HARMONY_DRIVE_LINKS = 'harmony:driveLinks';

/** First Harmony version whose hosts count a Drive link's file part as a link. */
const DRIVE_LINKS_SINCE = [1, 9, 10];

/** Messages to server `server` carry the files of their Drive links. */
export async function hostTakesDriveFiles(server: {
  is_local_server?: boolean | null;
  ap_id?: string | null;
  host_domain?: string | null;
  federation_metadata?: unknown;
}): Promise<boolean> {
  if (server.is_local_server !== false) return true;
  const meta = server.federation_metadata as { drive_links?: unknown } | null | undefined;
  if (meta?.drive_links !== true) return false;
  const host = urlHost(server.ap_id) ?? server.host_domain?.toLowerCase() ?? null;
  return !!host && (await harmonyHostsSince([host], DRIVE_LINKS_SINCE)).has(host);
}

/** A linked file the room reads: the url as written, and the file part that stands for it. */
export interface DriveLinkFile {
  url: string;
  part: Record<string, unknown>;
  /** Admitted by a share with the room's server alone. */
  serverShare?: boolean;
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

/** The link of a Drive file on this instance, as a receiver shows it. */
function driveUrlOf(ref: DriveLinkRef): string {
  const base = `https://${config.INSTANCE_DOMAIN}`;
  return ref.kind === 'token' ? `${base}/d/${ref.token}` : `${base}/drive/file/${ref.id}`;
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
 * federation_drive_link_files read per such row. A failed read leaves the row without files: the
 * message federates as it did before 1.9.10, its links as text. Every spelling of a link to one
 * file names the same part.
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
      const same = files.find((f) => f.part.path === file.path);
      files.push({
        url: link.url,
        part: same?.part ?? {
          type: 'file',
          url: '',
          path: file.path,
          fileType: fileTypeOf(file.mime_type),
          ...(typeof file.name === 'string' && file.name ? { fileName: file.name } : {}),
          ...(typeof file.mime_type === 'string' && file.mime_type ? { mimeType: file.mime_type } : {}),
          ...(Number.isFinite(Number(file.size_bytes)) && Number(file.size_bytes) > 0
            ? { fileSize: Number(file.size_bytes) } : {}),
          driveUrl: driveUrlOf(link.ref),
        },
        ...(file.server_share === true ? { serverShare: true } : {}),
      });
    }
    if (files.length > 0) row.drive_link_files = files;
  }
}

/**
 * Content with the files of its Drive links (withDriveLinkFiles), for `audience`. A link that is
 * the whole message, beside blank text, is replaced by its file; otherwise each file follows the
 * content. A file already in the content as a file part with the same path is not added twice.
 */
export function contentWithDriveFiles<T>(
  content: T,
  linked: DriveLinkFile[] | null | undefined,
  audience?: string,
): T {
  const files = audience === PUBLIC_AUDIENCE ? linked?.filter((f) => !f.serverShare) : linked;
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
    if (file && fresh(file) && !added.some((a) => a.path === file.path)) added.push(file);
  }
  return (added.length > 0 ? [...content, ...added] : content) as T;
}
