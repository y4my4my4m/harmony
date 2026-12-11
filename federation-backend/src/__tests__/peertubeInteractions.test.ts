import { describe, it, expect, vi, beforeEach } from 'vitest'
import { peertubeFixture } from './helpers/peertubeVideo.js'
import {
  AS_PUBLIC, announceRecorded, commentRefusal, isAccountActorType, isAnnounceActivityValid,
  isCreateCommentActivityValid, isLikeActivityValid, isUndoActivityValid, isVideoCommentObjectValid,
} from './helpers/peertubeRules.js'

// A local account's reply, favourite and boost of a stored PeerTube Video, checked against
// PeerTube's own inbox rules (helpers/peertubeRules.ts): what is sent, and to which inbox.

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test', USE_BULLMQ_QUEUE: true },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../listeners/DatabaseListener.js', () => ({
  enrichPostLinkPreviews: vi.fn().mockResolvedValue(false),
}))
vi.mock('../services/BlockedInstancesCache.js', () => ({
  BlockedInstancesCache: { isBlocked: () => false },
}))

type Row = Record<string, any>
const tables: Record<string, Row[]> = {}

function chain(table: string) {
  const filters: Array<(row: Row) => boolean> = []
  let patch: Row | null = null
  const rows = () => (tables[table] ?? []).filter((row) => filters.every((f) => f(row)))
  const c: any = {
    select: () => c,
    eq: (col: string, val: any) => { filters.push((row) => row[col] === val); return c },
    in: (col: string, vals: any[]) => { filters.push((row) => vals.includes(row[col])); return c },
    or: () => Promise.resolve({ data: [], error: null }),
    update: (p: Row) => { patch = p; return c },
    single: () => {
      const found = rows()
      return Promise.resolve(found.length === 1 ? { data: found[0], error: null } : { data: null, error: { message: 'none' } })
    },
    maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
    then: (resolve: any) => {
      if (patch) rows().forEach((row) => Object.assign(row, patch))
      return resolve({ data: rows(), error: null })
    },
  }
  return c
}

vi.mock('../config/supabase.js', () => ({
  getSupabaseClient: () => ({
    from: (t: string) => chain(t),
    rpc: () => Promise.resolve({ data: null, error: null }),
  }),
}))

const followerInboxes = vi.fn()
const deliverEach = vi.fn().mockResolvedValue(undefined)
const broadcastToFollowers = vi.fn().mockResolvedValue(undefined)
const sendToInbox = vi.fn().mockResolvedValue(undefined)
vi.mock('../activitypub/DeliveryQueue.js', () => ({
  DeliveryQueue: { followerInboxes, deliverEach, broadcastToFollowers, sendToInbox },
}))

const { handlePostJob } = await import('../queue/handlers/postHandler.js')
const { encodeEngagement } = await import('../activitypub/postEngagement.js')
const { engagementFamily } = await import('../activitypub/instanceSoftware.js')

const F = peertubeFixture('https://tube.test')
const VIEWER = { id: 'viewer', username: 'poring', domain: 'harmony.test', is_local: true }
const VIEWER_URL = 'https://harmony.test/users/poring'
const ACCOUNT = {
  id: 'pt-account',
  username: 'framasoft',
  domain: 'tube.test',
  is_local: false,
  federated_id: F.accountUrl,
  inbox_url: `${F.accountUrl}/inbox`,
  shared_inbox_url: F.sharedInbox,
}
const VIDEO = { id: 'video-post', ap_id: F.videoUrl, ap_type: 'Video', author_id: ACCOUNT.id, visibility: 'public', is_local: false, metadata: { ap_audience: F.channelUrl } }

function replyRow(extra: Row = {}): Row {
  return {
    id: 'reply-1',
    author_id: VIEWER.id,
    ap_id: null,
    visibility: 'public',
    is_local: true,
    in_reply_to: VIDEO.id,
    conversation_root_id: VIDEO.id,
    created_at: '2026-12-11T03:00:00.000Z',
    content: [{ type: 'text', text: 'Great video' }],
    metadata: {},
    ...extra,
  }
}

const sent = () => sendToInbox.mock.calls.map(([inbox, activity]) => ({ inbox, activity }))
const delivered = () => deliverEach.mock.calls.flatMap(([items]) => items as Array<{ inbox: string; activity: any }>)

beforeEach(() => {
  tables.profiles = [VIEWER, ACCOUNT].map((p) => ({ ...p }))
  // PostgREST embeds the parent's author on the reply-audience read.
  tables.posts = [{ ...VIDEO, author: { ...ACCOUNT } }]
  followerInboxes.mockReset().mockResolvedValue([])
  deliverEach.mockClear()
  broadcastToFollowers.mockClear()
  sendToInbox.mockClear()
})

