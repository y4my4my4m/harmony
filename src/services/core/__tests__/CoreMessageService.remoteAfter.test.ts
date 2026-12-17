/**
 * A remote channel's catch-up read (`after`) reads the rows federation stored here after the
 * cursor. It never asks the host: the host answers with its newest page whatever the cursor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown[]]>,
  rows: [] as Array<{ id: string; created_at: string }>,
}))
vi.mock('@/supabase', () => {
  const query: any = new Proxy({}, {
    get: (_target, method: string) => {
      if (method === 'then') {
        return (resolve: (value: unknown) => void) => resolve({ data: db.rows.slice(), error: null })
      }
      return (...args: unknown[]) => { db.calls.push([method, args]); return query }
    },
  })
  return {
    supabase: {
      from: (table: string) => { db.calls.push(['from', [table]]); return query },
      rpc: async () => ({ data: [], error: null }),
      auth: { getSession: async () => ({ data: { session: { access_token: 'token' } } }) },
    },
  }
})
vi.mock('@/utils/debug', () => ({ debug: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/AuthContextService', () => ({ authContextService: {} }))
vi.mock('@/services/userDataService', () => ({ userDataService: {} }))
vi.mock('@/stores/useReactions', () => ({ useReactionsStore: () => ({ bulkSetReactions: vi.fn() }) }))

import { CoreMessageService } from '@/services/core/CoreMessageService'

const fetchMock = vi.fn()
const AFTER = '2026-11-01T00:01:00.000123+00:00'
const service = () => CoreMessageService.getInstance()
const filters = () => db.calls.filter(([method]) => method === 'gt' || method === 'lt')

describe('CoreMessageService remote channel catch-up', () => {
  beforeEach(() => {
    db.calls.length = 0
    db.rows = []
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ source: 'remote', messages: [{ id: 'host', created_at: '2026-11-01T00:09:00Z', content: [] }] })))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reads the stored rows after the cursor', async () => {
    db.rows = [{ id: 'm3', created_at: '2026-11-01T00:03:00Z' }, { id: 'm2', created_at: '2026-11-01T00:02:00Z' }]
    const rows = await service().loadChannelMessages('remote-a', { after: AFTER, limit: 50, isRemote: true })
    expect(filters()).toEqual([['gt', ['created_at', AFTER]]])
    expect(rows.map(m => m.id)).toEqual(['m2', 'm3'])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks the host nothing when no row is newer than the cursor', async () => {
    const rows = await service().loadChannelMessages('remote-b', { after: AFTER, limit: 50, isRemote: true })
    expect(filters()).toEqual([['gt', ['created_at', AFTER]]])
    expect(rows).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads the host for a first page the cache does not hold', async () => {
    const rows = await service().loadChannelMessages('remote-c', { limit: 50, isRemote: true })
    expect(filters()).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(rows.map(m => m.id)).toEqual(['host'])
  })
})
