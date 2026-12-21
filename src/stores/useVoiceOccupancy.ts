/**
 * Occupied voice channels of every server the user is in, for the rail's speaker: read from
 * get_voice_occupancy (20261221100001_server_voice_occupancy.sql) on start, after a reconnect and on a
 * stale focus, and kept between reads by voice:occupancy on the user channel, which a channel sends
 * when it goes from empty to occupied or back. Lists only channels the user can view.
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { supabase } from '@/supabase'
import { debug } from '@/utils/debug'
import { userEventChannel } from '@/services/UserEventChannel'
import { useUnifiedVoiceChannelStore } from '@/stores/unifiedVoiceChannel'
import { authContextService } from '@/services/AuthContextService'

const REFETCH_MIN_MS = 60_000
const POLL_MS = 5 * 60_000
const ROSTER_TTL_MS = 15_000

interface ActivityRow {
  server_id: string
  channel_id: string
}

/** One occupied voice channel of a server, its callers in joining order. */
export interface VoiceRosterChannel {
  channelId: string
  name: string
  userIds: string[]
}

interface RosterRow {
  channel_id: string
  user_id: string
  channels: { name: string | null; position: number | null } | null
}

export const useVoiceOccupancyStore = defineStore('voiceOccupancy', () => {
  /** Server id -> its occupied voice channel ids. */
  const occupied = ref(new Map<string, Set<string>>())
  let lastFetchAt = 0
  let fetching: Promise<void> | null = null
  /** voice:occupancy received during a read; replayed over its result. */
  let pending: Array<{ serverId: string; channelId: string; active: boolean }> | null = null
  let detach: (() => void) | null = null
  let subscribers = 0
  /** rosterOf's reads, per server; a voice:occupancy of the server drops its entry. */
  const rosters = new Map<string, { at: number; channels: Promise<VoiceRosterChannel[]> }>()

  function apply(serverId: string, channelId: string, active: boolean): void {
    rosters.delete(serverId)
    const next = new Map(occupied.value)
    const set = new Set(next.get(serverId) ?? [])
    if (active) set.add(channelId)
    else set.delete(channelId)
    if (set.size) next.set(serverId, set)
    else next.delete(serverId)
    occupied.value = next
  }

  async function fetchActivity(): Promise<void> {
    if (fetching) return fetching
    fetching = (async () => {
      pending = []
      try {
        const { data, error } = await supabase.rpc('get_voice_occupancy')
        if (error) throw error
        const next = new Map<string, Set<string>>()
        for (const row of (data ?? []) as ActivityRow[]) {
          const set = next.get(row.server_id) ?? new Set<string>()
          set.add(row.channel_id)
          next.set(row.server_id, set)
        }
        occupied.value = next
        lastFetchAt = Date.now()
        for (const change of pending) apply(change.serverId, change.channelId, change.active)
      } catch (err) {
        debug.warn('get_voice_occupancy failed:', err)
      } finally {
        pending = null
        fetching = null
      }
    })()
    return fetching
  }

  function refetchIfStale(): void {
    if (Date.now() - lastFetchAt >= REFETCH_MIN_MS) void fetchActivity()
  }

  /** Starts the read and the push handler; each call pairs with stop(). */
  async function start(): Promise<void> {
    subscribers++
    if (detach) return
    const context = await authContextService.getCurrentContext().catch(() => null)
    if (!context?.isAuthenticated || !context.profileId || detach || subscribers === 0) return
    userEventChannel.connect(context.profileId)
    const offChange = userEventChannel.on('voice:occupancy', (data: Record<string, unknown>) => {
      const serverId = data.server_id
      const channelId = data.channel_id
      if (typeof serverId !== 'string' || typeof channelId !== 'string') return
      const active = data.active === true
      pending?.push({ serverId, channelId, active })
      apply(serverId, channelId, active)
    })
    const offReconnect = userEventChannel.on('_reconnected', () => { void fetchActivity() })
    const offLeft = userEventChannel.on('server:left', (data: Record<string, unknown>) => {
      const serverId = data.server_id
      if (typeof serverId !== 'string' || !occupied.value.has(serverId)) return
      const next = new Map(occupied.value)
      next.delete(serverId)
      occupied.value = next
    })
    const onVisibility = () => { if (document.visibilityState === 'visible') refetchIfStale() }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', refetchIfStale)
    const poll = setInterval(refetchIfStale, POLL_MS)
    detach = () => {
      offChange()
      offReconnect()
      offLeft()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', refetchIfStale)
      clearInterval(poll)
    }
    void fetchActivity()
  }

  function stop(): void {
    subscribers = Math.max(0, subscribers - 1)
    if (subscribers > 0 || !detach) return
    detach()
    detach = null
    occupied.value = new Map()
    lastFetchAt = 0
  }

  const voice = useUnifiedVoiceChannelStore()
  /**
   * The server the user is connected to voice in. A copy of a server hosted elsewhere keeps no row
   * for this instance's callers, so the user's own call is added here.
   */
  const ownServerId = computed(() => (voice.isConnected ? voice.currentServerId : null))

  function isActive(serverId: string): boolean {
    return occupied.value.has(serverId) || ownServerId.value === serverId
  }

  async function readRoster(serverId: string): Promise<VoiceRosterChannel[]> {
    const { data, error } = await supabase
      .from('voice_channel_participants')
      .select('channel_id, user_id, channels(name, position:order)')
      .eq('server_id', serverId)
      .order('joined_at', { ascending: true })
    if (error) throw error
    const byChannel = new Map<string, VoiceRosterChannel & { position: number }>()
    for (const row of (data ?? []) as unknown as RosterRow[]) {
      const channel = byChannel.get(row.channel_id) ?? {
        channelId: row.channel_id, name: row.channels?.name ?? '', userIds: [], position: row.channels?.position ?? 0,
      }
      channel.userIds.push(row.user_id)
      byChannel.set(row.channel_id, channel)
    }
    const own = ownServerId.value === serverId ? voice.localState.userId : ''
    const ownChannel = voice.currentChannelId
    if (own && ownChannel && ![...byChannel.values()].some((c) => c.userIds.includes(own))) {
      const channel = byChannel.get(ownChannel) ?? {
        channelId: ownChannel, name: voice.effectiveChannelName ?? '', userIds: [], position: Number.MAX_SAFE_INTEGER,
      }
      channel.userIds.push(own)
      byChannel.set(ownChannel, channel)
    }
    return [...byChannel.values()]
      .sort((a, b) => a.position - b.position)
      .map(({ channelId, name, userIds }) => ({ channelId, name, userIds }))
  }

  /** Who is in which voice channel of a server the user can view, for the rail's hover. */
  function rosterOf(serverId: string): Promise<VoiceRosterChannel[]> {
    const cached = rosters.get(serverId)
    if (cached && Date.now() - cached.at < ROSTER_TTL_MS) return cached.channels
    const channels = readRoster(serverId).catch((err) => {
      debug.warn('voice roster read failed:', err)
      rosters.delete(serverId)
      return []
    })
    rosters.set(serverId, { at: Date.now(), channels })
    return channels
  }

  return { occupied, isActive, rosterOf, start, stop, fetchActivity, apply }
})
