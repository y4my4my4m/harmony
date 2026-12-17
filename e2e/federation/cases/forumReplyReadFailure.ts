// A forum post another member's reply opens on the host when the post cannot be read from its
// id (federation-backend threadStubs.ts admitToPost, settleStub, requireOpenedPost): the post
// opens as its opener's would, so a member without Send Messages opens none.
//
// Hosted here (the private server): fx_remote (C) and fx_dina (D) are accounts of the peer and
// members of a forum where C holds Send Messages and Send Messages in Threads, D Send Messages in
// Threads alone. D's reply reaches the host before the post's own Create, naming a post whose id
// the peer:
//   - answers 503: the inbox answers 503 three times, stores nothing and notifies nobody of the
//     mention in it; C's Create then waits, and D's reply, delivered again, opens the post under
//     C: one message, one notification of each kind, one unread mention;
//   - answers more than 5 s late: the same, also for a second reply of D sent meanwhile;
//   - answers 404, 410, a web page or another document: 202, and D opens nothing.
// A post C's own message opens while its id answers 503 waits, and D's reply to it stays.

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
const PAGE = 'fed00456-0000-0000-0000-0000000000c5'
const OTHER = 'fed00456-0000-0000-0000-0000000000c6'
const OWN = 'fed00456-0000-0000-0000-0000000000c7'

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
  ids: { alice: string; remote: string; hostedServer: string }
}

const same = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected)

