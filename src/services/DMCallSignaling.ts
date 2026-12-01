/**
 * DM Call Signaling Service
 *
 * Call membership is recorded by the database (20261201100001_dm_call_membership.sql): a client
 * connected to the call's voice room holds a dm_call_participants row through join_dm_call,
 * heartbeat_dm_call every HEARTBEAT_MS and leave_dm_call, and pg_cron deletes a row unseen for
 * 60 s. Each row change is broadcast as call-membership on dm-call:{conversationId}; a client
 * reads the rows when it opens that channel and applies the broadcasts from then on. Call
 * signals carry only transient UX: ringing, accept, decline, cancel.
 *
 * Apps before 1.9.9 read membership from Realtime presence on the same channel, whose key the
 * client chooses. This client tracks presence for them. It never adds a member from presence:
 * on an instance with dm-call-membership, a member without a row counts only when the database
 * named it as a ring's caller (ring_dm_call) or an answer's sender (send_signal), and only while
 * its presence stays, or LEGACY_PRESENCE_WAIT_MS after that ring or answer until it shows; its
 * row, once it has one, decides instead. On an instance without dm-call-membership, presence is
 * all there is.
 *
 * Every topic is a private channel: dm-call:{conversationId} admits active
 * participants (can_subscribe_to_topic / can_send_to_topic). A ring goes to the
 * receiver's own dm-calls:{profileId} through the ring_dm_call RPC, which sets
 * callerId server-side; no client sends on another user's topic.
 *
 * Federated calls run over ActivityPub voice extensions and hold no membership here -
 * the remote party lives on another instance. The caller's LiveKit hosts the
 * room; the callee's token comes back from its own instance on accept.
 */

import { ref } from 'vue'
import { apiUrl } from '@/services/instanceConfig';
import { SUPABASE_ANON_KEY, SUPABASE_URL, supabase } from '@/supabase'
import type { PostgrestError, RealtimeChannel } from '@supabase/supabase-js'
import { authContextService } from './AuthContextService'
import { hasCapability } from './instanceCapabilities'
import { currentMemberToken } from './realtimeMemberToken'
import { debug } from '@/utils/debug'
import { resolveHarmonyBaseUrl } from '@/utils/discordBridgeSetup'
import { ChannelCloseBackoff } from '@/utils/realtimeRefusal'
import type { CallPermissionCheck } from './DMCallPermissions'
import { SIGNAL_ACK_TIMEOUT_MS, sendSignal as sendRoomSignal } from './signalRelay'


/** start_dm_call_message refused the call: the two accounts are blocked between them. */
export class CallUndeliverableError extends Error {
  readonly code = 'DM_UNDELIVERABLE'
  constructor() {
    super('DM_UNDELIVERABLE')
    this.name = 'CallUndeliverableError'
  }
}

/**
 * Past account_rings_per_minute (20261124100001), local or federated: the refusal, with the
 * message, details and hint moderationRejectionFromError reads.
 */
export class CallRingLimitedError extends Error {
  readonly details?: string
  readonly hint?: string
  readonly code?: string
  constructor(refusal: { message?: string; details?: string; hint?: string; code?: string }) {
    super(refusal.message ?? 'ANTISPAM_RATE_LIMITED')
    this.name = 'CallRingLimitedError'
    this.details = refusal.details
    this.hint = refusal.hint
    this.code = refusal.code
  }
}

export interface CallSignal {
  type: 'initiate' | 'accept' | 'decline' | 'end' | 'join' | 'leave' | 'busy' | 'timeout'
  callerId: string
  callType: 'voice' | 'video'
  timestamp: number
  conversationId: string
  reason?: 'timeout' | 'busy' | 'blocked' | 'dnd' // Decline/busy reasons
  systemMessageId?: string // DB message ID for the call system message
  // Federated call fields
  isFederated?: boolean
  callerFederatedId?: string
  livekitUrl?: string
  roomName?: string
}

export interface ActiveCall {
  conversationId: string
  channelId: string // dm-{conversationId}
  callType: 'voice' | 'video'
  callerId: string
  receiverIds: string[] // who was called (for sending cancel/timeout notifications)
  participants: string[] // profile IDs currently in the call (membership-derived)
  allParticipants: string[] // everyone who ever joined (for the ended message)
  startedAt: Date
  ringing: boolean // still waiting for the first answer
  timeoutTimer?: number // Timer ID for call timeout
  systemMessageId: string | null // DB message ID for the call system message
  // Federated call fields
  isFederated?: boolean
  callerFederatedId?: string
  calleeFederatedId?: string
  livekitUrl?: string
  roomName?: string
}

/**
 * A member's call state: the presence payload each participant tracks while connected to the
 * call (the shape apps before 1.9.9 read), and a dm_call_participants row as this client holds it.
 */
interface CallPresenceMeta {
  callType: 'voice' | 'video'
  joinedAt: string
  isCaller: boolean
  systemMessageId: string | null
}

/** call-membership broadcast on dm-call:{conversationId} (dm_call_participant_announce). */
interface MembershipEvent {
  type: 'joined' | 'updated' | 'left'
  conversationId: string
  profileId: string
  callType?: 'voice' | 'video'
  isCaller?: boolean
  systemMessageId?: string
  joinedAt?: string
  reason?: 'left' | 'removed' | 'timeout'
}

interface ParticipantRow {
  profile_id: string
  call_type: 'voice' | 'video'
  is_caller: boolean
  system_message_id: string | null
  joined_at: string
}

/** This client in a call: the meta it announces, its profile once resolved, and its join_dm_call in flight. */
interface OwnMembership {
  meta: CallPresenceMeta
  profileId: string | null
  joined: Promise<void> | null
}

interface CallMember {
  id: string
  meta: CallPresenceMeta | null
}

/** A member without a row, named by a database-relayed ring or answer (Date.now() ms). */
interface LegacyMember {
  since: number
  present: boolean
  expiry: number
}

export interface FederatedCallInfo {
  callerFederatedId: string
  calleeFederatedId: string
  callerInstanceUrl: string
  livekitUrl: string
  roomName: string
}

/** LiveKit credentials for the caller's room, issued by the caller's instance. */
export interface FederatedCallToken {
  token: string
  wsUrl: string
  roomName: string
}

/** federated_call:* event of the private user channel (VoiceActivityHandler.notifyCallParty). */
export interface FederatedCallEvent {
  callId?: string
  conversationId?: string
  roomName?: string
  partyId?: string
}

class DMCallSignalingService {
  private channels: Map<string, RealtimeChannel> = new Map()
  private channelSetup: Map<string, Promise<RealtimeChannel>> = new Map()
  private activeCalls: Map<string, ActiveCall> = new Map()
  private listeners: Map<string, Set<(signal: CallSignal) => void>> = new Map()
  // This client's membership per conversation; set while in the call.
  private ownMembership: Map<string, OwnMembership> = new Map()
  private heartbeats: Map<string, number> = new Map()
  // dm_call_participants rows of open channels, kept by call-membership broadcasts.
  private recordedMembers: Map<string, Map<string, CallPresenceMeta>> = new Map()
  // Broadcasts held while a channel's rows are read; applied after them, in order.
  private membershipBuffers: Map<string, { channel: RealtimeChannel; events: MembershipEvent[] }> = new Map()
  // Members of apps before 1.9.9, which record no row, per conversation.
  private legacyMembers: Map<string, Map<string, LegacyMember>> = new Map()
  // This client's profile, the presence key of its call channels.
  private selfProfileId: string | null = null
  // Debounce for "membership empty -> call over" so a rejoin does not end a live call.
  private emptyGraceTimers: Map<string, number> = new Map()
  // Callee-side watchdogs bounding a ring whose caller vanished.
  private ringWatchdogs: Map<string, number> = new Map()
  // Conversations whose channel stays open until the call ends (followCall).
  private followedCalls: Set<string> = new Set()
  // Open channels whose membership is current: rows read, or, without them, a presence sync.
  private membershipSynced: Set<string> = new Set()
  private membershipWaiters: Map<string, Set<() => void>> = new Map()
  // In-flight isCallLive checks per conversation; each holds the channel.
  private membershipProbes: Map<string, number> = new Map()
  private ringTimeoutHandlers: Set<(conversationId: string) => void> = new Set()
  // Channels this client removed: their CLOSED is no server close.
  private releasedChannels = new WeakSet<RealtimeChannel>()
  // Channels still joining, and the count of cleanups: one that joined across a cleanup is released.
  private openingChannels: Set<RealtimeChannel> = new Set()
  private generation = 0
  private closeBackoffs: Map<string, ChannelCloseBackoff> = new Map()
  private rebuildTimers: Map<string, number> = new Map()

