/** A key arrival re-decrypts the open conversation; one opened during the pass keeps its rows. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const decrypt = vi.hoisted(() => vi.fn())

vi.mock('@/supabase', () => ({ supabase: { from: vi.fn(), rpc: vi.fn(), removeChannel: vi.fn() } }))
vi.mock('@/services', () => ({ services: { messages: {} } }))
vi.mock('@/services/core/CoreMessageService', () => ({ coreMessageService: {} }))
vi.mock('@/stores/useServerUsers', () => ({ useServerUsersStore: () => ({ fetchMultipleUserProfiles: vi.fn(async () => {}) }) }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'me' }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ handleRealtimeUpdate: vi.fn(), fetchMultipleMessageReactions: vi.fn() }),
  seedNoReactions: vi.fn(),
}))
vi.mock('@/stores/usePins', () => ({ usePinsStore: () => ({ applyRealtimeRow: vi.fn(), applyRealtimeDelete: vi.fn() }) }))
vi.mock('@/services/userDataService', () => ({
  userDataService: { getCurrentUser: () => ({ id: 'me' }), addEventListener: vi.fn(), removeEventListener: vi.fn() },
}))
vi.mock('@/utils/unifiedContentProcessing', () => ({ extractMentionsFromMessageParts: vi.fn(() => []) }))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))
vi.mock('@/utils/messageDecryption', () => ({ processMessageDecryption: decrypt }))
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/RealtimeConnectionManager', () => ({
  realtimeConnectionManager: { hasSubscription: vi.fn(() => false), unsubscribe: vi.fn(), subscribeToTable: vi.fn(() => vi.fn()) },
}))
vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { connect: vi.fn(), on: vi.fn(() => () => {}) } }))
vi.mock('@/services/readState', () => ({ fetchUnreadCounts: vi.fn(async () => []), markConversationRead: vi.fn(async () => {}) }))
vi.mock('@/composables/useFloatingVideo', () => ({ releaseFloatingVideo: vi.fn() }))

import { useDMStore } from '@/stores/useDM'

const row = (id: string, conversation_id: string, encrypted = false) =>
  ({ id, conversation_id, encrypted, decrypted: false, content: [{ type: 'text', text: id }] }) as any

describe('useDM re-decrypt on megolm-key-received', () => {
  let release: () => void = () => {}

  beforeEach(() => {
    setActivePinia(createPinia())
    decrypt.mockReset()
    decrypt.mockImplementation((messages: any[]) => new Promise((resolve) => {
      release = () => resolve(messages.map((m) => (m.encrypted ? { ...m, decrypted: true } : m)))
    }))
  })

  it('decrypts the open conversation', async () => {
    const store = useDMStore()
    store.currentConversationId = 'conv-a'
    store.currentDMMessages = [row('a1', 'conv-a', true)]

    const pass = store.reprocessEncryptedDMMessages('conv-a')
    release()
    await pass

    expect(store.currentDMMessages[0].decrypted).toBe(true)
  })

  for (const room of ['conv-a', '*']) {
    it(`a conversation opened during the pass (${room}) keeps its own rows`, async () => {
      const store = useDMStore()
      store.currentConversationId = 'conv-a'
      store.currentDMMessages = [row('a1', 'conv-a', true), row('a2', 'conv-a')]

      const pass = store.reprocessEncryptedDMMessages(room)
      store.currentConversationId = 'conv-b'
      store.currentDMMessages = [row('b1', 'conv-b'), row('b2', 'conv-b')]
      release()
      await pass

      expect(store.currentDMMessages.map((m: any) => m.id)).toEqual(['b1', 'b2'])
    })
  }

  it('an edit applied in place during the pass stays, in the list and in the cache', async () => {
    // processMessageDecryption reads the rows as they are when the pass starts.
    decrypt.mockImplementation((messages: any[]) => {
      const out = messages.map((m) => (m.encrypted ? { ...m, decrypted: true } : m))
      return new Promise((resolve) => { release = () => resolve(out) })
    })
    const store = useDMStore()
    store.currentConversationId = 'conv-a'
    store.currentDMMessages = []
    store.addMessageToCache({ ...row('a1', 'conv-a', true), created_at: new Date(1) })
    store.addMessageToCache({ ...row('a2', 'conv-a', true), created_at: new Date(2) })

    const pass = store.reprocessEncryptedDMMessages('conv-a')
    const edited = { ...row('a2', 'conv-a', true), decrypted: true, content: [{ type: 'text', text: 'edited' }] }
    store.updateMessageInCache('a2', edited)
    release()
    await new Promise((r) => setTimeout(r, 0))
    store.updateMessageInCache('a1', { ...row('a1', 'conv-a', true), decrypted: true, content: [{ type: 'text', text: 'edited-1' }] })
    release()
    await pass

    expect(store.currentDMMessages.map((m: any) => m.content[0].text)).toEqual(['edited-1', 'edited'])
    expect(store.cachedConversation('conv-a')!.messages.map((m: any) => m.content[0].text)).toEqual(['edited-1', 'edited'])
  })
})
