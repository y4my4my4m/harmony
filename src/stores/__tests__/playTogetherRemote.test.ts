import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// A session another instance hosts is joined with a ticket this instance asks for, on the host's
// relay, running this instance's own copy of the app. A start in a channel copy goes through the
// server's host.

const h = vi.hoisted(() => ({
  startSession: vi.fn(),
  remoteStart: vi.fn(),
  remoteTicket: vi.fn(),
  runtimes: [] as Array<{ options: { relayAuth?: unknown } }>,
  errors: [] as Array<[string, unknown]>,
  apps: [] as unknown[],
}))

vi.mock('vue-toastification', () => ({ useToast: () => ({ info: vi.fn(), error: (text: string) => h.errors.push([text, null]) }) }))
vi.mock('@/i18n', () => ({ i18n: { global: { t: (key: string, values?: unknown) => (values && Object.keys(values as object).length ? `${key} ${JSON.stringify(values)}` : key), locale: { value: 'en' } } } }))
vi.mock('@/services/downloads', () => ({ saveFile: vi.fn() }))
vi.mock('@/stores/unifiedVoiceChannel', () => ({ useUnifiedVoiceChannelStore: () => ({ isOverlayVisible: false, currentChannelId: null }) }))
vi.mock('@/utils/avatarUtils', () => ({ getAvatarUrl: (url: string) => url }))
vi.mock('@/services/playTogether/frameSupport', () => ({ frameRefusal: () => null }))
vi.mock('@/services/playTogether/catalog', () => ({
  fetchCatalog: async () => [],
  fetchAppRows: async () => [],
  localizedApp: (app: { name: string }) => ({ name: app.name, description: '' }),
  mergeApps: () => h.apps,
}))
vi.mock('@/services/playTogether/sessions', async (load) => ({
  ...(await load<typeof import('@/services/playTogether/sessions')>()),
  getSessions: async () => [],
  startSession: h.startSession,
  remoteStart: h.remoteStart,
  remoteTicket: h.remoteTicket,
}))
vi.mock('@/services/playTogether/relayConnection', () => ({
  ticketRelayAuth: (session: string, ticket: { ticket: string }) => ({ session, ticket: ticket.ticket }),
}))
vi.mock('@/services/playTogether/activityRuntime', () => ({
  ActivityRuntime: class {
    constructor(_s: unknown, _a: unknown, _v: unknown, public options: { relayAuth?: unknown }) { h.runtimes.push(this) }
    start() {}
    setVisible() {}
    destroy() {}
  },
}))

import { remoteProblem, usePlayTogetherStore } from '@/stores/playTogether'
import { ActivityError } from '@/services/playTogether/sessions'

const SHA = 'a'.repeat(64)
const builtin = { id: 'drawinphone', name: 'DrawinPhone', version: '1.0.0', enabled: true, source: 'builtin', entry: 'app.1234567890.js', contexts: ['direct', 'channel'] } as any
const pkg = { id: 'chess', name: 'Chess', version: '1.2.0', enabled: true, source: 'package', entry: `${SHA}.js`, contexts: ['direct'] } as any

function ticket(app: Record<string, unknown> = {}, versions = [1]) {
  return {
    ticket: 'hat1.t', expiresAt: Date.now() + 600_000, host: 'host.test',
    relay: { url: 'wss://host.test/api/federation/activities/socket', versions },
    app: { id: 'drawinphone', name: 'DrawinPhone', builtin: true, version: '1.0.0', entrySha256: null, minPlayers: 2, maxPlayers: 16, ...app },
  }
}

const remoteSession = { id: 's1', app_id: 'drawinphone', app_name: 'DrawinPhone', context: 'direct', status: 'active', conversation_id: 'c1', members: [], host: 'host.test' } as any

beforeEach(() => {
  setActivePinia(createPinia())
  h.apps = [builtin, pkg]
  h.runtimes.length = 0
  h.errors.length = 0
  h.startSession.mockReset()
  h.remoteStart.mockReset()
  h.remoteTicket.mockReset()
})

