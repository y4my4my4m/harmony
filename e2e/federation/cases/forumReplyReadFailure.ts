// A forum post another member's reply opens on the host when the post cannot be read from its
// id (federation-backend threadStubs.ts settleStub, readPost): only an answer that the post is
// gone (404, 410) applies its opener's Send Messages; a failed read leaves the post waiting.
//
// Hosted here (the private server): fx_remote (C) and fx_dina (D) are accounts of the peer and
// members of a forum where C holds Send Messages and D Send Messages in Threads alone. D's reply
// reaches the host before the post's own Create, naming a post whose id the peer:
//   - answers 503: the reply is taken and the post waits with no creator; C's Create then settles
//     it under C, and D's reply stays;
//   - answers more than 5 s late: the same, the post waiting;
//   - answers 404, and 410: D opens nothing; no post, no message.

import crypto from 'node:crypto'
import type http from 'node:http'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }

// Fixed so a failure names a row.
const FORUM = 'fed00456-0000-0000-0000-0000000000f1'
const DINA = 'fed00456-0000-0000-0000-0000000000d1'
const UNAVAILABLE = 'fed00456-0000-0000-0000-0000000000c1'
const SLOW = 'fed00456-0000-0000-0000-0000000000c2'
const MISSING = 'fed00456-0000-0000-0000-0000000000c3'
const GONE = 'fed00456-0000-0000-0000-0000000000c4'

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

export interface ForumReplyReadFailureContext {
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

export async function caseForumReplyReadFailure(ctx: ForumReplyReadFailureContext): Promise<void> {
  console.log('\nForum reply, post unread -> a failed read of the post refuses nothing; a post gone opens nothing')
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const peerHost = new URL(peer.base).host
  const dinaUrl = `${peer.base}/users/fx_dina`
  const dinaKey = rsaKeyPair()
  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const inbox = `${localUrl}/servers/${ids.hostedServer}/inbox`
  const previousGet = peer.extraGet
  const timers: NodeJS.Timeout[] = []

  const threadUrl = (id: string) => `${peer.base}/threads/${id}`
  const forumUrl = `${group}/channels/${FORUM}`
  const signAs = (actor: string, privateKey: string, activity: Record<string, unknown>) =>
    deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(activity), privateKey, `${actor}#main-key`)
  const asC = (activity: Record<string, unknown>) => signAs(peer.actorUrl, peer.key.privateKey, activity)
  const asD = (activity: Record<string, unknown>) => signAs(dinaUrl, dinaKey.privateKey, activity)
  const activity = (actor: string, type: string, object: Record<string, unknown>) => ({
    '@context': [AS, HARMONY], id: `${peer.base}/activities/${crypto.randomUUID()}`, type, actor,
    published: new Date().toISOString(), object,
  })
  const reply = (threadId: string, text: string) => activity(dinaUrl, 'Create', {
    type: 'Note', id: `${peer.base}/messages/${crypto.randomUUID()}`, attributedTo: dinaUrl, content: `<p>${text}</p>`,
    context: forumUrl, published: new Date().toISOString(), 'harmony:serverId': ids.hostedServer,
    'harmony:threadId': threadUrl(threadId), 'harmony:rawContent': [{ type: 'text', text }],
  })
  const thread = async (id: string) => (await db.from('threads')
    .select('federation_status, name, created_by, message_count').eq('id', id).maybeSingle()).data
  const messages = async (id: string) => ((await db.from('messages').select('user_id, is_deleted').eq('thread_id', id)).data ?? [])
    .map((m: { user_id: string; is_deleted: boolean | null }) => [m.user_id, m.is_deleted === true])

