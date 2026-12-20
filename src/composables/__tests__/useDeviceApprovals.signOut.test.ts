// Sign-out drops the account's device approval requests and waiting card; a read of the first
// account that answers later shows nothing to the next one, whose prompt starts with its own id.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h as render } from 'vue'
import { mount } from '@vue/test-utils'

const h = vi.hoisted(() => ({
  lists: new Map<string, (value: unknown[]) => void>(),
  started: [] as string[],
}))

vi.mock('@/services/UserEventChannel', () => ({ userEventChannel: { on: () => () => {} } }))
vi.mock('@/services/encryption/DeviceIdentityService', () => ({
  deviceIdentityService: {
    getDeviceId: () => 'this-device',
    listPendingApprovals: (userId: string) => {
      h.started.push(userId)
      return new Promise((resolve) => h.lists.set(userId, resolve))
    },
    getOwnPendingApproval: async () => null,
    canActAsApprover: async () => true,
  },
  isPairingRequest: () => false,
  isRequestExpired: () => false,
}))
vi.mock('@/i18n', () => ({ i18n: { global: { t: (key: string) => key } } }))

import { resetDeviceApprovals, useDeviceApprovals } from '../useDeviceApprovals'

const request = (id: string) => ({ id, requesting_device_id: 'other-device', expires_at: null })
const Host = defineComponent({
  setup(_props, { expose }) {
    const approvals = useDeviceApprovals()
    expose(approvals)
    return () => render('div')
  },
})

beforeEach(() => {
  h.lists.clear()
  h.started.length = 0
  resetDeviceApprovals()
})

describe('device approvals at sign-out', () => {
  it('drops the account\'s requests, and the next prompt starts with no account', async () => {
    const first = mount(Host)
    void (first.vm as any).start('profile-a')
    await vi.waitFor(() => expect(h.lists.has('profile-a')).toBe(true))
    h.lists.get('profile-a')!([request('a-request')])
    await vi.waitFor(() => expect((first.vm as any).pendingApprovals).toHaveLength(1))

    first.unmount()
    resetDeviceApprovals()
    const second = mount(Host)
    expect((second.vm as any).pendingApprovals).toHaveLength(0)
    expect(h.started).toEqual(['profile-a'])
    second.unmount()
  })

  it('shows nothing of a list read for the first account that answers after the reset', async () => {
    const first = mount(Host)
    void (first.vm as any).start('profile-a')
    await vi.waitFor(() => expect(h.lists.has('profile-a')).toBe(true))
    first.unmount()
    resetDeviceApprovals()

    const second = mount(Host)
    void (second.vm as any).start('profile-b')
    await vi.waitFor(() => expect(h.lists.has('profile-b')).toBe(true))
    h.lists.get('profile-a')!([request('a-request')])
    h.lists.get('profile-b')!([request('b-request')])
    await vi.waitFor(() => expect((second.vm as any).pendingApprovals.map((r: { id: string }) => r.id)).toEqual(['b-request']))
    second.unmount()
  })
})
