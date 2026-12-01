import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Call signalling over private Realtime channels: the conversation topic is
// private, rings go through ring_dm_call, and federated calls take their token
// from the accept response. Answers and hang-ups go through send_signal, which names the
// sender; an instance without it takes the client's broadcast. Membership is the
// conversation's dm_call_participants rows and their call-membership broadcasts; an instance
// without them (no dm-call-membership) reads presence.

const capabilities = vi.hoisted(() => ({ relay: true, membership: true }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => (name === 'signal-relay' && capabilities.relay)
    || (name === 'dm-call-membership' && capabilities.membership),
}))
const token = vi.hoisted(() => ({ member: 'member-jwt' as string | null }))
vi.mock('@/services/realtimeMemberToken', () => ({ currentMemberToken: () => token.member }))

const realtime = vi.hoisted(() => {
  const opened: Array<{ topic: string; opts: any; channel: any }> = []
  const make = (topic: string, opts: any) => {
    const channel: any = {
      topic,
      sent: [] as any[],
      on: vi.fn(() => channel),
      subscribe: vi.fn((cb: (status: string) => void) => { cb('SUBSCRIBED'); return channel }),
      send: vi.fn(async (msg: any) => { channel.sent.push(msg); return 'ok' }),
      track: vi.fn(async () => 'ok'),
      untrack: vi.fn(async () => 'ok'),
      unsubscribe: vi.fn(async () => 'ok'),
      presenceState: vi.fn(() => ({})),
    }
    opened.push({ topic, opts, channel })
    return channel
  }
  // dm_call_participants: `read` answers each read of the rows; reads records the conversations read.
  const members = {
    rows: [] as any[],
    reads: [] as string[],
    read: null as null | (() => Promise<{ data: any[] | null; error: any }>),
  }
  const from = vi.fn((table: string) => ({
    select: () => ({
      eq: (_column: string, conversationId: string) => {
        if (table !== 'dm_call_participants') throw new Error(`unexpected table ${table}`)
        members.reads.push(conversationId)
        return members.read ? members.read() : Promise.resolve({ data: [...members.rows], error: null })
      },
    }),
  }))
  return { opened, make, members, from, rpc: vi.fn(async () => ({ data: 1, error: null })) }
})

vi.mock('@/supabase', () => ({
  SUPABASE_URL: 'https://harmony.test',
  SUPABASE_ANON_KEY: 'anon-key',
  supabase: {
    channel: (topic: string, opts: any) => realtime.make(topic, opts),
    rpc: realtime.rpc,
    from: realtime.from,
    auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } } }) },
  },
}))
vi.mock('@/services/instanceConfig', () => ({ apiUrl: (p: string) => p }))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: async () => 'me' },
}))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { CallRingLimitedError, CallUndeliverableError, dmCallSignaling } from '@/services/DMCallSignaling'

const CONV = '11111111-1111-1111-1111-111111111111'
const CALLER_CONV = '22222222-2222-2222-2222-222222222222'
const ROOM = `federated-dm-${CALLER_CONV}-1700000000000`
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  dmCallSignaling.cleanup()
  realtime.opened.length = 0
  realtime.rpc.mockClear()
  realtime.rpc.mockImplementation((async () => ({ data: 1, error: null })) as any)
  realtime.members.rows = []
  realtime.members.reads = []
  realtime.members.read = null
  capabilities.relay = true
  capabilities.membership = true
  token.member = 'member-jwt'
  vi.unstubAllGlobals()
})

