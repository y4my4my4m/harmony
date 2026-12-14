// A forum post another member's reply opens on the host before the post's own first message
// (federation-backend threadStubs.ts settleStub, heldThreadCreate, readPost).
//
// Hosted here (the private server): fx_remote (C) and fx_dana (D) are accounts of the peer and
// members, in two forums, one requiring a tag. In the plain forum C holds Send Messages alone and
// D Send Messages in Threads alone; in the other both hold both. D's reply reaches the host
// before C's first message:
//   - plain forum, C's Create waiting: D's reply is taken and the post settles under C's Create,
//     found by the post's id; C's first message joins it with Send Messages alone;
//   - tag-required forum, the post served at its id on the peer: it settles under that document,
//     C its creator, with C's tag;
//   - tag-required forum, nothing had: the post waits with no creator; D's Delete of it is refused;
//     C's Create settles it under C;
//   - tag-required forum, D now holding Send Messages alone: its reply to an unsettled post is
//     taken, and deleted once C's Create settles the post: a reply needs Send Messages in Threads.
//     The post, emptied, goes as any thread emptied by a deletion (20261106200001), and C's
//     first message opens it again under C's Create.
// In each, C's first message then joins the post. C's Delete of a post holding D's reply is
// refused, as is its Delete of its own post while locked; unlocked, its own post goes.

import crypto from 'node:crypto'
import type http from 'node:http'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }

// Fixed so a failure names a row.
const PLAIN = 'fed00445-0000-0000-0000-0000000000f1'
const TAGGED = 'fed00445-0000-0000-0000-0000000000f2'
const TAG = 'fed00445-0000-0000-0000-0000000000a1'
const DANA = 'fed00445-0000-0000-0000-0000000000d1'
const HELD = 'fed00445-0000-0000-0000-0000000000c1'
const SERVED = 'fed00445-0000-0000-0000-0000000000c2'
const WAITING = 'fed00445-0000-0000-0000-0000000000c3'
const REMOVED = 'fed00445-0000-0000-0000-0000000000c4'

// Bits of permission_bit_names(): VIEW_CHANNEL 1, SEND_MESSAGES 12, SEND_MESSAGES_IN_THREADS 13.
const VIEW = 2
const SEND = 4096
const IN_THREADS = 8192

function rsaKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

export interface ForumReplyFirstContext {
  db: SupabaseClient
  peer: {
    base: string
    actorUrl: string
    key: { privateKey: string }
    extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean
  }
  localUrl: string
  instanceDomain: string
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { remote: string; hostedServer: string }
}

const same = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected)

