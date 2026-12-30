// Federation round trips against a real database.
//
// The local instance is the federation backend's own Express app
// (`createApp()` from federation-backend/src/server.ts) talking to the
// Postgres + PostgREST stack raised by e2e/federation/stack.sh. The remote
// instance is the peer server below: it publishes an actor document with a
// real RSA key and records what is delivered to its inboxes.
//
// Nothing is stubbed. Activities are signed with draft-cavage HTTP
// signatures, the local instance fetches the peer's key over HTTP to verify
// them, and every assertion reads a row back through PostgREST.
//
// Reports cross in both directions: the peer's instance actor sends a signed
// Flag that becomes a report owned by the peer's domain, and a forwarded local
// report reaches the peer as a Flag signed by the local instance actor, which
// the peer checks against the actor document the local instance publishes.
// A report about a message in a server goes to the server's Group inbox and
// the Group's Resolve comes back, each way (cases/serverReports.ts).
// A member this instance's staff remove from a server hosted elsewhere, or who leaves it when
// staff block it, sends the Group their own Leave, and a blocked server's relays are dropped
// (cases/instanceServerTools.ts).
//
// Two paths carry the defects this harness exists to catch:
//   - public.federated_voice_calls, whose column set an inbound
//     harmony:VoiceCallInvite writes directly;
//   - the DM delivery path's choice of inbox URL, asserted from the request
//     the peer actually received.
//
// Posts and DM messages by visibility: unsigned, signed by the peer (a follower and a DM
// participant, its user key and its instance actor, as Mastodon and Misskey fetch on
// receipt) and signed by a second instance with no follower and no participant.
//
// Authorized fetch: an object and an actor of the peer are served only to a GET
// signed by a local actor, 400 Missing signature otherwise. The local instance
// signs every GET as its instance actor, the key fetch that verifies an inbound
// signature included. Inbound RFC 9421 signatures (Signature-Input) are
// verified on GETs and deliveries alike.
//
// Private servers are exercised from both sides, one real instance each way:
//   - hosting: the local instance serves a private server; the peer reads it
//     with GETs signed by a member, a non-member, its instance actor, or
//     nothing;
//   - reading: the peer hosts a private Group; the local proxy and sync fetch
//     it signed as the requesting local member, which the peer verifies
//     against that member's published key.
// Remote follow, votes on remote polls, follows of Lemmy communities (FEP-1b12) and thread
// contexts (FEP-7888) run against a community host of their own (cases/remoteInteractions.ts).
// A PeerTube video link in a chat message becomes a playable post card, and a reply, favourite
// and boost of it pass PeerTube's own inbox checks at a stand-in instance (cases/peertube.ts).
// A Mastodon quote of a local post, its QuoteRequest and Create in either order, is accepted,
// stored as a quote and notifies the quoted author once (cases/notif.ts).
// Reply chains fetched from a second instance, and parents fetched after their replies, are
// read back as a timeline reads them (cases/social.ts).
// Activities whose actor is a Group (Join answers, channel Update, message
// Delete) are signed with that Group's own key, each way (cases/groupActor.ts),
// and so is its Remove of a member from another instance (cases/memberRemoval.ts).
// Bot, webhook and bridged messages are the Group's Notes with harmony:author, each way
// (cases/groupAuthored.ts).
// Server directories are published and read, signed, and a listed Group is joined from one
// (cases/discovery.ts).
// An invite link to a server on another Harmony instance is stored as that server's card, read
// from the host's invite answer (cases/remoteInviteCard.ts).
// NodeInfo nodeName, the instance actor's name, the invite, Drive link and post pages and
// /instance-info carry the stored instance name (cases/instanceName.ts).
// The instance's federation switches refuse, drop and close against the peer
// (cases/federationSwitches.ts).
// A sticker leaves as a rawContent part beside its image and a described Document, arrives on a
// copy as the peer's sticker, and crosses in DMs by harmony:sticker (cases/stickers.ts).
// A remote stranger's DM stops at the recipient's setting (cases/dmPolicy.ts).
// A remote DM stops at a block of its sender, and passes after the unblock (cases/dmBlocks.ts).
// An endpoint failing for 7 days is dead and keeps its follows; a signed request from its domain
// makes it live again (cases/deadEndpoint.ts).
// A remote Delete of a DM leaves the recipient's conversation preview (cases/dmDeletePreview.ts).
// A remote group invite adds the person it names to the group's copy (cases/groupInvites.ts).
// A chat poll is held by the server's host or the DM's author; copies take its counts, and votes
// are Mastodon's vote Notes, each way (cases/polls.ts).
// A server's pins, roles, members' roles and channel order, and the instance staff role on an
// actor, reach the member instance's copy, each way (cases/copyDisplay.ts), and so do its custom
// emojis (cases/copyEmojis.ts).
// A channel's encryption and privacy reach the copy each way, and a host refuses another instance's
// join to an encrypted voice channel (cases/channelHostFlags.ts).
// A forum crosses as a text channel with harmony:forum; its posts' tags and pins cross on their
// ChatThreads, the host relays a copy's post to the other copies, and its moderators' changes leave
// as the Group's Updates (cases/forumChannels.ts).
// A member's activities reach the other member instances as the Group's
// Announce, with a third instance each way (cases/groupRelay.ts), and threads
// are dereferenced under their channel's read rules (cases/threadRoutes.ts).
// What a signed activity may name against what it acts on, hosting and reading (cases/inboundAuthority.ts).
// What a client or anonymous caller may name, under RLS and through the routes (cases/clientAuthority.ts).
// A thread emptied by a deletion goes with its last message here and leaves as the Group's
// Delete; a copy's thread waits for its Group's Delete (cases/emptyThread.ts).
// A member's forum post settles with its first message under its ChatThread, held or read from
// its creator's instance, or waits for it; no thread takes another's parent;
// a thread's Delete takes its messages only with harmony:withMessages (cases/forumStubs.ts). A
// post another member's reply opens first settles under its own creator, keeping the messages
// their authors could send there (cases/forumReplyFirst.ts).
// A copy before 1.9.10 is told of each message a deleted thread took (cases/threadDeleteOlderCopies.ts),
// through the delivery queue, paced, after live deliveries; its version is its NodeInfo at most an
// hour old (cases/threadDeletePacing.ts).
// A Drive link's file leaves to a host that takes it as a link, once, never to the public audience
// by a server share, with its link (cases/driveLinkAuthors.ts); the host takes it without Attach
// Files, and a link by file id carries no public file (cases/driveLinkHosts.ts); a host whose
// NodeInfo no longer names 1.9.10 gets the link alone (cases/driveLinkRollback.ts). In a DM the
// file goes to a Harmony recipient alone (cases/dmDriveLinks.ts).
// A forum post settles only under a ChatThread naming its forum under the server's Group, and a
// member without Send Messages opens none no ChatThread settles (cases/forumStubChannel.ts).
// A remote thread whose name the host's AutoMod blocks opens nothing (cases/threadNameAutomod.ts).
// A post card names an author on the post's own host only (cases/linkPreviewAuthor.ts).
// An account's first signed send and reads of its actor at once give it one key (cases/accountKeys.ts).
// A member of another instance lists and runs a server's slash commands through its host, and the
// answer comes back signed by the Group, each way (cases/botCommands.ts).
// The proxy authenticates its caller with a Supabase JWT; roundtrip.ts signs
// those itself and gateway.conf answers /auth/v1/user (auth-user-shim.sql).
//
// Voice crosses in both directions too, against the stack's LiveKit, which
// stands in for both instances' SFUs:
//   - a DM call the local instance hosts: the peer's user is rung, fetches its
//     token from /api/livekit/federated-token signed with its own key, and
//     accepts; a DM call the peer hosts: fx_bob accepts and the local instance
//     fetches fx_bob's token from the peer, signed with fx_bob's key;
//   - a voice channel of the peer's Group joined by fx_bob, and one of the
//     hosted private server joined by the peer's user;
//   - voice moderation of a member of the other instance, from the server's
//     Group, each way (cases/voiceModerationFederation.ts).
// Each ends with both sides' tokens joined to the same LiveKit room over its
// signalling WebSocket.
//
// Not covered: the BullMQ worker, Redis (the rate limiters fall back to their
// in-memory store), Realtime delivery (user events stay in realtime.messages
// and are read back through realtime-shim.sql; the voice presence broadcast is
// answered 501) and media. The signed-GET and reading cases fetch the local
// actor's key back over HTTP to verify signatures.
//
// Run: e2e/federation/stack.sh verify
//
// HMFED_BACKEND_ROOT points the run at a copy of federation-backend/ - used to
// mutate backend source without touching the checkout. HMFED_LOG_LEVEL raises
// the backend's log level above the default `error`.

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { caseFollowApproval } from './cases/followApproval.ts'
import { runOutboundFederationCases } from './cases/outboundFederation.ts'
import { caseInboundPosts } from './cases/inbound-posts.ts'
import { caseRemoteReplies } from './cases/remoteReplies.ts'
import { caseQuotes } from './cases/quotes.ts'
import { caseEmojiOrigin } from './cases/emojiOrigin.ts'
import { caseProfileEmojis } from './cases/profileEmojis.ts'
import { caseChannelReactionUndo } from './cases/channelReactionUndo.ts'
import { caseQuoteNotifications } from './cases/notif.ts'
import { caseSoundboardTokenGrants } from './cases/soundboardTokens.ts'
import { caseVoiceModeration } from './cases/voiceModeration.ts'
import { caseVoiceModerationFederation } from './cases/voiceModerationFederation.ts'
import { caseVoicePresenceRefresh } from './cases/voicePresenceRefresh.ts'
import { caseGroupActor, deliver as deliverSigned } from './cases/groupActor.ts'
import { caseActivities } from './cases/activities.ts'
import { caseChannelPermissions } from './cases/channelPermissions.ts'
import { casePrivateCategories } from './cases/privateCategories.ts'
import { caseGroupRelay } from './cases/groupRelay.ts'
import { caseThreadRoutes } from './cases/threadRoutes.ts'
import { caseEmptyThread } from './cases/emptyThread.ts'
import { caseThreadDeleteMessages } from './cases/threadDeleteMessages.ts'
import { caseApConformance } from './cases/apConformance.ts'
import { caseInstanceName } from './cases/instanceName.ts'
import { caseApInbound } from './cases/apInbound.ts'
import { caseRemoteInteractions } from './cases/remoteInteractions.ts'
import { casePeerTube } from './cases/peertube.ts'
import { caseAccountMoveImport } from './cases/accountMoveImport.ts'
import { caseMemberRemoval } from './cases/memberRemoval.ts'
import { caseSystemEvents } from './cases/systemEvents.ts'
import { caseGroupAuthored } from './cases/groupAuthored.ts'
import { caseDriveLinks } from './cases/driveLinks.ts'
import { caseFederationSwitches } from './cases/federationSwitches.ts'
import { caseCopyAuthority } from './cases/copyAuthority.ts'
import { caseServerReports } from './cases/serverReports.ts'
import { caseHostStaff } from './cases/hostStaff.ts'
import { caseInstanceServerTools } from './cases/instanceServerTools.ts'
import { caseCopyDisplay } from './cases/copyDisplay.ts'
import { caseCopyEmojis } from './cases/copyEmojis.ts'
import { caseServerWelcome } from './cases/serverWelcome.ts'
import { caseChannelHostFlags } from './cases/channelHostFlags.ts'
import { caseForumChannels } from './cases/forumChannels.ts'
import { caseThreadAuthority } from './cases/threadAuthority.ts'
import { caseStickers } from './cases/stickers.ts'
import { caseDiscovery } from './cases/discovery.ts'
import { caseRemoteInviteCard } from './cases/remoteInviteCard.ts'
import { caseSocial } from './cases/social.ts'
import { casePolls } from './cases/polls.ts'
import { caseDmPolicy } from './cases/dmPolicy.ts'
import { caseDmBlocks } from './cases/dmBlocks.ts'
import { caseDeadEndpoint } from './cases/deadEndpoint.ts'
import { caseGroupInvites } from './cases/groupInvites.ts'
import { caseDmDeletePreview } from './cases/dmDeletePreview.ts'
import { caseInboundAuthority } from './cases/inboundAuthority.ts'
import { caseClientAuthority } from './cases/clientAuthority.ts'
import { caseClaimedFields } from './cases/claimedFields.ts'
import { caseRoomBoundaries } from './cases/roomBoundaries.ts'
import { caseForumStubs } from './cases/forumStubs.ts'
import { caseDriveLinkAuthors } from './cases/driveLinkAuthors.ts'
import { caseDriveLinkHosts } from './cases/driveLinkHosts.ts'
import { caseForumReplyFirst } from './cases/forumReplyFirst.ts'
import { caseThreadDeleteOlderCopies } from './cases/threadDeleteOlderCopies.ts'
import { caseThreadDeletePacing } from './cases/threadDeletePacing.ts'
import { caseDmDriveLinks } from './cases/dmDriveLinks.ts'
import { caseDriveLinkRollback } from './cases/driveLinkRollback.ts'
import { caseForumStubChannel } from './cases/forumStubChannel.ts'
import { caseLinkPreviewAuthor } from './cases/linkPreviewAuthor.ts'
import { caseThreadNameAutomod } from './cases/threadNameAutomod.ts'
import { caseDeliveryLanes } from './cases/deliveryLanes.ts'
import { caseForumReplyReadFailure } from './cases/forumReplyReadFailure.ts'
import { caseLinkPreviewForgedId } from './cases/linkPreviewForgedId.ts'
import { caseBotLinkPreview } from './cases/botLinkPreview.ts'
import { caseRoleColorForms } from './cases/roleColorForms.ts'
import { caseAccountKeys } from './cases/accountKeys.ts'
import { caseBotCommands } from './cases/botCommands.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_ROOT = process.env.HMFED_BACKEND_ROOT ?? path.resolve(__dirname, '../../federation-backend')

const INSTANCE_DOMAIN = 'local.hmfed.test'

// Fixed so a failure names a row.
const ALICE = 'fed00000-0000-0000-0000-000000000001' // local, sends the DM
const BOB = 'fed00000-0000-0000-0000-000000000002' // local, receives calls and DMs
const REMOTE = 'fed00000-0000-0000-0000-000000000003' // mirror of the peer's user
const CAROL = 'fed00000-0000-0000-0000-000000000004' // local, member of nothing
const CONVERSATION = 'fed00000-0000-0000-0000-000000000010'
// fx_bob <-> the peer's user: a federated call rings only a DM partner.
const CALL_CONVERSATION = 'fed00000-0000-0000-0000-000000000011'
// The calling instance's own conversation id, named by its room.
const PEER_CONVERSATION = 'fed00000-0000-0000-0000-0000000000aa'
const PEER_ROOM = `federated-dm-${PEER_CONVERSATION}-1700000000000`

// auth.users rows seeded by auth-user-shim.sql.
const ALICE_AUTH = 'fed0a000-0000-0000-0000-000000000001'
const BOB_AUTH = 'fed0a000-0000-0000-0000-000000000002'
const CAROL_AUTH = 'fed0a000-0000-0000-0000-000000000003'

// Hosted here: a private server whose `secret` channel @everyone cannot view,
// with the peer's user as an accepted member; and a public server.
const PRIV_SERVER = 'fed00000-0000-0000-0000-000000000020'
const PRIV_GENERAL = 'fed00000-0000-0000-0000-000000000021'
const PRIV_SECRET = 'fed00000-0000-0000-0000-000000000022'
const PUB_SERVER = 'fed00000-0000-0000-0000-000000000030'
const PUB_GENERAL = 'fed00000-0000-0000-0000-000000000031'
// A message the peer's member sent into PRIV_GENERAL, the row this instance stored for it, and a
// local reply to it.
const PEER_SENT_ID = 'fed00000-0000-0000-0000-0000000000c1'
const PEER_SENT_ROW = 'fed00000-0000-0000-0000-0000000000c2'
const PEER_SENT_REPLY = 'fed00000-0000-0000-0000-0000000000c3'
// fx_bob's messages in the peer's channel, as this instance stored them when he sent them.
const BOB_OLDER_HOST = { id: 'fed00000-0000-0000-0000-0000000000c4', hostId: 'fed00000-0000-0000-0000-0000000000c5', text: 'bob on an older host' }
const BOB_NEWER_HOST = { id: 'fed00000-0000-0000-0000-0000000000c6', text: 'bob on a 1.9.0 host' }

// Hosted by the peer: a private Group with fx_bob as a member. REMOTE_REF is
// the local reference row, keyed by the Group's UUID as a join would key it.
const REMOTE_REF = 'fed00000-0000-0000-0000-000000000040'
const REMOTE_CHANNEL = 'fed00000-0000-0000-0000-000000000041'
const REMOTE_CHANNEL_NEW = 'fed00000-0000-0000-0000-000000000042'

// A local post the peer reports.
const ALICE_POST = 'fed00000-0000-0000-0000-000000000050'

// Voice channels: one in the peer's Group, two in the hosted private server,
// the second hidden from @everyone.
const REMOTE_VOICE = 'fed00000-0000-0000-0000-000000000043'
const PRIV_VOICE = 'fed00000-0000-0000-0000-000000000023'
const PRIV_VOICE_HIDDEN = 'fed00000-0000-0000-0000-000000000024'

// Posts by fx_alice in each visibility; the peer's user follows fx_alice and is the
// direct post's recipient. DM_MESSAGE is a federated message of CONVERSATION.
const POST_PUBLIC = 'fed00000-0000-0000-0000-000000000060'
const POST_UNLISTED = 'fed00000-0000-0000-0000-000000000061'
const POST_FOLLOWERS = 'fed00000-0000-0000-0000-000000000062'
const POST_DIRECT = 'fed00000-0000-0000-0000-000000000063'
const DM_MESSAGE = 'fed00000-0000-0000-0000-000000000064'

// A local post the peer reacts to, and a peer note fx_bob reacts to.
const REACTED_POST = 'fed00000-0000-0000-0000-000000000070'
const PEER_NOTE_POST = 'fed00000-0000-0000-0000-000000000071'
const COUNTED_POST = 'fed00000-0000-0000-0000-000000000072'
const CACHED_POST = 'fed00000-0000-0000-0000-000000000073'

// REPORTING

