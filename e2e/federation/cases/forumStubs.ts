// Posts a member instance's message opens, and a thread's parent (federation-backend
// threadStubs.ts, ThreadActivityHandler.ts; migrations 20261212100003, 20261214100002).
//
// Hosted here (the private server; the peer's user B an accepted member with Send Messages in a
// forum; fx_alice's post P1 with a reply):
//   - B's message names a new post and P1's notice as its parent, and AutoMod drops it: P1, its
//     notice and its reply remain;
//   - B's message names a new post and P1's notice as its parent, and is stored: the post takes
//     its own notice, and B's Delete of it leaves P1, its notice and its reply;
//   - B's post whose waiting Create carries a moderated tag goes with its first message: it
//     counts nothing toward the forum's unread state and queues no Delete;
//   - where a tag is required, B's message precedes its post's ChatThread. The host reads the
//     post from B's instance, signed: served, the post settles under it with its tag; not served,
//     it waits unsettled (counted nowhere, relayed as no post) until B's ChatThread settles it
//     with its tag, or removes it, with the Group's Delete, when that lacks the tag; the worker's
//     sweep reads it again and settles it, and removes it after 24 hours;
//   - B's post without a Create where no tag is required waits unsettled with no creator, as
//     where a tag is required, until B's ChatThread settles it: it counts once, its relay is
//     queued; B's tag change a moderated tag refuses changes no tag; a moderator's lock leaves as
//     the Group's Update;
//   - a thread of #general that goes with its hard-deleted parent leaves as the Group's Delete
//     with harmony:withMessages false: its replies stay in the channel.
//
// Hosted by the peer (its Group):
//   - the Group's Delete of a thread without harmony:withMessages (a host before 1.9.10), or with
//     it false, keeps its messages in the channel, as the host does; with it true, they go;
//   - the Group's Delete names a thread by the id its creator's instance gave it, of a stub a
//     message named under the host: the stub goes;
//   - a post fx_bob opened in the copy is served at its id to a signer on the peer's host only.

import crypto from 'node:crypto'
import type http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { JobTap } from './outboundFederation.ts'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }

// Fixed so a failure names a row.
const F = 'fed00439-0000-0000-0000-000000000001'
const TAG_Q = 'fed00439-0000-0000-0000-0000000000a1'
const TAG_S = 'fed00439-0000-0000-0000-0000000000a2'
const REPLY = 'fed00439-0000-0000-0000-0000000000b1'
const DROPPED = 'fed00439-0000-0000-0000-0000000000c1'
const DELETED = 'fed00439-0000-0000-0000-0000000000c2'
const REFUSED = 'fed00439-0000-0000-0000-0000000000c3'
const UNTAGGED = 'fed00439-0000-0000-0000-0000000000c4'
const SETTLED = 'fed00439-0000-0000-0000-0000000000c5'
const EARLY = 'fed00439-0000-0000-0000-0000000000c6'
const SERVED = 'fed00439-0000-0000-0000-0000000000c7'
const SWEPT = 'fed00439-0000-0000-0000-0000000000c8'
const EXPIRED = 'fed00439-0000-0000-0000-0000000000c9'
const MARKED = 'fed00439-0000-0000-0000-0000000000da'
const MARKED_MESSAGE = 'fed00439-0000-0000-0000-0000000000db'
const COPY_POST = 'fed00439-0000-0000-0000-0000000000dc'
const COPY_NOTICE = 'fed00439-0000-0000-0000-0000000000dd'
const ORPHANED = 'fed00439-0000-0000-0000-0000000000de'
const ORPHAN_PARENT = 'fed00439-0000-0000-0000-0000000000df'
const ORPHAN_REPLY = 'fed00439-0000-0000-0000-0000000000e0'
const KEPT = 'fed00439-0000-0000-0000-0000000000e1'
const KEPT_MESSAGE = 'fed00439-0000-0000-0000-0000000000e2'
const OLD_THREAD = 'fed00439-0000-0000-0000-0000000000d1'
const OLD_NOTICE = 'fed00439-0000-0000-0000-0000000000d2'
const OLD_MESSAGE = 'fed00439-0000-0000-0000-0000000000d3'
const STUB = 'fed00439-0000-0000-0000-0000000000d4'
const STUB_NOTICE = 'fed00439-0000-0000-0000-0000000000d5'
const STUB_MESSAGE = 'fed00439-0000-0000-0000-0000000000d6'

