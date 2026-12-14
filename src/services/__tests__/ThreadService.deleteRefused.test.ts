import { beforeEach, describe, expect, it, vi } from 'vitest'
import { supabase } from '@/supabase'

// The threads delete policy (threads_delete_authorized) deletes no row for an author whose thread
// is locked or holds someone else's message: the caller is told, and keeps the thread.

const toast = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('vue-toastification', () => ({ useToast: () => toast }))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: vi.fn(async () => '11111111-1111-1111-1111-111111111111') },
}))

import { threadService } from '@/services/ThreadService'

/** The DELETE answers `deleted` rows or `error`; a read of the row answers `held`. */
function serve(deleted: Array<{ id: string }>, held: { id: string } | null, error: { message: string } | null = null) {
  vi.spyOn(supabase, 'from').mockImplementation((() => {
    let deleting = false
    const chain: any = {
      delete: () => { deleting = true; return chain },
      eq: () => chain,
      select: () => (deleting ? Promise.resolve({ data: error ? null : deleted, error }) : chain),
      maybeSingle: async () => ({ data: held, error: null }),
    }
    return chain
  }) as any)
}

beforeEach(() => {
  vi.restoreAllMocks()
  toast.error.mockClear()
})

describe('deleteThread', () => {
  it('resolves true when the row is deleted', async () => {
    serve([{ id: 't1' }], null)
    await expect(threadService.deleteThread('t1')).resolves.toBe(true)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('rejects with the refusal and shows it when the policy keeps the row', async () => {
    serve([], { id: 't1' })
    await expect(threadService.deleteThread('t1')).rejects.toThrow(/moderator/i)
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error.mock.calls[0][0]).toMatch(/locked, or someone else has replied/)
  })

  it('resolves true for a thread gone already', async () => {
    serve([], null)
    await expect(threadService.deleteThread('t1')).resolves.toBe(true)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('rejects and shows a failure', async () => {
    serve([], null, { message: 'network' })
    await expect(threadService.deleteThread('t1')).rejects.toMatchObject({ message: 'network' })
    expect(toast.error).toHaveBeenCalledWith('Could not delete the thread')
  })
})
