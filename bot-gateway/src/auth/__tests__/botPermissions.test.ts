import { describe, it, expect, vi } from 'vitest'

vi.mock('../../config/supabase.js', () => ({ supabase: {}, config: {} }))

import {
  ADMINISTRATOR,
  ALL_BITS,
  VIEW_CHANNEL,
  botCanReadChannel,
  botCanSeeChannel,
  botCanWriteChannel,
  botChannelMask,
  botManagesChannel,
  botManagesThreads,
  grantableRoleBits,
  installMask,
  isAdminRole,
  overrideGrants,
  parseMask,
  permissionMask,
  rolePositionCap,
} from '../botPermissions.js'

const CHANNEL = '00000000-0000-0000-0000-0000000000c1'
const OTHER_CHANNEL = '00000000-0000-0000-0000-0000000000c2'

// create_default_server_role(): @everyone's default mask.
const EVERYONE_DEFAULT = 3343872258n

const READER = { read_messages: true, send_messages: true }
const open = { permissions: EVERYONE_DEFAULT, allow: 0n, deny: 0n }

describe('installMask', () => {
  it('maps install flags onto role-permission bits', () => {
    expect(installMask({ read_messages: true, manage_channels: true, manage_roles: true })).toBe(
      permissionMask('VIEW_CHANNEL', 'READ_MESSAGE_HISTORY', 'MANAGE_CHANNELS', 'MANAGE_THREADS', 'MANAGE_ROLES'),
    )
  })

  it('gives send_messages the thread bits Discord\'s @everyone holds by default', () => {
    expect(installMask({ send_messages: true })).toBe(permissionMask('SEND_MESSAGES', 'SEND_MESSAGES_IN_THREADS', 'CREATE_PUBLIC_THREADS'))
  })

  it('reads absent or non-true flags as not granted', () => {
    expect(installMask({ kick_members: false, ban_members: null, manage_roles: 'true' })).toBe(0n)
  })
})

describe('parseMask', () => {
  it('accepts decimal strings, safe integers and bigints in the signed 64-bit range', () => {
    expect(parseMask('4096')).toBe(4096n)
    expect(parseMask(4096)).toBe(4096n)
    expect(parseMask(-1n)).toBe(-1n)
    expect(parseMask('9223372036854775807')).toBe(9223372036854775807n)
  })

  it('rejects what a bigint column cannot hold or a JSON number cannot carry exactly', () => {
    expect(parseMask('9223372036854775808')).toBeNull()
    expect(parseMask(2 ** 60)).toBeNull()
    expect(parseMask('0x10')).toBeNull()
    expect(parseMask(1.5)).toBeNull()
    expect(parseMask(undefined)).toBeNull()
  })
})

describe('channel visibility', () => {
  it('follows a VIEW_CHANNEL deny on @everyone', () => {
    const hidden = { ...open, deny: VIEW_CHANNEL }
    expect(botCanReadChannel(READER, open, CHANNEL)).toBe(true)
    expect(botCanReadChannel(READER, hidden, CHANNEL)).toBe(false)
  })

  it('lets an @everyone allow win over its own deny, as get_user_permissions() does', () => {
    expect(botCanReadChannel(READER, { ...open, allow: VIEW_CHANNEL, deny: VIEW_CHANNEL }, CHANNEL)).toBe(true)
  })

  it('reads read_messages as the install\'s VIEW_CHANNEL where @everyone lacks it', () => {
    expect(botCanReadChannel(READER, { permissions: 0n, allow: 0n, deny: 0n }, CHANNEL)).toBe(true)
  })

  it('ignores overrides when @everyone holds ADMINISTRATOR', () => {
    const layer = { permissions: ADMINISTRATOR, allow: 0n, deny: VIEW_CHANNEL }
    expect(botChannelMask(READER, layer, CHANNEL)).toBe(ALL_BITS)
  })

  it('requires read_messages', () => {
    expect(botCanReadChannel({ read_messages: false }, open, CHANNEL)).toBe(false)
  })

  it('restricts to allowed_channel_ids when the column is set, empty included', () => {
    expect(botCanReadChannel({ ...READER, allowed_channel_ids: null }, open, CHANNEL)).toBe(true)
    expect(botCanReadChannel({ ...READER, allowed_channel_ids: [CHANNEL] }, open, CHANNEL)).toBe(true)
    expect(botCanReadChannel({ ...READER, allowed_channel_ids: [OTHER_CHANNEL] }, open, CHANNEL)).toBe(false)
    expect(botCanReadChannel({ ...READER, allowed_channel_ids: [] }, open, CHANNEL)).toBe(false)
  })
})

