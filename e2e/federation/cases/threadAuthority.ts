// Threads and forum posts across instances: order of arrival, what a remote actor changes, and
// who signs (federation-backend ThreadActivityHandler.ts, threadStubs.ts,
// queue/handlers/threadHandler.ts; trigger_queue_thread_federation, migration 20261203100001).
//
// Hosted here (the private server; the peer's user B and a moderator M on a third instance C
// are accepted members; B holds Send Messages in the forum, M Manage Threads):
//   - B's first message of a post arrives before the post's ChatThread: it is stored in a post,
//     never as a top-level row; the post settles under the message's text and its relay to C is
//     queued then; the ChatThread names the post, which leaves as the Group's Update;
//   - B's ChatThread arrives first: no post opens until the first message does; a first message
//     AutoMod blocks opens none, in either order;
//   - in a text channel B opens a thread locked and dated in the future: it is stored unlocked
//     and no later than now; a moderator's lock is not undone by B's Update; once the thread
//     holds a message here, B's lastMessageAt moves nothing;
//   - M pins, tags and locks B's post, and a post opened here, with Updates signed by M; the
//     Group tells B and C; without Manage Threads M changes nothing;
//   - a bot's post leaves as the Group's Create with harmony:author, and its lock as the
//     Group's Update.
//
// Hosted by the peer (its Group; fx_bob a member of the copy):
//   - the peer user's message names a post the copy lacks: stored under a stub, and the copy
//     reads the post from its id, signed as fx_bob;
//   - the Group relays a third instance's first message before that post's ChatThread: stored
//     under a stub, which the Group's Create then names for its author;
//   - the Group's own post, opened by a webhook, is stored with no creator, and a webhook
//     message naming a post the copy lacks opens a stub with none;
//   - the Group's Update of fx_bob's post is applied and queues nothing back;
//   - fx_bob, a plain member of the copy, pins nobody's post there; a change a caller makes to
//     someone else's post leaves for the Group's inbox signed by that caller.
//
// The BullMQ worker is not part of this harness: the job handlers are called as the worker would.

import crypto from 'node:crypto'
import type http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { JobTap } from './outboundFederation.ts'
import { deliver, strictReceiverRefusal } from './groupActor.ts'
import { Instance } from './groupRelay.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }

// Fixed so a failure names a row.
const F = 'fed00430-0000-0000-0000-000000000001'
const T = 'fed00430-0000-0000-0000-000000000002'
const TAG_Q = 'fed00430-0000-0000-0000-0000000000a1'
const TAG_S = 'fed00430-0000-0000-0000-0000000000a2'
const NOTE_FIRST = 'fed00430-0000-0000-0000-0000000000b1'
const THREAD_FIRST = 'fed00430-0000-0000-0000-0000000000b2'
const BLOCKED_AFTER = 'fed00430-0000-0000-0000-0000000000b3'
const BLOCKED_BEFORE = 'fed00430-0000-0000-0000-0000000000b4'
const TEXT_THREAD = 'fed00430-0000-0000-0000-0000000000b5'
const TITLE_BLOCKED = 'fed00430-0000-0000-0000-0000000000b8'
const LOCAL_POST = 'fed00430-0000-0000-0000-0000000000b6'
const LOCAL_NOTICE = 'fed00430-0000-0000-0000-0000000000b7'
const MOD = 'fed00430-0000-0000-0000-0000000000c1'
const P_FORUM = 'fed00430-0000-0000-0000-000000000011'
const P_TAG = 'fed00430-0000-0000-0000-0000000000d1'
const P_READ = 'fed00430-0000-0000-0000-0000000000e1'
const P_RELAYED = 'fed00430-0000-0000-0000-0000000000e2'
const P_GROUP_OWN = 'fed00430-0000-0000-0000-0000000000e3'
const P_HOOK_STUB = 'fed00430-0000-0000-0000-0000000000e4'
const P_BOB_POST = 'fed00430-0000-0000-0000-0000000000e5'
const P_BOB_NOTICE = 'fed00430-0000-0000-0000-0000000000e6'
const THIRD = 'fed00430-0000-0000-0000-0000000000f1'
const THIRD_ACTOR = 'https://third430.hmfed.test/users/fx_third'

// Bits of permission_bit_names(): VIEW_CHANNEL 1, SEND_MESSAGES 12, SEND_MESSAGES_IN_THREADS 13,
// CREATE_PUBLIC_THREADS 14, MANAGE_THREADS 32.
const VIEW = 2
const SEND = 4096
const SEND_IN_THREADS = 8192
const CREATE_THREADS = 16384
const MANAGE_THREADS = 2 ** 32

const BLOCKED_WORD = 'hmfedforbidden'
const AUTOMOD_RULE = 'hmfed thread authority'
const FUTURE = '2999-01-01T00:00:00.000Z'

/** What the case left for its teardown. */
interface Made {
  botId?: string
  automodWas?: boolean
}

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface ThreadAuthorityContext {
  db: SupabaseClient
  peer: {
    base: string
    actorUrl: string
    groupUrl: string
    key: { privateKey: string }
    groupKey: { privateKey: string }
    captured: Captured[]
    extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean
    channelUrl: (id: string) => string
  }
  localUrl: string
  instanceDomain: string
  backendRoot: string
  asUser: (authUserId: string) => SupabaseClient
  ids: { alice: string; bob: string; bobAuth: string; remote: string; hostedServer: string; remoteRef: string }
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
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

const json = (c: Captured) => JSON.parse(c.raw.toString('utf-8'))
const same = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected)

