/**
 * Settings and tags of the forums opened in this session, one entry per forum channel. A
 * `forum:update` server-structure broadcast (forum_changed) reloads the entry.
 */
import { defineStore } from 'pinia'
import { forumService, type ForumSettings, type ForumTag, DEFAULT_FORUM_SETTINGS } from '@/services/ForumService'
import { debug } from '@/utils/debug'

interface ForumEntry {
  settings: ForumSettings
  tags: ForumTag[]
  loaded: boolean
}

const inflight = new Map<string, Promise<void>>()

export const useForumStore = defineStore('forum', {
  state: () => ({
    byChannel: {} as Record<string, ForumEntry>,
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
    async load(channelId: string, force = false): Promise<void> {
      if (!force && this.byChannel[channelId]?.loaded) return
      const running = inflight.get(channelId)
      if (running && !force) return running
      const run = (async () => {
        try {
          const { settings, tags } = await forumService.getForum(channelId)
          this.byChannel[channelId] = { settings, tags, loaded: true }
        } catch (error) {
          debug.error('Failed to load forum:', error)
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

    /** forum:update broadcast. Only forums already loaded are read again. */
    applyBroadcast(data: { new?: { channel_id?: string } } | null | undefined) {
      const channelId = data?.new?.channel_id
      if (channelId && this.byChannel[channelId]) void this.load(channelId, true)
    },
  },
})