let failures = 0
function pass(msg: string) {
  console.log(`  ok    ${msg}`)
}
function fail(msg: string, detail?: unknown) {
  failures += 1
  console.log(`  FAIL  ${msg}`)
  if (detail !== undefined) console.log(`        ${detail}`)
}
function assert(cond: unknown, msg: string, detail?: unknown) {
  cond ? pass(msg) : fail(msg, detail)
}
function eq(actual: unknown, expected: unknown, msg: string) {
  assert(actual === expected, msg, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// STACK ENV

function loadStackEnv(): Record<string, string> {
  const file = path.join(__dirname, 'stack.env')
  if (!fs.existsSync(file)) throw new Error('e2e/federation/stack.env missing - run: e2e/federation/stack.sh up')
  const out: Record<string, string> = {}
  for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (m) out[m[1]] = m[2]
  }
  return out
}

// PEER INSTANCE
//
// Bound on every interface: federation code reaches it through the compose
// network's bridge address, which the SSRF guard treats as external, and
// never through loopback.

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

function rsaKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

class Peer {
  readonly key = rsaKeyPair()
  // A second user with no membership anywhere, and the instance actor.
  readonly strangerKey = rsaKeyPair()
  readonly instanceKey = rsaKeyPair()
  // A user whose actor document, like every object of an instance in
  // authorized fetch mode, is served only to a signed GET.
  readonly secureKey = rsaKeyPair()
  // The private Group's own key, published in its document to every caller.
  readonly groupKey = rsaKeyPair()

  readonly captured: Captured[] = []
  // GETs to the authorized-fetch object and actor, in arrival order.
  readonly secureGetRequests: Captured[] = []
  readonly secureActorGets: Captured[] = []
  // GETs to the peer-hosted private Group and its channel, in arrival order.
  readonly groupGetRequests: Captured[] = []
  // POSTs to the peer's /api/livekit/federated-token, and the rooms it hosts:
  // room name -> the local actor it rang there.
  readonly tokenRequests: Captured[] = []
  readonly hostedRooms = new Map<string, string>()
  livekit: LiveKit | null = null
  // GET routes a case module serves; true when it answered.
  extraGet?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean
  // POST routes a case module serves; true when it answered.
  extraPost?: (req: http.IncomingMessage, raw: Buffer, res: http.ServerResponse) => boolean
  // Items a case module adds to the private channel's collection page.
  extraChannelItems: Record<string, unknown>[] = []
  // Properties a case module sets on the Group document a member is served.
  extraGroupFields: Record<string, unknown> = {}
  actorFetches = 0
  private server?: http.Server
  base = ''
  secureNoteUrl = ''
  // The local instance's real listen address, needed to resolve the signing
  // actor's key (the composed https://<domain> URL does not resolve).
  localUrl = ''

  get actorUrl() {
    return `${this.base}/users/fx_remote`
  }
  get personalInbox() {
    return `${this.base}/users/fx_remote/inbox`
  }
  get sharedInbox() {
    return `${this.base}/inbox`
  }
  get strangerUrl() {
    return `${this.base}/users/fx_stranger`
  }
  get instanceActorUrl() {
    return `${this.base}/actor`
  }
  get secureActorUrl() {
    return `${this.base}/users/fx_secure`
  }
  get groupUrl() {
    return `${this.base}/servers/${REMOTE_REF}`
  }
  channelUrl(id: string) {
    return `${this.groupUrl}/channels/${id}`
  }
  get remoteNoteUrl() {
    return `${this.base}/messages/fed00000-0000-0000-0000-0000000000f1`
  }
  /** Capability URL of the remote note's image, issued to this instance. */
  get remoteMediaUrl() {
    return `${this.base}/media/c/${REMOTE_CHANNEL}/peer.png?to=${INSTANCE_DOMAIN}&sig=peer`
  }

  async start(host: string): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        if (req.method === 'GET' && this.extraGet?.(req, res)) return
        if (req.method === 'GET' && req.url === '/users/fx_remote') {
          this.actorFetches += 1
          res.writeHead(200, { 'Content-Type': 'application/activity+json' })
          res.end(
            JSON.stringify({
              '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
              id: this.actorUrl,
              type: 'Person',
              preferredUsername: 'fx_remote',
              inbox: this.personalInbox,
              endpoints: { sharedInbox: this.sharedInbox },
              publicKey: {
                id: `${this.actorUrl}#main-key`,
                owner: this.actorUrl,
                publicKeyPem: this.key.publicKey,
              },
            }),
          )
          return
        }
        if (req.method === 'GET' && req.url === '/users/fx_stranger') {
          this.sendActor(res, this.strangerUrl, 'Person', 'fx_stranger', this.strangerKey.publicKey)
          return
        }
        if (req.method === 'GET' && req.url === '/actor') {
          this.sendActor(res, this.instanceActorUrl, 'Application', 'remote.test', this.instanceKey.publicKey)
          return
        }
        if (
          req.method === 'GET' &&
          (req.url === `/servers/${REMOTE_REF}` ||
            req.url === `/servers/${REMOTE_REF}/channels/${REMOTE_CHANNEL}/messages?page=1`)
        ) {
          this.groupGetRequests.push({
            method: req.method,
            url: req.url ?? '',
            headers: req.headers as Record<string, string>,
            raw,
          })
          void this.handleGroupGet(req, res)
          return
        }
        if (req.method === 'POST' && this.extraPost?.(req, raw, res)) return
        if (req.method === 'POST' && req.url === '/api/livekit/federated-token') {
          this.tokenRequests.push({
            method: req.method,
            url: req.url ?? '',
            headers: req.headers as Record<string, string>,
            raw,
          })
          void this.handleTokenRequest(req, raw, res)
          return
        }
        // Authorized-fetch object and actor: served only to a GET carrying a
        // valid HTTP signature from a local actor.
        if (req.method === 'GET' && req.url === '/objects/secure-note') {
          this.secureGetRequests.push({
            method: req.method,
            url: req.url ?? '',
            headers: req.headers as Record<string, string>,
            raw,
          })
          void this.handleSecureGet(req, res)
          return
        }
        if (req.method === 'GET' && req.url === '/users/fx_secure') {
          this.secureActorGets.push({
            method: req.method,
            url: req.url ?? '',
            headers: req.headers as Record<string, string>,
            raw,
          })
          void this.requireLocalSignature(req, res).then((ok) => {
            if (ok) this.sendActor(res, this.secureActorUrl, 'Person', 'fx_secure', this.secureKey.publicKey)
          })
          return
        }
        if (req.method === 'POST') {
          this.captured.push({
            method: req.method,
            url: req.url ?? '',
            headers: req.headers as Record<string, string>,
            raw,
          })
          res.writeHead(202, { 'Content-Type': 'application/json' })
          res.end('{"message":"accepted"}')
          return
        }
        res.writeHead(404).end()
      })
    })
    await new Promise<void>((resolve) => this.server!.listen(0, '0.0.0.0', resolve))
    const port = (this.server!.address() as { port: number }).port
    this.base = `http://${host}:${port}`
    this.secureNoteUrl = `${this.base}/objects/secure-note`
  }

  /**
   * Authorized fetch: the signature is verified against the signing actor's
   * published key, fetched back from the local instance. A missing signature
   * is 400 Missing signature, as some authorized-fetch servers answer; an invalid one
   * is 401. True when the request may be served.
   */
  private async requireLocalSignature(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const signature = req.headers.signature as string | undefined
    if (!signature) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end('{"code":400,"message":"Missing signature"}')
      return false
    }
    if (!(await this.verifyLocalSignature(req, signature))) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end('{"error":"authorized fetch requires a valid signature"}')
      return false
    }
    return true
  }

  /** The authorized-fetch object. */
  private async handleSecureGet(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!(await this.requireLocalSignature(req, res))) return

    res.writeHead(200, { 'Content-Type': 'application/activity+json' })
    res.end(
      JSON.stringify({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: this.secureNoteUrl,
        type: 'Note',
        attributedTo: this.actorUrl,
        to: [`https://${INSTANCE_DOMAIN}/users/fx_bob`],
        published: new Date().toISOString(),
        content: '<p>secure note behind authorized fetch</p>',
      }),
    )
  }

  private async verifyLocalSignature(req: http.IncomingMessage, signature: string): Promise<boolean> {
    return (await this.localSigner(req, signature)) !== null
  }

  /**
   * Actor URL of the local user whose key signed this GET, fetched back from
   * the local instance and checked; null for anything else.
   */
  private async localSigner(req: http.IncomingMessage, signature: string | undefined): Promise<string | null> {
    if (!signature) return null
    try {
      const params = parseSignatureHeader(signature)
      if (!params.keyId || !params.headers || !params.signature) return null
      if (params.headers !== '(request-target) host date') return null
      if (!req.url || !req.headers.host || !req.headers.date) return null

      // keyId minus fragment: https://<domain>/users/<name>#main-key
      const actorUrl = params.keyId.split('#')[0]
      if (!actorUrl.startsWith(`https://${INSTANCE_DOMAIN}/users/`)) return null
      const actor = await getJson(actorUrl.replace(`https://${INSTANCE_DOMAIN}`, this.localUrl))
      const pem = actor?.publicKey?.publicKeyPem
      if (!pem) return null

      const signingString = [
        `(request-target): get ${req.url}`,
        `host: ${req.headers.host}`,
        `date: ${req.headers.date}`,
      ].join('\n')

      return crypto.createVerify('SHA256').update(signingString).verify(pem, params.signature, 'base64')
        ? actorUrl
        : null
    } catch {
      return null
    }
  }

  /**
   * Actor URL of the local user whose key signed this POST, digest included,
   * fetched back from the local instance; null for anything else.
   */
  async localPostSigner(req: http.IncomingMessage, raw: Buffer): Promise<string | null> {
    try {
      const params = parseSignatureHeader(String(req.headers.signature ?? ''))
      if (params.headers !== '(request-target) host date digest' || !params.keyId || !params.signature) return null
      const digest = `SHA-256=${crypto.createHash('sha256').update(raw).digest('base64')}`
      if (req.headers.digest !== digest || !req.headers.host || !req.headers.date) return null

      const actorUrl = params.keyId.split('#')[0]
      if (!actorUrl.startsWith(`https://${INSTANCE_DOMAIN}/users/`)) return null
      const actor = await getJson(actorUrl.replace(`https://${INSTANCE_DOMAIN}`, this.localUrl))
      const pem = actor?.publicKey?.publicKeyPem
      if (!pem) return null

      const signingString = [
        `(request-target): post ${req.url}`,
        `host: ${req.headers.host}`,
        `date: ${req.headers.date}`,
        `digest: ${digest}`,
      ].join('\n')
      return crypto.createVerify('SHA256').update(signingString).verify(pem, params.signature, 'base64')
        ? actorUrl
        : null
    } catch {
      return null
    }
  }

  /**
   * The peer's /api/livekit/federated-token, with the rules a Harmony caller
   * instance applies: a signed request whose actorId is the signer, for a room
   * this peer rang that actor in.
   */
  private async handleTokenRequest(req: http.IncomingMessage, raw: Buffer, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const signer = await this.localPostSigner(req, raw)
    let body: any = null
    try {
      body = JSON.parse(raw.toString('utf-8'))
    } catch {
      body = null
    }
    if (!signer) return reply(401, { error: 'signature required' })
    if (body?.actorId !== signer) return reply(403, { error: 'actorId does not match the signing key owner' })
    if (!this.livekit || body?.roomType !== 'dm_call' || this.hostedRooms.get(body?.roomName) !== signer) {
      return reply(403, { error: 'Not authorized for this room' })
    }
    const token = await this.livekit.mint(`federated:${signer}`, body.roomName)
    reply(200, { token, wsUrl: this.livekit.url, roomName: body.roomName, identity: `federated:${signer}` })
  }

  private sendActor(res: http.ServerResponse, id: string, type: string, name: string, publicKeyPem: string) {
    res.writeHead(200, { 'Content-Type': 'application/activity+json' })
    res.end(
      JSON.stringify({
        '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
        id,
        type,
        preferredUsername: name,
        inbox: `${id}/inbox`,
        publicKey: { id: `${id}#main-key`, owner: id, publicKeyPem },
      }),
    )
  }

  /**
   * The peer's private Group, with the rules the local instance applies to
   * its own: fx_bob, the one member, gets the Group with its channels and
   * the channel's messages; any other caller gets the Group stub and 404s.
   */
  private async handleGroupGet(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const signer = await this.localSigner(req, req.headers.signature as string | undefined)
    const member = signer === `https://${INSTANCE_DOMAIN}/users/fx_bob`

    if (req.url === `/servers/${REMOTE_REF}`) {
      const group: Record<string, unknown> = {
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: this.groupUrl,
        type: 'Group',
        name: 'Peer private',
        inbox: `${this.groupUrl}/inbox`,
        discoverable: false,
        // A 1.8.12 host: Flags naming its messages reach the server's moderators.
        'harmony:acceptsReports': true,
        publicKey: { id: `${this.groupUrl}#main-key`, owner: this.groupUrl, publicKeyPem: this.groupKey.publicKey },
      }
      if (member) {
        group.members = `${this.groupUrl}/members`
        group.attributedTo = this.actorUrl
        group['harmony:channels'] = [
          { id: this.channelUrl(REMOTE_CHANNEL), localId: REMOTE_CHANNEL, name: 'peer-general', type: 'harmony:TextChannel', channelType: 'text', order: 0 },
          { id: this.channelUrl(REMOTE_CHANNEL_NEW), localId: REMOTE_CHANNEL_NEW, name: 'peer-added', type: 'harmony:TextChannel', channelType: 'text', order: 1 },
        ]
        Object.assign(group, this.extraGroupFields)
      }
      res.writeHead(200, { 'Content-Type': 'application/activity+json' })
      res.end(JSON.stringify(group))
      return
    }

    if (!member) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{"error":"Channel not found"}')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/activity+json' })
    res.end(
      JSON.stringify({
        '@context': 'https://www.w3.org/ns/activitystreams',
        id: `${this.channelUrl(REMOTE_CHANNEL)}/messages?page=1`,
        type: 'OrderedCollectionPage',
        orderedItems: [
          {
            type: 'Note',
            id: this.remoteNoteUrl,
            attributedTo: this.actorUrl,
            content: 'peer private message',
            context: this.channelUrl(REMOTE_CHANNEL),
            published: new Date().toISOString(),
            attachment: [{ type: 'Document', mediaType: 'image/png', url: this.remoteMediaUrl, name: 'peer.png' }],
            'harmony:rawContent': [
              { type: 'text', text: 'peer private message' },
              { type: 'file', fileType: 'image', url: this.remoteMediaUrl, fileName: 'peer.png' },
            ],
          },
          ...this.extraChannelItems,
        ],
      }),
    )
  }

  async stop() {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()))
  }
}

// SIGNED DELIVERY TO THE LOCAL INSTANCE
//
// Mirrors SignatureService.signRequest: (request-target), host, date and
// digest, draft-cavage parameter form. Written out rather than imported so a
// change to the signer cannot silently change both sides of the round trip.

function signedHeaders(targetUrl: string, bodyString: string, privateKey: string, keyId: string) {
  const u = new URL(targetUrl)
  const date = new Date().toUTCString()
  const digest = `SHA-256=${crypto.createHash('sha256').update(bodyString).digest('base64')}`
  const signingString = [
    `(request-target): post ${u.pathname}${u.search}`,
    `host: ${u.host}`,
    `date: ${date}`,
    `digest: ${digest}`,
  ].join('\n')
  const signature = crypto.createSign('SHA256').update(signingString).sign(privateKey, 'base64')
  return {
    Host: u.host,
    Date: date,
    Digest: digest,
    'Content-Type': 'application/activity+json',
    Signature: [
      `keyId="${keyId}"`,
      'algorithm="rsa-sha256"',
      'headers="(request-target) host date digest"',
      `signature="${signature}"`,
    ].join(','),
  }
}

// RFC 9421 signature as Fedify signs first and Mastodon 4.7 signs a retry:
// @method, @target-uri and, with a body, content-digest (RFC 9530);
// rsa-v1_5-sha256. Written out, like signedHeaders, rather than imported.
function rfc9421Headers(
  method: string,
  targetUrl: string,
  body: string | null,
  privateKey: string,
  keyId: string,
  covered?: string[],
): Record<string, string> {
  const u = new URL(targetUrl)
  const headers: Record<string, string> = { Host: u.host, Accept: 'application/activity+json' }
  const components = covered ?? (body === null ? ['@method', '@target-uri'] : ['@method', '@target-uri', 'content-digest'])
  if (body !== null) {
    headers['Content-Type'] = 'application/activity+json'
    headers['Content-Digest'] = `sha-256=:${crypto.createHash('sha256').update(body).digest('base64')}:`
  }
  const params = `(${components.map((c) => `"${c}"`).join(' ')});created=${Math.floor(Date.now() / 1000)};keyid="${keyId}";alg="rsa-v1_5-sha256"`
  const value = (c: string) =>
    c === '@method' ? method
      : c === '@target-uri' ? `${u.protocol}//${u.host}${u.pathname}${u.search}`
        : headers[Object.keys(headers).find((k) => k.toLowerCase() === c) ?? '']
  const base = [...components.map((c) => `"${c}": ${value(c)}`), `"@signature-params": ${params}`].join('\n')
  const signature = crypto.sign('sha256', Buffer.from(base), { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING })
  headers['Signature-Input'] = `sig1=${params}`
  headers.Signature = `sig1=:${signature.toString('base64')}:`
  return headers
}

// node:http, not fetch: the Host header is signed, and fetch owns it.
function post(
  targetUrl: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: string }> {
  const u = new URL(targetUrl)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

// Signed GET as a remote actor: (request-target), host and date, the set
// SignatureService.signRequest produces for a GET.
function signedGetHeaders(targetUrl: string, privateKey: string, keyId: string): Record<string, string> {
  const u = new URL(targetUrl)
  const date = new Date().toUTCString()
  const signingString = [`(request-target): get ${u.pathname}${u.search}`, `host: ${u.host}`, `date: ${date}`].join('\n')
  const signature = crypto.createSign('SHA256').update(signingString).sign(privateKey, 'base64')
  return {
    Host: u.host,
    Date: date,
    Accept: 'application/activity+json',
    Signature: [
      `keyId="${keyId}"`,
      'algorithm="rsa-sha256"',
      'headers="(request-target) host date"',
      `signature="${signature}"`,
    ].join(','),
  }
}

// node:http GET with caller-controlled headers (Host is signed).
function get(
  targetUrl: string,
  headers: Record<string, string> = { Accept: 'application/activity+json' },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; json: any }> {
  const u = new URL(targetUrl)
  return new Promise((resolve, reject) => {
    http
      .get({ host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, headers }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf-8')
          let json: any = null
          try {
            json = JSON.parse(body)
          } catch {
            json = null
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json })
        })
      })
      .on('error', reject)
  })
}

// HS256 access token for a local user, verified by PostgREST behind /auth/v1/user.
function userToken(authUserId: string, secret: string): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: authUserId,
    role: 'authenticated',
    aud: 'authenticated',
    iat: now,
    exp: now + 3600,
  })}`
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`
}

// Parse a draft-cavage Signature header. Quoted values may contain commas and
// `=` (keyId is a URI, signature is base64), so a naive split(',') corrupts
// them. Mirrors SignatureService.parseSignatureHeader.
function parseSignatureHeader(signature: string): Record<string, string> {
  const parts: Record<string, string> = {}
  const re = /([A-Za-z0-9]+)\s*=\s*(?:"([^"]*)"|([^,]*))/g
  let m: RegExpExecArray | null
  while ((m = re.exec(signature)) !== null) {
    parts[m[1]] = m[2] !== undefined ? m[2] : (m[3] ?? '').trim()
  }
  return parts
}

// GET a JSON document over plain http (node:http, so the ephemeral port and
// path are under our control).
function getJson(url: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    http
      .get(
        {
          host: u.hostname,
          port: u.port,
          path: `${u.pathname}${u.search}`,
          headers: { Accept: 'application/activity+json' },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')))
            } catch (e) {
              reject(e)
            }
          })
        },
      )
      .on('error', reject)
  })
}

// LIVEKIT
//
// One LiveKit server stands in for both instances' SFUs: the local backend
// issues tokens with the stack's key, and the peer mints its own with the same
// key. A token is accepted when LiveKit answers its signalling WebSocket with a
// join naming the token's room and identity.

