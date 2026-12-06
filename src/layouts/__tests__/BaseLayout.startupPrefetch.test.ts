// The startup prefetch must be fired after the server structure loads (so the channel id can
// be validated) and before the profile and userData awaits that gate first render, so the
// get_message_page request runs in parallel with them. The store action's own behavior is
// covered in src/stores/__tests__/useChat.routedPrefetch.test.ts; this guards the call site.

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const source = fs.readFileSync(path.resolve(process.cwd(), 'src/layouts/BaseLayout.vue'), 'utf8')

const at = (needle: string): number => {
  const index = source.indexOf(needle)
  expect(index, `BaseLayout.vue should contain: ${needle}`).toBeGreaterThanOrEqual(0)
  return index
}

describe('BaseLayout startup channel prefetch', () => {
  it('starts the routed channel load after the structure and before the render gate', () => {
    const initEnv = at('await serverChannelStore.initializeUserEnvironment(userId)')
    const prefetch = at('useChatStore().prefetchRoutedChannel(')
    const ensureProfile = at('await profileStore.ensureProfileByAuthUserId(userId)')
    const userDataInit = at('await userData.initialize(')

    expect(prefetch).toBeGreaterThan(initEnv)
    expect(prefetch).toBeLessThan(ensureProfile)
    expect(ensureProfile).toBeLessThan(userDataInit)
  })
})
