import { describe, it, expect, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// The dock's recent speakers are people in this call: one who leaves drops out, and the next
// call starts with none. Levels arrive through webrtcManager's audio-level event.

const handlers = vi.hoisted(() => ({} as Record<string, (payload: any) => unknown>))
const webrtc = vi.hoisted(() => ({
  on: (event: string, cb: (payload: any) => unknown) => { handlers[event] = cb },
  leaveChannel: vi.fn(async () => undefined),
}))
const toast = vi.hoisted(() => vi.fn())
const stored = vi.hoisted(() => new Map<string, string>())
const serverUsers = vi.hoisted(() => ({ touchVoiceParticipant: vi.fn(async () => undefined), leaveVoiceChannelOnUnload: vi.fn() }))

const realtime = vi.hoisted(() => ({ accessTokenValue: '' }))
vi.mock('@/supabase', () => ({ supabase: { realtime }, SUPABASE_ANON_KEY: 'anon-key' }))
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/instanceConfig', () => ({ apiUrl: (p: string) => p }))
vi.mock('@/services/webrtcManager', () => ({ webrtcManager: webrtc }))
vi.mock('@/services/voice/remoteAudioMixer', () => ({
  clampVolume: (v: number) => v,
  remoteAudioMixer: { onBlockedChange: vi.fn() },
}))
vi.mock('@/services/voice/voiceAudioPrefs', () => ({ loadAudioPrefs: () => ({}), saveMutes: vi.fn(), saveVolumes: vi.fn() }))
vi.mock('@/services/voice/voiceAudioContext', () => ({ closeVoiceAudioContext: vi.fn() }))
vi.mock('@/services/VoiceSettingsService', () => ({ VoiceSettingsService: {}, normalizeOutputVolume: (v: number) => v }))
vi.mock('@/services/spatialAudio', () => ({ spatialAudioService: {} }))
vi.mock('@/services/DMCallSignaling', () => ({ dmCallSignaling: {} }))
vi.mock('@/stores/spatialAudio', () => ({ useSpatialAudioStore: () => ({}) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ session: { user: { id: 'me' }, access_token: 'token' } }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profile: { id: 'me' } }) }))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => serverUsers }))
vi.mock('@/stores/useServerChannel', () => ({ useServerChannelStore: () => ({ channels: [] }) }))
vi.mock('@/services/callForegroundService', () => ({ setCallServiceActive: vi.fn() }))
vi.mock('@/services/overlayBridge', () => ({ syncOverlayForCall: vi.fn() }))
vi.mock('@/stores/useTheme', () => ({ useThemeStore: () => ({ playAudio: vi.fn() }) }))
vi.mock('@/stores/useNotification', () => ({ useNotificationStore: () => ({ showToast: toast }) }))
vi.mock('@/composables/useUserData', () => ({ useUserData: () => ({}) }))
vi.mock('@/services/voice/voiceAnnouncements', () => ({
  voiceAnnouncer: new Proxy({}, { get: () => () => undefined }),
}))
vi.mock('@/composables/useKeybinds', () => ({ useKeybinds: () => ({}) }))
vi.mock('@/services/encryption/VoiceE2EEService', () => ({ voiceE2EEService: {} }))
vi.mock('@/services/ChannelEncryptionService', () => ({ fetchEffectiveChannelEncryption: vi.fn() }))
vi.mock('@/utils/userScopedStorage', () => ({
  userStorage: {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => { stored.set(k, v) },
    removeItem: (k: string) => { stored.delete(k) },
  },
}))

import { useUnifiedVoiceChannelStore } from '@/stores/unifiedVoiceChannel'

const pinia = createPinia()

function store() {
  setActivePinia(pinia)
  const s = useUnifiedVoiceChannelStore() as any
  s.resetState()
  s.setupWebRTCListeners()
  return s
}

const member = (userId: string) => ({
  userId, isAudioEnabled: true, isVideoEnabled: false, isScreenSharing: false,
  isMuted: false, isDeafened: false, isSpeaking: false, audioLevel: 0,
})
const speak = (userId: string) => handlers['audio-level']({ userId, level: 90 })
const shown = (s: any) => s.getRecentSpeakers.map((r: { userId: string }) => r.userId)

describe('recent speakers', () => {
  it('lists the people of this call who spoke, latest first', () => {
    const s = store()
    Object.assign(s, { isConnected: true, currentServerId: 's1', currentChannelId: 'c1' })
    s.localState.userId = 'me'
    s.allUsers = [member('bob'), member('carol')]
    speak('bob')
    speak('me')
    s.recentSpeakers.find((r: { userId: string }) => r.userId === 'me').lastSpokeAt += 1
    expect(shown(s)).toEqual(['me', 'bob'])
  })

  it('drops one who left the call', () => {
    const s = store()
    Object.assign(s, { isConnected: true, currentServerId: 's1', currentChannelId: 'c1' })
    s.localState.userId = 'me'
    s.allUsers = [member('bob')]
    speak('bob')
    expect(shown(s)).toEqual(['bob'])
    s.allUsers = []
    expect(shown(s)).toEqual([])
  })

  it('starts the next call with none', () => {
    const s = store()
    Object.assign(s, { isConnected: true, currentServerId: 's1', currentChannelId: 'c1' })
    s.localState.userId = 'me'
    s.allUsers = [member('bob')]
    speak('bob')
    speak('me')
    s.resetState()
    expect(s.recentSpeakers).toEqual([])
    Object.assign(s, { isConnected: true, currentServerId: 's1', currentChannelId: 'c2' })
    s.localState.userId = 'me'
    s.allUsers = [member('bob')]
    expect(shown(s)).toEqual([])
  })
})
