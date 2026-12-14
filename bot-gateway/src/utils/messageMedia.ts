import { supabase } from '../config/supabase.js'
import { TTLCache } from './TTLCache.js'

/**
 * Chat attachments in the private message_media bucket, for bots.
 *
 * A file part names its object in `path`, `c/<channel id>/...` or `d/<conversation id>/...`
 * (db_schema/migrations/20261006900001_private_user_media.sql). Bots receive such parts with
 * `url` re-signed by the gateway (service role) for BOT_MEDIA_URL_TTL_SECONDS. Paths are
 * signed only inside the message's own room; bots never supply a path.
 */

export const MESSAGE_MEDIA_BUCKET = 'message_media'
export const BOT_MEDIA_URL_TTL_SECONDS = 7 * 24 * 60 * 60

const SIGN_BATCH = 100
// Rendition signing requests in flight at once.
const RENDER_CONCURRENCY = 8
// A URL signed for BOT_MEDIA_URL_TTL_SECONDS is handed out again for an hour: each one handed out
// is valid at least 6 days 23 hours. 10,000 entries per cache, about 6 MB each at 600 bytes.
const SIGNED_REUSE_MS = 60 * 60 * 1000
const SIGNED_MAX = 10_000
const signedUrls = new TTLCache<string, string>(SIGNED_MAX, SIGNED_REUSE_MS)
const signedRenders = new TTLCache<string, string>(SIGNED_MAX, SIGNED_REUSE_MS)

/** Drops the signed URLs kept for reuse. */
export function forgetSignedMedia(): void {
  signedUrls.clear()
  signedRenders.clear()
}

/** Of `paths`, unique, those `cache` holds no URL for; the URLs it holds go into `out`. */
function unsigned(paths: string[], ttlSeconds: number, cache: TTLCache<string, string>, out: Map<string, string>): string[] {
  const unique = [...new Set(paths)]
  if (ttlSeconds !== BOT_MEDIA_URL_TTL_SECONDS) return unique
  return unique.filter((path) => {
    const url = cache.get(path)
    if (url) out.set(path, url)
    return !url
  })
}

// render_url of a message's still images: a bounded rendition for consumers with upload limits
// (Discord). The web client downscales the same extensions (src/services/privateMedia.ts).
export const BOT_RENDER_TRANSFORM = { width: 1600, height: 1600, resize: 'contain', quality: 82 } as const
const RENDERABLE_IMAGE = /\.(jpe?g|png)$/i

/** Room prefix of a message: `c/<channel id>` or `d/<conversation id>`. */
export function messageMediaRoom(message: { channel_id?: string | null; conversation_id?: string | null }): string | null {
  if (message.channel_id) return `c/${String(message.channel_id).toLowerCase()}`
  if (message.conversation_id) return `d/${String(message.conversation_id).toLowerCase()}`
  return null
}

export function isRoomMediaPath(path: unknown, room: string | null): path is string {
  return typeof path === 'string'
    && !!room
    && path.startsWith(`${room}/`)
    && !path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
}

/** Storage URLs as the public reaches them: PUBLIC_URL replaces SUPABASE_URL when both are set. */
export function publicStorageUrl(url: string): string {
  const internal = (process.env.SUPABASE_URL || '').replace(/\/$/, '')
  const publicBase = (process.env.PUBLIC_URL || '').replace(/\/$/, '')
  return internal && publicBase && url.startsWith(internal) ? publicBase + url.slice(internal.length) : url
}

/** Signed URLs for object names, by name; names that fail to sign are absent. */
export async function signMessageMediaPaths(
  paths: string[],
  ttlSeconds: number = BOT_MEDIA_URL_TTL_SECONDS,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = unsigned(paths, ttlSeconds, signedUrls, out)
  for (let i = 0; i < unique.length; i += SIGN_BATCH) {
    const batch = unique.slice(i, i + SIGN_BATCH)
    const { data, error } = await supabase.storage.from(MESSAGE_MEDIA_BUCKET).createSignedUrls(batch, ttlSeconds)
    if (error) {
      console.error(`Signing message media failed: ${error.message}`)
      continue
    }
    for (const row of data || []) {
      if (!row.path || !row.signedUrl || row.error) continue
      const url = publicStorageUrl(row.signedUrl)
      out.set(row.path, url)
      if (ttlSeconds === BOT_MEDIA_URL_TTL_SECONDS) signedUrls.set(row.path, url)
    }
  }
  return out
}

