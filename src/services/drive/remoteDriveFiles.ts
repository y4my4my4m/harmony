/**
 * File parts another instance sends for its Drive links carry driveUrl: the https /d/<token> or
 * /drive/file/<id> link as written in the message (federation-backend
 * src/activitypub/driveLinkFiles.ts). The part's url is the sending instance's capability URL
 * (federation-backend GET /media/<path>, CORS open), which answers 403 once its share no longer
 * admits this instance and 404 once the object is gone. Such a part then reads as its link.
 *
 * Each url is asked once per page load, with HEAD. redirect 'manual': a file that loads answers
 * 302 to storage, read here as an opaque redirect, and storage is not asked.
 */

import { shallowReactive } from 'vue'

type PartLike = { type?: unknown; url?: unknown; driveUrl?: unknown } | null | undefined

const HTTP = /^https?:\/\//i

const refused = shallowReactive(new Set<string>())
const asked = new Set<string>()

/** driveUrl of a file part, as written, when it is an absolute https URL. */
export function remoteDriveUrl(part: PartLike): string | null {
  if (part?.type !== 'file' || typeof part.driveUrl !== 'string') return null
  try {
    return new URL(part.driveUrl).protocol === 'https:' ? part.driveUrl : null
  } catch {
    return null
  }
}

function ask(url: string): void {
  if (asked.has(url)) return
  asked.add(url)
  fetch(url, { method: 'HEAD', redirect: 'manual', credentials: 'omit', cache: 'no-store' })
    .then((response) => {
      if (response.status === 403 || response.status === 404) refused.add(url)
    })
    .catch(() => {})
}

/**
 * The link a Drive file part of another instance reads as once its url answered 403 or 404; null
 * before that and for every other part. Reactive. The first read asks the url.
 */
export function refusedDriveLink(part: PartLike): string | null {
  const link = remoteDriveUrl(part)
  const url = typeof part?.url === 'string' && HTTP.test(part.url) ? part.url : null
  if (!link || !url) return null
  if (refused.has(url)) return link
  ask(url)
  return null
}

/** Test hook: forgets every answer. */
export function resetRemoteDriveFiles(): void {
  refused.clear()
  asked.clear()
}
