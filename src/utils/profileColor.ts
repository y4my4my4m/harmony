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