describe('local calls', () => {
  it('opens the conversation topic as a private channel', async () => {
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    expect(realtime.opened).toEqual([
      expect.objectContaining({ topic: `dm-call:${CONV}`, opts: { config: expect.objectContaining({ private: true }) } }),
    ])
    off()
  })

  it('rings through ring_dm_call, never on another user\'s topic', async () => {
    await dmCallSignaling.initiateCall(CONV, 'me', 'video', ['them'])
    expect(realtime.rpc).toHaveBeenCalledWith('ring_dm_call', {
      p_conversation_id: CONV, p_receiver_ids: ['them'], p_signal: 'initiate', p_call_type: 'video', p_system_message_id: 1,
    })
    expect(realtime.opened.map((o) => o.topic)).toEqual([])

    await dmCallSignaling.leaveCall(CONV, 'me')
    expect(realtime.rpc).toHaveBeenCalledWith('ring_dm_call', expect.objectContaining({ p_signal: 'end', p_receiver_ids: ['them'] }))
    expect(realtime.opened.every((o) => o.topic === `dm-call:${CONV}` && o.opts.config.private === true)).toBe(true)
  })

  it('a call the server refuses for a block rings no one and holds no call', async () => {
    realtime.rpc.mockImplementationOnce(async () => ({ data: null,
      error: { message: 'DM_UNDELIVERABLE', code: 'P0001', hint: 'This message could not be delivered.' } }) as any)
    await expect(dmCallSignaling.initiateCall(CONV, 'me', 'voice', ['them'])).rejects.toBeInstanceOf(CallUndeliverableError)
    expect(realtime.rpc).toHaveBeenCalledTimes(1)
    expect(realtime.rpc).not.toHaveBeenCalledWith('ring_dm_call', expect.anything())
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
  })

  it('a ring past account_rings_per_minute ends the call and hands the refusal to the caller', async () => {
    const limited = { message: 'ANTISPAM_RATE_LIMITED:42', code: 'P0001', hint: 'Limit reached: account_rings_per_minute.',
      details: '{"kind": "ring", "limit": 10, "window_seconds": 60}' }
    realtime.rpc.mockImplementation((async (name: string) => (name === 'ring_dm_call'
      ? { data: null, error: limited } : { data: name === 'start_dm_call_message' ? 'msg-1' : 1, error: null })) as any)
    const expired: string[] = []
    const off = dmCallSignaling.onRingTimeout((id) => expired.push(id))
    try {
      await expect(dmCallSignaling.initiateCall(CONV, 'me', 'voice', ['them'])).rejects.toMatchObject({
        name: 'CallRingLimitedError', message: limited.message, details: limited.details, hint: limited.hint,
      })
      expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
      expect(realtime.rpc).toHaveBeenCalledWith('finalize_dm_call_message', expect.objectContaining({ p_message_id: 'msg-1' }))
      expect(expired).toEqual([])
    } finally {
      off()
      realtime.rpc.mockImplementation((async () => ({ data: 1, error: null })) as any)
    }
  })

  it('the pre-check refuses as placing the call would, and lets any other failure through', async () => {
    realtime.rpc.mockImplementationOnce(async () => ({ data: null,
      error: { message: 'DM_UNDELIVERABLE', code: 'P0001', hint: 'This message could not be delivered.' } }) as any)
    await expect(dmCallSignaling.checkCallDeliverable(CONV)).rejects.toBeInstanceOf(CallUndeliverableError)
    expect(realtime.rpc).toHaveBeenCalledWith('check_dm_call', { p_conversation_id: CONV })
    realtime.rpc.mockImplementationOnce(async () => ({ data: null, error: { message: 'network', code: '' } }) as any)
    await expect(dmCallSignaling.checkCallDeliverable(CONV)).resolves.toBeUndefined()
    await expect(dmCallSignaling.checkCallDeliverable(CONV)).resolves.toBeUndefined()
  })

  it('another failure of the call notice still rings', async () => {
    realtime.rpc.mockImplementationOnce(async () => ({ data: null, error: { message: 'network', code: '' } }) as any)
    await dmCallSignaling.initiateCall(CONV, 'me', 'voice', ['them'])
    expect(realtime.rpc).toHaveBeenLastCalledWith('ring_dm_call', expect.objectContaining({ p_signal: 'initiate' }))
    await dmCallSignaling.leaveCall(CONV, 'me')
  })

  it('a signal goes through send_signal, which names the sender, with no channel opened', async () => {
    await dmCallSignaling.sendSignal(CONV, { type: 'decline', callerId: 'someone', callType: 'voice', timestamp: 1, conversationId: CONV, reason: 'dnd' })
    expect(realtime.rpc).toHaveBeenCalledWith('send_signal', {
      p_topic: `dm-call:${CONV}`, p_event: 'call-signal', p_payload: { type: 'decline', callType: 'voice', reason: 'dnd' },
    })
    expect(realtime.opened).toHaveLength(0)
  })

  it('on an instance without send_signal, a signal opens the private topic, broadcasts and releases it', async () => {
    capabilities.relay = false
    realtime.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PGRST202', message: 'absent' } } as any)
    await dmCallSignaling.sendSignal(CONV, { type: 'decline', callerId: 'me', callType: 'voice', timestamp: 1, conversationId: CONV })
    expect(realtime.opened).toHaveLength(1)
    const { topic, opts, channel } = realtime.opened[0]
    expect(topic).toBe(`dm-call:${CONV}`)
    expect(opts.config.private).toBe(true)
    // Realtime does not answer a broadcast its send policy refuses: the send asks for an answer.
    expect(opts.config.broadcast).toEqual({ ack: true })
    expect(channel.sent[0]).toMatchObject({ type: 'broadcast', event: 'call-signal', payload: { type: 'decline' } })
    expect(channel.unsubscribe).toHaveBeenCalled()
  })

  it.each(['notifications_disabled', 'error'] as const)('a decline for %s, which send_signal does not take, is a plain decline', async (reason) => {
    await dmCallSignaling.declineCall(CONV, 'me', reason)
    expect(realtime.rpc).toHaveBeenCalledWith('send_signal', {
      p_topic: `dm-call:${CONV}`, p_event: 'call-signal', p_payload: { type: 'decline', callType: 'voice', reason: undefined },
    })
  })

  it('a decline that could not be sent still drops the ring here', async () => {
    dmCallSignaling.registerRemoteCall(CONV, 'them', 'voice')
    realtime.rpc.mockResolvedValueOnce({ data: null, error: { code: '22023', message: 'send_signal: invalid call signal' } } as any)
    await expect(dmCallSignaling.declineCall(CONV, 'me')).rejects.toMatchObject({ code: '22023' })
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
  })
})

