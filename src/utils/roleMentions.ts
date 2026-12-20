import { roleColor, roleColorWithAlpha } from '@/utils/profileColor'

/** Colour of a role pill or card whose role has none: the default role's grey. */
export const ROLE_FALLBACK_COLOR = '#99AAB5'

export function roleMentionColor(color: string | null | undefined): string {
  return roleColor(color) ?? ROLE_FALLBACK_COLOR
}

/** A role pill: its colour as text over the same colour at alpha 0x1a. */
export function rolePillStyle(color: string | null | undefined): { color: string; backgroundColor: string } {
  const shown = roleMentionColor(color)
  return { color: shown, backgroundColor: roleColorWithAlpha(shown, '1a') ?? 'transparent' }
}
