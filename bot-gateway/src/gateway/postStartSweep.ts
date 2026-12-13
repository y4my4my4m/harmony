import { supabase } from '../config/supabase.js'
import { upstream } from '../utils/upstreamBackoff.js'

// A forum post a bot opened is discarded when it holds no message this long after it opened
// (bot_sweep_post_starts, 20261203200001). A first message with files to mirror is stored well
// inside it; one that arrives later opens the post again (bot_reopen_post_start).
export const POST_START_GRACE_SECONDS = 600
const SWEEP_EVERY_MS = 60_000

let sweeping = false

/** One bot_sweep_post_starts call. The number of posts discarded; 0 while one runs or when it fails. */
export async function sweepPostStarts(): Promise<number> {
  if (sweeping || !upstream.ready()) return 0
  sweeping = true
  try {
    const { data, error } = await supabase.rpc('bot_sweep_post_starts', { p_grace_seconds: POST_START_GRACE_SECONDS })
    if (error) throw new Error(error.message)
    const discarded = typeof data === 'number' ? data : 0
    if (discarded > 0) console.log(`Discarded ${discarded} forum post(s) bots opened without a first message`)
    return discarded
  } catch (error: any) {
    console.error('bot_sweep_post_starts failed:', error?.message || error)
    return 0
  } finally {
    sweeping = false
  }
}

/** sweepPostStarts now and every SWEEP_EVERY_MS; the returned function stops it. */
export function startPostStartSweep(): () => void {
  void sweepPostStarts()
  const timer = setInterval(() => { void sweepPostStarts() }, SWEEP_EVERY_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}
