/**
 * ThreadEditModal.vue: Lock is offered to Manage Threads holders only, a save writes the fields
 * that changed, a refused save shows an error and keeps the dialog open with the edits, and the
 * Enter that commits an input method's conversion in the name field saves nothing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { Thread } from '@/types'

const { access, toast, updateThread } = vi.hoisted(() => ({
  access: { manage: false },
  toast: { error: vi.fn(), success: vi.fn() },
  updateThread: vi.fn(),
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => toast }))
vi.mock('@/services/ThreadService', () => ({ threadService: { updateThread } }))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profileId: 'author' }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ channels: [{ id: 'c1', server_id: 's1', type: 0 }], currentServerId: 's1' }),
}))
vi.mock('@/composables/useChannelMessagePermissions', async () => {
  const { computed } = await import('vue')
  return { useChannelMessagePermissions: () => ({ canManageThreads: computed(() => access.manage) }) }
})

const { default: ThreadEditModal } = await import('../ThreadEditModal.vue')

const thread = {
  id: 't1', channel_id: 'c1', name: 'Question', created_by: 'author', locked: false, archived: false,
} as unknown as Thread

function mountModal() {
  return mount(ThreadEditModal, { props: { show: true, thread }, global: { stubs: { teleport: true } } })
}

beforeEach(() => {
  access.manage = false
  toast.error.mockReset()
  updateThread.mockReset()
})

describe('ThreadEditModal moderation', () => {
  it('offers the author without Manage Threads no Lock, and saves a rename alone', async () => {
    updateThread.mockResolvedValue({ ...thread, name: 'Renamed' })
    const wrapper = mountModal()
    expect(wrapper.findAll('[data-testid="thread-edit-lock"]')).toHaveLength(0)
    expect(wrapper.findAll('[data-testid="thread-edit-archive"]')).toHaveLength(1)
    await wrapper.get('[data-testid="thread-edit-name"]').setValue('Renamed')
    await wrapper.get('[data-testid="thread-edit-save"]').trigger('click')
    await flushPromises()
    expect(updateThread).toHaveBeenCalledWith('t1', { name: 'Renamed' })
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('offers a Manage Threads holder Lock', async () => {
    access.manage = true
    updateThread.mockResolvedValue({ ...thread, locked: true })
    const wrapper = mountModal()
    expect(wrapper.findAll('[data-testid="thread-edit-lock"]')).toHaveLength(1)
    await wrapper.get('[data-testid="thread-edit-lock"]').setValue(true)
    await wrapper.get('[data-testid="thread-edit-save"]').trigger('click')
    await flushPromises()
    expect(updateThread).toHaveBeenCalledWith('t1', { locked: true })
  })

  it('shows one error on a refused save and keeps the dialog open with the edits', async () => {
    updateThread.mockResolvedValue(null)
    const wrapper = mountModal()
    await wrapper.get('[data-testid="thread-edit-name"]').setValue('Renamed')
    await wrapper.get('[data-testid="thread-edit-save"]').trigger('click')
    await flushPromises()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('chatNav.thread.saveFailed')
    expect(wrapper.emitted('close')).toBeUndefined()
    expect((wrapper.get('[data-testid="thread-edit-name"]').element as HTMLInputElement).value).toBe('Renamed')
  })

  it('saves nothing on the Enter that commits a conversion (Chromium isComposing, WebKit keyCode 229)', async () => {
    updateThread.mockResolvedValue({ ...thread, name: '質問' })
    const wrapper = mountModal()
    const name = wrapper.get('[data-testid="thread-edit-name"]')
    await name.trigger('compositionstart')
    await name.setValue('質問')
    await name.trigger('keydown', { key: 'Enter', keyCode: 229, isComposing: true })
    await name.trigger('compositionend')
    await name.trigger('keydown', { key: 'Enter', keyCode: 229, isComposing: false })
    await flushPromises()
    expect(updateThread).not.toHaveBeenCalled()
    expect(wrapper.emitted('close')).toBeUndefined()

    await name.trigger('keydown', { key: 'Enter', keyCode: 13 })
    await flushPromises()
    expect(updateThread).toHaveBeenCalledTimes(1)
    expect(updateThread).toHaveBeenCalledWith('t1', { name: '質問' })
  })
})
