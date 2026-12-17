/**
 * Thread moderation by instance: with 'forum-channels' MANAGE_THREADS decides it and
 * MANAGE_CHANNELS alone moderates nothing; an instance before 1.9.10 returns no MANAGE_THREADS
 * and MANAGE_CHANNELS moderates its threads, as its own policies do.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick } from 'vue'

const getUserPermissions = vi.hoisted(() => vi.fn())
const instance = vi.hoisted(() => ({ forums: true }))

vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'forum-channels' || instance.forums,
}))
vi.mock('@/services/RoleService', () => ({
  Permission: {
    ADMINISTRATOR: 'ADMINISTRATOR',
    MANAGE_CHANNELS: 'MANAGE_CHANNELS',
    MANAGE_MESSAGES: 'MANAGE_MESSAGES',
    PIN_MESSAGES: 'PIN_MESSAGES',
    CREATE_PUBLIC_THREADS: 'CREATE_PUBLIC_THREADS',
    EMBED_LINKS: 'EMBED_LINKS',
    MENTION_EVERYONE: 'MENTION_EVERYONE',
    MANAGE_THREADS: 'MANAGE_THREADS',
    SEND_MESSAGES: 'SEND_MESSAGES',
  },
  roleService: { getUserPermissions },
}))
vi.mock('@/stores/useProfile', () => ({ useProfileStore: () => ({ profile: { id: 'me' }, profileId: 'me' }) }))
vi.mock('@/stores/useServerChannel', () => ({
  useServerChannelStore: () => ({ channels: [{ id: 'text', server_id: 's1', type: 0 }], currentServerId: 's1' }),
}))

import { threadModerationPermission } from '../useChannelMessagePermissions'
import { useThreadModeration } from '../useThreadModeration'

const flush = async () => {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

async function flagsFor(permissions: Record<string, boolean>) {
  getUserPermissions.mockResolvedValue(permissions)
  const scope = effectScope()
  const flags = scope.run(() => useThreadModeration(() => ({ channel_id: 'text', created_by: 'other', locked: true })))!
  await flush()
  const read = {
    rename: flags.canRename.value,
    close: flags.canClose.value,
    lock: flags.canLock.value,
    delete: flags.canDelete.value,
  }
  scope.stop()
  return read
}

const ALL = { rename: true, close: true, lock: true, delete: true }
const NONE = { rename: false, close: false, lock: false, delete: false }

beforeEach(() => {
  getUserPermissions.mockReset()
  instance.forums = true
})

describe('useThreadModeration by instance', () => {
  it('an instance with forums: MANAGE_THREADS moderates, MANAGE_CHANNELS alone does not', async () => {
    expect(await flagsFor({ MANAGE_THREADS: true })).toEqual(ALL)
    expect(await flagsFor({ MANAGE_CHANNELS: true, MANAGE_THREADS: false })).toEqual(NONE)
  })

  it('an instance before 1.9.10: MANAGE_CHANNELS moderates another member\'s locked thread', async () => {
    instance.forums = false
    expect(await flagsFor({ MANAGE_CHANNELS: true })).toEqual(ALL)
    expect(await flagsFor({ MANAGE_CHANNELS: false })).toEqual(NONE)
  })

  it('an instance before 1.9.10: ADMINISTRATOR moderates', async () => {
    instance.forums = false
    expect(await flagsFor({ ADMINISTRATOR: true })).toEqual(ALL)
  })

  it('names the permission that moderates threads on each', () => {
    expect(threadModerationPermission()).toBe('MANAGE_THREADS')
    instance.forums = false
    expect(threadModerationPermission()).toBe('MANAGE_CHANNELS')
  })
})
