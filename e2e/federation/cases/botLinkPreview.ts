// Link previews of bot messages come from the message's own queue job alone.
//
// A bot posts a link the peer serves in a channel hosted here, as a member's bot and as the Discord
// bridge stores a relayed message. The insert queues federate-channel-message, and the job's handler
// (federation-backend channelMessageHandler.ts) writes the card into metadata.embeds.

import crypto from 'node:crypto'
import type http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { JobTap } from './outboundFederation.ts'

const AS = 'https://www.w3.org/ns/activitystreams'

export interface BotLinkPreviewContext {
  db: SupabaseClient
  peer: { base: string; actorUrl: string; extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean }
  backendRoot: string
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; channel: string }
}

export async function caseBotLinkPreview(ctx: BotLinkPreviewContext): Promise<void> {
  console.log('\nBot link preview -> the message job writes the card of a bot\'s link')
  const { db, peer, ids, assert, eq } = ctx
  const { handleChannelMessageJob } = await import(
    pathToFileURL(path.join(ctx.backendRoot, 'src/queue/handlers/channelMessageHandler.ts')).href
  )
  const previousGet = peer.extraGet
  const messageIds: string[] = []
  let botId: string | null = null

  const served = new Map<string, Record<string, unknown>>()
  peer.extraGet = (req, res) => {
    const doc = served.get(req.url ?? '')
    if (doc) {
      res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify(doc))
      return true
    }
    return previousGet?.(req, res) ?? false
  }
  const note = () => {
    const url = `${peer.base}/notes/${crypto.randomUUID()}`
    served.set(new URL(url).pathname, { '@context': AS, id: url, type: 'Note', attributedTo: peer.actorUrl, content: '<p>linked by a bot</p>' })
    return url
  }

  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  const cardOf = async (label: string, metadata: Record<string, unknown>) => {
    const url = note()
    const { data: message, error } = await db.from('messages').insert({
      channel_id: ids.channel, bot_id: botId, content: [{ type: 'text', text: 'read ' }, { type: 'url', url }], metadata,
    }).select('id').single()
    assert(!error && message, `${label}: the bot posts a link`, error?.message)
    if (!message) return
    messageIds.push(message.id)
    const job = await tap.take((j) => j.name === 'federate-channel-message' && j.data?.message_id === message.id)
    assert(job, `${label}: the insert queues the message's job`)
    if (!job) return
    await handleChannelMessageJob(job.data)
    const { data: row } = await db.from('messages').select('metadata').eq('id', message.id).single()
    eq(row?.metadata?.embeds?.[url]?.provider, 'fediverse-post', `${label}: the job writes the link's card`)
  }

  try {
    const { data: bot, error } = await db.from('bots').insert({
      username: `lpbot${crypto.randomUUID().slice(0, 8)}`, display_name: 'Link Bot', owner_id: ids.alice, is_public: false,
    }).select('id').single()
    assert(!error && bot, 'a bot of fx_alice\'s', error?.message)
    if (!bot) return
    botId = bot.id
    await cardOf('bot message', {})
    await cardOf('bridged message', { discord_message_id: String(Date.now()), discord_author: { id: '1', username: 'relayed' } })
  } finally {
    tap.close()
    peer.extraGet = previousGet
    if (messageIds.length) await db.from('messages').delete().in('id', messageIds)
    if (botId) await db.from('bots').delete().eq('id', botId)
  }
}
