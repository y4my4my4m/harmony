import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }))
vi.mock('../../config/supabase.js', () => ({ supabase: { rpc: mocks.rpc }, config: {} }))

import { POST_START_GRACE_SECONDS, startPostStartSweep, sweepPostStarts } from '../postStartSweep.js'

beforeEach(() => {
  mocks.rpc.mockReset()
  mocks.rpc.mockResolvedValue({ data: 0, error: null })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('sweepPostStarts', () => {
  it('asks bot_sweep_post_starts to discard the posts opened ten minutes ago', async () => {
    mocks.rpc.mockResolvedValue({ data: 2, error: null })
    expect(await sweepPostStarts()).toBe(2)
    expect(POST_START_GRACE_SECONDS).toBe(600)
    expect(mocks.rpc.mock.calls).toEqual([['bot_sweep_post_starts', { p_grace_seconds: 600 }]])
    expect(console.log).toHaveBeenCalledWith('Discarded 2 forum post(s) bots opened without a first message')
  })

  it('answers 0 and logs when the call fails', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'connection reset' } })
    expect(await sweepPostStarts()).toBe(0)
    expect(console.error).toHaveBeenCalledWith('bot_sweep_post_starts failed:', 'connection reset')
  })

  it('runs one call at a time', async () => {
    let answer!: (value: unknown) => void
    mocks.rpc.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const first = sweepPostStarts()
    expect(await sweepPostStarts()).toBe(0)
    answer({ data: 1, error: null })
    expect(await first).toBe(1)
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })
})

describe('startPostStartSweep', () => {
  it('sweeps at start and every minute until stopped', async () => {
    vi.useFakeTimers()
    const stop = startPostStartSweep()
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(mocks.rpc).toHaveBeenCalledTimes(3)
    stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(mocks.rpc).toHaveBeenCalledTimes(3)
  })
})
