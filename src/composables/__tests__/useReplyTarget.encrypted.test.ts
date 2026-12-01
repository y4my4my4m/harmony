/**
 * A reply to a message this client cannot decrypt: the fetched parent keeps neither its
 * ciphertext nor a translated placeholder, and the preview names it in the current language,
 * a language switch included.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/utils/messageDecryption', () => ({
  processMessageDecryption: vi.fn(async (messages: any[]) => messages.map((m) => ({ ...m, decrypted: false }))),
}))
vi.mock('@/stores/useDM', () => ({
  useDMStore: () => ({ currentDMMessages: [], replyMessageCache: new Map(), fetchReplyMessage: vi.fn(async () => null) }),
}))
vi.mock('@/composables/useMessageAuthorPresentation', () => ({
  useMessageAuthorPresentation: () => ({ displayName: ref('someone') }),
}))

import { supabase } from '@/supabase'
import { getLocale, setLocale, waitForInitialLocale } from '@/i18n'
import { useChatStore } from '@/stores/useChat'
import { useReplyTarget } from '../useReplyTarget'

const PARENT = {
  id: 'parent-1',
  channel_id: 'c1',
  user_id: 'u1',
  encrypted: true,
  encryption_metadata: { algorithm: 'm.megolm.v1.aes-sha2' },
  content: [{ type: 'text', text: 'CIPHERTEXT' }],
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

let locale = 'en'

beforeAll(async () => {
  await waitForInitialLocale()
  locale = getLocale()
  await setLocale('en')
  setActivePinia(createPinia())
  const query: any = {
    select: () => query,
    eq: () => query,
    single: async () => ({ data: PARENT, error: null }),
  }
  vi.spyOn(supabase, 'from').mockReturnValue(query)
})

afterAll(async () => {
  await setLocale(locale)
})

describe('useReplyTarget and an undecryptable parent', () => {
  it('caches no text for it and names it in the current language', async () => {
    const scope = effectScope()
    const target = scope.run(() => useReplyTarget('parent-1', { channelId: 'c1' }))!
    await settle()

    const cached = useChatStore().replyMessageCache.get('parent-1')!
    expect(cached.content).toEqual([])
    expect(target.previewRuns.value).toEqual([{ text: 'Encrypted message', emoji: null }])

    await setLocale('fr')
    await nextTick()
    expect(target.previewRuns.value).toEqual([{ text: 'Message chiffré', emoji: null }])
    scope.stop()
  })
})