describe('remoteProblem', () => {
  it('plays this instance\'s built-in of the host\'s version, or of any version the host\'s catalog does not name', () => {
    expect(remoteProblem(builtin, ticket())).toBeNull()
    expect(remoteProblem(builtin, ticket({ version: null }))).toBeNull()
    expect(remoteProblem(builtin, ticket({ version: '2.0.0' }))?.[0]).toBe('playTogether.errors.APP_VERSION_DIFFERS')
  })

  it('plays a package only with the host\'s entry SHA-256', () => {
    const app = { id: 'chess', name: 'Chess', builtin: false, version: '1.2.0', entrySha256: SHA }
    expect(remoteProblem(pkg, ticket(app))).toBeNull()
    expect(remoteProblem(pkg, ticket({ ...app, entrySha256: 'b'.repeat(64) }))?.[0]).toBe('playTogether.errors.APP_NOT_HERE')
    expect(remoteProblem(builtin, ticket(app))?.[0]).toBe('playTogether.errors.APP_NOT_HERE')
    expect(remoteProblem(undefined, ticket(app))?.[0]).toBe('playTogether.errors.APP_NOT_HERE')
  })

  it('says which side is older when the relay protocols differ', () => {
    expect(remoteProblem(builtin, ticket({}, [2]))?.[0]).toBe('playTogether.errors.SELF_OLDER')
    expect(remoteProblem(builtin, ticket({}, [0]))?.[0]).toBe('playTogether.errors.HOST_OLDER')
  })
})

describe('joining a session another instance hosts', () => {
  it('asks for a ticket and runs on the host\'s relay', async () => {
    h.remoteTicket.mockResolvedValue(ticket())
    const store = usePlayTogetherStore()
    expect(await store.join(remoteSession)).toBe(true)
    expect(h.remoteTicket).toHaveBeenCalledWith('s1')
    expect(h.runtimes[0].options.relayAuth).toEqual({ session: 's1', ticket: 'hat1.t' })
    expect(store.joined?.app.id).toBe('drawinphone')
  })

  it('does not join a version this instance does not run', async () => {
    h.remoteTicket.mockResolvedValue(ticket({ version: '9.9.9' }))
    const store = usePlayTogetherStore()
    expect(await store.join(remoteSession)).toBe(false)
    expect(h.runtimes).toEqual([])
    expect(h.errors[0][0]).toContain('APP_VERSION_DIFFERS')
  })

  it('does not ask the host for an app this instance does not offer', async () => {
    h.apps = [pkg]
    const store = usePlayTogetherStore()
    expect(await store.join(remoteSession)).toBe(false)
    expect(h.remoteTicket).not.toHaveBeenCalled()
    expect(h.errors[0][0]).toContain('APP_NOT_HERE')
  })

  it('shows the host\'s refusal', async () => {
    h.remoteTicket.mockRejectedValue(new ActivityError('HOST_UNSUPPORTED'))
    expect(await usePlayTogetherStore().join(remoteSession)).toBe(false)
    expect(h.errors[0][0]).toBe('playTogether.errors.HOST_UNSUPPORTED')
  })
})

describe('starting in a channel copy', () => {
  const copy = { kind: 'channel' as const, id: 'ch1', serverId: 'srv1', voice: false }

  it('starts on the server\'s host and joins with the ticket it answered', async () => {
    h.startSession.mockRejectedValue(new ActivityError('SERVER_NOT_LOCAL'))
    h.remoteStart.mockResolvedValue({ ...ticket(), session: { ...remoteSession, context: 'channel', conversation_id: null, channel_id: 'ch1', server_id: 'srv1' }, existing: false })
    const store = usePlayTogetherStore()
    expect(await store.start('drawinphone', copy)).toBe(true)
    expect(h.remoteStart).toHaveBeenCalledWith('ch1', 'drawinphone')
    expect(h.remoteTicket).not.toHaveBeenCalled()
    expect(h.runtimes[0].options.relayAuth).toEqual({ session: 's1', ticket: 'hat1.t' })
  })

  it('a conversation never starts elsewhere', async () => {
    h.startSession.mockRejectedValue(new ActivityError('NOT_FOUND'))
    expect(await usePlayTogetherStore().start('drawinphone', { kind: 'conversation', id: 'c1' })).toBe(false)
    expect(h.remoteStart).not.toHaveBeenCalled()
  })
})