describe('caller ring timeout', () => {
  const broadcast = (channel: any) => channel.on.mock.calls.find((c: any[]) => c[0] === 'broadcast')[2] as (p: any) => void
  const answer = (type: 'accept' | 'join') => ({ payload: { type, callerId: 'them', callType: 'voice', timestamp: 1, conversationId: CONV } })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('an unanswered ring ends on the caller: the call goes, timeout handlers run, receivers get the timeout ring', async () => {
    vi.useFakeTimers()
    const expired: string[] = []
    const off = dmCallSignaling.onRingTimeout((id) => expired.push(id))
    await dmCallSignaling.initiateCall(CONV, 'me', 'voice', ['them'])

    await vi.advanceTimersByTimeAsync(30000)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(expired).toEqual([CONV])
    expect(realtime.rpc).toHaveBeenLastCalledWith('ring_dm_call', expect.objectContaining({ p_signal: 'timeout', p_receiver_ids: ['them'] }))
    off()
  })

  it('an answer broadcast stops the ring with no listener mounted', async () => {
    vi.useFakeTimers()
    const expired: string[] = []
    const off = dmCallSignaling.onRingTimeout((id) => expired.push(id))
    await dmCallSignaling.initiateCall(CONV, 'me', 'voice', ['them'])
    await dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: true, systemMessageId: null })
    const { channel } = realtime.opened[0]
    broadcast(channel)(answer('accept'))
    // The answerer's presence once its join connects.
    channel.presenceState.mockReturnValue({ them: [{ callType: 'voice', joinedAt: new Date().toISOString(), isCaller: false, systemMessageId: null }] })
    channel.on.mock.calls.find((c: any[]) => c[0] === 'presence')[2]()

    await vi.advanceTimersByTimeAsync(30000)
    expect(expired).toEqual([])
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({ ringing: false })
    expect([...dmCallSignaling.getCallParticipants(CONV)].sort()).toEqual(['me', 'them'])
    off()
  })

  it('an answer that lands after the timeout finds no call', async () => {
    vi.useFakeTimers()
    await dmCallSignaling.initiateCall(CONV, 'me', 'voice', ['them'])
    await vi.advanceTimersByTimeAsync(30000)
    await expect(dmCallSignaling.acceptCall(CONV, 'them')).resolves.toBe(false)
    await expect(dmCallSignaling.joinCall(CONV, 'them')).resolves.toBe(false)
  })
})

describe('rung calls, on an instance without dm-call-membership', () => {
  beforeEach(() => { capabilities.membership = false })
  const presenceSync = (channel: any) => channel.on.mock.calls.find((c: any[]) => c[0] === 'presence')[2] as () => void
  const meta = (isCaller: boolean) => [{ callType: 'voice', joinedAt: new Date().toISOString(), isCaller, systemMessageId: null }]

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a followed call holds the conversation channel until it ends', async () => {
    dmCallSignaling.registerRemoteCall(CONV, 'caller', 'voice')
    dmCallSignaling.followCall(CONV)
    await flush()
    expect(realtime.opened.map((o) => o.topic)).toEqual([`dm-call:${CONV}`])
    const { channel } = realtime.opened[0]
    expect(channel.unsubscribe).not.toHaveBeenCalled()

    dmCallSignaling.handleRemoteSignal({ type: 'end', callerId: 'caller', callType: 'voice', timestamp: 1, conversationId: CONV })
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(channel.unsubscribe).toHaveBeenCalled()
  })

  it('a ring whose present caller vanishes expires with the watchdog', async () => {
    vi.useFakeTimers()
    dmCallSignaling.registerRemoteCall(CONV, 'caller', 'voice')
    dmCallSignaling.followCall(CONV)
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]

    channel.presenceState.mockReturnValue({ caller: meta(true) })
    presenceSync(channel)()
    channel.presenceState.mockReturnValue({})
    presenceSync(channel)()
    expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(true)

    await vi.advanceTimersByTimeAsync(45000)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(channel.unsubscribe).toHaveBeenCalled()
  })

  it('a followed group call answered by another member stays live until presence empties', async () => {
    vi.useFakeTimers()
    dmCallSignaling.registerRemoteCall(CONV, 'caller', 'voice')
    dmCallSignaling.followCall(CONV)
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]

    channel.presenceState.mockReturnValue({ caller: meta(true), member: meta(false) })
    presenceSync(channel)()
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({ ringing: false, participants: ['caller', 'member'] })

    await vi.advanceTimersByTimeAsync(60000)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(true)

    channel.presenceState.mockReturnValue({})
    presenceSync(channel)()
    await vi.advanceTimersByTimeAsync(5000)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
  })
})

