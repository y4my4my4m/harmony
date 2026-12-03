/**
 * Search in the threads modal: the list holds one page of the channel's threads, and a search
 * also reads the channel's threads of that name.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { reactive, ref } from 'vue'

const state = vi.hoisted(() => ({
  getChannelThreads: vi.fn(),
  ingestChannel: vi.fn(),
}))
const held = reactive<{ rows: Array<Record<string, unknown>> }>({ rows: [] })

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/composables/useServerPermissions', () => ({
  useServerPermissions: () => ({ canCreateThreads: ref(false) }),
}))
vi.mock('@/composables/useUserData', () => ({
  useUserData: () => ({ getUserDisplayName: () => ref(''), getUserAvatarUrl: () => ref('') }),
}))
vi.mock('@/stores/useThreads', () => ({
  useThreadsStore: () => ({
    channelThreads: () => held.rows,
    loadChannelThreads: vi.fn(async () => {}),
    ingestChannel: state.ingestChannel,
    upsert: vi.fn(),
  }),
  isOptimisticThreadId: () => false,
  CHANNEL_THREAD_PAGE: 50,
}))
vi.mock('@/services/ThreadService', () => ({
  threadService: { getChannelThreads: state.getChannelThreads },
}))

import AllThreadsModal from '../AllThreadsModal.vue'

const thread = (id: string, name: string) => ({
  id, name, channel_id: 'c1', created_by: 'u1', archived: false, locked: false, message_count: 1, member_count: 1, is_member: false,
})

const mountModal = () => mount(AllThreadsModal, {
  props: { isVisible: true, channelId: 'c1', serverId: 's1' },
  global: {
    mocks: { $t: (key: string) => key },
    stubs: { teleport: true, transition: false, Icon: true, Avatar: true, DisplayName: true, LoadingSpinner: true, EmptyState: true },
  },
})

beforeEach(() => {
  vi.useFakeTimers()
  held.rows = [thread('t1', 'Release plan')]
  state.getChannelThreads.mockReset()
  state.ingestChannel.mockReset()
  state.ingestChannel.mockImplementation((_channelId: string, rows: Array<Record<string, unknown>>) => {
    held.rows = [...held.rows, ...rows]
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AllThreadsModal search', () => {
  it('reads the channel\'s threads of that name once typing pauses, and lists them', async () => {
    state.getChannelThreads.mockResolvedValue([thread('t9', 'Old budget talk')])
    const wrapper = mountModal()
    const input = wrapper.find('.search-box input')

    await input.setValue('bud')
    await input.setValue('budget')
    expect(state.getChannelThreads).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(250)
    await flushPromises()

    expect(state.getChannelThreads).toHaveBeenCalledTimes(1)
    expect(state.getChannelThreads).toHaveBeenCalledWith('c1', { includeArchived: true, limit: 50, search: 'budget' })
    expect(state.ingestChannel).toHaveBeenCalledWith('c1', [thread('t9', 'Old budget talk')], { includeArchived: true, complete: false })
    expect(wrapper.text()).toContain('Old budget talk')
    expect(wrapper.text()).not.toContain('Release plan')
  })

  it('reads nothing for an empty search', async () => {
    const wrapper = mountModal()
    const input = wrapper.find('.search-box input')
    await input.setValue('  ')
    await vi.advanceTimersByTimeAsync(500)
    expect(state.getChannelThreads).not.toHaveBeenCalled()

    await input.setValue('plan')
    await input.setValue('')
    await vi.advanceTimersByTimeAsync(500)
    expect(state.getChannelThreads).not.toHaveBeenCalled()
  })

  it('keeps the held list when the read fails', async () => {
    state.getChannelThreads.mockRejectedValue(new Error('offline'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapper = mountModal()
    await wrapper.find('.search-box input').setValue('plan')
    await vi.advanceTimersByTimeAsync(250)
    await flushPromises()
    expect(state.ingestChannel).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Release plan')
    errors.mockRestore()
  })
})
