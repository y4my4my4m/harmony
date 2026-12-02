// Messages no profile wrote (a bot, a channel webhook, a person a bridge relays) as the Group's
// Notes with harmony:author, both directions (migration 20261028400001,
// activitypub/groupAuthor.ts).
//
// Hosted by the peer (its Group, fx_bob a member): this instance is the member's.
//   - the channel collection serves a webhook's and a bridged person's Notes attributedTo the
//     Group; the proxy caches them with no profile and no bot, the author in
//     metadata.remote_author (a bridged person also as discord_user);
//   - the Group's live Create is stored the same way and its Update edits it; the same Note
//     signed by a member is not stored;
//   - a Matrix person, sent as a webhook with bridgeId, is stored as a bridge author under the
//     whole Matrix ID;
//   - a bot's mention of fx_bob by his own host is stored as a mention of him, and notifies him;
//   - a bot's card is kept, reduced as the bot gateway does, its text part written here and its
//     accounts by actor URL as profiles known here; a webhook's card is dropped, its text kept.
//
// Hosted here (the private server, the peer's user an accepted member):
//   - a bot's message is queued; the channel collection serves it attributedTo the Group with
//     the bot's name in harmony:author, never /users/undefined;
//   - its mention of the peer's user leaves under that user's own host: the link, the Mention tag
//     and harmony:rawContent;
//   - the federation job delivers it to the peer's instance as the Group's Create, signed with
//     the key the Group publishes;
//   - a Matrix bridge bot's message (metadata.matrix_user) is served and delivered under the Matrix
//     person's name, as a webhook that Harmony before 1.9.8 takes;
//   - a bot's card names its accounts by actor URL, never by row ids of this instance.
//
// The BullMQ worker is not part of this harness: the job handler is called as the worker would.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { deliver, strictReceiverRefusal } from './groupActor.ts'
import type { SystemEventsContext } from './systemEvents.ts'

const AS = 'https://www.w3.org/ns/activitystreams'

async function poll<T>(find: () => Promise<T | null | undefined>, ms = 5000): Promise<T | null | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got || Date.now() > until) return got
    await new Promise((r) => setTimeout(r, 100))
  }
}