describe('federated calls', () => {
  const ring = () => {
    dmCallSignaling.registerRemoteCall(CONV, 'caller-mirror', 'voice')
    Object.assign(dmCallSignaling.getActiveCall(CONV)!, { isFederated: true, roomName: ROOM, callerFederatedId: 'https://remote.test/users/a' })
  }

  it('accept answers with the token the caller\'s instance issued', async () => {
    ring()
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      success: true, token: 'T', livekitUrl: 'wss://livekit.remote.test', roomName: ROOM,
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(dmCallSignaling.acceptFederatedCall(CONV, 'me', 'https://remote.test/users/a'))
      .resolves.toEqual({ token: 'T', wsUrl: 'wss://livekit.remote.test', roomName: ROOM })
    expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(false)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/livekit/federated-call/accept')
  })

  it('accept without a token leaves the call ringing', async () => {
    ring()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'no token' }), { status: 502 })))
    await expect(dmCallSignaling.acceptFederatedCall(CONV, 'me', 'https://remote.test/users/a')).resolves.toBeNull()
    expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(true)
  })

  it('maps the caller\'s room back to this instance\'s conversation', () => {
    ring()
    expect(dmCallSignaling.conversationForRoom(ROOM)).toBe(CONV)
    dmCallSignaling.cleanup()
    expect(dmCallSignaling.conversationForRoom(ROOM)).toBe(CALLER_CONV)
  })

  it('remote accepted and ended reach listeners as accept and end', async () => {
    ring()
    const seen: string[] = []
    const off = dmCallSignaling.subscribeToConversation(CONV, (s) => seen.push(`${s.type}:${s.callerId}`))
    dmCallSignaling.handleFederatedCallEvent('accepted', { conversationId: CONV, roomName: ROOM, partyId: 'peer' })
    expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(false)
    dmCallSignaling.handleFederatedCallEvent('ended', { conversationId: CONV, roomName: `federated-dm-${CALLER_CONV}-1` })
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(true)
    dmCallSignaling.handleFederatedCallEvent('ended', { conversationId: CONV, roomName: ROOM, partyId: 'peer' })
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(seen).toEqual(['accept:peer', 'end:peer'])
    off()
  })

  it('an invite past account_rings_per_minute hands the backend\'s refusal to the caller and holds no call', async () => {
    const refusal = { message: 'ANTISPAM_RATE_LIMITED:30', code: 'P0001', hint: 'Limit reached: account_rings_per_minute.',
      details: '{"kind": "ring", "limit": 10, "window_seconds": 60}' }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/livekit/config') return new Response(JSON.stringify({ enabled: true, wsUrl: 'wss://lk.harmony.test' }), { status: 200 })
      if (url === '/api/livekit/token') return new Response(JSON.stringify({ token: 'T' }), { status: 200 })
      return new Response(JSON.stringify({ error: refusal.message, ...refusal }), { status: 429 })
    }))
    const call = dmCallSignaling.initiateFederatedCall(CONV, 'me', 'https://harmony.test/users/me', 'https://remote.test/users/a', 'voice')
    await expect(call).rejects.toBeInstanceOf(CallRingLimitedError)
    await expect(call).rejects.toMatchObject({ message: refusal.message, details: refusal.details, hint: refusal.hint })
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
  })

  it('end goes to the backend even after local state is gone', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await dmCallSignaling.endFederatedCall(CONV, 'me')
    expect(fetchMock).toHaveBeenCalledWith('/api/livekit/federated-call/end', expect.objectContaining({
      body: JSON.stringify({ conversationId: CONV }),
    }))
  })
})

