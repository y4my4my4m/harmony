import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { supabase } from '@/supabase'

// A rename AutoMod refuses: the row comes back under its old name (automod_thread_name_guard), and
// the renamer is shown the block notice a blocked edit gets. A name the server normalises is a rename.

const toast = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('vue-toastification', () => ({ useToast: () => toast }))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: vi.fn(async () => '11111111-1111-1111-1111-111111111111') },
}))

import { storedThreadName, threadService } from '@/services/ThreadService'
import { useThreadsStore } from '@/stores/useThreads'

const notice = (eventType: 'message' | 'edit') => ({
  rule_type: 'keyword', rule_name: 'Words', event_type: eventType, message: 'Keep it clean.', timeout_until: null,
  at: '2026-12-13T00:00:00.000Z',
})

/** The thread is held under `held`; the UPDATE stores `stored`. Without `held` the row is read first under `old`. */
function serve(stored: string, latestBlock: ReturnType<typeof notice> | null, held: string | null = 'Old name', old = 'Old name') {
  if (held !== null) useThreadsStore().upsert({ id: 't1', channel_id: 'c1', name: held })
  vi.spyOn(supabase, 'from').mockImplementation((() => {
    let updating = false
    const chain: any = {
      update: () => { updating = true; return chain },
      eq: () => chain,
      select: () => chain,
      maybeSingle: async () => ({ data: { id: 't1', channel_id: 'c1', name: updating ? stored : old }, error: null }),
    }
    return chain
  }) as any)
  vi.spyOn(supabase, 'rpc').mockImplementation((async (fn: string) =>
    fn === 'get_automod_block_notice' ? { data: latestBlock, error: null } : { data: null, error: null }) as any)
}

beforeEach(() => {
  vi.restoreAllMocks()
  setActivePinia(createPinia())
  toast.error.mockClear()
})

describe('updateThread, a rename', () => {
  it('kept under its old name by AutoMod shows the block notice', async () => {
    serve('Old name', notice('edit'))
    const updated = await threadService.updateThread('t1', { name: 'A forbidden name' })
    expect(updated?.name).toBe('Old name')
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).toContain('Keep it clean.')
  })

  it('taken as asked shows nothing', async () => {
    serve('New name', notice('edit'))
    await threadService.updateThread('t1', { name: '  New name ' })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('stored otherwise with no blocked edit behind it shows nothing', async () => {
    serve('Name', notice('message'))
    await threadService.updateThread('t1', { name: 'Name\u0007' })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('normalised by the server is a rename, whatever edit AutoMod blocked last', async () => {
    serve('Name', notice('edit'))
    await threadService.updateThread('t1', { name: 'Name\u0007' })
    expect(toast.error).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('of a thread this client does not hold', async () => {
    serve('Old name', notice('edit'), null)
    await threadService.updateThread('t1', { name: 'A forbidden name' })
    expect(toast.error).toHaveBeenCalledTimes(1)

    toast.error.mockClear()
    vi.restoreAllMocks()
    serve('Name', notice('edit'), null)
    await threadService.updateThread('t1', { name: 'Name\u0007' })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('held under a stale name, kept under its old name by AutoMod shows the block notice', async () => {
    serve('Old name', notice('edit'), 'Stale name')
    const updated = await threadService.updateThread('t1', { name: 'A forbidden name' })
    expect(updated?.name).toBe('Old name')
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('held under a stale name equal to the stored one, taken as asked shows nothing', async () => {
    serve('Name', notice('edit'), 'Name', 'Other name')
    await threadService.updateThread('t1', { name: 'Name\u200b' })
    expect(toast.error).not.toHaveBeenCalled()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('cut to 100 characters by the server is a rename', async () => {
    const long = `${'\u{1F600}'.repeat(60)}${'x'.repeat(60)}`
    serve([...long].slice(0, 100).join(''), notice('edit'))
    await threadService.updateThread('t1', { name: long })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a write without a name reads no notice', async () => {
    serve('Name', notice('edit'))
    await threadService.updateThread('t1', { locked: true })
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})

describe('storedThreadName, as sanitize_profile_string stores a thread name', () => {
  it('composes to NFC, drops control and format characters, trims spaces only, keeps 100 code points', () => {
    expect(storedThreadName('Cafe\u0301')).toBe('Caf\u00e9')
    expect(storedThreadName('  a\u0007b\u200bc\u202ed\ufeff  ')).toBe('abcd')
    expect(storedThreadName('\u00a0name\u00a0')).toBe('\u00a0name\u00a0')
    expect([...storedThreadName('\u{1F600}'.repeat(120))]).toHaveLength(100)
  })
})