export async function caseGroupAuthored(ctx: SystemEventsContext): Promise<void> {
  console.log('\nBot, webhook and bridged messages -> the Group\'s Notes with harmony:author, stored with no profile')
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const bobUrl = `https://${instanceDomain}/users/fx_bob`
  const peerHost = new URL(peer.groupUrl).origin
  const peerName = new URL(peer.groupUrl).hostname
  const row = async (id: string) => (await db.from('messages')
    .select('id, user_id, bot_id, channel_id, content, metadata').eq('id', id).maybeSingle()).data
  // https only: the receiver drops any other icon (parseGroupAuthor). The harness peer is http.
  const hook = { kind: 'webhook', id: crypto.randomUUID(), name: 'RT Deployer', icon: 'https://media.example/avatars/deployer.png' }
  const groupNote = (id: string, author: Record<string, unknown>, content: string) => ({
    type: 'Note',
    id: `${peerHost}/messages/${id}`,
    attributedTo: peer.groupUrl,
    content,
    context: `${peer.groupUrl}/channels/${ids.remoteChannel}`,
    published: new Date().toISOString(),
    'harmony:author': author,
  })

  // Hosted by the peer: backfill through the proxy.
  const hookNote = crypto.randomUUID()
  const bridgedNote = crypto.randomUUID()
  const matrixNote = crypto.randomUUID()
  const mxid = `@${'s'.repeat(200)}:example.org`
  peer.extraChannelItems = [
    groupNote(hookNote, hook, 'deployed 1.9.0'),
    groupNote(bridgedNote, { kind: 'bridge', id: 'discord:4242', name: 'Dana', source: 'discord' }, 'hi from Discord'),
    groupNote(matrixNote, { kind: 'webhook', id: 'matrix:@cut', name: 'Sam', source: 'matrix', bridgeId: `matrix:${mxid}` }, 'hi from Matrix'),
  ]
  try {
    const res = await ctx.get(`${localUrl}/channels/${ids.remoteChannel}/messages`, {
      Accept: 'application/json', Authorization: `Bearer ${ctx.bearer(ids.bobAuth)}`,
    })
    eq(res.status, 200, 'the member reads the peer\'s channel through the proxy')
    const item = (res.json?.messages ?? []).find((m: any) => m.id === hookNote)
    assert(item, 'the webhook\'s Note is in the page', res.body)
    eq(item?.author ?? null, null, 'served with no profile author')
    eq(item?.metadata?.remote_author?.name, 'RT Deployer', 'named as the webhook')

    const cached = await row(hookNote)
    eq(cached?.user_id ?? null, null, 'the cached row has no profile')
    eq(cached?.bot_id ?? null, null, 'and no bot of this instance')
    const author = cached?.metadata?.remote_author ?? {}
    eq(JSON.stringify([author.kind, author.id, author.name, author.avatar_url]),
      JSON.stringify(['webhook', hook.id, 'RT Deployer', hook.icon]),
      'its author is metadata.remote_author, picture included')
    const bridged = await row(bridgedNote)
    eq(bridged?.metadata?.discord_user?.display_name, 'Dana', 'a bridged person is stored as the bridge stores one')
    eq(bridged?.metadata?.bridge_source, 'discord', 'with its source')
    const matrix = (await row(matrixNote))?.metadata
    eq(JSON.stringify([matrix?.remote_author?.kind, matrix?.remote_author?.id, matrix?.remote_author?.name, matrix?.bridge_source]),
      JSON.stringify(['bridge', `matrix:${mxid}`, 'Sam', 'matrix']), 'a Matrix person is stored as a bridge author under the whole Matrix ID')
  } finally {
    peer.extraChannelItems = []
  }

  // Hosted by the peer: live.
  const inbox = `${localUrl}/inbox`
  const activity = (type: 'Create' | 'Update', id: string, actor: string, content: string) => JSON.stringify({
    '@context': [AS, { harmony: 'https://mony.lol/ns#' }],
    id: `${peer.groupUrl}/activities/${crypto.randomUUID()}`,
    type,
    actor,
    to: [bobUrl],
    object: {
      ...groupNote(id, hook, content),
      attributedTo: actor,
      'harmony:serverId': ids.remoteRef,
      ...(type === 'Update' ? { updated: new Date().toISOString() } : {}),
    },
  })
  const forged = crypto.randomUUID()
  const forgedStatus = await deliver(ctx.post, ctx.signedHeaders, inbox, activity('Create', forged, peer.actorUrl, '<p>posing as a bot</p>'),
    peer.key.privateKey, `${peer.actorUrl}#main-key`)
  assert(forgedStatus < 300, 'the inbox takes a member\'s Note carrying harmony:author', forgedStatus)
  const live = crypto.randomUUID()
  eq(await deliver(ctx.post, ctx.signedHeaders, inbox, activity('Create', live, peer.groupUrl, '<p>build green</p>'),
    peer.groupKey.privateKey, `${peer.groupUrl}#main-key`), 202, 'the inbox takes the Group\'s Create of a webhook message (202)')
  const stored = await poll(() => row(live))
  eq(stored?.channel_id, ids.remoteChannel, 'the webhook message is stored in the peer\'s channel')
  eq(stored?.user_id ?? null, null, 'with no profile')
  eq(stored?.metadata?.remote_author?.name, 'RT Deployer', 'under the webhook\'s name')
  eq(await row(forged), null, 'the member\'s Note is not stored')

  eq(await deliver(ctx.post, ctx.signedHeaders, inbox, activity('Update', live, peer.groupUrl, '<p>build red</p>'),
    peer.groupKey.privateKey, `${peer.groupUrl}#main-key`), 202, 'the inbox takes the Group\'s Update (202)')
  const edited = await poll(async () => {
    const r = await row(live)
    return JSON.stringify(r?.content ?? '').includes('build red') ? r : null
  })
  assert(edited, 'the Group\'s edit reaches the stored message', await row(live))

  // A greeting as the host's gateway stores it: the mentioned account by its own host, with the
  // host's id of it.
  const greeting = crypto.randomUUID()
  const greet = JSON.stringify({
    '@context': [AS, { harmony: 'https://mony.lol/ns#' }],
    id: `${peer.groupUrl}/activities/${crypto.randomUUID()}`,
    type: 'Create',
    actor: peer.groupUrl,
    to: [bobUrl],
    object: {
      ...groupNote(greeting, { kind: 'bot', id: crypto.randomUUID(), name: 'RT Greeter' }, '<p>@fx_bob joined</p>'),
      'harmony:serverId': ids.remoteRef,
      'harmony:rawContent': [
        { type: 'mention', userId: crypto.randomUUID(), username: 'fx_bob', domain: instanceDomain, isLocal: false },
        { type: 'text', text: ' joined' },
      ],
    },
  })
  eq(await deliver(ctx.post, ctx.signedHeaders, inbox, greet, peer.groupKey.privateKey, `${peer.groupUrl}#main-key`), 202,
    'the inbox takes the Group\'s Create of a bot greeting fx_bob (202)')
  const greeted = await poll(() => row(greeting))
  const mentionOfBob = (greeted?.content as any[] | undefined)?.find((p) => p.type === 'mention')
  eq(mentionOfBob?.userId, ids.bob, 'the mention is stored as fx_bob\'s own profile')
  eq(mentionOfBob?.isLocal, true, 'as a member of this instance')
  const noticed = await poll(async () => (await db.from('notifications').select('user_id')
    .eq('type', 'mention').eq('data->>message_id', greeting).maybeSingle()).data)
  eq(noticed?.user_id, ids.bob, 'and notifies him')

  // A card from the Group (utils/cardParts.ts): a bot's is kept, a webhook's dropped.
  const cardNote = (id: string, author: Record<string, unknown>, rawContent: unknown[]) => JSON.stringify({
    '@context': [AS, { harmony: 'https://mony.lol/ns#' }],
    id: `${peer.groupUrl}/activities/${crypto.randomUUID()}`,
    type: 'Create',
    actor: peer.groupUrl,
    to: [bobUrl],
    object: { ...groupNote(id, author, '<p>Leaderboard</p>'), 'harmony:serverId': ids.remoteRef, 'harmony:rawContent': rawContent },
  })
  const sentCard = [
    {
      type: 'card', title: 'Leaderboard\u202e', footer: 'f'.repeat(400), color: '#ff0000',
      media: { kind: 'user', user: bobUrl },
      blocks: [{ kind: 'ranking', items: [
        { rank: 1, name: 'fx_bob', user: bobUrl },
        { rank: 2, name: 'zed', user: 'https://elsewhere.example/users/zed' },
        { rank: 3, name: 'alice', user: ids.alice },
      ] }],
    },
    { type: 'text', text: 'nothing to see here', cardFallback: true },
  ]
  const botCard = crypto.randomUUID()
  eq(await deliver(ctx.post, ctx.signedHeaders, inbox, cardNote(botCard, { kind: 'bot', id: crypto.randomUUID(), name: 'RT Ody' }, sentCard),
    peer.groupKey.privateKey, `${peer.groupUrl}#main-key`), 202, 'the inbox takes the Group\'s Create of a bot card (202)')
  const carded = (await poll(() => row(botCard)))?.content as any[] | undefined
  const card = carded?.find((p) => p.type === 'card')
  eq(card?.title, 'Leaderboard', 'the bot\'s card is kept, reduced')
  eq(card?.footer?.length, 200, 'to the bot gateway\'s lengths')
  eq(card?.color, undefined, 'with no field the client does not read')
  eq(card?.media?.user, ids.bob, 'its account by actor URL is fx_bob\'s profile here')
  eq(JSON.stringify(card?.blocks?.[0]?.items?.map((i: any) => i.user ?? null)), JSON.stringify([ids.bob, null, null]),
    'an account unknown here and a row id of the sender are left out')
  const cardText = carded?.filter((p) => p.cardFallback === true) ?? []
  eq(cardText.length, 1, 'one text part stands for the card')
  assert(String(cardText[0]?.text).includes('1. fx_bob'), 'written here from the card', cardText[0]?.text)
  assert(!JSON.stringify(carded).includes('nothing to see'), 'the sender\'s text part is dropped', JSON.stringify(carded))

  const hookCard = crypto.randomUUID()
  eq(await deliver(ctx.post, ctx.signedHeaders, inbox, cardNote(hookCard, hook, sentCard),
    peer.groupKey.privateKey, `${peer.groupUrl}#main-key`), 202, 'the inbox takes the Group\'s Create of a webhook card (202)')
  const hooked = (await poll(() => row(hookCard)))?.content as any[] | undefined
  eq(hooked?.some((p) => p.type === 'card'), false, 'a webhook\'s card is not kept')
  assert(JSON.stringify(hooked).includes('nothing to see here'), 'its text stays', JSON.stringify(hooked))

  // Hosted here.
  const on = await db.from('servers').update({ federation_enabled: true }).eq('id', ids.hostedServer)
  assert(!on.error, 'federate the hosted server', on.error?.message)
  const remoteMember = await db.from('user_servers').upsert(
    { server_id: ids.hostedServer, user_id: ids.remote, status: 'accepted', member_instance: new URL(peer.actorUrl).hostname },
    { onConflict: 'user_id,server_id' },
  )
  assert(!remoteMember.error, 'the peer\'s user is an accepted member of the hosted server', remoteMember.error?.message)

  const { data: bot, error: botError } = await db.from('bots').insert({
    username: `rtbot${crypto.randomUUID().slice(0, 8)}`, display_name: 'RT Bot', owner_id: ids.alice, is_public: false,
  }).select('id').single()
  assert(!botError && bot, 'a bot of fx_alice\'s', botError?.message)
  if (!bot) return
  const { data: message, error: messageError } = await db.from('messages').insert({
    channel_id: ids.hostedChannel,
    bot_id: bot.id,
    // The peer's user as the bot gateway stores a mention of them (bot-gateway mentionedAccounts).
    content: [
      { type: 'mention', userId: ids.remote, username: 'fx_remote', domain: peerName, isLocal: false },
      { type: 'text', text: ' a bot speaks' },
    ],
  }).select('id, federation_status').single()
  assert(!messageError && message, 'the bot posts in the hosted channel', messageError?.message)
  if (!message) return
  eq(message.federation_status, 'queued', 'queued for the Group to deliver')

  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const objectId = `https://${instanceDomain}/messages/${message.id}`
  const pageUrl = `${localUrl}/servers/${ids.hostedServer}/channels/${ids.hostedChannel}/messages?page=1`
  const page = await ctx.get(pageUrl, ctx.signedGetHeaders(pageUrl, peer.key.privateKey, `${peer.actorUrl}#main-key`))
  const served = (page.json?.orderedItems ?? []).find((n: any) => n.id === objectId)
  assert(served, 'the channel collection serves the bot\'s message to the member\'s instance', page.body)
  eq(served?.attributedTo, group, 'attributed to the Group')
  eq(served?.['harmony:author']?.kind, 'bot', 'marked harmony:author of kind bot')
  eq(served?.['harmony:author']?.name, 'RT Bot', 'under the bot\'s name')
  assert(!(page.json?.orderedItems ?? []).some((n: any) => String(n.attributedTo).endsWith('/undefined')),
    'no item is attributed to /users/undefined')

  const { data: channel } = await db.from('channels').select('name').eq('id', ids.hostedChannel).single()
  const n = peer.captured.length
  const { handleChannelMessageFederation } = await backend('listeners/ChannelMessageHandler.ts')
  await handleChannelMessageFederation({
    message_id: message.id, channel_id: ids.hostedChannel, server_id: ids.hostedServer,
    channel_name: channel?.name ?? 'general', author_id: null,
  })
  const delivered = await poll(async () => peer.captured.slice(n).find((c) => {
    const body = JSON.parse(c.raw.toString('utf-8'))
    return body.type === 'Create' && body.object?.id === objectId
  }))
  assert(delivered, 'the bot\'s message reaches the peer\'s instance live')
  if (delivered) {
    const body = JSON.parse(delivered.raw.toString('utf-8'))
    eq(body.actor, group, 'as the Group\'s Create')
    eq(body.object?.attributedTo, group, 'attributed to the Group')
    eq(body.object?.['harmony:author']?.name, 'RT Bot', 'naming the bot')
    const peerUserUrl = `https://${peerName}/users/fx_remote`
    assert(String(body.object?.content).includes(`href="${peerUserUrl}"`), 'its mention links the peer\'s user', body.object?.content)
    const tag = (body.object?.tag ?? []).find((t: any) => t.type === 'Mention')
    eq(JSON.stringify([tag?.href, tag?.name]), JSON.stringify([peerUserUrl, `@fx_remote@${peerName}`]), 'in the Mention tag')
    eq(body.object?.['harmony:rawContent']?.[0]?.domain, peerName, 'and in harmony:rawContent')
    const refusal = await strictReceiverRefusal(delivered, localUrl, instanceDomain)
    assert(refusal === null, 'signed with the key the Group publishes', refusal)
  }
  eq((await db.from('messages').select('federation_status').eq('id', message.id).single()).data?.federation_status,
    'completed', 'and the message is marked federated')

  // A bot's card naming accounts: actor URLs on the wire (utils/cardUsers.ts withCardActors).
  const { data: cardMessage, error: cardError } = await db.from('messages').insert({
    channel_id: ids.hostedChannel,
    bot_id: bot.id,
    content: [
      { type: 'card', title: 'Board', media: { kind: 'user', user: ids.alice }, blocks: [{ kind: 'ranking', items: [
        { rank: 1, name: 'fx_alice', user: ids.alice }, { rank: 2, name: 'fx_remote', user: ids.remote },
      ] }] },
      { type: 'text', text: 'Board\n1. fx_alice\n2. fx_remote', cardFallback: true },
    ],
  }).select('id').single()
  assert(!cardError && cardMessage, 'the bot posts a card', cardError?.message)
  if (cardMessage) {
    const c = peer.captured.length
    await handleChannelMessageFederation({
      message_id: cardMessage.id, channel_id: ids.hostedChannel, server_id: ids.hostedServer,
      channel_name: channel?.name ?? 'general', author_id: null,
    })
    const cardObjectId = `https://${instanceDomain}/messages/${cardMessage.id}`
    const sent = await poll(async () => peer.captured.slice(c).find((x) => {
      const body = JSON.parse(x.raw.toString('utf-8'))
      return body.type === 'Create' && body.object?.id === cardObjectId
    }))
    assert(sent, 'the bot\'s card reaches the peer\'s instance')
    if (sent) {
      const raw = JSON.parse(sent.raw.toString('utf-8')).object?.['harmony:rawContent'] ?? []
      const sentCardPart = raw.find((p: any) => p.type === 'card')
      const aliceUrl = `https://${instanceDomain}/users/fx_alice`
      eq(sentCardPart?.media?.user, aliceUrl, 'an account of this instance leaves as its actor URL')
      // The harness peer is http: only an https actor URL is sent.
      const remoteUrl = peer.actorUrl.startsWith('https:') ? peer.actorUrl : null
      eq(JSON.stringify(sentCardPart?.blocks?.[0]?.items?.map((i: any) => i.user ?? null)), JSON.stringify([aliceUrl, remoteUrl]),
        'every account by actor URL')
      assert(!JSON.stringify(raw).includes(ids.alice) && !JSON.stringify(raw).includes(ids.remote),
        'no row id of this instance leaves', JSON.stringify(raw))
    }
  }

  // A Matrix person's message, relayed by a Matrix bridge bot of the hosted channel.
  const { data: bridgeBot, error: bridgeError } = await db.from('bots').insert({
    username: `rtmx${crypto.randomUUID().slice(0, 8)}`, display_name: 'Matrix Bridge', owner_id: ids.alice, is_public: false, bridge_platform: 'matrix',
  }).select('id').single()
  assert(!bridgeError && bridgeBot, 'a Matrix bridge bot of fx_alice\'s', bridgeError?.message)
  if (!bridgeBot) return
  const install = await db.from('bot_server_permissions').insert({
    bot_id: bridgeBot.id, server_id: ids.hostedServer, installed_by: ids.alice, allowed_channel_ids: [ids.hostedChannel],
  })
  assert(!install.error, 'installed in the hosted server', install.error?.message)
  const bound = await db.from('bridge_channels').insert({ bot_id: bridgeBot.id, channel_id: ids.hostedChannel, platform: 'matrix' })
  assert(!bound.error, 'bound to the hosted channel', bound.error?.message)
  const { data: relayed, error: relayedError } = await db.from('messages').insert({
    channel_id: ids.hostedChannel, bot_id: bridgeBot.id, content: [{ type: 'text', text: 'a Matrix person speaks' }],
    metadata: { matrix_user: { id: mxid, username: 'sam', display_name: 'Sam' }, bridge_source: 'matrix', bot: true, created_via: 'bot_api' },
  }).select('id').single()
  assert(!relayedError && relayed, 'the bridge bot relays a Matrix person\'s message', relayedError?.message)
  if (!relayed) return

  // As Harmony 1.9.7 reads it (parseGroupAuthor of v1.9.7): a bridge author is discord:, an id is cut at 128.
  const readableBefore198 = (a: any) => ['bot', 'webhook', 'bridge'].includes(a?.kind) && typeof a.name === 'string' && a.name.length > 0
    && typeof a.id === 'string' && a.id.length > 0 && a.id.length <= 128 && (a.kind !== 'bridge' || a.id.startsWith('discord:'))
  const relayedId = `https://${instanceDomain}/messages/${relayed.id}`
  const mxPage = await ctx.get(pageUrl, ctx.signedGetHeaders(pageUrl, peer.key.privateKey, `${peer.actorUrl}#main-key`))
  const mxServed = (mxPage.json?.orderedItems ?? []).find((n: any) => n.id === relayedId)?.['harmony:author']
  eq(mxServed?.name, 'Sam', 'the channel collection names the Matrix person, not the bridge bot')
  eq(mxServed?.bridgeId, `matrix:${mxid}`, 'under the whole Matrix ID')
  assert(readableBefore198(mxServed), 'in a form Harmony before 1.9.8 takes', JSON.stringify(mxServed))

  const m = peer.captured.length
  await handleChannelMessageFederation({
    message_id: relayed.id, channel_id: ids.hostedChannel, server_id: ids.hostedServer,
    channel_name: channel?.name ?? 'general', author_id: null,
  })
  const mxDelivered = await poll(async () => peer.captured.slice(m).find((c) => {
    const body = JSON.parse(c.raw.toString('utf-8'))
    return body.type === 'Create' && body.object?.id === relayedId
  }))
  assert(mxDelivered, 'the Matrix person\'s message reaches the peer\'s instance live')
  if (mxDelivered) {
    const author = JSON.parse(mxDelivered.raw.toString('utf-8')).object?.['harmony:author']
    eq(author?.name, 'Sam', 'naming the Matrix person')
    eq(author?.bridgeId, `matrix:${mxid}`, 'with the whole Matrix ID')
    assert(readableBefore198(author), 'in a form Harmony before 1.9.8 takes', JSON.stringify(author))
  }
}
