import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// DeliveryQueue.noteSignedRequest: a signed request from a domain read as failing clears its
// endpoints once (federation_domain_answered); other domains cost no write, and the failing list
// is read at most once per FAILING_DOMAINS_READ_MS.

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
vi.mock('../utils/logger.js', () => ({ logger }))
vi.mock('../services/PerformanceMonitor.js', () => ({ performanceMonitor: { recordMetric: vi.fn() } }))
vi.mock('../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked: () => false } }))
vi.mock('../services/FederationSwitches.js', () => ({ outboundAllows: async () => true }))
vi.mock('../activitypub/SignatureService.js', () => ({ SignatureService: { signRequest: vi.fn() } }))
vi.mock('../utils/ssrfProtection.js', () => ({ safeFetch: vi.fn(), validateExternalUrl: vi.fn() }))

let failing: string[] = []
let reads = 0
let readError: string | null = null
let rpcError: string | null = null
const rpcCalls: string[] = []

function fakeSupabase() {
  return {
    rpc(fn: string, args: { p_domain: string }) {
      if (fn !== 'federation_domain_answered') throw new Error(`unexpected rpc ${fn}`)
      rpcCalls.push(args.p_domain)
      if (rpcError) return Promise.resolve({ data: null, error: { message: rpcError } })
      const cleared = failing.filter((d) => d === args.p_domain).length
      failing = failing.filter((d) => d !== args.p_domain)
      return Promise.resolve({ data: cleared, error: null })
    },
    from(table: string) {
      if (table !== 'federation_endpoint_health') throw new Error(`unexpected table ${table}`)
      const builder: any = {
        select() { return builder },
        or(filter: string) {
          expect(filter).toBe('is_dead.eq.true,first_failure_at.not.is.null')
          return builder
        },
        then(resolve: any) {
          reads++
          return resolve(readError ? { data: null, error: { message: readError } } : { data: failing.map((domain) => ({ domain })), error: null })
        },
      }
      return builder
    },
  }
}
vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => fakeSupabase() }))

const { DeliveryQueue, FAILING_DOMAINS_READ_MS } = await import('../activitypub/DeliveryQueue.js')

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

// DeliveryQueue keeps its list between tests: each test starts past the last read's interval.
let clock = Date.parse('2026-12-20T08:00:00Z')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  clock += FAILING_DOMAINS_READ_MS * 10
  vi.setSystemTime(clock)
  failing = []
  reads = 0
  readError = null
  rpcError = null
  rpcCalls.length = 0
  logger.warn.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('DeliveryQueue.noteSignedRequest', () => {
  it('clears a failing domain once, by the signer host', async () => {
    failing = ['down.example', 'down.example', 'other.example']
    expect(await DeliveryQueue.domainAnswered('down.example')).toBe(2)
    expect(rpcCalls).toEqual(['down.example'])
    expect(await DeliveryQueue.domainAnswered('down.example')).toBe(0)
    expect(rpcCalls).toEqual(['down.example'])
  })

  it('writes nothing for a domain that is not failing', async () => {
    failing = ['down.example']
    expect(await DeliveryQueue.domainAnswered('fine.example')).toBe(0)
    expect(rpcCalls).toEqual([])
  })

  it('reads the failing list once per interval', async () => {
    failing = ['down.example']
    await Promise.all([
      DeliveryQueue.domainAnswered('a.example'),
      DeliveryQueue.domainAnswered('b.example'),
      DeliveryQueue.domainAnswered('c.example'),
    ])
    expect(reads).toBe(1)
    vi.setSystemTime(Date.now() + FAILING_DOMAINS_READ_MS - 1)
    await DeliveryQueue.domainAnswered('d.example')
    expect(reads).toBe(1)
    vi.setSystemTime(Date.now() + 1)
    await DeliveryQueue.domainAnswered('down.example')
    expect(reads).toBe(2)
    expect(rpcCalls).toEqual(['down.example'])
  })

  it('keeps a domain whose clearing failed for the next request', async () => {
    failing = ['down.example']
    rpcError = 'connection refused'
    await expect(DeliveryQueue.domainAnswered('down.example')).rejects.toThrow('connection refused')
    rpcError = null
    expect(await DeliveryQueue.domainAnswered('down.example')).toBe(1)
    expect(rpcCalls).toEqual(['down.example', 'down.example'])
  })

  it('takes the signer host, lowercased; one read serves concurrent requests, a failed one too', async () => {
    failing = ['down.example']
    DeliveryQueue.noteSignedRequest('https://DOWN.example/users/ann#main-key')
    await settle()
    expect(rpcCalls).toEqual(['down.example'])

    vi.setSystemTime(Date.now() + FAILING_DOMAINS_READ_MS)
    readError = 'timeout'
    DeliveryQueue.noteSignedRequest('https://x.example/users/a')
    DeliveryQueue.noteSignedRequest('https://y.example/users/b')
    await settle()
    expect(reads).toBe(2)
    expect(logger.warn).toHaveBeenCalledTimes(2)
  })

  it('ignores a missing or unparsable signer', async () => {
    DeliveryQueue.noteSignedRequest(null)
    DeliveryQueue.noteSignedRequest('not a url')
    await settle()
    expect(reads).toBe(0)
  })
})
