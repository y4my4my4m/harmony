import { describe, expect, it } from 'vitest'
import { roleColor, roleColorWithAlpha } from '@/utils/profileColor'
import { ROLE_FALLBACK_COLOR, roleMentionColor, rolePillStyle } from '@/utils/roleMentions'

// server_roles.color reaches `background` and custom properties feeding it; url() and image
// functions there load a resource.
describe('roleColor', () => {
  it('keeps #rgb, #rrggbb and #rrggbbaa', () => {
    expect(roleColor('#abc')).toBe('#abc')
    expect(roleColor('#336699')).toBe('#336699')
    expect(roleColor('#A1B2C3D4')).toBe('#A1B2C3D4')
    expect(roleColor(' #99AAB5 ')).toBe('#99AAB5')
  })

  it('drops everything else', () => {
    for (const value of [
      'url(https://evil.example/p)',
      'url(https://evil.example/p) /*',
      '#fff url(https://evil.example/p)',
      'image-set("https://evil.example/p" 1x)',
      'red',
      'rgb(1, 2, 3)',
      '#abcd',
      '#12345',
      '',
      null,
      undefined,
      0x336699,
    ]) {
      expect(roleColor(value)).toBeNull()
    }
  })

  it('puts an alpha on #rgb, #rrggbb and #rrggbbaa alike', () => {
    expect(roleColorWithAlpha('#abc', '33')).toBe('#aabbcc33')
    expect(roleColorWithAlpha('#336699', '33')).toBe('#33669933')
    expect(roleColorWithAlpha('#11223344', '33')).toBe('#11223333')
    expect(roleColorWithAlpha(' #ABC ', '1a')).toBe('#AABBCC1a')
    expect(roleColorWithAlpha('url(https://evil.example/p)', '33')).toBeNull()
    expect(roleColorWithAlpha(null, '33')).toBeNull()
  })

  it('styles a role pill at alpha 0x1a for #rgb, #rrggbb and #rrggbbaa, and grey for another value', () => {
    expect(rolePillStyle('#abc')).toEqual({ color: '#abc', backgroundColor: '#aabbcc1a' })
    expect(rolePillStyle('#336699')).toEqual({ color: '#336699', backgroundColor: '#3366991a' })
    expect(rolePillStyle('#11223344')).toEqual({ color: '#11223344', backgroundColor: '#1122331a' })
    expect(rolePillStyle('url(https://evil.example/p) /*')).toEqual({ color: ROLE_FALLBACK_COLOR, backgroundColor: '#99AAB51a' })
    expect(rolePillStyle(null)).toEqual({ color: ROLE_FALLBACK_COLOR, backgroundColor: '#99AAB51a' })
  })

  it('gives role pills the fallback grey for a non-hex colour', () => {
    expect(roleMentionColor('url(https://evil.example/p) /*')).toBe(ROLE_FALLBACK_COLOR)
    expect(roleMentionColor('#336699')).toBe('#336699')
    expect(roleMentionColor(null)).toBe(ROLE_FALLBACK_COLOR)
  })
})
