/**
 * The quoted post's author in a post preview is drawn by DisplayName, as the post's own author
 * is: custom and unicode emoji in the name are drawn, not printed as text.
 */
import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { EmbedPayload } from '@/types'

vi.mock('@/composables/useLightbox', () => ({ openLightbox: vi.fn(), useLightbox: () => ({ open: vi.fn() }) }))
vi.mock('@/components/DisplayName.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'DisplayName',
      props: { fallback: String },
      setup: (props) => () => h('span', { class: 'display-name-stub' }, `drawn:${props.fallback}`),
    }),
  }
})

const SocialPostEmbed = (await import('../SocialPostEmbed.vue')).default

function quoting(author: { name?: string; handle?: string }): EmbedPayload {
  return {
    cacheKey: 'x:https://x.com/NASA/status/1',
    url: 'https://x.com/NASA/status/1',
    normalizedUrl: 'https://x.com/NASA/status/1',
    provider: 'x',
    title: 'NASA (@NASA)',
    siteName: 'X (Twitter)',
    social: {
      platform: 'x',
      url: 'https://x.com/NASA/status/1',
      author: { name: 'NASA', handle: '@NASA' },
      text: 'look at this',
      publishedAt: '2026-10-20T15:02:42.000Z',
      quote: { url: 'https://x.com/esa/status/2', author, text: 'the quoted words', publishedAt: '2026-10-19T00:00:00.000Z' },
    },
    fetchedAt: '2026-10-22T00:00:00Z',
    expiresAt: '2026-10-22T06:00:00Z',
  } as EmbedPayload
}

const quoteName = (author: { name?: string; handle?: string }) =>
  mount(SocialPostEmbed, { props: { payload: quoting(author) } }).get('[data-testid="social-embed-quote"] .social-embed__name')

describe('SocialPostEmbed quoted author', () => {
  it('draws the name through DisplayName, inside the link to the quoted post', () => {
    const name = quoteName({ name: 'ESA :rocket:', handle: '@esa' })
    expect(name.attributes('href')).toBe('https://x.com/esa/status/2')
    expect(name.findAll('.display-name-stub')).toHaveLength(1)
    expect(name.text()).toBe('drawn:ESA :rocket:')
  })

  it('draws the handle when the quoted author has no name', () => {
    expect(quoteName({ handle: '@esa' }).text()).toBe('drawn:@esa')
  })
})