describe('join liveness, on an instance without dm-call-membership', () => {
  beforeEach(() => { capabilities.membership = false })
  const presenceSync = (channel: any) => channel.on.mock.calls.find((c: any[]) => c[0] === 'presence')[2] as () => void
  const meta = (isCaller: boolean, systemMessageId: string | null = null) =>
    [{ callType: 'voice', joinedAt: new Date().toISOString(), isCaller, systemMessageId }]
  const answered = () => {
    dmCallSignaling.registerRemoteCall(CONV, 'caller', 'voice', 'msg-1')
    dmCallSignaling.handleRemoteSignal({ type: 'join', callerId: 'them', callType: 'voice', timestamp: 1, conversationId: CONV })
  }
  const finalized = () => realtime.rpc.mock.calls.filter((c: any[]) => c[0] === 'finalize_dm_call_message')

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a ringing or federated call is live without opening its channel', async () => {
    dmCallSignaling.registerRemoteCall(CONV, 'caller', 'voice')
    await expect(dmCallSignaling.isCallLive(CONV)).resolves.toBe(true)
    Object.assign(dmCallSignaling.getActiveCall(CONV)!, { ringing: false, isFederated: true })
    await expect(dmCallSignaling.isCallLive(CONV)).resolves.toBe(true)
    expect(realtime.opened).toEqual([])
  })

  it('with no tracked call, one presence check on the call topic finds a live call and follows it', async () => {
    const live = dmCallSignaling.isCallLive(CONV)
    await flush()
    expect(realtime.opened.map((o) => o.topic)).toEqual([`dm-call:${CONV}`])
    const { channel } = realtime.opened[0]

    channel.presenceState.mockReturnValue({ them: meta(true, 'msg-1') })
    presenceSync(channel)()
    await expect(live).resolves.toBe(true)
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({ ringing: false, participants: ['them'], systemMessageId: 'msg-1' })
    expect(channel.unsubscribe).not.toHaveBeenCalled()

    dmCallSignaling.handleRemoteSignal({ type: 'end', callerId: 'them', callType: 'voice', timestamp: 1, conversationId: CONV })
    expect(channel.unsubscribe).toHaveBeenCalled()
  })

  it('with no tracked call and nobody present the call is not live and the channel closes', async () => {
    const live = dmCallSignaling.isCallLive(CONV)
    await flush()
    const { channel } = realtime.opened[0]
    presenceSync(channel)()
    await expect(live).resolves.toBe(false)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(channel.unsubscribe).toHaveBeenCalled()
  })

  it('a stale tracked call nobody is present in ends on the check, without a channel left open', async () => {
    answered()
    expect(dmCallSignaling.getActiveCall(CONV)?.ringing).toBe(false)

    const live = dmCallSignaling.isCallLive(CONV)
    await flush()
    const { channel } = realtime.opened[0]
    presenceSync(channel)()
    await expect(live).resolves.toBe(false)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(finalized()).toHaveLength(1)
    expect(channel.unsubscribe).toHaveBeenCalled()
  })

  it('a synced channel is read at once: a call emptied during its grace ends on the check', async () => {
    vi.useFakeTimers()
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]
    channel.presenceState.mockReturnValue({ them: meta(true, 'msg-1') })
    presenceSync(channel)()
    channel.presenceState.mockReturnValue({})
    presenceSync(channel)()
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(true)

    // Timers stay frozen: a check that waited for a sync would never resolve.
    await expect(dmCallSignaling.isCallLive(CONV)).resolves.toBe(false)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)

    await vi.advanceTimersByTimeAsync(5000)
    expect(finalized()).toHaveLength(1)
    expect(channel.unsubscribe).not.toHaveBeenCalled()
    off()
  })

  it('no presence sync within the check window leaves the decision to tracked state', async () => {
    vi.useFakeTimers()
    answered()
    const live = dmCallSignaling.isCallLive(CONV)
    await vi.advanceTimersByTimeAsync(3000)
    await expect(live).resolves.toBe(true)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(true)
    expect(realtime.opened[0].channel.unsubscribe).toHaveBeenCalled()

    dmCallSignaling.cleanup()
    const none = dmCallSignaling.isCallLive(CONV)
    await vi.advanceTimersByTimeAsync(3000)
    await expect(none).resolves.toBe(false)
  })
})

