// A PeerTube video link in a chat message, against a stand-in PeerTube instance:
//   - the link's preview is a fediverse post card, and the Video is stored as a post under
//     its account (the first attributedTo that is no Group) with one playable attachment;
//   - /w/<shortUUID> and /videos/watch/<uuid> lead to the same post;
//   - a Video the account pushes (a follower's timeline) and one the channel announces are
//     stored the same way, the announced one with the channel's boost;
//   - a Video whose one web video is PeerTube's audio-only file and whose picture is in the
//     playlist's files (framatube.org, 2026-12-20) plays the 720p fragmented file;
//   - a Video row as 1.9.9 stored it (thumbnail and page link) gets its player from the
//     counts read made when the post is shown;
//   - a local account's reply, favourite and boost of that post reach the instance, and
//     pass the checks PeerTube's inbox applies (federation-backend/src/__tests__/helpers/
//     peertubeRules.ts): the reply is the comment PeerTube fetches from its id, the
//     favourite a like, the boost a valid Announce that PeerTube records as a share only
//     from a Group or Application.

import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { JobTap } from './outboundFederation.ts'

export interface PeerTubeContext {
  db: SupabaseClient
  peer: { base: string }
  localUrl: string
  instanceDomain: string
  backendRoot: string
  ids: { alice: string; aliceAuth: string; channel: string }
  asUser: (authUserId: string) => SupabaseClient
  get: (url: string, headers?: Record<string, string>) => Promise<{ status: number; json: any }>
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  verifySignature: (
    signature: string,
    headers: Record<string, string>,
    method: string,
    p: string,
    body?: unknown,
  ) => Promise<{ verified: boolean; actorUrl?: string; error?: string }>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  fail: (msg: string, detail?: unknown) => void
}

interface Delivery {
  url: string
  headers: Record<string, string>
  raw: Buffer
  body: any
}

/** What the instance did with one delivery. */
interface Outcome {
  type: string
  /** Passed the inbox validators. */
  valid: boolean
  /** Stored as a comment, a like or a share, or removed one. */
  recorded: boolean
  reason?: string
}

const AP_ACCEPT = { Accept: 'application/activity+json' }

/**
 * The stand-in instance: one Video, its account and channel, NodeInfo naming PeerTube, and
 * an inbox per actor plus the shared one. Deliveries are recorded and answered 204, then
 * processed as PeerTube processes them.
 */
class PeerTubeInstance {
  readonly captured: Delivery[] = []
  readonly gets: string[] = []
  readonly comments: any[] = []
  readonly likes = new Map<string, string>()
  readonly shares = new Map<string, string>()
  private readonly docs = new Map<string, unknown>()
  private readonly keys = new Map<string, string>()
  private server?: http.Server
  base = ''
  f: any

  constructor(private readonly fixtures: any, private readonly rules: any) {}