  // Reactive counter. Vue computeds must read callStateVersion.value to
  // re-evaluate on call state changes; the Maps themselves are not reactive.
  public callStateVersion = ref(0)
  private bumpVersion() { this.callStateVersion.value++ }

  private setActiveCall(conversationId: string, call: ActiveCall) {
    this.activeCalls.set(conversationId, call)
    this.bumpVersion()
  }

  private deleteActiveCall(conversationId: string) {
    this.clearRingWatchdog(conversationId)
    this.forgetLegacyMembers(conversationId)
    this.activeCalls.delete(conversationId)
    this.bumpVersion()
    if (this.followedCalls.delete(conversationId)) this.releaseChannelIfUnused(conversationId)
  }

  private readonly CALL_TIMEOUT_MS = 30000
  // Exceeds CALL_TIMEOUT_MS: the caller cancels its own no-answer ring first;
  // this only fires when that client died.
  private readonly RING_WATCHDOG_MS = 45000
  private readonly EMPTY_CALL_GRACE_MS = 5000
  // Bounds subscribe plus the membership read of a channel opened to check liveness.
  private readonly MEMBERSHIP_PROBE_MS = 3000
  // A third of the sweep's 60 s: one lost heartbeat keeps the row.
  private readonly HEARTBEAT_MS = 20000
  // A 1.9.8 app tracks presence once its voice join connects, bounded by its own 5 s wait.
  private readonly LEGACY_PRESENCE_WAIT_MS = 30000

  constructor() {
    if (typeof window !== 'undefined') window.addEventListener('pagehide', () => this.leaveOnPageHide())
  }

  /** dm_call_participants exists on the instance: membership is its rows, not presence. */
  private recordsMembership(): boolean {
    return hasCapability('dm-call-membership')
  }

  // CHANNEL LIFECYCLE
  // One channel per conversation, shared by signal listeners (DMHeader),
  // membership and presence tracking. Released when none needs it.

  private ensureChannel(conversationId: string): Promise<RealtimeChannel> {
    let setup = this.channelSetup.get(conversationId)
    if (!setup) {
      const created: Promise<RealtimeChannel> = this.createChannel(conversationId).catch(error => {
        if (this.channelSetup.get(conversationId) === created) this.channelSetup.delete(conversationId)
        throw error
      })
      setup = created
      this.channelSetup.set(conversationId, setup)
    }
    return setup
  }

  private async createChannel(conversationId: string): Promise<RealtimeChannel> {
    const { generation } = this
    // Presence key is the profile id; participant identity is profile ids throughout.
    const profileId = await authContextService.getCurrentProfileId().catch(() => null)
    if (generation !== this.generation) throw new Error('Call channels closed')
    if (profileId) this.selfProfileId = profileId

    // realtime-js keeps one channel per topic and the first config wins, so
    // this is the only place the topic is opened.
    const channel = supabase.channel(`dm-call:${conversationId}`, {
      config: { private: true, broadcast: { ack: true }, presence: { key: profileId ?? `anon-${Date.now()}` } }
    })

    channel
      .on('broadcast', { event: 'call-signal' }, (payload) => {
        const signal = payload.payload as CallSignal
        debug.log('Received call signal:', {
          conversation: conversationId,
          type: signal.type,
          from: signal.callerId,
          callType: signal.callType
        })
        // An answer stops the caller's ring timer whether or not a listener is
        // mounted; membership confirms it only once the answerer has connected.
        if (signal.type === 'accept' || signal.type === 'join') this.handleRemoteSignal(signal)
        this.listeners.get(conversationId)?.forEach(listener => listener(signal))
      })
      .on('broadcast', { event: 'call-membership' }, (payload) => {
        this.receiveMembership(conversationId, payload.payload as MembershipEvent)
      })
      .on('presence', { event: 'sync' }, () => {
        if (this.recordsMembership()) {
          this.applyLegacyPresence(conversationId)
          return
        }
        this.applyMembership(conversationId)
        this.markMembershipSynced(conversationId)
      })

    this.openingChannels.add(channel)
    try {
      await new Promise<void>((resolve, reject) => {
        channel.subscribe((status) => {
          debug.log(`Call channel dm-call:${conversationId} status:`, status)
          if (status === 'SUBSCRIBED') {
            this.closeBackoff(conversationId).joined()
            resolve()
          } else if (status === 'CLOSED') {
            reject(new Error('Channel CLOSED'))
            this.handleChannelClosed(conversationId, channel)
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            reject(new Error(`Channel ${status}`))
          }
        })
      })
    } finally {
      this.openingChannels.delete(channel)
    }
    if (generation !== this.generation) throw new Error('Call channels closed')

    this.channels.set(conversationId, channel)
    // Subscribed first: a broadcast sent while the rows are read is held, not lost.
    if (this.recordsMembership()) void this.loadMembership(conversationId, channel)

    // track() may have been requested while the channel was connecting.
    const own = this.ownMembership.get(conversationId)
    if (own) {
      await channel.track(own.meta)
    }

    return channel
  }

  private channelNeeded(conversationId: string): boolean {
    return (this.listeners.get(conversationId)?.size ?? 0) > 0 || this.ownMembership.has(conversationId)
      || this.followedCalls.has(conversationId) || this.membershipProbes.has(conversationId)
  }

  private closeBackoff(conversationId: string): ChannelCloseBackoff {
    let backoff = this.closeBackoffs.get(conversationId)
    if (!backoff) {
      backoff = new ChannelCloseBackoff()
      this.closeBackoffs.set(conversationId, backoff)
    }
    return backoff
  }

  /**
   * A server close (events limit, expired token, channel process stop) ends a channel for good in
   * realtime-js. A topic still needed is opened again after a backoff, as openRebuildingChannel
   * does; createChannel reads the rows and tracks this client's presence on it again.
   */
  private handleChannelClosed(conversationId: string, channel: RealtimeChannel): void {
    if (this.releasedChannels.has(channel)) return
    const current = this.channels.get(conversationId)
    if (current && current !== channel) return
    this.channels.delete(conversationId)
    this.channelSetup.delete(conversationId)
    this.forgetMembership(conversationId)
    if (!this.channelNeeded(conversationId) || this.rebuildTimers.has(conversationId)) return
    const delay = this.closeBackoff(conversationId).next()
    debug.warn(`Call channel dm-call:${conversationId} closed by the server; reopening in ${Math.round(delay)} ms`)
    const timer = window.setTimeout(() => {
      this.rebuildTimers.delete(conversationId)
      if (!this.channelNeeded(conversationId) || this.channels.has(conversationId) || this.channelSetup.has(conversationId)) return
      this.ensureChannel(conversationId).catch(error => {
        debug.warn('Call channel reopen failed:', conversationId, error)
      })
    }, delay)
    this.rebuildTimers.set(conversationId, timer)
  }