// Bits of permission_bit_names(): VIEW_CHANNEL 1, SEND_MESSAGES 12, SEND_MESSAGES_IN_THREADS 13.
const MEMBER_BITS = 2 + 4096 + 8192
const BLOCKED_WORD = 'hmfedstubforbidden'
const AUTOMOD_RULE = 'hmfed forum stubs'

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface ForumStubsContext {
  db: SupabaseClient
  peer: {
    base: string
    actorUrl: string
    groupUrl: string
    key: { privateKey: string }
    groupKey: { privateKey: string }
    instanceKey: { privateKey: string }
    instanceActorUrl: string
    captured: Captured[]
    extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean
  }
  localUrl: string
  instanceDomain: string
  backendRoot: string
  asUser: (authUserId: string) => SupabaseClient
  ids: {
    alice: string; aliceAuth: string; bob: string; remote: string; hostedServer: string; hostedChannel: string
    remoteRef: string; remoteChannel: string
  }
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  get: (url: string, headers?: Record<string, string>) => Promise<{ status: number; body: string; json: any }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  signedGetHeaders: (url: string, privateKey: string, keyId: string) => Record<string, string>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function poll<T>(find: () => Promise<T | null | undefined> | T | null | undefined, ms = 5000): Promise<T | null | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got || Date.now() > until) return got
    await sleep(100)
  }
}

const same = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected)

export async function caseForumStubs(ctx: ForumStubsContext): Promise<void> {
  console.log('\nForum stubs -> a member\'s post settles with its first message, and no thread takes another\'s parent')
  const backend = (p: string): Promise<any> => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  const { db, ids } = ctx
  const previousGet = ctx.peer.extraGet
  let automodWas: boolean | undefined
  try {
    automodWas = await hostedHere(ctx, backend, tap)
    await hostedByPeer(ctx)
  } finally {
    ctx.peer.extraGet = previousGet
    tap.close()
    await db.from('server_automod_rules').delete().eq('server_id', ids.hostedServer).eq('name', AUTOMOD_RULE)
    if (automodWas !== undefined) {
      await db.from('server_automod_settings').update({ enabled: automodWas }).eq('server_id', ids.hostedServer)
    }
    await db.from('threads').delete().in('channel_id', [F])
    await db.from('threads').delete().in('id', [OLD_THREAD, STUB, MARKED, COPY_POST, ORPHANED, KEPT])
    await db.from('messages').delete().in('channel_id', [F])
    await db.from('messages').delete().in('id', [
      OLD_NOTICE, OLD_MESSAGE, STUB_NOTICE, STUB_MESSAGE, MARKED_MESSAGE, COPY_NOTICE, ORPHAN_PARENT, ORPHAN_REPLY, KEPT_MESSAGE,
    ])
    await db.from('channels').delete().eq('id', F)
  }
}