  peer.extraGet = (req, res) => {
    if (req.url === '/users/fx_dina') {
      res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({
        '@context': [AS, 'https://w3id.org/security/v1'], id: dinaUrl, type: 'Person', preferredUsername: 'fx_dina',
        inbox: `${dinaUrl}/inbox`, publicKey: { id: `${dinaUrl}#main-key`, owner: dinaUrl, publicKeyPem: dinaKey.publicKey },
      }))
      return true
    }
    const id = /^\/threads\/([0-9a-f-]{36})$/.exec(req.url ?? '')?.[1]
    if (id === UNAVAILABLE) {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"Unavailable"}')
      return true
    }
    if (id === SLOW) {
      timers.push(setTimeout(() => res.writeHead(404).end(), 6_000))
      return true
    }
    if (id === MISSING || id === GONE) {
      res.writeHead(id === GONE ? 410 : 404, { 'Content-Type': 'application/json' }).end('{"error":"Not found"}')
      return true
    }
    return previousGet?.(req, res) ?? false
  }

  try {
    await db.from('channels').delete().eq('id', FORUM)
    await db.from('profiles').delete().eq('id', DINA)
    const forum = await db.from('channels').insert({ id: FORUM, server_id: ids.hostedServer, name: 'reply-unread', type: 15 })
    assert(!forum.error, 'seed a forum', forum.error?.message)
    const dina = await db.from('profiles').insert({
      id: DINA, username: 'fx_dina', display_name: 'Dina', domain: peerHost, federated_id: dinaUrl,
      inbox_url: `${dinaUrl}/inbox`, is_local: false,
    })
    assert(!dina.error, 'fx_dina is an account of the peer', dina.error?.message)
    const member = await db.from('user_servers').insert({
      server_id: ids.hostedServer, user_id: DINA, status: 'accepted', member_instance: peerHost,
    })
    assert(!member.error, 'and a member of the private server', member.error?.message)
    const perms = await db.from('channel_permission_overrides').insert([
      { channel_id: FORUM, target_type: 'user', user_id: ids.remote, allow_permissions: VIEW + SEND, deny_permissions: 0 },
      { channel_id: FORUM, target_type: 'user', user_id: DINA, allow_permissions: VIEW + IN_THREADS, deny_permissions: SEND },
    ])
    assert(!perms.error, 'C holds Send Messages in the forum; D Send Messages in Threads alone', perms.error?.message)

    eq(await asD(reply(UNAVAILABLE, 'D answers while the post cannot be read')), 202,
      'D\'s reply to a post whose id answers 503 arrives first (202)')
    const waiting = await thread(UNAVAILABLE)
    assert(same(waiting && [waiting.federation_status, waiting.created_by, waiting.message_count], ['stub', null, 1]),
      'the post waits with no creator, holding D\'s reply', waiting)
    eq(same(await messages(UNAVAILABLE), [[DINA, false]]), true, 'which stays')

    eq(await asD(reply(SLOW, 'D answers while the post is slow')), 202, 'D\'s reply to a post whose id answers after 6 s (202)')
    const slow = await thread(SLOW)
    assert(same(slow && [slow.federation_status, slow.created_by, slow.message_count], ['stub', null, 1]),
      'the read gives up at 5 s and the post waits the same', slow)

    eq(await asD(reply(MISSING, 'D answers a post that is not there')), 202, 'D\'s reply to a post whose id answers 404 (202)')
    eq(same([await thread(MISSING), await messages(MISSING)], [null, []]), true, 'opens nothing: D lacks Send Messages')
    eq(await asD(reply(GONE, 'D answers a post that is gone')), 202, 'D\'s reply to a post whose id answers 410 (202)')
    eq(same([await thread(GONE), await messages(GONE)], [null, []]), true, 'opens nothing either')

    eq(await asC(activity(peer.actorUrl, 'Create', {
      type: 'ChatThread', id: threadUrl(UNAVAILABLE), name: 'Asked by C', context: forumUrl, attributedTo: peer.actorUrl,
      'harmony:standalone': true, 'harmony:serverId': ids.hostedServer, 'harmony:appliedTags': [],
    })), 202, 'C\'s Create of the waiting post arrives (202)')
    const settled = await thread(UNAVAILABLE)
    assert(same(settled && [settled.federation_status, settled.created_by, settled.name, settled.message_count], ['synced', ids.remote, 'Asked by C', 1]),
      'and settles it under C', settled)
    eq(same(await messages(UNAVAILABLE), [[DINA, false]]), true, 'D\'s reply stays: a reply needs Send Messages in Threads')
  } finally {
    peer.extraGet = previousGet
    for (const t of timers) clearTimeout(t)
    await db.from('threads').delete().eq('channel_id', FORUM)
    await db.from('messages').delete().eq('channel_id', FORUM)
    await db.from('channels').delete().eq('id', FORUM)
    await db.from('user_servers').delete().eq('user_id', DINA)
    await db.from('profiles').delete().eq('id', DINA)
  }
}