export async function caseForumReplyReadFailure(ctx: ForumReplyReadFailureContext): Promise<void> {
  console.log('\nForum reply, post unread -> without Send Messages it opens nothing: 503 on a failed read, 202 when the post is gone')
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
  const reply = (threadId: string, text: string, author = dinaUrl, mentions: unknown[] = []) => activity(author, 'Create', {
    type: 'Note', id: `${peer.base}/messages/${crypto.randomUUID()}`, attributedTo: author, content: `<p>${text}</p>`,
    context: forumUrl, published: new Date().toISOString(), 'harmony:serverId': ids.hostedServer,
    'harmony:threadId': threadUrl(threadId), 'harmony:rawContent': [...mentions, { type: 'text', text }],
  })
  const thread = async (id: string) => (await db.from('threads')
    .select('federation_status, name, created_by, message_count').eq('id', id).maybeSingle()).data
  const messages = async (id: string) => ((await db.from('messages').select('user_id, is_deleted').eq('thread_id', id)).data ?? [])
    .map((m: { user_id: string; is_deleted: boolean | null }) => [m.user_id, m.is_deleted === true])
  /** Posts and messages of the forum, the posts' notices included. */
  const held = async () => [
    (await db.from('threads').select('id').eq('channel_id', FORUM)).data?.length,
    (await db.from('messages').select('id').eq('channel_id', FORUM)).data?.length,
  ]
  let since = ''
  /** Types of the notifications written since `since`, and fx_alice's unread mentions in the forum. */
  const told = async () => [
    ((await db.from('notifications').select('type').gte('created_at', since)).data ?? []).map((n: { type: string }) => n.type).sort(),
    (await db.from('unread_counts').select('unread_mentions').eq('user_id', ids.alice).eq('channel_id', FORUM).maybeSingle()).data?.unread_mentions ?? 0,
  ]

  peer.extraGet = (req, res) => {
    if (req.url === '/users/fx_dina') {
      res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({
        '@context': [AS, 'https://w3id.org/security/v1'], id: dinaUrl, type: 'Person', preferredUsername: 'fx_dina',
        inbox: `${dinaUrl}/inbox`, publicKey: { id: `${dinaUrl}#main-key`, owner: dinaUrl, publicKeyPem: dinaKey.publicKey },
      }))
      return true
    }
    const id = /^\/threads\/([0-9a-f-]{36})$/.exec(req.url ?? '')?.[1]
    if (id === UNAVAILABLE || id === OWN) {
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
    if (id === PAGE) {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Peer</title>')
      return true
    }
    if (id === OTHER) {
      res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({ '@context': AS, type: 'Note', id: threadUrl(OTHER) }))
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
    const owner = await db.from('user_servers').insert({ server_id: ids.hostedServer, user_id: ids.alice, status: 'accepted' })
    assert(!owner.error, 'as fx_alice is', owner.error?.message)
    const perms = await db.from('channel_permission_overrides').insert([
      { channel_id: FORUM, target_type: 'user', user_id: ids.remote, allow_permissions: VIEW + SEND + IN_THREADS, deny_permissions: 0 },
      { channel_id: FORUM, target_type: 'user', user_id: DINA, allow_permissions: VIEW + IN_THREADS, deny_permissions: SEND },
    ])
    assert(!perms.error, 'C holds Send Messages and Send Messages in Threads in the forum; D the latter alone', perms.error?.message)

    since = new Date().toISOString()
    const early = reply(UNAVAILABLE, ' D answers while the post cannot be read', dinaUrl,
      [{ type: 'mention', userId: crypto.randomUUID(), username: 'fx_alice', domain: instanceDomain, isLocal: false }])
    for (const time of ['first', 'second', 'third']) {
      eq(await asD(early), 503, `D's reply naming fx_alice, to a post whose id answers 503, arrives first (${time} delivery): 503`)
    }
    eq(same(await held(), [0, 0]), true, 'and the forum holds no post, message or notice')
    const refused = await told()
    assert(same(refused, [[], 0]), 'nobody is notified, and fx_alice has no unread mention', refused)

    const first = asD(reply(SLOW, 'D answers while the post is slow'))
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    eq(same(await held(), [0, 0]), true, 'nothing is stored while a post whose id answers after 6 s is read')
    eq(await asD(reply(SLOW, 'and once more meanwhile')), 503, 'a second reply of D to it meanwhile: 503')
    eq(await first, 503, 'the read gives up at 5 s: 503 for the first too')
    eq(same(await held(), [0, 0]), true, 'and neither is kept')

    for (const [id, what] of [[MISSING, '404'], [GONE, '410'], [PAGE, 'a web page'], [OTHER, 'another document']] as const) {
      eq(await asD(reply(id, `D answers a post whose id answers ${what}`)), 202, `D's reply to a post whose id answers ${what} (202)`)
      eq(same(await held(), [0, 0]), true, 'opens nothing: D lacks Send Messages')
    }

    const create = (id: string, name: string) => activity(peer.actorUrl, 'Create', {
      type: 'ChatThread', id: threadUrl(id), name, context: forumUrl, attributedTo: peer.actorUrl,
      'harmony:standalone': true, 'harmony:serverId': ids.hostedServer, 'harmony:appliedTags': [],
    })
    eq(await asC(create(UNAVAILABLE, 'Asked by C')), 202, 'C\'s Create of the first post arrives (202)')
    eq(same(await held(), [0, 0]), true, 'and waits for a message')
    eq(await asD(early), 202, 'D\'s reply, delivered again (202)')
    const settled = await thread(UNAVAILABLE)
    assert(same(settled && [settled.federation_status, settled.created_by, settled.name, settled.message_count], ['synced', ids.remote, 'Asked by C', 1]),
      'opens it under C', settled)
    eq(same(await messages(UNAVAILABLE), [[DINA, false]]), true, 'and stays: a reply needs Send Messages in Threads')
    const once = await told()
    assert(same(once, [['mention', 'newcomer_message', 'thread_reply'], 1]),
      'fx_alice is notified once of each kind (mention, newcomer, thread reply), with one unread mention', once)

    eq(await asC(reply(OWN, 'C asks', peer.actorUrl)), 202, 'C\'s message opens a post whose id answers 503 (202)')
    eq(await asD(reply(OWN, 'D answers C')), 202, 'D replies to it (202)')
    const own = await thread(OWN)
    assert(same(own && [own.federation_status, own.created_by, own.message_count], ['stub', null, 2]),
      'the post waits with no creator, holding both', own)
    eq(await asC(create(OWN, 'Asked by C too')), 202, 'its Create arrives (202)')
    const ownSettled = await thread(OWN)
    assert(same(ownSettled && [ownSettled.federation_status, ownSettled.created_by, ownSettled.message_count], ['synced', ids.remote, 2]),
      'and settles it with both', ownSettled)
  } finally {
    peer.extraGet = previousGet
    for (const t of timers) clearTimeout(t)
    await db.from('threads').delete().eq('channel_id', FORUM)
    await db.from('messages').delete().eq('channel_id', FORUM)
    await db.from('channels').delete().eq('id', FORUM)
    await db.from('user_servers').delete().eq('user_id', DINA)
    await db.from('user_servers').delete().eq('user_id', ids.alice).eq('server_id', ids.hostedServer)
    await db.from('profiles').delete().eq('id', DINA)
  }
}
