/**
 * UserProfileComponent.vue: the user panel shows the account's status, chosen on any device, and
 * a status picked in it until that pick settles.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { UserStatus } from '@/types'

const account = vi.hoisted(() => ({
  status: null as unknown as { value: UserStatus },
  update: vi.fn(),
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en' } }),
}))
vi.mock('vue-router', async () => {
  const { reactive } = await import('vue')
  const route = reactive({ path: '/' })
  return { useRoute: () => route, useRouter: () => ({ push: vi.fn() }) }
})
vi.mock('@/stores/unifiedVoiceChannel', () => ({
  useUnifiedVoiceChannelStore: () => ({
    localState: { isMuted: false, isDeafened: false },
    isConnected: false,
    speakLocked: false,
    speakLockReason: null,
    deafenLocked: false,
    toggleMute: vi.fn(),
    toggleDeafen: vi.fn(),
  }),
}))
vi.mock('@/stores/useNotification', () => ({ useNotificationStore: () => ({ unreadCount: 0 }) }))
vi.mock('@/composables/useLayoutState', async () => {
  const { ref } = await import('vue')
  return { useLayoutState: () => ({ isMobile: ref(false), closeMobileSidebars: vi.fn() }) }
})
vi.mock('@/composables/useUserData', async () => {
  const { ref, computed } = await import('vue')
  account.status = ref(UserStatus.Online)
  return {
    useUserData: () => ({
      getCurrentUser: computed(() => ({ id: 'me', displayName: 'Me', status: account.status.value, isIdle: false })),
      getCurrentUserStatus: computed(() => account.status.value),
      getUserAvatarUrlCurrent: computed(() => ''),
      updateCurrentUserStatus: account.update,
      setCustomStatus: vi.fn(),
      clearCustomStatus: vi.fn(),
      getCustomStatus: computed(() => undefined),
      getStats: vi.fn(),
    }),
  }
})

async function stub(name: string, props: string[] = []) {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ name, props, render: () => h('span') }) }
}
vi.mock('@/components/common/Avatar.vue', () => stub('Avatar', ['src', 'size', 'status']))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('@/components/icons/Headphones.vue', () => stub('HeadphonesIcon'))
vi.mock('@/components/icons/Settings.vue', () => stub('SettingsIcon'))
vi.mock('@/components/NotificationBell.vue', () => stub('NotificationBell'))
vi.mock('@/components/StatusPicker.vue', () => stub('StatusPicker'))
vi.mock('@/components/DisplayName.vue', () => stub('DisplayName'))
vi.mock('@/components/ActivityIcon.vue', () => stub('ActivityIcon'))

import UserProfileComponent from '@/components/UserProfileComponent.vue'

let wrapper: VueWrapper | null = null

/** Text, dot and avatar mark of the panel: `text dot avatar`. */
function shown(): string {
  const w = wrapper!
  const text = w.find('.user-status-container .status-text').text()
  const dot = w.find('.user-status-container .status-dot').classes().find((c) => c.startsWith('status-') && c !== 'status-dot')
  const avatar = w.findComponent({ name: 'Avatar' }).props('status')
  return `${text} ${dot} ${avatar}`
}

async function pick(label: string): Promise<void> {
  if (!wrapper!.find('.status-dropdown').exists()) await wrapper!.find('.user-status-container').trigger('click')
  const option = wrapper!.findAll('.status-option').find((o) => o.text() === label)
  if (!option) throw new Error(`no status option ${label}`)
  await option.trigger('click')
}

beforeEach(() => {
  account.status.value = UserStatus.Online
  account.update.mockReset()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('the user panel status', () => {
  it('follows a status chosen on another device', async () => {
    wrapper = mount(UserProfileComponent)
    await flushPromises()
    expect(shown()).toBe('user.online status-online online')

    account.status.value = UserStatus.Busy
    await flushPromises()
    expect(shown()).toBe('user.dnd status-busy busy')

    account.status.value = UserStatus.Invisible
    await flushPromises()
    expect(shown()).toBe('user.invisible status-invisible invisible')
  })

  it('shows the account status once it loads after the panel', async () => {
    account.status.value = UserStatus.Offline
    wrapper = mount(UserProfileComponent)
    await flushPromises()
    expect(shown()).toBe('user.offline status-offline offline')

    account.status.value = UserStatus.Away
    await flushPromises()
    expect(shown()).toBe('user.away status-away away')
  })

  it('holds a pick made here until it settles, then reads the account', async () => {
    let settle: (ok: boolean) => void = () => {}
    account.update.mockImplementation((status: UserStatus) => new Promise<void>((resolve, reject) => {
      settle = (ok) => {
        if (ok) {
          account.status.value = status
          resolve()
        } else {
          reject(new Error('refused'))
        }
      }
    }))
    wrapper = mount(UserProfileComponent)
    await flushPromises()

    await pick('user.away')
    expect(account.update).toHaveBeenCalledWith(UserStatus.Away)
    expect(shown()).toBe('user.away status-away away')
    // An account status arriving meanwhile does not undo the pick on screen.
    account.status.value = UserStatus.Busy
    await flushPromises()
    expect(shown()).toBe('user.away status-away away')
    settle(true)
    await flushPromises()
    expect(shown()).toBe('user.away status-away away')

    await pick('user.invisible')
    expect(shown()).toBe('user.invisible status-invisible invisible')
    settle(false)
    await flushPromises()
    expect(shown()).toBe('user.away status-away away')
  })

  it('a second pick holds through the first one settling', async () => {
    const settles: Array<() => void> = []
    account.update.mockImplementation((status: UserStatus) => new Promise<void>((resolve) => {
      settles.push(() => {
        account.status.value = status
        resolve()
      })
    }))
    wrapper = mount(UserProfileComponent)
    await flushPromises()

    await pick('user.away')
    await pick('user.dnd')
    settles[0]()
    await flushPromises()
    expect(shown()).toBe('user.dnd status-busy busy')
    settles[1]()
    await flushPromises()
    expect(shown()).toBe('user.dnd status-busy busy')
  })
})