  private releaseChannelIfUnused(conversationId: string): void {
    if (this.channelNeeded(conversationId)) return

    const rebuild = this.rebuildTimers.get(conversationId)
    if (rebuild) {
      clearTimeout(rebuild)
      this.rebuildTimers.delete(conversationId)
    }
    const channel = this.channels.get(conversationId)
    if (channel) {
      this.releasedChannels.add(channel)
      channel.unsubscribe()
    }
    this.channels.delete(conversationId)
    this.channelSetup.delete(conversationId)
    this.forgetMembership(conversationId)
    // Presence bounds them; without the channel there is none to read.
    this.forgetLegacyMembers(conversationId)

    const graceTimer = this.emptyGraceTimers.get(conversationId)
    if (graceTimer) {
      clearTimeout(graceTimer)
      this.emptyGraceTimers.delete(conversationId)
    }
  }

  /** Returns an unsubscribe function; the channel closes when the last listener leaves. */
  subscribeToConversation(conversationId: string, onSignal: (signal: CallSignal) => void): () => void {
    if (!this.listeners.has(conversationId)) {
      this.listeners.set(conversationId, new Set())
    }
    this.listeners.get(conversationId)!.add(onSignal)

    this.ensureChannel(conversationId).catch(error => {
      debug.error('Failed to open call channel:', conversationId, error)
    })

    return () => {
      const listeners = this.listeners.get(conversationId)
      if (listeners) {
        listeners.delete(onSignal)
        if (listeners.size === 0) {
          this.listeners.delete(conversationId)
          this.releaseChannelIfUnused(conversationId)
        }
      }
    }
  }

  // MEMBERSHIP

  /**
   * Announce this client as an active call participant. Called once the DM's
   * voice connection is established. Records a dm_call_participants row, held by
   * heartbeats until withdrawFromCall or a closing page, and tracks the same meta
   * as presence for apps before 1.9.9.
   */
  async announceInCall(conversationId: string, meta: Omit<CallPresenceMeta, 'joinedAt'>): Promise<void> {
    const fullMeta: CallPresenceMeta = { ...meta, joinedAt: new Date().toISOString() }
    const own: OwnMembership = { meta: fullMeta, profileId: null, joined: null }
    this.ownMembership.set(conversationId, own)

    const tracked = this.ensureChannel(conversationId)
      .then(channel => channel.track(fullMeta))
      .then(() => debug.log('Tracking call presence for conversation:', conversationId))
      .catch(error => debug.error('Failed to track call presence:', error))
    if (!this.recordsMembership()) {
      await tracked
      return
    }

    const { generation } = this
    own.profileId = await authContextService.getCurrentProfileId().catch(() => null)
    if (generation !== this.generation || this.ownMembership.get(conversationId) !== own) return
    if (own.profileId) this.selfProfileId = own.profileId
    own.joined = this.recordJoin(conversationId, own)
    this.startHeartbeat(conversationId)
    await Promise.all([tracked, own.joined])
    this.applyMembership(conversationId)
  }

  /** Ends this client's membership: the row goes (leave_dm_call), then the presence. */
  async withdrawFromCall(conversationId: string): Promise<void> {
    const own = this.ownMembership.get(conversationId)
    if (!own) return
    this.ownMembership.delete(conversationId)
    this.stopHeartbeat(conversationId)

    if (this.recordsMembership()) {
      // A join still in flight would land after the leave and hold the row until the sweep.
      await own.joined
      try {
        const { error } = await supabase.rpc('leave_dm_call', { p_conversation_id: conversationId })
        if (error) debug.warn('leave_dm_call failed:', error.message)
      } catch (error) {
        debug.warn('leave_dm_call failed:', error)
      }
      if (own.profileId) this.recordedMembers.get(conversationId)?.delete(own.profileId)
    }

    const channel = this.channels.get(conversationId)
    if (channel) {
      try {
        await channel.untrack()
      } catch (error) {
        debug.warn('Failed to untrack call presence:', error)
      }
    }
    this.releaseChannelIfUnused(conversationId)
  }

  private async recordJoin(conversationId: string, own: OwnMembership): Promise<void> {
    try {
      const { error } = await supabase.rpc('join_dm_call', {
        p_conversation_id: conversationId,
        p_call_type: own.meta.callType,
        p_system_message_id: own.meta.systemMessageId,
      })
      if (error) debug.warn('join_dm_call failed:', error.message)
    } catch (error) {
      debug.warn('join_dm_call failed:', error)
    }
  }

  private startHeartbeat(conversationId: string): void {
    this.stopHeartbeat(conversationId)
    const timer = window.setInterval(() => void this.heartbeat(conversationId), this.HEARTBEAT_MS)
    this.heartbeats.set(conversationId, timer)
  }

  private stopHeartbeat(conversationId: string): void {
    const timer = this.heartbeats.get(conversationId)
    if (timer) clearInterval(timer)
    this.heartbeats.delete(conversationId)
  }

  /** false from heartbeat_dm_call: the row is gone (swept, or the join failed); it is joined again. */
  private async heartbeat(conversationId: string): Promise<void> {
    const own = this.ownMembership.get(conversationId)
    if (!own) return
    try {
      const { data, error } = await supabase.rpc('heartbeat_dm_call', { p_conversation_id: conversationId })
      if (error) {
        debug.warn('heartbeat_dm_call failed:', error.message)
        return
      }
      if (data !== false || this.ownMembership.get(conversationId) !== own) return
      own.joined = this.recordJoin(conversationId, own)
      await own.joined
    } catch (error) {
      debug.warn('heartbeat_dm_call failed:', error)
    }
  }