describe('membership recorded by the server', () => {
  const T0 = '2026-12-01T10:00:00.000Z'
  const row = (profileId: string, extra: Record<string, unknown> = {}) => ({
    profile_id: profileId, call_type: 'voice', is_caller: false, system_message_id: null, joined_at: T0, ...extra,
  })
  const event = (type: 'joined' | 'updated' | 'left', profileId: string, extra: Record<string, unknown> = {}) => ({
    payload: { type, conversationId: CONV, profileId, callType: 'voice', isCaller: false, joinedAt: T0, ...extra },
  })
  const handler = (channel: any, type: string, name: string) =>
    channel.on.mock.calls.find((c: any[]) => c[0] === type && c[1].event === name)[2] as (p?: any) => void
  const membership = (channel: any) => handler(channel, 'broadcast', 'call-membership')
  const callSignal = (channel: any) => handler(channel, 'broadcast', 'call-signal')
  const presenceSync = (channel: any) => handler(channel, 'presence', 'sync')
  const meta = [{ callType: 'voice', joinedAt: T0, isCaller: true, systemMessageId: null }]
  const rpcs = (name: string) => realtime.rpc.mock.calls.filter((c: any[]) => c[0] === name)
  const participants = () => dmCallSignaling.getCallParticipants(CONV)

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opening the channel reads the rows and finds the call they hold; presence claims add no one', async () => {
    realtime.members.rows = [
      row('caller', { is_caller: true, system_message_id: 'msg-1' }),
      row('them', { joined_at: '2026-12-01T10:00:05.000Z' }),
    ]
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    expect(realtime.from).toHaveBeenCalledWith('dm_call_participants')
    expect(realtime.members.reads).toEqual([CONV])
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({
      callerId: 'caller', participants: ['caller', 'them'], systemMessageId: 'msg-1', ringing: false,
    })
    expect(dmCallSignaling.getActiveCall(CONV)!.startedAt.toISOString()).toBe(T0)

    // A participant tracking presence under another account's key, as an older app reads it.
    const { channel } = realtime.opened[0]
    channel.presenceState.mockReturnValue({ caller: meta, them: meta, mallory: meta })
    presenceSync(channel)()
    expect(participants()).toEqual(['caller', 'them'])
    off()
  })

  it('presence alone finds no call, and a Join check reads no presence', async () => {
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    const { channel } = realtime.opened[0]
    channel.presenceState.mockReturnValue({ them: meta })
    presenceSync(channel)()
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    await expect(dmCallSignaling.isCallLive(CONV)).resolves.toBe(false)
    expect(channel.presenceState).not.toHaveBeenCalled()
    off()
  })

  it('members come and go by the database\'s broadcasts; an emptied call ends after its grace, unless someone rejoins', async () => {
    vi.useFakeTimers()
    realtime.members.rows = [row('them', { is_caller: true, system_message_id: 'msg-1' })]
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]

    membership(channel)(event('joined', 'other'))
    expect(participants()).toEqual(['them', 'other'])
    membership(channel)(event('left', 'them', { reason: 'timeout' }))
    membership(channel)(event('left', 'other'))
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(true)

    await vi.advanceTimersByTimeAsync(4000)
    membership(channel)(event('joined', 'other'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(participants()).toEqual(['other'])
    expect(rpcs('finalize_dm_call_message')).toEqual([])

    membership(channel)(event('left', 'other'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(rpcs('finalize_dm_call_message')).toEqual([
      ['finalize_dm_call_message', expect.objectContaining({ p_message_id: 'msg-1', p_participants: ['them', 'other'] })],
    ])
    expect(channel.unsubscribe).not.toHaveBeenCalled()
    off()
  })

  it('broadcasts that arrive while the rows are read apply after them, in order', async () => {
    let answer!: (result: { data: any[]; error: null }) => void
    realtime.members.read = () => new Promise((resolve) => { answer = resolve })
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    const { channel } = realtime.opened[0]

    // Read before them left and other joined.
    membership(channel)(event('left', 'them'))
    membership(channel)(event('joined', 'other', { isCaller: true }))
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    answer({ data: [row('them', { is_caller: true })], error: null })
    await flush()
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({ callerId: 'other', participants: ['other'] })
    off()
  })

  it('a failed read leaves membership unknown, and the next change reads the rows again', async () => {
    realtime.members.read = async () => ({ data: null, error: { message: 'unavailable' } })
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    const { channel } = realtime.opened[0]
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)

    realtime.members.read = null
    realtime.members.rows = [row('them'), row('other')]
    membership(channel)(event('joined', 'other'))
    await flush()
    expect(realtime.members.reads).toEqual([CONV, CONV])
    expect(participants()).toEqual(['them', 'other'])
    off()
  })

  it('a leave signal from a member whose row stands changes nothing; its row going does', async () => {
    realtime.members.rows = [row('them', { is_caller: true }), row('other')]
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    const { channel } = realtime.opened[0]
    dmCallSignaling.handleRemoteSignal({ type: 'leave', callerId: 'other', callType: 'voice', timestamp: 1, conversationId: CONV })
    expect(participants()).toEqual(['them', 'other'])
    membership(channel)(event('left', 'other'))
    expect(participants()).toEqual(['them'])
    off()
  })

  it('an answer relayed from an app before 1.9.9 lists its sender while its presence stays, and only then', async () => {
    vi.useFakeTimers()
    const expired: string[] = []
    const offTimeout = dmCallSignaling.onRingTimeout((id) => expired.push(id))
    await dmCallSignaling.initiateCall(CONV, 'me', 'voice', ['old'])
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await vi.advanceTimersByTimeAsync(0)
    await dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: true, systemMessageId: null })
    const { channel } = realtime.opened[0]

    // send_signal names the sender; the app tracks presence once its join connects.
    callSignal(channel)({ payload: { type: 'accept', callerId: 'old', callType: 'voice', timestamp: 1, conversationId: CONV } })
    membership(channel)(event('joined', 'me', { isCaller: true }))
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({ ringing: false, participants: ['me', 'old'] })
    channel.presenceState.mockReturnValue({ me: meta, old: meta })
    presenceSync(channel)()
    await vi.advanceTimersByTimeAsync(60000)
    expect(participants()).toEqual(['me', 'old'])
    expect(expired).toEqual([])

    // This client hangs up: the other member is still in, so the notice is not finalized.
    await dmCallSignaling.leaveCall(CONV, 'me')
    expect(rpcs('finalize_dm_call_message')).toEqual([])
    expect(dmCallSignaling.getActiveCall(CONV)?.participants).toEqual(['old'])

    // The app closes: its presence goes, and the call ends after its grace.
    channel.presenceState.mockReturnValue({})
    presenceSync(channel)()
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(rpcs('finalize_dm_call_message')).toHaveLength(1)
    off()
    offTimeout()
  })

  it('an answer whose sender never shows in presence counts for 30 s, and a leave drops it at once', async () => {
    vi.useFakeTimers()
    realtime.members.rows = [row('them', { is_caller: true })]
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]
    callSignal(channel)({ payload: { type: 'join', callerId: 'old', callType: 'voice', timestamp: 1, conversationId: CONV } })
    callSignal(channel)({ payload: { type: 'join', callerId: 'gone', callType: 'voice', timestamp: 1, conversationId: CONV } })
    expect(participants()).toEqual(['them', 'old', 'gone'])
    dmCallSignaling.handleRemoteSignal({ type: 'leave', callerId: 'gone', callType: 'voice', timestamp: 2, conversationId: CONV })
    expect(participants()).toEqual(['them', 'old'])
    await vi.advanceTimersByTimeAsync(30000)
    expect(participants()).toEqual(['them'])
    off()
  })

  it('an answer from a member already in presence counts as present, past 30 s', async () => {
    vi.useFakeTimers()
    realtime.members.rows = [row('them', { is_caller: true })]
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]
    channel.presenceState.mockReturnValue({ them: meta, old: meta })
    presenceSync(channel)()
    callSignal(channel)({ payload: { type: 'join', callerId: 'old', callType: 'voice', timestamp: 1, conversationId: CONV } })
    await vi.advanceTimersByTimeAsync(31000)
    expect(participants()).toEqual(['them', 'old'])
    off()
  })

  it('the caller of a ring from an app before 1.9.9 keeps the call after the last member with a row leaves', async () => {
    vi.useFakeTimers()
    dmCallSignaling.registerRemoteCall(CONV, 'old-caller', 'voice', 'msg-1')
    dmCallSignaling.followCall(CONV)
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]
    channel.presenceState.mockReturnValue({ 'old-caller': meta })
    presenceSync(channel)()

    callSignal(channel)({ payload: { type: 'accept', callerId: 'member', callType: 'voice', timestamp: 1, conversationId: CONV } })
    membership(channel)(event('joined', 'member'))
    expect(participants()).toEqual(['member', 'old-caller'])
    membership(channel)(event('left', 'member'))
    await vi.advanceTimersByTimeAsync(10000)
    expect(participants()).toEqual(['old-caller'])
    expect(rpcs('finalize_dm_call_message')).toEqual([])
    await expect(dmCallSignaling.isCallLive(CONV)).resolves.toBe(true)

    dmCallSignaling.handleRemoteSignal({ type: 'leave', callerId: 'old-caller', callType: 'voice', timestamp: 2, conversationId: CONV })
    await vi.advanceTimersByTimeAsync(5000)
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
  })

  it('a member with a row is governed by it: presence under its key does not keep it once the row goes', async () => {
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    await dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: true, systemMessageId: null })
    const { channel } = realtime.opened[0]
    callSignal(channel)({ payload: { type: 'accept', callerId: 'victim', callType: 'voice', timestamp: 1, conversationId: CONV } })
    membership(channel)(event('joined', 'victim'))
    membership(channel)(event('left', 'victim', { reason: 'timeout' }))
    // Another participant tracks presence under the departed member's key.
    channel.presenceState.mockReturnValue({ victim: meta })
    presenceSync(channel)()
    expect(participants()).toEqual(['me'])
    off()
  })

  it('this client\'s own answer, echoed back, is no legacy member', async () => {
    vi.useFakeTimers()
    dmCallSignaling.registerRemoteCall(CONV, 'them', 'voice')
    dmCallSignaling.followCall(CONV)
    await vi.advanceTimersByTimeAsync(0)
    const { channel } = realtime.opened[0]
    callSignal(channel)({ payload: { type: 'accept', callerId: 'me', callType: 'voice', timestamp: 1, conversationId: CONV } })
    membership(channel)(event('joined', 'them', { isCaller: true }))
    expect(participants()).toEqual(['them'])
  })

  it('announcing records the row, tracks presence for older apps, heartbeats every 20 s and joins again once the row is gone', async () => {
    vi.useFakeTimers()
    const announced = dmCallSignaling.announceInCall(CONV, { callType: 'video', isCaller: true, systemMessageId: 'msg-1' })
    await vi.advanceTimersByTimeAsync(0)
    await announced
    expect(rpcs('join_dm_call')).toEqual([
      ['join_dm_call', { p_conversation_id: CONV, p_call_type: 'video', p_system_message_id: 'msg-1' }],
    ])
    const { channel } = realtime.opened[0]
    expect(channel.track).toHaveBeenCalledWith(expect.objectContaining({ callType: 'video', isCaller: true, systemMessageId: 'msg-1' }))

    await vi.advanceTimersByTimeAsync(19999)
    expect(rpcs('heartbeat_dm_call')).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(rpcs('heartbeat_dm_call')).toEqual([['heartbeat_dm_call', { p_conversation_id: CONV }]])
    expect(rpcs('join_dm_call')).toHaveLength(1)

    // Swept after a network loss: the next heartbeat answers false.
    realtime.rpc.mockImplementation((async (name: string) => ({ data: name === 'heartbeat_dm_call' ? false : 1, error: null })) as any)
    await vi.advanceTimersByTimeAsync(20000)
    expect(rpcs('join_dm_call')).toHaveLength(2)
  })

  it('this client counts as a member while it announces itself, before its row arrives', async () => {
    realtime.members.rows = [row('them', { is_caller: true })]
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await flush()
    await dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: false, systemMessageId: null })
    const { channel } = realtime.opened[0]
    membership(channel)(event('left', 'them'))
    expect(participants()).toEqual(['me'])
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(true)
    off()
  })

  it('leaving deletes the row before the leave signal goes, untracks and stops the heartbeat', async () => {
    vi.useFakeTimers()
    realtime.members.rows = [row('them', { is_caller: true })]
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await vi.advanceTimersByTimeAsync(0)
    await dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: false, systemMessageId: null })
    await vi.advanceTimersByTimeAsync(0)
    realtime.rpc.mockClear()

    await dmCallSignaling.leaveCall(CONV, 'me')
    const names = realtime.rpc.mock.calls.map((c: any[]) => c[0])
    expect(names).toEqual(['leave_dm_call', 'send_signal'])
    expect(rpcs('leave_dm_call')).toEqual([['leave_dm_call', { p_conversation_id: CONV }]])
    expect(realtime.opened[0].channel.untrack).toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60000)
    expect(rpcs('heartbeat_dm_call')).toEqual([])
    off()
  })

  it('a leave waits for a join still in flight, so the row does not outlive it', async () => {
    let joined!: () => void
    realtime.rpc.mockImplementation((async (name: string) => {
      if (name === 'join_dm_call') await new Promise<void>((resolve) => { joined = resolve })
      return { data: 1, error: null }
    }) as any)
    const announced = dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: false, systemMessageId: null })
    await flush()
    const left = dmCallSignaling.withdrawFromCall(CONV)
    await flush()
    expect(rpcs('leave_dm_call')).toEqual([])
    joined()
    await Promise.all([announced, left])
    const names = realtime.rpc.mock.calls.map((c: any[]) => c[0])
    expect(names.indexOf('join_dm_call')).toBeLessThan(names.indexOf('leave_dm_call'))
  })

  it('a closing page leaves with a keepalive request on the token Realtime holds', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => new Response('true'))
    vi.stubGlobal('fetch', fetchMock)
    await dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: false, systemMessageId: null })
    await vi.advanceTimersByTimeAsync(0)

    window.dispatchEvent(new Event('pagehide'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('https://harmony.test/rest/v1/rpc/leave_dm_call', expect.objectContaining({
      method: 'POST',
      keepalive: true,
      headers: expect.objectContaining({ apikey: 'anon-key', Authorization: 'Bearer member-jwt' }),
      body: JSON.stringify({ p_conversation_id: CONV }),
    }))
    await vi.advanceTimersByTimeAsync(60000)
    expect(rpcs('heartbeat_dm_call')).toEqual([])
  })

  it('a session end sends nothing: no leave, no heartbeat; the sweep removes the row', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => new Response('true'))
    vi.stubGlobal('fetch', fetchMock)
    await dmCallSignaling.announceInCall(CONV, { callType: 'voice', isCaller: false, systemMessageId: null })
    await vi.advanceTimersByTimeAsync(0)
    realtime.rpc.mockClear()

    dmCallSignaling.cleanup()
    window.dispatchEvent(new Event('pagehide'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(realtime.rpc).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('Join reads the rows: a call nobody is in ends there, one with a member is followed', async () => {
    dmCallSignaling.registerRemoteCall(CONV, 'caller', 'voice', 'msg-1')
    dmCallSignaling.handleRemoteSignal({ type: 'join', callerId: 'them', callType: 'voice', timestamp: 1, conversationId: CONV })
    // Rung and answered over 30 s ago; neither shows in presence nor holds a row.
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31000)
    await expect(dmCallSignaling.isCallLive(CONV)).resolves.toBe(false)
    clock.mockRestore()
    expect(dmCallSignaling.hasActiveCall(CONV)).toBe(false)
    expect(rpcs('finalize_dm_call_message')).toHaveLength(1)
    expect(realtime.opened[0].channel.unsubscribe).toHaveBeenCalled()

    realtime.members.rows = [row('them', { is_caller: true, system_message_id: 'msg-2' })]
    await expect(dmCallSignaling.isCallLive(CONV)).resolves.toBe(true)
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({ participants: ['them'], systemMessageId: 'msg-2' })
    expect(realtime.opened[1].channel.unsubscribe).not.toHaveBeenCalled()
  })

  it('a federated call holds no membership: an empty call topic ends nothing', async () => {
    vi.useFakeTimers()
    dmCallSignaling.registerRemoteCall(CONV, 'caller-mirror', 'voice')
    Object.assign(dmCallSignaling.getActiveCall(CONV)!, { isFederated: true, ringing: false, roomName: ROOM })
    const off = dmCallSignaling.subscribeToConversation(CONV, () => {})
    await vi.advanceTimersByTimeAsync(0)
    membership(realtime.opened[0].channel)(event('left', 'caller-mirror'))
    await vi.advanceTimersByTimeAsync(10000)
    expect(dmCallSignaling.getActiveCall(CONV)).toMatchObject({ isFederated: true, participants: ['caller-mirror'] })
    off()
  })
})
