/**
 * CallJoinButton.vue, the Join of a "started a call" message. It is offered
 * while the message's call is tracked and joins through useDMCallJoin: a call
 * whose members are gone (dm_call_participants) is not joined, reads "Call ended"
 * and loses its Join.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'

const CONV = '11111111-1111-1111-1111-111111111111'

const rt = vi.hoisted(() => {
  const channels: any[] = []
  const make = (topic: string) => {
    const handlers: Record<string, (payload?: any) => void> = {}
    const channel: any = {
      topic,
      handlers,
      sent: [] as any[],
      on: vi.fn((type: string, filter: { event: string }, cb: (payload?: any) => void) => {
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
  // dm_call_participants rows the call channel reads once subscribed.
  const rows: any[] = []
  const from = vi.fn(() => ({ select: () => ({ eq: async () => ({ data: [...rows], error: null }) }) }))
  return { channels, make, rows, from, rpc: vi.fn(async () => ({ data: null, error: null })) }
})

vi.mock('@/supabase', () => ({
  supabase: { channel: (topic: string) => rt.make(topic), rpc: rt.rpc, from: rt.from },
}))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: async () => 'me' },
}))
vi.mock('@/stores/useDM', () => ({ useDMStore: () => ({ currentDMMessages: [] }) }))
vi.mock('@/i18n', async () => {
  const { createI18n } = await import('vue-i18n')
  const en = (await import('@/locales/en.json')).default
  return { i18n: createI18n({ legacy: false, locale: 'en', messages: { en } }) }
})

const toast = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }))
vi.mock('vue-toastification', () => ({ useToast: () => toast }))

const voice = vi.hoisted(() => ({
  isConnected: false,
  currentChannelId: null as string | null,
  isOverlayVisible: false,
  joinError: null as string | null,
  joinVoiceChannel: vi.fn(async () => true),
}))
vi.mock('@/stores/unifiedVoiceChannel', () => ({ useUnifiedVoiceChannelStore: () => voice }))
const callSwitch = vi.hoisted(() => ({ leaveCurrentCallFor: vi.fn(async () => true) }))
vi.mock('@/composables/useCallSwitch', () => ({ useCallSwitch: () => callSwitch }))
const listener = vi.hoisted(() => ({ dismissIncomingCall: vi.fn() }))
vi.mock('@/services/GlobalDMCallListener', () => ({ globalDMCallListener: listener }))

import CallJoinButton from '../CallJoinButton.vue'
import { i18n } from '@/i18n'
import { dmCallSignaling } from '@/services/DMCallSignaling'

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
}
const member = (profileId: string) => ({
  profile_id: profileId, call_type: 'voice', is_caller: true, system_message_id: 'msg-1', joined_at: new Date().toISOString(),
})
const callChannel = () => rt.channels.find((c) => c.topic === `dm-call:${CONV}`)
// A join sent either way: send_signal (signal-relay) or the client broadcast an older instance takes.
const joins = (channel: any) => [
  ...channel.sent.filter((m: any) => m.payload?.type === 'join'),
  ...rt.rpc.mock.calls.filter(([fn, args]: any[]) =>
    fn === 'send_signal' && args?.p_topic === channel.topic && args?.p_payload?.type === 'join'),
]

// Rung and answered elsewhere; the conversation's channel is not open.
const answeredCall = () => {
  dmCallSignaling.registerRemoteCall(CONV, 'them', 'voice', 'msg-1')
  dmCallSignaling.handleRemoteSignal({ type: 'join', callerId: 'other', callType: 'voice', timestamp: 1, conversationId: CONV })
}

let wrapper: VueWrapper | null = null
const mountButton = (messageId = 'msg-1') => {
  wrapper = mount(CallJoinButton, { props: { messageId, conversationId: CONV }, global: { plugins: [i18n] } })
  return wrapper
}

beforeEach(() => {
  dmCallSignaling.cleanup()
  rt.channels.length = 0
  rt.rows.length = 0
  rt.rpc.mockClear()
  Object.values(toast).forEach((fn) => fn.mockClear())
  listener.dismissIncomingCall.mockClear()
  callSwitch.leaveCurrentCallFor.mockReset().mockResolvedValue(true)
  voice.joinVoiceChannel.mockReset().mockResolvedValue(true)
  voice.isConnected = false
  voice.currentChannelId = null
  voice.isOverlayVisible = false
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  dmCallSignaling.cleanup()
})

describe('call message Join', () => {
  it('is offered for the tracked call\'s own message only', async () => {
    expect(mountButton().find('.call-join-btn').exists()).toBe(false)
    answeredCall()
    await nextTick()
    expect(wrapper!.find('.call-join-btn').exists()).toBe(true)
    wrapper!.unmount()
    expect(mountButton('msg-0').find('.call-join-btn').exists()).toBe(false)
  })

  it('Join on a call nobody is in any more does not join, says the call ended and goes', async () => {
    answeredCall()
    const w = mountButton()
    // Answered over 30 s ago; one read of the call's members holds nobody.
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31000)
    await w.find('.call-join-btn').trigger('click')
    await settle()
    clock.mockRestore()
    const channel = callChannel()
    expect(rt.from).toHaveBeenCalledWith('dm_call_participants')

    expect(voice.joinVoiceChannel).not.toHaveBeenCalled()
    expect(joins(channel)).toEqual([])
    expect(toast.info).toHaveBeenCalledWith('Call ended')
    expect(w.find('.call-join-btn').exists()).toBe(false)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(channel.unsubscribe).toHaveBeenCalled()
  })

  it('Join on a live call joins through the shared join', async () => {
    answeredCall()
    rt.rows.push(member('them'))
    const w = mountButton()
    await w.find('.call-join-btn').trigger('click')
    await settle()
    const channel = callChannel()

    expect(listener.dismissIncomingCall).toHaveBeenCalledWith(CONV)
    expect(callSwitch.leaveCurrentCallFor).toHaveBeenCalledWith(`dm-${CONV}`)
    expect(joins(channel)).toHaveLength(1)
    expect(voice.joinVoiceChannel).toHaveBeenCalledWith(`dm-${CONV}`, 'dm')
    expect(voice.isOverlayVisible).toBe(true)
    expect(toast.info).not.toHaveBeenCalled()
  })
})
