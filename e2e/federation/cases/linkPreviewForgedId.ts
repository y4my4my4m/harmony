// The author on a fediverse post card when the link serves a post whose id is another URL
// (federation-backend LinkPreviewService.ts buildFediverseEmbed, postAtOwnId): only the post as
// its id serves it names an author, and only an account on that id's host.
//
// fx_alice links three pages in a channel message, previewed as the message job previews it. A
// second instance (another port, so another origin) holds an account, vic, and one post of it.
//   - a peer page serving a Note whose id is a post of vic that vic's instance does not have
//     (404): the card names no author and shows the page's text; vic's instance is asked for
//     the post at that id (by the card and by the message job's import of the post the card
//     names, ActivityProcessor.fetchAndCreateRemotePost), never for the account;
//   - a peer post page as Mastodon serves it (/@fx_remote/<n>; the HTML names the Note at
//     /users/fx_remote/statuses/<n>): read there, the card names the peer's user. The 404 above
//     stopped AP reads of the host name (apFailedDomains); this read, through the page's
//     alternate link, starts them again;
//   - a peer page serving a Note whose id is vic's real post: the card is that post as vic's
//     instance serves it, vic's text under vic's name.

import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'

const AS = 'https://www.w3.org/ns/activitystreams'

export interface LinkPreviewForgedIdContext {
  db: SupabaseClient
  peer: { base: string; actorUrl: string; extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean }
  backendRoot: string
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; channel: string }
}

const json = (res: http.ServerResponse, doc: unknown) =>
  res.writeHead(200, { 'Content-Type': 'application/activity+json' }).end(JSON.stringify(doc))

export async function caseLinkPreviewForgedId(ctx: LinkPreviewForgedIdContext): Promise<void> {
  console.log('\nLink preview, forged id -> a post card names an author only for the post its own id serves')
  const { db, peer, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { enrichMessageLinkPreviews } = await backend('listeners/DatabaseListener.ts')
  const previousGet = peer.extraGet
  const messageIds: string[] = []
  const run = crypto.randomUUID().slice(0, 8)

  // vic's instance: the account and one post.
  const victimGets: string[] = []
  const victim = http.createServer((req, res) => {
    victimGets.push(req.url ?? '')
    if (req.url === '/users/vic') {
      json(res, {
        '@context': AS, id: `${victimBase}/users/vic`, type: 'Person', preferredUsername: 'vic', name: 'Victim',
        icon: { type: 'Image', url: `${victimBase}/avatars/vic.png` },
      })
    } else if (req.url === `/users/vic/statuses/${run}-real`) {
      json(res, {
        '@context': AS, id: `${victimBase}${req.url}`, type: 'Note', attributedTo: `${victimBase}/users/vic`, content: '<p>said by vic</p>',
      })
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((resolve) => victim.listen(0, '0.0.0.0', resolve))
  const victimBase = `http://${new URL(peer.base).hostname}:${(victim.address() as { port: number }).port}`

  const forgedMissing = `${peer.base}/notes/${run}-missing`
  const forgedReal = `${peer.base}/notes/${run}-real`
  const postPage = `${peer.base}/@fx_remote/${run}`
  const statusUrl = `${peer.base}/users/fx_remote/statuses/${run}`
  const forged = (id: string) => ({
    '@context': AS, id, type: 'Note', attributedTo: `${victimBase}/users/vic`, content: '<p>said by whom</p>',
  })
  peer.extraGet = (req, res) => {
    const url = `${peer.base}${req.url ?? ''}`
    if (url === forgedMissing) json(res, forged(`${victimBase}/users/vic/statuses/${run}-missing`))
    else if (url === forgedReal) json(res, forged(`${victimBase}/users/vic/statuses/${run}-real`))
    else if (url === statusUrl) json(res, { '@context': AS, id: statusUrl, type: 'Note', attributedTo: peer.actorUrl, content: '<p>said by the peer</p>' })
    else if (url === postPage) {
      res.writeHead(200, { 'Content-Type': 'text/html' })
        .end(`<html><head><title>fx_remote</title><link rel="alternate" type="application/activity+json" href="${statusUrl}"></head></html>`)
    } else return previousGet?.(req, res) ?? false
    return true
  }

  const embedOf = async (url: string) => {
    const { data: message, error } = await db.from('messages').insert({
      channel_id: ids.channel, user_id: ids.alice, content: [{ type: 'text', text: 'read ' }, { type: 'url', url }],
    }).select('id, content, metadata').single()
    assert(!error && message, 'fx_alice links a page in a channel', error?.message)
    if (!message) return null
    messageIds.push(message.id)
    await enrichMessageLinkPreviews(message)
    const { data: row } = await db.from('messages').select('metadata').eq('id', message.id).single()
    return row?.metadata?.embeds?.[url] ?? null
  }

  try {
    const missing = await embedOf(forgedMissing)
    eq(missing?.provider, 'fediverse-post', 'a page serving a Note whose id is vic\'s links as a post card')
    eq([missing?.fediverse?.authorName, missing?.fediverse?.authorHandle, missing?.icon ?? null].join('|'), 'Unknown||',
      'that names no author: vic\'s instance does not serve that id')
    eq(missing?.fediverse?.content, '<p>said by whom</p>', 'and shows the page\'s text')
    eq([...new Set(victimGets)].join(' '), `/users/vic/statuses/${run}-missing`,
      'vic\'s instance is asked for the post at the id alone, never for the account')

    const own = await embedOf(postPage)
    eq(own?.provider, 'fediverse-post', 'a peer post page links as a post card')
    eq(own?.fediverse?.authorHandle, `@fx_remote@${new URL(peer.base).hostname}`, 'naming the peer\'s user, read at the Note\'s id')
    eq(own?.fediverse?.content, '<p>said by the peer</p>', 'with the Note\'s text')

    const real = await embedOf(forgedReal)
    eq(real?.provider, 'fediverse-post', 'a page serving a Note whose id is vic\'s real post links as a post card')
    eq([real?.fediverse?.authorName, real?.fediverse?.authorHandle].join('|'), `Victim|@vic@${new URL(victimBase).hostname}`,
      'naming vic: the post is read where its id serves it')
    eq(real?.fediverse?.content, '<p>said by vic</p>', 'with vic\'s text, not the page\'s')
  } finally {
    peer.extraGet = previousGet
    await new Promise<void>((resolve) => victim.close(() => resolve()))
    if (messageIds.length) await db.from('messages').delete().in('id', messageIds)
  }
}
