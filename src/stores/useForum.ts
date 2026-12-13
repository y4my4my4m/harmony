/**
 * Settings and tags of the forums opened in this session, one entry per forum channel. A
 * `forum:update` server-structure broadcast (forum_changed) reloads the entry.
 *
 * `readAt` holds this account's read marker per post (thread_read_state): from the rows of
 * list_forum_posts, from mark_thread_as_read, and from the `thread:read` user event another
 * session's read sends. A marker only moves forward; the markers are dropped when another account
 * signs in.
 */
import { defineStore } from 'pinia'
import { forumService, type ForumSettings, type ForumTag, DEFAULT_FORUM_SETTINGS } from '@/services/ForumService'
import { useProfileStore } from '@/stores/useProfile'
import { laterOf } from '@/utils/forumPosts'
import { debug } from '@/utils/debug'

interface ForumEntry {
  settings: ForumSettings
  tags: ForumTag[]
  loaded: boolean
}

const inflight = new Map<string, Promise<boolean>>()

export const useForumStore = defineStore('forum', {
  state: () => ({
    byChannel: {} as Record<string, ForumEntry>,
    /** Thread id -> read marker. */
    readAt: {} as Record<string, string>,
    /** Profile the markers belong to. */
    readOwner: null as string | null,
  }),

  getters: {
    settingsOf: (state) => (channelId: string | null | undefined): ForumSettings =>
      (channelId && state.byChannel[channelId]?.settings) || { channel_id: channelId ?? '', ...DEFAULT_FORUM_SETTINGS },
    tagsOf: (state) => (channelId: string | null | undefined): ForumTag[] =>
      (channelId && state.byChannel[channelId]?.tags) || [],
    tagById: (state) => (channelId: string | null | undefined, tagId: string): ForumTag | null =>
      (channelId && state.byChannel[channelId]?.tags.find((t) => t.id === tagId)) || null,
    isLoaded: (state) => (channelId: string | null | undefined): boolean =>
      !!channelId && !!state.byChannel[channelId]?.loaded,
  },

  actions: {
    /** False when the read failed: the entry is absent, or the one of an earlier read. */
    async load(channelId: string, force = false): Promise<boolean> {
      if (!force && this.byChannel[channelId]?.loaded) return true
      const running = inflight.get(channelId)
      if (running && !force) return running
      const run = (async () => {
        try {
          const { settings, tags } = await forumService.getForum(channelId)
          this.byChannel[channelId] = { settings, tags, loaded: true }
          return true
        } catch (error) {
          debug.error('Failed to load forum:', error)
          return false
        } finally {
          inflight.delete(channelId)
        }
      })()
      inflight.set(channelId, run)
      return run
    },

    setTags(channelId: string, tags: ForumTag[]) {
      const entry = this.byChannel[channelId]
      if (entry) entry.tags = tags
      else this.byChannel[channelId] = { settings: { channel_id: channelId, ...DEFAULT_FORUM_SETTINGS }, tags, loaded: true }
    },

    setSettings(settings: ForumSettings) {
      const entry = this.byChannel[settings.channel_id]
      if (entry) entry.settings = settings
      else this.byChannel[settings.channel_id] = { settings, tags: [], loaded: true }
    },

    setRead(threadId: string, at: string | null | undefined) {
      const owner = useProfileStore().profileId ?? null
      if (owner !== this.readOwner) {
        this.readOwner = owner
        this.readAt = {}
      }
      const later = laterOf(this.readAt[threadId], at)
      if (later && later !== this.readAt[threadId]) this.readAt[threadId] = later
    },

    /** Markers of listed posts. */
    primeReads(posts: Array<{ id: string; last_read_at: string | null }>) {
      for (const post of posts) this.setRead(post.id, post.last_read_at)
    },

    /**
     * Marks a post read. `lastMessageAt`, the post's last message as this client holds it, is
     * the marker until the server's arrives: both are server times, so the client clock is not
     * compared with them.
     */
    async markPostRead(threadId: string, lastMessageAt?: string | null): Promise<void> {
      this.setRead(threadId, lastMessageAt)
      try {
        this.setRead(threadId, await forumService.markPostRead(threadId))
      } catch (error) {
        debug.warn('Failed to mark the post read:', error)
      }
    },

    /** thread:read user event. */
    applyRead(data: { thread_id?: unknown; last_read_at?: unknown } | null | undefined) {
      if (typeof data?.thread_id === 'string' && typeof data.last_read_at === 'string') {
        this.setRead(data.thread_id, data.last_read_at)
      }
    },

    /** forum:update broadcast. Only forums already loaded are read again. */
    applyBroadcast(data: { new?: { channel_id?: string } } | null | undefined) {
      const channelId = data?.new?.channel_id
      if (channelId && this.byChannel[channelId]) void this.load(channelId, true)
    },
  },
})
