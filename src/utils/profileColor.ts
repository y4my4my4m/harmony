import { parseCssColor } from '@/utils/cssColor'

const COLOR_NOTATION = /^(#|rgba?\(|hsla?\()/i

/**
 * A profile colour as it may reach style: hex, rgb[a]() or hsl[a]() with numeric components;
 * null for anything else. A remote profile's colour (harmony:profileColor) is free text, and in
 * `background` a url() or image function loads a resource.
 */
export function profileColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const colour = value.trim()
  return COLOR_NOTATION.test(colour) && parseCssColor(colour) ? colour : null
}

const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/**
 * A role colour as it may reach style: #rgb, #rrggbb or #rrggbbaa, as server_role_color_checked
 * stores; null for anything else, which a role stored before that check may hold.
 */
export function roleColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const colour = value.trim()
  return HEX_COLOR.test(colour) ? colour : null
}

/**
 * A role colour (roleColor) at opacity `alpha`, two hex digits: #rrggbbAA. #rgb is expanded
 * first and an alpha already present is replaced; null when the colour is not one.
 */
export function roleColorWithAlpha(value: unknown, alpha: string): string | null {
  const colour = roleColor(value)
  if (!colour) return null
  const digits = colour.slice(1)
  const rgb = digits.length === 3 ? [...digits].map((d) => d + d).join('') : digits.slice(0, 6)
  return `#${rgb}${alpha}`
}
