import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const decrypt = vi.hoisted(() => vi.fn(async (messages: any[]) =>
  messages.map(m => (m.encrypted ? { ...m, decrypted: true } : m))))

vi.mock('@/utils/messageDecryption', () => ({ processMessageDecryption: decrypt }))

import { useChatStore } from '@/stores/useChat'

function encrypted(id: string, channel_id = 'channel-1') {
  return { id, channel_id, encrypted: true, decrypted: false, content: [] } as any
}

function plain(id: string, channel_id: string) {
  return { id, channel_id, encrypted: false, content: [{ type: 'text', text: id }] } as any
}

/** A pass that returns once `release` runs. */
function heldPass() {
  let release: () => void = () => {}
  decrypt.mockImplementationOnce((messages: any[]) => new Promise((resolve) => {
    release = () => resolve(messages.map(m => (m.encrypted ? { ...m, decrypted: true } : m)))
  }))
  return () => release()
}

/** A held pass over the rows as they are when it starts, as processMessageDecryption reads them. */
function heldPassFromStart() {
  let release: () => void = () => {}
  decrypt.mockImplementationOnce((messages: any[]) => {
    const out = messages.map(m => (m.encrypted ? { ...m, decrypted: true } : m))
    return new Promise((resolve) => { release = () => resolve(out) })
  })
  return () => release()
}

describe('useChat re-decrypt on megolm-key-received', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    decrypt.mockClear()
  })

  it("re-decrypts the open channel and every cached one for roomId '*'", async () => {
    const store = useChatStore()
    store.currentChannelId = 'channel-1'
    store.messages = [encrypted('m1')]
    store.messageCache.set('channel-2', { messages: [encrypted('m2', 'channel-2')] } as any)

    await store.reprocessEncryptedMessages('*')

    expect(store.messages[0].decrypted).toBe(true)
    expect(store.messageCache.get('channel-2')!.messages[0].decrypted).toBe(true)
  })

  it('re-decrypts only the named room for a concrete roomId', async () => {
    const store = useChatStore()
    store.currentChannelId = 'channel-1'
    store.messages = [encrypted('m1')]
    store.messageCache.set('channel-2', { messages: [encrypted('m2', 'channel-2')] } as any)

    await store.reprocessEncryptedMessages('channel-2')

    expect(store.messages[0].decrypted).toBe(false)
    expect(store.messageCache.get('channel-2')!.messages[0].decrypted).toBe(true)
  })

  for (const room of ['channel-1', '*']) {
    it(`a channel opened during the pass (${room}) keeps its own rows`, async () => {
      const release = heldPass()
      const store = useChatStore()
      store.currentChannelId = 'channel-1'
      store.messages = [encrypted('m1'), plain('m2', 'channel-1')]

      const pass = store.reprocessEncryptedMessages(room)
      store.currentChannelId = 'channel-2'
      store.messages = [plain('b1', 'channel-2'), plain('b2', 'channel-2')]
      release()
      await pass

      expect(store.messages.map((m: any) => m.id)).toEqual(['b1', 'b2'])
    })
  }

  it('rows that arrived or changed during the pass stay', async () => {
    const release = heldPass()
    const store = useChatStore()
    store.currentChannelId = 'channel-1'
    store.messages = [encrypted('m1'), encrypted('m2')]

    const pass = store.reprocessEncryptedMessages('channel-1')
    const edited = { ...encrypted('m2'), decrypted: true, content: [{ type: 'text', text: 'edited' }] }
    store.messages = [store.messages[0], edited, plain('m3', 'channel-1')]
    release()
    await pass

    expect(store.messages.map((m: any) => [m.id, m.decrypted ?? null])).toEqual([['m1', true], ['m2', true], ['m3', null]])
    expect(store.messages[1].content[0].text).toBe('edited')
  })

  it('an edit applied in place during the pass stays, in the list and in the cache', async () => {
    const release = heldPassFromStart()
    const releaseCached = heldPassFromStart()
    const store = useChatStore()
    store.currentChannelId = 'channel-1'
    store.messages = [encrypted('m1'), encrypted('m2')]
    store.messageCache.set('channel-1', { messages: [...store.messages] } as any)

    const pass = store.reprocessEncryptedMessages('channel-1')
    const edited = { ...encrypted('m2'), decrypted: true, content: [{ type: 'text', text: 'edited' }] }
    store.updateMessageInCache('m2', edited)
    release()
    await new Promise((r) => setTimeout(r, 0))
    store.updateMessageInCache('m1', { ...encrypted('m1'), decrypted: true, content: [{ type: 'text', text: 'edited-1' }] })
    releaseCached()
    await pass

    expect(store.messages.map((m: any) => m.content[0]?.text)).toEqual(['edited-1', 'edited'])
    expect(store.messageCache.get('channel-1')!.messages.map((m: any) => m.content[0]?.text)).toEqual(['edited-1', 'edited'])
  })
})
