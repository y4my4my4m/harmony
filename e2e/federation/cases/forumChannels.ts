// Forum channels across instances (federation-backend/src/activitypub/forumFederation.ts,
// migration 20261203100001), both directions.
//
// Hosted here (the private server; the peer's user B and a member of a third instance C are
// accepted members):
//   - the Group document and the channel document describe the forum as a text channel with
//     harmony:forum: settings, and the tags in position order with their moderated flag; so does
//     the channel's Update, which a change of tags or settings queues;
//   - B opens a post through the server's inbox: title, a tag, no parent; a moderated tag is
//     refused; the post opens with the starter, B's first message in it, taken with SEND_MESSAGES
//     alone;
//   - the post's relay job sends C the Group's Create of B's ChatThread, under B's id, tags
//     included, and sends B nothing;
//   - B's Update renames the post; its lock, pin and moderated tag are not taken;
//   - a moderator here pins and locks it: B and C receive the Group's Update; B's next reply is
//     refused.
//
// Hosted by the peer (its Group; fx_bob a member of the copy):
//   - the Group's Add of a channel with harmony:forum makes a forum copy (type 15, settings, tags
//     under the peer's ids); its Update removes and renames tags; a sync takes the same; an Add
//     without the property (a host without forums) makes a text channel;
//   - the peer's user opens a post with a tag and a pin, which the copy takes as sent; the
//     Group's Update locks it and moves its tags;
//   - the Group relays a post a third instance's member opened: stored for that member, with its
//     tags;
//   - fx_bob's post here reaches the peer's Group inbox with harmony:appliedTags.
//
// The BullMQ worker is not part of this harness: the job handlers are called as the worker would.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { JobTap } from './outboundFederation.ts'
import { deliver, strictReceiverRefusal } from './groupActor.ts'
import { Instance } from './groupRelay.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }

// Fixed so a failure names a row.
const F = 'fed00417-0000-0000-0000-000000000001'
const TAG_Q = 'fed00417-0000-0000-0000-0000000000a1'
const TAG_S = 'fed00417-0000-0000-0000-0000000000a2'
const POST = 'fed00417-0000-0000-0000-0000000000b1'
const POST_MOD = 'fed00417-0000-0000-0000-0000000000b2'
const C_MEMBER = 'fed00417-0000-0000-0000-0000000000c1'
const P_FORUM = 'fed00417-0000-0000-0000-000000000011'
const P_TEXT = 'fed00417-0000-0000-0000-000000000012'
const P_TAG_A = 'fed00417-0000-0000-0000-0000000000d1'
const P_TAG_B = 'fed00417-0000-0000-0000-0000000000d2'
const P_TAG_C = 'fed00417-0000-0000-0000-0000000000d3'
const P_POST = 'fed00417-0000-0000-0000-0000000000e1'
const P_RELAYED = 'fed00417-0000-0000-0000-0000000000e2'
const P_BOB_POST = 'fed00417-0000-0000-0000-0000000000e3'
const P_BOB_NOTICE = 'fed00417-0000-0000-0000-0000000000e4'
const THIRD = 'fed00417-0000-0000-0000-0000000000f1'
const THIRD_ACTOR = 'https://third.hmfed.test/users/fx_third'