describe('a reply to a PeerTube video', () => {
  it('reaches the instance inbox as a Create PeerTube takes for a comment', async () => {
    tables.posts.push(replyRow())
    await handlePostJob({ type: 'create', post_id: 'reply-1', author_id: VIEWER.id } as any)

    const toTube = sent().filter((s) => s.inbox === F.sharedInbox)
    expect(toTube).toHaveLength(1)
    const create = toTube[0].activity
    expect(isCreateCommentActivityValid(create)).toBe(true)
    expect(create.actor).toBe(VIEWER_URL)

    const note = create.object
    expect(note).toMatchObject({
      type: 'Note',
      id: 'https://harmony.test/posts/reply-1',
      attributedTo: VIEWER_URL,
      inReplyTo: F.videoUrl,
      published: '2026-12-11T03:00:00.000Z',
      to: [AS_PUBLIC],
    })
    // PeerTube stores what it fetches from the Note's id, which GET /posts/:id serves.
    expect(commentRefusal(note, note.id, F.videoUrl)).toBeNull()
    expect(tables.posts.find((p) => p.id === 'reply-1')!.ap_id).toBe(note.id)
  })

  it('names the channel as the audience', async () => {
    tables.posts.push(replyRow())
    await handlePostJob({ type: 'create', post_id: 'reply-1', author_id: VIEWER.id } as any)
    const note = sent().find((s) => s.inbox === F.sharedInbox)!.activity.object
    expect(note.audience).toBe(F.channelUrl)
    expect(note.cc).toContain(F.channelUrl)
  })

  it('unlisted keeps Public in cc, which PeerTube also takes', async () => {
    tables.posts.push(replyRow({ visibility: 'unlisted' }))
    await handlePostJob({ type: 'create', post_id: 'reply-1', author_id: VIEWER.id } as any)
    const create = sent().find((s) => s.inbox === F.sharedInbox)!.activity
    expect(create.object.cc).toContain(AS_PUBLIC)
    expect(isCreateCommentActivityValid(create)).toBe(true)
  })

  it('followers-only is not sent to the video\'s instance, which takes public comments only', async () => {
    tables.posts.push(replyRow({ visibility: 'followers' }))
    await handlePostJob({ type: 'create', post_id: 'reply-1', author_id: VIEWER.id } as any)
    expect(sent().some((s) => s.inbox === F.sharedInbox)).toBe(false)
    const note = { type: 'Note', id: 'https://harmony.test/posts/x', content: 'x', inReplyTo: F.videoUrl, published: '2026-12-11T03:00:00.000Z', to: [`${VIEWER_URL}/followers`], cc: [] }
    expect(isVideoCommentObjectValid(note)).toBe(false)
  })
})

describe('a favourite of a PeerTube video', () => {
  const ctx = (event: Row) => ({
    user: VIEWER,
    postApId: F.videoUrl,
    to: [F.accountUrl],
    now: 1,
    targetHost: 'tube.test',
    state: null,
    eventEmoji: null,
    event,
  }) as any

  it('is a Like of the video PeerTube takes, undone by an Undo of the same Like', () => {
    const family = engagementFamily('peertube')
    const like = encodeEngagement(family, ctx({ type: 'create', interaction_id: 'fav-1', interaction_type: 'favorite' }))
    expect(like).toMatchObject({
      type: 'Like',
      id: 'https://harmony.test/users/poring/likes/fav-1',
      actor: VIEWER_URL,
      object: F.videoUrl,
      to: [F.accountUrl],
    })
    expect(isLikeActivityValid(like)).toBe(true)
    expect(isAccountActorType('Person')).toBe(true)

    const undo = encodeEngagement(family, ctx({ type: 'delete', interaction_id: 'fav-1', interaction_type: 'favorite' }))
    expect(undo).toMatchObject({ type: 'Undo', actor: VIEWER_URL, object: { type: 'Like', id: like.id, object: F.videoUrl } })
    expect(isUndoActivityValid(undo)).toBe(true)
  })

  it('sends no EmojiReact, a type PeerTube\'s inbox refuses', () => {
    const family = engagementFamily('PeerTube')
    expect(family).toBe('mastodon')
    const event = { type: 'create', interaction_id: 'react-1', interaction_type: 'emoji_reaction', custom_emoji_content: '🎉' }
    expect(encodeEngagement(family, ctx(event))).toBeNull()
  })
})

describe('a boost of a PeerTube video', () => {
  const boostRow = (): Row => ({
    id: 'boost-1',
    author_id: VIEWER.id,
    ap_id: 'https://harmony.test/activities/11111111-2222-4333-8444-555555555555',
    ap_type: 'Announce',
    visibility: 'public',
    is_local: true,
    created_at: '2026-12-11T03:00:00.000Z',
    content: [{ type: 'text', text: 'What is PeerTube?' }],
    metadata: { reblog_of: VIDEO.id, original_author: ACCOUNT.id },
  })

  it('is an Announce of the video, valid for PeerTube, sent to the instance inbox', async () => {
    tables.posts.push(boostRow())
    await handlePostJob({ type: 'create', post_id: 'boost-1', author_id: VIEWER.id } as any)

    const items = delivered()
    expect(items.map((i) => i.inbox)).toEqual([F.sharedInbox])
    const announce = items[0].activity
    expect(announce).toMatchObject({
      type: 'Announce',
      actor: VIEWER_URL,
      object: F.videoUrl,
      to: [AS_PUBLIC],
      cc: [`${VIEWER_URL}/followers`, F.accountUrl],
    })
    expect(isAnnounceActivityValid(announce)).toBe(true)
  })

  it('is recorded as a share by PeerTube only from a Group or Application announcer', async () => {
    tables.posts.push(boostRow())
    await handlePostJob({ type: 'create', post_id: 'boost-1', author_id: VIEWER.id } as any)
    const announce = delivered()[0].activity
    expect(announceRecorded(announce, 'Group')).toBe(true)
    expect(announceRecorded(announce, 'Person')).toBe(false)
  })
})
