/**
 * A role or override write names the bits this client knows in the harmony-permission-bits
 * preference; keep_unnamed_permission_bits leaves the other bits of the stored mask. A write that
 * carries no mask sends no preference.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { supabase } from '@/supabase'
import { roleService, Permission, PERMISSION_BITS, NAMED_PERMISSION_BITS } from '@/services/RoleService'

const bit = (p: Permission) => BigInt(1) << BigInt(PERMISSION_BITS[p])
const PREFERENCE = 'harmony-permission-bits=8589934591'

interface Write { table: string; op: string; row: Record<string, unknown> | null; headers: Array<[string, string]> }
let writes: Write[]
let existing: Record<string, unknown> | null

function stubTables() {
  ;(supabase.from as unknown as ReturnType<typeof vi.fn>).mockImplementation((table: string) => {
    const write: Write = { table, op: 'select', row: null, headers: [] }
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'update' || prop === 'insert') {
          return (row: Record<string, unknown>) => { write.op = prop; write.row = row; writes.push(write); return chain }
        }
        if (prop === 'setHeader') return (name: string, value: string) => { write.headers.push([name, value]); return chain }
        if (prop === 'maybeSingle') return () => Promise.resolve({ data: existing, error: null })
        if (prop === 'single') {
          return () => Promise.resolve({ data: { id: 'r1', server_id: 's1', permissions: write.row?.permissions ?? 0 }, error: null })
        }
        if (prop === 'then') return (ok: any, bad: any) => Promise.resolve({ data: null, error: null }).then(ok, bad)
        return () => chain
      },
    })
    return chain
  })
}

beforeEach(() => {
  ;(supabase.from as unknown as ReturnType<typeof vi.fn>).mockReset()
  writes = []
  existing = null
  stubTables()
})

describe('named permission bits', () => {
  it('are bits 0 to 32, MANAGE_THREADS with them', () => {
    expect(NAMED_PERMISSION_BITS).toBe((BigInt(1) << BigInt(33)) - BigInt(1))
    expect(NAMED_PERMISSION_BITS & bit(Permission.MANAGE_THREADS)).toBe(bit(Permission.MANAGE_THREADS))
  })

  it('go with a role\'s permissions', async () => {
    await roleService.updateRole('r1', {
      name: 'Mods',
      permissions: { [Permission.MANAGE_CHANNELS]: true, [Permission.MANAGE_THREADS]: false } as Record<Permission, boolean>,
    })
    expect(writes).toHaveLength(1)
    expect(writes[0].row).toEqual({ name: 'Mods', permissions: Number(bit(Permission.MANAGE_CHANNELS)) })
    expect(writes[0].headers).toEqual([['Prefer', PREFERENCE]])
  })

  it('are left out of a role update without permissions', async () => {
    await roleService.updateRole('r1', { name: 'Mods' })
    expect(writes).toHaveLength(1)
    expect(writes[0].headers).toEqual([])
  })

  it('go with an override\'s allow and deny', async () => {
    existing = {
      id: 'o1',
      allow_permissions: (bit(Permission.MANAGE_CHANNELS) | bit(Permission.MANAGE_THREADS)).toString(),
      deny_permissions: '0',
    }
    const ok = await roleService.setChannelOverride('c1', 'role', 'r1',
      { [Permission.MANAGE_CHANNELS]: true }, {},
      [Permission.MANAGE_CHANNELS, Permission.MANAGE_THREADS])
    expect(ok).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0].op).toBe('update')
    expect(BigInt(writes[0].row!.allow_permissions as string)).toBe(bit(Permission.MANAGE_CHANNELS))
    expect(writes[0].headers).toEqual([['Prefer', PREFERENCE]])
  })

  it('go with a new override', async () => {
    const ok = await roleService.setChannelOverride('c1', 'role', 'r1',
      { [Permission.MANAGE_CHANNELS]: true }, {},
      [Permission.MANAGE_CHANNELS, Permission.MANAGE_THREADS])
    expect(ok).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0].op).toBe('insert')
    expect(writes[0].headers).toEqual([['Prefer', PREFERENCE]])
  })

  it('go with a new role', async () => {
    await roleService.createRole('s1', {
      name: 'Mods',
      permissions: { [Permission.MANAGE_CHANNELS]: true, [Permission.MANAGE_THREADS]: false } as Record<Permission, boolean>,
    })
    const insert = writes.find((w) => w.op === 'insert')
    expect(insert?.table).toBe('server_roles')
    expect(insert?.headers).toEqual([['Prefer', PREFERENCE]])
  })
})
