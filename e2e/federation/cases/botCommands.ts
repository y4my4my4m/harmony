// Bot slash commands across instances (federation-backend botCommands/federationRoutes.ts,
// queue/handlers/botInteractionRemoteHandler.ts).
//
// Hosted here: a bot in the public server's general channel. The peer's user fx_remote, a member,
// is listed /weather, signed as itself, and invokes it naming fx_alice in a USER option: the
// interaction here is fx_remote's, with fx_alice's profile as the option. Its private answer
// reaches the peer's /api/federation/bot-commands/interaction as the server's Group, with the
// reply and a revision; a strict receiver verifies the Group's signature.
//
// Hosted by the peer: fx_bob lists the commands of a channel of his copy of the peer's Group and
// invokes one naming fx_alice; the peer, standing in for the host, receives fx_bob's actor and
// fx_alice's actor URL. The interaction is kept here under the peer's id. The peer's Group sends
// its answer: fx_bob reads it through get_my_bot_interactions and on his user topic. An answer
// signed by a user of the peer changes nothing, and neither does an older revision.

import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { strictReceiverRefusal } from './groupActor.ts'

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface BotCommandsContext {
  db: SupabaseClient
  peer: {
    base: string
    actorUrl: string
    groupUrl: string
    key: { privateKey: string }
    groupKey: { privateKey: string }
    extraPost?: (req: http.IncomingMessage, raw: Buffer, res: http.ServerResponse) => boolean
  }
  localUrl: string
  instanceDomain: string
  backendRoot: string
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  asUser: (authUserId: string) => SupabaseClient
  bearer: (authUserId: string) => string
  userEvents: (db: SupabaseClient, profileId: string, type: string) => Promise<any[]>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: {
    alice: string; bob: string; bobAuth: string; remote: string
    pubServer: string; pubChannel: string; remoteRef: string; remoteChannel: string
  }
}