describe('allowed_channel_ids grant', () => {
  const hidden = { ...open, deny: VIEW_CHANNEL }

  it('shows a listed channel whatever @everyone\'s override denies', () => {
    expect(botCanSeeChannel({ allowed_channel_ids: [CHANNEL] }, hidden, CHANNEL)).toBe(true)
    expect(botCanReadChannel({ ...READER, allowed_channel_ids: [CHANNEL] }, hidden, CHANNEL)).toBe(true)
  })

  it('matches a channel id in any case', () => {
    expect(botCanSeeChannel({ allowed_channel_ids: [CHANNEL] }, hidden, CHANNEL.toUpperCase())).toBe(true)
  })

  it('shows nothing a NULL list leaves hidden', () => {
    expect(botCanSeeChannel({ ...READER, allowed_channel_ids: null }, hidden, CHANNEL)).toBe(false)
  })

  it('adds nothing to the mask that bounds override writes', () => {
    expect(botChannelMask({ ...READER, allowed_channel_ids: [CHANNEL] }, hidden, CHANNEL) & VIEW_CHANNEL).toBe(0n)
  })
})

describe('botCanWriteChannel', () => {
  const hidden = { ...open, deny: VIEW_CHANNEL }

  it('requires the flag and visibility', () => {
    expect(botCanWriteChannel(READER, open, CHANNEL, 'send_messages')).toBe(true)
    expect(botCanWriteChannel(READER, hidden, CHANNEL, 'send_messages')).toBe(false)
    expect(botCanWriteChannel(READER, open, CHANNEL, 'add_reactions')).toBe(false)
    expect(botCanWriteChannel({ ...READER, allowed_channel_ids: [CHANNEL] }, hidden, CHANNEL, 'send_messages')).toBe(true)
  })

  it('does not require read_messages', () => {
    expect(botCanWriteChannel({ send_messages: true }, open, CHANNEL, 'send_messages')).toBe(true)
  })

  it('follows @everyone\'s deny of the flag\'s bit unless the channel is listed', () => {
    const readOnly = { ...open, deny: permissionMask('SEND_MESSAGES', 'ADD_REACTIONS') }
    const reacting = { ...READER, add_reactions: true }
    expect(botCanWriteChannel(reacting, readOnly, CHANNEL, 'send_messages')).toBe(false)
    expect(botCanWriteChannel(reacting, readOnly, CHANNEL, 'add_reactions')).toBe(false)
    expect(botCanWriteChannel({ ...reacting, allowed_channel_ids: [CHANNEL] }, readOnly, CHANNEL, 'send_messages')).toBe(true)
    expect(botCanWriteChannel({ ...reacting, allowed_channel_ids: [CHANNEL] }, readOnly, CHANNEL, 'add_reactions')).toBe(true)
  })

  it('lets an @everyone allow restore the bit, and never grants a flag the install lacks', () => {
    const reopened = { ...open, deny: permissionMask('SEND_MESSAGES'), allow: permissionMask('SEND_MESSAGES') }
    expect(botCanWriteChannel(READER, reopened, CHANNEL, 'send_messages')).toBe(true)
    expect(botCanWriteChannel({ read_messages: true, allowed_channel_ids: [CHANNEL] }, open, CHANNEL, 'send_messages')).toBe(false)
  })

  it('checks the bit a message needs where it goes in place of the flag\'s own', () => {
    const IN_THREADS = permissionMask('SEND_MESSAGES_IN_THREADS')
    const threadsDenied = { ...open, permissions: 0n, deny: IN_THREADS }
    expect(botCanWriteChannel(READER, open, CHANNEL, 'send_messages', IN_THREADS)).toBe(true)
    expect(botCanWriteChannel(READER, threadsDenied, CHANNEL, 'send_messages', IN_THREADS)).toBe(false)
    expect(botCanWriteChannel(READER, threadsDenied, CHANNEL, 'send_messages')).toBe(true)
    expect(botCanWriteChannel({ ...READER, allowed_channel_ids: [CHANNEL] }, threadsDenied, CHANNEL, 'send_messages', IN_THREADS)).toBe(true)
    expect(botCanWriteChannel({ read_messages: true }, open, CHANNEL, 'send_messages', IN_THREADS)).toBe(false)
  })

  it('needs visibility alone without a flag', () => {
    expect(botCanWriteChannel({}, open, CHANNEL, null)).toBe(true)
    expect(botCanWriteChannel({}, hidden, CHANNEL, null)).toBe(false)
    expect(botCanWriteChannel({ allowed_channel_ids: [OTHER_CHANNEL] }, open, CHANNEL, null)).toBe(false)
  })
})

describe('botManagesThreads', () => {
  const MANAGE_THREADS = permissionMask('MANAGE_THREADS')
  const manager = { ...READER, manage_channels: true }

  it('holds for an install with manage_channels, and for any bot where @everyone holds the bit', () => {
    expect(botManagesThreads(manager, open, CHANNEL)).toBe(true)
    expect(botManagesThreads(READER, open, CHANNEL)).toBe(false)
    expect(botManagesThreads(READER, { ...open, allow: MANAGE_THREADS }, CHANNEL)).toBe(true)
    expect(botManagesThreads(READER, { ...open, permissions: EVERYONE_DEFAULT | MANAGE_THREADS }, CHANNEL)).toBe(true)
  })

  it('follows @everyone\'s deny of the bit unless the channel is listed', () => {
    const denied = { ...open, deny: MANAGE_THREADS }
    expect(botManagesThreads(manager, denied, CHANNEL)).toBe(false)
    expect(botManagesThreads({ ...manager, allowed_channel_ids: [CHANNEL] }, denied, CHANNEL)).toBe(true)
    expect(botManagesThreads({ ...READER, allowed_channel_ids: [CHANNEL] }, denied, CHANNEL)).toBe(false)
  })

  it('needs the channel visible', () => {
    expect(botManagesThreads(manager, { ...open, deny: VIEW_CHANNEL }, CHANNEL)).toBe(false)
    expect(botManagesThreads({ ...manager, allowed_channel_ids: [OTHER_CHANNEL] }, open, CHANNEL)).toBe(false)
  })
})

