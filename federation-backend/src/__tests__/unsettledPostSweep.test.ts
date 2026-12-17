import { describe, it, expect, vi } from 'vitest'

// The sweep of unsettled forum posts (threadStubs.ts sweepUnsettledPosts) runs on its own timer
// in BullMQManager: a pass that outlasts the minute is not joined by a second one.

vi.mock('../config/index.js', () => ({ default: { INSTANCE_DOMAIN: 'harmony.test' } }))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, QueueEvents: class {} }))
vi.mock('../services/RedisService.js', () => ({ redis: { getClient: () => ({ options: {} }) } }))
vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => ({}) }))

const passes = vi.hoisted(() => ({ started: 0, release: [] as Array<() => void> }))
vi.mock('../activitypub/threadStubs.js', () => ({
  sweepUnsettledPosts: vi.fn(() => {
    passes.started++
    return new Promise<void>((resolve) => passes.release.push(resolve))
  }),
}))

const { bullmqManager } = await import('../queue/BullMQManager.js')

describe('the sweep of unsettled posts', () => {
  it('runs one pass at a time, and the next once the last has ended', async () => {
    const first = bullmqManager.sweepUnsettledPosts()
    const second = bullmqManager.sweepUnsettledPosts()
    await vi.waitFor(() => expect(passes.started).toBe(1))
    expect(second).toBe(first)

    passes.release.shift()!()
    await first
    const third = bullmqManager.sweepUnsettledPosts()
    await vi.waitFor(() => expect(passes.started).toBe(2))
    expect(third).not.toBe(first)
    passes.release.shift()!()
    await third
  })
})
