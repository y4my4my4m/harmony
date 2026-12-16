/**
 * RoleManagement.vue saves a role's colour only when the picker changed it. A stored colour
 * roleColor refuses (CSS names and rgb() from the free-text editor of 1.1-1.2, bot REST) draws as
 * the default #99AAB5 in the editor and survives a save of any other field; a picked colour is
 * sent. The picker is the real one: its hex field left without a change picks nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { supabase } from '@/supabase'

const { state, roleServiceMock } = vi.hoisted(() => ({
  state: { roles: [] as any[] },
  roleServiceMock: {
    getServerRoles: vi.fn(),
    getUserPermissions: vi.fn(),
    getUserRoles: vi.fn(),
    getRoleMembers: vi.fn(),
    reorderRoles: vi.fn(),
    updateRole: vi.fn(),
    createRole: vi.fn(),
    deleteRole: vi.fn(),
    removeRole: vi.fn(),
    assignRole: vi.fn(),
  },
}))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('vue-toastification', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/services/RoleService', () => ({ roleService: roleServiceMock }))
vi.mock('@/services/bridgedChannelUsersService', () => ({
  fetchBridgedServerUsers: vi.fn().mockResolvedValue({ users: [] }),
}))
vi.mock('@/stores/useProfile', () => ({
  useProfileStore: () => ({ get profile() { return { id: 'u-owner', is_admin: false } } }),
}))
vi.mock('@/composables/useConfirmDialog', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }))
vi.mock('@/composables/useAnnouncer', () => ({
  useAnnouncer: () => ({ polite: vi.fn(), assertive: vi.fn(), announce: vi.fn() }),
}))

async function stub(name: string) {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name,
      props: ['src', 'alt', 'size', 'userId', 'fallback', 'title', 'icon', 'color', 'label', 'modelValue', 'labelledby', 'describedby', 'disabled'],
      emits: ['update:color', 'change'],
      render() { return h('span', { class: name }, this.fallback ?? '') },
    }),
  }
}
vi.mock('@/components/common/Avatar.vue', () => stub('Avatar'))
vi.mock('@/components/DisplayName.vue', () => stub('DisplayName'))
vi.mock('@/components/common/EmptyState.vue', () => stub('EmptyState'))
vi.mock('@/components/common/ToggleSwitch.vue', () => stub('ToggleSwitch'))
vi.mock('@/components/common/Icon.vue', () => stub('Icon'))
vi.mock('vuedraggable', async () => {
  const { defineComponent, h, cloneVNode } = await import('vue')
  return {
    default: defineComponent({
      name: 'draggable',
      inheritAttrs: false,
      props: { modelValue: { type: Array, default: () => [] }, itemKey: String, tag: { type: String, default: 'div' } },
      setup(props, { slots, attrs }) {
        return () => h(
          props.tag,
          { class: attrs.class },
          (props.modelValue as any[]).flatMap(element =>
            (slots.item?.({ element }) ?? []).map(vnode => cloneVNode(vnode, { key: element[props.itemKey!] }))),
        )
      },
    }),
  }
})

const { default: RoleManagement } = await import('../RoleManagement.vue')

enableAutoUnmount(afterEach)

const role = (id: string, name: string, position: number, color: string | null, extra: Record<string, unknown> = {}) => ({
  id, name, position, server_id: 's1', color, hoist: false, mentionable: false, permissions: {}, member_count: 0, ...extra,
})

function chain(table: string) {
  if (table === 'servers') {
    return { select: () => ({ eq: () => ({ single: async () => ({ data: { owner: 'u-owner' }, error: null }) }) }) }
  }
  return { select: () => ({ eq: async () => ({ data: [], error: null }) }) }
}

async function mountRoles() {
  const wrapper = mount(RoleManagement, { props: { serverId: 's1' }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

type W = Awaited<ReturnType<typeof mountRoles>>
const pill = (w: W, name: string) => w.findAll('.role-pill').find(p => p.find('.role-pill-name').text() === name)!

async function renameAndSave(w: W, from: string, to: string) {
  await pill(w, from).trigger('click')
  await flushPromises()
  await w.find('.role-editor input[type="text"]').setValue(to)
  await w.find('.editor-footer .save-btn').trigger('click')
  await flushPromises()
}

beforeEach(() => {
  document.body.innerHTML = ''
  state.roles = [
    role('r-css', 'Reds', 4, 'red'),
    role('r-rgb', 'Rgbs', 3, 'rgb(255, 0, 0)'),
    role('r-hex', 'Hexes', 2, '#ff0000'),
    role('r-none', 'Plain', 1, null),
    role('r-alpha', 'Alphas', 1, '#ff000080'),
    role('r-upper', 'Uppers', 1, '#1ABC9C'),
    role('r-everyone', '@everyone', 0, null, { is_default: true }),
  ]
  vi.mocked(supabase.from).mockImplementation(chain as any)
  roleServiceMock.getServerRoles.mockImplementation(async () => state.roles.map(r => ({ ...r })))
  roleServiceMock.getUserPermissions.mockResolvedValue({})
  roleServiceMock.getUserRoles.mockResolvedValue([])
  roleServiceMock.getRoleMembers.mockResolvedValue([])
  roleServiceMock.updateRole.mockReset()
  roleServiceMock.updateRole.mockImplementation(async (id: string, patch: Record<string, unknown>) => ({
    ...state.roles.find(r => r.id === id), ...patch,
  }))
})

describe('RoleManagement role colour on save', () => {
  it.each([
    ['Reds', 'r-css'],
    ['Rgbs', 'r-rgb'],
    ['Hexes', 'r-hex'],
    ['Plain', 'r-none'],
  ])('renaming %s sends no colour', async (name, id) => {
    const w = await mountRoles()
    await renameAndSave(w, name, `${name} renamed`)
    expect(roleServiceMock.updateRole).toHaveBeenCalledTimes(1)
    const [savedId, patch] = roleServiceMock.updateRole.mock.calls[0]
    expect(savedId).toBe(id)
    expect(patch).toMatchObject({ name: `${name} renamed` })
    expect(patch).not.toHaveProperty('color')
  })

  it.each([
    ['Hexes', '#ff0000'],
    ['Plain', '#99aab5'],
    ['Alphas', '#ff0000'],
    ['Uppers', '#1abc9c'],
  ])('leaving the hex field of %s leaves the role clean, and a rename sends no colour', async (name, shown) => {
    state.roles.unshift(role('r-blue', 'Blues', 5, '#0000ff'))
    const w = await mountRoles()
    await pill(w, 'Blues').trigger('click')
    await flushPromises()
    await pill(w, name).trigger('click')
    await flushPromises()
    const hex = w.find('[data-testid="color-hex"]')
    expect((hex.element as HTMLInputElement).value).toBe(shown)
    await hex.trigger('blur')
    await flushPromises()
    expect(w.emitted('dirty-change')).toEqual([[false]])
    await renameAndSave(w, name, `${name} renamed`)
    expect(roleServiceMock.updateRole).toHaveBeenCalledTimes(1)
    expect(roleServiceMock.updateRole.mock.calls[0][1]).not.toHaveProperty('color')
  })

  it('a role picked back to its stored colour in another case is clean', async () => {
    const w = await mountRoles()
    await pill(w, 'Uppers').trigger('click')
    await flushPromises()
    const hex = w.find('[data-testid="color-hex"]')
    for (const color of ['#00ff00', '#1abc9c']) {
      await hex.setValue(color)
      await hex.trigger('blur')
      await flushPromises()
    }
    expect(w.emitted('dirty-change')).toEqual([[false], [true], [false]])
  })

  it('sends a colour picked for a role whose stored colour the editor shows as the default', async () => {
    const w = await mountRoles()
    await pill(w, 'Reds').trigger('click')
    await flushPromises()
    const picker = w.findComponent({ name: 'ColorPicker' })
    expect(picker.props('color')).toBe('#99AAB5')
    picker.vm.$emit('update:color', '#00ff00')
    await flushPromises()
    await w.find('.editor-footer .save-btn').trigger('click')
    await flushPromises()
    expect(roleServiceMock.updateRole).toHaveBeenCalledTimes(1)
    expect(roleServiceMock.updateRole.mock.calls[0][1]).toMatchObject({ name: 'Reds', color: '#00ff00' })
  })
})
