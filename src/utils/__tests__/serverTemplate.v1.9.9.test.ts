/**
 * A template exported on 1.9.10 opens in the 1.9.9 client's validator
 * (fixtures/serverTemplate.v1.9.9.ts), which names 32 permission bits: masks hold bits 0 to 31 and
 * the bits from 32 up travel in permissions_high, allow_high and deny_high, which it does not read.
 */
import { describe, it, expect, vi } from 'vitest'
import { parseServerTemplate } from './fixtures/serverTemplate.v1.9.9'

vi.mock('@/services/RoleService', () => {
  const names = [
    'ADMINISTRATOR', 'VIEW_CHANNEL', 'MANAGE_CHANNELS', 'MANAGE_ROLES',
    'MANAGE_EMOJIS', 'VIEW_AUDIT_LOG', 'MANAGE_WEBHOOKS', 'MANAGE_SERVER',
    'CREATE_INVITE', 'KICK_MEMBERS', 'BAN_MEMBERS', 'TIMEOUT_MEMBERS',
    'SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS', 'CREATE_PUBLIC_THREADS', 'CREATE_PRIVATE_THREADS',
    'EMBED_LINKS', 'ATTACH_FILES', 'ADD_REACTIONS', 'USE_EXTERNAL_EMOJIS',
    'MENTION_EVERYONE', 'MANAGE_MESSAGES', 'READ_MESSAGE_HISTORY', 'PIN_MESSAGES',
    'CONNECT', 'SPEAK', 'STREAM', 'MUTE_MEMBERS', 'DEAFEN_MEMBERS', 'MOVE_MEMBERS',
    'USE_SOUNDBOARD', 'USE_EXTERNAL_SOUNDS',
  ]
  return { PERMISSION_BITS: Object.fromEntries(names.map((name, bit) => [name, bit])) }
})

// export_server_template (20261203100003_forum_templates.sql) for a server whose Mods hold
// MANAGE_CHANNELS and MANAGE_THREADS and whose Leads hold MANAGE_CHANNELS alone.
const exported = (adminPermissions = '4294967295') => ({
  format: 'harmony.server-template',
  version: 1,
  exported_at: '2026-12-14T12:00:00Z',
  server: { name: 'Book Club', description: null, public: false, allow_cross_server_emojis: true, rules: [], category: null },
  roles: [
    { ref: 'r1', name: 'everyone', color: null, position: 0, permissions: '3343872258', permissions_high: '0', is_default: true, is_admin: false, mentionable: true, hoist: false, unicode_emoji: null },
    { ref: 'r2', name: 'Mods', color: '#00ff00', position: 1, permissions: '4', permissions_high: '4294967296', is_default: false, is_admin: false, mentionable: true, hoist: false, unicode_emoji: null },
    { ref: 'r3', name: 'Leads', color: null, position: 2, permissions: '4', permissions_high: '0', is_default: false, is_admin: false, mentionable: true, hoist: false, unicode_emoji: null },
    { ref: 'r4', name: 'Admin', color: null, position: 999, permissions: adminPermissions, permissions_high: '4294967296', is_default: false, is_admin: true, mentionable: true, hoist: false, unicode_emoji: null },
  ],
  categories: [],
  channels: [
    {
      ref: 'ch1', name: 'general', description: null, type: 0, order: 0, slowmode_seconds: 0, forum: null, category: null, private: false,
      overrides: [{ role: 'r2', allow: '4', deny: '0', allow_high: '4294967296', deny_high: '0' }],
    },
  ],
  settings: null,
  welcome: null,
  automod: null,
})

describe('1.9.9 client validator', () => {
  it('opens a 1.9.10 export', () => {
    const result = parseServerTemplate(JSON.stringify(exported()))
    expect(result.ok).toBe(true)
  })

  it('refuses a mask with bit 32, as exported before the split', () => {
    const result = parseServerTemplate(JSON.stringify(exported('8589934591')))
    expect(result.ok || result.error.code).toBe('invalid')
  })
})
