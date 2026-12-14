/**
 * A thread view marks the forum post it shows read: on open, on every reopening, when a message
 * arrives, and when the page becomes visible again.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { mount } from '@vue/test-utils'

const store = vi.hoisted(() => ({ markPostRead: vi.fn() }))

vi.mock('@/stores/useForum', () => ({ useForumStore: () => store }))
vi.mock('@/stores/useThreads', () => ({
  isOptimisticThreadId: (id: unknown) => typeof id === 'string' && id.startsWith('temp-thread-'),
}))

import { POST_READ_DELAY_MS, newestStoredId, useForumPostRead } from '../useForumPostRead'

interface State {
  post: { id: string; last_message_at?: string | null } | null
  newest: string | undefined
}

function view(state: State) {
  return mount(defineComponent({
    setup() {
      useForumPostRead(() => state.post, () => state.newest)
      return () => h('div')
    },
  }))
}

let visibility: DocumentVisibilityState = 'visible'

describe('useForumPostRead', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    store.markPostRead.mockReset()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('marks a post read when it opens', () => {
    const state = reactive<State>({ post: { id: 'a', last_message_at: '2026-12-02T10:00:00Z' }, newest: 'm1' })
    view(state)
    expect(store.markPostRead).toHaveBeenCalledTimes(1)
    expect(store.markPostRead).toHaveBeenCalledWith('a', '2026-12-02T10:00:00Z')
  })

  it('marks nothing for a thread that is no forum post', () => {
    view(reactive<State>({ post: null, newest: 'm1' }))
    vi.advanceTimersByTime(POST_READ_DELAY_MS * 2)
    expect(store.markPostRead).not.toHaveBeenCalled()
  })

  it('marks nothing for a thread without a row yet', () => {
    view(reactive<State>({ post: { id: 'temp-thread-1' }, newest: undefined }))
    expect(store.markPostRead).not.toHaveBeenCalled()
  })

  it('sends the reads of a burst of arrivals as one', async () => {
    const state = reactive<State>({ post: { id: 'a', last_message_at: '2026-12-02T10:00:00Z' }, newest: 'm1' })
    view(state)
    state.newest = 'm2'
    await nextTick()
    state.newest = 'm3'
    state.post!.last_message_at = '2026-12-02T10:00:03Z'
    await nextTick()
    expect(store.markPostRead).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(POST_READ_DELAY_MS)
    expect(store.markPostRead).toHaveBeenCalledTimes(2)
    expect(store.markPostRead).toHaveBeenLastCalledWith('a', '2026-12-02T10:00:03Z')
  })

  it('reads the next post at once', async () => {
    const state = reactive<State>({ post: { id: 'a' }, newest: 'm1' })
    view(state)
    state.post = { id: 'b', last_message_at: '2026-12-02T11:00:00Z' }
    state.newest = 'n1'
    await nextTick()
    expect(store.markPostRead).toHaveBeenCalledTimes(2)
    expect(store.markPostRead).toHaveBeenLastCalledWith('b', '2026-12-02T11:00:00Z')
  })

  it('reads a post opened again at once, before its new replies load', async () => {
    const state = reactive<State>({ post: { id: 'a', last_message_at: '2026-12-02T10:00:00Z' }, newest: 'm1' })
    view(state)
    expect(store.markPostRead).toHaveBeenCalledTimes(1)
    const shown = state.post
    state.post = null
    await nextTick()
    // A reply arrived while it was closed; the view still holds the replies of the last opening.
    state.post = { ...shown!, last_message_at: '2026-12-02T11:00:00Z' }
    await nextTick()
    expect(store.markPostRead).toHaveBeenCalledTimes(2)
    expect(store.markPostRead).toHaveBeenLastCalledWith('a', '2026-12-02T11:00:00Z')

    // Closed again at once: the read is out.
    state.post = null
    await nextTick()
    vi.advanceTimersByTime(POST_READ_DELAY_MS * 2)
    expect(store.markPostRead).toHaveBeenCalledTimes(2)
  })

  it('reads a post once per opening, and not again for nothing new', async () => {
    const state = reactive<State>({ post: { id: 'a' }, newest: 'm1' })
    view(state)
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(POST_READ_DELAY_MS * 2)
    expect(store.markPostRead).toHaveBeenCalledTimes(1)
  })

  it('waits for the page to be visible', async () => {
    visibility = 'hidden'
    const state = reactive<State>({ post: { id: 'a' }, newest: 'm1' })
    view(state)
    expect(store.markPostRead).not.toHaveBeenCalled()
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    expect(store.markPostRead).toHaveBeenCalledTimes(1)
  })

  it('stops with its view', async () => {
    const state = reactive<State>({ post: { id: 'a' }, newest: 'm1' })
    const wrapper = view(state)
    state.newest = 'm2'
    await nextTick()
    wrapper.unmount()
    vi.advanceTimersByTime(POST_READ_DELAY_MS * 2)
    expect(store.markPostRead).toHaveBeenCalledTimes(1)
  })
})

describe('newestStoredId', () => {
  it('skips rows the server has not stored', () => {
    expect(newestStoredId([{ id: 'm1' }, { id: 'm2' }, { id: 'temp-1' }])).toBe('m2')
    expect(newestStoredId([{ id: 'temp-1' }])).toBeUndefined()
    expect(newestStoredId([])).toBeUndefined()
  })
})
