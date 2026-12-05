import { useServerRolesStore } from '@/stores/useServerRoles'
import { DEFAULT_USER_COLOR, useUserData } from '@/composables/useUserData'

/**
 * Colour of a person's name: their highest coloured role in `serverId`, else their profile
 * colour, else the default text colour. `serverId` null or absent (a DM, a profile, the
 * instance at large) gives the profile colour. Reads in a computed or render are reactive:
 * role rows load on first read (useServerRoles ensureServerLoaded, getUserRoles).
 *
 * The stores open on the first call: a name drawn without colour (DisplayName without
 * `colored`) needs neither Pinia nor the user data service.
 */
export function useNameColor() {
  let deps: { roles: ReturnType<typeof useServerRolesStore>; getUserColor: ReturnType<typeof useUserData>['getUserColor'] } | null = null

  function nameColor(userId: string | null | undefined, serverId?: string | null): string {
    if (!userId) return DEFAULT_USER_COLOR
    deps ??= { roles: useServerRolesStore(), getUserColor: useUserData().getUserColor }
    if (serverId) {
      void deps.roles.ensureServerLoaded(serverId)
      const roleColor = deps.roles.getUserRoleColor(serverId, userId)
      if (roleColor) return roleColor
    }
    return deps.getUserColor(userId).value
  }

  return { nameColor }
}
