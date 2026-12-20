import { beforeEach, describe, expect, it, vi } from 'vitest'
import { supabase } from '@/supabase'

const PROFILE_ID = '11111111-1111-1111-1111-111111111111'
const profile = vi.hoisted(() => ({ id: '11111111-1111-1111-1111-111111111111' as string | null }))

vi.mock('@/services/AuthContextService', () => ({
  authContextService: {
    getCurrentProfileId: vi.fn(async () => {
      if (!profile.id) throw new Error('signed out')
      return profile.id
    }),
  },
}))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))
vi.mock('@/utils/messageDecryption', () => ({ processMessageDecryption: vi.fn() }))

import { threadService } from '@/services/ThreadService'

interface Call { table: string; select?: string; filters: Array<[string, ...unknown[]]> }

/** A thenable PostgREST builder that records its select and filters. */
function builder(call: Call, result: unknown) {
  const chain: any = {
    select: (columns: string) => {
      call.select = columns
      return chain
    },
    then: (resolve: any) => resolve(result),
  }
  for (const method of ['eq', 'in', 'or', 'ilike', 'order', 'limit', 'range', 'maybeSingle']) {
    chain[method] = (...args: unknown[]) => {
      call.filters.push([method, ...args])
      return chain
    }
  }
  return chain
}

let calls: Call[]

function serve(results: Record<string, unknown>) {
  calls = []
  vi.spyOn(supabase, 'from').mockImplementation(((table: string) => {
    const call: Call = { table, filters: [] }
    calls.push(call)
    return builder(call, results[table] ?? { data: [], error: null })
  }) as any)
}

beforeEach(() => {
  vi.restoreAllMocks()
  profile.id = PROFILE_ID
})

describe('getServerThreads, joined', () => {
  it('reads the account\'s threads through an inner membership embed', async () => {
    serve({
      channels: { data: [{ id: 'c1', name: 'general' }], error: null },
      threads: { data: [{ id: 't1', channel_id: 'c1', thread_members: [{ user_id: PROFILE_ID }] }], error: null },
    })
    const threads = await threadService.getServerThreads('s1', { joined: true, limit: 100 })

    const read = calls.find(c => c.table === 'threads')!
    expect(read.select).toBe('*, thread_members!inner(user_id)')
    expect(read.filters).toContainEqual(['eq', 'thread_members.user_id', PROFILE_ID])
    expect(read.filters).toContainEqual(['eq', 'archived', false])
    expect(read.filters).toContainEqual(['limit', 100])
    expect(threads).toEqual([
      expect.objectContaining({ id: 't1', is_member: true, left: false, channel_name: 'general', server_id: 's1' }),
    ])
    expect(threads[0]).not.toHaveProperty('thread_members')
  })

  it('reads nothing signed out', async () => {
    profile.id = null
    serve({ channels: { data: [{ id: 'c1', name: 'general' }], error: null } })
    expect(await threadService.getServerThreads('s1', { joined: true })).toEqual([])
    expect(calls.some(c => c.table === 'threads')).toBe(false)
  })

  it('keeps the outer embeds without it', async () => {
    serve({ channels: { data: [{ id: 'c1', name: 'general' }], error: null } })
    await threadService.getServerThreads('s1')
    expect(calls.find(c => c.table === 'threads')!.select).toMatch(/^\*, thread_members\(user_id\)/)
  })
})

describe('isThreadMember', () => {
  it('is true with a membership row and false without', async () => {
    serve({ thread_members: { data: { id: 'm1' }, error: null } })
    expect(await threadService.isThreadMember('t1')).toBe(true)
    expect(calls[0].filters).toEqual([['eq', 'thread_id', 't1'], ['eq', 'user_id', PROFILE_ID], ['maybeSingle']])

    serve({ thread_members: { data: null, error: null } })
    expect(await threadService.isThreadMember('t1')).toBe(false)
  })

  it('throws on a failed read', async () => {
    serve({ thread_members: { data: null, error: new Error('offline') } })
    await expect(threadService.isThreadMember('t1')).rejects.toThrow('offline')
  })
})

describe('getChannelThreads, search', () => {
  it('filters by name in any letter case, wildcards taken as text', async () => {
    serve({ threads: { data: [], error: null } })
    await threadService.getChannelThreads('c1', { includeArchived: true, search: ' 100%_done\\ ' })
    expect(calls[0].filters).toContainEqual(['ilike', 'name', '%100\\%\\_done\\\\%'])
  })

  it('adds no name filter without a search', async () => {
    serve({ threads: { data: [], error: null } })
    await threadService.getChannelThreads('c1', { search: '  ' })
    expect(calls[0].filters.some(([method]) => method === 'ilike')).toBe(false)
  })
})