const BOT = 'fed00200-0000-0000-0000-000000000001'
const PEER_BOT = 'fed00200-0000-0000-0000-000000000002'
const PEER_COMMAND = 'fed00200-0000-0000-0000-000000000003'
const json = (res: http.ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
const parse = (raw: string) => {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export async function caseBotCommands(ctx: BotCommandsContext): Promise<void> {
  console.log('\nBot commands -> members of another instance run a server\'s slash commands through its host')
  const previousPost = ctx.peer.extraPost
  try {
    await hosted(ctx)
    await membered(ctx)
  } finally {
    ctx.peer.extraPost = previousPost
    await ctx.db.from('remote_bot_interactions').delete().eq('server_id', ctx.ids.remoteRef)
    await ctx.db.from('bots').delete().eq('id', BOT)
  }
}

async function hosted(ctx: BotCommandsContext): Promise<void> {
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)

  await db.from('bots').delete().eq('id', BOT)
  const made = await db.from('bots').insert({ id: BOT, username: 'fx_weather', display_name: 'Weather', owner_id: ids.alice, is_active: true })
  assert(!made.error, 'a bot of fx_alice', made.error?.message)
  await db.from('bot_server_permissions').insert({ bot_id: BOT, server_id: ids.pubServer, installed_by: ids.alice, is_active: true, send_messages: true })
  await db.from('bot_presence').upsert({ bot_id: BOT, status: 'online', last_heartbeat_at: new Date().toISOString() }, { onConflict: 'bot_id' })
  const registered = await db.rpc('bot_commands_replace', {
    p_bot_id: BOT,
    p_commands: [{ name: 'weather', description: 'Forecast', options: [{ type: 6, name: 'who', description: 'Who' }] }],
  })
  assert(!registered.error, 'the bot registers /weather', registered.error?.message)
  const { data: member } = await db.from('user_servers').select('status').eq('server_id', ids.pubServer).eq('user_id', ids.remote).maybeSingle()
  if (!member) {
    await db.from('user_servers').insert({ server_id: ids.pubServer, user_id: ids.remote, status: 'accepted', member_instance: new URL(peer.base).host })
  }

  const channel = `https://${instanceDomain}/servers/${ids.pubServer}/channels/${ids.pubChannel}`
  const signed = async (route: string, payload: Record<string, unknown>, key = peer.key.privateKey, keyId = `${peer.actorUrl}#main-key`) => {
    const url = `${localUrl}/api/federation/bot-commands${route}`
    const body = JSON.stringify(payload)
    const res = await ctx.post(url, { ...ctx.signedHeaders(url, body, key, keyId), 'Content-Type': 'application/json' }, body)
    return { status: res.status, json: parse(res.body) }
  }

  const listed = await signed('/list', { v: 1, actor: peer.actorUrl, channel })
  eq(listed.status, 200, 'the host answers a member of the peer its list (200)')
  eq((listed.json?.commands ?? []).map((c: any) => `${c.bot?.username}/${c.name}`).join(), 'fx_weather/weather', 'with the bot\'s /weather')
  eq((await signed('/list', { v: 1, actor: `${peer.base}/users/fx_stranger`, channel })).status, 403,
    'a body naming another actor than the signer is refused')

  const invoked = await signed('/invoke', {
    v: 1, actor: peer.actorUrl, channel, command: listed.json?.commands?.[0]?.id, path: [],
    options: { who: `https://${instanceDomain}/users/fx_alice` },
  })
  eq(invoked.status, 200, 'the member invokes it (200)')
  const id = invoked.json?.id
  const { data: row } = await db.from('bot_interactions').select('user_id, data').eq('id', id ?? '').maybeSingle()
  eq(row?.user_id, ids.remote, 'the interaction is fx_remote\'s')
  eq(row?.data?.options?.[0]?.value, ids.alice, 'naming fx_alice\'s profile as the USER option')

  const sent: Captured[] = []
  peer.extraPost = (req, raw, res) => {
    if (req.url !== '/api/federation/bot-commands/interaction') return false
    sent.push({ method: 'POST', url: req.url, headers: req.headers as Record<string, string>, raw })
    json(res, 202, {})
    return true
  }
  const ack = await db.rpc('bot_interaction_ack', {
    p_bot_id: BOT, p_id: id, p_defer: false, p_ephemeral: true, p_reply: { content: [{ type: 'text', text: 'Sunny' }] },
  })
  assert(!ack.error, 'the bot answers privately', ack.error?.message)
  const { handleBotInteractionRemoteJob } = await backend('queue/handlers/botInteractionRemoteHandler.ts')
  await handleBotInteractionRemoteJob({ id })
  eq(sent.length, 1, 'the answer reaches the peer\'s /api/federation/bot-commands/interaction')
  const update = sent[0] ? JSON.parse(sent[0].raw.toString('utf-8')) : null
  eq([update?.interaction?.status, update?.interaction?.ephemeral, update?.interaction?.replies?.[0]?.content?.[0]?.text].join(' '),
    'responded true Sunny', 'with the private reply')
  assert(Number(update?.interaction?.revision) >= 1, 'and its revision', update?.interaction?.revision)
  const refusal = sent[0] ? await strictReceiverRefusal(sent[0], localUrl, instanceDomain) : 'nothing sent'
  assert(refusal === null, 'signed by the server\'s Group, as a strict receiver checks', refusal)
}

async function membered(ctx: BotCommandsContext): Promise<void> {
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const peerHost = new URL(peer.base).host
  const now = new Date().toISOString()
  await db.from('federated_instances').upsert({
    domain: peerHost, software: 'harmony', version: '1.9.10',
    metadata: { software_source: 'nodeinfo', nodeinfo_read_at: now, software_checked_at: now },
  }, { onConflict: 'domain' })

  const iid = crypto.randomUUID()
  const received: Array<{ route: string; body: any; keyId: string }> = []
  peer.extraPost = (req, raw, res) => {
    const route = req.url?.match(/^\/api\/federation\/bot-commands\/(list|invoke)$/)?.[1]
    if (!route) return false
    const body = parse(raw.toString('utf-8'))
    const keyId = /keyId="([^"]+)"/.exec(String(req.headers.signature ?? ''))?.[1] ?? ''
    received.push({ route, body, keyId })
    if (route === 'list') {
      json(res, 200, {
        v: 1,
        commands: [{
          id: PEER_COMMAND, name: 'roll', description: 'Roll', options: [{ type: 6, name: 'who', description: 'Who' }],
          bot: { id: PEER_BOT, username: 'dice', display_name: 'Dice', avatar_url: null },
        }],
      })
    } else {
      json(res, 200, { v: 1, id: iid, respondInMs: 5000, expiresInMs: 900000 })
    }
    return true
  }

  const asBob = { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.bearer(ids.bobAuth)}` }
  const call = async (route: string, payload: unknown) => {
    const res = await ctx.post(`${localUrl}/api/federation/bot-commands/remote${route}`, asBob, JSON.stringify(payload))
    return { status: res.status, json: parse(res.body) }
  }

  const listed = await call('/list', { channel: ids.remoteChannel })
  eq(listed.status, 200, 'fx_bob lists the commands of a channel of his copy (200)')
  eq((listed.json?.commands ?? []).map((c: any) => `${c.bot?.username}/${c.name}`).join(), 'dice/roll', 'as the host answers them')
  eq(received[0]?.body?.actor, `https://${instanceDomain}/users/fx_bob`, 'the host is asked for fx_bob')
  assert(received[0]?.keyId === `https://${instanceDomain}/users/fx_bob#main-key`, 'signed with fx_bob\'s key', received[0]?.keyId)
  eq(received[0]?.body?.channel, `${peer.groupUrl}/channels/${ids.remoteChannel}`, 'naming the channel under the peer\'s Group')

  const invoked = await call('/invoke', { channel: ids.remoteChannel, command: PEER_COMMAND, path: [], options: { who: ids.alice } })
  eq(invoked.status, 200, 'fx_bob invokes it (200)')
  eq(invoked.json?.id, iid, 'under the host\'s interaction id')
  eq(received.at(-1)?.body?.options?.who, `https://${instanceDomain}/users/fx_alice`, 'the USER option leaves as fx_alice\'s actor URL')
  const { data: mirror } = await db.from('remote_bot_interactions').select('user_id, bot, command_name, status').eq('id', iid).maybeSingle()
  eq([mirror?.user_id, mirror?.bot?.username, mirror?.command_name, mirror?.status].join(' '), `${ids.bob} dice roll pending`,
    'the interaction is kept here for fx_bob')

  const update = (revision: number, text: string, actor = peer.groupUrl) => JSON.stringify({
    v: 1,
    actor,
    interaction: {
      id: iid, status: 'responded', error: null, ephemeral: true, revision,
      replies: [{ id: crypto.randomUUID(), content: [{ type: 'text', text }], created_at: new Date().toISOString() }],
    },
  })
  const deliver = (body: string, key: string, keyId: string) => {
    const url = `${localUrl}/api/federation/bot-commands/interaction`
    return ctx.post(url, { ...ctx.signedHeaders(url, body, key, keyId), 'Content-Type': 'application/activity+json' }, body)
  }

  eq((await deliver(update(1, 'forged', peer.actorUrl), peer.key.privateKey, `${peer.actorUrl}#main-key`)).status, 403,
    'an answer signed by a user of the peer is refused')
  eq((await deliver(update(2, 'Rolled 4'), peer.groupKey.privateKey, `${peer.groupUrl}#main-key`)).status, 202,
    'the peer\'s Group sends the answer (202)')
  eq((await deliver(update(1, 'older'), peer.groupKey.privateKey, `${peer.groupUrl}#main-key`)).status, 202,
    'an older revision is taken without effect')

  const mine = await ctx.asUser(ids.bobAuth).rpc('get_my_bot_interactions', { p_ids: [iid] })
  const got = (mine.data as any[] | null)?.[0]
  eq([got?.status, got?.bot?.username, got?.replies?.[0]?.content?.[0]?.text].join(' '), 'responded dice Rolled 4',
    'fx_bob reads the answer with the bot through get_my_bot_interactions')
  const pushes = await ctx.userEvents(db, ids.bob, 'bot_interaction:update')
  assert(pushes.some((p) => p.id === iid && p.status === 'responded' && p.bot?.username === 'dice'),
    'and on his user topic', pushes.slice(-2))
}