async function hostedHere(ctx: ForumStubsContext, backend: (p: string) => Promise<any>, tap: JobTap): Promise<boolean> {
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const forumUrl = `${group}/channels/${F}`
  const sign = (url: string, activity: Record<string, unknown>) => deliver(ctx.post, ctx.signedHeaders, url,
    JSON.stringify(activity), peer.key.privateKey, `${peer.actorUrl}#main-key`)
  const asB = (activity: Record<string, unknown>) => sign(`${localUrl}/servers/${ids.hostedServer}/inbox`, activity)
  const activity = (type: string, object: Record<string, unknown>) => ({
    '@context': [AS, HARMONY], id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`, type, actor: peer.actorUrl,
    published: new Date().toISOString(), object,
  })
  const threadUrl = (id: string) => `${peer.base}/threads/${id}`
  const note = (threadId: string, text: string, extra: Record<string, unknown> = {}) => {
    const id = `${peer.base}/messages/${crypto.randomUUID()}`
    return {
      id,
      activity: activity('Create', {
        type: 'Note', id, attributedTo: peer.actorUrl, content: `<p>${text}</p>`, context: forumUrl,
        'harmony:serverId': ids.hostedServer, 'harmony:threadId': threadUrl(threadId),
        'harmony:rawContent': [{ type: 'text', text }], ...extra,
      }),
    }
  }
  const create = (threadId: string, name: string, extra: Record<string, unknown> = {}) => activity('Create', {
    type: 'ChatThread', id: threadUrl(threadId), name, context: forumUrl, attributedTo: peer.actorUrl,
    published: new Date().toISOString(), 'harmony:standalone': true, 'harmony:serverId': ids.hostedServer, ...extra,
  })
  const thread = async (id: string) => (await db.from('threads')
    .select('id, name, created_by, applied_tags, locked, federation_status, parent_message_id, message_count')
    .eq('id', id).maybeSingle()).data
  const stored = async (apId: string) => (await db.from('messages').select('id').eq('metadata->>ap_id', apId).maybeSingle()).data
  const seq = async () => Number((await db.from('message_heads').select('message_seq').eq('channel_id', F).maybeSingle()).data?.message_seq ?? 0)
  const leftQuiet = (threadId: string, noteId: string) => tap.take((j) => (j.name === 'federate-thread' && j.data?.type === 'delete' && j.data?.thread_id === threadId)
    || (j.name === 'federate-channel-message-delete' && j.data?.ap_id === noteId), 1500)
  const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')

  const fed = await db.from('servers').update({ federation_enabled: true }).eq('id', ids.hostedServer)
  assert(!fed.error, 'federate the hosted server', fed.error?.message)
  await db.from('channels').delete().eq('id', F)
  const forum = await db.from('channels').insert({ id: F, server_id: ids.hostedServer, name: 'stub-help', type: 15 })
  assert(!forum.error, 'seed a forum', forum.error?.message)
  const tags = await db.from('forum_tags').insert([
    { id: TAG_Q, channel_id: F, name: 'question', moderated: false, emoji: null, position: 0 },
    { id: TAG_S, channel_id: F, name: 'solved', moderated: true, emoji: null, position: 1 },
  ])
  assert(!tags.error, 'with a tag and a moderated tag', tags.error?.message)
  const perms = await db.from('channel_permission_overrides').insert({
    channel_id: F, target_type: 'user', user_id: ids.remote, allow_permissions: MEMBER_BITS, deny_permissions: 0,
  })
  assert(!perms.error, 'B may post and reply in the forum', perms.error?.message)

  const { data: automod } = await db.from('server_automod_settings').select('enabled').eq('server_id', ids.hostedServer).maybeSingle()
  const automodWas = automod?.enabled ?? false
  await db.from('server_automod_rules').delete().eq('server_id', ids.hostedServer).eq('name', AUTOMOD_RULE)
  const enabled = await db.from('server_automod_settings').upsert({ server_id: ids.hostedServer, enabled: true }, { onConflict: 'server_id' })
  assert(!enabled.error, 'AutoMod is enabled on the hosted server', enabled.error?.message)
  const rule = await db.from('server_automod_rules').insert({
    server_id: ids.hostedServer, name: AUTOMOD_RULE, rule_type: 'keyword',
    config: { keywords: [BLOCKED_WORD] }, actions: { block: true, alert: false, timeout_seconds: 0 },
  })
  assert(!rule.error, 'and blocks a keyword', rule.error?.message)

  // fx_alice's post P1, with a reply.
  const alice = ctx.asUser(ids.aliceAuth)
  const opened = await alice.rpc('create_forum_post', {
    p_channel_id: F, p_title: 'P1 asks', p_tag_ids: [TAG_Q], p_message: { content: [{ type: 'text', text: 'P1 body' }] },
  })
  const p1 = (opened.data as { thread_id?: string } | null)?.thread_id
  assert(!opened.error && p1, 'fx_alice opens post P1', opened.error?.message)
  if (!p1) return automodWas
  const p1Notice = (await thread(p1))?.parent_message_id as string
  const replied = await alice.from('messages').insert({
    id: REPLY, channel_id: F, thread_id: p1, user_id: ids.alice, content: [{ type: 'text', text: 'a reply in P1' }],
  })
  assert(!replied.error, 'and replies in it', replied.error?.message)
  const p1Intact = async () => [
    !!(await thread(p1)),
    !!(await db.from('messages').select('id').eq('id', p1Notice).maybeSingle()).data,
    !!(await db.from('messages').select('id').eq('id', REPLY).maybeSingle()).data,
  ]
  const p1Ref = { 'harmony:parentMessageId': `https://${instanceDomain}/messages/${p1Notice}` }

  // A message naming P1's notice as its post's parent, which AutoMod drops.
  const dropped = note(DROPPED, `buy ${BLOCKED_WORD} now`, p1Ref)
  eq(await asB(dropped.activity), 202, 'B\'s message naming a new post and P1\'s notice, which AutoMod blocks, is acknowledged (202)')
  eq(await thread(DROPPED), null, 'its post does not open')
  eq(same(await p1Intact(), [true, true, true]), true, 'P1, its notice and its reply remain')

  // The same under B's Create, stored, then deleted by B.
  eq(await asB(create(DELETED, 'My own post')), 202, 'B\'s Create of a post waits for its first message (202)')
  eq(await asB(note(DELETED, 'my own post', p1Ref).activity), 202, 'B\'s message naming P1\'s notice is stored (202)')
  const mine = await thread(DELETED)
  assert(mine && mine.parent_message_id !== p1Notice, 'its post takes its own notice, not P1\'s', mine)
  eq(await sign(`${localUrl}/inbox`, activity('Delete', { type: 'ChatThread', id: threadUrl(DELETED), context: forumUrl })), 202,
    'B\'s Delete of its post is acknowledged (202)')
  eq(await thread(DELETED), null, 'B\'s post is gone')
  eq(same(await p1Intact(), [true, true, true]), true, 'P1, its notice and its reply remain')

  // A post whose waiting Create carries a moderated tag.
  await tap.sync()
  const before = await seq()
  eq(await asB(create(REFUSED, 'Marked solved', { 'harmony:appliedTags': [TAG_S] })), 202, 'B\'s Create with a moderated tag is acknowledged (202)')
  const refused = note(REFUSED, 'the body of a refused post')
  eq(await asB(refused.activity), 202, 'its first message is acknowledged (202)')
  eq(await thread(REFUSED), null, 'the post goes with its refused Create')
  eq(await stored(refused.id), null, 'and its first message with it')
  eq(await seq(), before, 'counting nothing toward the forum\'s unread state')
  eq(await leftQuiet(REFUSED, refused.id), null, 'and queueing no Delete of the post or the message')

  // Where a tag is required, messages before their posts' ChatThreads. B's instance serves the
  // posts in `served`.
  const served = new Map<string, Record<string, unknown>>()
  const threadGets: Array<{ id: string; signed: boolean }> = []
  const previousGet = peer.extraGet
  peer.extraGet = (req, res) => {
    const id = /^\/threads\/([0-9a-f-]{36})$/.exec(req.url ?? '')?.[1]
    if (!id) return previousGet?.(req, res) ?? false
    threadGets.push({ id, signed: !!req.headers.signature })
    const object = served.get(id)
    if (!object) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Not found"}')
      return true
    }
    res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({ '@context': [AS, HARMONY], ...object }))
    return true
  }
  const chatThread = (id: string, name: string, tags: string[]) => ({
    type: 'ChatThread', id: threadUrl(id), name, context: forumUrl, attributedTo: peer.actorUrl,
    'harmony:standalone': true, 'harmony:appliedTags': tags,
  })
  const state = async (id: string) => {
    const t = await thread(id)
    return t && [t.federation_status, t.name, t.applied_tags, t.message_count]
  }
  const relayOf = (id: string, ms?: number) =>
    tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'create' && j.data?.thread_id === id, ms)
  const deleteOf = (id: string) => tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'delete' && j.data?.thread_id === id)
  await db.from('forum_settings').update({ require_tag: true }).eq('channel_id', F)

  // Not served: the post waits for its ChatThread.
  await tap.sync()
  eq(await asB(note(EARLY, 'Asked before its title').activity), 202, 'B\'s message precedes its post\'s ChatThread, where a tag is required (202)')
  assert(threadGets.some((g) => g.id === EARLY && g.signed), 'the host reads the post from B\'s instance, signed', threadGets)
  eq(same(await state(EARLY), ['stub', 'Asked before its title', [], 1]), true, 'not served, the post waits unsettled with its message')
  eq(await seq(), before, 'counting nothing yet')
  eq(await relayOf(EARLY, 1500), null, 'and relayed as no post')
  eq(await asB(create(EARLY, 'Title after its message', { 'harmony:appliedTags': [TAG_Q] })), 202, 'B\'s ChatThread arriving second is acknowledged (202)')
  eq(same(await state(EARLY), ['synced', 'Title after its message', [TAG_Q], 1]), true, 'the post settles under it, with its tag')
  eq(await seq(), before + 1, 'counting once')
  eq((await relayOf(EARLY))?.data?.relay, true, 'and its relay is queued')

  // Served: the post settles at once.
  served.set(SERVED, chatThread(SERVED, 'Title from B\'s instance', [TAG_Q]))
  eq(await asB(note(SERVED, 'a message before its title').activity), 202, 'B\'s next message precedes its ChatThread (202)')
  eq(same(await state(SERVED), ['synced', 'Title from B\'s instance', [TAG_Q], 1]), true,
    'the post settles under the ChatThread B\'s instance serves, with its tag')
  eq(await seq(), before + 2, 'counting once')

  // A ChatThread lacking the required tag removes the waiting post.
  const untagged = note(UNTAGGED, 'a post whose title comes untagged')
  eq(await asB(untagged.activity), 202, 'B\'s message precedes another ChatThread (202)')
  eq((await thread(UNTAGGED))?.federation_status, 'stub', 'which waits unsettled')
  eq(await asB(create(UNTAGGED, 'No tag')), 202, 'B\'s ChatThread without the required tag is acknowledged (202)')
  eq(await thread(UNTAGGED), null, 'and the post goes')
  eq(await stored(untagged.id), null, 'with its message')
  assert(await deleteOf(UNTAGGED), 'and the Group\'s Delete is queued for the instances its message reached')
  eq(await seq(), before + 2, 'counting nothing')

  // The worker's sweep.
  const { sweepUnsettledPosts } = await backend('activitypub/threadStubs.ts')
  const { getSupabaseClient } = await backend('config/supabase.ts')
  eq(await asB(note(SWEPT, 'a post the sweep settles').activity), 202, 'B\'s message opens a post that waits (202)')
  eq(await asB(note(EXPIRED, 'a post that never settles').activity), 202, 'and another (202)')
  served.set(SWEPT, chatThread(SWEPT, 'Settled by the sweep', [TAG_Q]))
  await db.from('threads').update({ created_at: new Date(Date.now() - 2 * 60_000).toISOString() }).eq('id', SWEPT)
  await db.from('threads').update({ created_at: new Date(Date.now() - 25 * 3600_000).toISOString() }).eq('id', EXPIRED)
  await sweepUnsettledPosts(getSupabaseClient())
  eq(same(await state(SWEPT), ['synced', 'Settled by the sweep', [TAG_Q], 1]), true, 'the sweep reads a waiting post again and settles it')
  eq(await thread(EXPIRED), null, 'and removes one unsettled for 24 hours')
  assert(await deleteOf(EXPIRED), 'with the Group\'s Delete')
  peer.extraGet = previousGet
  await db.from('forum_settings').update({ require_tag: false }).eq('channel_id', F)

  // A post without a Create waits, where no tag is required too, until its ChatThread arrives.
  const beforeSettled = await seq()
  eq(await asB(note(SETTLED, 'Settled by its text').activity), 202, 'B\'s message opening a post with no Create is acknowledged (202)')
  const waiting = await thread(SETTLED)
  eq(same(waiting && [waiting.federation_status, waiting.name, waiting.created_by, waiting.message_count],
    ['stub', 'Settled by its text', null, 1]), true, 'the post waits unsettled under its message\'s text, with no creator')
  eq(await seq(), beforeSettled, 'counting nothing yet')
  eq(await asB(create(SETTLED, 'Settled by its text')), 202, 'B\'s ChatThread arrives (202)')
  const settled = await thread(SETTLED)
  eq(same(settled && [settled.federation_status, settled.name, settled.created_by, settled.message_count],
    ['synced', 'Settled by its text', ids.remote, 1]), true, 'the post settles under it, by B')
  eq(await seq(), beforeSettled + 1, 'counting once toward the forum\'s unread state')
  const relay = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'create' && j.data?.thread_id === SETTLED)
  eq(relay?.data?.relay, true, 'and its relay to the other instances is queued')

  // B's tags, then a change a moderated tag refuses.
  const update = (extra: Record<string, unknown>) => asB(activity('Update', { type: 'ChatThread', id: threadUrl(SETTLED), ...extra }))
  eq(await update({ name: 'Settled by its text', 'harmony:appliedTags': [TAG_Q] }), 202, 'B tags the post (202)')
  eq(same((await thread(SETTLED))?.applied_tags, [TAG_Q]), true, 'and the tag is applied')
  await db.from('forum_settings').update({ require_tag: true }).eq('channel_id', F)
  eq(await update({ name: 'Renamed by B', 'harmony:appliedTags': [TAG_S] }), 202, 'B\'s rename asking for the moderated tag alone is acknowledged (202)')
  const retagged = await thread(SETTLED)
  eq(same(retagged && [retagged.name, retagged.applied_tags], ['Renamed by B', [TAG_Q]]), true,
    'the rename is taken and no tag changes')
  await db.from('forum_settings').update({ require_tag: false }).eq('channel_id', F)

  // A moderator's lock leaves as the Group's Update.
  await tap.sync()
  const locked = await db.from('threads').update({ locked: true }).eq('id', SETTLED)
  assert(!locked.error, 'a moderator here locks the post', locked.error?.message)
  const lockJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'update' && j.data?.thread_id === SETTLED)
  assert(lockJob, 'which queues the post\'s update')
  const n = peer.captured.length
  if (lockJob) await handleThreadJob(lockJob.data)
  const toB = await poll(() => peer.captured.slice(n).map((c) => JSON.parse(c.raw.toString('utf-8')))
    .find((a) => a.type === 'Update' && a.object?.id === threadUrl(SETTLED)))
  eq(same(toB && [toB.actor, toB.object?.locked], [group, true]), true, 'B\'s instance receives the Group\'s Update naming the lock')

  // A thread of #general that goes with its parent message.
  const orphan = await db.from('messages').insert({
    id: ORPHAN_PARENT, channel_id: ids.hostedChannel, user_id: ids.alice, content: [{ type: 'text', text: 'a parent that goes' }],
  })
  assert(!orphan.error, 'fx_alice posts in #general', orphan.error?.message)
  const orphaned = await db.from('threads').insert({
    id: ORPHANED, channel_id: ids.hostedChannel, parent_message_id: ORPHAN_PARENT, name: 'Outlives its parent', created_by: ids.alice,
  })
  assert(!orphaned.error, 'and opens a thread on it', orphaned.error?.message)
  const reply = await db.from('messages').insert({
    id: ORPHAN_REPLY, channel_id: ids.hostedChannel, thread_id: ORPHANED, user_id: ids.alice, content: [{ type: 'text', text: 'a reply that stays' }],
  })
  assert(!reply.error, 'with a reply', reply.error?.message)
  await tap.sync()
  const gone = await db.from('messages').delete().eq('id', ORPHAN_PARENT)
  assert(!gone.error, 'the parent message is hard-deleted', gone.error?.message)
  eq(await thread(ORPHANED), null, 'the thread goes with it')
  const orphanJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'delete' && j.data?.thread_id === ORPHANED)
  eq(orphanJob?.data?.keeps_messages, true, 'its Delete is queued naming its messages as kept')
  const sentFrom = peer.captured.length
  if (orphanJob) await handleThreadJob(orphanJob.data)
  const orphanDelete = await poll(() => peer.captured.slice(sentFrom).map((c) => JSON.parse(c.raw.toString('utf-8')))
    .find((a) => a.type === 'Delete' && a.object?.id === `https://${instanceDomain}/threads/${ORPHANED}`))
  eq(same(orphanDelete && [orphanDelete.actor, orphanDelete.object?.['harmony:withMessages']], [group, false]), true,
    'B\'s instance receives the Group\'s Delete with harmony:withMessages false')
  return automodWas
}

