// What may settle a forum post another instance's message opens on the host
// (federation-backend ThreadActivityHandler.ts namesChannelUnderGroup, threadStubs.ts settleStub).
//
// Hosted here (the private server): fx_remote (C) and fx_tia (T) are accounts of the peer and
// members. The peer serves the ChatThread at each post's id.
//   - C's message names a thread of T's in a channel of the peer's own server whose name is the
//     forum's: the read ChatThread names no channel of this server, so nothing settles, no post
//     is credited to T and C's message is not kept;
//   - C's reply names T's post whose ChatThread names the forum under this server's Group: the
//     post settles under T, holding C's reply;
//   - in a forum where C holds Send Messages in Threads alone, C's message names a post the peer
//     does not serve: with no ChatThread, the message would open the post as its creator's, and
//     C may not; nothing is kept;
//   - there, C now holding Send Messages without Send Messages in Threads, C's message names T's
//     post the peer serves: it settles under T, C's message, a reply, is refused, and the post,
//     holding nothing, goes with its notice (delete_emptied_thread, 20261106200001).

import crypto from 'node:crypto'
import type http from 'node:http'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }

// Fixed so a failure names a row.
const OPEN = 'fed00451-0000-0000-0000-0000000000f1'
const NARROW = 'fed00451-0000-0000-0000-0000000000f2'
const TIA = 'fed00451-0000-0000-0000-0000000000d1'
const ELSEWHERE = 'fed00451-0000-0000-0000-0000000000c1'
const TIAS_POST = 'fed00451-0000-0000-0000-0000000000c2'
const UNSERVED = 'fed00451-0000-0000-0000-0000000000c3'
const EMPTIED = 'fed00451-0000-0000-0000-0000000000c4'
// The peer's own server and its channel named as the forum.
const PEER_SERVER = 'fed00451-0000-0000-0000-0000000000a1'
const PEER_CHANNEL = 'fed00451-0000-0000-0000-0000000000a2'
const FORUM_NAME = 'help-f2'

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

export interface ForumStubChannelContext {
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

export async function caseForumStubChannel(ctx: ForumStubChannelContext): Promise<void> {
  console.log('\nForum stub channel -> a post settles only under a ChatThread naming its forum under this server')
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const peerHost = new URL(peer.base).host
  const tiaUrl = `${peer.base}/users/fx_tia`
  const tiaKey = rsaKeyPair()
  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const inbox = `${localUrl}/servers/${ids.hostedServer}/inbox`
  const served = new Map<string, Record<string, unknown>>()
  const previousGet = peer.extraGet

  const threadUrl = (id: string) => `${peer.base}/threads/${id}`
  const forumUrl = (id: string) => `${group}/channels/${id}`
  const asC = (activity: Record<string, unknown>) =>
    deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify(activity), peer.key.privateKey, `${peer.actorUrl}#main-key`)
  const note = (forum: string, threadId: string, text: string) => ({
    '@context': [AS, HARMONY], id: `${peer.base}/activities/${crypto.randomUUID()}`, type: 'Create', actor: peer.actorUrl,
    published: new Date().toISOString(),
    object: {
      type: 'Note', id: `${peer.base}/messages/${crypto.randomUUID()}`, attributedTo: peer.actorUrl, content: `<p>${text}</p>`,
      context: forumUrl(forum), published: new Date().toISOString(), 'harmony:serverId': ids.hostedServer,
      'harmony:threadId': threadUrl(threadId), 'harmony:rawContent': [{ type: 'text', text }],
    },
  })
  const chatThread = (id: string, creator: string, where: Record<string, unknown>) => ({
    type: 'ChatThread', id: threadUrl(id), name: `Post ${id.slice(-2)}`, attributedTo: creator, 'harmony:standalone': true, ...where,
  })
  const thread = async (id: string) => (await db.from('threads')
    .select('federation_status, created_by, message_count, channel_id').eq('id', id).maybeSingle()).data
  // The Note id of each text C sent.
  const sentAs = new Map<string, string>()
  const send = (forum: string, threadId: string, text: string) => {
    const activity = note(forum, threadId, text)
    sentAs.set(text, activity.object.id)
    return asC(activity)
  }
  const kept = async (text: string) => ((await db.from('messages').select('id')
    .eq('metadata->>ap_id', sentAs.get(text) ?? '')).data ?? []).length
  const notices = async (id: string) => ((await db.from('messages').select('id').eq('is_system', true)
    .eq('metadata->>thread_id', id)).data ?? []).length

