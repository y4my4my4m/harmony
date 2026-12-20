import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({ tauri: false, mobile: false }))
vi.mock('@/services/instanceConfig', () => ({ isTauriRuntime: () => env.tauri }))
vi.mock('@/utils/pwaUtils', () => ({
  isPWA: () => false,
  isIOSDevice: () => false,
  isMobileUserAgent: () => env.mobile,
}))

import { presencePlatform } from '@/utils/platform'

beforeEach(() => {
  env.tauri = false
  env.mobile = false
})

describe('presencePlatform', () => {
  it('reads the app and the browser, not the window', () => {
    expect(presencePlatform()).toBe('web')
    env.tauri = true
    expect(presencePlatform()).toBe('desktop')
    env.mobile = true
    expect(presencePlatform()).toBe('mobile')
    env.tauri = false
    expect(presencePlatform()).toBe('mobile')
  })

  it('a narrow desktop window is still web', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 })
    expect(presencePlatform()).toBe('web')
  })
})
