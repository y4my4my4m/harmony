/**
 * The reaction button of a forum post's card: the most used reaction of the first message with its
 * count, the forum's default without any, no button without either. It redraws when the reactions
 * change, a group written in place (syncOptimisticToReal) included.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick, shallowReactive } from 'vue'
import type { ReactionGroup } from '@/types'

const h = vi.hoisted(() => ({ groups: null as unknown as Map<string, any[]> }))

vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => `${key} ${JSON.stringify(params ?? {})}`, locale: { value: 'en' } }),
}))
vi.mock('@/stores/useForum', () => ({ useForumStore: () => ({ tagById: () => null }) }))
vi.mock('@/stores/useReactions', () => ({
  useReactionsStore: () => ({ countedReactions: (id?: string) => (id && h.groups.get(id)) || [] }),
}))
vi.mock('@/services/unifiedEmojiService', () => ({
  useUnifiedEmoji: () => ({ resolveEmoji: (e: string) => ({ shortcode: e, unicode: e, display: { type: 'native', content: e } }) }),
}))
vi.mock('@/components/common/Icon.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/common/PreviewRuns.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/DisplayName.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/components/forum/ForumTagChip.vue', () => ({ default: { template: '<span />' } }))

import ForumPostCard from '../ForumPostCard.vue'
import { reactionGroupOf } from '@/utils/reactionGroups'

const group = (emoji: string, count: number, mine = false) =>
  reactionGroupOf({ custom_emoji_content: emoji, reaction_count: count, current_user_reacted: mine })
const post = {
  id: 'p1', channel_id: 'f1', name: 'Dark mode', created_by: 'u1', created_at: '2026-12-01T00:00:00Z',
  archived: false, auto_archived: false, locked: false, pinned: false, applied_tags: [], message_count: 1,
  member_count: 1, last_message_at: null, sort_at: '2026-12-01T00:00:00Z', is_member: false,
  starter: { id: 'm1', content: [] } as any, starter_reactions: [], last_read_at: null,
}
const card = (defaultReaction: ReactionGroup | null) =>
  mount(ForumPostCard, { props: { post, layout: 'list', defaultReaction } })
const button = (w: ReturnType<typeof card>) => w.find('[data-testid="forum-post-reaction"]')

beforeEach(() => { h.groups = shallowReactive(new Map()) })

describe('ForumPostCard reaction', () => {
  it('shows the most used reaction over the default, and hands it to the click', async () => {
    h.groups.set('m1', [group('👍', 2), group('🔥', 5, true)])
    const w = card(group('👍', 0))
    expect(button(w).text()).toBe('🔥5')
    expect(button(w).attributes('aria-pressed')).toBe('true')
    expect(button(w).attributes('aria-label')).toContain('messageA11y.reactions.pillYou')
    await button(w).trigger('click')
    const [sentPost, sent] = w.emitted('react')![0] as [typeof post, ReactionGroup]
    expect(sentPost.id).toBe('p1')
    expect(sent.emoji.content).toBe('🔥')
  })

  it('shows a post\'s reactions in a forum without a default, and no button without either', async () => {
    const w = card(null)
    expect(button(w).exists()).toBe(false)
    h.groups.set('m1', [group('🎉', 1)])
    await nextTick()
    expect(button(w).text()).toBe('🎉1')
  })

  it('shows the default without a count until someone reacts', () => {
    const w = card(group('👍', 0))
    expect(button(w).text()).toBe('👍')
    expect(button(w).attributes('aria-label')).toContain('forum.post.reactLabel')
  })

  it('redraws a count written into the group it already shows', async () => {
    const fire = group('🔥', 4)
    h.groups.set('m1', [fire])
    const w = card(null)
    expect(button(w).text()).toBe('🔥4')
    Object.assign(fire, { count: 6 })
    h.groups.set('m1', [fire])
    await nextTick()
    expect(button(w).text()).toBe('🔥6')
  })
})