export async function caseThreadAuthority(ctx: ThreadAuthorityContext): Promise<void> {
  console.log('\nThread authority -> a message before its post, one rule for remote changes, who signs')
  const backend = (p: string): Promise<any> => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
  const c = new Instance(['fx_thread_mod'])
  await c.start(new URL(ctx.peer.base).hostname)
  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  const previousExtraGet = ctx.peer.extraGet
  const { db, ids } = ctx
  const made: Made = {}
  try {
    await hostedHere(ctx, backend, c, tap, made)
    await hostedByPeer(ctx, backend, tap)
  } finally {
    ctx.peer.extraGet = previousExtraGet
    tap.close()
    await db.from('server_automod_rules').delete().eq('server_id', ids.hostedServer).eq('name', AUTOMOD_RULE)
    if (made.automodWas !== undefined) {
      await db.from('server_automod_settings').update({ enabled: made.automodWas }).eq('server_id', ids.hostedServer)
    }
    await db.from('threads').delete().in('channel_id', [F, T, P_FORUM])
    await db.from('messages').delete().in('channel_id', [F, T, P_FORUM])
    await db.from('channels').delete().in('id', [F, T, P_FORUM])
    if (made.botId) await db.from('bots').delete().eq('id', made.botId)
    await db.from('user_servers').delete().in('user_id', [MOD, THIRD])
    await db.from('profiles').delete().in('id', [MOD, THIRD])
    await db.from('federated_instances').delete().eq('domain', c.host)
    forgetInstanceSoftware(c.host)
    await c.stop()
  }
}

