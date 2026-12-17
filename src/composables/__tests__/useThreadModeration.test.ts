/**
 * Who may manage a thread: MANAGE_THREADS in its channel does everything; the author renames,
 * closes and reopens it while unlocked, and deletes it while unlocked and holding no one else's
 * message; locking and pinning are MANAGE_THREADS only, pinning in a forum alone
 * (guard_thread_client_write, threads policies, set_forum_post_pinned).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

const getUserPermissions = vi.hoisted(() => vi.fn())
const channels = vi.hoisted(() => [
  { id: 'text', server_id: 's1', type: 0 },
  { id: 'forum', server_id: 's1', type: 15 },
])

vi.mock('@/services/RoleService', () => ({
  Permission: {
    ADMINISTRATOR: 'ADMINISTRATOR',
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
  useServerChannelStore: () => ({ channels, currentServerId: 's1' }),
}))

import { useThreadModeration } from '../useThreadModeration'

const flush = async () => {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

function run(
  thread: { channel_id: string; created_by: string; locked: boolean },
  held: Array<{ user_id: string | null; is_system?: boolean }> = [],
) {
  const scope = effectScope()
  const shown = ref(thread)
  const messages = ref(held)
  const flags = scope.run(() => useThreadModeration(() => shown.value, messages))!
  return { flags, shown, messages, stop: () => scope.stop() }
}

beforeEach(() => {
  getUserPermissions.mockReset()
})

describe('useThreadModeration', () => {
  it('the author renames, closes and deletes an unlocked thread, and neither locks nor pins it', async () => {
    getUserPermissions.mockResolvedValue({ MANAGE_THREADS: false })
    const { flags, stop } = run({ channel_id: 'forum', created_by: 'me', locked: false })
    await flush()
    expect(flags.canRename.value).toBe(true)
    expect(flags.canClose.value).toBe(true)
    expect(flags.canDelete.value).toBe(true)
    expect(flags.canEditTags.value).toBe(true)
    expect(flags.canLock.value).toBe(false)
    expect(flags.canPin.value).toBe(false)
    stop()
  })

  it('a locked thread is out of the author\'s reach', async () => {
    getUserPermissions.mockResolvedValue({ MANAGE_THREADS: false })
    const { flags, stop } = run({ channel_id: 'forum', created_by: 'me', locked: true })
    await flush()
    expect(flags.canRename.value).toBe(false)
    expect(flags.canClose.value).toBe(false)
    expect(flags.canEditTags.value).toBe(false)
    expect(flags.canDelete.value).toBe(false)
    stop()
  })

  it('the author deletes a thread of their own messages only', async () => {
    getUserPermissions.mockResolvedValue({ MANAGE_THREADS: false })
    const { flags, messages, stop } = run({ channel_id: 'text', created_by: 'me', locked: false }, [
      { user_id: 'me' },
      { user_id: null, is_system: true },
    ])
    await flush()
    expect(flags.canDelete.value).toBe(true)
    messages.value = [...messages.value, { user_id: 'other' }]
    await flush()
    expect(flags.canDelete.value).toBe(false)
    expect(flags.canRename.value).toBe(true)
    messages.value = [{ user_id: 'me' }, { user_id: null }]
    await flush()
    expect(flags.canDelete.value).toBe(false)
    stop()
  })

  it('MANAGE_THREADS deletes a thread with others\' replies', async () => {
    getUserPermissions.mockResolvedValue({ MANAGE_THREADS: true })
    const { flags, stop } = run({ channel_id: 'text', created_by: 'other', locked: false }, [{ user_id: 'third' }])
    await flush()
    expect(flags.canDelete.value).toBe(true)
    stop()
  })

  it('another member\'s thread is out of reach without MANAGE_THREADS', async () => {
    getUserPermissions.mockResolvedValue({ MANAGE_THREADS: false })
    const { flags, stop } = run({ channel_id: 'text', created_by: 'other', locked: false })
    await flush()
    expect(flags.canModerate.value).toBe(false)
    stop()
  })

  it('MANAGE_THREADS does everything, and pins only in a forum', async () => {
    getUserPermissions.mockResolvedValue({ MANAGE_THREADS: true })
    const forum = run({ channel_id: 'forum', created_by: 'other', locked: true })
    const text = run({ channel_id: 'text', created_by: 'other', locked: true })
    await flush()
    for (const flags of [forum.flags, text.flags]) {
      expect(flags.canRename.value).toBe(true)
      expect(flags.canClose.value).toBe(true)
      expect(flags.canLock.value).toBe(true)
      expect(flags.canDelete.value).toBe(true)
    }
    expect(forum.flags.canPin.value).toBe(true)
    expect(text.flags.canPin.value).toBe(false)
    expect(getUserPermissions).toHaveBeenCalledWith('me', 's1', 'forum')
    forum.stop()
    text.stop()
  })
})