describe('botManagesChannel', () => {
  const MANAGE_CHANNELS = permissionMask('MANAGE_CHANNELS')
  const manager = { ...READER, manage_channels: true }

  it('needs the manage_channels flag and the bit', () => {
    expect(botManagesChannel(manager, open, CHANNEL)).toBe(true)
    expect(botManagesChannel(READER, open, CHANNEL)).toBe(false)
    expect(botManagesChannel(READER, { ...open, allow: MANAGE_CHANNELS }, CHANNEL)).toBe(false)
    expect(botManagesChannel(manager, { ...open, deny: MANAGE_CHANNELS }, CHANNEL)).toBe(false)
  })

  it('holds in a listed channel whatever @everyone\'s override denies, and needs the channel visible', () => {
    expect(botManagesChannel({ ...manager, allowed_channel_ids: [CHANNEL] }, { ...open, deny: MANAGE_CHANNELS | VIEW_CHANNEL }, CHANNEL)).toBe(true)
    expect(botManagesChannel(manager, { ...open, deny: VIEW_CHANNEL }, CHANNEL)).toBe(false)
    expect(botManagesChannel({ ...manager, allowed_channel_ids: [OTHER_CHANNEL] }, open, CHANNEL)).toBe(false)
  })
})

describe('grantableRoleBits', () => {
  it('is the install bits and @everyone\'s, never ADMINISTRATOR', () => {
    const bits = grantableRoleBits({ manage_roles: true }, EVERYONE_DEFAULT | ADMINISTRATOR)
    expect(bits & ADMINISTRATOR).toBe(0n)
    expect(bits & permissionMask('MANAGE_ROLES')).not.toBe(0n)
    expect(bits & permissionMask('CREATE_INVITE')).not.toBe(0n)
    expect(bits & permissionMask('KICK_MEMBERS')).toBe(0n)
    expect(bits & permissionMask('USE_SOUNDBOARD', 'USE_EXTERNAL_SOUNDS')).toBe(permissionMask('USE_SOUNDBOARD', 'USE_EXTERNAL_SOUNDS'))
  })
})

describe('permissionMask', () => {
  it('places USE_EXTERNAL_SOUNDS at bit 31, after USE_SOUNDBOARD', () => {
    expect(permissionMask('USE_SOUNDBOARD')).toBe(1n << 30n)
    expect(permissionMask('USE_EXTERNAL_SOUNDS')).toBe(1n << 31n)
  })
})

describe('rolePositionCap', () => {
  const roles = [
    { id: 'everyone', position: 0, permissions: Number(EVERYONE_DEFAULT), is_default: true },
    { id: 'member', position: 1, permissions: 4096 },
    { id: 'mod', position: 5, permissions: Number(permissionMask('KICK_MEMBERS')) },
    { id: 'root', position: 50, permissions: '1' },
    { id: 'admin', position: 999, permissions: 2199023255551, is_admin: true },
  ]

  it('is the lowest administrator role for an owner installer', () => {
    expect(rolePositionCap(roles, true, new Set())).toBe(50)
  })

  it('is the installer\'s highest role otherwise', () => {
    expect(rolePositionCap(roles, false, new Set(['member', 'mod']))).toBe(5)
  })

  it('is 0 for an installer without roles', () => {
    expect(rolePositionCap(roles, false, new Set())).toBe(0)
  })

  it('counts a role with an unreadable mask as an administrator role', () => {
    expect(isAdminRole({ id: 'x', permissions: 2 ** 60 })).toBe(true)
    expect(rolePositionCap([...roles, { id: 'x', position: 3, permissions: 2 ** 60 }], true, new Set())).toBe(3)
  })
})

describe('overrideGrants', () => {
  it('counts added allows and lifted denies, not removed allows or added denies', () => {
    const before = { allow: permissionMask('SEND_MESSAGES'), deny: VIEW_CHANNEL }
    expect(overrideGrants(before, { allow: 0n, deny: VIEW_CHANNEL })).toBe(0n)
    expect(overrideGrants(before, { allow: 0n, deny: 0n })).toBe(VIEW_CHANNEL)
    expect(overrideGrants(null, { allow: permissionMask('ATTACH_FILES'), deny: ALL_BITS })).toBe(
      permissionMask('ATTACH_FILES'),
    )
  })
})