interface LiveKitJoin {
  room: string
  identity: string
  close: () => void
}

class LiveKit {
  private readonly sdk: any
  private readonly protocol: any

  constructor(
    readonly url: string,
    private readonly key: string,
    private readonly secret: string,
  ) {
    // Resolved from the backend's dependencies, as the backend itself loads them.
    const load = createRequire(path.join(BACKEND_ROOT, 'package.json'))
    this.sdk = load('livekit-server-sdk')
    this.protocol = load('@livekit/protocol')
  }

  mint(identity: string, room: string): Promise<string> {
    const at = new this.sdk.AccessToken(this.key, this.secret, { identity, ttl: '10m' })
    at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true })
    return at.toJwt()
  }

  /** Claims of a token signed with the stack's key; null for any other signature. */
  claims(token: unknown): any {
    if (typeof token !== 'string') return null
    const [header, payload, sig] = token.split('.')
    const expected = crypto.createHmac('sha256', this.secret).update(`${header}.${payload}`).digest('base64url')
    if (!sig || sig !== expected) return null
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'))
  }

  join(token: string): Promise<LiveKitJoin> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${this.url}/rtc?access_token=${encodeURIComponent(token)}&auto_subscribe=1&sdk=js&protocol=15`)
      ws.binaryType = 'arraybuffer'
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error('no join response within 10 s'))
      }, 10_000)
      ws.onmessage = (event) => {
        try {
          const msg = this.protocol.SignalResponse.fromBinary(new Uint8Array(event.data as ArrayBuffer))
          if (msg.message?.case !== 'join') return
          clearTimeout(timer)
          const join = msg.message.value
          resolve({ room: join.room?.name ?? '', identity: join.participant?.identity ?? '', close: () => ws.close() })
        } catch (e) {
          clearTimeout(timer)
          ws.close()
          reject(e)
        }
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error('LiveKit refused the signalling connection'))
      }
    })
  }

  async participants(room: string): Promise<string[]> {
    const rooms = new this.sdk.RoomServiceClient(this.url.replace(/^ws/, 'http'), this.key, this.secret)
    return (await rooms.listParticipants(room)).map((p: any) => p.identity).sort()
  }
}

interface RoomToken {
  who: string
  token: unknown
  identity: string
}

/**
 * Both tokens carry the stack's signature and name `room`, and LiveKit seats
 * both identities in it at once.
 */
async function bothInRoom(lk: LiveKit, room: string, a: RoomToken, b: RoomToken, label: string) {
  for (const side of [a, b]) {
    const claims = lk.claims(side.token)
    assert(
      claims?.sub === side.identity && claims?.video?.room === room && claims?.video?.roomJoin === true,
      `${side.who}'s token is for ${label} as ${side.identity}`,
      JSON.stringify(claims),
    )
  }
  const joined: LiveKitJoin[] = []
  try {
    for (const side of [a, b]) {
      const join = await lk.join(side.token as string)
      joined.push(join)
      assert(
        join.room === room && join.identity === side.identity,
        `LiveKit admits ${side.who} to ${label}`,
        `${join.identity} in ${join.room}`,
      )
    }
    const seated = await lk.participants(room)
    assert(
      seated.includes(a.identity) && seated.includes(b.identity),
      `LiveKit holds both sides in ${label} at once`,
      JSON.stringify(seated),
    )
  } catch (e) {
    fail(`LiveKit admits both sides to ${label}`, (e as Error)?.message ?? e)
  } finally {
    joined.forEach((j) => j.close())
  }
}

// FIXTURE

async function seed(db: SupabaseClient, peer: Peer) {
  const peerHost = new URL(peer.base).host

  // Delete before insert: ids are fixed and the tables cascade from profiles.
  await db.from('servers').delete().in('id', [PRIV_SERVER, PUB_SERVER, REMOTE_REF])
  await db.from('profiles').delete().in('id', [ALICE, BOB, REMOTE, CAROL])

  const { error } = await db.from('profiles').insert([
    {
      id: ALICE,
      auth_user_id: ALICE_AUTH,
      username: 'fx_alice',
      display_name: 'Alice',
      domain: INSTANCE_DOMAIN,
      federated_id: `https://${INSTANCE_DOMAIN}/users/fx_alice`,
      inbox_url: `https://${INSTANCE_DOMAIN}/users/fx_alice/inbox`,
      is_local: true,
    },
    {
      id: BOB,
      auth_user_id: BOB_AUTH,
      username: 'fx_bob',
      display_name: 'Bob',
      domain: INSTANCE_DOMAIN,
      federated_id: `https://${INSTANCE_DOMAIN}/users/fx_bob`,
      inbox_url: `https://${INSTANCE_DOMAIN}/users/fx_bob/inbox`,
      is_local: true,
    },
    {
      id: CAROL,
      auth_user_id: CAROL_AUTH,
      username: 'fx_carol',
      display_name: 'Carol',
      domain: INSTANCE_DOMAIN,
      federated_id: `https://${INSTANCE_DOMAIN}/users/fx_carol`,
      inbox_url: `https://${INSTANCE_DOMAIN}/users/fx_carol/inbox`,
      is_local: true,
    },
    {
      // public_key is absent: the inbox fetches it from the peer's actor
      // document to verify the first signature.
      id: REMOTE,
      username: 'fx_remote',
      display_name: 'Remote',
      domain: peerHost,
      federated_id: peer.actorUrl,
      inbox_url: peer.personalInbox,
      shared_inbox_url: peer.sharedInbox,
      is_local: false,
    },
  ])
  if (error) throw new Error(`seed profiles: ${error.message}`)

  await db.from('conversations').delete().in('id', [CONVERSATION, CALL_CONVERSATION])
  const conv = await db
    .from('conversations')
    .insert([
      { id: CONVERSATION, type: 'direct', created_by: ALICE },
      { id: CALL_CONVERSATION, type: 'direct', created_by: BOB },
    ])
  if (conv.error) throw new Error(`seed conversation: ${conv.error.message}`)

  const parts = await db.from('conversation_participants').insert([
    { conversation_id: CONVERSATION, user_id: ALICE },
    { conversation_id: CONVERSATION, user_id: REMOTE },
    { conversation_id: CALL_CONVERSATION, user_id: BOB },
    { conversation_id: CALL_CONVERSATION, user_id: REMOTE },
  ])
  if (parts.error) throw new Error(`seed participants: ${parts.error.message}`)
}

async function must(what: string, p: PromiseLike<{ data: any; error: { message: string } | null }>): Promise<any> {
  const { data, error } = await p
  if (error) throw new Error(`${what}: ${error.message}`)
  return data
}

async function seedServers(db: SupabaseClient, peer: Peer) {
  const peerHost = new URL(peer.base).host

  // A bulk insert sends every key of every row: a key absent from a row is
  // NULL there, not the column default.
  await must('seed servers', db.from('servers').insert([
    // Federation off closes a server to other instances (20261025100002).
    { id: PRIV_SERVER, name: 'Hosted private', owner: ALICE, public: false, is_local_server: true, federation_enabled: true },
    { id: PUB_SERVER, name: 'Hosted public', owner: ALICE, public: true, is_local_server: true, federation_enabled: true },
    {
      id: REMOTE_REF,
      name: 'Peer private',
      owner: ALICE,
      public: false,
      is_local_server: false,
      federation_enabled: true,
      ap_id: peer.groupUrl,
      federation_inbox_url: `${peer.groupUrl}/inbox`,
      federation_domain: peerHost,
      host_domain: peerHost,
    },
  ]))

  await must('seed channels', db.from('channels').insert([
    { id: PRIV_GENERAL, server_id: PRIV_SERVER, name: 'general', type: 0 },
    { id: PRIV_SECRET, server_id: PRIV_SERVER, name: 'secret', type: 0 },
    { id: PUB_GENERAL, server_id: PUB_SERVER, name: 'general', type: 0 },
    { id: REMOTE_CHANNEL, server_id: REMOTE_REF, name: 'peer-general', type: 0, is_remote: true, ap_id: peer.channelUrl(REMOTE_CHANNEL) },
  ]))

  // @everyone loses VIEW_CHANNEL (bit 1) on `secret`.
  const everyone = await must('everyone role', db
    .from('server_roles').select('id').eq('server_id', PRIV_SERVER).eq('is_default', true).single())
  await must('seed override', db.from('channel_permission_overrides').insert({
    channel_id: PRIV_SECRET,
    target_type: 'role',
    role_id: everyone.id,
    allow_permissions: 0,
    deny_permissions: 2,
  }))

  await must('seed memberships', db.from('user_servers').insert([
    { server_id: PRIV_SERVER, user_id: REMOTE, status: 'accepted', member_instance: peerHost },
    { server_id: REMOTE_REF, user_id: BOB, status: 'accepted', member_instance: INSTANCE_DOMAIN },
  ]))

  await must('seed channel messages', db.from('messages').insert([
    { channel_id: PRIV_GENERAL, user_id: ALICE, content: [
      { type: 'text', text: 'private general message' },
      { type: 'file', fileType: 'image', path: `c/${PRIV_GENERAL}/meme.png`, fileName: 'meme.png', mimeType: 'image/png' },
    ] },
    { channel_id: PRIV_SECRET, user_id: ALICE, content: [{ type: 'text', text: 'private secret message' }] },
    { channel_id: PUB_GENERAL, user_id: ALICE, content: [
      { type: 'text', text: 'public general message' },
      { type: 'file', fileType: 'image', path: `c/${PUB_GENERAL}/meme.png`, fileName: 'meme.png', mimeType: 'image/png' },
    ] },
  ]))
  await must('seed the peer\'s message', db.from('messages').insert({
    id: PEER_SENT_ROW, channel_id: PRIV_GENERAL, user_id: REMOTE, content: [{ type: 'text', text: 'sent from the peer' }],
    metadata: { ap_id: `${peer.base}/messages/${PEER_SENT_ID}`, federated: true }, federation_status: 'skipped',
  }))
  await must('seed a reply to the peer\'s message', db.from('messages').insert({
    id: PEER_SENT_REPLY, channel_id: PRIV_GENERAL, user_id: ALICE, reply_to: PEER_SENT_ROW,
    content: [{ type: 'text', text: 'reply to the peer' }],
  }))
}

// ACTIVITIES

function voiceInvite(peer: Peer, apId: string, published: string) {
  return {
    '@context': ['https://www.w3.org/ns/activitystreams', 'https://harmony.social/ns/voice'],
    id: apId,
    type: 'harmony:VoiceCallInvite',
    actor: peer.actorUrl,
    to: [`https://${INSTANCE_DOMAIN}/users/fx_bob`],
    published,
    object: {
      type: 'harmony:VoiceCall',
      id: `${apId}#object`,
      callType: 'video',
      // Minted by the calling instance; this instance stores its own
      // conversation with the caller instead.
      conversationId: 'remote-room-7f3c',
      livekitUrl: 'wss://livekit.remote.example',
      roomName: PEER_ROOM,
    },
  }
}

// CASES

