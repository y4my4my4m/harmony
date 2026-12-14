/**
 * File parts another instance sends for its Drive links carry driveUrl: the https /d/<token> or
 * /drive/file/<id> link as written in the message (federation-backend
 * src/activitypub/driveLinkFiles.ts). The part's url is the sending instance's capability URL
 * (federation-backend GET /media/<path>, CORS open), which answers 403 once its share no longer
 * admits this instance and 404 once the object is gone. Such a part then reads as its link.
 *
 * The url is asked with HEAD only after the page failed to load it (a picture, a video, a sound)
 * or when the file is opened: a file the page does not load is not asked on render. redirect
 * 'manual': a file that loads answers 302 to storage, read here as an opaque redirect, and storage
 * is not asked. A 403 or 404 holds for the page load; any other answer, and a network failure,
 * is asked again at the next load error or open.
 */

import { shallowReactive } from 'vue'

type PartLike = { type?: unknown; url?: unknown; driveUrl?: unknown } | null | undefined

const HTTP = /^https?:\/\//i

const refused = shallowReactive(new Set<string>())
const asking = new Map<string, Promise<boolean>>()

/** driveUrl of a file part, as written, when it is an absolute https URL. */
export function remoteDriveUrl(part: PartLike): string | null {
  if (part?.type !== 'file' || typeof part.driveUrl !== 'string') return null
  try {
    return new URL(part.driveUrl).protocol === 'https:' ? part.driveUrl : null
  } catch {
    return null
  }
}

function capabilityUrl(part: PartLike): string | null {
  return typeof part?.url === 'string' && HTTP.test(part.url) ? part.url : null
}

/**
 * Asks the url of a Drive file part of another instance. True once it answered 403 or 404; false
 * for every other part and answer. Concurrent asks of one url share one request.
 */
export function checkDriveFile(part: PartLike): Promise<boolean> {
  const url = capabilityUrl(part)
  if (!url || !remoteDriveUrl(part)) return Promise.resolve(false)
  if (refused.has(url)) return Promise.resolve(true)
  const pending = asking.get(url)
  if (pending) return pending
  const ask = fetch(url, { method: 'HEAD', redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    .then((response) => {
      if (response.status === 403 || response.status === 404) refused.add(url)
      return refused.has(url)
    })
    .catch(() => false)
    .finally(() => asking.delete(url))
  asking.set(url, ask)
  return ask
}

/**
 * The link a Drive file part of another instance reads as once its url answered 403 or 404; null
 * before that and for every other part. Reactive; asks nothing.
 */
export function refusedDriveLink(part: PartLike): string | null {
  const link = remoteDriveUrl(part)
  const url = capabilityUrl(part)
  return link && url && refused.has(url) ? link : null
}

/** Test hook: forgets every answer. */
export function resetRemoteDriveFiles(): void {
  refused.clear()
  asking.clear()
}
