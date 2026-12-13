import { afterEach, describe, expect, it, vi } from 'vitest'
import { Permission } from '@/services/RoleService'

const caps = vi.hoisted(() => ({ forums: true }))
vi.mock('@/services/instanceCapabilities', () => ({
  hasCapability: (name: string) => name !== 'forum-channels' || caps.forums,
}))

import { CATEGORY_PERMISSION_GROUPS, categoryPermissionGroups, channelPermissionGroups } from '@/services/channelPermissionGroups'

afterEach(() => { caps.forums = true })

const keys = (groups: ReturnType<typeof channelPermissionGroups>) => groups.flatMap(g => g.permissions.map(p => p.key))

describe('channelPermissionGroups', () => {
  it('a voice channel adds the voice group and drops Manage Webhooks', () => {
    const text = keys(channelPermissionGroups(0))
    const voice = keys(channelPermissionGroups(1))
    expect(text).toContain(Permission.MANAGE_WEBHOOKS)
    expect(text).not.toContain(Permission.CONNECT)
    expect(voice).not.toContain(Permission.MANAGE_WEBHOOKS)
    expect(voice).toContain(Permission.CONNECT)
    expect(channelPermissionGroups(1).map(g => g.id)).toEqual(['general', 'messages', 'threads', 'voice'])
  })

  it('a forum offers a text channel\'s groups, Manage Webhooks and Manage Threads included', () => {
    const forum = keys(channelPermissionGroups(15))
    expect(forum).toEqual(keys(channelPermissionGroups(0)))
    expect(forum).toContain(Permission.MANAGE_WEBHOOKS)
    expect(forum).toContain(Permission.MANAGE_THREADS)
  })

  it('an instance before 1.9.10 is offered no Manage Threads, for a channel or a category', () => {
    caps.forums = false
    for (const type of [0, 1, 15]) expect(keys(channelPermissionGroups(type))).not.toContain(Permission.MANAGE_THREADS)
    expect(keys(categoryPermissionGroups())).not.toContain(Permission.MANAGE_THREADS)
    expect(keys(channelPermissionGroups(0))).toContain(Permission.CREATE_PUBLIC_THREADS)
    caps.forums = true
    expect(keys(categoryPermissionGroups())).toContain(Permission.MANAGE_THREADS)
  })

  it('a category offers every permission of either channel type, once', () => {
    const category = keys(CATEGORY_PERMISSION_GROUPS)
    expect(new Set(category).size).toBe(category.length)
    expect([...category].sort()).toEqual([...new Set([...keys(channelPermissionGroups(0)), ...keys(channelPermissionGroups(1))])].sort())
  })
})
