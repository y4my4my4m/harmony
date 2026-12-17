import { describe, expect, it } from 'vitest'
import { profileColor } from '@/utils/profileColor'

describe('profileColor', () => {
  it.each(['#0EA5E9', '#fff', '#12ab34cc', 'rgb(1, 2, 3)', 'rgba(1 2 3 / 50%)', 'hsl(200 80% 50%)', ' hsla(200, 80%, 50%, 0.5) '])(
    'accepts %s', (value) => {
      expect(profileColor(value)).toBe(value.trim())
    })

  it.each([
    'url(https://attacker.example/p.png)',
    'URL(x)',
    'image-set("a.png" 1x)',
    'var(--harmony-primary)',
    'red',
    '#fff url(x)',
    'rgb(1 2 3) url(x)',
    'rgb(1, 2, url(x))',
    'oklch(0.7 0.1 200)',
    'linear-gradient(red, blue)',
    '0EA5E9',
    '',
    null,
    42,
  ])('refuses %s', (value) => {
    expect(profileColor(value)).toBeNull()
  })
})
