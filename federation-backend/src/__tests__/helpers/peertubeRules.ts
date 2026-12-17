// PeerTube's inbox rules for a remote comment, like and share, ported from its server
// (Chocobozzz/PeerTube, develop, read 2026-12-11):
//   helpers/custom-validators/urls.ts                      isUrlValid
//   helpers/custom-validators/activitypub/misc.ts          isActivityPubUrlValid, isBaseActivityValid,
//                                                          isUrlCollectionValid, isObjectValid
//   helpers/custom-validators/activitypub/activity.ts      isLikeActivityValid, isAnnounceActivityValid,
//                                                          isUndoActivityValid, isCreateActivityValid
//   helpers/custom-validators/activitypub/video-comments.ts sanitizeAndCheckVideoCommentObject
//   lib/activitypub/video-comments.ts                      resolveRemoteParentComment
//   lib/activitypub/process/process-like.ts                processLikeVideo
//   lib/activitypub/process/process-announce.ts            processAnnounceActivity
// Used by the unit tests and by e2e/federation/cases/peertube.ts.

import { isIP } from 'node:net'

export const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public'

/** CONSTRAINTS_FIELDS.ACTORS.URL. */
const URL_LENGTH = { min: 3, max: 2000 }

/** validator.isURL with require_host, require_tld, require_protocol, protocols http and https. */
export function isActivityPubUrlValid(url: unknown): boolean {
  if (typeof url !== 'string' || url.length < URL_LENGTH.min || url.length > URL_LENGTH.max) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!/^https?:\/\//i.test(url)) return false
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  return isIP(host) !== 0 || /\.[a-z¡-￿]{2,}$/i.test(host)
}

export function isUrlCollectionValid(collection: unknown): boolean {
  return collection === undefined
    || (typeof collection === 'string' && isActivityPubUrlValid(collection))
    || (Array.isArray(collection) && collection.every((entry) => isActivityPubUrlValid(entry)))
}

export function isObjectValid(object: any): boolean {
  return object !== undefined && object !== null
    && (isActivityPubUrlValid(object) || isActivityPubUrlValid(object.id))
}

export function isBaseActivityValid(activity: any, type: string): boolean {
  return activity?.type === type
    && isActivityPubUrlValid(activity.id)
    && isObjectValid(activity.actor)
    && isUrlCollectionValid(activity.to)
    && isUrlCollectionValid(activity.cc)
}

export function hasAPPublic(collection: unknown): boolean {
  const entries = Array.isArray(collection) ? collection : collection === undefined || collection === null ? [] : [collection]
  return entries.some((entry) => entry === 'as:Public' || entry === AS_PUBLIC)
}

const isDateValid = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value))

/** The `url` normalizeComment leaves: the string, a Link's href, else the id. */
function commentUrl(comment: any): unknown {
  if (typeof comment.url === 'string') return comment.url
  if (comment.url && typeof comment.url === 'object') return comment.url.href || comment.url.url
  return comment.id
}

/** sanitizeAndCheckVideoCommentObject, for a Note. */
export function isVideoCommentObjectValid(comment: any): boolean {
  if (!comment || comment.type !== 'Note') return false
  return isActivityPubUrlValid(comment.id)
    && comment.content !== undefined && comment.content !== null && String(comment.content).length >= 1
    && isActivityPubUrlValid(comment.inReplyTo)
    && isDateValid(comment.published)
    && isActivityPubUrlValid(commentUrl(comment))
    && (comment.replyApproval === undefined || comment.replyApproval === null || isActivityPubUrlValid(comment.replyApproval))
    && (hasAPPublic(comment.to) || hasAPPublic(comment.cc))
}

export const isLikeActivityValid = (activity: any) => isBaseActivityValid(activity, 'Like') && isObjectValid(activity.object)
export const isAnnounceActivityValid = (activity: any) => isBaseActivityValid(activity, 'Announce') && isObjectValid(activity.object)

/** isCreateActivityValid, for a comment. */
export const isCreateCommentActivityValid = (activity: any) =>
  isBaseActivityValid(activity, 'Create') && isVideoCommentObjectValid(activity.object)

/** isUndoActivityValid, for the activities Harmony undoes on a video. */
export const isUndoActivityValid = (activity: any) =>
  isBaseActivityValid(activity, 'Undo')
  && (isActivityPubUrlValid(activity.object) || isLikeActivityValid(activity.object) || isAnnounceActivityValid(activity.object))

const hostOf = (url: unknown): string | null => {
  try {
    return new URL(String(url)).host
  } catch {
    return null
  }
}

export const sameHost = (a: unknown, b: unknown): boolean => hostOf(a) !== null && hostOf(a) === hostOf(b)

/**
 * resolveRemoteParentComment on the document fetched from a comment's id, then the thread
 * walk to the video: why the comment is not stored, or null when it is. `inReplyTo` a
 * comment of the video is out of this port.
 */
export function commentRefusal(fetched: any, fetchedFrom: string, videoUrl: string): string | null {
  if (!isVideoCommentObjectValid(fetched)) return 'the comment document is not valid'
  if (!fetched.attributedTo) return 'no attributedTo'
  if (typeof fetched.attributedTo !== 'string' || !sameHost(fetchedFrom, fetched.attributedTo)) {
    return 'attributedTo is not one actor on the comment host'
  }
  if (!sameHost(fetched.id, fetchedFrom)) return 'the id is on another host than the fetched URL'
  if (fetched.inReplyTo !== videoUrl) return 'inReplyTo is not the video'
  return null
}

/** processLikeVideo and processCreateVideoComment need an account: byActor.Account. */
export const isAccountActorType = (type: unknown): boolean => type === 'Person' || type === 'Application' || type === 'Service'

/**
 * processAnnounceActivity: a share is recorded for a Group or Application announcer only
 * ("Announces by accounts are not supported"), and only when the Announce id is on the
 * announcer's host.
 */
export function announceRecorded(activity: any, announcerType: unknown): boolean {
  return (announcerType === 'Application' || announcerType === 'Group') && sameHost(activity.id, activity.actor)
}