export async function caseForumReplyFirst(ctx: ForumReplyFirstContext): Promise<void> {
  console.log('\nForum reply first -> a post another member\'s reply opens settles under its own creator')
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const peerHost = new URL(peer.base).host
  const danaUrl = `${peer.base}/users/fx_dana`
  const danaKey = rsaKeyPair()
  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const inbox = `${localUrl}/servers/${ids.hostedServer}/inbox`
  const served = new Map<string, Record<string, unknown>>()
  const previousGet = peer.extraGet

  const threadUrl = (id: string) => `${peer.base}/threads/${id}`
  const forumUrl = (id: string) => `${group}/channels/${id}`
  const signAs = (actor: string, privateKey: string, activity: Record<string, unknown>) =>
    deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(activity), privateKey, `${actor}#main-key`)
  const asC = (activity: Record<string, unknown>) => signAs(peer.actorUrl, peer.key.privateKey, activity)
  const asD = (activity: Record<string, unknown>) => signAs(danaUrl, danaKey.privateKey, activity)
  const activity = (actor: string, type: string, object: Record<string, unknown>) => ({
    '@context': [AS, HARMONY], id: `${peer.base}/activities/${crypto.randomUUID()}`, type, actor,
    published: new Date().toISOString(), object,
  })
  const note = (actor: string, forum: string, threadId: string, text: string, published: string) => activity(actor, 'Create', {
    type: 'Note', id: `${peer.base}/messages/${crypto.randomUUID()}`, attributedTo: actor, content: `<p>${text}</p>`,
    context: forumUrl(forum), published, 'harmony:serverId': ids.hostedServer, 'harmony:threadId': threadUrl(threadId),
    'harmony:rawContent': [{ type: 'text', text }],
  })
  const chatThread = (forum: string, id: string, name: string, tags: string[] = []) => ({
    type: 'ChatThread', id: threadUrl(id), name, context: forumUrl(forum), attributedTo: peer.actorUrl,
    'harmony:standalone': true, 'harmony:serverId': ids.hostedServer, 'harmony:appliedTags': tags,
  })
  const thread = async (id: string) => (await db.from('threads')
    .select('federation_status, name, created_by, applied_tags, message_count').eq('id', id).maybeSingle()).data
  const authors = async (id: string) => ((await db.from('messages').select('user_id').eq('thread_id', id)).data ?? [])
    .map((m: { user_id: string }) => m.user_id).sort()
  const both = [DANA, ids.remote].sort()
  // C wrote the first message before D replied; it is delivered after.
  const earlier = () => new Date(Date.now() - 60_000).toISOString()
  const now = () => new Date().toISOString()

  peer.extraGet = (req, res) => {
    if (req.url === '/users/fx_dana') {
      res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({
        '@context': [AS, 'https://w3id.org/security/v1'], id: danaUrl, type: 'Person', preferredUsername: 'fx_dana',
        inbox: `${danaUrl}/inbox`, publicKey: { id: `${danaUrl}#main-key`, owner: danaUrl, publicKeyPem: danaKey.publicKey },
      }))
      return true
    }
    const id = /^\/threads\/([0-9a-f-]{36})$/.exec(req.url ?? '')?.[1]
    if (id && [HELD, SERVED, WAITING, REMOVED].includes(id)) {
      const object = served.get(id)
      if (!object) res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Not found"}')
      else res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({ '@context': [AS, HARMONY], ...object }))
      return true
    }
    return previousGet?.(req, res) ?? false
  }

  try {
    await db.from('channels').delete().in('id', [PLAIN, TAGGED])
    await db.from('profiles').delete().eq('id', DANA)
    const forums = await db.from('channels').insert([
      { id: PLAIN, server_id: ids.hostedServer, name: 'reply-first', type: 15 },
      { id: TAGGED, server_id: ids.hostedServer, name: 'reply-first-tagged', type: 15 },
    ])
    assert(!forums.error, 'seed a forum and a forum that requires a tag', forums.error?.message)
    const tag = await db.from('forum_tags').insert({ id: TAG, channel_id: TAGGED, name: 'question', moderated: false, position: 0 })
    assert(!tag.error, 'with a tag', tag.error?.message)
    const required = await db.from('forum_settings').update({ require_tag: true }).eq('channel_id', TAGGED)
    assert(!required.error, 'which it requires', required.error?.message)
    const dana = await db.from('profiles').insert({
      id: DANA, username: 'fx_dana', display_name: 'Dana', domain: peerHost, federated_id: danaUrl,
      inbox_url: `${danaUrl}/inbox`, is_local: false,
    })
    assert(!dana.error, 'fx_dana is an account of the peer', dana.error?.message)
    const member = await db.from('user_servers').insert({
      server_id: ids.hostedServer, user_id: DANA, status: 'accepted', member_instance: peerHost,
    })
    assert(!member.error, 'and a member of the private server', member.error?.message)
    // @everyone holds both sending bits: an override denies the one a member lacks.
    const allow = (channel: string, user: string, bits: number, deny = 0) => ({
      channel_id: channel, target_type: 'user', user_id: user, allow_permissions: bits, deny_permissions: deny,
    })
    const perms = await db.from('channel_permission_overrides').insert([
      allow(PLAIN, ids.remote, VIEW + SEND, IN_THREADS), allow(PLAIN, DANA, VIEW + IN_THREADS, SEND),
      allow(TAGGED, ids.remote, VIEW + SEND + IN_THREADS), allow(TAGGED, DANA, VIEW + SEND + IN_THREADS),
    ])
    assert(!perms.error, 'C posts and D replies in the plain forum; both do both in the other', perms.error?.message)

    // Plain forum: C's Create waits; D's reply arrives first.
    eq(await asC(activity(peer.actorUrl, 'Create', chatThread(PLAIN, HELD, 'Asked by C'))), 202, 'C\'s Create of a post is taken (202)')
    eq(await thread(HELD), null, 'and opens nothing yet')
    eq(await asD(note(danaUrl, PLAIN, HELD, 'D answers first', now())), 202,
      'D\'s reply naming the post arrives first, D holding Send Messages in Threads alone (202)')
    const held = await thread(HELD)
    eq(same(held && [held.federation_status, held.created_by, held.name, held.message_count], ['synced', ids.remote, 'Asked by C', 1]), true,
      'the post settles under C\'s waiting Create, C its creator', held)
    eq(await asC(note(peer.actorUrl, PLAIN, HELD, 'C asks', earlier())), 202, 'C\'s first message arrives (202)')
    eq(same(await authors(HELD), both), true, 'and joins the post beside D\'s reply, C holding Send Messages alone')
    eq((await thread(HELD))?.created_by, ids.remote, 'C stays its creator')

    // Tag-required forum, the post served at its id.
    served.set(SERVED, chatThread(TAGGED, SERVED, 'Served by C\'s instance', [TAG]))
    eq(await asD(note(danaUrl, TAGGED, SERVED, 'D answers a served post', now())), 202, 'D\'s reply to a post of the tag-required forum arrives first (202)')
    const fromId = await thread(SERVED)
    eq(same(fromId && [fromId.federation_status, fromId.created_by, fromId.name, fromId.applied_tags], ['synced', ids.remote, 'Served by C\'s instance', [TAG]]),
      true, 'the post settles under the ChatThread read from its id, C its creator, with its tag', fromId)
    eq(await asC(note(peer.actorUrl, TAGGED, SERVED, 'C asks', earlier())), 202, 'C\'s first message arrives (202)')
    eq(same(await authors(SERVED), both), true, 'and joins the post')

    // Tag-required forum, nothing had.
    eq(await asD(note(danaUrl, TAGGED, WAITING, 'D answers an unknown post', now())), 202, 'D\'s reply to a post the host cannot read arrives first (202)')
    const waiting = await thread(WAITING)
    eq(same(waiting && [waiting.federation_status, waiting.created_by, waiting.message_count], ['stub', null, 1]), true,
      'the post waits with no creator, holding D\'s reply', waiting)
    eq(await asD(activity(danaUrl, 'Delete', { type: 'ChatThread', id: threadUrl(WAITING), context: forumUrl(TAGGED) })), 202,
      'D\'s Delete of the post is acknowledged (202)')
    eq((await thread(WAITING))?.federation_status, 'stub', 'and refused: D did not open it')
    eq(await asC(activity(peer.actorUrl, 'Create', chatThread(TAGGED, WAITING, 'Asked by C later', [TAG]))), 202, 'C\'s Create arrives (202)')
    const settled = await thread(WAITING)
    eq(same(settled && [settled.federation_status, settled.created_by, settled.name, settled.applied_tags], ['synced', ids.remote, 'Asked by C later', [TAG]]),
      true, 'and settles the post under C, with its tag', settled)
    eq(await asC(note(peer.actorUrl, TAGGED, WAITING, 'C asks', earlier())), 202, 'C\'s first message arrives (202)')
    eq(same(await authors(WAITING), both), true, 'and joins the post')

    // D holding Send Messages alone.
    const narrowed = await db.from('channel_permission_overrides').update({ allow_permissions: VIEW + SEND, deny_permissions: IN_THREADS })
      .eq('channel_id', TAGGED).eq('user_id', DANA)
    assert(!narrowed.error, 'D now holds Send Messages alone in the tag-required forum', narrowed.error?.message)
    eq(await asD(note(danaUrl, TAGGED, REMOVED, 'D answers without Send Messages in Threads', now())), 202,
      'D\'s reply to a post the host cannot read arrives first (202)')
    const repliesOf = async () => ((await db.from('messages').select('user_id, is_deleted').eq('thread_id', REMOVED)).data ?? []) as any[]
    eq(same((await repliesOf()).map((m) => [m.user_id, m.is_deleted === true]), [[DANA, false]]), true,
      'it is taken while the post\'s creator is not known')
    eq(await asC(activity(peer.actorUrl, 'Create', chatThread(TAGGED, REMOVED, 'Asked by C again', [TAG]))), 202, 'C\'s Create arrives (202)')
    eq(same([await thread(REMOVED), await repliesOf()], [null, []]), true,
      'D\'s reply, which needs Send Messages in Threads, is deleted, and the post it alone held goes with it')
    eq(await asC(note(peer.actorUrl, TAGGED, REMOVED, 'C asks', earlier())), 202, 'C\'s first message arrives (202)')
    const reopened = await thread(REMOVED)
    eq(same(reopened && [reopened.federation_status, reopened.created_by, reopened.name], ['synced', ids.remote, 'Asked by C again']), true,
      'and opens the post again under C\'s Create', reopened)
    eq(same(await authors(REMOVED), [ids.remote]), true, 'holding C\'s message alone')

    // C's Deletes, as threads_delete_authorized.
    const deleteAsC = (forum: string, id: string) => deliver(ctx.post, ctx.signedHeaders, `${localUrl}/inbox`,
      JSON.stringify(activity(peer.actorUrl, 'Delete', { type: 'ChatThread', id: threadUrl(id), context: forumUrl(forum) })),
      peer.key.privateKey, `${peer.actorUrl}#main-key`)
    eq(await deleteAsC(PLAIN, HELD), 202, 'C\'s Delete of its post holding D\'s reply is acknowledged (202)')
    eq((await thread(HELD))?.created_by, ids.remote, 'and refused: the post holds another member\'s message')
    const locked = await db.from('threads').update({ locked: true }).eq('id', REMOVED)
    assert(!locked.error, 'a moderator here locks C\'s post holding C\'s message alone', locked.error?.message)
    eq(await deleteAsC(TAGGED, REMOVED), 202, 'C\'s Delete of it is acknowledged (202)')
    eq((await thread(REMOVED))?.created_by, ids.remote, 'and refused while it is locked')
    await db.from('threads').update({ locked: false }).eq('id', REMOVED)
    eq(await deleteAsC(TAGGED, REMOVED), 202, 'unlocked, C\'s Delete is acknowledged (202)')
    eq(await thread(REMOVED), null, 'and the post goes')
  } finally {
    peer.extraGet = previousGet
    await db.from('threads').delete().in('channel_id', [PLAIN, TAGGED])
    await db.from('messages').delete().in('channel_id', [PLAIN, TAGGED])
    await db.from('channels').delete().in('id', [PLAIN, TAGGED])
    await db.from('user_servers').delete().eq('user_id', DANA)
    await db.from('profiles').delete().eq('id', DANA)
  }
}