async function hostedHere(
  ctx: ThreadAuthorityContext,
  backend: (p: string) => Promise<any>,
  c: Instance,
  tap: JobTap,
  made: Made,
): Promise<void> {
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const forumUrl = `${group}/channels/${F}`
  const textUrl = `${group}/channels/${T}`
  const inbox = `${localUrl}/servers/${ids.hostedServer}/inbox`
  const modUrl = c.actor('fx_thread_mod')
  const asB = (activity: Record<string, unknown>) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(activity),
    peer.key.privateKey, `${peer.actorUrl}#main-key`)
  const asM = (activity: Record<string, unknown>) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(activity),
    c.keys.get('fx_thread_mod')!.privateKey, `${modUrl}#main-key`)
  const thread = async (id: string) => (await db.from('threads')
    .select('id, name, created_by, applied_tags, pinned, locked, archived, message_count, federation_status, ap_id, last_message_at')
    .eq('id', id).maybeSingle()).data
  const texts = async (threadId: string) => ((await db.from('messages').select('content').eq('thread_id', threadId)
    .order('created_at')).data ?? []).map((m: any) => m.content?.[0]?.text)
  const outsidePosts = async (channelId: string) => ((await db.from('messages').select('id')
    .eq('channel_id', channelId).is('thread_id', null).not('is_system', 'is', true)).data ?? []).length
  const noticesOf = async (channelId: string, threadId: string) => ((await db.from('messages').select('metadata')
    .eq('channel_id', channelId).eq('is_system', true).eq('metadata->>thread_id', threadId)).data ?? []).map((m: any) => m.metadata)
  const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')

  const fed = await db.from('servers').update({ federation_enabled: true }).eq('id', ids.hostedServer)
  assert(!fed.error, 'federate the hosted server', fed.error?.message)
  await db.from('profiles').delete().eq('id', MOD)
  const seeded = await db.from('profiles').insert({
    id: MOD, username: 'fx_thread_mod', display_name: 'fx_thread_mod', domain: c.host, is_local: false,
    federated_id: modUrl, inbox_url: `${modUrl}/inbox`, shared_inbox_url: `${c.base}/inbox`,
  })
  assert(!seeded.error, 'seed a member on instance C', seeded.error?.message)
  const joined = await db.from('user_servers').insert(
    { server_id: ids.hostedServer, user_id: MOD, status: 'accepted', member_instance: c.host })
  assert(!joined.error, 'who is an accepted member of the hosted server', joined.error?.message)
  await db.from('federated_instances').upsert({ domain: c.host, software: 'harmony' }, { onConflict: 'domain' })
  forgetInstanceSoftware(c.host)

  await db.from('channels').delete().in('id', [F, T])
  const channels = await db.from('channels').insert([
    { id: F, server_id: ids.hostedServer, name: 'authority-help', type: 15 },
    { id: T, server_id: ids.hostedServer, name: 'authority-talk', type: 0 },
  ])
  assert(!channels.error, 'seed a forum and a text channel', channels.error?.message)
  const tags = await db.from('forum_tags').insert([
    { id: TAG_Q, channel_id: F, name: 'question', moderated: false, emoji: null, position: 0 },
    { id: TAG_S, channel_id: F, name: 'solved', moderated: true, emoji: null, position: 1 },
  ])
  assert(!tags.error, 'with a tag and a moderated tag', tags.error?.message)
  const perms = await db.from('channel_permission_overrides').insert([
    { channel_id: F, target_type: 'user', user_id: ids.remote, allow_permissions: VIEW + SEND, deny_permissions: SEND_IN_THREADS + CREATE_THREADS },
    { channel_id: T, target_type: 'user', user_id: ids.remote, allow_permissions: VIEW + SEND + SEND_IN_THREADS + CREATE_THREADS, deny_permissions: 0 },
    { channel_id: F, target_type: 'user', user_id: MOD, allow_permissions: VIEW + MANAGE_THREADS, deny_permissions: 0 },
    { channel_id: T, target_type: 'user', user_id: MOD, allow_permissions: VIEW + MANAGE_THREADS, deny_permissions: 0 },
  ])
  assert(!perms.error, 'B holds Send Messages in the forum, M Manage Threads', perms.error?.message)

  const activity = (type: string, actor: string, object: Record<string, unknown>) => ({
    '@context': [AS, HARMONY], id: `${actor}/activities/${crypto.randomUUID()}`, type, actor, published: new Date().toISOString(), object,
  })
  const post = (id: string, name: string, extra: Record<string, unknown> = {}) => activity('Create', peer.actorUrl, {
    type: 'ChatThread', id: `${peer.base}/threads/${id}`, name, context: forumUrl, attributedTo: peer.actorUrl,
    published: new Date().toISOString(), 'harmony:standalone': true, 'harmony:serverId': ids.hostedServer,
    'harmony:appliedTags': [TAG_Q], ...extra,
  })
  const note = (channelUrl: string, threadId: string, text: string) => {
    const noteId = `${peer.base}/messages/${crypto.randomUUID()}`
    return {
      id: noteId,
      activity: activity('Create', peer.actorUrl, {
        type: 'Note', id: noteId, attributedTo: peer.actorUrl, content: `<p>${text}</p>`,
        context: channelUrl, 'harmony:serverId': ids.hostedServer, 'harmony:threadId': `${peer.base}/threads/${threadId}`,
        'harmony:rawContent': [{ type: 'text', text }],
      }),
    }
  }

  // The first message before its post.
  await tap.sync()
  eq(await asB(note(forumUrl, NOTE_FIRST, 'Where is the export button?').activity), 202,
    'B\'s first message of a post the host lacks is acknowledged (202)')
  let held = await thread(NOTE_FIRST)
  eq(same(held && [held.federation_status, held.name, held.created_by, held.message_count],
    ['synced', 'Where is the export button?', ids.remote, 1]), true,
    'a post opens for it, by B, counting the message, and settles under its text')
  eq(same(await texts(NOTE_FIRST), ['Where is the export button?']), true, 'the message is stored in the post')
  eq(await outsidePosts(F), 0, 'and the forum holds no message outside a post')
  const relayJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'create' && j.data?.thread_id === NOTE_FIRST)
  eq(relayJob?.data?.relay, true, 'the settled post queues its relay to the other instances')

  eq(await asB(post(NOTE_FIRST, 'How do I export?')), 202, 'the post\'s ChatThread, arriving second, is acknowledged (202)')
  held = await thread(NOTE_FIRST)
  eq(same(held && [held.federation_status, held.name, held.created_by, held.applied_tags, held.message_count, held.locked, held.pinned],
    ['synced', 'How do I export?', ids.remote, [TAG_Q], 1, false, false]), true,
    'and names the post: title, tag and creator, its one message kept')
  eq(same((await noticesOf(F, NOTE_FIRST)).map((m) => [m.thread_name, m.actor_id]), [['Where is the export button?', ids.remote]]), true,
    'its one notice names B and the title it settled under')
  assert(await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'update' && j.data?.thread_id === NOTE_FIRST),
    'the ChatThread\'s title and tag queue the post\'s update')
  let cFrom = c.captured.length
  if (relayJob) await handleThreadJob(relayJob.data)
  const relayed = await poll(() => c.captured.slice(cFrom).find((x) => json(x).type === 'Create' && json(x).object?.id === `${peer.base}/threads/${NOTE_FIRST}`))
  assert(relayed, 'C receives the Group\'s Create of B\'s ChatThread')
  if (relayed) eq(json(relayed).actor, group, 'from the Group')

  // The post before its first message.
  eq(await asB(post(THREAD_FIRST, 'Title first')), 202, 'B\'s ChatThread of a new post is acknowledged (202)')
  eq(await thread(THREAD_FIRST), null, 'and opens no post: a post opens with its first message')
  eq((await noticesOf(F, THREAD_FIRST)).length, 0, 'nor a notice')
  eq(await asB(note(forumUrl, THREAD_FIRST, 'the first message').activity), 202, 'its first message is acknowledged (202)')
  held = await thread(THREAD_FIRST)
  eq(same(held && [held.federation_status, held.name, held.created_by, held.applied_tags, held.message_count],
    ['synced', 'Title first', ids.remote, [TAG_Q], 1]), true,
    'and opens the post under the title and tag that waited')
  eq(same(await texts(THREAD_FIRST), ['the first message']), true, 'with the message in it')
  eq(same((await noticesOf(F, THREAD_FIRST)).map((m) => m.thread_name), ['Title first']), true, 'and one notice of it')

  // A first message AutoMod blocks.
  await db.from('server_automod_rules').delete().eq('server_id', ids.hostedServer).eq('name', AUTOMOD_RULE)
  const { data: automod } = await db.from('server_automod_settings').select('enabled').eq('server_id', ids.hostedServer).maybeSingle()
  made.automodWas = automod?.enabled ?? false
  const enabled = await db.from('server_automod_settings').upsert({ server_id: ids.hostedServer, enabled: true }, { onConflict: 'server_id' })
  assert(!enabled.error, 'AutoMod is enabled on the hosted server', enabled.error?.message)
  const rule = await db.from('server_automod_rules').insert({
    server_id: ids.hostedServer, name: AUTOMOD_RULE, rule_type: 'keyword',
    config: { keywords: [BLOCKED_WORD] }, actions: { block: true, alert: false, timeout_seconds: 0 },
  })
  assert(!rule.error, 'and blocks a keyword', rule.error?.message)

  eq(await asB(post(BLOCKED_AFTER, 'A post AutoMod stops')), 202, 'a ChatThread is acknowledged (202)')
  const blocked = note(forumUrl, BLOCKED_AFTER, `buy ${BLOCKED_WORD} now`)
  eq(await asB(blocked.activity), 202, 'its first message, which AutoMod blocks, is acknowledged (202)')
  eq(await thread(BLOCKED_AFTER), null, 'no post opens')
  eq((await db.from('messages').select('id').eq('metadata->>ap_id', blocked.id).maybeSingle()).data, null, 'the message is not stored')
  eq((await noticesOf(F, BLOCKED_AFTER)).length, 0, 'and no notice stays')

  eq(await asB(note(forumUrl, BLOCKED_BEFORE, `${BLOCKED_WORD} first`).activity), 202,
    'a blocked first message arriving before its ChatThread is acknowledged (202)')
  eq(await thread(BLOCKED_BEFORE), null, 'and leaves no stub')
  eq((await noticesOf(F, BLOCKED_BEFORE)).length, 0, 'nor a notice')
  // Realtime is absent: broadcasts stay in realtime.messages (realtime-shim.sql).
  const broadcasts = await db.rpc('hmfed_broadcasts', { p_topic: `server-structure:${ids.hostedServer}` })
  assert(!broadcasts.error && JSON.stringify(broadcasts.data ?? []).includes(BLOCKED_AFTER),
    'the server\'s broadcasts are read back', broadcasts.error?.message)
  assert(!JSON.stringify(broadcasts.data ?? []).includes(BLOCKED_WORD), 'and none carried the blocked text as a post\'s name')

  // A title or a rename AutoMod blocks is judged as B's (x-harmony-actor): the name stays.
  eq(await asB(post(TITLE_BLOCKED, `${BLOCKED_WORD} deals`)), 202, 'a ChatThread titled with a blocked word is acknowledged (202)')
  eq(await asB(note(forumUrl, TITLE_BLOCKED, 'a clean first message').activity), 202, 'its clean first message is acknowledged (202)')
  held = await thread(TITLE_BLOCKED)
  eq(same(held && [held.federation_status, held.name, held.created_by, held.message_count], ['synced', 'Thread', ids.remote, 1]), true,
    'the post opens with its message, named Thread in place of the blocked title')
  eq(same((await noticesOf(F, TITLE_BLOCKED)).map((m) => m.thread_name), ['Thread']), true, 'and its notice names no blocked title')
  eq(await asB(activity('Update', peer.actorUrl, {
    type: 'ChatThread', id: `${peer.base}/threads/${THREAD_FIRST}`, name: `${BLOCKED_WORD} rename`, archived: false,
  })), 202, 'B\'s Update renaming a post with a blocked word is acknowledged (202)')
  eq((await thread(THREAD_FIRST))?.name, 'Title first', 'and the name stays')
  const { data: edits } = await db.from('automod_events').select('hits')
    .eq('server_id', ids.hostedServer).eq('user_id', ids.remote).eq('rule_name', AUTOMOD_RULE).eq('event_type', 'edit')
  eq(same((edits ?? []).map((e: { hits: number }) => e.hits), [2]), true, 'both refusals are recorded as B\'s blocked edits')
  await db.from('server_automod_rules').delete().eq('server_id', ids.hostedServer).eq('name', AUTOMOD_RULE)
  await db.from('server_automod_settings').update({ enabled: made.automodWas }).eq('server_id', ids.hostedServer)

  // A text channel thread: lock and lastMessageAt.
  const textThreadUrl = `${peer.base}/threads/${TEXT_THREAD}`
  const before = Date.now()
  eq(await asB(activity('Create', peer.actorUrl, {
    type: 'ChatThread', id: textThreadUrl, name: 'Born locked', context: textUrl, attributedTo: peer.actorUrl,
    'harmony:standalone': true, 'harmony:serverId': ids.hostedServer, locked: true, lastMessageAt: FUTURE, messageCount: 40,
  })), 202, 'B opens a thread in a text channel, sent locked and dated in the future (202)')
  held = await thread(TEXT_THREAD)
  eq(same(held && [held.name, held.locked, held.message_count], ['Born locked', false, 0]), true,
    'stored unlocked, counting none of the sender\'s messages')
  const openedAt = Date.parse(held?.last_message_at ?? FUTURE)
  assert(openedAt >= before - 5000 && openedAt <= Date.now() + 5000, 'its last message time is no later than now', held?.last_message_at)

  const lock = await db.from('threads').update({ locked: true }).eq('id', TEXT_THREAD)
  assert(!lock.error, 'a moderator here locks it', lock.error?.message)
  eq(await asB(activity('Update', peer.actorUrl, {
    type: 'ChatThread', id: textThreadUrl, name: 'Unlocked by its creator', archived: false, locked: false,
  })), 202, 'B\'s Update unlocking and renaming it is acknowledged (202)')
  held = await thread(TEXT_THREAD)
  eq(same(held && [held.name, held.locked], ['Born locked', true]), true, 'and changes nothing: the lock stays, and so does the name')

  await db.from('threads').update({ locked: false }).eq('id', TEXT_THREAD)
  eq(await asB(note(textUrl, TEXT_THREAD, 'a message held here').activity), 202, 'unlocked again, it takes B\'s message (202)')
  const heldAt = (await thread(TEXT_THREAD))?.last_message_at
  assert(heldAt && Date.parse(heldAt) <= Date.now() + 5000, 'the thread\'s last message time is that message\'s', heldAt)
  eq(await asB(activity('Update', peer.actorUrl, {
    type: 'ChatThread', id: textThreadUrl, name: 'Renamed by its creator', archived: false, locked: true, lastMessageAt: FUTURE,
  })), 202, 'B\'s Update renaming it, locking it and dating it in the future is acknowledged (202)')
  held = await thread(TEXT_THREAD)
  eq(same(held && [held.name, held.locked, held.last_message_at], ['Renamed by its creator', false, heldAt]), true,
    'the rename is taken; the lock is not, and the time does not move')

  // A moderator on another instance.
  const postUrl = `${peer.base}/threads/${NOTE_FIRST}`
  await tap.sync()
  eq(await asM(activity('Update', modUrl, {
    type: 'ChatThread', id: postUrl, name: 'How do I export?', archived: false, locked: true,
    'harmony:pinned': true, 'harmony:appliedTags': [TAG_Q, TAG_S],
  })), 202, 'M\'s Update of B\'s post is acknowledged (202)')
  held = await thread(NOTE_FIRST)
  eq(same(held && [held.locked, held.pinned, held.applied_tags], [true, true, [TAG_Q, TAG_S]]), true,
    'and applied: M holds Manage Threads here, so the lock, the pin and the moderated tag are taken')
  const modJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'update' && j.data?.thread_id === NOTE_FIRST)
  assert(modJob, 'which queues the post\'s Update for the copies')
  let n = peer.captured.length
  cFrom = c.captured.length
  if (modJob) await handleThreadJob(modJob.data)
  const toB = await poll(() => peer.captured.slice(n).map(json).find((a) => a.type === 'Update' && a.object?.id === postUrl))
  eq(toB?.actor, group, 'B receives the Group\'s Update')
  eq(same(toB && [toB.object?.locked, toB.object?.['harmony:pinned'], toB.object?.['harmony:appliedTags']], [true, true, [TAG_Q, TAG_S]]), true,
    'naming the lock, the pin and the tags')
  const toC = await poll(() => c.captured.slice(cFrom).find((x) => json(x).type === 'Update' && json(x).object?.id === postUrl))
  assert(toC, 'and so does C, where M made the change')
  if (toC) eq(await strictReceiverRefusal(toC, localUrl, instanceDomain), null, 'signed with the Group\'s key')

  eq(await asB(activity('Update', peer.actorUrl, {
    type: 'ChatThread', id: postUrl, name: 'Unlocked by its creator', archived: false, locked: false, 'harmony:pinned': false,
  })), 202, 'B\'s Update of the locked post is acknowledged (202)')
  held = await thread(NOTE_FIRST)
  eq(same(held && [held.name, held.locked, held.pinned], ['How do I export?', true, true]), true, 'and changes nothing')

  // A post opened here, named under this instance's own id.
  await db.from('messages').delete().eq('id', LOCAL_NOTICE)
  const notice = await db.from('messages').insert({
    id: LOCAL_NOTICE, channel_id: F, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', actor_id: ids.alice, thread_id: LOCAL_POST, thread_name: 'Alice asks', standalone: true },
  })
  assert(!notice.error, 'the notice of a post opened here', notice.error?.message)
  const local = await db.from('threads').insert({
    id: LOCAL_POST, channel_id: F, parent_message_id: LOCAL_NOTICE, name: 'Alice asks', created_by: ids.alice, applied_tags: [TAG_Q],
  })
  assert(!local.error, 'fx_alice\'s post in the forum', local.error?.message)
  const localUrlOfPost = `https://${instanceDomain}/threads/${LOCAL_POST}`
  eq(await asM(activity('Update', modUrl, {
    type: 'ChatThread', id: localUrlOfPost, name: 'Alice asks', archived: false, locked: false, 'harmony:pinned': true,
  })), 202, 'M\'s Update pinning a post opened here is acknowledged (202)')
  eq((await thread(LOCAL_POST))?.pinned, true, 'and applied, under this instance\'s id for the post')
  eq((await thread(NOTE_FIRST))?.pinned, false, 'the forum\'s other pin goes')

  await db.from('channel_permission_overrides').update({ allow_permissions: VIEW }).eq('channel_id', F).eq('user_id', MOD)
  eq(await asM(activity('Update', modUrl, {
    type: 'ChatThread', id: localUrlOfPost, name: 'Taken over', archived: false, 'harmony:pinned': false,
  })), 202, 'without Manage Threads M\'s Update is acknowledged (202)')
  held = await thread(LOCAL_POST)
  eq(same(held && [held.name, held.pinned], ['Alice asks', true]), true, 'and changes nothing')

  // A post no profile opened.
  const { data: bot, error: botError } = await db.from('bots').insert({
    username: `rtthread${crypto.randomUUID().slice(0, 8)}`, display_name: 'RT Thread Bot', owner_id: ids.alice, is_public: false,
  }).select('id').single()
  assert(!botError && bot, 'a bot of fx_alice\'s', botError?.message)
  if (!bot) return
  made.botId = bot.id
  await tap.sync()
  const opened = await db.rpc('bot_create_thread', { p_bot_id: bot.id, p_channel_id: F, p_name: 'Build 41', p_applied_tags: [TAG_Q] })
  assert(!opened.error && opened.data, 'the bot opens a post in the forum', opened.error?.message)
  const botPost = opened.data as string
  const botPostUrl = `https://${instanceDomain}/threads/${botPost}`
  const botJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'create' && j.data?.thread_id === botPost)
  assert(botJob, 'which queues its Create although no profile opened it')
  eq(botJob?.data?.relay ?? false, false, 'as a thread of this instance, not a relay')
  n = peer.captured.length
  cFrom = c.captured.length
  if (botJob) await handleThreadJob(botJob.data)
  const botToB = await poll(() => peer.captured.slice(n).find((x) => json(x).type === 'Create' && json(x).object?.id === botPostUrl))
  assert(botToB, 'B receives the Create of the bot\'s post')
  if (botToB) {
    const body = json(botToB)
    eq(body.actor, group, 'from the Group')
    eq(body.object?.attributedTo, group, 'attributed to the Group')
    eq(same([body.object?.['harmony:author']?.kind, body.object?.['harmony:author']?.name], ['bot', 'RT Thread Bot']), true,
      'with harmony:author naming the bot')
    eq(same([body.object?.name, body.object?.['harmony:standalone'], body.object?.['harmony:appliedTags']], ['Build 41', true, [TAG_Q]]), true,
      'its title, tag and no parent message')
    eq(await strictReceiverRefusal(botToB, localUrl, instanceDomain), null, 'signed with the Group\'s key')
  }
  assert(await poll(() => c.captured.slice(cFrom).find((x) => json(x).type === 'Create' && json(x).object?.id === botPostUrl)),
    'and so does C')

  await tap.sync()
  const botLock = await db.from('threads').update({ locked: true }).eq('id', botPost)
  assert(!botLock.error, 'a moderator here locks the bot\'s post', botLock.error?.message)
  const botLockJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'update' && j.data?.thread_id === botPost)
  assert(botLockJob, 'which queues its Update')
  n = peer.captured.length
  if (botLockJob) await handleThreadJob(botLockJob.data)
  const lockToB = await poll(() => peer.captured.slice(n).map(json).find((a) => a.type === 'Update' && a.object?.id === botPostUrl))
  eq(same(lockToB && [lockToB.actor, lockToB.object?.locked, lockToB.object?.attributedTo], [group, true, group]), true,
    'B receives the Group\'s Update naming the lock')
}