  async start(host: string): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        const p = (req.url ?? '').split('?')[0]
        if (req.method === 'POST') {
          let body: any = null
          try { body = JSON.parse(raw.toString('utf-8')) } catch { body = null }
          this.captured.push({ url: req.url ?? '', headers: req.headers as Record<string, string>, raw, body })
          res.writeHead(204).end()
          return
        }
        this.gets.push(p)
        const doc = this.docs.get(p)
        if (!doc) return void res.writeHead(404).end()
        const nodeinfo = p.includes('nodeinfo')
        res.writeHead(200, { 'Content-Type': nodeinfo ? 'application/json; charset=utf-8' : 'application/activity+json; charset=utf-8' })
        res.end(JSON.stringify(doc))
      })
    })
    await new Promise<void>((resolve) => this.server!.listen(0, '0.0.0.0', resolve))
    this.base = `http://${host}:${(this.server!.address() as { port: number }).port}`

    const f = this.f = this.fixtures.peertubeFixture(this.base)
    const key = (actor: string) => {
      const pair = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      })
      this.keys.set(actor, pair.privateKey)
      return pair.publicKey
    }
    this.addVideo(f)
    this.docs.set(new URL(f.accountUrl).pathname, this.fixtures.peertubeActor(f, 'account', key(f.accountUrl)))
    this.docs.set(new URL(f.channelUrl).pathname, this.fixtures.peertubeActor(f, 'channel', key(f.channelUrl)))
    this.docs.set('/.well-known/nodeinfo', { links: [{ rel: 'http://nodeinfo.diaspora.software/ns/schema/2.0', href: `${this.base}/nodeinfo/2.0.json` }] })
    this.docs.set('/nodeinfo/2.0.json', { version: '2.0', software: { name: 'peertube', version: '7.2.1' }, protocols: ['activitypub'] })
  }

  /** Serves the Video of `f` at its id and at its watch page; the object. */
  addVideo(f: any, extra: Record<string, unknown> = {}): any {
    const video = this.fixtures.peertubeVideo(f, extra)
    this.docs.set(new URL(f.watchUrl).pathname, video)
    this.docs.set(new URL(f.videoUrl).pathname, video)
    return video
  }

  keyOf(actor: string): string {
    return this.keys.get(actor)!
  }

  async stop() {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()))
  }

  /**
   * checkSignature, the activity validator, then the processor of the activity's type.
   * `local` maps an id on the Harmony instance to the address it answers on here.
   */
  async process(d: Delivery, ctx: PeerTubeContext, local: (url: string) => string): Promise<Outcome> {
    const { rules } = this
    const a = d.body
    const type = String(a?.type)
    const refuse = (reason: string, valid = false): Outcome => ({ type, valid, recorded: false, reason })

    const signature = await ctx.verifySignature(d.headers.signature, d.headers, 'POST', d.url, d.raw)
    if (!signature.verified) return refuse(`signature: ${signature.error}`)
    const actorId = typeof a.actor === 'string' ? a.actor : a.actor?.id
    // Without a JSON-LD signature the HTTP signer is the activity's actor.
    if (actorId !== signature.actorUrl) return refuse('signed by another actor than the activity names')
    const actor = await ctx.get(local(actorId), AP_ACCEPT)
    if (actor.status !== 200) return refuse(`the actor answers ${actor.status}`)

    if (type === 'Create') {
      if (!rules.isCreateCommentActivityValid(a)) return refuse('isCreateActivityValid')
      if (!rules.isAccountActorType(actor.json.type)) return refuse('not an account actor', true)
      // resolveThread({ url: commentObject.id }): the comment is read from its id, not from the delivery.
      const fetched = await ctx.get(local(a.object.id), AP_ACCEPT)
      if (fetched.status !== 200) return refuse(`the comment id answers ${fetched.status}`, true)
      const reason = rules.commentRefusal(fetched.json, a.object.id, this.f.videoUrl)
      if (reason) return refuse(reason, true)
      this.comments.push(fetched.json)
      return { type, valid: true, recorded: true }
    }
    if (type === 'Like') {
      if (!rules.isLikeActivityValid(a)) return refuse('isLikeActivityValid')
      if (!rules.isAccountActorType(actor.json.type)) return refuse('not an account actor', true)
      const object = typeof a.object === 'string' ? a.object : a.object?.id
      if (object !== this.f.videoUrl) return refuse('not a video of this instance', true)
      this.likes.set(a.id, actorId)
      return { type, valid: true, recorded: true }
    }
    if (type === 'Announce') {
      if (!rules.isAnnounceActivityValid(a)) return refuse('isAnnounceActivityValid')
      if (!rules.announceRecorded(a, actor.json.type)) return refuse('announces by accounts are not supported', true)
      this.shares.set(a.id, actorId)
      return { type, valid: true, recorded: true }
    }
    if (type === 'Undo') {
      if (!rules.isUndoActivityValid(a)) return refuse('isUndoActivityValid')
      const undone = typeof a.object === 'string' ? a.object : a.object?.id
      const removed = this.likes.delete(undone) || this.shares.delete(undone)
      return { type, valid: true, recorded: removed, ...(removed ? {} : { reason: 'nothing recorded under that id' }) }
    }
    // isActivityValid: no checker for the type.
    return refuse('unknown activity type')
  }
}