async function caseVoiceInvite(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninbound harmony:VoiceCallInvite -> federated_voice_calls')

  const apId = `${peer.actorUrl}#call-${crypto.randomUUID()}`
  const published = new Date().toISOString()
  const activity = voiceInvite(peer, apId, published)
  const body = JSON.stringify(activity)
  const target = `${localUrl}/users/fx_bob/inbox`

  const res = await post(target, signedHeaders(target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
  eq(res.status, 202, 'signed invite is accepted (202)')

  assert(peer.actorFetches >= 1, 'the inbox fetched the peer actor document for its public key', peer.actorFetches)

  const { data: rows, error } = await db.from('federated_voice_calls').select('*').eq('ap_id', apId)
  if (error) {
    fail('federated_voice_calls readable', error.message)
    return apId
  }
  eq(rows?.length, 1, 'exactly one federated_voice_calls row')
  const row = rows?.[0]
  if (!row) return apId

  eq(row.caller_id, REMOTE, 'caller_id is the mirrored profile of the remote caller')
  eq(row.caller_federated_id, peer.actorUrl, 'caller_federated_id is the actor URL')
  eq(row.recipient_id, BOB, 'recipient_id is the addressed local profile')
  eq(row.call_type, 'video', 'call_type comes from object.callType')
  eq(row.conversation_id, CALL_CONVERSATION, 'conversation_id is the local DM shared with the caller')
  eq(row.livekit_url, 'wss://livekit.remote.example', 'livekit_url comes from the invite')
  eq(row.room_name, PEER_ROOM, 'room_name comes from the invite')
  eq(row.status, 'pending', 'status is pending')

  const ringMs = new Date(row.expires_at).getTime() - Date.parse(published)
  assert(ringMs > 30_000 && ringMs <= 120_000, 'expires_at is one ring timeout after the invite', `${ringMs}ms`)

  const { data: stored } = await db.from('ap_activities').select('ap_type, status, is_local').eq('ap_id', apId)
  eq(stored?.[0]?.ap_type, 'harmony:VoiceCallInvite', 'the activity is stored under its own type')
  eq(stored?.[0]?.status, 'completed', 'the activity is marked completed')
  eq(stored?.[0]?.is_local, false, 'the stored activity is not local')

  const { data: cached } = await db.from('ap_actor_cache').select('ap_id').eq('ap_id', peer.actorUrl)
  eq(cached?.length, 1, 'the fetched actor document is cached')

  return apId
}

async function caseRedelivery(db: SupabaseClient, peer: Peer, localUrl: string, apId: string) {
  console.log('\nredelivery of the same invite')

  const activity = voiceInvite(peer, apId, new Date().toISOString())
  const body = JSON.stringify(activity)
  const target = `${localUrl}/users/fx_bob/inbox`

  const res = await post(target, signedHeaders(target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
  eq(res.status, 202, 'redelivery is acknowledged (202)')
  assert(
    JSON.parse(res.body).message === 'Activity already processed',
    'redelivery is refused by the claim guard',
    res.body,
  )

  const { data: rows } = await db.from('federated_voice_calls').select('id').eq('ap_id', apId)
  eq(rows?.length, 1, 'redelivery adds no second call row')
}

async function caseTamperedBody(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninvite whose body changed after signing')

  const apId = `${peer.actorUrl}#call-${crypto.randomUUID()}`
  const activity = voiceInvite(peer, apId, new Date().toISOString())
  const signedBody = JSON.stringify(activity)
  activity.object.roomName = 'attacker-room'
  const sentBody = JSON.stringify(activity)
  const target = `${localUrl}/users/fx_bob/inbox`

  const res = await post(
    target,
    signedHeaders(target, signedBody, peer.key.privateKey, `${peer.actorUrl}#main-key`),
    sentBody,
  )
  eq(res.status, 401, 'a digest that does not match the body is rejected (401)')

  const { data: rows } = await db.from('federated_voice_calls').select('id').eq('ap_id', apId)
  eq(rows?.length, 0, 'nothing is written for a rejected activity')

  const { data: stored } = await db.from('ap_activities').select('ap_id').eq('ap_id', apId)
  eq(stored?.length, 0, 'a rejected activity is not stored')
}

async function caseUnsharedInvite(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninvite to a user the caller shares no DM with, or naming a channel room')

  const target = `${localUrl}/users/fx_carol/inbox`
  const toCarol = voiceInvite(peer, `${peer.actorUrl}#call-${crypto.randomUUID()}`, new Date().toISOString())
  toCarol.to = [`https://${INSTANCE_DOMAIN}/users/fx_carol`]
  let body = JSON.stringify(toCarol)
  let res = await post(target, signedHeaders(target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
  eq(res.status, 202, 'the invite is acknowledged (202)')
  let { data: rows } = await db.from('federated_voice_calls').select('id').eq('ap_id', toCarol.id)
  eq(rows?.length, 0, 'a user with no DM shared with the caller is not rung')

  const channelRoom = voiceInvite(peer, `${peer.actorUrl}#call-${crypto.randomUUID()}`, new Date().toISOString())
  channelRoom.object.roomName = `channel-${PRIV_GENERAL}`
  const bobTarget = `${localUrl}/users/fx_bob/inbox`
  body = JSON.stringify(channelRoom)
  res = await post(bobTarget, signedHeaders(bobTarget, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
  eq(res.status, 202, 'the channel-room invite is acknowledged (202)')
  ;({ data: rows } = await db.from('federated_voice_calls').select('id').eq('ap_id', channelRoom.id))
  eq(rows?.length, 0, 'an invite naming a channel room is not stored')
}

async function caseVoiceAccept(db: SupabaseClient, peer: Peer, localUrl: string, callApId: string) {
  console.log('\ninbound harmony:VoiceCallAccept/End from the caller -> status')

  const send = async (type: string) => {
    const activity = {
      '@context': ['https://www.w3.org/ns/activitystreams', 'https://harmony.social/ns/voice'],
      id: `${peer.actorUrl}#${type}-${crypto.randomUUID()}`,
      type,
      actor: peer.actorUrl,
      to: [`https://${INSTANCE_DOMAIN}/users/fx_bob`],
      object: callApId,
      published: new Date().toISOString(),
    }
    const body = JSON.stringify(activity)
    const target = `${localUrl}/users/fx_bob/inbox`
    return post(target, signedHeaders(target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
  }
  const status = async () => {
    const { data: rows } = await db.from('federated_voice_calls').select('status').eq('ap_id', callApId)
    return rows?.[0]?.status
  }

  eq((await send('harmony:VoiceCallAccept')).status, 202, 'signed accept is acknowledged (202)')
  eq(await status(), 'pending', 'the caller cannot accept its own call; only the invited recipient does')

  eq((await send('harmony:VoiceCallEnd')).status, 202, 'signed end is acknowledged (202)')
  eq(await status(), 'ended', 'the caller ends its own call')
}

async function caseInboundDM(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninbound Create Note (direct) -> messages')

  const noteId = `${peer.base}/notes/${crypto.randomUUID()}`
  const published = new Date().toISOString()
  const activity = {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${peer.actorUrl}#create-${crypto.randomUUID()}`,
    type: 'Create',
    actor: peer.actorUrl,
    published,
    to: [`https://${INSTANCE_DOMAIN}/users/fx_bob`],
    cc: [],
    object: {
      id: noteId,
      type: 'Note',
      attributedTo: peer.actorUrl,
      published,
      content: '<p>dm from the peer</p>',
      to: [`https://${INSTANCE_DOMAIN}/users/fx_bob`],
      cc: [],
      directMessage: true,
    },
  }
  const body = JSON.stringify(activity)
  const target = `${localUrl}/users/fx_bob/inbox`

  const res = await post(target, signedHeaders(target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
  eq(res.status, 202, 'signed DM is accepted (202)')

  const { data: rows, error } = await db
    .from('messages')
    .select('id, user_id, conversation_id, content, metadata')
    .contains('metadata', { ap_id: noteId })
  if (error) {
    fail('messages readable', error.message)
    return
  }
  eq(rows?.length, 1, 'exactly one message row for the note')
  const row = rows?.[0]
  if (!row) return

  eq(row.user_id, REMOTE, 'the message is attributed to the mirrored remote profile')
  assert(row.metadata?.federated === true, 'the message is marked federated', JSON.stringify(row.metadata))
  assert(
    JSON.stringify(row.content).includes('dm from the peer'),
    'the note content reached the message row',
    JSON.stringify(row.content),
  )

  const { data: participants } = await db
    .from('conversation_participants')
    .select('user_id')
    .eq('conversation_id', row.conversation_id)
  const ids = (participants ?? []).map((p) => p.user_id).sort()
  assert(
    ids.length === 2 && ids.includes(REMOTE) && ids.includes(BOB),
    'the DM lands in a conversation holding sender and recipient',
    JSON.stringify(ids),
  )
}

async function caseOutboundDM(db: SupabaseClient, peer: Peer, backend: Backend) {
  console.log('\noutbound DM -> the recipient\'s personal inbox, signed')

  const before = peer.captured.length
  const insert = await db
    .from('messages')
    .insert({
      conversation_id: CONVERSATION,
      user_id: ALICE,
      content: [{ type: 'text', text: 'dm from alice to the peer' }],
    })
    .select('*')
    .single()
  if (insert.error) {
    fail('insert the outbound DM', insert.error.message)
    return
  }

  await backend.handleNewDM(insert.data)

  const delivered = peer.captured.slice(before)
  eq(delivered.length, 1, 'the peer received exactly one delivery')
  const req = delivered[0]
  if (!req) return

  // inbox_url over shared_inbox_url: a DM addresses one actor. Both are set on
  // the seeded profile and they differ, so the wrong precedence shows up here.
  eq(req.url, '/users/fx_remote/inbox', 'delivery goes to the personal inbox, not the shared inbox')

  const sent = JSON.parse(req.raw.toString('utf-8'))
  eq(sent.type, 'Create', 'the delivered activity is a Create')
  eq(sent.actor, `https://${INSTANCE_DOMAIN}/users/fx_alice`, 'the activity is attributed to the local sender')
  eq(sent.object?.type, 'Note', 'the object is a Note')
  assert(sent.object?.directMessage === true, 'the note is flagged as a direct message', JSON.stringify(sent.object))
  assert(
    Array.isArray(sent.to) && sent.to.length === 1 && sent.to[0] === peer.actorUrl,
    'the activity is addressed to the remote actor',
    JSON.stringify(sent.to),
  )
  assert(
    JSON.stringify(sent.object?.content).includes('dm from alice to the peer'),
    'the message text reached the note',
    JSON.stringify(sent.object?.content),
  )

  eq(req.headers.digest, backend.createDigest(req.raw), 'Digest covers the bytes the peer received')

  const verification = await backend.verifySignature(
    req.headers.signature,
    req.headers,
    'POST',
    req.url,
    req.raw,
  )
  assert(verification.verified, 'the delivered signature verifies against the sender key', JSON.stringify(verification))
  eq(
    verification.actorUrl,
    `https://${INSTANCE_DOMAIN}/users/fx_alice`,
    'the signing key belongs to the sender',
  )

  const { data: queued } = await db
    .from('federation_delivery_queue')
    .select('target_inbox_url, status')
    .eq('sender_id', ALICE)
  eq(queued?.length, 0, 'an accepted delivery leaves nothing queued for retry')

  const { data: stored } = await db.from('messages').select('metadata').eq('id', insert.data.id).single()
  eq(
    stored?.metadata?.ap_id,
    `https://${INSTANCE_DOMAIN}/messages/${insert.data.id}`,
    'the sent message records the ap_id it was published under',
  )
}

async function caseSignedGet(peer: Peer, localUrl: string, db: SupabaseClient) {
  console.log('\noutbound GET against authorized fetch -> signed as the instance actor')

  peer.localUrl = localUrl
  const before = peer.secureGetRequests.length

  const res = await post(
    `${localUrl}/resolve-post`,
    { 'Content-Type': 'application/json' },
    JSON.stringify({ url: peer.secureNoteUrl }),
  )
  eq(res.status, 200, 'resolve-post succeeds against a peer that answers an unsigned GET 400')

  const reqs = peer.secureGetRequests.slice(before)
  eq(reqs.length, 1, 'the peer saw one GET, with no unsigned attempt')
  const params = reqs[0]?.headers.signature ? parseSignatureHeader(reqs[0].headers.signature) : {}
  eq(params.headers, '(request-target) host date', 'the GET signs (request-target), host and date')
  eq(params.algorithm, 'rsa-sha256', 'the GET is signed rsa-sha256')
  eq(
    params.keyId,
    `https://${INSTANCE_DOMAIN}/users/instance.actor#main-key`,
    'the GET is signed by the instance actor, not a user',
  )

  const { data: row } = await db
    .from('posts')
    .select('id, ap_id, is_local')
    .eq('ap_id', peer.secureNoteUrl)
    .maybeSingle()
  assert(!!row, 'the resolved note is stored locally')
  eq(row?.is_local, false, 'the stored note is marked remote')
}

async function caseSignedOnlyActor(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninbound Follow from an actor served only to signed GETs -> key fetched signed')

  peer.localUrl = localUrl
  // The profile domain is the actor's hostname, without the peer's port, so
  // a row from an earlier run on another port holds the same username@domain.
  await db.from('profiles').delete().eq('username', 'fx_secure').eq('is_local', false)
  const before = peer.secureActorGets.length

  const activity = {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${peer.secureActorUrl}#follow-${crypto.randomUUID()}`,
    type: 'Follow',
    actor: peer.secureActorUrl,
    object: `https://${INSTANCE_DOMAIN}/users/fx_carol`,
  }
  const body = JSON.stringify(activity)
  const target = `${localUrl}/users/fx_carol/inbox`
  const res = await post(target, signedHeaders(target, body, peer.secureKey.privateKey, `${peer.secureActorUrl}#main-key`), body)
  eq(res.status, 202, 'the Follow is verified against the key behind authorized fetch (202)')

  const gets = peer.secureActorGets.slice(before)
  assert(gets.length >= 1, 'the actor document was fetched', gets.length)
  assert(
    gets.every((g) => parseSignatureHeader(g.headers.signature ?? '').keyId === `https://${INSTANCE_DOMAIN}/users/instance.actor#main-key`),
    'every actor fetch is signed by the instance actor',
    JSON.stringify(gets.map((g) => g.headers.signature ?? null)),
  )

  const { data: profile } = await db
    .from('profiles')
    .select('id, username, federated_id, public_key, is_local')
    .eq('federated_id', peer.secureActorUrl)
    .maybeSingle()
  eq(profile?.is_local, false, 'the follower is stored as a remote profile')
  eq(profile?.public_key, peer.secureKey.publicKey, 'the stored key is the one behind authorized fetch')

  const { data: follow } = await db
    .from('follows')
    .select('status')
    .eq('follower_id', profile?.id ?? '')
    .eq('following_id', CAROL)
    .maybeSingle()
  assert(!!follow, 'the follow is recorded', JSON.stringify(follow))
}

async function caseHostedPrivateServer(peer: Peer, localUrl: string) {
  console.log('\nhosted private server -> only a signed member that can view the channel reads it')

  const page = (server: string, channel: string) =>
    `${localUrl}/servers/${server}/channels/${channel}/messages?page=1`
  const signedBy = (privateKey: string, actor: string) => (url: string) =>
    get(url, signedGetHeaders(url, privateKey, `${actor}#main-key`))
  const asMember = signedBy(peer.key.privateKey, peer.actorUrl)
  const asStranger = signedBy(peer.strangerKey.privateKey, peer.strangerUrl)
  const asInstance = signedBy(peer.instanceKey.privateKey, peer.instanceActorUrl)
  const items = (res: { json: any }) => JSON.stringify(res.json?.orderedItems ?? [])

  const general = page(PRIV_SERVER, PRIV_GENERAL)
  const unsigned = await get(general)
  eq(unsigned.status, 404, 'an unsigned read of a private channel is 404')

  const member = await asMember(general)
  eq(member.status, 200, 'the signed member reads the private channel')
  assert(items(member).includes('private general message'), 'the member gets the channel messages', member.body)

  // A message a member instance sent keeps the id it arrived under, and a reply names it so: a
  // page naming it by this instance's row read on that instance as a second message.
  const memberItems = member.json?.orderedItems ?? []
  const sent = memberItems.find((n: any) => String(n.content ?? '').includes('sent from the peer'))
  eq(sent?.id, `${peer.base}/messages/${PEER_SENT_ID}`, 'a message the peer sent is named by the peer\'s id')
  const replied = memberItems.find((n: any) => String(n.content ?? '').includes('reply to the peer'))
  eq(replied?.inReplyTo, `${peer.base}/messages/${PEER_SENT_ID}`, 'a reply to it names the peer\'s id')
  assert(!items(member).includes(`/messages/${PEER_SENT_ROW}`), 'this instance\'s row id never names it', member.body)
  eq(member.headers['cache-control'], 'private, no-store', 'the private page is not cacheable')

  // A message's files reach a copy through its history page as through delivery: the
  // attachment and the raw parts carry a capability URL issued to the reader's instance.
  const peerHost = new URL(peer.base).host
  const withFile = (member.json?.orderedItems ?? []).find((n: any) => String(n.content ?? '').includes('private general message'))
  const fileUrl = (n: any) => String(n?.attachment?.[0]?.url ?? '')
  const rawFile = (n: any) => (n?.['harmony:rawContent'] ?? []).find((p: any) => p?.type === 'file')
  const memberUrl = new URL(fileUrl(withFile) || 'http://invalid/')
  assert(
    memberUrl.pathname.endsWith(`/media/c/${PRIV_GENERAL}/meme.png`) && memberUrl.searchParams.get('to') === peerHost
      && !!memberUrl.searchParams.get('sig'),
    'the history page attaches the file by a URL issued to the member\'s instance',
    JSON.stringify(withFile?.attachment ?? null),
  )
  assert(
    rawFile(withFile)?.url === fileUrl(withFile) && rawFile(withFile)?.path === undefined,
    'the raw parts carry the same URL and no storage path',
    JSON.stringify(withFile?.['harmony:rawContent'] ?? null),
  )

  const secret = await asMember(page(PRIV_SERVER, PRIV_SECRET))
  eq(secret.status, 404, 'a member without VIEW_CHANNEL on the channel gets 404')

  eq((await asStranger(general)).status, 404, 'a signed non-member gets 404')
  eq((await asInstance(general)).status, 404, 'the peer instance actor gets 404')

  const unknown = await get(page(PRIV_SERVER, 'fed00000-0000-0000-0000-0000000000ff'))
  assert(
    unknown.status === 404 && unknown.body === unsigned.body,
    'an unknown channel answers exactly as a hidden one',
    `${unknown.status} ${unknown.body} / ${unsigned.body}`,
  )

  const groupUrl = `${localUrl}/servers/${PRIV_SERVER}`
  const stub = await get(groupUrl)
  eq(stub.status, 200, 'the private Group answers an unsigned caller')
  assert(
    stub.json?.type === 'Group' && String(stub.json?.inbox).endsWith(`/servers/${PRIV_SERVER}/inbox`),
    'the stub carries the id and inbox a Join needs',
    stub.body,
  )
  eq(stub.json?.['harmony:channels'], undefined, 'the stub lists no channels')

  const full = await asMember(groupUrl)
  const listed = (full.json?.['harmony:channels'] ?? []).map((c: any) => c.localId)
  assert(
    listed.includes(PRIV_GENERAL) && !listed.includes(PRIV_SECRET),
    'the member\'s Group lists the channels it can view and no other',
    JSON.stringify(listed),
  )

  const outboxUrl = `${localUrl}/servers/${PRIV_SERVER}/outbox?page=1`
  eq((await get(outboxUrl)).status, 404, 'an unsigned read of the private outbox is 404')
  const outbox = await asMember(outboxUrl)
  assert(
    outbox.status === 200 &&
      items(outbox).includes('private general message') &&
      !items(outbox).includes('private secret message'),
    'the member\'s outbox holds only channels it can view',
    outbox.body,
  )

  const pub = await get(page(PUB_SERVER, PUB_GENERAL))
  eq(pub.status, 200, 'a public server\'s public channel still reads unsigned')
  assert(items(pub).includes('public general message'), 'the public page carries its messages', pub.body)
  const pubNote = (pub.json?.orderedItems ?? []).find((n: any) => String(n.content ?? '').includes('public general message'))
  const pubUrl = new URL(fileUrl(pubNote) || 'http://invalid/')
  assert(
    pubUrl.pathname.endsWith(`/media/c/${PUB_GENERAL}/meme.png`) && pubUrl.searchParams.get('to') === '*',
    'an unsigned reader gets the public URL of the file',
    JSON.stringify(pubNote?.attachment ?? null),
  )
  // A member's signed read of a public page names its own instance: shared caches key on it.
  eq(String(pub.headers.vary ?? '').toLowerCase().includes('signature'), true, 'the public page varies on the signature')
  assert(
    String(pub.headers['cache-control']).startsWith('public'),
    'the public page stays cacheable',
    pub.headers['cache-control'],
  )
}

async function caseProxyReadsAsMember(db: SupabaseClient, peer: Peer, localUrl: string, jwtSecret: string) {
  console.log('\nremote private channel -> the proxy signs as the requesting member')

  const proxyUrl = `${localUrl}/channels/${REMOTE_CHANNEL}/messages`
  const as = (authUserId: string) => ({
    Accept: 'application/json',
    Authorization: `Bearer ${userToken(authUserId, jwtSecret)}`,
  })
  const before = peer.groupGetRequests.length

  eq((await get(proxyUrl, { Accept: 'application/json' })).status, 401, 'the proxy refuses a caller with no session')

  const carol = await get(proxyUrl, as(CAROL_AUTH))
  eq(carol.status, 404, 'a local user who is not a member gets nothing')
  eq(peer.groupGetRequests.length, before, 'nothing reached the host for the anonymous or non-member caller')

  const bob = await get(proxyUrl, as(BOB_AUTH))
  eq(bob.status, 200, 'the member reads the remote channel through the proxy')
  eq(bob.json?.source, 'remote', 'the messages come from the host, not the local cache')
  assert(
    JSON.stringify(bob.json?.messages ?? []).includes('peer private message'),
    'the host\'s message reaches the member',
    bob.body,
  )
  const peerMessage = (bob.json?.messages ?? []).find((m: any) => JSON.stringify(m.content).includes('peer private message'))
  assert(
    Array.isArray(peerMessage?.content)
      && peerMessage.content.some((p: any) => p?.type === 'file' && p.url === peer.remoteMediaUrl),
    'the member gets the message as parts, its file included',
    JSON.stringify(peerMessage ?? null),
  )
  assert((bob.json?.changed ?? 0) >= 1, 'the proxy reports the row it cached', String(bob.json?.changed))

  const reqs = peer.groupGetRequests.slice(before)
  eq(reqs.length, 1, 'the host saw one request, signed from the start with no unsigned attempt')
  const params = reqs[0]?.headers.signature ? parseSignatureHeader(reqs[0].headers.signature) : {}
  eq(params.keyId, `https://${INSTANCE_DOMAIN}/users/fx_bob#main-key`, 'the request carries the member\'s own key')

  const noteId = peer.remoteNoteUrl.split('/').pop()!
  const cachedContent = async () => (await db.from('messages').select('content').eq('id', noteId).maybeSingle()).data?.content
  const hasFile = (content: any) => Array.isArray(content)
    && content.some((p: any) => p?.type === 'file' && p.url === peer.remoteMediaUrl && p.path === undefined)
  assert(hasFile(await cachedContent()), 'the cached row holds the file by its URL', JSON.stringify(await cachedContent()))

  // A row cached from a host that served text only gains its files on the next read.
  await must('strip the cached file', db.from('messages')
    .update({ content: [{ type: 'text', text: 'peer private message' }] }).eq('id', noteId).select('id'))
  const refill = await get(proxyUrl, as(BOB_AUTH))
  eq(refill.json?.changed, 1, 'the read reports the completed row')
  assert(hasFile(await cachedContent()), 'the row cached without its file holds it again', JSON.stringify(await cachedContent()))
  eq((await get(proxyUrl, as(BOB_AUTH))).json?.changed, 0, 'a read that changes nothing reports nothing')
}

async function caseProxyLinksOwnMessages(db: SupabaseClient, peer: Peer, localUrl: string, jwtSecret: string) {
  console.log('\nremote channel page naming a member\'s own messages -> linked to its row, never cached twice')

  const proxyUrl = `${localUrl}/channels/${REMOTE_CHANNEL}/messages`
  const as = { Accept: 'application/json', Authorization: `Bearer ${userToken(BOB_AUTH, jwtSecret)}` }
  // The app stores microseconds; a host before 1.9.0 names the message by its own row, its
  // timestamp cut to milliseconds. A 1.9.0 host names it by the id it was sent under.
  const olderAt = new Date(Date.now() - 20 * 60_000)
  const newerAt = new Date(Date.now() - 10 * 60_000)
  const micros = (d: Date) => d.toISOString().replace('Z', '417Z')
  await must('seed fx_bob\'s messages in the peer\'s channel', db.from('messages').insert([
    { id: BOB_OLDER_HOST.id, channel_id: REMOTE_CHANNEL, user_id: BOB, created_at: micros(olderAt), content: [{ type: 'text', text: BOB_OLDER_HOST.text }], metadata: { federated_to: [new URL(peer.base).host] } },
    { id: BOB_NEWER_HOST.id, channel_id: REMOTE_CHANNEL, user_id: BOB, created_at: micros(newerAt), content: [{ type: 'text', text: BOB_NEWER_HOST.text }], metadata: { federated_to: [new URL(peer.base).host] } },
  ]))
  const olderHostUrl = `${peer.base}/messages/${BOB_OLDER_HOST.hostId}`
  peer.extraChannelItems = [
    { type: 'Note', id: olderHostUrl, attributedTo: LOCAL_BOB, content: BOB_OLDER_HOST.text, context: peer.channelUrl(REMOTE_CHANNEL), published: olderAt.toISOString() },
    { type: 'Note', id: `https://${INSTANCE_DOMAIN}/messages/${BOB_NEWER_HOST.id}`, attributedTo: LOCAL_BOB, content: BOB_NEWER_HOST.text, context: peer.channelUrl(REMOTE_CHANNEL), published: newerAt.toISOString() },
  ]
  try {
    const copies = async (text: string) => ((await db.from('messages').select('id')
      .eq('channel_id', REMOTE_CHANNEL).filter('content', 'cs', JSON.stringify([{ type: 'text', text }]))).data ?? []).map((r: any) => r.id)

    for (const round of ['first', 'second']) {
      const read = await get(proxyUrl, as)
      eq(read.status, 200, `the ${round} read answers`)
      const ids = (read.json?.messages ?? []).map((m: any) => m.id)
      assert(ids.includes(BOB_OLDER_HOST.id) && ids.includes(BOB_NEWER_HOST.id),
        `the ${round} read names fx_bob's messages by his rows`, JSON.stringify(ids))
      eq(JSON.stringify(await copies(BOB_OLDER_HOST.text)), JSON.stringify([BOB_OLDER_HOST.id]), `after the ${round} read the older host's copy is not cached`)
      eq(JSON.stringify(await copies(BOB_NEWER_HOST.text)), JSON.stringify([BOB_NEWER_HOST.id]), `after the ${round} read the 1.9.0 host's naming adds nothing`)
    }
    const linked = await must('fx_bob\'s row', db.from('messages').select('metadata').eq('id', BOB_OLDER_HOST.id).single())
    eq(linked.metadata?.host_ap_id, olderHostUrl, 'his row keeps the older host\'s id for replies that name it')
    eq(linked.metadata?.ap_id, undefined, 'and stays his own: no ap_id')
  } finally {
    peer.extraChannelItems = []
  }
}

async function caseSyncSignsAsMember(db: SupabaseClient, peer: Peer, localUrl: string, jwtSecret: string) {
  console.log('\nremote private Group sync -> signed as a member, channels under their remote ids')

  const before = peer.groupGetRequests.length
  const res = await get(`${localUrl}/servers/${REMOTE_REF}/sync`, {
    Accept: 'application/json',
    Authorization: `Bearer ${userToken(BOB_AUTH, jwtSecret)}`,
  })
  eq(res.status, 200, 'the sync answers')

  const reqs = peer.groupGetRequests.slice(before)
  eq(reqs.length, 1, 'the host saw one Group fetch')
  const params = reqs[0]?.headers.signature ? parseSignatureHeader(reqs[0].headers.signature) : {}
  eq(params.keyId, `https://${INSTANCE_DOMAIN}/users/fx_bob#main-key`, 'the Group fetch is signed as the member')

  const { data: added } = await db
    .from('channels')
    .select('id, server_id, is_remote, ap_id')
    .eq('id', REMOTE_CHANNEL_NEW)
    .maybeSingle()
  assert(
    added?.server_id === REMOTE_REF && added?.is_remote === true && added?.ap_id === peer.channelUrl(REMOTE_CHANNEL_NEW),
    'the channel only a member sees is added under its remote UUID',
    JSON.stringify(added),
  )
}

// VOICE

const VOICE_CONTEXT = ['https://www.w3.org/ns/activitystreams', 'https://harmony.social/ns/voice']
const LOCAL_ALICE = `https://${INSTANCE_DOMAIN}/users/fx_alice`
const LOCAL_BOB = `https://${INSTANCE_DOMAIN}/users/fx_bob`

async function seedVoice(db: SupabaseClient, peer: Peer) {
  await must('seed voice channels', db.from('channels').insert([
    { id: PRIV_VOICE, server_id: PRIV_SERVER, name: 'voice', type: 1 },
    { id: PRIV_VOICE_HIDDEN, server_id: PRIV_SERVER, name: 'staff-voice', type: 1 },
    { id: REMOTE_VOICE, server_id: REMOTE_REF, name: 'peer-voice', type: 1, is_remote: true, ap_id: peer.channelUrl(REMOTE_VOICE) },
  ]))
  const everyone = await must('everyone role', db
    .from('server_roles').select('id').eq('server_id', PRIV_SERVER).eq('is_default', true).single())
  await must('hide staff-voice', db.from('channel_permission_overrides').insert({
    channel_id: PRIV_VOICE_HIDDEN,
    target_type: 'role',
    role_id: everyone.id,
    allow_permissions: 0,
    deny_permissions: 2,
  }))
  // authorizeVoiceChannel admits a remote actor only on a federated server.
  await must('federate the hosted server', db.from('servers').update({ federation_enabled: true }).eq('id', PRIV_SERVER))
}

/** A voice activity signed by a peer actor and posted to a local inbox. */
function peerSends(
  peer: Peer,
  target: string,
  activity: Record<string, unknown>,
  signer: { key: string; actor: string } = { key: peer.key.privateKey, actor: peer.actorUrl },
) {
  const body = JSON.stringify({ '@context': VOICE_CONTEXT, published: new Date().toISOString(), ...activity })
  return post(target, signedHeaders(target, body, signer.key, `${signer.actor}#main-key`), body)
}

async function postJson(url: string, headers: Record<string, string>, payload: unknown) {
  const res = await post(url, { 'Content-Type': 'application/json', ...headers }, JSON.stringify(payload))
  let json: any = null
  try {
    json = JSON.parse(res.body)
  } catch {
    json = null
  }
  return { ...res, json }
}

/** Events of one type Realtime would deliver on a profile's private user channel. */
async function userEvents(db: SupabaseClient, profileId: string, type: string): Promise<any[]> {
  const { data, error } = await db.rpc('hmfed_broadcasts', { p_topic: `user:${profileId}` })
  if (error) throw new Error(`hmfed_broadcasts: ${error.message}`)
  return ((data ?? []) as any[]).filter((p) => p?.type === type)
}

/** Requests the peer received at `url` since `before`, with parsed bodies. */
function deliveries(peer: Peer, before: number, url: string) {
  return peer.captured
    .slice(before)
    .filter((c) => c.url === url)
    .map((c) => ({ req: c, body: JSON.parse(c.raw.toString('utf-8')) }))
}

async function callRow(db: SupabaseClient, apId: unknown) {
  const { data } = await db
    .from('federated_voice_calls')
    .select('direction, status, caller_id, recipient_id, conversation_id, room_name')
    .eq('ap_id', apId as string)
    .maybeSingle()
  return data
}

async function caseHostedDmCall(db: SupabaseClient, peer: Peer, localUrl: string, jwtSecret: string, lk: LiveKit, backend: Backend) {
  console.log('\nDM call hosted here -> the peer\'s user takes its token from this instance and joins alice\'s room')

  const room = `federated-dm-${CONVERSATION}-${Date.now()}`
  const asAlice = { Authorization: `Bearer ${userToken(ALICE_AUTH, jwtSecret)}` }
  const before = peer.captured.length

  const invite = await postJson(`${localUrl}/api/livekit/federated-call/invite`, asAlice, {
    calleeFederatedId: peer.actorUrl,
    callType: 'voice',
    conversationId: CONVERSATION,
    roomName: room,
  })
  eq(invite.status, 200, 'alice rings the peer\'s user')
  const inviteId = invite.json?.activityId

  const sent = deliveries(peer, before, '/users/fx_remote/inbox')
  eq(sent.length, 1, 'the invite reaches the callee\'s inbox')
  eq(sent[0]?.body?.type, 'harmony:VoiceCallInvite', 'it is a harmony:VoiceCallInvite')
  eq(sent[0]?.body?.object?.roomName, room, 'it names alice\'s room')
  eq(sent[0]?.body?.object?.livekitUrl, lk.url, 'on this instance\'s LiveKit')
  if (sent[0]) {
    const v = await backend.verifySignature(sent[0].req.headers.signature, sent[0].req.headers, 'POST', sent[0].req.url, sent[0].req.raw)
    eq(v.actorUrl, LOCAL_ALICE, 'the invite is signed with alice\'s key')
  }

  const row = await callRow(db, inviteId)
  assert(
    row?.direction === 'outbound' && row?.status === 'pending' && row?.caller_id === ALICE
      && row?.recipient_id === REMOTE && row?.room_name === room && row?.conversation_id === CONVERSATION,
    'the invite is stored as an outbound call to the peer\'s user for alice\'s room',
    JSON.stringify(row),
  )

  const tokenUrl = `${localUrl}/api/livekit/federated-token`
  const ask = (key: string, actor: string, actorId: string, roomName = room) => {
    const body = JSON.stringify({ actorId, roomName, roomType: 'dm_call' })
    return post(tokenUrl, signedHeaders(tokenUrl, body, key, `${actor}#main-key`), body)
  }
  eq((await ask(peer.strangerKey.privateKey, peer.strangerUrl, peer.strangerUrl)).status, 403,
    'a signed stranger gets no token for the room')
  eq((await ask(peer.strangerKey.privateKey, peer.strangerUrl, peer.actorUrl)).status, 403,
    'a token for the callee signed with another key is refused')
  eq((await ask(peer.key.privateKey, peer.actorUrl, peer.actorUrl, `federated-dm-${CONVERSATION}-1`)).status, 403,
    'the callee gets no token for a room it was not rung to')
  const granted = await ask(peer.key.privateKey, peer.actorUrl, peer.actorUrl)
  eq(granted.status, 200, 'the callee, signing as itself, gets a token for the room while it rings')
  const callee = granted.status === 200 ? JSON.parse(granted.body) : {}
  eq(callee.roomName, room, 'the token answer names the room')
  eq(callee.wsUrl, lk.url, 'and this instance\'s LiveKit')

  const acceptRes = await peerSends(peer, `${localUrl}/users/fx_alice/inbox`, {
    type: 'harmony:VoiceCallAccept',
    id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`,
    actor: peer.actorUrl,
    to: [LOCAL_ALICE],
    object: inviteId,
  })
  eq(acceptRes.status, 202, 'the callee\'s signed accept is acknowledged (202)')
  eq((await callRow(db, inviteId))?.status, 'accepted', 'the outbound call is accepted')
  const accepted = await userEvents(db, ALICE, 'federated_call:accepted')
  assert(
    accepted.some((e) => e.callId === inviteId && e.conversationId === CONVERSATION && e.roomName === room && e.partyId === REMOTE),
    'alice hears of the accept on her private user channel',
    JSON.stringify(accepted),
  )

  const own = await postJson(`${localUrl}/api/livekit/token`, asAlice, { roomName: room, roomType: 'dm_call' })
  eq(own.status, 200, 'alice gets her own token for her room')

  await bothInRoom(
    lk,
    room,
    { who: 'alice', token: own.json?.token, identity: `federated:${LOCAL_ALICE}` },
    { who: 'the peer\'s user', token: callee.token, identity: `federated:${peer.actorUrl}` },
    'the DM call hosted here',
  )

  const endRes = await peerSends(peer, `${localUrl}/users/fx_alice/inbox`, {
    type: 'harmony:VoiceCallEnd',
    id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`,
    actor: peer.actorUrl,
    to: [LOCAL_ALICE],
    object: inviteId,
  })
  eq(endRes.status, 202, 'the callee\'s signed end is acknowledged (202)')
  eq((await callRow(db, inviteId))?.status, 'ended', 'the outbound call is ended')
  const ended = await userEvents(db, ALICE, 'federated_call:ended')
  assert(ended.some((e) => e.callId === inviteId), 'alice hears of the end', JSON.stringify(ended))
  eq((await ask(peer.key.privateKey, peer.actorUrl, peer.actorUrl)).status, 403, 'an ended call grants no further token')
}

async function casePeerHostedDmCall(db: SupabaseClient, peer: Peer, localUrl: string, jwtSecret: string, lk: LiveKit, backend: Backend) {
  console.log('\nDM call hosted by the peer -> fx_bob accepts and this instance fetches his token from the peer')

  const asBob = { Authorization: `Bearer ${userToken(BOB_AUTH, jwtSecret)}` }
  const ring = async (room: string) => {
    const apId = `${peer.actorUrl}/activities/${crypto.randomUUID()}`
    const activity = voiceInvite(peer, apId, new Date().toISOString())
    activity.object.roomName = room
    activity.object.livekitUrl = lk.url
    const body = JSON.stringify(activity)
    const target = `${localUrl}/users/fx_bob/inbox`
    const res = await post(target, signedHeaders(target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
    return { apId, status: res.status }
  }
  const accept = () => postJson(`${localUrl}/api/livekit/federated-call/accept`, asBob, {
    conversationId: CALL_CONVERSATION,
    callerFederatedId: peer.actorUrl,
  })

  const room = `federated-dm-${PEER_CONVERSATION}-${Date.now()}`
  peer.hostedRooms.set(room, LOCAL_BOB)
  const call = await ring(room)
  eq(call.status, 202, 'the peer rings fx_bob')
  const incoming = await userEvents(db, BOB, 'federated_call:incoming')
  assert(
    incoming.some((e) => e.callId === call.apId && e.conversationId === CALL_CONVERSATION && e.roomName === room),
    'fx_bob is rung on his private user channel with his own conversation',
    JSON.stringify(incoming),
  )

  const tokensBefore = peer.tokenRequests.length
  const before = peer.captured.length
  const res = await accept()
  eq(res.status, 200, 'fx_bob accepts')
  eq(res.json?.roomName, room, 'the answer names the peer\'s room')
  eq(res.json?.livekitUrl, lk.url, 'on the peer\'s LiveKit')

  const asked = peer.tokenRequests.slice(tokensBefore)
  eq(asked.length, 1, 'the peer saw one token request')
  eq(
    asked[0]?.headers.signature ? parseSignatureHeader(asked[0].headers.signature).keyId : undefined,
    `${LOCAL_BOB}#main-key`,
    'signed with fx_bob\'s own key',
  )
  eq((await callRow(db, call.apId))?.status, 'accepted', 'the inbound call is accepted')

  const acks = deliveries(peer, before, '/users/fx_remote/inbox')
  eq(acks.length, 1, 'the accept reaches the caller\'s inbox')
  eq(acks[0]?.body?.type, 'harmony:VoiceCallAccept', 'it is a harmony:VoiceCallAccept')
  eq(acks[0]?.body?.object, call.apId, 'naming the invite')
  if (acks[0]) {
    const v = await backend.verifySignature(acks[0].req.headers.signature, acks[0].req.headers, 'POST', acks[0].req.url, acks[0].req.raw)
    eq(v.actorUrl, LOCAL_BOB, 'signed with fx_bob\'s key')
  }

  await bothInRoom(
    lk,
    room,
    { who: 'fx_bob', token: res.json?.token, identity: `federated:${LOCAL_BOB}` },
    { who: 'the peer\'s caller', token: await lk.mint(`federated:${peer.actorUrl}`, room), identity: `federated:${peer.actorUrl}` },
    'the peer\'s DM call',
  )

  eq((await accept()).status, 404, 'a second accept finds no ringing call')

  const endBefore = peer.captured.length
  eq((await postJson(`${localUrl}/api/livekit/federated-call/end`, asBob, { conversationId: CALL_CONVERSATION })).status, 200,
    'fx_bob hangs up')
  eq((await callRow(db, call.apId))?.status, 'ended', 'the inbound call is ended')
  const ends = deliveries(peer, endBefore, '/users/fx_remote/inbox')
  assert(
    ends.length === 1 && ends[0].body.type === 'harmony:VoiceCallEnd' && ends[0].body.object === call.apId,
    'the end reaches the caller\'s inbox, naming the invite',
    JSON.stringify(ends.map((e) => e.body)),
  )

  const unknownRoom = `federated-dm-${PEER_CONVERSATION}-${Date.now() + 1}`
  const refused = await ring(unknownRoom)
  eq(refused.status, 202, 'the peer rings fx_bob for a room it will not issue')
  eq((await accept()).status, 502, 'with no token from the caller\'s instance the accept fails')
  eq((await callRow(db, refused.apId))?.status, 'pending', 'and the call still rings')
}

async function caseRemoteVoiceJoin(db: SupabaseClient, peer: Peer, localUrl: string, jwtSecret: string, lk: LiveKit, backend: Backend) {
  console.log('\nvoice channel of the peer\'s Group -> fx_bob joins; the peer\'s token reaches his private user channel')

  const asBob = { Authorization: `Bearer ${userToken(BOB_AUTH, jwtSecret)}` }
  const before = peer.captured.length
  const join = await postJson(`${localUrl}/api/federation/voice/join`, asBob, { channelId: REMOTE_VOICE, serverId: REMOTE_REF })
  eq(join.status, 200, 'fx_bob asks to join the peer\'s voice channel')
  const joinId = join.json?.joinId
  eq(join.json?.serverHost, new URL(peer.base).host, 'the join is bound to the peer\'s host')

  const sent = deliveries(peer, before, `/servers/${REMOTE_REF}/inbox`)
  eq(sent.length, 1, 'the join reaches the Group\'s inbox')
  eq(sent[0]?.body?.type, 'harmony:VoiceChannelJoin', 'it is a harmony:VoiceChannelJoin')
  eq(sent[0]?.body?.id, joinId, 'under the join id fx_bob was given')
  eq(sent[0]?.body?.object?.id, peer.channelUrl(REMOTE_VOICE), 'naming the channel by its remote id')
  if (sent[0]) {
    const v = await backend.verifySignature(sent[0].req.headers.signature, sent[0].req.headers, 'POST', sent[0].req.url, sent[0].req.raw)
    eq(v.actorUrl, LOCAL_BOB, 'signed with fx_bob\'s key')
  }

  const room = `channel-${REMOTE_VOICE}`
  const bobToken = await lk.mint(`federated:${LOCAL_BOB}`, room)
  const answer = (object: unknown) => peerSends(peer, `${localUrl}/inbox`, {
    type: 'harmony:VoiceChannelJoinAccept',
    id: `${peer.actorUrl}/activities/${crypto.randomUUID()}`,
    actor: peer.actorUrl,
    to: [LOCAL_BOB],
    object,
    result: { type: 'harmony:VoiceToken', livekitUrl: lk.url, token: bobToken, roomName: room, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
  })

  const forged = `${LOCAL_BOB}/activities/voice-join/${crypto.randomBytes(9).toString('base64url')}.9999999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`
  eq((await answer(forged)).status, 202, 'an answer to a join fx_bob never sent is acknowledged (202)')
  const answering = async (id: unknown) =>
    (await userEvents(db, BOB, 'federated_voice:token')).filter((t) => t.originalJoinId === id)
  eq((await answering(forged)).length, 0, 'and delivers nothing')

  eq((await answer(joinId)).status, 202, 'the peer\'s signed answer is acknowledged (202)')
  const tokens = await answering(joinId)
  assert(
    tokens.length === 1 && tokens[0].serverHost === join.json?.serverHost
      && tokens[0].token === bobToken && tokens[0].roomName === room,
    'the token reaches fx_bob on his private user channel, naming his join and the host',
    JSON.stringify(tokens.map((t) => ({ ...t, token: t.token === bobToken ? '<minted>' : '<other>' }))),
  )

  await bothInRoom(
    lk,
    room,
    { who: 'fx_bob', token: tokens[0]?.token, identity: `federated:${LOCAL_BOB}` },
    { who: 'the peer\'s member', token: await lk.mint(`federated:${peer.actorUrl}`, room), identity: `federated:${peer.actorUrl}` },
    'the peer\'s voice channel',
  )

  // A refusal comes from the host's instance actor, not a member of the server.
  const hostActor = { key: peer.instanceKey.privateKey, actor: peer.instanceActorUrl }
  const refuse = (object: unknown) => peerSends(peer, `${localUrl}/inbox`, {
    type: 'harmony:VoiceChannelJoinReject',
    id: `${peer.instanceActorUrl}/activities/${crypto.randomUUID()}`,
    actor: peer.instanceActorUrl,
    to: [LOCAL_BOB],
    object,
    reason: 'Not authorized for this room',
  }, hostActor)
  const refusedAs = async (id: unknown) =>
    (await userEvents(db, BOB, 'federated_voice:rejected')).filter((r) => r.originalJoinId === id)

  eq((await refuse(forged)).status, 202, 'a refusal of a join fx_bob never sent is acknowledged (202)')
  eq((await refusedAs(forged)).length, 0, 'and delivers nothing')

  const second = await postJson(`${localUrl}/api/federation/voice/join`, asBob, { channelId: REMOTE_VOICE, serverId: REMOTE_REF })
  eq(second.status, 200, 'fx_bob asks to join again')
  eq((await refuse(second.json?.joinId)).status, 202, 'the host\'s refusal, signed by its instance actor, is acknowledged (202)')
  const refusals = await refusedAs(second.json?.joinId)
  assert(
    refusals.length === 1 && refusals[0].serverHost === second.json?.serverHost && refusals[0].reason === 'Not authorized for this room',
    'the refusal reaches fx_bob on his private user channel, naming his join, the host and the reason',
    JSON.stringify(refusals),
  )
}

async function caseHostedVoiceJoin(db: SupabaseClient, peer: Peer, localUrl: string, jwtSecret: string, lk: LiveKit, backend: Backend) {
  console.log('\nvoice channel of the hosted private server -> the peer\'s user joins; the token reaches its instance')

  const target = `${localUrl}/servers/${PRIV_SERVER}/inbox`
  const join = (channel: string, signer = { key: peer.key.privateKey, actor: peer.actorUrl }) => {
    const id = `${signer.actor}/activities/voice-join/${crypto.randomUUID()}`
    return peerSends(peer, target, {
      type: 'harmony:VoiceChannelJoin',
      id,
      actor: signer.actor,
      object: { type: 'harmony:VoiceChannel', id: `https://${INSTANCE_DOMAIN}/servers/${PRIV_SERVER}/channels/${channel}`, name: 'voice' },
      target: `https://${INSTANCE_DOMAIN}/servers/${PRIV_SERVER}`,
    }, signer).then((res) => ({ id, status: res.status }))
  }
  const answers = (before: number) =>
    deliveries(peer, before, '/inbox').filter((d) => d.body?.type === 'harmony:VoiceChannelJoinAccept')
  // Any inbox of the peer: the answer goes to whichever the actor's document names.
  const refusals = (before: number) =>
    peer.captured.slice(before)
      .map((c) => ({ req: c, body: JSON.parse(c.raw.toString('utf-8')) }))
      .filter((d) => d.body?.type === 'harmony:VoiceChannelJoinReject')
  const refusedBy = async (what: string, joinId: string, before: number, to: string) => {
    const got = refusals(before)
    eq(got.length, 1, `${what} is refused once`)
    eq(got[0]?.body?.object, joinId, 'naming the join')
    eq(got[0]?.body?.actor, `https://${INSTANCE_DOMAIN}/users/instance.actor`, 'from the instance actor')
    assert(JSON.stringify(got[0]?.body?.to) === JSON.stringify([to]), 'addressed to the joining account', JSON.stringify(got[0]?.body?.to))
    eq(got[0]?.body?.reason, 'Not authorized for this room', 'with a reason that names no check')
    const params = parseSignatureHeader(got[0]?.req.headers.signature ?? '')
    eq(params.keyId, `https://${INSTANCE_DOMAIN}/users/instance.actor#main-key`, 'signed by the instance actor')
    const actorDoc = await getJson(`${localUrl}/users/instance.actor`)
    const signingString = [
      `(request-target): post ${got[0]?.req.url}`,
      `host: ${got[0]?.req.headers.host}`,
      `date: ${got[0]?.req.headers.date}`,
      `digest: ${got[0]?.req.headers.digest}`,
    ].join('\n')
    assert(
      !!actorDoc?.publicKey?.publicKeyPem && !!params.signature &&
        crypto.createVerify('SHA256').update(signingString).verify(actorDoc.publicKey.publicKeyPem, params.signature, 'base64'),
      'the signature verifies against the key the instance actor publishes',
    )
  }

  let before = peer.captured.length
  const hidden = await join(PRIV_VOICE_HIDDEN)
  eq(hidden.status, 202, 'a join to a voice channel the member cannot view is acknowledged (202)')
  eq(answers(before).length, 0, 'and answered with no token')
  await refusedBy('it', hidden.id, before, peer.actorUrl)

  before = peer.captured.length
  const stranger = await join(PRIV_VOICE, { key: peer.strangerKey.privateKey, actor: peer.strangerUrl })
  eq(stranger.status, 202, 'a non-member\'s join is acknowledged (202)')
  eq(answers(before).length, 0, 'and answered with no token')
  await refusedBy('it', stranger.id, before, peer.strangerUrl)

  before = peer.captured.length
  const member = await join(PRIV_VOICE)
  eq(member.status, 202, 'the member\'s join is acknowledged (202)')
  const got = answers(before)
  eq(got.length, 1, 'the member\'s join is answered once, at its instance\'s shared inbox')
  eq(refusals(before).length, 0, 'and not refused')
  const accept = got[0]
  eq(accept?.body?.actor, LOCAL_ALICE, 'the answer is the server owner\'s')
  eq(accept?.body?.object, member.id, 'naming the join')
  if (accept) {
    const v = await backend.verifySignature(accept.req.headers.signature, accept.req.headers, 'POST', accept.req.url, accept.req.raw)
    assert(v.verified && v.actorUrl === LOCAL_ALICE, 'signed with the owner\'s key', JSON.stringify(v))
  }
  const room = `channel-${PRIV_VOICE}`
  eq(accept?.body?.result?.roomName, room, 'the token is for the channel\'s room')
  eq(accept?.body?.result?.livekitUrl, lk.url, 'on this instance\'s LiveKit')

  const { data: present } = await db
    .from('voice_channel_participants')
    .select('user_id, is_federated')
    .eq('channel_id', PRIV_VOICE)
  assert(
    (present ?? []).some((p) => p.user_id === REMOTE && p.is_federated === true),
    'the peer\'s user is recorded in the channel',
    JSON.stringify(present),
  )

  const own = await postJson(`${localUrl}/api/livekit/token`, { Authorization: `Bearer ${userToken(ALICE_AUTH, jwtSecret)}` }, {
    roomName: room,
    roomType: 'voice_channel',
  })
  eq(own.status, 200, 'alice gets her token for the channel')

  await bothInRoom(
    lk,
    room,
    { who: 'the peer\'s user', token: accept?.body?.result?.token, identity: `federated:${peer.actorUrl}` },
    { who: 'alice', token: own.json?.token, identity: `federated:${LOCAL_ALICE}` },
    'the hosted voice channel',
  )
}

// POST VISIBILITY

async function casePostVisibility(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\nposts and DM messages by visibility -> only signers that may read them')

  const peerHost = new URL(peer.base).host
  const other = new Peer()
  await other.start(new URL(peer.base).hostname)
  try {
    await db.from('posts').delete().in('id', [POST_PUBLIC, POST_UNLISTED, POST_FOLLOWERS, POST_DIRECT])
    await db.from('follows').delete().eq('follower_id', REMOTE).eq('following_id', ALICE)
    await must('seed visibility posts', db.from('posts').insert([
      { id: POST_PUBLIC, author_id: ALICE, visibility: 'public', is_local: true, content: [{ type: 'text', text: 'public post' }] },
      { id: POST_UNLISTED, author_id: ALICE, visibility: 'unlisted', is_local: true, content: [{ type: 'text', text: 'unlisted post' }] },
      { id: POST_FOLLOWERS, author_id: ALICE, visibility: 'followers', is_local: true, content: [{ type: 'text', text: 'followers post' }] },
      {
        id: POST_DIRECT, author_id: ALICE, visibility: 'direct', is_local: true,
        content: [
          { type: 'mention', userId: REMOTE, username: 'fx_remote', domain: peerHost, isLocal: false },
          { type: 'text', text: ' direct post' },
        ],
      },
    ]))
    await must('seed follow', db.from('follows').insert({ follower_id: REMOTE, following_id: ALICE, status: 'accepted' }))
    await db.from('messages').delete().eq('id', DM_MESSAGE)
    await must('seed DM message', db.from('messages').insert({
      id: DM_MESSAGE, conversation_id: CONVERSATION, user_id: ALICE,
      content: [{ type: 'text', text: 'federated dm' }],
    }))
    // The insert trigger queues the DM; the worker that completes it is not running.
    await must('mark DM federated', db.from('messages').update({ federation_status: 'completed' }).eq('id', DM_MESSAGE))

    const ap = { Accept: 'application/activity+json' }
    const signedBy = (privateKey: string, actor: string) => (url: string) =>
      get(url, signedGetHeaders(url, privateKey, `${actor}#main-key`))
    const asFollower = signedBy(peer.key.privateKey, peer.actorUrl)
    const asPeerInstance = signedBy(peer.instanceKey.privateKey, peer.instanceActorUrl)
    const asOtherInstance = signedBy(other.instanceKey.privateKey, other.instanceActorUrl)
    const post = (id: string) => `${localUrl}/posts/${id}`

    for (const [id, label] of [[POST_PUBLIC, 'public'], [POST_UNLISTED, 'unlisted']]) {
      const res = await get(post(id), ap)
      assert(res.status === 200 && res.json?.id === `https://${INSTANCE_DOMAIN}/posts/${id}`,
        `a ${label} post is served unsigned`, `${res.status} ${res.body.slice(0, 120)}`)
      eq(res.headers['cache-control'], 'public, max-age=300', `the ${label} post stays cacheable`)
      eq((await asOtherInstance(post(id))).status, 200, `a ${label} post is served to any signer`)
    }

    const unknown = await get(post('fed00000-0000-0000-0000-0000000000ff'), ap)
    for (const [id, label] of [[POST_FOLLOWERS, 'followers-only'], [POST_DIRECT, 'direct']]) {
      const unsigned = await get(post(id), ap)
      assert(unsigned.status === 404 && unsigned.body === unknown.body,
        `an unsigned read of a ${label} post answers as an unknown id`, `${unsigned.status} ${unsigned.body}`)
      eq((await asOtherInstance(post(id))).status, 404, `a ${label} post is 404 to an instance without a reader`)
      const html = await get(post(id), { Accept: 'text/html' })
      eq(html.status, 404, `a ${label} post has no HTML page`)
    }

    const followersByUser = await asFollower(post(POST_FOLLOWERS))
    assert(followersByUser.status === 200 && followersByUser.json?.content?.includes('followers post'),
      'the follower fetches the followers-only post with its user key', `${followersByUser.status}`)
    eq(followersByUser.headers['cache-control'], 'private, no-store', 'the followers-only post is not cacheable')
    eq((await asPeerInstance(post(POST_FOLLOWERS))).status, 200,
      'the follower\'s instance actor fetches it, as Mastodon and Misskey fetch on receipt')
    eq((await asPeerInstance(post(POST_DIRECT))).status, 200, 'the recipient\'s instance fetches the direct post')

    eq((await get(`${post(POST_FOLLOWERS)}/replies`, ap)).status, 404, 'an unsigned read of its replies is 404')
    eq((await get(`${post(POST_FOLLOWERS)}/likes`, ap)).status, 404, 'an unsigned read of its likes is 404')
    eq((await asPeerInstance(`${post(POST_FOLLOWERS)}/likes`)).status, 200, 'the follower\'s instance reads its likes')

    const outbox = await get(`${localUrl}/users/fx_alice/outbox?cursor=start&limit=50`, ap)
    const listed = JSON.stringify(outbox.json?.orderedItems ?? [])
    assert(outbox.status === 200 && listed.includes('public post') && listed.includes('unlisted post')
        && !listed.includes('followers post') && !listed.includes('direct post'),
      'the outbox lists public and unlisted posts only', outbox.body.slice(0, 200))
    const signedOutbox = JSON.stringify((await asPeerInstance(`${localUrl}/users/fx_alice/outbox?cursor=start&limit=50`)).json?.orderedItems ?? [])
    assert(!signedOutbox.includes('followers post') && !signedOutbox.includes('direct post'),
      'a signed outbox read lists them neither')

    const dm = `${localUrl}/messages/${DM_MESSAGE}`
    eq((await get(dm, ap)).status, 404, 'an unsigned read of a DM message is 404')
    eq((await asOtherInstance(dm)).status, 404, 'a DM message is 404 to an instance without a participant')
    const dmRead = await asPeerInstance(dm)
    eq(dmRead.status, 200, 'the participant\'s instance reads the DM message')
    eq(dmRead.headers['cache-control'], 'private, no-store', 'the DM message is not cacheable')

    await db.from('follows').delete().eq('follower_id', REMOTE).eq('following_id', ALICE)
    eq((await asPeerInstance(post(POST_FOLLOWERS))).status, 404, 'after the unfollow the followers-only post is 404')
  } finally {
    await other.stop()
  }
}

async function caseRfc9421Inbound(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninbound RFC 9421 signatures -> verified like draft-cavage')

  const direct = `${localUrl}/posts/${POST_DIRECT}`
  const instanceKeyId = `${peer.instanceActorUrl}#main-key`
  eq((await get(direct, rfc9421Headers('GET', direct, null, peer.instanceKey.privateKey, instanceKeyId))).status, 200,
    'the recipient\'s instance reads the direct post with an RFC 9421 signature')
  eq((await get(direct, rfc9421Headers('GET', direct, null, peer.instanceKey.privateKey, instanceKeyId, ['@method']))).status, 404,
    'an RFC 9421 signature that leaves out the target reads as unsigned')

  const noteId = `${peer.base}/notes/${crypto.randomUUID()}`
  const published = new Date().toISOString()
  const body = JSON.stringify({
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${peer.actorUrl}#create-${crypto.randomUUID()}`,
    type: 'Create',
    actor: peer.actorUrl,
    published,
    to: [`https://${INSTANCE_DOMAIN}/users/fx_bob`],
    cc: [],
    object: {
      id: noteId,
      type: 'Note',
      attributedTo: peer.actorUrl,
      published,
      content: '<p>dm signed per RFC 9421</p>',
      to: [`https://${INSTANCE_DOMAIN}/users/fx_bob`],
      cc: [],
      directMessage: true,
    },
  })
  const inbox = `${localUrl}/users/fx_bob/inbox`
  const headers = rfc9421Headers('POST', inbox, body, peer.key.privateKey, `${peer.actorUrl}#main-key`)

  const tampered = await post(inbox, headers, body.replace('dm signed', 'dm forged'))
  eq(tampered.status, 401, 'a body that differs from its Content-Digest is rejected (401)')

  eq((await post(inbox, headers, body)).status, 202, 'an RFC 9421 signed delivery is accepted (202)')
  const { data: rows } = await db.from('messages').select('user_id, content').contains('metadata', { ap_id: noteId })
  eq(rows?.length, 1, 'the delivery became one message')
  eq(rows?.[0]?.user_id, REMOTE, 'the message is attributed to the signer')
}

// REPORTS

async function seedReports(db: SupabaseClient) {
  await must('seed reported post', db.from('posts').insert({
    id: ALICE_POST,
    author_id: ALICE,
    content: [{ type: 'text', text: 'post the peer reports' }],
    visibility: 'public',
    is_local: true,
  }))
}

function flagActivity(peer: Peer, id: string | undefined, object: string[], content: string) {
  return {
    '@context': 'https://www.w3.org/ns/activitystreams',
    ...(id ? { id } : {}),
    type: 'Flag',
    actor: peer.instanceActorUrl,
    object,
    content,
  }
}

async function caseInboundFlag(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninbound Flag from the peer instance actor -> report owned by the peer domain')

  const peerDomain = new URL(peer.base).hostname
  const target = `${localUrl}/inbox`
  const keyId = `${peer.instanceActorUrl}#main-key`
  const id = `${peer.base}/flags/${crypto.randomUUID()}`
  const body = JSON.stringify(flagActivity(peer, id, [
    `https://${INSTANCE_DOMAIN}/users/fx_alice`,
    `https://${INSTANCE_DOMAIN}/posts/${ALICE_POST}`,
    `${peer.base}/notes/not-ours`,
  ], 'Spam from your user'))

  const res = await post(target, signedHeaders(target, body, peer.instanceKey.privateKey, keyId), body)
  eq(res.status, 202, 'a Flag signed by the peer instance actor is accepted (202)')

  const { data: rows, error } = await db
    .from('reports')
    .select('reporter_id, reported_user_id, reported_post_id, report_type, source, source_instance, comment, metadata, federation_status, content_snapshot')
    .eq('ap_id', id)
  if (error) {
    fail('reports readable', error.message)
    return
  }
  eq(rows?.length, 1, 'one report for the one local account named')
  const row = rows?.[0]
  if (row) {
    eq(row.reporter_id, null, 'no profile stands in for the reporter')
    eq(row.source, 'federation', 'the report is federated')
    eq(row.source_instance, peerDomain, 'the report belongs to the peer domain')
    eq(row.reported_user_id, ALICE, 'the named local account is reported')
    eq(row.reported_post_id, ALICE_POST, "the account's own post is attached")
    eq(row.report_type, 'post', 'a Flag naming a post files a post report')
    eq(row.comment, 'Spam from your user', 'the Flag content is the comment')
    eq(row.metadata?.actor, peer.instanceActorUrl, 'the sending actor is recorded')
    eq(row.federation_status, 'skipped', 'an inbound report is never forwarded back')
    eq(row.content_snapshot?.posts?.[0]?.content?.[0]?.text, 'post the peer reports', 'the post is snapshotted')
  }

  const { data: actorProfiles } = await db.from('profiles').select('id').eq('federated_id', peer.instanceActorUrl)
  eq(actorProfiles?.length, 0, 'no profile is created for the peer instance actor')

  const again = await post(target, signedHeaders(target, body, peer.instanceKey.privateKey, keyId), body)
  eq(again.status, 202, 'redelivery is acknowledged (202)')
  const { data: afterAgain } = await db.from('reports').select('id').eq('ap_id', id)
  eq(afterAgain?.length, 1, 'redelivery files no second report')

  // Mastodon and Misskey deliver a Flag to the reported account's own inbox.
  const personalId = `${peer.base}/flags/${crypto.randomUUID()}`
  const personalBody = JSON.stringify(flagActivity(peer, personalId, [`https://${INSTANCE_DOMAIN}/users/fx_alice`], 'to her inbox'))
  const personalTarget = `${localUrl}/users/fx_alice/inbox`
  const personal = await post(personalTarget, signedHeaders(personalTarget, personalBody, peer.instanceKey.privateKey, keyId), personalBody)
  eq(personal.status, 202, "a Flag delivered to the account's personal inbox is accepted (202)")
  const { data: personalRows } = await db.from('reports').select('reported_user_id, report_type').eq('ap_id', personalId)
  assert(
    personalRows?.length === 1 && personalRows[0].reported_user_id === ALICE && personalRows[0].report_type === 'user',
    "a Flag at the personal inbox files the report",
    JSON.stringify(personalRows),
  )

  const unsignedId = `${peer.base}/flags/${crypto.randomUUID()}`
  const unsignedBody = JSON.stringify(flagActivity(peer, unsignedId, [`https://${INSTANCE_DOMAIN}/users/fx_alice`], 'x'))
  const unsigned = await post(target, { 'Content-Type': 'application/activity+json' }, unsignedBody)
  eq(unsigned.status, 401, 'an unsigned Flag is rejected (401)')
  const { data: unsignedRows } = await db.from('reports').select('id').eq('ap_id', unsignedId)
  eq(unsignedRows?.length, 0, 'an unsigned Flag files nothing')

  const strangerId = `${peer.base}/flags/${crypto.randomUUID()}`
  const strangerBody = JSON.stringify(flagActivity(peer, strangerId, [peer.actorUrl, `${peer.base}/notes/x`], 'x'))
  const stranger = await post(target, signedHeaders(target, strangerBody, peer.instanceKey.privateKey, keyId), strangerBody)
  eq(stranger.status, 202, 'a Flag about remote objects only is acknowledged (202)')
  const { data: strangerRows } = await db.from('reports').select('id').eq('ap_id', strangerId)
  eq(strangerRows?.length, 0, 'a Flag naming nothing local files nothing')

  const idlessBody = JSON.stringify(flagActivity(peer, undefined, [`https://${INSTANCE_DOMAIN}/users/fx_bob`], 'no id'))
  const idless = await post(target, signedHeaders(target, idlessBody, peer.instanceKey.privateKey, keyId), idlessBody)
  eq(idless.status, 202, 'a Flag without an id is accepted (202)')
  const { data: idlessRows } = await db
    .from('reports')
    .select('ap_id')
    .eq('source', 'federation')
    .eq('reported_user_id', BOB)
  assert(
    idlessRows?.length === 1 && (idlessRows[0].ap_id ?? '').startsWith(`${peer.instanceActorUrl}#flag-`),
    'an id-less Flag is filed under an id derived from its body',
    JSON.stringify(idlessRows),
  )
}

async function caseOutboundFlag(db: SupabaseClient, peer: Peer, localUrl: string, env: Record<string, string>, backend: Backend) {
  console.log('\nforwarded report -> Flag from the local instance actor to the peer shared inbox')

  const alice = createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${userToken(ALICE_AUTH, env.HMFED_JWT_SECRET)}` } },
  })
  const { data: reportId, error } = await alice.rpc('create_report', {
    p_report_type: 'user',
    p_reported_user_id: REMOTE,
    p_reason: 'spam',
    p_comment: 'Forwarded comment',
    p_forward: true,
  })
  if (error || typeof reportId !== 'string') {
    fail('create_report as a local user', error?.message ?? JSON.stringify(reportId))
    return
  }

  const { data: queued } = await db.from('reports').select('forward, federation_status').eq('id', reportId).single()
  eq(queued?.federation_status, 'queued', 'a forwarded report about a remote account is queued')

  const before = peer.captured.length
  await backend.handleReportJob({ type: 'create', report_id: reportId })
  const delivered = peer.captured.slice(before)
  eq(delivered.length, 1, 'the peer received exactly one delivery')
  const req = delivered[0]
  if (!req) return

  eq(req.url, '/inbox', 'the Flag goes to the shared inbox')
  const raw = req.raw.toString('utf-8')
  const sent = JSON.parse(raw)
  eq(sent.type, 'Flag', 'the delivered activity is a Flag')
  eq(sent.actor, `https://${INSTANCE_DOMAIN}/users/instance.actor`, 'the Flag comes from the instance actor')
  eq(JSON.stringify(sent.object), JSON.stringify([peer.actorUrl]), 'the Flag names the reported account')
  eq(sent.content, 'Forwarded comment', "the Flag carries the reporter's comment")
  assert(!raw.includes('fx_alice') && !raw.includes(ALICE), 'nothing in the Flag names the reporter', raw)

  const params = parseSignatureHeader(req.headers.signature ?? '')
  eq(params.keyId, `https://${INSTANCE_DOMAIN}/users/instance.actor#main-key`, 'the Flag is signed with the instance actor key')
  eq(req.headers.digest, backend.createDigest(req.raw), 'Digest covers the bytes the peer received')

  const actorDoc = await getJson(`${localUrl}/users/instance.actor`)
  eq(actorDoc?.type, 'Application', 'the instance actor is published as an Application')
  eq(actorDoc?.publicKey?.id, params.keyId, 'the published key is the signing key')
  const signingString = [
    `(request-target): post ${req.url}`,
    `host: ${req.headers.host}`,
    `date: ${req.headers.date}`,
    `digest: ${req.headers.digest}`,
  ].join('\n')
  assert(
    !!actorDoc?.publicKey?.publicKeyPem &&
      crypto.createVerify('SHA256').update(signingString).verify(actorDoc.publicKey.publicKeyPem, params.signature, 'base64'),
    'the Flag signature verifies against the published instance actor key',
  )

  const wf = await get(
    `${localUrl}/.well-known/webfinger?resource=${encodeURIComponent(`acct:instance.actor@${INSTANCE_DOMAIN}`)}`,
    { Accept: 'application/jrd+json' },
  )
  assert(
    wf.status === 200 && (wf.json?.links ?? []).some((l: any) => l.rel === 'self' && l.href === actorDoc?.id),
    'WebFinger resolves the instance actor to its id',
    wf.body,
  )

  const { data: after } = await db.from('reports').select('federation_status, forwarded_at').eq('id', reportId).single()
  eq(after?.federation_status, 'completed', 'the report records the delivery')
  assert(!!after?.forwarded_at, 'forwarded_at is set')

  await backend.handleReportJob({ type: 'create', report_id: reportId })
  eq(peer.captured.length - before, 1, 'a forwarded report is not sent twice')
}

// REACTIONS
//
// Inbound: the peer's EmojiReact is a reaction implying its actor's favourite; Undo of
// one reaction keeps that favourite while another remains; reactions past the
// per-person limit are dropped while the inbox answers 202.
//
// Outbound: fx_bob reacts to a peer note. The job handler encodes for the software
// federated_instances names for the peer's host (no NodeInfo: the peer serves none).

function emojiReact(peer: Peer, objectUrl: string, content: string) {
  return {
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${peer.actorUrl}#react-${crypto.randomUUID()}`,
    type: 'EmojiReact',
    actor: peer.actorUrl,
    object: objectUrl,
    content,
  }
}

async function deliverAsPeer(peer: Peer, localUrl: string, activity: unknown): Promise<number> {
  const body = JSON.stringify(activity)
  const target = `${localUrl}/inbox`
  const res = await post(target, signedHeaders(target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`), body)
  return res.status
}

async function engagementRows(db: SupabaseClient, postId: string, userId: string) {
  const { data } = await db
    .from('post_interactions')
    .select('id, interaction_type, custom_emoji_content, implied_by_reaction, emoji_id')
    .eq('post_id', postId)
    .eq('user_id', userId)
    .in('interaction_type', ['favorite', 'emoji_reaction'])
    .order('created_at')
  return (data ?? []) as Array<{ id: string; interaction_type: string; custom_emoji_content: string | null; implied_by_reaction: boolean; emoji_id: string | null }>
}

async function favouritesCount(db: SupabaseClient, postId: string): Promise<number> {
  const { data } = await db.from('posts').select('favorites_count').eq('id', postId).single()
  return data?.favorites_count ?? -1
}

async function caseInboundReactions(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\ninbound EmojiReact -> reaction implying the favourite; limit')

  const objectUrl = `https://${INSTANCE_DOMAIN}/posts/${REACTED_POST}`
  await must('seed reacted post', db.from('posts').insert({
    id: REACTED_POST,
    author_id: ALICE,
    content: [{ type: 'text', text: 'post the peer reacts to' }],
    visibility: 'public',
    is_local: true,
  }))

  const party = emojiReact(peer, objectUrl, '🎉')
  const eyes = emojiReact(peer, objectUrl, '👀')
  eq(await deliverAsPeer(peer, localUrl, party), 202, 'the EmojiReact is accepted (202)')
  eq(await deliverAsPeer(peer, localUrl, eyes), 202, 'a second EmojiReact is accepted (202)')

  let rows = await engagementRows(db, REACTED_POST, REMOTE)
  eq(rows.map((r) => `${r.interaction_type}:${r.custom_emoji_content ?? '-'}:${r.implied_by_reaction}`).sort().join(' '),
    'emoji_reaction:🎉:false emoji_reaction:👀:false favorite:-:true',
    'two reactions and one implied favourite')
  eq(await favouritesCount(db, REACTED_POST), 1, 'the remote reactor counts as one favourite')

  eq(await deliverAsPeer(peer, localUrl, { type: 'Undo', id: `${party.id}/undo`, actor: peer.actorUrl, object: party }), 202,
    'the Undo of one reaction is accepted (202)')
  rows = await engagementRows(db, REACTED_POST, REMOTE)
  eq(rows.map((r) => `${r.interaction_type}:${r.custom_emoji_content ?? '-'}`).sort().join(' '),
    'emoji_reaction:👀 favorite:-', 'undoing one reaction keeps the favourite the other implies')

  await deliverAsPeer(peer, localUrl, { type: 'Undo', id: `${eyes.id}/undo`, actor: peer.actorUrl, object: eyes })
  eq((await engagementRows(db, REACTED_POST, REMOTE)).length, 0, 'the last reaction\'s Undo takes the implied favourite')
  eq(await favouritesCount(db, REACTED_POST), 0, 'and the count')

  await must('lower the limit', db.from('instance_config')
    .upsert({ config_key: 'max_post_reactions_per_user', config_value: 2 }, { onConflict: 'config_key' }))
  try {
    const statuses: number[] = []
    for (const emoji of ['🎉', '👀', '🔥']) {
      statuses.push(await deliverAsPeer(peer, localUrl, emojiReact(peer, objectUrl, emoji)))
    }
    eq(statuses.join(','), '202,202,202', 'reactions past the limit are still answered 202')
    rows = await engagementRows(db, REACTED_POST, REMOTE)
    eq(rows.filter((r) => r.interaction_type === 'emoji_reaction').map((r) => r.custom_emoji_content).join(' '),
      '🎉 👀', 'the reaction past the limit is dropped')
  } finally {
    await must('restore the limit', db.from('instance_config')
      .upsert({ config_key: 'max_post_reactions_per_user', config_value: 10 }, { onConflict: 'config_key' }))
  }

  const note = await get(`${localUrl}/posts/${REACTED_POST}`, { Accept: 'application/activity+json' })
  eq(JSON.stringify(note.json?.['harmony:reactions'] ?? null), JSON.stringify([{ content: '🎉', count: 1 }, { content: '👀', count: 1 }]),
    'the Note carries its reaction counts')
}

async function caseDocumentCache(db: SupabaseClient, localUrl: string) {
  console.log('\npublic documents -> served once per window, fresh after their post or profile changes')

  const handler = (p: string) => import(pathToFileURL(path.join(BACKEND_ROOT, 'src', p)).href)
  await must('seed cached post', db.from('posts').insert({
    id: CACHED_POST,
    author_id: ALICE,
    content: [{ type: 'text', text: 'before the edit' }],
    visibility: 'public',
    is_local: true,
  }))
  const note = () => get(`${localUrl}/posts/${CACHED_POST}`, { Accept: 'application/activity+json' })
  const actor = () => get(`${localUrl}/users/fx_alice`, { Accept: 'application/activity+json' })

  const first = await note()
  eq(first.headers['x-harmony-cache'], 'miss', 'the first fetch of a Note builds it')
  const second = await note()
  eq(second.headers['x-harmony-cache'], 'hit', 'the next fetch is served from the cache')
  eq(second.body, first.body, 'with the same document')
  const concurrent = await Promise.all(Array.from({ length: 10 }, () => note()))
  assert(concurrent.every((r) => r.status === 200 && r.headers['x-harmony-cache'] === 'hit'),
    'ten concurrent fetches are all hits', JSON.stringify(concurrent.map((r) => r.headers['x-harmony-cache'])))

  await must('edit the post', db.from('posts').update({ content: [{ type: 'text', text: 'after the edit' }] }).eq('id', CACHED_POST))
  const { handlePostJob } = await handler('queue/handlers/postHandler.ts')
  await handlePostJob({ type: 'update', post_id: CACHED_POST, author_id: ALICE })
  const edited = await note()
  eq(edited.headers['x-harmony-cache'], 'miss', 'the post\'s update job drops its Note')
  assert(String(edited.json?.content ?? '').includes('after the edit'), 'the next fetch carries the edit', edited.json?.content)

  await actor()
  eq((await actor()).headers['x-harmony-cache'], 'hit', 'the actor is served from the cache')
  const { handleProfileJob } = await handler('queue/handlers/profileHandler.ts')
  await handleProfileJob({ type: 'update', profile_id: ALICE, username: 'fx_alice' })
  eq((await actor()).headers['x-harmony-cache'], 'miss', 'the profile\'s update job drops the actor')

  const html = await get(`${localUrl}/posts/${CACHED_POST}`, { Accept: 'text/html' })
  eq(html.headers['x-harmony-cache'], undefined, 'the HTML page is never cached here')
}

async function caseRemoteReactionCounts(db: SupabaseClient, peer: Peer, localUrl: string) {
  console.log('\nremote Harmony post -> its Note\'s reaction counts become its chips here')

  const noteUrl = `${peer.base}/posts/counted`
  const blob = `${peer.base}/emoji/blob.png`
  await must('seed counted post', db.from('posts').insert({
    id: COUNTED_POST,
    author_id: REMOTE,
    content: [{ type: 'text', text: 'counted' }],
    visibility: 'public',
    is_local: false,
    ap_id: noteUrl,
    metadata: { remote_reactions: { '🍑': { count: 7, reactors: [] } } },
  }))
  const previous = peer.extraGet
  peer.extraGet = (req, res) => {
    if (req.url !== '/posts/counted') return previous?.(req, res) ?? false
    res.writeHead(200, { 'Content-Type': 'application/activity+json' })
    res.end(JSON.stringify({
      '@context': ['https://www.w3.org/ns/activitystreams', { harmony: 'https://mony.lol/ns#' }],
      id: noteUrl, type: 'Note', attributedTo: peer.actorUrl, content: '<p>counted</p>',
      to: ['https://www.w3.org/ns/activitystreams#Public'],
      likes: { id: `${noteUrl}/likes`, type: 'Collection', totalItems: 5 },
      'harmony:reactions': [
        { content: '🔥', count: 3 },
        { content: ':blob:', count: 2, tag: { type: 'Emoji', name: ':blob:', icon: { type: 'Image', url: blob } } },
        { content: '❤️', count: 5 },
      ],
    }))
    return true
  }
  try {
    const res = await postJson(`${localUrl}/fetch-reactions`, {}, { post_ap_id: noteUrl, post_id: COUNTED_POST })
    // jsonb orders object keys by length: compare entry by entry.
    const chips = (r: any) => Object.entries(r ?? {}).map(([k, v]: [string, any]) => `${k}=${v?.count}@${v?.url ?? '-'}`).sort().join(' ')
    const expected = `:blob:=2@${blob} 🔥=3@-`
    eq(chips(res.json?.remote_reactions), expected, 'the counts come back as chips, the heart left to favourites')
    const { data: row } = await db.from('posts').select('metadata').eq('id', COUNTED_POST).single()
    eq(chips(row?.metadata?.remote_reactions), expected, 'and replace the stored ones')
  } finally {
    peer.extraGet = previous
  }
}

async function caseOutboundReactions(db: SupabaseClient, peer: Peer, backend: Backend) {
  console.log('\noutbound reactions -> encoded per receiving software')

  const peerHost = new URL(peer.base).host
  const noteUrl = `${peer.base}/notes/reacted`
  await must('seed peer note', db.from('posts').insert({
    id: PEER_NOTE_POST,
    author_id: REMOTE,
    content: [{ type: 'text', text: 'peer note' }],
    visibility: 'public',
    is_local: false,
    ap_id: noteUrl,
  }))

  const setSoftware = async (software: string) => {
    await must('federated_instances', db.from('federated_instances')
      .upsert({ domain: peerHost, software }, { onConflict: 'domain' }))
    backend.forgetInstanceSoftware(peerHost)
  }

  // A reaction row's job, then its implied favourite's when it was created or removed with it.
  const react = async (emoji: string) => {
    const before = (await engagementRows(db, PEER_NOTE_POST, BOB)).some((r) => r.interaction_type === 'favorite')
    const row = await must('react', db.from('post_interactions').insert({
      post_id: PEER_NOTE_POST, user_id: BOB, interaction_type: 'emoji_reaction', custom_emoji_content: emoji, is_local: true,
    }).select('id').single())
    await backend.handleReactionJob({ type: 'create', interaction_id: row.id, interaction_type: 'emoji_reaction',
      post_id: PEER_NOTE_POST, user_id: BOB, custom_emoji_content: emoji, implied: false })
    const favourite = (await engagementRows(db, PEER_NOTE_POST, BOB)).find((r) => r.interaction_type === 'favorite')
    if (!before && favourite) {
      await backend.handleReactionJob({ type: 'create', interaction_id: favourite.id, interaction_type: 'favorite',
        post_id: PEER_NOTE_POST, user_id: BOB, implied: favourite.implied_by_reaction })
    }
    return row.id as string
  }
  const unreact = async (id: string, emoji: string) => {
    const favourite = (await engagementRows(db, PEER_NOTE_POST, BOB)).find((r) => r.interaction_type === 'favorite')
    await must('unreact', db.from('post_interactions').delete().eq('id', id))
    await backend.handleReactionJob({ type: 'delete', interaction_id: id, interaction_type: 'emoji_reaction',
      post_id: PEER_NOTE_POST, user_id: BOB, custom_emoji_content: emoji, implied: false })
    const still = (await engagementRows(db, PEER_NOTE_POST, BOB)).some((r) => r.interaction_type === 'favorite')
    if (favourite && !still) {
      await backend.handleReactionJob({ type: 'delete', interaction_id: favourite.id, interaction_type: 'favorite',
        post_id: PEER_NOTE_POST, user_id: BOB, implied: favourite.implied_by_reaction })
    }
  }
  const sent = (from: number) => peer.captured.slice(from).map((c) => JSON.parse(c.raw.toString('utf-8')))

  // Misskey: one reaction per actor, any Undo deletes it.
  await setSoftware('misskey')
  let mark = peer.captured.length
  const party = await react('🎉')
  const fire = await react('🔥')
  await unreact(fire, '🔥')
  let got = sent(mark)
  eq(got.map((a) => `${a.type}:${a._misskey_reaction ?? '-'}`).join(' '), 'Like:🎉 Like:🔥 Like:🎉',
    'misskey: each change sends the newest reaction; removing one of two sends the other, not an Undo')
  eq(peer.captured.slice(mark).every((c) => c.url === '/users/fx_remote/inbox'), true, 'misskey: delivered to the author\'s inbox')
  const verification = await backend.verifySignature(
    peer.captured[mark].headers.signature, peer.captured[mark].headers, 'POST', peer.captured[mark].url, peer.captured[mark].raw)
  eq(verification.actorUrl, `https://${INSTANCE_DOMAIN}/users/fx_bob`, 'the reaction is signed by the reactor')
  mark = peer.captured.length
  await unreact(party, '🎉')
  got = sent(mark)
  eq(got.map((a) => `${a.type}:${a.object?.type ?? '-'}`).join(' '), 'Undo:Like', 'misskey: the last reaction\'s removal is the Undo')

  // Mastodon: the favourite alone.
  await setSoftware('mastodon')
  mark = peer.captured.length
  const eyes = await react('👀')
  const star = await react('⭐')
  await unreact(star, '⭐')
  got = sent(mark)
  eq(got.map((a) => `${a.type}:${a.content ?? '-'}`).join(' '), 'Like:-',
    'mastodon: one bare Like for the implied favourite; reactions and their removal send nothing')
  mark = peer.captured.length
  await unreact(eyes, '👀')
  got = sent(mark)
  eq(got.map((a) => `${a.type}:${a.object?.type}:${a.object?.id === got[0]?.object?.id}`).join(' '), 'Undo:Like:true',
    'mastodon: the favourite\'s Undo when the last reaction goes')

  // Akkoma: EmojiReact per reaction, each undone by id.
  await setSoftware('akkoma')
  mark = peer.captured.length
  const tada = await react('🎉')
  await unreact(tada, '🎉')
  got = sent(mark)
  eq(got.map((a) => `${a.type}:${a.content ?? a.object?.type ?? '-'}`).join(' '), 'EmojiReact:🎉 Like:- Undo:EmojiReact Undo:Like',
    'akkoma: EmojiReact and the favourite\'s Like, each undone by its own id')
  eq(got[2]?.object?.id, got[0]?.id, 'the Undo names the EmojiReact it reverses')
}

// WIRING

interface Backend {
  handleNewDM: (message: unknown) => Promise<void>
  handleReportJob: (data: { type: 'create'; report_id: string }) => Promise<void>
  handleReactionJob: (data: Record<string, unknown> & { type: 'create' | 'delete' }) => Promise<void>
  forgetInstanceSoftware: (host?: string) => void
  verifySignature: (
    signature: string,
    headers: Record<string, string>,
    method: string,
    p: string,
    body?: unknown,
  ) => Promise<{ verified: boolean; actorUrl?: string; error?: string }>
  createDigest: (body: unknown) => string
  createApp: () => { listen: (port: number, host: string, cb: () => void) => http.Server }
}

async function loadBackend(): Promise<Backend> {
  const mod = (p: string) => import(pathToFileURL(path.join(BACKEND_ROOT, 'src', p)).href)
  const [server, listener, signature, reports, reactions, software] = await Promise.all([
    mod('server.ts'),
    mod('listeners/DatabaseListener.ts'),
    mod('activitypub/SignatureService.ts'),
    mod('queue/handlers/reportHandler.ts'),
    mod('queue/handlers/reactionHandler.ts'),
    mod('activitypub/instanceSoftware.ts'),
  ])
  return {
    createApp: server.createApp,
    handleNewDM: listener.handleNewDM,
    handleReportJob: reports.handleReportJob,
    handleReactionJob: reactions.handleReactionJob,
    forgetInstanceSoftware: software.forgetInstanceSoftware,
    verifySignature: signature.SignatureService.verifySignature.bind(signature.SignatureService),
    createDigest: signature.SignatureService.createDigest.bind(signature.SignatureService),
  }
}

async function main() {
  const env = loadStackEnv()

  // Set before the backend's config module is imported: it validates the
  // environment at import time and exits the process when a name is missing.
  process.env.NODE_ENV = 'development'
  process.env.SUPABASE_URL = env.HMFED_SUPABASE_URL
  process.env.SUPABASE_ANON_KEY = env.HMFED_SUPABASE_ANON_KEY
  process.env.SUPABASE_SERVICE_ROLE_KEY = env.HMFED_SUPABASE_SERVICE_ROLE_KEY
  process.env.INSTANCE_DOMAIN = INSTANCE_DOMAIN
  process.env.REQUIRE_VALID_SIGNATURES = 'true'
  process.env.LOG_LEVEL = process.env.HMFED_LOG_LEVEL ?? 'error'
  if (!env.HMFED_LIVEKIT_URL || !env.HMFED_LIVEKIT_KEY || !env.HMFED_LIVEKIT_SECRET) {
    throw new Error('stack.env names no LiveKit - run: e2e/federation/stack.sh up')
  }
  process.env.LIVEKIT_URL = env.HMFED_LIVEKIT_URL
  process.env.LIVEKIT_API_KEY = env.HMFED_LIVEKIT_KEY
  process.env.LIVEKIT_API_SECRET = env.HMFED_LIVEKIT_SECRET
  process.env.ALLOW_FEDERATED_VOICE = 'true'
  const lk = new LiveKit(env.HMFED_LIVEKIT_URL, env.HMFED_LIVEKIT_KEY, env.HMFED_LIVEKIT_SECRET)

  const peer = new Peer()
  peer.livekit = lk
  await peer.start(env.HMFED_PEER_HOST)
  console.log(`peer instance on ${peer.base}`)

  const backend = await loadBackend()
  const app = backend.createApp()
  const local = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const localUrl = `http://127.0.0.1:${(local.address() as { port: number }).port}`
  console.log(`local instance on ${localUrl} (${INSTANCE_DOMAIN})`)
  peer.localUrl = localUrl

  const db = createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  try {
    await seed(db, peer)
    const callApId = await caseVoiceInvite(db, peer, localUrl)
    await caseRedelivery(db, peer, localUrl, callApId)
    await caseTamperedBody(db, peer, localUrl)
    await caseUnsharedInvite(db, peer, localUrl)
    await caseVoiceAccept(db, peer, localUrl, callApId)
    await caseInboundDM(db, peer, localUrl)
    await caseOutboundDM(db, peer, backend)
    await caseSignedGet(peer, localUrl, db)
    await casePostVisibility(db, peer, localUrl)
    await caseRfc9421Inbound(db, peer, localUrl)
    await seedReports(db)
    await caseInboundFlag(db, peer, localUrl)
    await caseOutboundFlag(db, peer, localUrl, env, backend)
    await caseInboundReactions(db, peer, localUrl)
    await caseEmojiOrigin({ db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, ids: { alice: ALICE }, post, signedHeaders, assert, eq })
    await caseProfileEmojis({ db, peer, localUrl, ids: { remote: REMOTE }, post, signedHeaders, assert, eq })
    await caseOutboundReactions(db, peer, backend)
    await caseRemoteReactionCounts(db, peer, localUrl)
    await caseDocumentCache(db, localUrl)
    await runOutboundFederationCases({
      db, peer, localUrl, get, env, backendRoot: BACKEND_ROOT, instanceDomain: INSTANCE_DOMAIN,
      alice: { id: ALICE, auth: ALICE_AUTH }, remote: REMOTE, userToken,
      verifySignature: backend.verifySignature, assert, eq, fail,
    })
    await caseInboundPosts({ db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, env, userToken, post, signedHeaders, assert, eq,
      ids: { alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE } })
    await caseSocial({
      db, peer, localUrl, post, signedHeaders, assert, eq,
      ids: { alice: ALICE, aliceAuth: ALICE_AUTH },
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
    })
    await seedServers(db, peer)
    await caseHostedPrivateServer(peer, localUrl)
    await caseProxyReadsAsMember(db, peer, localUrl, env.HMFED_JWT_SECRET)
    await caseProxyLinksOwnMessages(db, peer, localUrl, env.HMFED_JWT_SECRET)
    await caseSyncSignsAsMember(db, peer, localUrl, env.HMFED_JWT_SECRET)
    await seedVoice(db, peer)
    await caseHostedDmCall(db, peer, localUrl, env.HMFED_JWT_SECRET, lk, backend)
    await casePeerHostedDmCall(db, peer, localUrl, env.HMFED_JWT_SECRET, lk, backend)
    await caseRemoteVoiceJoin(db, peer, localUrl, env.HMFED_JWT_SECRET, lk, backend)
    await caseHostedVoiceJoin(db, peer, localUrl, env.HMFED_JWT_SECRET, lk, backend)
    await caseVoiceModeration({
      db, localUrl, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      livekit: { url: env.HMFED_LIVEKIT_URL, key: env.HMFED_LIVEKIT_KEY, secret: env.HMFED_LIVEKIT_SECRET, join: (t) => lk.join(t) },
      peer, bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      ids: { serverId: PRIV_SERVER, channelId: PRIV_VOICE, ownerAuth: ALICE_AUTH, remote: REMOTE },
    })
    await caseSignedOnlyActor(db, peer, localUrl)
    await caseFollowApproval({
      db, peer, assert, eq, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, verifySignature: backend.verifySignature,
      remoteId: REMOTE, locked: { id: BOB, auth: BOB_AUTH, username: 'fx_bob' }, follower: { id: CAROL, auth: CAROL_AUTH, username: 'fx_carol' },
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      // The earlier cases spend the peer's inbox share: a 429 is sent again once the window turns.
      deliver: (activity, signer = { key: peer.key.privateKey, actor: peer.actorUrl }) =>
        deliverSigned(post, signedHeaders, `${localUrl}/inbox`, JSON.stringify(activity), signer.key, `${signer.actor}#main-key`),
    })
    await caseRemoteReplies({ db, localUrl, peerHost: env.HMFED_PEER_HOST, assert, eq })
    await caseQuotes({ db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, ids: { alice: ALICE, remote: REMOTE }, post, signedHeaders, assert, eq })
    await caseQuoteNotifications({ db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, ids: { alice: ALICE, remote: REMOTE }, post, signedHeaders, assert, eq })
    // These deliveries spend the peer's inbox budget.
    await caseVoiceModerationFederation({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      livekit: { url: env.HMFED_LIVEKIT_URL, key: env.HMFED_LIVEKIT_KEY, secret: env.HMFED_LIVEKIT_SECRET, join: (t) => lk.join(t) },
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        hostedServer: PRIV_SERVER, hostedVoice: PRIV_VOICE, ownerAuth: ALICE_AUTH, remote: REMOTE,
        bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, remoteRef: REMOTE_REF, remoteVoice: REMOTE_VOICE,
      },
    })
    // Its two signed presences spend the peer's inbox budget too.
    await caseVoicePresenceRefresh({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, localAlice: LOCAL_ALICE,
      peerSends: (target, activity) => peerSends(peer, target, activity),
      verifySignature: backend.verifySignature, assert, eq,
      ids: {
        alice: ALICE, remote: REMOTE, hostedServer: PRIV_SERVER, hostedVoice: PRIV_VOICE,
        remoteRef: REMOTE_REF, remoteVoice: REMOTE_VOICE,
      },
    })
    await caseSoundboardTokenGrants({
      db, assert, eq, localUrl, serverId: PRIV_SERVER, channelId: PRIV_VOICE,
      member: { id: CAROL, auth: CAROL_AUTH }, bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
    })
    await caseGroupActor({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      ids: {
        alice: ALICE, bob: BOB, carol: CAROL, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseChannelPermissions({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq,
      ids: { alice: ALICE, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, otherChannel: PRIV_VOICE },
    })
    await caseChannelReactionUndo({
      db, peer, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, assert, eq,
      ids: { alice: ALICE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL },
    })
    await caseDmPolicy({ db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq })
    await caseDmBlocks({ db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq, remote: REMOTE })
    await caseDeadEndpoint({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq, ids: { alice: ALICE, remote: REMOTE },
    })
    await caseDmDeletePreview({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
    })
    await caseGroupInvites({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq, remote: REMOTE,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
    })

    await caseStickers({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, get, signedHeaders, signedGetHeaders,
      handleNewDM: backend.handleNewDM, assert, eq,
      ids: {
        alice: ALICE, bob: BOB, remote: REMOTE, conversation: CONVERSATION,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await casePrivateCategories({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, get, signedGetHeaders, assert, eq,
      ids: { remote: REMOTE, hostedServer: PRIV_SERVER },
    })
    await caseGroupRelay({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      ids: {
        alice: ALICE, bob: BOB, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseThreadRoutes({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, get, signedGetHeaders, assert, eq,
      ids: {
        alice: ALICE, remote: REMOTE, privServer: PRIV_SERVER, privGeneral: PRIV_GENERAL, privSecret: PRIV_SECRET,
        pubServer: PUB_SERVER, pubGeneral: PUB_GENERAL,
      },
    })
    await caseEmptyThread({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseThreadDeleteMessages({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseThreadDeleteOlderCopies({
      db, peer, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: { alice: ALICE, aliceAuth: ALICE_AUTH, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL },
    })
    await caseThreadDeletePacing({
      db, peer, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: { alice: ALICE, aliceAuth: ALICE_AUTH, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL },
    })
    await caseDeliveryLanes({
      db, peer, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, assert, eq,
      ids: { alice: ALICE, bob: BOB, remoteRef: REMOTE_REF, remoteVoice: REMOTE_VOICE },
    })
    await caseApConformance({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, get, assert, eq,
      ids: { alice: ALICE, carol: CAROL, remote: REMOTE, pubServer: PUB_SERVER },
    })
    await caseInstanceName({ db, localUrl, backendRoot: BACKEND_ROOT, get, assert, eq, ids: { alice: ALICE, pubServer: PUB_SERVER } })
    await caseApInbound({ db, peer, localUrl, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq, ids: { alice: ALICE, remote: REMOTE } })
    await caseRemoteInteractions({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, env, post, get, signedHeaders,
      verifySignature: backend.verifySignature, assert, eq, fail,
      ids: { alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE },
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
    })
    await casePeerTube({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, get, post, signedHeaders,
      verifySignature: backend.verifySignature, assert, eq, fail,
      ids: { alice: ALICE, aliceAuth: ALICE_AUTH, channel: PUB_GENERAL },
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
    })
    await caseAccountMoveImport({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, env, post, get, signedHeaders,
      verifySignature: backend.verifySignature, assert, eq, fail,
      ids: { carol: CAROL, carolAuth: CAROL_AUTH, bob: BOB },
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
    })
    await caseSystemEvents({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET), assert, eq,
      ids: {
        alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseGroupAuthored({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET), assert, eq,
      ids: {
        alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseDriveLinks({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET), assert, eq,
      ids: {
        alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseDriveLinkAuthors({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, assert, eq,
      ids: {
        alice: ALICE, bob: BOB, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL,
        pubServer: PUB_SERVER, pubGeneral: PUB_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseDriveLinkHosts({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      ids: { alice: ALICE, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL },
    })
    await caseDriveLinkRollback({
      db, peer, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, assert, eq,
      ids: { alice: ALICE, bob: BOB, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL },
    })
    await caseDmDriveLinks({
      db, peer, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, assert, eq,
      ids: { alice: ALICE, conversation: CONVERSATION },
    })
    await caseMemberRemoval({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      ids: { alice: ALICE, carol: CAROL, remote: REMOTE, hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF },
    })
    await caseServerReports({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseCopyAuthority({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, get, assert, eq,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, carolAuth: CAROL_AUTH,
        remote: REMOTE, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseCopyDisplay({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      assert, eq,
      ids: {
        alice: ALICE, bob: BOB, carol: CAROL, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, hiddenChannel: PRIV_SECRET,
        remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseRoleColorForms({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, get, signedHeaders, signedGetHeaders, assert, eq,
      ids: { hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF },
    })
    await caseCopyEmojis({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      assert, eq,
      ids: { bob: BOB, remote: REMOTE, hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL },
    })
    await caseServerWelcome({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE, hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseChannelHostFlags({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      assert, eq,
      ids: { bob: BOB, remote: REMOTE, hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL },
    })
    await caseForumChannels({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      assert, eq,
      ids: { alice: ALICE, bob: BOB, remote: REMOTE, hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL },
    })
    await caseThreadAuthority({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: { alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE, hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF },
    })
    await caseForumStubs({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL,
        remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseForumReplyFirst({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq,
      ids: { remote: REMOTE, hostedServer: PRIV_SERVER },
    })
    await caseForumReplyReadFailure({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq,
      ids: { alice: ALICE, remote: REMOTE, hostedServer: PRIV_SERVER },
    })
    await caseForumStubChannel({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq,
      ids: { remote: REMOTE, hostedServer: PRIV_SERVER },
    })
    await caseLinkPreviewAuthor({ db, peer, backendRoot: BACKEND_ROOT, assert, eq, ids: { alice: ALICE, channel: PUB_GENERAL } })
    // Next to caseLinkPreviewAuthor, whose last read of the peer's host name succeeds.
    await caseLinkPreviewForgedId({ db, peer, backendRoot: BACKEND_ROOT, assert, eq, ids: { alice: ALICE, channel: PUB_GENERAL } })
    await caseBotLinkPreview({ db, peer, backendRoot: BACKEND_ROOT, assert, eq, ids: { alice: ALICE, channel: PUB_GENERAL } })
    await caseAccountKeys({ db, localUrl, backendRoot: BACKEND_ROOT, get, assert, eq, ids: { carol: CAROL } })
    await caseBotCommands({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, userEvents, assert, eq,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE, pubServer: PUB_SERVER, pubChannel: PUB_GENERAL,
        remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseThreadNameAutomod({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, post, signedHeaders, assert, eq,
      ids: { remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL },
    })
    await caseDiscovery({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, env, get, signedGetHeaders, assert, eq,
      aliceAuth: ALICE_AUTH,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: { alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE, pubServer: PUB_SERVER, privServer: PRIV_SERVER },
    })
    await caseRemoteInviteCard({
      db, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, env, assert, eq,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      ids: { alice: ALICE, aliceAuth: ALICE_AUTH, pubServer: PUB_SERVER, pubGeneral: PUB_GENERAL },
    })
    await casePolls({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE,
        conversation: CONVERSATION, callConversation: CALL_CONVERSATION,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    // Last: suspending the peer's account removes it from servers hosted here.
    await caseHostStaff({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      ids: {
        alice: ALICE, carol: CAROL, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF,
      },
    })
    await caseInstanceServerTools({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders,
      verifySignature: backend.verifySignature, assert, eq,
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, carol: CAROL, remote: REMOTE,
        remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
    })
    await caseInboundAuthority({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, assert, eq,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      userEvents: async (client, profileId) => ((await client.rpc('hmfed_broadcasts', { p_topic: `user:${profileId}` })).data ?? []) as any[],
      ids: {
        alice: ALICE, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, carolAuth: CAROL_AUTH, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseRoomBoundaries({
      db, peer, localUrl, get, signedGetHeaders, assert, eq,
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, carolAuth: CAROL_AUTH,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, hostedSecret: PRIV_SECRET, dm: CONVERSATION,
        remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
      },
    })
    await caseClaimedFields({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: { bob: BOB, bobAuth: BOB_AUTH, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL },
    })
    await caseClientAuthority({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, assert, eq,
      anon: createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } }),
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, carolAuth: CAROL_AUTH, remote: REMOTE,
        hostedServer: PRIV_SERVER, remoteRef: REMOTE_REF,
      },
    })
    await caseActivities({
      db, peer, localUrl, localServer: local, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, signedHeaders, assert, eq,
      bearer: (auth) => userToken(auth, env.HMFED_JWT_SECRET),
      asUser: (auth) => createClient(env.HMFED_SUPABASE_URL, env.HMFED_SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: `Bearer ${userToken(auth, env.HMFED_JWT_SECRET)}` } },
      }),
      ids: {
        alice: ALICE, aliceAuth: ALICE_AUTH, bob: BOB, bobAuth: BOB_AUTH, carol: CAROL, remote: REMOTE,
        hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF, remoteChannel: REMOTE_CHANNEL,
        conversation: CONVERSATION, callConversation: CALL_CONVERSATION,
      },
    })
    // Last: closing the instance removes memberships the cases above set up.
    await caseFederationSwitches({
      db, peer, localUrl, instanceDomain: INSTANCE_DOMAIN, backendRoot: BACKEND_ROOT, post, get, signedHeaders, signedGetHeaders,
      assert, eq,
      ids: { bob: BOB, remote: REMOTE, hostedServer: PRIV_SERVER, hostedChannel: PRIV_GENERAL, remoteRef: REMOTE_REF },
    })
  } finally {
    await new Promise<void>((resolve) => local.close(() => resolve()))
    await peer.stop()
  }

  console.log('')
  if (failures) {
    console.error(`${failures} check(s) failed`)
    process.exit(1)
  }
  console.log('all checks passed')
  // The rate limiter's sweep interval keeps the loop alive.
  process.exit(0)
}

main().catch((e) => {
  console.error(`roundtrip failed: ${e?.stack ?? e}`)
  process.exit(1)
})