  /**
   * A closing page leaves its calls with a keepalive leave_dm_call, with the token Realtime holds:
   * supabase.rpc waits for auth-js's lock, which an unloading page never gets. A page that does not
   * close (back/forward cache) leaves through the transport's connection-lost.
   */
  private leaveOnPageHide(): void {
    if (this.ownMembership.size === 0 || !this.recordsMembership()) return
    const token = currentMemberToken()
    for (const conversationId of this.ownMembership.keys()) {
      this.stopHeartbeat(conversationId)
      if (!token) continue
      try {
        void fetch(`${SUPABASE_URL}/rest/v1/rpc/leave_dm_call`, {
          method: 'POST',
          keepalive: true,
          headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ p_conversation_id: conversationId }),
        }).catch(() => {})
      } catch {
        // sweep_stale_dm_call_participants removes the row 60 s after the last heartbeat.
      }
    }
  }

  /**
   * Reads the conversation's rows into recordedMembers once its channel is subscribed. Broadcasts
   * arriving meanwhile are held and applied after the rows: Realtime delivers one topic's
   * broadcasts in commit order, so replaying them over the read is exact.
   */
  private async loadMembership(conversationId: string, channel: RealtimeChannel): Promise<void> {
    if (this.membershipBuffers.get(conversationId)?.channel === channel) return
    const buffer = { channel, events: [] as MembershipEvent[] }
    this.membershipBuffers.set(conversationId, buffer)
    let rows: ParticipantRow[] | null = null
    try {
      const { data, error } = await supabase
        .from('dm_call_participants')
        .select('profile_id, call_type, is_caller, system_message_id, joined_at')
        .eq('conversation_id', conversationId)
      if (error) debug.warn('Reading call members failed:', conversationId, error.message)
      else rows = (data ?? []) as ParticipantRow[]
    } catch (error) {
      debug.warn('Reading call members failed:', conversationId, error)
    }
    // Superseded by a newer channel's read, or forgotten with the channel.
    if (this.membershipBuffers.get(conversationId) !== buffer) return
    this.membershipBuffers.delete(conversationId)
    if (!rows || this.channels.get(conversationId) !== channel) return

    this.recordedMembers.set(conversationId, new Map(rows.map(row => [row.profile_id, {
      callType: row.call_type,
      joinedAt: row.joined_at,
      isCaller: row.is_caller,
      systemMessageId: row.system_message_id,
    }])))
    for (const event of buffer.events) this.applyMembershipEvent(conversationId, event)
    this.membershipSynced.add(conversationId)
    this.applyMembership(conversationId)
    this.markMembershipSynced(conversationId)
  }

  private receiveMembership(conversationId: string, event: MembershipEvent): void {
    if (!this.recordsMembership() || typeof event?.profileId !== 'string') return
    const buffer = this.membershipBuffers.get(conversationId)
    if (buffer) {
      buffer.events.push(event)
      return
    }
    // A failed read leaves the rows unknown: the next change reads them again.
    if (!this.membershipSynced.has(conversationId)) {
      const channel = this.channels.get(conversationId)
      if (channel) void this.loadMembership(conversationId, channel)
      return
    }
    this.applyMembershipEvent(conversationId, event)
    this.applyMembership(conversationId)
  }

  private applyMembershipEvent(conversationId: string, event: MembershipEvent): void {
    let rows = this.recordedMembers.get(conversationId)
    if (!rows) {
      rows = new Map()
      this.recordedMembers.set(conversationId, rows)
    }
    if (event.type === 'left') {
      rows.delete(event.profileId)
      return
    }
    rows.set(event.profileId, {
      callType: event.callType === 'video' ? 'video' : 'voice',
      joinedAt: event.joinedAt ?? new Date().toISOString(),
      isCaller: event.isCaller === true,
      systemMessageId: event.systemMessageId ?? null,
    })
  }

  private markMembershipSynced(conversationId: string): void {
    this.membershipSynced.add(conversationId)
    this.membershipWaiters.get(conversationId)?.forEach(resolve => resolve())
  }

  private forgetMembership(conversationId: string): void {
    this.membershipSynced.delete(conversationId)
    this.recordedMembers.delete(conversationId)
    this.membershipBuffers.delete(conversationId)
  }

  /**
   * Who is in the call, null while unknown. With dm_call_participants: its rows, members of apps
   * before 1.9.9 (legacyMembers), and this client while it announces itself. Without: the
   * channel's presence keys.
   */
  private currentMembers(conversationId: string): CallMember[] | null {
    if (!this.recordsMembership()) {
      const channel = this.channels.get(conversationId)
      if (!channel) return null
      const state = channel.presenceState<CallPresenceMeta>()
      return Object.keys(state).map(id => ({ id, meta: state[id][0] ?? null }))
    }
    const rows = this.recordedMembers.get(conversationId)
    if (!rows || !this.membershipSynced.has(conversationId)) return null
    const members = new Map<string, CallPresenceMeta | null>(rows)
    const now = Date.now()
    for (const [id, entry] of this.legacyMembers.get(conversationId) ?? []) {
      if (!members.has(id) && (entry.present || now - entry.since < this.LEGACY_PRESENCE_WAIT_MS)) members.set(id, null)
    }
    const own = this.ownMembership.get(conversationId)
    if (own?.profileId && !members.has(own.profileId)) members.set(own.profileId, own.meta)
    return [...members].map(([id, meta]) => ({ id, meta }))
  }

  /**
   * A member named by the database: a ring's caller or an answer's sender. Counted until
   * LEGACY_PRESENCE_WAIT_MS without presence, then while its presence stays; not when it holds a
   * row. Not this client, whose own answers echo back.
   */
  private noteLegacyMember(conversationId: string, profileId: string): void {
    if (!this.recordsMembership() || !profileId || profileId === this.selfProfileId) return
    if (this.recordedMembers.get(conversationId)?.has(profileId)) return
    let members = this.legacyMembers.get(conversationId)
    if (!members) {
      members = new Map()
      this.legacyMembers.set(conversationId, members)
    }
    const existing = members.get(profileId)
    if (existing?.present) return
    if (existing) clearTimeout(existing.expiry)
    const entry: LegacyMember = { since: Date.now(), present: false, expiry: 0 }
    members.set(profileId, entry)
    // Already tracking: its presence arrived before the answer did.
    if (Object.prototype.hasOwnProperty.call(this.channels.get(conversationId)?.presenceState() ?? {}, profileId)) {
      entry.present = true
      return
    }
    entry.expiry = window.setTimeout(() => {
      if (this.legacyMembers.get(conversationId)?.get(profileId) !== entry || entry.present) return
      this.dropLegacyMember(conversationId, profileId)
      this.applyMembership(conversationId)
    }, this.LEGACY_PRESENCE_WAIT_MS)
  }

  private dropLegacyMember(conversationId: string, profileId: string): void {
    const members = this.legacyMembers.get(conversationId)
    const entry = members?.get(profileId)
    if (!members || !entry) return
    clearTimeout(entry.expiry)
    members.delete(profileId)
    if (members.size === 0) this.legacyMembers.delete(conversationId)
  }

  private forgetLegacyMembers(conversationId: string): void {
    for (const id of [...(this.legacyMembers.get(conversationId)?.keys() ?? [])]) this.dropLegacyMember(conversationId, id)
  }

  /** Presence marks a legacy member as there, and its key going drops it; it adds no one. */
  private applyLegacyPresence(conversationId: string): void {
    const members = this.legacyMembers.get(conversationId)
    const channel = this.channels.get(conversationId)
    if (!members || !channel) return
    const keys = new Set(Object.keys(channel.presenceState()))
    let changed = false
    for (const [id, entry] of [...members]) {
      if (keys.has(id)) {
        if (entry.present) continue
        entry.present = true
        clearTimeout(entry.expiry)
      } else if (entry.present) {
        this.dropLegacyMember(conversationId, id)
      } else {
        continue
      }
      changed = true
    }
    if (changed) this.applyMembership(conversationId)
  }

  /**
   * Reconcile local call state with the call's members, which are
   * authoritative for who is connected. Federated calls hold no membership.
   */
  private applyMembership(conversationId: string): void {
    const call = this.activeCalls.get(conversationId)
    if (call?.isFederated) return

    const members = this.currentMembers(conversationId)
    if (!members) return
    for (const id of this.recordedMembers.get(conversationId)?.keys() ?? []) this.dropLegacyMember(conversationId, id)
    const userIds = members.map(m => m.id)

    if (userIds.length > 0) {
      const graceTimer = this.emptyGraceTimers.get(conversationId)
      if (graceTimer) {
        clearTimeout(graceTimer)
        this.emptyGraceTimers.delete(conversationId)
      }

      const metas = members.filter((m): m is { id: string; meta: CallPresenceMeta } => m.meta !== null)

      if (!call) {
        if (metas.length === 0) return
        // Ongoing call discovered: DM opened late, or after a refresh.
        const earliest = metas.reduce((a, b) => (a.meta.joinedAt <= b.meta.joinedAt ? a : b))
        const caller = metas.find(m => m.meta.isCaller) ?? earliest
        this.setActiveCall(conversationId, {
          conversationId,
          channelId: `dm-${conversationId}`,
          callType: metas.some(m => m.meta.callType === 'video') ? 'video' : 'voice',
          callerId: caller.id,
          receiverIds: [],
          participants: userIds,
          allParticipants: [...userIds],
          startedAt: new Date(earliest.meta.joinedAt),
          ringing: false,
          systemMessageId: metas.find(m => m.meta.systemMessageId)?.meta.systemMessageId ?? null,
        })
        debug.log('Discovered ongoing call:', conversationId, userIds)
        return
      }

      call.participants = userIds
      for (const id of userIds) {
        if (!call.allParticipants.includes(id)) call.allParticipants.push(id)
      }
      if (!call.systemMessageId) {
        call.systemMessageId = metas.find(m => m.meta.systemMessageId)?.meta.systemMessageId ?? null
      }
      if (call.ringing && userIds.some(id => id !== call.callerId)) {
        call.ringing = false
        if (call.timeoutTimer) {
          clearTimeout(call.timeoutTimer)
          call.timeoutTimer = undefined
        }
      }
      // A ringing call does not end on empty membership; the watchdog bounds it
      // until someone answers.
      if (!call.ringing) this.clearRingWatchdog(conversationId)
      this.bumpVersion()
      return
    }

    // Membership empty. A ringing call has no callee member yet; otherwise the
    // call ends once the grace period confirms nobody rejoins.
    if (!call || call.ringing) return
    if (this.emptyGraceTimers.has(conversationId)) return

    const timer = window.setTimeout(() => {
      this.emptyGraceTimers.delete(conversationId)
      const current = this.activeCalls.get(conversationId)
      const stillEmpty = (this.currentMembers(conversationId)?.length ?? 0) === 0
      if (current && !current.ringing && stillEmpty) {
        debug.log('Call membership empty - ending call:', conversationId)
        void this.finalizeCallMessage(current)
        this.deleteActiveCall(conversationId)
      }
    }, this.EMPTY_CALL_GRACE_MS)
    this.emptyGraceTimers.set(conversationId, timer)
  }

  private clearRingWatchdog(conversationId: string): void {
    const watchdog = this.ringWatchdogs.get(conversationId)
    if (watchdog) {
      clearTimeout(watchdog)
      this.ringWatchdogs.delete(conversationId)
    }
  }

  /**
   * Broadcast a call signal on the conversation channel. Opens it when no
   * subscription exists, e.g. accepting from the global incoming-call modal
   * before DMHeader mounts, and releases it afterwards unless a listener or
   * this client's membership claimed it meanwhile.
   */
  async sendSignal(conversationId: string, signal: CallSignal): Promise<void> {
    debug.log('Sending call signal:', {
      conversation: conversationId,
      type: signal.type,
      from: signal.callerId,
      callType: signal.callType
    })

    // The database names the sender and the conversation; the rest of the signal is the client's.
    await sendRoomSignal(`dm-call:${conversationId}`, 'call-signal',
      { type: signal.type, callType: signal.callType, reason: signal.reason },
      () => this.broadcastSignal(conversationId, signal))
  }

  /** The signal as a client broadcast, as an instance without send_signal takes it; the send's outcome. */
  private async broadcastSignal(conversationId: string, signal: CallSignal): Promise<string> {
    const held = this.channels.has(conversationId) || this.channelSetup.has(conversationId)
    try {
      const channel = await this.ensureChannel(conversationId)
      return await channel.send({
        type: 'broadcast',
        event: 'call-signal',
        payload: signal
      }, { timeout: SIGNAL_ACK_TIMEOUT_MS })
    } finally {
      if (!held) this.releaseChannelIfUnused(conversationId)
    }
  }

  /**
   * Rings, or stops ringing, each receiver on its own dm-calls topic through
   * ring_dm_call. The server names the caller and skips non-participants and
   * blocked receivers.
   */
  private async ringReceivers(
    conversationId: string,
    receiverIds: string[],
    signal: 'initiate' | 'end' | 'timeout',
    callType: 'voice' | 'video',
    systemMessageId?: string | null
  ): Promise<PostgrestError | null> {
    if (receiverIds.length === 0) return null
    const { error } = await supabase.rpc('ring_dm_call', {
      p_conversation_id: conversationId,
      p_receiver_ids: receiverIds,
      p_signal: signal,
      p_call_type: callType,
      p_system_message_id: systemMessageId ?? null,
    })
    if (error) debug.error(`ring_dm_call(${signal}) failed:`, error.message)
    return error
  }

  /**
   * Throws CallUndeliverableError when placing a call in the conversation
   * would be refused for a block (check_dm_call: the refusals of
   * start_dm_call_message, with nothing posted). Any other failure passes;
   * the call attempt answers it.
   */
  async checkCallDeliverable(conversationId: string): Promise<void> {
    const { error } = await supabase.rpc('check_dm_call', { p_conversation_id: conversationId })
    if (error && /DM_UNDELIVERABLE/.test(`${error.message} ${error.hint ?? ''}`)) {
      throw new CallUndeliverableError()
    }
  }

  /**
   * Ring each receiver on their own ring topic (dm-calls:{receiverId}) and
   * arm the CALL_TIMEOUT_MS no-answer timer. Posts the call notice through
   * start_dm_call_message first so its id can ride along in the signal.
   * Throws CallUndeliverableError when the notice is refused for a block
   * between the two accounts (DM_UNDELIVERABLE): ring_dm_call would ring
   * no one, and nothing is rung.
   */
  async initiateCall(
    conversationId: string,
    callerId: string,
    callType: 'voice' | 'video',
    receiverIds: string[] // Who to call
  ): Promise<void> {
    const startedAt = new Date()

    let systemMessageId: string | null = null
    let refused = false
    try {
      const { data: msgId, error } = await supabase.rpc('start_dm_call_message', {
        p_conversation_id: conversationId,
        p_call_type: callType,
      })
      if (error) {
        refused = /DM_UNDELIVERABLE/.test(`${error.message} ${error.hint ?? ''}`)
        debug.error('Failed to post call system message:', error.message)
      } else {
        systemMessageId = (msgId as string | null) ?? null
      }
    } catch (error) {
      debug.error('Failed to post call system message:', error)
    }
    if (refused) throw new CallUndeliverableError()
    
    const timeoutTimer = window.setTimeout(() => {
      void this.handleCallTimeout(conversationId)
    }, this.CALL_TIMEOUT_MS)
    
    this.setActiveCall(conversationId, {
      conversationId,
      channelId: `dm-${conversationId}`,
      callType,
      callerId,
      receiverIds,
      participants: [callerId],
      allParticipants: [callerId],
      startedAt,
      ringing: true,
      timeoutTimer,
      systemMessageId,
    })

    const ringRefusal = await this.ringReceivers(conversationId, receiverIds, 'initiate', callType, systemMessageId)
    // Past account_rings_per_minute (20261124100001) nothing rang: the call ends here and the
    // refusal, which names the limit, goes to the caller.
    if (ringRefusal && /ANTISPAM_RATE_LIMITED/.test(ringRefusal.message)) {
      clearTimeout(timeoutTimer)
      const call = this.activeCalls.get(conversationId)
      this.deleteActiveCall(conversationId)
      if (call) await this.finalizeCallMessage(call)
      throw new CallRingLimitedError(ringRefusal)
    }
  }
  
  /**
   * Caller side: this client's ring went unanswered for CALL_TIMEOUT_MS, or a
   * federated ring timed out. Runs after the call has left activeCalls.
   * Returns an unsubscribe function.
   */
  onRingTimeout(handler: (conversationId: string) => void): () => void {
    this.ringTimeoutHandlers.add(handler)
    return () => this.ringTimeoutHandlers.delete(handler)
  }

  /**
   * No answer within CALL_TIMEOUT_MS. The call ends here, synchronously: an
   * answer applied before this runs wins; one applied after finds no call,
   * and its sender gets the 'timeout' ring and ends the call on its side.
   */
  private async handleCallTimeout(conversationId: string): Promise<void> {
    const call = this.activeCalls.get(conversationId)
    if (!call?.ringing) {
      debug.log('⏰ Timeout fired but call was answered or ended')
      return
    }

    debug.log('⏰ Call timeout - no answer')
    call.timeoutTimer = undefined
    this.deleteActiveCall(conversationId)
    this.ringTimeoutHandlers.forEach(handler => handler(conversationId))

    await this.finalizeCallMessage(call)
    await this.ringReceivers(conversationId, call.receiverIds, 'timeout', call.callType)
  }

  /** False when the call is gone: the ring ended before this answer. */
  async acceptCall(
    conversationId: string,
    userId: string
  ): Promise<boolean> {
    const call = this.activeCalls.get(conversationId)
    if (!call) return false

    if (call.timeoutTimer) {
      debug.log('⏰ Clearing timeout timer - call accepted')
      clearTimeout(call.timeoutTimer)
      call.timeoutTimer = undefined
    }
    call.ringing = false
    this.clearRingWatchdog(conversationId)

    const signal: CallSignal = {
      type: 'accept',
      callerId: userId,
      callType: call.callType,
      timestamp: Date.now(),
      conversationId
    }

    if (!call.participants.includes(userId)) {
      call.participants.push(userId)
    }
    if (!call.allParticipants.includes(userId)) {
      call.allParticipants.push(userId)
    }
    this.bumpVersion()

    // Conversation channel reaches the caller's DMHeader.
    await this.sendSignal(conversationId, signal)

    debug.log('Accept signal sent on conversation channel:', conversationId)
    return true
  }

  /**
   * `reason` is sent when send_signal takes it (busy, blocked, dnd); a receiver's gate has others
   * (CallPermissionCheck), which decline without one.
   */
  async declineCall(
    conversationId: string,
    userId: string,
    reason?: CallPermissionCheck['reason']
  ): Promise<void> {
    const call = this.activeCalls.get(conversationId)
    
    if (call?.timeoutTimer) {
      clearTimeout(call.timeoutTimer)
    }
    
    const signal: CallSignal = {
      type: reason === 'busy' ? 'busy' : 'decline',
      callerId: userId,
      callType: 'voice', // doesn't matter for decline
      timestamp: Date.now(),
      conversationId,
      reason: reason === 'busy' || reason === 'blocked' || reason === 'dnd' ? reason : undefined
    }
    
    try {
      await this.sendSignal(conversationId, signal)
    } finally {
      this.deleteActiveCall(conversationId)
    }
  }

  async endCall(
    conversationId: string,
    userId: string
  ): Promise<void> {
    const call = this.activeCalls.get(conversationId)

    if (call?.timeoutTimer) {
      clearTimeout(call.timeoutTimer)
    }

    await this.withdrawFromCall(conversationId)

    if (call) {
      await this.finalizeCallMessage(call)
    }

    const signal: CallSignal = {
      type: 'end',
      callerId: userId,
      callType: 'voice',
      timestamp: Date.now(),
      conversationId
    }

    this.deleteActiveCall(conversationId)

    await this.sendSignal(conversationId, signal)
  }

  /** Join an ongoing call. False when the call is gone. */
  async joinCall(
    conversationId: string,
    userId: string
  ): Promise<boolean> {
    const call = this.activeCalls.get(conversationId)
    if (!call) return false

    const signal: CallSignal = {
      type: 'join',
      callerId: userId,
      callType: call.callType,
      timestamp: Date.now(),
      conversationId
    }

    call.ringing = false
    if (call.timeoutTimer) {
      clearTimeout(call.timeoutTimer)
      call.timeoutTimer = undefined
    }
    if (!call.participants.includes(userId)) {
      call.participants.push(userId)
    }
    if (!call.allParticipants.includes(userId)) {
      call.allParticipants.push(userId)
    }
    this.bumpVersion()

    await this.sendSignal(conversationId, signal)
    return true
  }

  /**
   * Leave a call; remaining participants continue. A caller leaving while the
   * call is still ringing acts as a cancel: 'end' goes to the receivers so
   * their incoming-call UI dismisses.
   */
  async leaveCall(
    conversationId: string,
    userId: string
  ): Promise<void> {
    await this.withdrawFromCall(conversationId)

    const call = this.activeCalls.get(conversationId)
    if (!call) return

    if (call.timeoutTimer) {
      clearTimeout(call.timeoutTimer)
      call.timeoutTimer = undefined
    }

    const isCallerCancel = call.ringing && userId === call.callerId

    call.participants = call.participants.filter(id => id !== userId)

    if (isCallerCancel) {
      // Caller hung up before any answer - cancel the ring everywhere.
      await this.finalizeCallMessage(call)
      this.deleteActiveCall(conversationId)

      const endSignal: CallSignal = {
        type: 'end',
        callerId: userId,
        callType: call.callType,
        timestamp: Date.now(),
        conversationId
      }

      // Ring topics reach GlobalDMCallListener, which dismisses the modal. ring_dm_call needs no
      // channel of this client, so a call whose join failed for Realtime still cancels its ring.
      await this.ringReceivers(conversationId, call.receiverIds, 'end', call.callType)
      await this.sendSignal(conversationId, endSignal)
      return
    }

    const signal: CallSignal = {
      type: 'leave',
      callerId: userId,
      callType: call.callType,
      timestamp: Date.now(),
      conversationId
    }

    if (call.participants.length === 0) {
      // Last participant out - the call is over.
      await this.finalizeCallMessage(call)
      this.deleteActiveCall(conversationId)
    } else {
      // Others remain. Membership keeps the local view in sync; the last one
      // out finalizes the system message.
      this.bumpVersion()
    }

    await this.sendSignal(conversationId, signal)
  }

  getActiveCall(conversationId: string): ActiveCall | undefined {
    return this.activeCalls.get(conversationId)
  }

  hasActiveCall(conversationId: string): boolean {
    return this.activeCalls.has(conversationId)
  }

  /** A copy: a signal adds to the call's list in place, and a computed returning that array would not change. */
  getCallParticipants(conversationId: string): string[] {
    return [...(this.activeCalls.get(conversationId)?.participants ?? [])]
  }

  /**
   * Callee-side registration so hasActiveCall() holds for every participant.
   * Called by GlobalDMCallListener on an 'initiate' signal.
   */
  registerRemoteCall(
    conversationId: string,
    callerId: string,
    callType: 'voice' | 'video',
    systemMessageId?: string
  ): void {
    if (this.activeCalls.has(conversationId)) return

    this.setActiveCall(conversationId, {
      conversationId,
      channelId: `dm-${conversationId}`,
      callType,
      callerId,
      receiverIds: [],
      participants: [callerId],
      allParticipants: [callerId],
      startedAt: new Date(),
      ringing: true,
      systemMessageId: systemMessageId ?? null,
    })
    this.noteLegacyMember(conversationId, callerId)

    // A caller client dying mid-ring sends no cancel or timeout; drop the
    // stale ringing call after RING_WATCHDOG_MS.
    this.clearRingWatchdog(conversationId)
    const watchdog = window.setTimeout(() => {
      this.ringWatchdogs.delete(conversationId)
      const call = this.activeCalls.get(conversationId)
      if (call?.ringing) {
        debug.log('⏰ Ring watchdog expired - clearing stale call:', conversationId)
        this.deleteActiveCall(conversationId)
      }
    }, this.RING_WATCHDOG_MS)
    this.ringWatchdogs.set(conversationId, watchdog)

    debug.log('Registered remote call for conversation:', conversationId)
  }

  /**
   * Holds the conversation channel open for a call this client was rung for
   * or found live on Join, until the call ends. Membership then tracks who
   * answers and when the call empties, whether or not this client joins or
   * shows the ring. Local calls only: federated calls hold no membership.
   */
  followCall(conversationId: string): void {
    if (!this.activeCalls.has(conversationId) || this.followedCalls.has(conversationId)) return
    this.followedCalls.add(conversationId)
    this.ensureChannel(conversationId).catch(error => {
      debug.error('Failed to follow call channel:', conversationId, error)
    })
  }

  /**
   * Whether a Join may go ahead. A ringing call is live until its timeout,
   * watchdog or cancel ends it; a federated call holds no membership, so its
   * tracked state stands. Any other call is live while it has a member. A
   * channel whose membership is unknown is opened if needed and read once
   * known; when it is not known within MEMBERSHIP_PROBE_MS the tracked state
   * decides. A live call is followed until it ends; a call found empty ends here.
   */
  async isCallLive(conversationId: string): Promise<boolean> {
    const tracked = this.activeCalls.get(conversationId)
    if (tracked?.ringing || tracked?.isFederated) return true

    this.membershipProbes.set(conversationId, (this.membershipProbes.get(conversationId) ?? 0) + 1)
    try {
      const present = await this.readMembership(conversationId)
      const call = this.activeCalls.get(conversationId)
      if (present === null) return !!call
      if (present > 0) {
        this.followCall(conversationId)
        return !!call
      }
      if (call?.ringing || call?.isFederated) return true
      if (call) this.endEmptyCall(conversationId, call)
      return false
    } finally {
      const probes = (this.membershipProbes.get(conversationId) ?? 1) - 1
      if (probes > 0) this.membershipProbes.set(conversationId, probes)
      else this.membershipProbes.delete(conversationId)
      this.releaseChannelIfUnused(conversationId)
    }
  }

  /**
   * Members of the call once its channel's membership is known; null when it
   * is not known within MEMBERSHIP_PROBE_MS.
   */
  private async readMembership(conversationId: string): Promise<number | null> {
    if (!this.membershipSynced.has(conversationId)) {
      let waiters = this.membershipWaiters.get(conversationId)
      if (!waiters) {
        waiters = new Set()
        this.membershipWaiters.set(conversationId, waiters)
      }
      let done!: () => void
      const synced = new Promise<void>(resolve => { done = resolve })
      waiters.add(done)
      const timer = window.setTimeout(done, this.MEMBERSHIP_PROBE_MS)
      this.ensureChannel(conversationId).catch(error => {
        debug.warn('Call membership check failed:', conversationId, error)
        done()
      })
      await synced
      clearTimeout(timer)
      waiters.delete(done)
      if (waiters.size === 0 && this.membershipWaiters.get(conversationId) === waiters) {
        this.membershipWaiters.delete(conversationId)
      }
      if (!this.membershipSynced.has(conversationId)) return null
    }
    return this.currentMembers(conversationId)?.length ?? null
  }

  /** Ends a call nobody is in, as the empty-membership grace does. */
  private endEmptyCall(conversationId: string, call: ActiveCall): void {
    const graceTimer = this.emptyGraceTimers.get(conversationId)
    if (graceTimer) {
      clearTimeout(graceTimer)
      this.emptyGraceTimers.delete(conversationId)
    }
    debug.log('Call membership empty on join - ending call:', conversationId)
    void this.finalizeCallMessage(call)
    this.deleteActiveCall(conversationId)
  }

  /**
   * Apply an incoming signal to local activeCalls state.
   * Called by GlobalDMCallListener for accept/join/leave/end/timeout.
   */
  handleRemoteSignal(signal: CallSignal): void {
    const call = this.activeCalls.get(signal.conversationId)
    
    switch (signal.type) {
      case 'accept':
      case 'join':
        if (call) {
          call.ringing = false
          if (call.timeoutTimer) {
            clearTimeout(call.timeoutTimer)
            call.timeoutTimer = undefined
          }
          this.clearRingWatchdog(signal.conversationId)
          if (!call.participants.includes(signal.callerId)) {
            call.participants.push(signal.callerId)
          }
          if (!call.allParticipants.includes(signal.callerId)) {
            call.allParticipants.push(signal.callerId)
          }
          this.noteLegacyMember(signal.conversationId, signal.callerId)
          this.bumpVersion()
        }
        break
      case 'leave':
        // Membership is authoritative; the signal only makes the UI react
        // without waiting for it. Never delete the call here - the empty-
        // membership path ends it.
        if (call) {
          this.dropLegacyMember(signal.conversationId, signal.callerId)
          if (this.recordsMembership() && this.currentMembers(signal.conversationId)) {
            this.applyMembership(signal.conversationId)
            break
          }
          call.participants = call.participants.filter(id => id !== signal.callerId)
          this.bumpVersion()
        }
        break
      case 'end':
      case 'timeout':
        this.deleteActiveCall(signal.conversationId)
        break
    }
  }

  /**
   * Rewrite the system message metadata to call_ended with duration.
   * Uses the finalize_dm_call_message RPC (SECURITY DEFINER) so any
   * conversation participant can finalize; falls back to a direct update,
   * which RLS restricts to the message owner, when the RPC is absent.
   */
  private async finalizeCallMessage(call: ActiveCall): Promise<void> {
    if (!call.systemMessageId) return

    const endedAt = new Date()
    const durationSeconds = Math.floor((endedAt.getTime() - call.startedAt.getTime()) / 1000)

    const newMetadata = {
      type: 'call_ended',
      call_type: call.callType,
      started_at: call.startedAt.toISOString(),
      ended_at: endedAt.toISOString(),
      duration_seconds: durationSeconds,
      participants: call.allParticipants,
    }

    try {
      const { error: rpcError } = await supabase.rpc('finalize_dm_call_message', {
        p_message_id: call.systemMessageId,
        p_ended_at: endedAt.toISOString(),
        p_duration_seconds: durationSeconds,
        p_participants: call.allParticipants,
      })

      if (rpcError) {
        debug.warn('finalize_dm_call_message failed:', rpcError.message)
        return
      }

      debug.log('Finalized call system message:', call.systemMessageId, 'duration:', durationSeconds, 's')
    } catch (error) {
      debug.error('Failed to finalize call system message:', error)
    }
    
    // Patch the local DM message cache so the UI updates without waiting for
    // the Supabase realtime echo.
    try {
      const { useDMStore } = await import('@/stores/useDM')
      const dmStore = useDMStore()
      const messages = dmStore.currentDMMessages
      const msgIndex = messages.findIndex((m: any) => m.id === call.systemMessageId)
      // First finalizer wins, as in finalize_dm_call_message.
      if (msgIndex !== -1 && messages[msgIndex].metadata?.type !== 'call_ended') {
        messages[msgIndex] = {
          ...messages[msgIndex],
          metadata: { ...newMetadata, actor_id: messages[msgIndex].metadata?.actor_id },
        }
        debug.log('Updated local message cache for call system message')
      }
    } catch {
      // Cache patch is best-effort; realtime delivers the same change.
    }
  }

  // FEDERATED CALL METHODS

  /**
   * Call a user on a remote instance over ActivityPub voice extensions.
   * Media runs through LiveKit; no membership is recorded for this path.
   */
  async initiateFederatedCall(
    conversationId: string,
    callerId: string,
    callerFederatedId: string,
    calleeFederatedId: string,
    callType: 'voice' | 'video'
  ): Promise<FederatedCallInfo | null> {
    debug.log('[Federated] Initiating federated call to:', calleeFederatedId)
    
    try {
      const configResponse = await fetch(apiUrl('/api/livekit/config'))
      const config = await configResponse.json()
      
      if (!config.enabled || !config.wsUrl) {
        debug.error('LiveKit not configured for federated calls')
        return null
      }
      
      const roomName = `federated-dm-${conversationId}-${Date.now()}`
      
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) {
        debug.error('Not authenticated')
        return null
      }
      
      const tokenResponse = await fetch(apiUrl('/api/livekit/token'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          roomName,
          roomType: 'dm_call',
        }),
      })
      
      if (!tokenResponse.ok) {
        debug.error('Failed to get LiveKit token')
        return null
      }
      
      // Federation backend relays this invite as an ActivityPub activity.
      const inviteResponse = await fetch(apiUrl('/api/livekit/federated-call/invite'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          callerFederatedId,
          calleeFederatedId,
          callType,
          conversationId,
          livekitUrl: config.wsUrl,
          roomName,
        }),
      })
      
      if (inviteResponse.status === 429) {
        throw new CallRingLimitedError(await inviteResponse.json().catch(() => ({})))
      }
      if (!inviteResponse.ok) {
        debug.error('Failed to send federated call invite')
        return null
      }
      
      const timeoutTimer = window.setTimeout(() => {
        this.handleFederatedCallTimeout(conversationId, callerId)
      }, this.CALL_TIMEOUT_MS)
      
      const callInfo: FederatedCallInfo = {
        callerFederatedId,
        calleeFederatedId,
        callerInstanceUrl: config.instanceDomain || resolveHarmonyBaseUrl(),
        livekitUrl: config.wsUrl,
        roomName,
      }
      
      this.setActiveCall(conversationId, {
        conversationId,
        channelId: roomName,
        callType,
        callerId,
        receiverIds: [],
        participants: [callerId],
        allParticipants: [callerId],
        startedAt: new Date(),
        ringing: true,
        timeoutTimer,
        systemMessageId: null,
        isFederated: true,
        callerFederatedId,
        calleeFederatedId,
        livekitUrl: config.wsUrl,
        roomName,
      })
      
      debug.log('[Federated] Call initiated, waiting for response')
      return callInfo
    } catch (error) {
      if (error instanceof CallRingLimitedError) throw error
      debug.error('[Federated] Failed to initiate call:', error)
      return null
    }
  }

  /**
   * Accepts over the callee's own instance, which fetches this user's token
   * for the caller's room from the caller's instance. Null when no token came
   * back; the call keeps ringing.
   */
  async acceptFederatedCall(
    conversationId: string,
    userId: string,
    callerFederatedId: string
  ): Promise<FederatedCallToken | null> {
    debug.log('[Federated] Accepting federated call from:', callerFederatedId)
    
    try {
      const call = this.activeCalls.get(conversationId)
      if (!call || !call.isFederated) {
        debug.error('No federated call found for conversation')
        return null
      }

      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) {
        debug.error('Not authenticated')
        return null
      }
      
      const response = await fetch(apiUrl('/api/livekit/federated-call/accept'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          conversationId,
          callerFederatedId,
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || typeof body?.token !== 'string' || typeof body?.livekitUrl !== 'string'
          || typeof body?.roomName !== 'string') {
        debug.error('[Federated] Accept refused:', response.status, body?.error)
        return null
      }

      if (call.timeoutTimer) {
        clearTimeout(call.timeoutTimer)
        call.timeoutTimer = undefined
      }
      call.ringing = false
      this.clearRingWatchdog(conversationId)
      if (!call.participants.includes(userId)) {
        call.participants.push(userId)
      }
      call.livekitUrl = body.livekitUrl
      call.roomName = body.roomName
      this.bumpVersion()

      return { token: body.token, wsUrl: body.livekitUrl, roomName: body.roomName }
    } catch (error) {
      debug.error('[Federated] Failed to accept call:', error)
      return null
    }
  }

  async declineFederatedCall(
    conversationId: string,
    userId: string,
    callerFederatedId: string
  ): Promise<void> {
    debug.log('[Federated] Declining federated call from:', callerFederatedId)
    
    try {
      const call = this.activeCalls.get(conversationId)
      if (call?.timeoutTimer) {
        clearTimeout(call.timeoutTimer)
      }
      
      const { data: { session } } = await supabase.auth.getSession()
      if (session?.access_token) {
        await fetch(apiUrl('/api/livekit/federated-call/reject'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            conversationId,
            callerFederatedId,
          }),
        })
      }
      
      this.deleteActiveCall(conversationId)
    } catch (error) {
      debug.error('[Federated] Failed to decline call:', error)
    }
  }

  /**
   * Ends this user's live federated calls in the conversation, either
   * direction; the backend tells the remote party. Sent whether or not local
   * state still holds the call: a timed-out ring has already dropped it.
   */
  async endFederatedCall(
    conversationId: string,
    _userId: string
  ): Promise<void> {
    debug.log('[Federated] Ending federated call')
    
    const call = this.activeCalls.get(conversationId)
    if (call?.timeoutTimer) {
      clearTimeout(call.timeoutTimer)
    }
    if (call?.isFederated) {
      this.deleteActiveCall(conversationId)
    }

    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (session?.access_token) {
        await fetch(apiUrl('/api/livekit/federated-call/end'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ conversationId }),
        })
      }
    } catch (error) {
      debug.error('[Federated] Failed to end call:', error)
    }
  }

  /** Unanswered outbound ring. Ends it on the backend, which tells the callee's instance. */
  private handleFederatedCallTimeout(conversationId: string, callerId: string): void {
    debug.log('⏰ [Federated] Call timeout for:', conversationId)
    
    const call = this.activeCalls.get(conversationId)
    if (!call?.isFederated || !call.ringing) return

    this.deleteActiveCall(conversationId)
    this.ringTimeoutHandlers.forEach(handler => handler(conversationId))
    void this.endFederatedCall(conversationId, callerId)
  }

  /**
   * Remote party's answer to a federated call, from the private user channel:
   * accepted and rejected reach the local caller of an outbound call, ended
   * reaches the local party of either direction. Local listeners (DMHeader)
   * see it as accept, decline or end.
   */
  handleFederatedCallEvent(event: 'accepted' | 'rejected' | 'ended', payload: FederatedCallEvent): void {
    const conversationId = payload.conversationId
    if (!conversationId) return
    const call = this.activeCalls.get(conversationId)
    if (call && !call.isFederated) return
    if (call?.roomName && payload.roomName && call.roomName !== payload.roomName) return

    const signal: CallSignal = {
      type: event === 'accepted' ? 'accept' : event === 'rejected' ? 'decline' : 'end',
      callerId: payload.partyId ?? '',
      callType: call?.callType ?? 'voice',
      timestamp: Date.now(),
      conversationId,
      isFederated: true,
    }

    if (event === 'accepted') {
      if (!call) return
      if (call.timeoutTimer) {
        clearTimeout(call.timeoutTimer)
        call.timeoutTimer = undefined
      }
      call.ringing = false
      if (payload.partyId && !call.participants.includes(payload.partyId)) {
        call.participants.push(payload.partyId)
        call.allParticipants.push(payload.partyId)
      }
      this.bumpVersion()
    } else if (call) {
      if (call.timeoutTimer) clearTimeout(call.timeoutTimer)
      this.deleteActiveCall(conversationId)
    }

    this.notifyListeners(conversationId, signal)
  }

  private notifyListeners(conversationId: string, signal: CallSignal): void {
    this.listeners.get(conversationId)?.forEach(listener => listener(signal))
  }

  /**
   * This instance's conversation for a federated DM room. The room names the
   * caller's conversation, which on the callee's instance is another id; the
   * active call maps it back.
   */
  conversationForRoom(roomName: string): string | null {
    for (const call of this.activeCalls.values()) {
      if (call.isFederated && call.roomName === roomName) return call.conversationId
    }
    const match = roomName.match(/^federated-dm-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-\d+$/i)
    return match ? match[1] : null
  }

  isFederatedCall(conversationId: string): boolean {
    return this.activeCalls.get(conversationId)?.isFederated ?? false
  }

  /**
   * Clear every timer, heartbeats included, before dropping channels, those still joining included.
   * Nothing is sent: a row this client held goes with the sweep.
   */
  cleanup(): void {
    this.generation++
    this.activeCalls.forEach(call => {
      if (call.timeoutTimer) {
        clearTimeout(call.timeoutTimer)
      }
    })
    this.emptyGraceTimers.forEach(timer => clearTimeout(timer))
    this.ringWatchdogs.forEach(timer => clearTimeout(timer))
    this.heartbeats.forEach(timer => clearInterval(timer))
    this.legacyMembers.forEach(members => members.forEach(entry => clearTimeout(entry.expiry)))

    this.rebuildTimers.forEach(timer => clearTimeout(timer))
    this.rebuildTimers.clear()
    for (const channel of [...this.channels.values(), ...this.openingChannels]) {
      this.releasedChannels.add(channel)
      channel.unsubscribe()
    }
    this.channels.clear()
    this.openingChannels.clear()
    this.channelSetup.clear()
    this.listeners.clear()
    this.activeCalls.clear()
    this.ownMembership.clear()
    this.heartbeats.clear()
    this.recordedMembers.clear()
    this.membershipBuffers.clear()
    this.legacyMembers.clear()
    this.selfProfileId = null
    this.followedCalls.clear()
    this.membershipSynced.clear()
    this.membershipWaiters.clear()
    this.membershipProbes.clear()
    this.emptyGraceTimers.clear()
    this.ringWatchdogs.clear()
    this.bumpVersion()
  }
}

export const dmCallSignaling = new DMCallSignalingService()

