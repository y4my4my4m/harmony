import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// Play together across accounts: signing out closes the launcher, ends the running game's frame and
// connection and forgets the sessions of the account's conversations; an answer it was still waiting
// for reaches neither the next account's list nor its screen. A voice channel's game: where it plays
// as the member enters and leaves the call, and its start announced to the call.

const h = vi.hoisted(() => ({
  getSessions: vi.fn(),
  startSession: vi.fn(),
  sound: vi.fn(),
  push: vi.fn(),
  runtimes: [] as Array<{ destroyed: boolean }>,
}))

vi.mock('vue-toastification', () => ({ useToast: () => ({ info: vi.fn(), error: vi.fn() }) }))
vi.mock('@/i18n', () => ({ i18n: { global: { t: (key: string) => key, locale: { value: 'en' } } } }))
vi.mock('@/services/downloads', () => ({ saveFile: vi.fn() }))
vi.mock('@/stores/unifiedVoiceChannel', async () => {
  const { reactive } = await import('vue')
  const voice = reactive({
    isOverlayVisible: false,
    isConnected: false,
    isFederatedChannel: false,
    currentChannelId: null as string | null,
    localState: { isDeafened: false },
  })
  return { useUnifiedVoiceChannelStore: () => voice, voice }
})
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profile: { id: 'me' } }) }))
vi.mock('@/stores/useNotification', () => ({ useNotificationStore: () => ({ playNotificationSound: h.sound }) }))
vi.mock('@/router', () => ({ default: { push: h.push } }))
vi.mock('@/utils/avatarUtils', () => ({ getAvatarUrl: (url: string) => url }))
vi.mock('@/services/playTogether/frameSupport', () => ({ frameRefusal: () => null }))
vi.mock('@/services/playTogether/catalog', () => ({
  fetchCatalog: async () => [],
  fetchAppRows: async () => [],
  localizedApp: (app: { name: string }) => ({ name: app.name, description: '' }),
  mergeApps: () => [{ id: 'drawinphone', name: 'DrawinPhone', enabled: true, contexts: ['direct', 'voice'] }],
}))
vi.mock('@/services/playTogether/sessions', async (load) => ({
  ...(await load<typeof import('@/services/playTogether/sessions')>()),
  getSessions: h.getSessions,
  startSession: h.startSession,
}))
vi.mock('@/services/playTogether/activityRuntime', () => ({
  ActivityRuntime: class {
    destroyed = false
    constructor() { h.runtimes.push(this) }
    start() {}
    setVisible() {}
    pushTheme() {}
    destroy() { this.destroyed = true }
  },
}))

import { usePlayTogetherStore } from '@/stores/playTogether'
import * as voiceModule from '@/stores/unifiedVoiceChannel'
import { nextTick } from 'vue'

const voice = (voiceModule as unknown as {
  voice: {
    isOverlayVisible: boolean
    isConnected: boolean
    isFederatedChannel: boolean
    currentChannelId: string | null
    localState: { isDeafened: boolean }
  }
}).voice

const DM = { kind: 'conversation' as const, id: 'conv-a' }
const session = { id: 's1', app_id: 'drawinphone', app_name: 'DrawinPhone', context: 'direct', status: 'active', conversation_id: 'conv-a', members: [] } as any

beforeEach(() => {
  setActivePinia(createPinia())
  voice.isOverlayVisible = false
  voice.isConnected = false
  voice.isFederatedChannel = false
  voice.currentChannelId = null
  voice.localState.isDeafened = false
  h.runtimes.length = 0
  h.sound.mockReset()
  h.push.mockReset()
  h.getSessions.mockReset().mockResolvedValue([session])
  h.startSession.mockReset().mockResolvedValue({ session, existing: false })
})