// VIEW_CHANNEL, SEND_MESSAGES, SEND_MESSAGES_IN_THREADS: bits 1, 12, 13.
const MEMBER_BITS = 2 + 4096 + 8192

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface ForumChannelsContext {
  db: SupabaseClient
  peer: {
    base: string
    actorUrl: string
    groupUrl: string
    key: { privateKey: string }
    groupKey: { privateKey: string }
    captured: Captured[]
    extraGroupFields: Record<string, unknown>
    channelUrl: (id: string) => string
  }
  localUrl: string
  instanceDomain: string
  backendRoot: string
  ids: { alice: string; bob: string; remote: string; hostedServer: string; remoteRef: string; remoteChannel: string }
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

const json = (c: Captured) => JSON.parse(c.raw.toString('utf-8'))

export async function caseForumChannels(ctx: ForumChannelsContext): Promise<void> {
  console.log('\nForum channels -> posts, tags and pins cross as threads of a text channel')
  const backend = (p: string): Promise<any> => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
  const c = new Instance(['fx_forum_c'])
  await c.start(new URL(ctx.peer.base).hostname)
  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  const { db, ids } = ctx
  try {
    await hostedHere(ctx, backend, c, tap)
    await hostedByPeer(ctx, backend, tap)
  } finally {
    ctx.peer.extraGroupFields = {}
    tap.close()
    await db.from('threads').delete().in('id', [POST, POST_MOD, P_POST, P_RELAYED, P_BOB_POST])
    await db.from('messages').delete().in('channel_id', [F, P_FORUM, P_TEXT])
    await db.from('channels').delete().in('id', [F, P_FORUM, P_TEXT])
    await db.from('user_servers').delete().in('user_id', [C_MEMBER, THIRD])
    await db.from('user_servers').delete().eq('server_id', ids.remoteRef).eq('user_id', ids.remote)
    await db.from('profiles').delete().in('id', [C_MEMBER, THIRD])
    await db.from('federated_instances').delete().eq('domain', c.host)
    forgetInstanceSoftware(c.host)
    await c.stop()
  }
}

async function hostedHere(
  ctx: ForumChannelsContext,
  backend: (p: string) => Promise<any>,
  c: Instance,
  tap: JobTap,
): Promise<void> {
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const forumUrl = `${group}/channels/${F}`
  const inbox = `${localUrl}/servers/${ids.hostedServer}/inbox`
  const asMember = (activity: Record<string, unknown>) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(activity),
    peer.key.privateKey, `${peer.actorUrl}#main-key`)
  const signedGet = (url: string) => ctx.get(url, ctx.signedGetHeaders(url, peer.key.privateKey, `${peer.actorUrl}#main-key`))
  const thread = async (id: string) => (await db.from('threads')
    .select('id, name, created_by, applied_tags, pinned, locked, message_count, ap_id').eq('id', id).maybeSingle()).data
  const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')
  const { handleChannelCrudJob } = await backend('queue/handlers/serverStructureHandler.ts')
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')

  const fed = await db.from('servers').update({ federation_enabled: true }).eq('id', ids.hostedServer)
  assert(!fed.error, 'federate the hosted server', fed.error?.message)
  await db.from('profiles').delete().eq('id', C_MEMBER)
  const seeded = await db.from('profiles').insert({
    id: C_MEMBER, username: 'fx_forum_c', display_name: 'fx_forum_c', domain: c.host, is_local: false,
    federated_id: c.actor('fx_forum_c'), inbox_url: `${c.actor('fx_forum_c')}/inbox`, shared_inbox_url: `${c.base}/inbox`,
  })
  assert(!seeded.error, 'seed a member on instance C', seeded.error?.message)
  const joined = await db.from('user_servers').insert(
    { server_id: ids.hostedServer, user_id: C_MEMBER, status: 'accepted', member_instance: c.host })
  assert(!joined.error, 'who is an accepted member of the hosted server', joined.error?.message)
  await db.from('federated_instances').upsert({ domain: c.host, software: 'harmony' }, { onConflict: 'domain' })
  forgetInstanceSoftware(c.host)

  await db.from('channels').delete().eq('id', F)
  const forum = await db.from('channels').insert({ id: F, server_id: ids.hostedServer, name: 'help', type: 15, description: 'Be kind.' })
  assert(!forum.error, 'seed a forum channel', forum.error?.message)
  const settings = await db.from('forum_settings').update({ default_sort: 'creation', default_layout: 'gallery', default_reaction_emoji: '👍' })
    .eq('channel_id', F)
  assert(!settings.error, 'set its sort, layout and default reaction', settings.error?.message)
  // A bulk insert sends every key of every row: an absent key is NULL, not the default.
  const tags = await db.from('forum_tags').insert([
    { id: TAG_S, channel_id: F, name: 'solved', moderated: true, emoji: null, position: 1 },
    { id: TAG_Q, channel_id: F, name: 'question', moderated: false, emoji: '❓', position: 0 },
  ])
  assert(!tags.error, 'seed a tag and a moderated tag', tags.error?.message)
  const perms = await db.from('channel_permission_overrides').insert({
    channel_id: F, target_type: 'user', user_id: ids.remote, allow_permissions: MEMBER_BITS, deny_permissions: 0,
  })
  assert(!perms.error, 'B may post and reply in the forum', perms.error?.message)

  // Documents.
  const doc = await signedGet(`${localUrl}/servers/${ids.hostedServer}`)
  const entry = (doc.json?.['harmony:channels'] ?? []).find((x: any) => x.localId === F)
  eq(entry?.type, 'harmony:TextChannel', 'the Group document lists the forum as a text channel')
  eq(entry?.channelType, 'text', 'of channelType text')
  const described = entry?.['harmony:forum']
  eq(JSON.stringify(described && { sort: described.sort, layout: described.layout, requireTag: described.requireTag, defaultReaction: described.defaultReaction }),
    JSON.stringify({ sort: 'creation', layout: 'gallery', requireTag: false, defaultReaction: { emoji: '👍' } }),
    'with harmony:forum naming its sort, layout and default reaction')
  eq(JSON.stringify(described?.tags), JSON.stringify([
    { id: TAG_Q, name: 'question', moderated: false, emoji: '❓' },
    { id: TAG_S, name: 'solved', moderated: true },
  ]), 'and its tags in position order')
  const general = (doc.json?.['harmony:channels'] ?? []).find((x: any) => x.localId !== F && x.channelType === 'text')
  assert(general && !('harmony:forum' in general), 'a text channel carries no harmony:forum')
  const channelDoc = await signedGet(`${localUrl}/servers/${ids.hostedServer}/channels/${F}`)
  eq(channelDoc.json?.['harmony:forum']?.tags?.length, 2, 'the channel document carries the forum too')

  let n = peer.captured.length
  await handleChannelCrudJob({ type: 'update', channel_id: F, server_id: ids.hostedServer })
  const update = await poll(() => peer.captured.slice(n).map(json).find((a) => a.type === 'Update' && a.object?.id === forumUrl))
  eq(update?.object?.type, 'harmony:TextChannel', 'the forum\'s Update names a text channel')
  eq(update?.object?.['harmony:forum']?.tags?.length, 2, 'carrying harmony:forum')

  // B opens a post.
  const postUrl = `${peer.base}/threads/${POST}`
  const create = (id: string, extra: Record<string, unknown> = {}) => asMember({
    '@context': [AS, HARMONY], id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`, type: 'Create', actor: peer.actorUrl,
    published: new Date().toISOString(),
    object: {
      type: 'ChatThread', id, name: 'How do I export?', context: forumUrl, attributedTo: peer.actorUrl,
      published: new Date().toISOString(), 'harmony:standalone': true, 'harmony:serverId': ids.hostedServer,
      messageCount: 4, ...extra,
    },
  })
  eq(await create(`${peer.base}/threads/${POST_MOD}`, { 'harmony:appliedTags': [TAG_S] }), 202, 'a post with a moderated tag is acknowledged (202)')
  eq(await thread(POST_MOD), null, 'and not stored: only MANAGE_THREADS applies it')

  await tap.sync()
  eq(await create(postUrl, { 'harmony:appliedTags': [TAG_Q] }), 202, 'B\'s post is taken by the server inbox (202)')
  eq(await thread(POST), null, 'and opens with its first message, not before')

  const note = (text: string) => ({
    '@context': AS, id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`, type: 'Create', actor: peer.actorUrl,
    object: {
      type: 'Note', id: `${peer.base}/messages/${crypto.randomUUID()}`, attributedTo: peer.actorUrl, content: `<p>${text}</p>`,
      context: forumUrl, 'harmony:serverId': ids.hostedServer, 'harmony:threadId': postUrl,
      'harmony:rawContent': [{ type: 'text', text }],
    },
  })
  const replies = async () => ((await db.from('messages').select('content').eq('thread_id', POST)).data ?? [])
    .map((m: any) => m.content?.[0]?.text)
  // The starter needs SEND_MESSAGES alone.
  await db.from('channel_permission_overrides').update({ allow_permissions: 2 + 4096, deny_permissions: 8192 })
    .eq('channel_id', F).eq('user_id', ids.remote)
  eq(await asMember(note('Where is the export button?')), 202, 'B\'s first message in the post is acknowledged (202)')
  eq(JSON.stringify(await replies()), JSON.stringify(['Where is the export button?']), 'and stored with SEND_MESSAGES alone')
  const stored = await thread(POST)
  eq(JSON.stringify(stored && [stored.name, stored.created_by, stored.applied_tags, stored.pinned, stored.locked, stored.message_count]),
    JSON.stringify(['How do I export?', ids.remote, [TAG_Q], false, false, 1]),
    'the post is stored with its title, tag and creator, counting none of the sender\'s messages')
  eq(await asMember(note('a reply without the permission')), 202, 'a second is acknowledged (202)')
  eq((await replies()).length, 1, 'and not stored: a reply needs SEND_MESSAGES_IN_THREADS')
  await db.from('channel_permission_overrides').update({ allow_permissions: MEMBER_BITS, deny_permissions: 0 })
    .eq('channel_id', F).eq('user_id', ids.remote)
  eq((await thread(POST))?.message_count, 1, 'the post counts its starter once')

  // The host relays the post to C, and not back to B.
  const relayJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'create' && j.data?.thread_id === POST)
  eq(relayJob?.data?.relay, true, 'the post queues its relay to the other instances')
  n = peer.captured.length
  const cFrom = c.captured.length
  if (relayJob) await handleThreadJob(relayJob.data)
  const relayed = await poll(() => c.captured.slice(cFrom).find((x) => json(x).type === 'Create' && json(x).object?.id === postUrl))
  assert(relayed, 'C receives the Create of B\'s ChatThread')
  if (relayed) {
    const body = json(relayed)
    eq(body.actor, group, 'from the Group')
    eq(body.object?.attributedTo, peer.actorUrl, 'attributed to B')
    eq(JSON.stringify(body.object?.['harmony:appliedTags']), JSON.stringify([TAG_Q]), 'with its tags')
    eq(await strictReceiverRefusal(relayed, localUrl, instanceDomain), null, 'signed with the Group\'s key')
  }
  await sleep(300)
  assert(!peer.captured.slice(n).some((x) => json(x).type === 'Create' && json(x).object?.id === postUrl),
    'B, which opened it, receives no Create of its own post')

  // B's Update: the rename is taken, the lock, pin and moderated tag are not.
  await tap.sync()
  eq(await asMember({
    '@context': [AS, HARMONY], id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`, type: 'Update', actor: peer.actorUrl,
    object: {
      type: 'ChatThread', id: postUrl, name: 'How do I export a file?', archived: false, locked: true,
      'harmony:pinned': true, 'harmony:appliedTags': [TAG_Q, TAG_S],
    },
  }), 202, 'B\'s Update of the post is acknowledged (202)')
  const renamed = await thread(POST)
  eq(JSON.stringify(renamed && [renamed.name, renamed.locked, renamed.pinned, renamed.applied_tags]),
    JSON.stringify(['How do I export a file?', false, false, [TAG_Q]]),
    'the rename is taken; the lock, pin and moderated tag are not')

  // A moderator here pins, locks and tags the post: the Group tells B and C.
  const mod = await db.from('threads').update({ pinned: true, locked: true, applied_tags: [TAG_Q, TAG_S] }).eq('id', POST)
  assert(!mod.error, 'a moderator pins, locks and tags the post', mod.error?.message)
  const modJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'update' && j.data?.thread_id === POST)
  assert(modJob, 'which queues the post\'s update although its creator is on another instance')
  n = peer.captured.length
  const cBefore = c.captured.length
  if (modJob) await handleThreadJob(modJob.data)
  const toB = await poll(() => peer.captured.slice(n).map(json).find((a) => a.type === 'Update' && a.object?.id === postUrl))
  eq(toB?.actor, group, 'B receives the Group\'s Update')
  eq(JSON.stringify(toB && [toB.object?.locked, toB.object?.['harmony:pinned'], toB.object?.['harmony:appliedTags']]),
    JSON.stringify([true, true, [TAG_Q, TAG_S]]), 'naming the lock, the pin and the tags')
  const toC = await poll(() => c.captured.slice(cBefore).find((x) => json(x).type === 'Update' && json(x).object?.id === postUrl))
  assert(toC, 'and so does C')
  if (toC) eq(await strictReceiverRefusal(toC, localUrl, instanceDomain), null, 'signed with the Group\'s key')

  eq(await asMember(note('reply to a locked post')), 202, 'B\'s reply to the locked post is acknowledged (202)')
  eq((await replies()).length, 1, 'and not stored: a locked post takes MANAGE_THREADS')
}

async function hostedByPeer(ctx: ForumChannelsContext, backend: (p: string) => Promise<any>, tap: JobTap): Promise<void> {
  const { db, peer, localUrl, ids, assert, eq } = ctx
  const { ServerDiscoveryService } = await backend('services/ServerDiscoveryService.ts')
  const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')
  const inbox = `${localUrl}/inbox`
  const forumUrl = peer.channelUrl(P_FORUM)
  const asGroup = (body: unknown) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(body),
    peer.groupKey.privateKey, `${peer.groupUrl}#main-key`)
  const asPeerUser = (body: unknown) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(body),
    peer.key.privateKey, `${peer.actorUrl}#main-key`)
  const activity = (type: string, actor: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    '@context': [AS, HARMONY], id: `${actor}/activities/${crypto.randomUUID()}`, type, actor, published: new Date().toISOString(), object, ...extra,
  })
  const channel = async (id: string) => (await db.from('channels').select('type').eq('id', id).maybeSingle()).data
  const copyTags = async () => ((await db.from('forum_tags').select('id, name, moderated, position').eq('channel_id', P_FORUM)
    .order('position')).data ?? []).map((t: any) => `${t.name}${t.moderated ? '*' : ''}`)
  const settingsOf = async () => (await db.from('forum_settings').select('default_sort, default_layout, require_tag')
    .eq('channel_id', P_FORUM).maybeSingle()).data
  const thread = async (id: string) => (await db.from('threads')
    .select('name, created_by, applied_tags, pinned, locked, ap_id').eq('id', id).maybeSingle()).data
  const settled = (read: () => Promise<unknown>, want: unknown) =>
    poll(async () => (JSON.stringify(await read()) === JSON.stringify(want) ? true : null))

  await db.from('channels').delete().in('id', [P_FORUM, P_TEXT])
  await db.from('user_servers').upsert(
    { server_id: ids.remoteRef, user_id: ids.bob, status: 'accepted', member_instance: ctx.instanceDomain },
    { onConflict: 'server_id,user_id' },
  )
  await db.from('user_servers').upsert(
    { server_id: ids.remoteRef, user_id: ids.remote, status: 'accepted', member_instance: new URL(peer.base).host },
    { onConflict: 'server_id,user_id' },
  )

  const forumObject = (tags: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
    type: 'harmony:TextChannel', id: forumUrl, name: 'peer-help', position: 3, category: null, channelType: 'text',
    'harmony:forum': { sort: 'creation', layout: 'gallery', requireTag: true, defaultReaction: { emoji: '✅' }, tags },
    ...extra,
  })

  // An older host: no harmony:forum.
  await asGroup(activity('Add', peer.groupUrl, {
    type: 'harmony:TextChannel', id: peer.channelUrl(P_TEXT), name: 'peer-text', position: 4, category: null,
  }, { target: peer.groupUrl }))
  assert(await settled(async () => (await channel(P_TEXT))?.type, 0), 'an Add without harmony:forum makes a text channel')

  // The Group's Add, then Update.
  await asGroup(activity('Add', peer.groupUrl, forumObject([
    { id: P_TAG_A, name: 'bug', moderated: false, emoji: '🐛' },
    { id: P_TAG_B, name: 'solved', moderated: true },
  ]), { target: peer.groupUrl }))
  assert(await settled(async () => (await channel(P_FORUM))?.type, 15), 'the Group\'s Add with harmony:forum makes a forum')
  eq(JSON.stringify(await settingsOf()), JSON.stringify({ default_sort: 'creation', default_layout: 'gallery', require_tag: true }),
    'with the forum\'s settings')
  eq(JSON.stringify(await copyTags()), JSON.stringify(['bug', 'solved*']), 'and its tags, moderated marked')
  eq((await db.from('forum_tags').select('id').eq('id', P_TAG_A).maybeSingle()).data?.id, P_TAG_A, 'under the host\'s tag ids')

  await asGroup(activity('Update', peer.groupUrl, forumObject([
    { id: P_TAG_B, name: 'resolved', moderated: true },
    { id: P_TAG_C, name: 'idea', moderated: false },
  ])))
  assert(await settled(copyTags, ['resolved*', 'idea']), 'the Group\'s Update renames, adds and removes tags', await copyTags())

  peer.extraGroupFields = {
    'harmony:channels': [
      { id: peer.channelUrl(ids.remoteChannel), localId: ids.remoteChannel, name: 'peer-general', type: 'harmony:TextChannel', channelType: 'text', order: 0 },
      { ...forumObject([{ id: P_TAG_A, name: 'bug', moderated: false }, { id: P_TAG_C, name: 'idea', moderated: false }]), localId: P_FORUM, order: 3 },
    ],
  }
  await ServerDiscoveryService.syncRemoteServer(ids.remoteRef, { asUserId: ids.bob })
  peer.extraGroupFields = {}
  eq((await channel(P_FORUM))?.type, 15, 'a sync keeps the forum')
  eq(JSON.stringify(await copyTags()), JSON.stringify(['bug', 'idea']), 'and takes its tags')

  // The peer's user opens a post: the copy takes it as its host sent it.
  const postUrl = `${peer.base}/threads/${P_POST}`
  eq(await asPeerUser(activity('Create', peer.actorUrl, {
    type: 'ChatThread', id: postUrl, name: 'Crash on start', context: forumUrl, attributedTo: peer.actorUrl,
    'harmony:standalone': true, 'harmony:appliedTags': [P_TAG_A], 'harmony:pinned': true,
  })) < 300, true, 'the peer user\'s post is taken')
  const posted = await poll(() => thread(P_POST))
  eq(JSON.stringify(posted && [posted.name, posted.created_by, posted.applied_tags, posted.pinned]),
    JSON.stringify(['Crash on start', ids.remote, [P_TAG_A], true]), 'with its tag and pin')

  await asGroup(activity('Update', peer.groupUrl, {
    type: 'ChatThread', id: postUrl, name: 'Crash on start', archived: false, locked: true,
    'harmony:pinned': false, 'harmony:appliedTags': [P_TAG_C, P_TAG_A],
  }))
  assert(await settled(async () => {
    const t = await thread(P_POST)
    return t && [t.locked, t.pinned, t.applied_tags]
  }, [true, false, [P_TAG_C, P_TAG_A]]), 'the Group\'s Update locks it, unpins it and moves its tags')

  // The Group relays a post a third instance's member opened.
  await db.from('profiles').delete().eq('id', THIRD)
  const third = await db.from('profiles').insert({
    id: THIRD, username: 'fx_third', display_name: 'fx_third', domain: 'third.hmfed.test', is_local: false,
    federated_id: THIRD_ACTOR, inbox_url: `${THIRD_ACTOR}/inbox`, updated_at: new Date().toISOString(),
  })
  assert(!third.error, 'seed a member of a third instance', third.error?.message)
  await db.from('user_servers').insert({ server_id: ids.remoteRef, user_id: THIRD, status: 'accepted', member_instance: 'third.hmfed.test' })
  const relayedUrl = `https://third.hmfed.test/threads/${P_RELAYED}`
  eq(await asGroup(activity('Create', peer.groupUrl, {
    type: 'ChatThread', id: relayedUrl, name: 'Feature request', context: forumUrl, attributedTo: THIRD_ACTOR,
    'harmony:standalone': true, 'harmony:appliedTags': [P_TAG_C],
  })) < 300, true, 'the Group\'s relay of a third instance\'s post is taken')
  const relayed = await poll(() => thread(P_RELAYED))
  eq(JSON.stringify(relayed && [relayed.created_by, relayed.ap_id, relayed.applied_tags]),
    JSON.stringify([THIRD, relayedUrl, [P_TAG_C]]), 'stored for its creator, under its id, with its tags')

  // fx_bob's post here reaches the peer's Group with its tags.
  const notice = await db.from('messages').insert({
    id: P_BOB_NOTICE, channel_id: P_FORUM, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
    metadata: { type: 'thread_created', actor_id: ids.bob, thread_id: P_BOB_POST, thread_name: 'Bob asks', standalone: true },
  })
  assert(!notice.error, 'fx_bob\'s post notice', notice.error?.message)
  await tap.sync()
  const bobPost = await db.from('threads').insert({
    id: P_BOB_POST, channel_id: P_FORUM, parent_message_id: P_BOB_NOTICE, name: 'Bob asks', created_by: ids.bob,
    applied_tags: [P_TAG_A],
  })
  assert(!bobPost.error, 'fx_bob opens a post in the copy', bobPost.error?.message)
  const job = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'create' && j.data?.thread_id === P_BOB_POST)
  assert(job, 'which queues its Create')
  const n = peer.captured.length
  if (job) await handleThreadJob(job.data)
  const sent = await poll(() => peer.captured.slice(n).find((x) => x.url === `/servers/${ids.remoteRef}/inbox`
    && json(x).object?.type === 'ChatThread' && json(x).object?.name === 'Bob asks'))
  assert(sent, 'the peer\'s Group inbox receives fx_bob\'s post')
  if (sent) {
    eq(JSON.stringify(json(sent).object?.['harmony:appliedTags']), JSON.stringify([P_TAG_A]), 'with its tags')
    eq(json(sent).object?.['harmony:standalone'], true, 'as a post with no parent message')
  }
}
