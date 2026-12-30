/**
 * DMHeader.vue as the caller. The outgoing jingle plays only for a ring nobody
 * refused: not after a caller-side refusal, and not after a decline or busy
 * answer that lands while the caller's own join is in flight. A busy answer
 * ends a direct call. A refused call never asks to switch calls or leaves the
 * caller's current channel. As a receiver, a caller's ring timeout shows
 * nothing. Join does not join a call nobody is in any more.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { shallowMount, type VueWrapper } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '@/locales/en.json'

const rt = vi.hoisted(() => {
  const channels: any[] = []
  const make = (topic: string) => {
    const handlers: Record<string, (payload: any) => void> = {}
    const channel: any = {
      topic,
      handlers,
      sent: [] as any[],
      on: vi.fn((type: string, filter: { event: string }, cb: (payload: any) => void) => {
        handlers[`${type}:${filter.event}`] = cb
        return channel
      }),
      subscribe: vi.fn((cb?: (status: string) => void) => { cb?.('SUBSCRIBED'); return channel }),
      send: vi.fn(async (msg: any) => { channel.sent.push(msg); return 'ok' }),
      track: vi.fn(async () => 'ok'),
      untrack: vi.fn(async () => 'ok'),
      unsubscribe: vi.fn(async () => 'ok'),
      presenceState: vi.fn(() => ({})),
    }
    channels.push(channel)
    return channel
  }
  const query: any = {}
  for (const m of ['select', 'eq', 'is', 'in', 'upsert', 'update', 'insert']) query[m] = () => query
  query.maybeSingle = async () => ({ data: null, error: null })
  query.single = async () => ({ data: null, error: null })
  // dm_call_participants rows the call channel reads once subscribed.
  const rows: any[] = []
  const members = { select: () => ({ eq: async () => ({ data: [...rows], error: null }) }) }
  const rpcResult = async (name: string) => ({ data: name === 'start_dm_call_message' ? 'msg-1' : 1, error: null })
  return { channels, make, query, rows, members, rpcResult, rpc: vi.fn(rpcResult) }
})

vi.mock('@/stores/playTogether', () => ({
  usePlayTogetherStore: () => ({
    appsFor: () => [], loadApps: async () => {}, openLauncher: () => {}, joined: null, launcher: null,
    sessionIn: () => null, refresh: async () => [], registerSlot: () => {}, unregisterSlot: () => {},
    view: { members: [], status: 'connecting' }, mode: 'docked', panelHeight: 480,
  }),
}))
vi.mock('@/supabase', () => ({
  supabase: {
    channel: (topic: string) => rt.make(topic),
    rpc: rt.rpc,
    from: (table: string) => (table === 'dm_call_participants' ? rt.members : rt.query),
  },
}))

const permissions = vi.hoisted(() => ({ canPlaceCall: vi.fn() }))
vi.mock('@/services/DMCallPermissions', () => ({
  dmCallPermissions: {
    canPlaceCall: permissions.canPlaceCall,
    getDeclineReasonMessage: () => 'Call declined',
  },
}))

const toast = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() }))
vi.mock('vue-toastification', () => ({ useToast: () => toast }))

const playAudio = vi.hoisted(() => vi.fn())
vi.mock('@/stores/useTheme', () => ({ useThemeStore: () => ({ playAudio }) }))

const join = vi.hoisted(() => ({ release: null as null | (() => void), aborted: false }))
vi.mock('@/stores/unifiedVoiceChannel', async () => {
  const { reactive } = await import('vue')
  const { dmCallSignaling } = await import('@/services/DMCallSignaling')
  const store: any = reactive({
    isConnected: false,
    isConnecting: false,
    optimisticChannelId: null as string | null,
    currentChannelId: null as string | null,
    isOverlayVisible: false,
    joinError: null,
    localState: { isVideoEnabled: false },
    get isConnectedOrJoining() { return this.isConnected || this.optimisticChannelId !== null },
    get effectiveChannelId() { return this.currentChannelId || this.optimisticChannelId },
    toggleVideo: vi.fn(async () => {}),
    // Mirrors the store: a join can be cancelled by leaving while it is in flight.
    joinVoiceChannel: vi.fn(async (channelId: string) => {
      join.aborted = false
      store.optimisticChannelId = channelId
      store.isConnecting = true
      await new Promise<void>((resolve) => { join.release = resolve })
      store.isConnecting = false
      store.optimisticChannelId = null
      if (join.aborted) return false
      store.isConnected = true
      store.currentChannelId = channelId
      return true
    }),
    leaveVoiceChannel: vi.fn(async () => {
      const room = store.currentChannelId || store.optimisticChannelId
      if (store.optimisticChannelId) {
        join.aborted = true
        join.release?.()
      }
      store.isConnected = false
      store.currentChannelId = null
      if (room?.startsWith('dm-')) await dmCallSignaling.leaveCall(room.slice(3), 'me')
      return true
    }),
  })
  return { useUnifiedVoiceChannelStore: () => store }
})

vi.mock('@/services/AuthContextService', () => ({
  authContextService: {
    getCurrentProfileId: async () => 'me',
    getCurrentContext: async () => ({ isAuthenticated: true, profileId: 'me' }),
  },
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'auth-me' } } }) }))
vi.mock('@/stores/useDM', () => ({ useDMStore: () => ({ conversations: [], currentDMMessages: [] }) }))
vi.mock('@/composables/useUserData', () => ({
  useUserData: () => ({
    getUserDisplayName: () => ({ value: 'Them' }),
    subscribeToProfilePresence: async () => 'ctx',
    unsubscribeFromProfilePresence: async () => {},
    getPresenceAwareStatus: () => ({ value: 'online' }),
    isOnPhone: () => ({ value: false }),
  }),
}))
vi.mock('@/composables/usePinnedCount', async () => ({ usePinnedCount: vi.fn((await import('vue')).ref.bind(null, 2)) }))
vi.mock('@/composables/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: async () => true }) }))
const callSwitch = vi.hoisted(() => ({ leaveCurrentCallFor: vi.fn(async () => true) }))
vi.mock('@/composables/useCallSwitch', () => ({
  dmConversationIdFromChannel: (channelId: string | null) => (channelId?.startsWith('dm-') ? channelId.slice(3) : null),
  useCallSwitch: () => callSwitch,
}))
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/services/encryption/MegolmMessageEncryptionService', () => ({
  megolmMessageEncryptionService: { isUnlocked: () => false },
}))
const gate = vi.hoisted(() => ({ ensureCanJoinCall: vi.fn(async (_serverId: string, _room: string) => true) }))
vi.mock('@/services/voice/voiceEncryptionGate', () => gate)
const stub = vi.hoisted(() => (name: string) => ({ default: { name, render: () => null } }))
vi.mock('@/components/common/Avatar.vue', () => stub('Avatar'))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/common/GroupIcon.vue', () => stub('GroupIcon'))
vi.mock('@/components/DisplayName.vue', () => stub('DisplayName'))
vi.mock('@/components/dm/GroupSettingsModal.vue', () => stub('GroupSettingsModal'))
vi.mock('@/components/search/MessageSearchModal.vue', () => stub('MessageSearchModal'))

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })

import DMHeader from '../DMHeader.vue'
import { CallRingLimitedError, dmCallSignaling } from '@/services/DMCallSignaling'
import { useUnifiedVoiceChannelStore } from '@/stores/unifiedVoiceChannel'

const CONV = '11111111-1111-1111-1111-111111111111'

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
}

const conversation = {
  id: CONV,
  type: 'direct',
  other_user: { id: 'them', username: 'them', is_local: true },
  participants: [],
} as any

const answer = (type: 'decline' | 'busy' | 'timeout') => {
  const channel = rt.channels.find((c) => c.topic === `dm-call:${CONV}`)
  channel.handlers['broadcast:call-signal']({
    payload: { type, callerId: 'them', callType: 'voice', timestamp: Date.now(), conversationId: CONV, reason: type === 'decline' ? undefined : type },
  })
}

const rang = () => playAudio.mock.calls.some(([sound]) => sound === 'call_outgoing')

let wrapper: VueWrapper | null = null
const mountHeader = () => {
  wrapper = shallowMount(DMHeader, {
    props: { conversation },
    global: { plugins: [i18n], directives: { 'click-outside': {} } },
  })
  return wrapper
}

beforeEach(() => {
  dmCallSignaling.cleanup()
  rt.channels.length = 0
  rt.rows.length = 0
  rt.rpc.mockReset().mockImplementation(rt.rpcResult)
  playAudio.mockClear()
  Object.values(toast).forEach((fn) => fn.mockClear())
  permissions.canPlaceCall.mockReset().mockResolvedValue({ allowed: true })
  callSwitch.leaveCurrentCallFor.mockReset().mockResolvedValue(true)
  gate.ensureCanJoinCall.mockReset().mockResolvedValue(true)
  join.release = null
  join.aborted = false
  const voice = useUnifiedVoiceChannelStore() as any
  voice.isConnected = false
  voice.currentChannelId = null
  voice.optimisticChannelId = null
  voice.joinVoiceChannel.mockClear()
  voice.leaveVoiceChannel.mockClear()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('DMHeader outgoing call', () => {
  it('rings while the call is unanswered', async () => {
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()
    join.release?.()
    await settle()

    expect(rang()).toBe(true)
    expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(true)
  })

  it('a group call rings the other members, not the caller, whose profile id is not its sign-in id', async () => {
    const member = (id: string) => ({ id, username: id, is_local: true })
    wrapper = shallowMount(DMHeader, {
      props: { conversation: { id: CONV, type: 'group', name: 'Group', participants: [member('me'), member('b'), member('c')] } as any },
      global: { plugins: [i18n], directives: { 'click-outside': {} } },
    })
    await settle()
    await wrapper.find('.voice-btn').trigger('click')
    await settle()

    expect(rt.rpc).toHaveBeenCalledWith('ring_dm_call', expect.objectContaining({ p_signal: 'initiate', p_receiver_ids: ['b', 'c'] }))
  })

  it('a caller-side refusal places no call and plays no jingle', async () => {
    permissions.canPlaceCall.mockResolvedValue({ allowed: false, reason: 'blocked', message: 'You cannot call this user' })
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()

    expect(toast.error).toHaveBeenCalledWith('You cannot call this user')
    expect(useUnifiedVoiceChannelStore().joinVoiceChannel).not.toHaveBeenCalled()
    expect(rt.rpc).not.toHaveBeenCalledWith('ring_dm_call', expect.anything())
    expect(rang()).toBe(false)
  })

  it('a call the server refuses for a block rings no one, joins nothing and says it was not placed', async () => {
    rt.rpc.mockImplementation(async (name: string) => (name === 'start_dm_call_message'
      ? { data: null, error: { message: 'DM_UNDELIVERABLE', code: 'P0001', hint: 'This message could not be delivered.' } }
      : rt.rpcResult(name)) as any)
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()

    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).toMatch(/dm\.callUndeliverable|could not be placed/)
    expect(useUnifiedVoiceChannelStore().joinVoiceChannel).not.toHaveBeenCalled()
    expect(rt.rpc).not.toHaveBeenCalledWith('ring_dm_call', expect.anything())
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(rang()).toBe(false)
  })

  it('an encrypted call this device cannot join rings no one and keeps the current call', async () => {
    gate.ensureCanJoinCall.mockResolvedValue(false)
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()

    expect(gate.ensureCanJoinCall).toHaveBeenCalledWith('dm', `dm-${CONV}`)
    expect(callSwitch.leaveCurrentCallFor).not.toHaveBeenCalled()
    expect(useUnifiedVoiceChannelStore().joinVoiceChannel).not.toHaveBeenCalled()
    expect(rt.rpc).not.toHaveBeenCalledWith('start_dm_call_message', expect.anything())
    expect(rang()).toBe(false)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a refused call never asks to switch calls or leaves the current channel', async () => {
    permissions.canPlaceCall.mockResolvedValue({ allowed: false, reason: 'dnd', message: 'This user is in Do Not Disturb mode' })
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await header.find('[data-testid="dm-more"]').trigger('click')
    await header.find('[data-testid="dm-menu-video"]').trigger('click')
    await settle()

    expect(permissions.canPlaceCall).toHaveBeenCalledTimes(2)
    expect(callSwitch.leaveCurrentCallFor).not.toHaveBeenCalled()
    expect(useUnifiedVoiceChannelStore().leaveVoiceChannel).not.toHaveBeenCalled()
  })

  it('in another call, a call refused for a block is refused before the switch and the caller stays', async () => {
    const voice = useUnifiedVoiceChannelStore() as any
    voice.isConnected = true
    voice.currentChannelId = 'voice-elsewhere'
    rt.rpc.mockImplementation(async (name: string) => (name === 'check_dm_call'
      ? { data: null, error: { message: 'DM_UNDELIVERABLE', code: 'P0001', hint: 'This message could not be delivered.' } }
      : rt.rpcResult(name)) as any)
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()

    expect(rt.rpc).toHaveBeenCalledWith('check_dm_call', { p_conversation_id: CONV })
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).toMatch(/dm\.callUndeliverable|could not be placed/)
    expect(callSwitch.leaveCurrentCallFor).not.toHaveBeenCalled()
    expect(voice.leaveVoiceChannel).not.toHaveBeenCalled()
    expect(rt.rpc).not.toHaveBeenCalledWith('start_dm_call_message', expect.anything())
  })

  it('in another call, a deliverable call is checked, then switches and rings', async () => {
    const voice = useUnifiedVoiceChannelStore() as any
    voice.isConnected = true
    voice.currentChannelId = 'voice-elsewhere'
    const order: string[] = []
    callSwitch.leaveCurrentCallFor.mockImplementation(async () => { order.push('switch'); return true })
    rt.rpc.mockImplementation(async (name: string) => { order.push(name); return rt.rpcResult(name) })
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()

    expect(order.slice(0, 3)).toEqual(['check_dm_call', 'switch', 'start_dm_call_message'])
  })

  it('out of a call, placing the call is the only check', async () => {
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()
    expect(rt.rpc).not.toHaveBeenCalledWith('check_dm_call', expect.anything())
    expect(rt.rpc).toHaveBeenCalledWith('start_dm_call_message', expect.anything())
  })

  it('an allowed call asks to switch calls after the pre-check, before ringing', async () => {
    const order: string[] = []
    permissions.canPlaceCall.mockImplementation(async () => { order.push('check'); return { allowed: true } })
    callSwitch.leaveCurrentCallFor.mockImplementation(async () => { order.push('switch'); return true })
    rt.rpc.mockImplementation(async (name: string) => {
      order.push(name)
      return { data: name === 'start_dm_call_message' ? 'msg-1' : 1, error: null }
    })
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()

    expect(order.slice(0, 3)).toEqual(['check', 'switch', 'start_dm_call_message'])
  })

  it('a decline that lands during the join leaves the caller in the call without a jingle', async () => {
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()
    answer('decline')
    await settle()
    join.release?.()
    await settle()

    expect(toast.info).toHaveBeenCalledWith('Call declined')
    expect(rang()).toBe(false)
    expect(useUnifiedVoiceChannelStore().leaveVoiceChannel).not.toHaveBeenCalled()
    expect(useUnifiedVoiceChannelStore().isConnected).toBe(true)
  })

  it('a busy answer during the join ends the direct call without a jingle or an error', async () => {
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()
    answer('busy')
    await settle()

    expect(toast.info).toHaveBeenCalledWith('User is busy')
    expect(rang()).toBe(false)
    expect(toast.error).not.toHaveBeenCalled()
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(useUnifiedVoiceChannelStore().isConnectedOrJoining).toBe(false)
    expect(rt.rpc).toHaveBeenCalledWith('ring_dm_call', expect.objectContaining({ p_signal: 'end', p_receiver_ids: ['them'] }))
  })

  it('a receiver hearing the caller\'s ring time out shows no "No answer" and stays in its call', async () => {
    const voice = useUnifiedVoiceChannelStore() as any
    voice.isConnected = true
    voice.currentChannelId = `dm-${CONV}`
    mountHeader()
    await settle()
    answer('timeout')
    await settle()

    expect(toast.info).not.toHaveBeenCalledWith('No answer')
    expect(voice.leaveVoiceChannel).not.toHaveBeenCalled()
  })

  it('a join that fails cancels its ring: receivers are told, and no "No answer" follows', async () => {
    const timedOut = vi.fn()
    const off = dmCallSignaling.onRingTimeout(timedOut)
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()
    expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(true)
    join.aborted = true
    join.release?.()
    await settle()

    expect(toast.error).toHaveBeenCalledWith('Failed to start call')
    expect(rt.rpc).toHaveBeenCalledWith('ring_dm_call', expect.objectContaining({ p_signal: 'end', p_receiver_ids: ['them'] }))
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    await (dmCallSignaling as any).handleCallTimeout(CONV)
    expect(timedOut).not.toHaveBeenCalled()
    expect(rt.rpc).not.toHaveBeenCalledWith('ring_dm_call', expect.objectContaining({ p_signal: 'timeout' }))
    expect(rang()).toBe(false)
    off()
  })

  describe('with another conversation shown before the join ends', () => {
    const OTHER = '22222222-2222-2222-2222-222222222222'
    const startAndSwitch = async () => {
      const header = mountHeader()
      await settle()
      await header.find('.voice-btn').trigger('click')
      await settle()
      expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(true)
      await header.setProps({ conversation: { ...conversation, id: OTHER, other_user: { ...conversation.other_user, id: 'other' } } })
      await settle()
    }

    it('a failed join cancels the ring of the call it was', async () => {
      await startAndSwitch()
      join.aborted = true
      join.release?.()
      await settle()

      expect(rt.rpc).toHaveBeenCalledWith('ring_dm_call', expect.objectContaining({
        p_conversation_id: CONV, p_signal: 'end', p_receiver_ids: ['them'],
      }))
      expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    })

    it('a failed join leaves a ring this client has in the conversation shown alone', async () => {
      await startAndSwitch()
      await dmCallSignaling.initiateCall(OTHER, 'me', 'voice', ['other'])
      join.aborted = true
      join.release?.()
      await settle()

      expect(dmCallSignaling.hasActiveCall(OTHER)).toBe(true)
      expect(rt.rpc).not.toHaveBeenCalledWith('ring_dm_call', expect.objectContaining({ p_conversation_id: OTHER, p_signal: 'end' }))
    })

    it('a join that succeeds plays no jingle there', async () => {
      await startAndSwitch()
      join.release?.()
      await settle()
      expect(rang()).toBe(false)
      expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(true)
    })
  })

  it('a federated call whose join fails is ended on the backend', async () => {
    const fed = { ...conversation, other_user: { ...conversation.other_user, is_local: false, federated_id: 'https://remote.example/users/them' } }
    const single = vi.spyOn(rt.query, 'single').mockResolvedValue({ data: { federated_id: 'https://harmony.test/users/me', username: 'me' }, error: null })
    const initiate = vi.spyOn(dmCallSignaling, 'initiateFederatedCall').mockImplementation(async (conversationId: string) => {
      ;(dmCallSignaling as any).setActiveCall(conversationId, {
        conversationId, channelId: 'federated-dm-x', callType: 'voice', callerId: 'me', receiverIds: [],
        participants: ['me'], allParticipants: ['me'], startedAt: new Date(), ringing: true, isFederated: true,
      })
      return { roomName: `federated-dm-${conversationId}-1`, callId: 'c1' } as any
    })
    const end = vi.spyOn(dmCallSignaling, 'endFederatedCall').mockResolvedValue()
    wrapper = shallowMount(DMHeader, { props: { conversation: fed }, global: { plugins: [i18n], directives: { 'click-outside': {} } } })
    await settle()
    await wrapper.find('.voice-btn').trigger('click')
    await settle()
    join.aborted = true
    join.release?.()
    await settle()

    expect(toast.error).toHaveBeenCalledWith('Failed to start call')
    expect(end).toHaveBeenCalledWith(CONV, 'me')
    single.mockRestore()
    initiate.mockRestore()
    end.mockRestore()
  })

  const LIMITED = { message: 'ANTISPAM_RATE_LIMITED:30', code: 'P0001', hint: 'Limit reached: account_rings_per_minute.',
    details: '{"kind": "ring", "limit": 10, "window_seconds": 60}' }

  it('a call past the ring limit says when the next can ring, and joins nothing', async () => {
    rt.rpc.mockImplementation(async (name: string) => (name === 'ring_dm_call'
      ? { data: null, error: LIMITED } : rt.rpcResult(name)) as any)
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()

    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).not.toBe('Failed to start call')
    expect(useUnifiedVoiceChannelStore().joinVoiceChannel).not.toHaveBeenCalled()
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(rang()).toBe(false)
  })

  it('a federated call past the ring limit says so too', async () => {
    const fed = { ...conversation, other_user: { ...conversation.other_user, is_local: false, federated_id: 'https://remote.example/users/them' } }
    const single = vi.spyOn(rt.query, 'single').mockResolvedValue({ data: { federated_id: 'https://harmony.test/users/me', username: 'me' }, error: null })
    const initiate = vi.spyOn(dmCallSignaling, 'initiateFederatedCall').mockRejectedValue(new CallRingLimitedError(LIMITED))
    wrapper = shallowMount(DMHeader, { props: { conversation: fed }, global: { plugins: [i18n], directives: { 'click-outside': {} } } })
    await settle()
    await wrapper.find('.voice-btn').trigger('click')
    await settle()

    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).not.toMatch(/Failed to/)
    expect(useUnifiedVoiceChannelStore().joinVoiceChannel).not.toHaveBeenCalled()
    single.mockRestore()
    initiate.mockRestore()
  })

  it('a busy answer after the join stops the jingle and leaves the call', async () => {
    const header = mountHeader()
    await settle()
    await header.find('.voice-btn').trigger('click')
    await settle()
    join.release?.()
    await settle()
    expect(rang()).toBe(true)

    answer('busy')
    await settle()
    expect(useUnifiedVoiceChannelStore().leaveVoiceChannel).toHaveBeenCalled()
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
  })
})

describe('DMHeader Join', () => {
  const member = (profileId: string) => ({
    profile_id: profileId, call_type: 'voice', is_caller: true, system_message_id: null, joined_at: new Date().toISOString(),
  })

  it('Join on a call everyone has left does not join, says the call ended and goes', async () => {
    rt.rows.push(member('them'))
    const header = mountHeader()
    await settle()
    const channel = rt.channels.find((c) => c.topic === `dm-call:${CONV}`)
    expect(header.find('.join-call-btn').exists()).toBe(true)

    rt.rows.length = 0
    channel.handlers['broadcast:call-membership']({ payload: { type: 'left', conversationId: CONV, profileId: 'them', reason: 'timeout' } })
    await header.find('.join-call-btn').trigger('click')
    await settle()

    expect(useUnifiedVoiceChannelStore().joinVoiceChannel).not.toHaveBeenCalled()
    expect(channel.sent.filter((m: any) => m.payload?.type === 'join')).toEqual([])
    expect(toast.info).toHaveBeenCalledWith('Call ended')
    expect(header.find('.join-call-btn').exists()).toBe(false)
  })
})
