import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'

// Where a voice channel's game shows: docked above the channel's chat while this client is not in
// its call, on the call stage while it is; the docked panel then holds neither the game nor a Join
// banner for the session already joined.

const h = vi.hoisted(() => ({ registerSlot: vi.fn(), unregisterSlot: vi.fn() }))

vi.mock('@/stores/playTogether', async () => {
  const { reactive } = await import('vue')
  const store = reactive({
    joined: null as null | { session: { id: string; host: null }; app: { iconUrl: string; source: string }; target: Record<string, unknown> },
    onCallStage: false,
    running: null as null | Record<string, unknown>,
    view: { status: 'connected', members: [], hostId: null },
    mode: 'docked',
    panelHeight: 480,
    loadApps: async () => {},
    refresh: async () => [],
    sessionIn: () => store.running,
    isJoined: (id: string) => store.joined?.session.id === id,
    appById: () => undefined,
    appLabel: () => ({ name: 'DrawinPhone', description: '' }),
    refusalText: (code: string) => code,
    registerSlot: h.registerSlot,
    unregisterSlot: h.unregisterSlot,
  })
  return { usePlayTogetherStore: () => store, PANEL_MIN_HEIGHT: 300, store }
})
vi.mock('@/composables/useT', () => ({ useT: () => ({ t: (key: string) => key }) }))
vi.mock('@/utils/avatarUtils', () => ({ getAvatarUrl: (url: string) => url }))

import PlayTogetherPanel from '../PlayTogetherPanel.vue'
import * as storeModule from '@/stores/playTogether'

const store = (storeModule as unknown as { store: any }).store
const VOICE = { kind: 'channel' as const, id: 'v1', serverId: 'srv', voice: true }
const session = { id: 's1', app_id: 'drawinphone', app_name: 'DrawinPhone', host: null, refusal: null, members: [] }

const stubs = {
  'i18n-t': { template: '<span><slot name="app" /></span>' },
  DisplayName: { template: '<b />' },
  Avatar: { template: '<i />' },
  Icon: { template: '<i />' },
}

function mountPanel(stage = false) {
  return mount(PlayTogetherPanel, { props: { target: VOICE, stage }, global: { stubs } })
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  h.registerSlot.mockClear()
  h.unregisterSlot.mockClear()
  store.joined = null
  store.onCallStage = false
  store.running = null
})

describe('PlayTogetherPanel and a voice channel\'s game', () => {
  it('docks the joined game above the voice channel\'s chat outside its call', async () => {
    store.joined = { session, app: { iconUrl: '/i.svg', source: 'builtin' }, target: VOICE }
    store.running = session
    const w = mountPanel()
    await nextTick()
    expect(w.find('[data-testid="play-together-panel"]').exists()).toBe(true)
    expect(w.find('[data-testid="play-together-banner"]').exists()).toBe(false)
    expect(h.registerSlot).toHaveBeenCalledTimes(1)
  })

  it('leaves the chat empty while the game is on the call stage, and gives its slot back', async () => {
    store.joined = { session, app: { iconUrl: '/i.svg', source: 'builtin' }, target: VOICE }
    store.running = session
    const docked = mountPanel()
    await nextTick()
    store.onCallStage = true
    await nextTick()
    await nextTick()
    expect(docked.find('[data-testid="play-together-panel"]').exists()).toBe(false)
    expect(docked.find('[data-testid="play-together-banner"]').exists()).toBe(false)
    expect(h.unregisterSlot).toHaveBeenCalledTimes(1)

    const stage = mountPanel(true)
    await nextTick()
    expect(stage.find('[data-testid="play-together-panel"]').classes()).toContain('is-stage')
  })

  it('offers Join for a voice channel\'s game this client is not in', () => {
    store.running = session
    const w = mountPanel()
    expect(w.find('[data-testid="play-together-join"]').exists()).toBe(true)
  })
})