async function hostedByPeer(ctx: ThreadAuthorityContext, backend: (p: string) => Promise<any>, tap: JobTap): Promise<void> {
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')
  const inbox = `${localUrl}/inbox`
  const forumUrl = peer.channelUrl(P_FORUM)
  const bobUrl = `https://${instanceDomain}/users/fx_bob`
  const asGroup = (body: unknown) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(body),
    peer.groupKey.privateKey, `${peer.groupUrl}#main-key`)
  const asPeerUser = (body: unknown) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(body),
    peer.key.privateKey, `${peer.actorUrl}#main-key`)
  const activity = (type: string, actor: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    '@context': [AS, HARMONY], id: `${actor}/activities/${crypto.randomUUID()}`, type, actor, published: new Date().toISOString(), object, ...extra,
  })
  const thread = async (id: string) => (await db.from('threads')
    .select('name, created_by, applied_tags, pinned, locked, ap_id, federation_status, message_count').eq('id', id).maybeSingle()).data
  const texts = async (threadId: string) => ((await db.from('messages').select('content').eq('thread_id', threadId)).data ?? [])
    .map((m: any) => m.content?.[0]?.text)
  const outsidePosts = async () => ((await db.from('messages').select('id')
    .eq('channel_id', P_FORUM).is('thread_id', null).not('is_system', 'is', true)).data ?? []).length
  const noticesOf = async (threadId: string) => ((await db.from('messages').select('metadata')
    .eq('channel_id', P_FORUM).eq('is_system', true).eq('metadata->>thread_id', threadId)).data ?? []).map((m: any) => m.metadata)
  const noteIn = (actor: string, threadUrl: string, text: string, extra: Record<string, unknown> = {}) => ({
    type: 'Note', id: `${new URL(actor).origin}/messages/${crypto.randomUUID()}`, attributedTo: actor, content: `<p>${text}</p>`,
    context: forumUrl, audience: peer.groupUrl, 'harmony:serverId': ids.remoteRef, 'harmony:threadId': threadUrl,
    'harmony:rawContent': [{ type: 'text', text }], ...extra,
  })

  await db.from('channels').delete().eq('id', P_FORUM)
  const forum = await db.from('channels').insert({
    id: P_FORUM, server_id: ids.remoteRef, name: 'peer-authority', type: 15, is_remote: true, ap_id: forumUrl,
  })
  assert(!forum.error, 'a forum in the copy of the peer\'s server', forum.error?.message)
  const tag = await db.from('forum_tags').insert({ id: P_TAG, channel_id: P_FORUM, name: 'bug', moderated: false, emoji: null, position: 0 })
  assert(!tag.error, 'with a tag', tag.error?.message)
  await db.from('user_servers').upsert(
    { server_id: ids.remoteRef, user_id: ids.bob, status: 'accepted', member_instance: instanceDomain },
    { onConflict: 'server_id,user_id' },
  )
  await db.from('user_servers').upsert(
    { server_id: ids.remoteRef, user_id: ids.remote, status: 'accepted', member_instance: new URL(peer.base).host },
    { onConflict: 'server_id,user_id' },
  )

  // The peer serves the ChatThread of one post, to a signed GET.
  const threadGets: Array<{ url: string; signature: string }> = []
  const previous = peer.extraGet
  peer.extraGet = (req, res) => {
    if (!req.url?.startsWith('/threads/')) return previous?.(req, res) ?? false
    threadGets.push({ url: req.url, signature: String(req.headers.signature ?? '') })
    if (req.url !== `/threads/${P_READ}` || !req.headers.signature) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Not found"}')
      return true
    }
    res.writeHead(200, { 'Content-Type': 'application/activity+json' })
    // As GET /threads/<uuid> serves a post (threadRoutes.ts): inReplyTo the host's notice, no
    // harmony:standalone.
    res.end(JSON.stringify({
      '@context': [AS, HARMONY], type: 'ChatThread', id: `${peer.base}/threads/${P_READ}`, name: 'Opened before this instance joined',
      context: forumUrl, inReplyTo: `${peer.base}/messages/${crypto.randomUUID()}`, attributedTo: peer.actorUrl,
      'harmony:serverId': ids.remoteRef, 'harmony:channelName': 'peer-authority', 'harmony:channelId': P_FORUM,
      'harmony:appliedTags': [P_TAG], 'harmony:pinned': false, locked: false, archived: false,
    }))
    return true
  }

  // A message naming a post the copy lacks: stored under a stub, and the post is read.
  const readUrl = `${peer.base}/threads/${P_READ}`
  eq(await asPeerUser(activity('Create', peer.actorUrl, noteIn(peer.actorUrl, readUrl, 'a reply in an older post'))), 202,
    'the peer user\'s message in a post the copy lacks is acknowledged (202)')
  eq(same(await texts(P_READ), ['a reply in an older post']), true, 'and stored under that post')
  eq(await outsidePosts(), 0, 'the forum copy holds no message outside a post')
  const read = await poll(async () => ((await thread(P_READ))?.federation_status === 'synced' ? thread(P_READ) : null))
  eq(same(read && [read.name, read.created_by, read.applied_tags, read.ap_id], ['Opened before this instance joined', ids.remote, [P_TAG], readUrl]), true,
    'the post takes its title, tag and author from the document at its id')
  assert(threadGets.some((g) => g.url === `/threads/${P_READ}` && g.signature.includes(`${bobUrl}#main-key`)),
    'read signed as fx_bob, a member', JSON.stringify(threadGets.map((g) => [g.url, g.signature.slice(0, 60)])))

  // A third instance's first message, relayed before the post's ChatThread.
  await db.from('profiles').delete().eq('id', THIRD)
  const third = await db.from('profiles').insert({
    id: THIRD, username: 'fx_third430', display_name: 'fx_third430', domain: 'third430.hmfed.test', is_local: false,
    federated_id: THIRD_ACTOR, inbox_url: `${THIRD_ACTOR}/inbox`, updated_at: new Date().toISOString(),
  })
  assert(!third.error, 'seed a member of a third instance', third.error?.message)
  await db.from('user_servers').insert({ server_id: ids.remoteRef, user_id: THIRD, status: 'accepted', member_instance: 'third430.hmfed.test' })
  const relayedUrl = `https://third430.hmfed.test/threads/${P_RELAYED}`
  const gets = threadGets.length
  eq(await asGroup({
    '@context': AS, id: `${peer.groupUrl}/relays/${crypto.randomUUID()}`, type: 'Announce', actor: peer.groupUrl,
    to: [bobUrl],
    object: { '@context': AS, id: `${THIRD_ACTOR}/activities/${crypto.randomUUID()}`, type: 'Create', actor: THIRD_ACTOR,
      object: noteIn(THIRD_ACTOR, relayedUrl, 'the starter, relayed first') },
  }), 202, 'the Group\'s relay of a third instance\'s first message is acknowledged (202)')
  let stub = await thread(P_RELAYED)
  eq(same(stub && [stub.federation_status, stub.created_by, stub.message_count], ['stub', THIRD, 1]), true,
    'a stub post opens for it, by its author')
  eq(same(await texts(P_RELAYED), ['the starter, relayed first']), true, 'holding the message')
  await sleep(300)
  eq(threadGets.length, gets, 'a post another instance named is not read from the host')
  eq(await asGroup(activity('Create', peer.groupUrl, {
    type: 'ChatThread', id: relayedUrl, name: 'Feature request', context: forumUrl, attributedTo: THIRD_ACTOR,
    'harmony:standalone': true, 'harmony:appliedTags': [P_TAG],
  })) < 300, true, 'the Group\'s relay of the post\'s ChatThread is taken')
  stub = await poll(async () => ((await thread(P_RELAYED))?.federation_status === 'synced' ? thread(P_RELAYED) : null))
  eq(same(stub && [stub.name, stub.created_by, stub.applied_tags, stub.message_count], ['Feature request', THIRD, [P_TAG], 1]), true,
    'and names the post for its author, the message kept')

  // The Group's own post, and a webhook message naming a post the copy lacks.
  const ownUrl = `${peer.base}/threads/${P_GROUP_OWN}`
  const hook = { kind: 'webhook', id: crypto.randomUUID(), name: 'Peer Deployer' }
  eq(await asGroup(activity('Create', peer.groupUrl, {
    type: 'ChatThread', id: ownUrl, name: 'Build 41', context: forumUrl, attributedTo: peer.groupUrl,
    'harmony:author': hook, 'harmony:standalone': true, 'harmony:appliedTags': [P_TAG],
  })) < 300, true, 'the Group\'s Create of a post a webhook opened is taken')
  const own = await poll(() => thread(P_GROUP_OWN))
  eq(same(own && [own.name, own.created_by, own.applied_tags, own.ap_id], ['Build 41', null, [P_TAG], ownUrl]), true,
    'stored with no creator, under its id, with its tag')
  eq(same((await noticesOf(P_GROUP_OWN)).map((m) => m.actor_name), ['Peer Deployer']), true, 'its notice names the webhook')
  eq(await asGroup(activity('Update', peer.groupUrl, {
    type: 'ChatThread', id: ownUrl, name: 'Build 41', attributedTo: peer.groupUrl, archived: false, locked: true,
  })) < 300, true, 'the Group\'s Update of it is taken')
  assert(await poll(async () => (await thread(P_GROUP_OWN))?.locked === true), 'and locks it')

  const hookStubUrl = `${peer.base}/threads/${P_HOOK_STUB}`
  eq(await asGroup(activity('Create', peer.groupUrl, noteIn(peer.groupUrl, hookStubUrl, 'Build 42 passed', { 'harmony:author': hook }))), 202,
    'the Group\'s webhook message naming a post the copy lacks is acknowledged (202)')
  const hookStub = await thread(P_HOOK_STUB)
  eq(same(hookStub && [hookStub.federation_status, hookStub.created_by, hookStub.message_count], ['stub', null, 1]), true,
    'a stub post with no creator opens for it')
  eq(same(await texts(P_HOOK_STUB), ['Build 42 passed']), true, 'holding the message')
  eq(await outsidePosts(), 0, 'and the forum copy still holds no message outside a post')

  // fx_bob's post: the Group's Update is applied and nothing is sent back.
  await db.from('messages').delete().eq('id', P_BOB_NOTICE)
  const notice = await db.from('messages').insert({
    id: P_BOB_NOTICE, channel_id: P_FORUM, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', actor_id: ids.bob, thread_id: P_BOB_POST, thread_name: 'Bob asks', standalone: true },
  })
  assert(!notice.error, 'fx_bob\'s post notice', notice.error?.message)
  await tap.sync()
  const bobPost = await db.from('threads').insert({
    id: P_BOB_POST, channel_id: P_FORUM, parent_message_id: P_BOB_NOTICE, name: 'Bob asks', created_by: ids.bob, applied_tags: [P_TAG],
  })
  assert(!bobPost.error, 'fx_bob opens a post in the copy', bobPost.error?.message)
  assert(await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'create' && j.data?.thread_id === P_BOB_POST),
    'which queues its Create for the host')
  eq(await asGroup(activity('Update', peer.groupUrl, {
    type: 'ChatThread', id: `https://${instanceDomain}/threads/${P_BOB_POST}`, name: 'Bob asks (moved by a moderator)',
    attributedTo: bobUrl, archived: false, locked: true, 'harmony:pinned': true, 'harmony:appliedTags': [P_TAG],
  })) < 300, true, 'the Group\'s Update of fx_bob\'s post, a moderator\'s change on the host, is taken')
  const moved = await poll(async () => ((await thread(P_BOB_POST))?.locked === true ? thread(P_BOB_POST) : null))
  eq(same(moved && [moved.name, moved.locked, moved.pinned], ['Bob asks (moved by a moderator)', true, true]), true,
    'and applied: renamed, locked, pinned')
  eq(await tap.take((j) => j.name === 'federate-thread' && j.data?.thread_id === P_BOB_POST, 2000), null,
    'and queues no Update back to the host')

  // A copy grants no Manage Threads; a caller's change of someone else's post leaves signed by the caller.
  await db.from('channel_permission_overrides').insert(
    { channel_id: P_FORUM, target_type: 'user', user_id: ids.bob, allow_permissions: VIEW + SEND + MANAGE_THREADS, deny_permissions: 0 })
  const bob = ctx.asUser(ids.bobAuth)
  const pin = await bob.rpc('set_forum_post_pinned', { p_thread_id: P_READ, p_pinned: true })
  assert(pin.error, 'fx_bob, a member of the copy, pins nobody\'s post there, whatever an override says', JSON.stringify(pin.data))
  eq((await thread(P_READ))?.pinned, false, 'the peer user\'s post stays unpinned')
  eq(await tap.take((j) => j.name === 'federate-thread' && j.data?.thread_id === P_READ, 1500), null, 'and nothing is queued')

  const n = peer.captured.length
  await handleThreadJob({ type: 'update', thread_id: P_READ, channel_id: P_FORUM, server_id: ids.remoteRef, actor: ids.bob })
  const sent = await poll(() => peer.captured.slice(n).find((x) => x.url === `/servers/${ids.remoteRef}/inbox`
    && json(x).type === 'Update' && json(x).object?.id === readUrl))
  assert(sent, 'an update job naming fx_bob as its actor reaches the peer\'s Group inbox')
  if (sent) {
    const body = json(sent)
    eq(body.actor, bobUrl, 'as fx_bob\'s Update')
    eq(body.object?.attributedTo, peer.actorUrl, 'of the peer user\'s post')
    eq(await strictReceiverRefusal(sent, localUrl, instanceDomain), null, 'signed with fx_bob\'s key')
  }
  const quiet = peer.captured.length
  await handleThreadJob({ type: 'update', thread_id: P_READ, channel_id: P_FORUM, server_id: ids.remoteRef })
  await sleep(300)
  eq(peer.captured.slice(quiet).filter((x) => json(x).object?.id === readUrl).length, 0,
    'an update job naming nobody sends nothing for a post another instance opened')
}