/**
 * Signed URLs of BOT_RENDER_TRANSFORM renditions, by object name; names that fail to sign are
 * absent. Storage signs a transform per object (no batch form).
 */
export async function signMessageMediaRenders(
  paths: string[],
  ttlSeconds: number = BOT_MEDIA_URL_TTL_SECONDS,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const sign = async (path: string) => {
    try {
      const { data, error } = await supabase.storage
        .from(MESSAGE_MEDIA_BUCKET)
        .createSignedUrl(path, ttlSeconds, { transform: { ...BOT_RENDER_TRANSFORM } })
      if (error || !data?.signedUrl) {
        console.warn(`Signing a message media rendition failed: ${error?.message ?? 'no URL'}`)
        return
      }
      const url = publicStorageUrl(data.signedUrl)
      out.set(path, url)
      if (ttlSeconds === BOT_MEDIA_URL_TTL_SECONDS) signedRenders.set(path, url)
    } catch (error) {
      console.warn('Signing a message media rendition failed:', error)
    }
  }
  const unique = unsigned(paths, ttlSeconds, signedRenders, out)
  for (let i = 0; i < unique.length; i += RENDER_CONCURRENCY) {
    await Promise.all(unique.slice(i, i + RENDER_CONCURRENCY).map(sign))
  }
  return out
}

/**
 * Message content for bots: file parts of the message's room carry a signed `url`; image
 * parts of a .jpg, .jpeg or .png object also carry `render_url`, a signed BOT_RENDER_TRANSFORM
 * rendition, absent when it fails to sign.
 */
export async function withSignedMessageMedia(
  content: unknown,
  message: { channel_id?: string | null; conversation_id?: string | null },
): Promise<unknown> {
  const [out] = await withSignedMessageMediaAll([{ channel_id: message.channel_id, conversation_id: message.conversation_id, content }])
  return out
}

/**
 * withSignedMessageMedia for many messages, in order, with one signing pass over all their room
 * files: one batch request per 100 files, plus one per rendition.
 */
export async function withSignedMessageMediaAll(
  messages: ReadonlyArray<{ content: unknown; channel_id?: string | null; conversation_id?: string | null }>,
): Promise<unknown[]> {
  const renderable = (part: any) => part.fileType === 'image' && RENDERABLE_IMAGE.test(part.path)
  const rooms = messages.map((message) => messageMediaRoom(message))
  const isRoomPart = (part: any, room: string | null) => part?.type === 'file' && isRoomMediaPath(part.path, room)
  const roomParts = messages.flatMap((message, i) =>
    Array.isArray(message.content) ? message.content.filter((part) => isRoomPart(part, rooms[i])) : [])
  if (roomParts.length === 0) return messages.map((message) => message.content)
  const [signed, renders] = await Promise.all([
    signMessageMediaPaths(roomParts.map((part) => part.path as string)),
    signMessageMediaRenders(roomParts.filter(renderable).map((part) => part.path as string)),
  ])
  return messages.map(({ content }, i) => {
    if (!Array.isArray(content) || !content.some((part) => isRoomPart(part, rooms[i]))) return content
    return content.map((part) => {
      if (!isRoomPart(part, rooms[i])) return part
      const url = signed.get(part.path)
      const renderUrl = renderable(part) ? renders.get(part.path) : undefined
      return {
        ...part,
        ...(url ? { url } : {}),
        ...(renderUrl ? { render_url: renderUrl } : {}),
      }
    })
  })
}

/** Object names storeBotUpload (utils/mirrorFile.ts) gives a bot's files: <uuid>.<ext> under c/<channel>/bridge/<bot>/. */
const OWN_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,8}$/

/** `path` names a file this bot stored in this channel's room. */
export function isOwnBotFilePath(path: unknown, own: { channelId: string; botId: string }): boolean {
  if (typeof path !== 'string') return false
  const prefix = `c/${own.channelId.toLowerCase()}/bridge/${own.botId}/`
  return path.startsWith(prefix) && OWN_FILE_NAME.test(path.slice(prefix.length))
}

/**
 * Bot-supplied parts lose `path`: bots name attachments by URL, or by the path of a file they
 * stored in the same channel (POST /channels/:id/attachments), kept when `own` is given.
 */
export function stripBotSuppliedPaths(parts: any[], own?: { channelId: string; botId: string }): any[] {
  return parts.map((part) => {
    if (!part || typeof part !== 'object' || !('path' in part)) return part
    if (own && part.type === 'file' && isOwnBotFilePath(part.path, own)) return part
    const { path: _path, ...rest } = part
    return rest
  })
}