async function hostedByPeer(ctx: ForumStubsContext): Promise<void> {
  const { db, peer, localUrl, ids, assert, eq } = ctx
  const channelUrl = `${peer.groupUrl}/channels/${ids.remoteChannel}`
  const asGroup = (object: Record<string, unknown>) => deliver(ctx.post, ctx.signedHeaders, `${localUrl}/inbox`, JSON.stringify({
    '@context': AS, id: `${peer.groupUrl}/activities/delete-${crypto.randomUUID()}`, type: 'Delete', actor: peer.groupUrl, object,
  }), peer.groupKey.privateKey, `${peer.groupUrl}#main-key`)
  const hasThread = async (id: string) => !!(await db.from('threads').select('id').eq('id', id).maybeSingle()).data
  const threadOf = async (id: string) => (await db.from('messages').select('thread_id').eq('id', id).maybeSingle()).data

  // A thread of the copy with a message.
  const seeded = await db.from('messages').insert({
    id: OLD_NOTICE, channel_id: ids.remoteChannel, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', standalone: true, thread_id: OLD_THREAD, actor_id: ids.remote },
  })
  assert(!seeded.error, 'seed a notice in the copy', seeded.error?.message)
  const old = await db.from('threads').insert({
    id: OLD_THREAD, channel_id: ids.remoteChannel, parent_message_id: OLD_NOTICE, name: 'Older host thread',
    created_by: ids.remote, ap_id: `${peer.base}/threads/${OLD_THREAD}`,
  })
  assert(!old.error, 'and a thread of the peer\'s user', old.error?.message)
  const msg = await db.from('messages').insert({
    id: OLD_MESSAGE, channel_id: ids.remoteChannel, thread_id: OLD_THREAD, user_id: ids.remote,
    content: [{ type: 'text', text: 'kept by the older host' }], metadata: { federated: true, ap_id: `${peer.base}/messages/${OLD_MESSAGE}` },
  })
  assert(!msg.error, 'holding a message', msg.error?.message)
  eq(await asGroup({ type: 'ChatThread', id: `${peer.base}/threads/${OLD_THREAD}`, context: channelUrl }), 202,
    'the Group\'s Delete of the thread, without harmony:withMessages, is taken (202)')
  eq(await hasThread(OLD_THREAD), false, 'the thread is gone')
  eq(same(await threadOf(OLD_MESSAGE), { thread_id: null }), true, 'its message stays in the channel, as on a host before 1.9.10')

  // A thread whose Delete keeps its messages: harmony:withMessages false.
  const kept = await db.from('threads').insert({
    id: KEPT, channel_id: ids.remoteChannel, parent_message_id: OLD_MESSAGE, name: 'Outlived by its replies',
    created_by: ids.remote, ap_id: `${peer.base}/threads/${KEPT}`,
  })
  assert(!kept.error, 'seed a thread whose parent went on the host', kept.error?.message)
  const keptMsg = await db.from('messages').insert({
    id: KEPT_MESSAGE, channel_id: ids.remoteChannel, thread_id: KEPT, user_id: ids.remote,
    content: [{ type: 'text', text: 'kept by the host' }], metadata: { federated: true, ap_id: `${peer.base}/messages/${KEPT_MESSAGE}` },
  })
  assert(!keptMsg.error, 'holding a message', keptMsg.error?.message)
  eq(await asGroup({ type: 'ChatThread', id: `${peer.base}/threads/${KEPT}`, context: channelUrl, 'harmony:withMessages': false }), 202,
    'the Group\'s Delete with harmony:withMessages false is taken (202)')
  eq(await hasThread(KEPT), false, 'the thread is gone')
  eq(same(await threadOf(KEPT_MESSAGE), { thread_id: null }), true, 'its message stays in the channel')

  // A thread whose Delete carries harmony:withMessages true.
  const marked = await db.from('threads').insert({
    id: MARKED, channel_id: ids.remoteChannel, parent_message_id: OLD_MESSAGE, name: 'Newer host thread',
    created_by: ids.remote, ap_id: `${peer.base}/threads/${MARKED}`,
  })
  assert(!marked.error, 'seed a thread of a 1.9.10 host', marked.error?.message)
  const markedMsg = await db.from('messages').insert({
    id: MARKED_MESSAGE, channel_id: ids.remoteChannel, thread_id: MARKED, user_id: ids.remote,
    content: [{ type: 'text', text: 'deleted with its thread' }], metadata: { federated: true, ap_id: `${peer.base}/messages/${MARKED_MESSAGE}` },
  })
  assert(!markedMsg.error, 'holding a message', markedMsg.error?.message)
  eq(await asGroup({ type: 'ChatThread', id: `${peer.base}/threads/${MARKED}`, context: channelUrl, 'harmony:withMessages': true }), 202,
    'the Group\'s Delete with harmony:withMessages true is taken (202)')
  eq(await hasThread(MARKED), false, 'the thread is gone')
  eq(await threadOf(MARKED_MESSAGE), null, 'with its message')

  // A stub a message named under the host, deleted by the id its creator's instance gave it.
  const stubNotice = await db.from('messages').insert({
    id: STUB_NOTICE, channel_id: ids.remoteChannel, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', standalone: true, thread_id: STUB, thread_name: 'Thread' },
  })
  assert(!stubNotice.error, 'seed a stub\'s notice', stubNotice.error?.message)
  const stub = await db.from('threads').insert({
    id: STUB, channel_id: ids.remoteChannel, parent_message_id: STUB_NOTICE, name: 'a reply', created_by: ids.remote,
    ap_id: `${peer.base}/threads/${STUB}`, federation_status: 'stub',
  })
  assert(!stub.error, 'and a stub named under the host', stub.error?.message)
  const stubMsg = await db.from('messages').insert({
    id: STUB_MESSAGE, channel_id: ids.remoteChannel, thread_id: STUB, user_id: ids.remote,
    content: [{ type: 'text', text: 'a reply' }], metadata: { federated: true, ap_id: `${peer.base}/messages/${STUB_MESSAGE}` },
  })
  assert(!stubMsg.error, 'holding its message', stubMsg.error?.message)
  eq(await asGroup({ type: 'ChatThread', id: `https://third439.hmfed.test/threads/${STUB}`, context: channelUrl }), 202,
    'the Group\'s Delete naming the thread by its creator\'s id is taken (202)')
  eq(await hasThread(STUB), false, 'the stub is gone')

  // fx_bob's post in the copy, as the peer's host reads it.
  const copyNotice = await db.from('messages').insert({
    id: COPY_NOTICE, channel_id: ids.remoteChannel, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', standalone: true, thread_id: COPY_POST, actor_id: ids.bob },
  })
  assert(!copyNotice.error, 'seed fx_bob\'s notice in the copy', copyNotice.error?.message)
  const copyPost = await db.from('threads').insert({
    id: COPY_POST, channel_id: ids.remoteChannel, parent_message_id: COPY_NOTICE, name: 'Bob asks the host', created_by: ids.bob,
  })
  assert(!copyPost.error, 'and fx_bob\'s thread', copyPost.error?.message)
  const url = `${localUrl}/threads/${COPY_POST}`
  const asHost = await ctx.get(url, { Accept: 'application/activity+json', ...ctx.signedGetHeaders(url, peer.groupKey.privateKey, `${peer.groupUrl}#main-key`) })
  eq(asHost.status, 200, 'the peer\'s Group reads fx_bob\'s thread at its id')
  eq(same(asHost.json && [asHost.json.type, asHost.json.id, asHost.json.name, asHost.json.context],
    ['ChatThread', `https://${ctx.instanceDomain}/threads/${COPY_POST}`, 'Bob asks the host', channelUrl]), true,
    'as a ChatThread of the peer\'s channel')
  eq((await ctx.get(url, { Accept: 'application/activity+json' })).status, 404, 'an unsigned read gets nothing')
  eq((await ctx.get(url, { Accept: 'application/activity+json', ...ctx.signedGetHeaders(url, peer.key.privateKey, `${peer.actorUrl}#main-key`) })).status,
    404, 'nor does a read signed by another account of the peer')
}
