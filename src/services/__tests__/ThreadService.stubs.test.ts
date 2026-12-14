import { beforeEach, describe, expect, it, vi } from 'vitest'
import { supabase } from '@/supabase'

// A stub thread (federation_status 'stub': opened for a federated message before its thread
// settled) is in no thread list. Rows of every other status, and rows without one, are.

vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: vi.fn(async () => '11111111-1111-1111-1111-111111111111') },
}))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))
vi.mock('@/utils/messageDecryption', () => ({ processMessageDecryption: vi.fn() }))

import { threadService } from '@/services/ThreadService'

const NOT_STUB = ['or', 'federation_status.is.null,federation_status.neq.stub']
let reads: Array<{ table: string; filters: unknown[][] }>

beforeEach(() => {
  vi.restoreAllMocks()
  reads = []
  vi.spyOn(supabase, 'from').mockImplementation(((table: string) => {
    const read = { table, filters: [] as unknown[][] }
    reads.push(read)
    const chain: any = new Proxy({}, {
      get: (_target, method: string) => {
        if (method === 'then') {
          const data = table === 'channels' ? [{ id: 'c1', name: 'general' }] : []
          return (resolve: (value: unknown) => void) => resolve({ data, error: null })
        }
        return (...args: unknown[]) => { if (method !== 'select') read.filters.push([method, ...args]); return chain }
      },
    })
    return chain
  }) as any)
})

const threadsRead = () => reads.find((r) => r.table === 'threads')!.filters

describe('thread lists leave stubs out', () => {
  it('a channel\'s threads', async () => {
    await threadService.getChannelThreads('c1')
    expect(threadsRead()).toContainEqual(NOT_STUB)
  })

  it('a channel\'s threads, archived and searched', async () => {
    await threadService.getChannelThreads('c1', { includeArchived: true, search: 'plans' })
    expect(threadsRead()).toContainEqual(NOT_STUB)
  })

  it('a server\'s threads, all and joined', async () => {
    await threadService.getServerThreads('s1')
    expect(threadsRead()).toContainEqual(NOT_STUB)
    reads = []
    await threadService.getServerThreads('s1', { joined: true, archived: true })
    expect(threadsRead()).toContainEqual(NOT_STUB)
  })
})