  peer.extraGet = (req, res) => {
    if (req.url === '/users/fx_tia') {
      res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({
        '@context': [AS, 'https://w3id.org/security/v1'], id: tiaUrl, type: 'Person', preferredUsername: 'fx_tia',
        inbox: `${tiaUrl}/inbox`, publicKey: { id: `${tiaUrl}#main-key`, owner: tiaUrl, publicKeyPem: tiaKey.publicKey },
      }))
      return true
    }
    const id = /^\/threads\/([0-9a-f-]{36})$/.exec(req.url ?? '')?.[1]
    if (id && [ELSEWHERE, TIAS_POST, UNSERVED, EMPTIED].includes(id)) {
      const object = served.get(id)
      if (!object) res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Not found"}')
      else res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify({ '@context': [AS, HARMONY], ...object }))
      return true
    }
    return previousGet?.(req, res) ?? false
  }

  try {
    await db.from('channels').delete().in('id', [OPEN, NARROW])
    await db.from('profiles').delete().eq('id', TIA)
    const forums = await db.from('channels').insert([
      { id: OPEN, server_id: ids.hostedServer, name: FORUM_NAME, type: 15 },
      { id: NARROW, server_id: ids.hostedServer, name: `${FORUM_NAME}-narrow`, type: 15 },
    ])
    assert(!forums.error, `seed the forum #${FORUM_NAME} and another`, forums.error?.message)
    const tia = await db.from('profiles').insert({
      id: TIA, username: 'fx_tia', display_name: 'Tia', domain: peerHost, federated_id: tiaUrl,
      inbox_url: `${tiaUrl}/inbox`, is_local: false,
    })
    assert(!tia.error, 'fx_tia is an account of the peer', tia.error?.message)
    const member = await db.from('user_servers').insert({ server_id: ids.hostedServer, user_id: TIA, status: 'accepted', member_instance: peerHost })
    assert(!member.error, 'and a member of the private server', member.error?.message)
    const allow = (channel: string, user: string, bits: number, deny = 0) => ({
      channel_id: channel, target_type: 'user', user_id: user, allow_permissions: bits, deny_permissions: deny,
    })
    const perms = await db.from('channel_permission_overrides').insert([
      allow(OPEN, ids.remote, VIEW + SEND + IN_THREADS), allow(OPEN, TIA, VIEW + SEND + IN_THREADS),
      allow(NARROW, ids.remote, VIEW + IN_THREADS, SEND),
    ])
    assert(!perms.error, `both post and reply in #${FORUM_NAME}; C replies alone in the other`, perms.error?.message)

    // A thread of the peer's own server, in a channel named as the forum.
    served.set(ELSEWHERE, chatThread(ELSEWHERE, tiaUrl, {
      context: `${peer.base}/servers/${PEER_SERVER}/channels/${PEER_CHANNEL}`,
      'harmony:serverId': PEER_SERVER, 'harmony:channelId': PEER_CHANNEL, 'harmony:channelName': FORUM_NAME,
    }))
    eq(await send(OPEN, ELSEWHERE, 'C names a thread elsewhere'), 202, 'C\'s message naming T\'s thread of another server is taken (202)')
    eq(await thread(ELSEWHERE), null, 'no post settles under it')
    eq(((await db.from('threads').select('id').eq('created_by', TIA)).data ?? []).length, 0, 'none is credited to T')
    eq(await kept('C names a thread elsewhere'), 0, 'and C\'s message is not kept')
    eq(await notices(ELSEWHERE), 0, 'nor any notice of it')

    // T's post in the forum.
    served.set(TIAS_POST, chatThread(TIAS_POST, tiaUrl, {
      context: forumUrl(OPEN), 'harmony:serverId': ids.hostedServer, 'harmony:channelId': OPEN, 'harmony:channelName': FORUM_NAME,
    }))
    eq(await send(OPEN, TIAS_POST, 'C replies to T'), 202, 'C\'s reply to T\'s post arrives before T\'s first message (202)')
    const tias = await thread(TIAS_POST)
    assert(same(tias && [tias.federation_status, tias.created_by, tias.channel_id, tias.message_count], ['synced', TIA, OPEN, 1]),
      'the post settles under T in the forum, holding C\'s reply', tias)

    // C holding Send Messages in Threads alone, no ChatThread had.
    eq(await send(NARROW, UNSERVED, 'C opens what never settles'), 202, 'C\'s message naming a post the peer does not serve is taken (202)')
    eq(await thread(UNSERVED), null, 'it opens no post: C lacks Send Messages')
    eq(await kept('C opens what never settles'), 0, 'and is not kept')
    eq(await notices(UNSERVED), 0, 'nor any notice')

    // C holding Send Messages alone there, T both.
    const narrowed = await db.from('channel_permission_overrides').update({ allow_permissions: VIEW + SEND, deny_permissions: IN_THREADS })
      .eq('channel_id', NARROW).eq('user_id', ids.remote)
    assert(!narrowed.error, 'C now holds Send Messages without Send Messages in Threads there', narrowed.error?.message)
    const tiaNarrow = await db.from('channel_permission_overrides').insert(allow(NARROW, TIA, VIEW + SEND + IN_THREADS))
    assert(!tiaNarrow.error, 'and T both', tiaNarrow.error?.message)
    served.set(EMPTIED, chatThread(EMPTIED, tiaUrl, {
      context: forumUrl(NARROW), 'harmony:serverId': ids.hostedServer, 'harmony:channelId': NARROW,
    }))
    eq(await send(NARROW, EMPTIED, 'C replies without Send Messages in Threads'), 202, 'C\'s reply to T\'s post arrives first (202)')
    eq(await thread(EMPTIED), null, 'the post settles under T, C\'s reply is refused, and the post holding nothing goes')
    eq(await kept('C replies without Send Messages in Threads'), 0, 'with the reply')
    eq(await notices(EMPTIED), 0, 'and its notice')
  } finally {
    peer.extraGet = previousGet
    await db.from('threads').delete().in('channel_id', [OPEN, NARROW])
    await db.from('messages').delete().in('channel_id', [OPEN, NARROW])
    await db.from('channels').delete().in('id', [OPEN, NARROW])
    await db.from('user_servers').delete().eq('user_id', TIA)
    await db.from('profiles').delete().eq('id', TIA)
  }
}