describe('reset', () => {
  it('closes the launcher, ends the game and drops the sessions', async () => {
    const store = usePlayTogetherStore()
    store.openLauncher(DM, 'direct')
    await vi.waitFor(() => expect(store.sessionIn(DM)).toMatchObject({ id: 's1' }))
    await store.join(session)
    expect(store.joined).not.toBeNull()

    store.reset()
    expect(store.launcher).toBeNull()
    expect(store.joined).toBeNull()
    expect(h.runtimes).toEqual([expect.objectContaining({ destroyed: true })])
    expect(store.sessions).toEqual({})
    expect(store.view.status).toBe('connecting')
  })

  it('drops the sessions of a list still being read', async () => {
    const store = usePlayTogetherStore()
    let answer!: (list: unknown[]) => void
    h.getSessions.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const read = store.refresh(DM)
    store.reset()
    answer([session])
    await expect(read).resolves.toEqual([])
    expect(store.sessions).toEqual({})
  })

  it('opens no frame for a start still being answered', async () => {
    const store = usePlayTogetherStore()
    await store.loadApps()
    let answer!: (result: unknown) => void
    h.startSession.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const started = store.start('drawinphone', DM)
    store.reset()
    answer({ session, existing: false })
    await expect(started).resolves.toBe(false)
    expect(h.runtimes).toEqual([])
    expect(store.sessions).toEqual({})
  })

  it('does not read again the sessions a leave left behind', async () => {
    vi.useFakeTimers()
    try {
      const store = usePlayTogetherStore()
      await store.join(session)
      store.leave()
      const reads = h.getSessions.mock.calls.length
      store.reset()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(h.getSessions).toHaveBeenCalledTimes(reads)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('a voice channel\'s game', () => {
  const VOICE = { kind: 'channel' as const, id: 'v1', serverId: 'srv', voice: true }
  const voiceSession = { ...session, id: 's2', context: 'voice', conversation_id: null, channel_id: 'v1', server_id: 'srv' }

  async function inCallGame() {
    h.getSessions.mockResolvedValue([voiceSession])
    voice.isConnected = true
    voice.currentChannelId = 'v1'
    const store = usePlayTogetherStore()
    await store.refresh(VOICE)
    await store.join(voiceSession)
    expect(store.joined?.target).toMatchObject({ id: 'v1', voice: true })
    return store
  }

  function leaveCall() {
    voice.isConnected = false
    voice.currentChannelId = null
    voice.isOverlayVisible = false
  }

  it('plays on the call stage from the call, and the call view opens', async () => {
    const store = await inCallGame()
    expect(store.onCallStage).toBe(true)
    expect(voice.isOverlayVisible).toBe(true)
  })

  it('leaves the game when the member leaves the call it played in', async () => {
    const store = await inCallGame()
    leaveCall()
    await nextTick()
    expect(store.joined).toBeNull()
    expect(h.runtimes.at(-1)).toMatchObject({ destroyed: true })
  })

  it('leaves the game when the member moves to another channel\'s call', async () => {
    const store = await inCallGame()
    voice.currentChannelId = 'v2'
    await nextTick()
    expect(store.joined).toBeNull()
  })

  it('keeps the game through a call that reconnects to its channel', async () => {
    const store = await inCallGame()
    voice.isConnected = false
    await nextTick()
    voice.isConnected = true
    await nextTick()
    expect(store.joined?.session.id).toBe('s2')
    expect(store.onCallStage).toBe(true)
  })

  it('keeps the game of a member who plays from the chat, never in the call', async () => {
    h.getSessions.mockResolvedValue([voiceSession])
    const store = usePlayTogetherStore()
    await store.join(voiceSession)
    voice.isConnected = true
    voice.currentChannelId = 'v9'
    await nextTick()
    voice.currentChannelId = null
    voice.isConnected = false
    await nextTick()
    expect(store.joined?.session.id).toBe('s2')
  })

  it('joined outside the call docks; entering the call takes it to the stage without a new runtime', async () => {
    h.getSessions.mockResolvedValue([voiceSession])
    const store = usePlayTogetherStore()
    await store.join(voiceSession)
    expect(store.onCallStage).toBe(false)
    expect(voice.isOverlayVisible).toBe(false)
    const runtime = store.joined!.runtime

    voice.isConnected = true
    voice.currentChannelId = 'v1'
    await nextTick()
    expect(store.onCallStage).toBe(true)
    expect(voice.isOverlayVisible).toBe(true)
    expect(store.joined?.runtime).toBe(runtime)
    expect(h.runtimes).toHaveLength(1)
  })

  it('is no stage game in a call of another instance\'s server', async () => {
    h.getSessions.mockResolvedValue([voiceSession])
    voice.isConnected = true
    voice.isFederatedChannel = true
    voice.currentChannelId = 'v1'
    const store = usePlayTogetherStore()
    await store.join(voiceSession)
    expect(store.onCallStage).toBe(false)
    expect(voice.isOverlayVisible).toBe(false)
  })

  it('Return opens the call view in the call, else the voice channel\'s chat', async () => {
    const store = await inCallGame()
    voice.isOverlayVisible = false
    await store.returnTo()
    expect(voice.isOverlayVisible).toBe(true)
    expect(h.push).not.toHaveBeenCalled()
  })

  it('Return from a game played from the chat opens the voice channel\'s chat', async () => {
    h.getSessions.mockResolvedValue([voiceSession])
    const store = usePlayTogetherStore()
    await store.join(voiceSession)
    await store.returnTo()
    expect(h.push).toHaveBeenCalledWith('/chat/srv/v1')
    expect(voice.isOverlayVisible).toBe(false)
  })

  it('leaves a DM\'s game alone when a call ends', async () => {
    const store = usePlayTogetherStore()
    voice.currentChannelId = 'v1'
    await store.refresh(DM)
    await store.join(session)
    voice.currentChannelId = null
    await nextTick()
    expect(store.joined).not.toBeNull()
  })
})

describe('a voice channel\'s game announced to its call', () => {
  const VOICE = { kind: 'channel' as const, id: 'v1', serverId: 'srv', voice: true }
  const started = { ...session, id: 's3', context: 'voice', conversation_id: null, channel_id: 'v1', server_id: 'srv', started_by: 'other' }
  const event = (s: object) => ({ event: 'game', channelId: 'v1', serverId: 'srv', session: s })

  beforeEach(() => {
    voice.isConnected = true
    voice.currentChannelId = 'v1'
    // The read that follows answers what the database holds; the refusal is this account's.
    h.getSessions.mockResolvedValue([{ ...started, refusal: null }])
  })

  it('lists the session at once, then reads the list again', async () => {
    const store = usePlayTogetherStore()
    h.getSessions.mockReturnValue(new Promise(() => {}))
    store.receiveVoiceGame(event(started))
    expect(store.sessionIn(VOICE)).toMatchObject({ id: 's3' })
    expect(h.getSessions).toHaveBeenCalledWith(VOICE)
  })

  it('sounds once for a start by someone else', async () => {
    const store = usePlayTogetherStore()
    store.receiveVoiceGame(event(started))
    store.receiveVoiceGame(event(started))
    await vi.waitFor(() => expect(h.sound).toHaveBeenCalledWith('voice_channel_activity'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.sound).toHaveBeenCalledTimes(1)
  })

  it('is silent for this account\'s own start, while deafened, and outside the call', async () => {
    const store = usePlayTogetherStore()
    store.receiveVoiceGame(event({ ...started, id: 'own', started_by: 'me' }))
    voice.localState.isDeafened = true
    store.receiveVoiceGame(event({ ...started, id: 'deaf' }))
    voice.localState.isDeafened = false
    voice.currentChannelId = 'v2'
    store.receiveVoiceGame(event({ ...started, id: 'away' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.sound).not.toHaveBeenCalled()
  })

  it('outside the call, updates only a channel this client has read', async () => {
    voice.currentChannelId = null
    voice.isConnected = false
    const store = usePlayTogetherStore()
    store.receiveVoiceGame(event(started))
    expect(store.sessions).toEqual({})
    expect(h.getSessions).not.toHaveBeenCalled()

    h.getSessions.mockResolvedValueOnce([])
    await store.refresh(VOICE)
    h.getSessions.mockReturnValue(new Promise(() => {}))
    store.receiveVoiceGame(event(started))
    expect(store.sessionIn(VOICE)).toMatchObject({ id: 's3' })
  })

  it('an end takes the session off the list', async () => {
    const store = usePlayTogetherStore()
    store.receiveVoiceGame(event(started))
    h.getSessions.mockReturnValue(new Promise(() => {}))
    store.receiveVoiceGame(event({ ...started, status: 'ended' }))
    expect(store.sessionIn(VOICE)).toBeNull()
  })

  it('ignores a payload that names another channel than its session\'s', () => {
    const store = usePlayTogetherStore()
    store.receiveVoiceGame({ event: 'game', channelId: 'v1', serverId: 'srv', session: { ...started, channel_id: 'v9' } })
    store.receiveVoiceGame({ event: 'game', channelId: 'v1', serverId: 'srv', session: null })
    expect(store.sessions).toEqual({})
  })
})

describe('visible', () => {
  it('follows the app window, and stays on in the call\'s pop-out whatever that window is', async () => {
    const store = usePlayTogetherStore()
    store.registerSlot(document.createElement('div'))
    expect(store.visible).toBe(true)
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      expect(store.visible).toBe(false)
      store.inPopout = true
      expect(store.visible).toBe(true)
    } finally {
      state.mockRestore()
    }
  })
})