export async function casePeerTube(ctx: PeerTubeContext): Promise<void> {
  const { db, assert, eq } = ctx
  console.log('\nPeerTube video link in chat -> a playable post card; reply, favourite and boost reach the instance as PeerTube takes them')

  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const rules = await backend('__tests__/helpers/peertubeRules.ts')
  const fixtures = await backend('__tests__/helpers/peertubeVideo.ts')
  const { enrichMessageLinkPreviews } = await backend('listeners/DatabaseListener.ts')
  const { handlePostJob } = await backend('queue/handlers/postHandler.ts')
  const { handleReactionJob } = await backend('queue/handlers/reactionHandler.ts')
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')

  const tube = new PeerTubeInstance(fixtures, rules)
  await tube.start(new URL(ctx.peer.base).hostname)
  const f = tube.f
  const tubeHost = new URL(tube.base).host
  const alice = ctx.asUser(ctx.ids.aliceAuth)
  const aliceUrl = `https://${ctx.instanceDomain}/users/fx_alice`
  const local = (url: string) => url.replace(`https://${ctx.instanceDomain}`, ctx.localUrl)
  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  const messageIds: string[] = []
  const postIds: string[] = []

  /** A channel message holding `url`, enriched as the message job enriches it; its embed. */
  const embedOf = async (url: string) => {
    const { data: message, error } = await db.from('messages').insert({
      channel_id: ctx.ids.channel, user_id: ctx.ids.alice,
      content: [{ type: 'text', text: 'watch this ' }, { type: 'url', url }],
    }).select('id, content, metadata').single()
    if (error || !message) {
      ctx.fail('seed the channel message', error?.message)
      return null
    }
    messageIds.push(message.id)
    await enrichMessageLinkPreviews(message)
    const { data: row } = await db.from('messages').select('metadata').eq('id', message.id).single()
    return row?.metadata?.embeds?.[url] ?? null
  }

  /** The federate-post create job of `postId`, run as the worker runs it; the instance's outcomes. */
  const runPost = async (postId: string): Promise<Array<Outcome & { url: string; body: any }>> => {
    const mark = tube.captured.length
    const job = await tap.take((j) => j.name === 'federate-post' && j.data?.post_id === postId && j.data?.type === 'create')
    if (!job) {
      ctx.fail(`the trigger queues a create job for post ${postId}`)
      return []
    }
    await handlePostJob(job.data)
    return outcomes(mark)
  }
  const outcomes = async (mark: number) => {
    const out: Array<Outcome & { url: string; body: any }> = []
    for (const d of tube.captured.slice(mark)) out.push({ ...(await tube.process(d, ctx, local)), url: d.url, body: d.body })
    return out
  }

  try {
    // The link in a message.
    const embed = await embedOf(f.watchUrl)
    eq(embed?.provider, 'fediverse-post', 'a /w/<shortUUID> link previews as a fediverse post')
    eq(embed?.fediverse?.platform, 'peertube', 'NodeInfo names the software')
    eq(embed?.fediverse?.postUrl, f.watchUrl, 'the card links to the watch page')
    eq(embed?.fediverse?.authorHandle, `@framasoft@${new URL(tube.base).hostname}`, 'the account is the author')
    eq(embed?.image, f.thumbnailUrl, 'the largest thumbnail is the preview image')
    assert(typeof embed?.localPostId === 'string', 'the preview names the stored post', embed)

    const { data: video } = await db.from('posts')
      .select('id, ap_id, ap_type, url, visibility, is_local, media_attachments, content, metadata, author:profiles!posts_author_id_fkey(id, username, federated_id, avatar_url, inbox_url, shared_inbox_url)')
      .eq('ap_id', f.videoUrl).maybeSingle()
    assert(video, 'the Video is stored as a post', { gets: tube.gets })
    if (!video) return
    postIds.push(video.id)
    const author = video.author as any
    eq(video.id, embed?.localPostId, 'the embed and the post are one row')
    eq(video.ap_type, 'Video', 'its type is kept')
    eq(video.url, f.watchUrl, 'its url is the watch page')
    eq(video.visibility, 'public', 'it is public')
    eq(author?.federated_id, f.accountUrl, 'it is stored under the account, not the channel')
    eq(author?.avatar_url, `${tube.base}/lazy-static/avatars/framasoft-120.png`, 'the account avatar is the 120 px image of the list')
    eq(author?.shared_inbox_url, f.sharedInbox, 'the account has the instance inbox')
    eq(video.metadata?.ap_audience, f.channelUrl, 'the channel is its audience')
    const [media] = (video.media_attachments ?? []) as any[]
    eq(video.media_attachments?.length, 1, 'it has one attachment')
    eq(media?.type, 'Video', 'the attachment is the video')
    eq(media?.url, f.fragmentUrl(720), 'the 720p file is played first')
    eq(JSON.stringify(media?.sources), JSON.stringify([
      { url: f.fragmentUrl(720), mediaType: 'video/mp4' },
      { url: f.playlistUrl, mediaType: 'application/x-mpegURL' },
    ]), 'the HLS playlist follows it')
    eq(media?.preview_url, f.thumbnailUrl, 'the thumbnail is the poster')
    eq(media?.duration, 113, 'the length is kept in seconds')
    eq((video.content as any[]).some((part) => part.type === 'url'), false, 'a playable video carries no page link')

    const long = await embedOf(f.videoUrl)
    eq(long?.localPostId, video.id, 'the /videos/watch/<uuid> link leads to the same post')
    const { count } = await db.from('posts').select('id', { count: 'exact', head: true }).eq('ap_id', f.videoUrl)
    eq(count, 1, 'the Video is stored once')

    // The timeline's two sources: the account's Create, the channel's Announce.
    const deliver = async (activity: Record<string, unknown>, signer: string) => {
      const body = JSON.stringify({ '@context': 'https://www.w3.org/ns/activitystreams', ...activity })
      const inbox = `${ctx.localUrl}/inbox`
      for (let attempt = 0; ; attempt++) {
        const { status } = await ctx.post(inbox, ctx.signedHeaders(inbox, body, tube.keyOf(signer), `${signer}#main-key`), body)
        if (status !== 429 || attempt >= 15) return status
        await new Promise((r) => setTimeout(r, 5000))
      }
    }
    const playable = 'id, ap_type, content, metadata, created_at, updated_at, media_attachments, author:profiles!posts_author_id_fkey(federated_id)'
    const stored = async (apId: string) => {
      for (let i = 0; i < 40; i++) {
        const { data } = await db.from('posts').select(playable).eq('ap_id', apId).maybeSingle()
        if (data) return data as any
        await new Promise((r) => setTimeout(r, 200))
      }
      return null
    }

    const pushedAt = fixtures.peertubeFixture(tube.base, crypto.randomUUID(), 'pushedShortId')
    const pushedVideo = tube.addVideo(pushedAt, { name: 'A pushed video' })
    eq(await deliver({
      id: `${pushedAt.videoUrl}/activity`, type: 'Create', actor: f.accountUrl,
      to: pushedVideo.to, cc: pushedVideo.cc, object: pushedVideo,
    }, f.accountUrl), 202, 'the inbox takes the account\'s Create of a Video')
    const pushed = await stored(pushedAt.videoUrl)
    assert(pushed, 'the pushed Video is stored as a post')
    if (pushed) postIds.push(pushed.id)
    eq(pushed?.author?.federated_id, f.accountUrl, 'under the account')
    eq(pushed?.media_attachments?.[0]?.url, pushedAt.fragmentUrl(720), 'with the same playable attachment')
    eq(pushed?.media_attachments?.[0]?.sources?.length, 2, 'and its two sources')

    // Captions, storyboard and chapters ride on the Video row. jsonb orders object keys by length.
    const canon = (value: unknown): string => JSON.stringify(value, (_key, v) =>
      v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v)
    const tracksAt = fixtures.peertubeFixture(tube.base, crypto.randomUUID(), 'tracksShortId')
    const tracksVideo = tube.addVideo(tracksAt, { name: 'A video with captions', ...fixtures.peertubeTracks(tracksAt) })
    eq(await deliver({
      id: `${tracksAt.videoUrl}/activity`, type: 'Create', actor: f.accountUrl,
      to: tracksVideo.to, cc: tracksVideo.cc, object: tracksVideo,
    }, f.accountUrl), 202, 'the inbox takes a Video with captions, a storyboard and chapters')
    const withTracks = await stored(tracksAt.videoUrl)
    assert(withTracks, 'that Video is stored as a post')
    if (withTracks) postIds.push(withTracks.id)
    const tracksRow = withTracks?.media_attachments?.[0]
    eq(canon(tracksRow?.captions), canon([
      { lang: 'en', label: 'English', url: fixtures.captionUrl(tracksAt, 'en') },
      { lang: 'fr', label: 'French', url: fixtures.captionUrl(tracksAt, 'fr'), auto: true },
    ]), 'its row lists the WebVTT file of each language, auto-generated ones marked')
    eq(canon(tracksRow?.storyboard), canon({
      url: fixtures.storyboardUrl(tracksAt), width: 1920, height: 1080, tileWidth: 192, tileHeight: 108, tileDuration: 1,
    }), 'its storyboard, tile seconds read from PT1S')
    eq(tracksRow?.chapters_url, fixtures.chaptersUrl(tracksAt), 'and its chapters collection')

    const soundAt = fixtures.peertubeFixture(tube.base, crypto.randomUUID(), 'audioWebShortId')
    const soundVideo = tube.addVideo(soundAt, { name: 'Sound in the web video, picture in the playlist' })
    const kinds = (...values: string[]) => values.map((value) => ({ type: 'PropertyValue', name: 'ffprobe_codec_type', value }))
    soundVideo.url.find((link: any) => link.mediaType === 'application/x-mpegURL').tag.push(...fixtures.fragmentTags(soundAt, 0, 0, ['audio']))
    soundVideo.url.push({
      type: 'Link', mediaType: 'video/mp4', href: `${tube.base}/static/web-videos/${soundAt.uuid}-0.mp4`, height: 0, width: 0,
      attachment: kinds('audio'),
    })
    eq(await deliver({
      id: `${soundAt.videoUrl}/activity`, type: 'Create', actor: f.accountUrl,
      to: soundVideo.to, cc: soundVideo.cc, object: soundVideo,
    }, f.accountUrl), 202, 'the inbox takes a Video whose one web video is sound alone')
    const sound = await stored(soundAt.videoUrl)
    assert(sound, 'that Video is stored as a post')
    if (sound) postIds.push(sound.id)
    eq(sound?.media_attachments?.[0]?.url, soundAt.fragmentUrl(720), 'it plays the 720p fragmented file, not the sound file')

    const announcedAt = fixtures.peertubeFixture(tube.base, crypto.randomUUID(), 'announcedShortId')
    tube.addVideo(announcedAt, { name: 'An announced video' })
    const announceId = `${announcedAt.videoUrl}/announces/2`
    eq(await deliver({
      id: announceId, type: 'Announce', actor: f.channelUrl, object: announcedAt.videoUrl,
      to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [`${f.channelUrl}/followers`, `${f.accountUrl}/followers`],
    }, f.channelUrl), 202, 'the inbox takes the channel\'s Announce of a Video')
    const announced = await stored(announcedAt.videoUrl)
    assert(announced, 'the announced Video is fetched and stored', { gets: tube.gets.slice(-6) })
    if (announced) postIds.push(announced.id)
    eq(announced?.author?.federated_id, f.accountUrl, 'under the account')
    eq(announced?.media_attachments?.[0]?.url, announcedAt.fragmentUrl(720), 'playable')
    const boostRow = await stored(announceId)
    assert(boostRow, 'the channel\'s boost of it is stored')
    if (boostRow) postIds.unshift(boostRow.id)
    eq(boostRow?.author?.federated_id, f.channelUrl, 'as the channel\'s')

    // A row of 1.9.9: the thumbnail as an image, the watch page as a link with its preview.
    const oldAt = fixtures.peertubeFixture(tube.base, crypto.randomUUID(), 'storedBeforeShortId')
    tube.addVideo(oldAt, { name: 'Stored before the player' })
    const old = await db.from('posts').insert({
      author_id: author.id, ap_id: oldAt.videoUrl, ap_type: 'Video', url: oldAt.watchUrl, visibility: 'public', is_local: false,
      content: [{ type: 'text', text: 'Stored before the player' }, { type: 'url', url: oldAt.watchUrl }],
      media_attachments: [{ type: 'Image', mediaType: 'image/jpeg', url: oldAt.thumbnailUrl, description: 'Stored before the player' }],
      metadata: { embeds: { [oldAt.watchUrl]: { url: oldAt.watchUrl, title: 'Stored before the player' } } },
      created_at: new Date(Date.now() - 86_400_000).toISOString(),
    }).select('id').single()
    if (old.error || !old.data) return void ctx.fail('seed a Video row as 1.9.9 stored it', old.error?.message)
    postIds.push(old.data.id)
    const counts = await ctx.post(`${ctx.localUrl}/fetch-reactions`, { 'Content-Type': 'application/json' },
      JSON.stringify({ post_ap_id: oldAt.videoUrl, post_id: old.data.id }))
    eq(counts.status, 200, 'the counts of the old row are read, as when it is shown')
    const upgraded = await stored(oldAt.videoUrl)
    eq(upgraded?.media_attachments?.length, 1, 'the old row keeps one attachment')
    eq(upgraded?.media_attachments?.[0]?.type, 'Video', 'now the video')
    eq(upgraded?.media_attachments?.[0]?.url, oldAt.fragmentUrl(720), 'playable')
    eq(upgraded?.media_attachments?.[0]?.preview_url, oldAt.thumbnailUrl, 'with the thumbnail as its poster')
    eq((upgraded?.content as any[] | undefined)?.some((part) => part.type === 'url'), false, 'and without the page link')
    eq(Object.keys(upgraded?.metadata?.embeds ?? { missing: 1 }).length, 0, 'or its preview')
    eq(upgraded?.updated_at, upgraded?.created_at, 'and does not read as edited')

    // A row of 1.9.10: the player without captions, storyboard or chapters.
    const playerAt = fixtures.peertubeFixture(tube.base, crypto.randomUUID(), 'storedPlayerShortId')
    tube.addVideo(playerAt, { name: 'Stored with its player', ...fixtures.peertubeTracks(playerAt) })
    const playerContent = [{ type: 'text', text: 'Stored with its player' }]
    const playerRow = await db.from('posts').insert({
      author_id: author.id, ap_id: playerAt.videoUrl, ap_type: 'Video', url: playerAt.watchUrl, visibility: 'public', is_local: false,
      content: playerContent,
      media_attachments: [{
        type: 'Video', mediaType: 'video/mp4', url: playerAt.fragmentUrl(720), preview_url: playerAt.thumbnailUrl, duration: 113,
        sources: [{ url: playerAt.fragmentUrl(720), mediaType: 'video/mp4' }, { url: playerAt.playlistUrl, mediaType: 'application/x-mpegURL' }],
      }],
      created_at: new Date(Date.now() - 86_400_000).toISOString(),
    }).select('id').single()
    if (playerRow.error || !playerRow.data) return void ctx.fail('seed a Video row as 1.9.10 stored it', playerRow.error?.message)
    postIds.push(playerRow.data.id)
    const playerCounts = await ctx.post(`${ctx.localUrl}/fetch-reactions`, { 'Content-Type': 'application/json' },
      JSON.stringify({ post_ap_id: playerAt.videoUrl, post_id: playerRow.data.id }))
    eq(playerCounts.status, 200, 'the counts of the 1.9.10 row are read, as when it is shown')
    const withPlayer = await stored(playerAt.videoUrl)
    eq(withPlayer?.media_attachments?.[0]?.captions?.length, 2, 'the row gets its captions')
    eq(withPlayer?.media_attachments?.[0]?.storyboard?.url, fixtures.storyboardUrl(playerAt), 'its storyboard')
    eq(withPlayer?.media_attachments?.[0]?.chapters_url, fixtures.chaptersUrl(playerAt), 'and its chapters')
    eq(canon(withPlayer?.content), canon(playerContent), 'its text as stored')
    eq(withPlayer?.updated_at, withPlayer?.created_at, 'and it does not read as edited')

    // Reply -> comment.
    const reply = await alice.from('posts').insert({
      author_id: ctx.ids.alice, visibility: 'public', is_local: true, in_reply_to: video.id,
      content: [{ type: 'text', text: 'Great video' }],
    }).select('id').single()
    if (reply.error || !reply.data) return void ctx.fail('alice replies to the video', reply.error?.message)
    postIds.push(reply.data.id)
    const replied = (await runPost(reply.data.id)).filter((o) => o.type === 'Create')
    eq(replied.length, 1, 'the reply reaches the instance once')
    eq(replied[0]?.url, '/inbox', 'at its shared inbox')
    eq(replied[0]?.recorded, true, `PeerTube stores the reply as a comment${replied[0]?.reason ? ` (${replied[0].reason})` : ''}`)
    eq(tube.comments[0]?.inReplyTo, f.videoUrl, 'the comment answers the video')
    eq(tube.comments[0]?.attributedTo, aliceUrl, 'the comment is alice\'s')
    eq(tube.comments[0]?.id, `https://${ctx.instanceDomain}/posts/${reply.data.id}`, 'its id is the post PeerTube fetched')

    // Favourite -> like, and its removal.
    await db.from('federated_instances').upsert({ domain: tubeHost, software: 'peertube' }, { onConflict: 'domain' })
    forgetInstanceSoftware(tubeHost)
    const favourite = await db.from('post_interactions').insert({
      post_id: video.id, user_id: ctx.ids.alice, interaction_type: 'favorite', is_local: true,
    }).select('id').single()
    if (favourite.error || !favourite.data) return void ctx.fail('alice favourites the video', favourite.error?.message)
    const job = { interaction_id: favourite.data.id, interaction_type: 'favorite', post_id: video.id, user_id: ctx.ids.alice, implied: false }
    let mark = tube.captured.length
    await handleReactionJob({ type: 'create', ...job })
    const liked = await outcomes(mark)
    eq(liked.map((o) => o.type).join(' '), 'Like', 'the favourite is one Like')
    eq(liked[0]?.url, '/accounts/framasoft/inbox', 'at the account\'s inbox')
    eq(liked[0]?.body?.object, f.videoUrl, 'of the video')
    eq(liked[0]?.recorded, true, `PeerTube records the like${liked[0]?.reason ? ` (${liked[0].reason})` : ''}`)
    eq([...tube.likes.values()].join(' '), aliceUrl, 'under alice')

    await db.from('post_interactions').delete().eq('id', favourite.data.id)
    mark = tube.captured.length
    await handleReactionJob({ type: 'delete', ...job })
    const unliked = await outcomes(mark)
    eq(unliked.map((o) => `${o.type}:${o.body?.object?.type}`).join(' '), 'Undo:Like', 'removing it is the Undo of that Like')
    eq(unliked[0]?.recorded, true, `PeerTube removes the like${unliked[0]?.reason ? ` (${unliked[0].reason})` : ''}`)
    eq(tube.likes.size, 0, 'no like is left')

    // Boost -> Announce.
    const boost = await alice.from('posts').insert({
      author_id: ctx.ids.alice, visibility: 'public', is_local: true, is_federated: true,
      content: [{ type: 'text', text: '' }],
      metadata: { reblog_of: video.id },
    }).select('id').single()
    if (boost.error || !boost.data) return void ctx.fail('alice boosts the video', boost.error?.message)
    postIds.push(boost.data.id)
    const boosted = (await runPost(boost.data.id)).filter((o) => o.type === 'Announce')
    eq(boosted.length, 1, 'the boost reaches the instance once')
    eq(boosted[0]?.url, '/inbox', 'at its shared inbox')
    eq(boosted[0]?.body?.object, f.videoUrl, 'as an Announce of the video')
    eq(boosted[0]?.valid, true, 'PeerTube\'s validator takes the Announce')
    eq(boosted[0]?.reason, 'announces by accounts are not supported', 'PeerTube records a share from a Group or Application only')

    eq(tube.captured.every((d) => d.body?.type !== 'EmojiReact'), true, 'no EmojiReact was sent to PeerTube')
  } finally {
    tap.close()
    await tube.stop()
    if (messageIds.length) await db.from('messages').delete().in('id', messageIds)
    await db.from('post_interactions').delete().eq('user_id', ctx.ids.alice).in('post_id', postIds.length ? postIds : ['00000000-0000-0000-0000-000000000000'])
    for (const id of [...postIds].reverse()) await db.from('posts').delete().eq('id', id)
    await db.from('profiles').delete().in('federated_id', [f.accountUrl, f.channelUrl])
    await db.from('federated_instances').delete().eq('domain', tubeHost)
    forgetInstanceSoftware(tubeHost)
  }
}
