import { defineStore } from 'pinia';
import { effectScope, markRaw, toRaw, watch } from 'vue';
import { supabase } from '@/supabase';
import type { Emoji, ResolvedEmoji } from '@/types';
import { debug } from '@/utils/debug'
import { i18n } from '@/i18n';
import { getAvatarUrl } from '@/utils/avatarUtils';
import { isDefaultShortcode } from '@/services/unifiedEmojiService';
import {
  getAllCachedServerEmojis,
  setCachedServerEmojis,
  removeCachedServerEmojis,
} from '@/services/emojiIndexedDBCache'

/**
 * Reserved cache keys for non-server emoji groups. They flow through the same
 * server-keyed machinery (so they land in nameIndex/globalEmojiIndex and resolve
 * in :shortcode: at send time) but are not real servers - they're never
 * persisted to IndexedDB and the picker renders them as their own sections.
 */
const INSTANCE_ICON_FALLBACK = '/img/app_icon_square.webp';

export const PERSONAL_EMOJI_GROUPS = {
  ai: '__ai_generated__',
  user: '__user_emoji__',
  instance: '__instance_emoji__',
} as const;

/** True for the synthetic personal/instance group keys above. */
export function isPersonalEmojiGroup(key: string): boolean {
  return key.startsWith('__');
}

interface GroupLabel {
  name: string;
  icon?: string;
}

/**
 * "My Emoji" shows the viewer's avatar. The instance group is named after the instance (e.g.
 * "Spacify Emoji") and shows the icon other instances see (instance_icon, served in NodeInfo);
 * the app icon when unset.
 */
function personalGroupLabels(
  avatarUrl: string | null | undefined,
  instanceName: string | undefined,
  instanceIcon: string | undefined,
): Record<string, GroupLabel> {
  const name = instanceName?.trim();
  return {
    [PERSONAL_EMOJI_GROUPS.ai]: { name: i18n.global.t('emoji.groups.ai') },
    [PERSONAL_EMOJI_GROUPS.user]: { name: i18n.global.t('emoji.groups.mine'), icon: getAvatarUrl(avatarUrl, 64) },
    [PERSONAL_EMOJI_GROUPS.instance]: {
      name: name ? i18n.global.t('emoji.groups.instance', { name }) : i18n.global.t('emoji.groups.instanceUnnamed'),
      icon: instanceIcon?.trim() || INSTANCE_ICON_FALLBACK,
    },
  };
}

// Per store: the setup of its group label watcher.
const labelWatchers = new WeakMap<object, Promise<void>>();

interface EmojiCacheEntry {
  emoji: Emoji;
  lastUpdated: Date;
  accessCount: number;
  lastAccessed: Date;
}

interface ServerEmojiCache {
  serverId: string;
  serverName: string;
  serverIcon?: string;
  emojis: Map<string, EmojiCacheEntry>;
  lastFetched: Date;
  isStale: boolean;
  allowCrossServer: boolean;
}

interface ResolvedEmojiGroup {
  server_name: string;
  server_icon?: string;
  emojis: ResolvedEmoji[];
}

interface EmojiMetadata {
  serverId: string;
  lastModified: Date;
  count: number;
}

// Held outside state so it is not serialized or reactive.
let cleanupInterval: ReturnType<typeof setInterval> | null = null;
// Advances at reset (sign-out). A load begun under an earlier value writes nothing: its rows are
// the signed-out account's.
let cacheGeneration = 0;
// getEmojiById runs inside renders and computeds. A reactive counter it writes re-runs every
// component that looked an emoji up, without end once two are on screen.
const lookups = { hits: 0, misses: 0 };

export const useEmojiCacheStore = defineStore('emojiCache', {
  state: () => ({
    serverCaches: new Map<string, ServerEmojiCache>(),
    
    globalEmojiIndex: new Map<string, EmojiCacheEntry>(),
    
    nameIndex: new Map<string, EmojiCacheEntry[]>(),
    
    resolvedEmojis: {} as Record<string, ResolvedEmojiGroup>,
    
    maxCacheAge: 15 * 60 * 1000,
    maxCacheSize: 100,
    maxEmojisPerServer: 1000,
    
    isInitialized: false,
    lastGlobalUpdate: null as Date | null,
    pendingInvalidations: new Set<string>(),
    
    _pendingEmojiLoads: null as Promise<void> | null,
    _loadingServerIds: new Set<string>() as Set<string>,

    // Personal/instance groups are fetched on every picker open; cache them so
    // re-opening the picker (or switching servers) doesn't refetch + rebuild.
    _personalEmojiLoadedAt: 0,
    _personalEmojiProfileId: null as string | null,
    _personalGroupLabels: personalGroupLabels(null, undefined, undefined),

    _emojiChannel: null as any,
    
    lastCleanup: new Date(),
  }),

  getters: {
    getCacheStats: (state) => ({
      serverCount: state.serverCaches.size,
      totalEmojis: Array.from(state.serverCaches.values())
        .reduce((sum, cache) => sum + cache.emojis.size, 0),
      lastCleanup: state.lastCleanup,
    }),

    getServerEmojis: (state) => (serverId: string): ResolvedEmoji[] => {
      const cache = state.serverCaches.get(serverId);
      if (!cache || cache.isStale) {
        return [];
      }

      return Array.from(cache.emojis.values()).map(entry => ({
        ...entry.emoji,
        display_name: entry.emoji.name,
      }));
    },

    getEmojiById: (state) => (emojiId: string): Emoji | null => {
      const entry = state.globalEmojiIndex.get(emojiId);
      if (entry) {
        const usage = toRaw(entry);
        usage.accessCount++;
        usage.lastAccessed = new Date();
        lookups.hits++;
        return entry.emoji;
      }
      lookups.misses++;
      return null;
    },

    searchEmojisByName: (state) => (query: string, limit = 20): ResolvedEmoji[] => {
      const results: ResolvedEmoji[] = [];
      const queryLower = query.toLowerCase();
      
      for (const [name, entries] of state.nameIndex) {
        if (name.toLowerCase().includes(queryLower) && results.length < limit) {
          for (const entry of entries) {
            if (results.length >= limit) break;
            const serverId = entry.emoji.server_id;
            if (!serverId) continue;
            const cache = state.serverCaches.get(serverId);
            if (cache && !cache.isStale) {
              results.push({
                ...entry.emoji,
                display_name: entry.emoji.name,
              });
            }
          }
        }
      }
      
      return results.sort((a, b) => a.name.localeCompare(b.name));
    },
  },

  actions: {
    async initialize(userServerIds: string[]) {
      if (this.isInitialized) return;

      debug.log('Initializing emoji cache system...');
      const generation = cacheGeneration;

      try {
        await this.fetchAllServerMetadata(userServerIds);

        await this.loadEmojisForServers(userServerIds);
        if (generation !== cacheGeneration) return;

        this.setupRealtimeSubscriptions();
        
        this.scheduleCleanup();
        
        this.isInitialized = true;
        this.lastGlobalUpdate = new Date();
        
        debug.log('Emoji cache initialized successfully');
      } catch (error) {
        debug.error('Failed to initialize emoji cache:', error);
        throw error;
      }
    },

    async initializeSelective(priorityServerIds: string[] = [], backgroundServerIds: string[] = []) {
      // Callers initialize per route and may name servers the first caller did
      // not; an initialized cache still loads any it lacks.
      if (this.isInitialized) {
        const missing = [...priorityServerIds, ...backgroundServerIds]
          .filter(id => !this.serverCaches.has(id));
        if (missing.length > 0) await this.loadEmojisForServers(missing);
        return;
      }
      
      debug.log('Initializing emoji cache system (selective loading)...');
      debug.log(`Priority servers: ${priorityServerIds.length}, Background: ${backgroundServerIds.length}`);
      
      const generation = cacheGeneration;
      try {
        const allRequestedIds = [...priorityServerIds, ...backgroundServerIds];
        const hydratedServerIds: string[] = [];

        try {
          const cachedServers = await getAllCachedServerEmojis();
          if (generation !== cacheGeneration) return;
          for (const cached of cachedServers) {
            if (allRequestedIds.includes(cached.serverId)) {
              this.updateServerCache(
                cached.serverId,
                (cached.emojis as Emoji[]).filter((e) => !e.deleted_at),
                { name: cached.serverName, icon: cached.serverIcon, allow_cross_server_emojis: cached.allowCrossServer },
              );
              hydratedServerIds.push(cached.serverId);
            }
          }
          if (hydratedServerIds.length > 0) {
            this.rebuildResolvedEmojis();
            debug.log(`Hydrated ${hydratedServerIds.length} servers from IndexedDB cache`);
          }
        } catch (e) {
          debug.warn('IndexedDB hydration failed, will fetch from network:', e);
        }

        const priorityMissing = priorityServerIds.filter(id => !hydratedServerIds.includes(id));
        const backgroundMissing = backgroundServerIds.filter(id => !hydratedServerIds.includes(id));

        if (priorityMissing.length > 0) {
          debug.log(`Loading ${priorityMissing.length} priority servers from network...`);
          await this.loadEmojisForServers(priorityMissing);
        }
        if (generation !== cacheGeneration) return;

        if (backgroundMissing.length > 0) {
          setTimeout(async () => {
            if (generation !== cacheGeneration) return;
            debug.log(`Loading ${backgroundMissing.length} background servers from network...`);
            await this.loadEmojisForServers(backgroundMissing);
          }, 1000);
        }

        if (hydratedServerIds.length > 0) {
          setTimeout(async () => {
            if (generation !== cacheGeneration) return;
            debug.log(`Revalidating ${hydratedServerIds.length} cached servers...`);
            // rebuildResolvedEmojis skips stale caches, so marking these stale
            // would blank every hydrated group until the refetch lands.
            await this.loadEmojisForServers(hydratedServerIds, true);
          }, 2000);
        }
        
        this.setupRealtimeSubscriptions();
        
        this.scheduleCleanup();
        
        this.isInitialized = true;
        this.lastGlobalUpdate = new Date();
        
        debug.log('Emoji cache initialized successfully (selective)');
      } catch (error) {
        debug.error('Failed to initialize emoji cache selectively:', error);
        throw error;
      }
    },

    async fetchAllServerMetadata(serverIds: string[]): Promise<Map<string, EmojiMetadata>> {
      const { data, error } = await supabase
        .rpc('get_emoji_metadata_bulk', { server_ids: serverIds });
      
      if (error) {
        debug.error('Error fetching emoji metadata:', error);
        return new Map();
      }
      
      const metadataMap = new Map<string, EmojiMetadata>();
      data.forEach((item: any) => {
        metadataMap.set(item.server_id, {
          serverId: item.server_id,
          lastModified: new Date(item.last_modified),
          count: item.emoji_count,
        });
      });
      
      return metadataMap;
    },

    /** force bypasses the freshness filter; in-flight ids are always skipped. */
    async loadEmojisForServers(serverIds: string[], force = false) {
      const serversToUpdate = serverIds.filter(serverId => {
        if (this._loadingServerIds.has(serverId)) {
          debug.log(`⏳ Server ${serverId} emoji load already in progress, skipping`);
          return false;
        }
        if (force) return true;
        const cache = this.serverCaches.get(serverId);
        return !cache || cache.isStale || this.isCacheExpired(cache);
      });

      if (serversToUpdate.length === 0) {
        debug.log('All emoji caches are up to date or loading');
        return;
      }

      serversToUpdate.forEach(id => this._loadingServerIds.add(id));
      const generation = cacheGeneration;

      try {
        debug.log(`Loading emojis for ${serversToUpdate.length} servers`);

        // A failed fetch must not reach updateServerCache: it would write
        // through an empty emoji list with a fresh lastFetched to IndexedDB.
        let serverDetails: Map<string, any>;
        let emojiData: Map<string, Emoji[]>;
        try {
          [serverDetails, emojiData] = await Promise.all([
            this.fetchServerDetails(serversToUpdate),
            this.fetchEmojisForServers(serversToUpdate),
          ]);
        } catch (error) {
          debug.error('Emoji load failed, keeping existing caches:', error);
          return;
        }
        if (generation !== cacheGeneration) return;

        for (const serverId of serversToUpdate) {
          const server = serverDetails.get(serverId);
          const emojis = emojiData.get(serverId) || [];

          this.updateServerCache(serverId, emojis, server);
        }

        // Rebuild resolved emojis
        this.rebuildResolvedEmojis();
      } finally {
        if (generation === cacheGeneration) serversToUpdate.forEach(id => this._loadingServerIds.delete(id));
      }
    },

    async fetchServerDetails(serverIds: string[]): Promise<Map<string, any>> {
      const { data, error } = await supabase
        .from('servers')
        .select('id, name, icon, allow_cross_server_emojis')
        .in('id', serverIds);

      if (error) {
        debug.error('Error fetching server details:', error);
        throw error;
      }

      const serverMap = new Map();
      data.forEach(server => serverMap.set(server.id, server));
      return serverMap;
    },

    async fetchEmojisForServers(serverIds: string[]): Promise<Map<string, Emoji[]>> {
      const { data, error } = await supabase
        .from('emojis')
        .select('*')
        .in('server_id', serverIds)
        .is('deleted_at', null)
        .order('name');

      if (error) {
        debug.error('Error fetching emojis:', error);
        throw error;
      }

      const emojiMap = new Map<string, Emoji[]>();
      data.forEach((emoji: Emoji) => {
        const serverId = emoji.server_id;
        if (!serverId) return;
        if (!emojiMap.has(serverId)) {
          emojiMap.set(serverId, []);
        }
        emojiMap.get(serverId)!.push(emoji);
      });

      return emojiMap;
    },

    updateServerCache(serverId: string, emojis: Emoji[], serverDetails?: any, persist = true) {
      this.removeServerFromCache(serverId);

      const emojiMap = new Map<string, EmojiCacheEntry>();
      const now = new Date();

      emojis.forEach(emoji => {
        const entry: EmojiCacheEntry = {
          emoji,
          lastUpdated: now,
          accessCount: 0,
          lastAccessed: now,
        };
        
        emojiMap.set(emoji.id, entry);
        
        this.globalEmojiIndex.set(emoji.id, entry);
        
        if (!this.nameIndex.has(emoji.name)) {
          this.nameIndex.set(emoji.name, []);
        }
        this.nameIndex.get(emoji.name)!.push(entry);
      });

      const serverCache: ServerEmojiCache = {
        serverId,
        serverName: serverDetails?.name || `Server ${serverId}`,
        serverIcon: serverDetails?.icon,
        emojis: emojiMap,
        lastFetched: now,
        isStale: false,
        allowCrossServer: serverDetails?.allow_cross_server_emojis ?? true,
      };

      this.serverCaches.set(serverId, serverCache);
      
      // Write-through to IndexedDB for persistence across page reloads.
      // Synthetic personal/instance groups are session-scoped (refetched on open).
      if (persist) {
        setCachedServerEmojis({
          serverId,
          serverName: serverCache.serverName,
          serverIcon: serverCache.serverIcon,
          allowCrossServer: serverCache.allowCrossServer,
          emojis,
          lastFetched: now.getTime(),
        });
      }
      
      debug.log(`Cached ${emojis.length} emojis for: ${serverCache.serverName}`);
    },

    /**
     * Load the viewer's personal (user-scoped) emoji and the instance-wide
     * emoji into the picker. AI-generated emoji become their own group. This is
     * what surfaces generated emoji as a category and makes user/instance custom
     * emoji resolvable in messages.
     */
    async loadPersonalEmojis(profileId: string | null, force = false) {
      // Skip the network round-trip if we loaded the same viewer's personal +
      // instance emoji recently. Realtime emoji events keep these fresh in
      // between, so the picker can reopen instantly.
      const fresh =
        this._personalEmojiProfileId === profileId &&
        Date.now() - this._personalEmojiLoadedAt < this.maxCacheAge
      if (fresh && !force) return

      const generation = cacheGeneration;
      try {
        const requests: Promise<{ data: Emoji[] | null }>[] = [
          // Instance category: only LOCAL (and admin-imported, re-hosted) emoji.
          // Emoji cached from inter-instance interactions carry a `domain`, so
          // exclude those - they don't belong in this instance's own collection.
          supabase
            .from('emojis')
            .select('*')
            .eq('scope', 'instance')
            .is('domain', null)
            .is('deleted_at', null)
            .order('name') as any,
        ];
        if (profileId) {
          requests.push(
            supabase
              .from('emojis')
              .select('*')
              .eq('scope', 'user')
              .eq('uploader', profileId)
              .is('deleted_at', null)
              .order('created_at', { ascending: false }) as any,
          );
        }
        const results = await Promise.all(requests);
        // Custom emoji are image-backed; drop any url-less rows (e.g. malformed
        // federated imports) so they don't render as broken boxes in the picker.
        const hasImage = (e: Emoji) => !!e.url && e.url.trim().length > 0;
        const instanceEmojis = ((results[0]?.data || []) as Emoji[]).filter(hasImage);
        const userEmojis = (((profileId ? results[1]?.data : []) || []) as Emoji[]).filter(hasImage);

        const aiEmojis = userEmojis.filter((e) => (e as any).is_ai_generated === true);
        const ownEmojis = userEmojis.filter((e) => (e as any).is_ai_generated !== true);

        await this.followPersonalGroupLabels();
        if (generation !== cacheGeneration) return;
        const labels = this._personalGroupLabels;

        this.updateServerCache(PERSONAL_EMOJI_GROUPS.ai, aiEmojis, labels[PERSONAL_EMOJI_GROUPS.ai], false);
        this.updateServerCache(PERSONAL_EMOJI_GROUPS.user, ownEmojis, labels[PERSONAL_EMOJI_GROUPS.user], false);
        this.updateServerCache(PERSONAL_EMOJI_GROUPS.instance, instanceEmojis, labels[PERSONAL_EMOJI_GROUPS.instance], false);
        this.rebuildResolvedEmojis();

        this._personalEmojiLoadedAt = Date.now();
        this._personalEmojiProfileId = profileId;
      } catch (e) {
        debug.error('Failed to load personal/instance emoji:', e);
      }
    },

    /**
     * Keeps the personal and instance group labels current with the app language, the profile's
     * avatar and the instance settings, which can load after the groups and change during the
     * session. Resolves once the labels reflect both stores.
     */
    followPersonalGroupLabels(): Promise<void> {
      let ready = labelWatchers.get(this);
      if (ready) return ready;
      ready = Promise.all([import('@/stores/useProfile'), import('@/stores/useInstanceSettings')])
        .then(([{ useProfileStore }, { useInstanceSettingsStore }]) => {
          const profileStore = useProfileStore();
          const instanceSettings = useInstanceSettingsStore();
          // Detached: the watcher lives as long as the store, not as long as a caller's component.
          effectScope(true).run(() => {
            watch(
              () => personalGroupLabels(
                profileStore.profile?.avatar_url,
                instanceSettings.settings.instanceName,
                instanceSettings.settings.instanceIcon,
              ),
              (labels) => this.setPersonalGroupLabels(labels),
              { immediate: true },
            );
          });
        })
        .catch((e) => {
          labelWatchers.delete(this);
          debug.warn('Personal emoji group labels do not follow the profile:', e);
        });
      labelWatchers.set(this, ready);
      return ready;
    },

    /** Applies labels to the cached groups and to resolvedEmojis without a full rebuild. */
    setPersonalGroupLabels(labels: Record<string, GroupLabel>) {
      this._personalGroupLabels = labels;
      let resolved: Record<string, ResolvedEmojiGroup> | null = null;
      for (const [key, label] of Object.entries(labels)) {
        const cache = this.serverCaches.get(key);
        if (cache) {
          cache.serverName = label.name;
          cache.serverIcon = label.icon;
        }
        const group = this.resolvedEmojis[key];
        if (group && (group.server_name !== label.name || group.server_icon !== label.icon)) {
          resolved ??= { ...this.resolvedEmojis };
          resolved[key] = { ...group, server_name: label.name, server_icon: label.icon };
        }
      }
      if (resolved) this.resolvedEmojis = markRaw(resolved);
    },

    /**
     * Add a single emoji to a personal group (e.g. a freshly generated one). A group with a
     * followed label (PERSONAL_EMOJI_GROUPS) takes it; `groupName` names any other.
     */
    addPersonalEmoji(groupKey: string, emoji: Emoji, groupName = '') {
      const cache = this.serverCaches.get(groupKey);
      const existing = cache
        ? Array.from(cache.emojis.values())
            .map((e) => e.emoji)
            .filter((e) => e.id !== emoji.id)
        : [];
      const followed = this._personalGroupLabels[groupKey];
      if (followed) void this.followPersonalGroupLabels();
      this.updateServerCache(groupKey, [emoji, ...existing], followed ?? { name: groupName }, false);
      this.rebuildResolvedEmojis();
    },

    /** purgePersisted also deletes the IndexedDB row, losing the offline fallback. */
    removeServerFromCache(serverId: string, purgePersisted = false) {
      const cache = this.serverCaches.get(serverId);
      if (!cache) return;

      for (const entry of cache.emojis.values()) {
        this.globalEmojiIndex.delete(entry.emoji.id);
        
        const nameEntries = this.nameIndex.get(entry.emoji.name);
        if (nameEntries) {
          const index = nameEntries.indexOf(entry);
          if (index > -1) {
            nameEntries.splice(index, 1);
          }
          if (nameEntries.length === 0) {
            this.nameIndex.delete(entry.emoji.name);
          }
        }
      }

      this.serverCaches.delete(serverId);
      if (purgePersisted) removeCachedServerEmojis(serverId);
    },

    // Membership loss is the only grounds for dropping a cache outright; the size
    // trim is the only other evictor and age never evicts.
    forgetServer(serverId: string) {
      if (!this.serverCaches.has(serverId)) return;
      this.removeServerFromCache(serverId, true);
      this.rebuildResolvedEmojis();
    },

    rebuildResolvedEmojis() {
      const resolved: Record<string, ResolvedEmojiGroup> = {};

      const nameCount: Record<string, number> = {};

      for (const [serverId, cache] of this.serverCaches) {
        if (cache.isStale) continue;

        const emojis: ResolvedEmoji[] = [];
        
        for (const entry of cache.emojis.values()) {
          // The bare name of a default emoji is the default's: its custom emoji start at ~1
          // (emojiShortcodeResolver.customEmojiIndex).
          const count = nameCount[entry.emoji.name] ?? (isDefaultShortcode(entry.emoji.name) ? 1 : 0);
          nameCount[entry.emoji.name] = count + 1;

          emojis.push({
            ...entry.emoji,
            display_name: count > 0 ? `${entry.emoji.name}~${count}` : entry.emoji.name,
          });
        }

        resolved[serverId] = {
          server_name: cache.serverName,
          server_icon: cache.serverIcon,
          emojis,
        };
      }

      // Raw: thousands of rows, read-only after build; the object is replaced
      // on every rebuild, which is the reactive signal.
      this.resolvedEmojis = markRaw(resolved);
      debug.log('Rebuilt resolved emojis for', Object.keys(resolved).length, 'servers');

      import('@/services/userDataService').then(({ userDataService }) => {
        userDataService.reResolveAllDisplayNames()
      }).catch(() => { /* userDataService not ready yet */ })
    },

    /** The next loadPersonalEmojis refetches the personal and instance groups. */
    expirePersonalEmojis() {
      this._personalEmojiLoadedAt = 0;
    },

    async handleEmojiUpdate(payload: any) {
      const { eventType, new: newEmoji, old: oldEmoji } = payload;

      // Instance/user-scope emoji (server_id NULL) live in the personal groups,
      // which the server-keyed handlers below skip. Expire the personal TTL so
      // the next picker open reflects the change.
      const changed = newEmoji || oldEmoji;
      if (changed && !changed.server_id) this._personalEmojiLoadedAt = 0;

      switch (eventType) {
        case 'INSERT':
          await this.handleEmojiInsert(newEmoji);
          break;
        case 'UPDATE':
          // remove_emoji is an UPDATE setting deleted_at; restore_emoji clears it.
          if (newEmoji?.deleted_at) await this.handleEmojiDelete(newEmoji);
          else await this.handleEmojiUpdateEntry(newEmoji);
          break;
        case 'DELETE':
          await this.handleEmojiDelete(oldEmoji);
          break;
      }
    },

    async handleEmojiInsert(emoji: Emoji) {
      const serverId = emoji.server_id;
      if (!serverId) return;
      const cache = this.serverCaches.get(serverId);
      if (!cache) {
        this.markServerStale(serverId);
        return;
      }

      const entry: EmojiCacheEntry = {
        emoji,
        lastUpdated: new Date(),
        accessCount: 0,
        lastAccessed: new Date(),
      };

      cache.emojis.set(emoji.id, entry);
      this.globalEmojiIndex.set(emoji.id, entry);
      
      if (!this.nameIndex.has(emoji.name)) {
        this.nameIndex.set(emoji.name, []);
      }
      this.nameIndex.get(emoji.name)!.push(entry);

      this.rebuildResolvedEmojis();
      debug.log('Added new emoji to cache:', emoji.name);
    },

    async handleEmojiUpdateEntry(emoji: Emoji) {
      const serverId = emoji.server_id;
      if (!serverId) return;
      const cache = this.serverCaches.get(serverId);
      if (!cache) {
        this.markServerStale(serverId);
        return;
      }

      const existingEntry = cache.emojis.get(emoji.id);
      if (existingEntry) {
        if (existingEntry.emoji.name !== emoji.name) {
          const oldNameEntries = this.nameIndex.get(existingEntry.emoji.name);
          if (oldNameEntries) {
            const index = oldNameEntries.indexOf(existingEntry);
            if (index > -1) {
              oldNameEntries.splice(index, 1);
            }
            if (oldNameEntries.length === 0) {
              this.nameIndex.delete(existingEntry.emoji.name);
            }
          }

          if (!this.nameIndex.has(emoji.name)) {
            this.nameIndex.set(emoji.name, []);
          }
          this.nameIndex.get(emoji.name)!.push(existingEntry);
        }

        existingEntry.emoji = emoji;
        existingEntry.lastUpdated = new Date();
        
        this.globalEmojiIndex.set(emoji.id, existingEntry);

        this.rebuildResolvedEmojis();
        debug.log('Updated emoji in cache:', emoji.name);
      } else {
        await this.handleEmojiInsert(emoji);
      }
    },

    async handleEmojiDelete(emoji: Emoji) {
      const serverId = emoji.server_id;
      if (!serverId) return;
      const cache = this.serverCaches.get(serverId);
      if (!cache) return;

      const entry = cache.emojis.get(emoji.id);
      if (entry) {
        cache.emojis.delete(emoji.id);
        this.globalEmojiIndex.delete(emoji.id);
        
        const nameEntries = this.nameIndex.get(emoji.name);
        if (nameEntries) {
          const index = nameEntries.indexOf(entry);
          if (index > -1) {
            nameEntries.splice(index, 1);
          }
          if (nameEntries.length === 0) {
            this.nameIndex.delete(emoji.name);
          }
        }

        this.rebuildResolvedEmojis();

        const remainingEmojis = Array.from(cache.emojis.values()).map(e => e.emoji);
        await setCachedServerEmojis({
          serverId,
          serverName: cache.serverName,
          serverIcon: cache.serverIcon,
          allowCrossServer: cache.allowCrossServer,
          emojis: remainingEmojis,
          lastFetched: Date.now(),
        });

        debug.log('Removed emoji from cache:', emoji.name);
      }
    },

    markServerStale(serverId: string) {
      this.pendingInvalidations.add(serverId);

      const cache = this.serverCaches.get(serverId);
      if (cache) {
        cache.isStale = true;
        return;
      }

      // A realtime emoji change for a server that was never cached has nothing to
      // mark. Fetch it instead of dropping the event.
      void this.loadEmojisForServers([serverId], true);
    },

    isCacheExpired(cache: ServerEmojiCache): boolean {
      const now = new Date();
      return (now.getTime() - cache.lastFetched.getTime()) > this.maxCacheAge;
    },

    /**
     * Emoji realtime is now handled via server-scoped broadcast
     * on the server-presence channel (relay through userDataService).
     * These methods are kept as no-ops for backward compatibility.
     */
    setupRealtimeSubscriptions() {
      debug.log('Emoji realtime: handled via server-presence broadcast');
    },

    cleanupRealtimeSubscriptions() {
    },

    // Trims on size only. Age is not grounds for eviction: no timer refetches
    // server emoji, so an evicted cache stays gone until the next picker open.
    // Synthetic personal and instance groups have no serverId-keyed refetch path
    // and are never trimmed.
    performCleanup() {
      const now = new Date();
      let cleanedServers = 0;

      if (this.serverCaches.size > this.maxCacheSize) {
        const sortedCaches = Array.from(this.serverCaches.entries())
          .filter(([serverId]) => !isPersonalEmojiGroup(serverId))
          .sort(([, a], [, b]) => a.lastFetched.getTime() - b.lastFetched.getTime());

        const toRemove = sortedCaches.slice(0, this.serverCaches.size - this.maxCacheSize);
        toRemove.forEach(([serverId]) => {
          this.removeServerFromCache(serverId, true);
          cleanedServers++;
        });
      }

      this.lastCleanup = now;

      if (cleanedServers > 0) {
        this.rebuildResolvedEmojis();
        debug.log(`Cache cleanup: removed ${cleanedServers} servers`);
      }
    },

    scheduleCleanup() {
      if (cleanupInterval !== null) {
        clearInterval(cleanupInterval);
      }

      cleanupInterval = setInterval(() => {
        this.performCleanup();
      }, 5 * 60 * 1000);
    },

    async refreshServer(serverId: string) {
      debug.log('Force refreshing emojis for server:', serverId);

      // Overwrite in place. Removing first would leave the server with neither an
      // in-memory nor a persisted cache when the refetch fails.
      await this.loadEmojisForServers([serverId], true);
    },

    async preloadFrequentEmojis() {
      const frequentEmojis = Array.from(this.globalEmojiIndex.values())
        .filter(entry => entry.accessCount > 5)
        .sort((a, b) => b.accessCount - a.accessCount)
        .slice(0, 50);

      debug.log(`Preloaded ${frequentEmojis.length} frequent emojis`);
    },

    getEmojiAnalytics() {
      const stats = {
        totalServers: this.serverCaches.size,
        totalEmojis: this.globalEmojiIndex.size,
        mostUsedEmojis: Array.from(this.globalEmojiIndex.values())
          .sort((a, b) => b.accessCount - a.accessCount)
          .slice(0, 10)
          .map(entry => ({
            name: entry.emoji.name,
            usage: entry.accessCount,
            lastUsed: entry.lastAccessed,
          })),
        cachePerformance: {
          hitRate: lookups.hits / (lookups.hits + lookups.misses) || 0,
          totalRequests: lookups.hits + lookups.misses,
        },
      };

      return stats;
    },

    async invalidate(target: { serverId?: string; emojiId?: string }) {
      if (target.serverId) {
        await this.loadEmojisForServers([target.serverId], true);
      } else if (target.emojiId) {
        const entry = this.globalEmojiIndex.get(target.emojiId);
        if (entry && entry.emoji.server_id) {
          await this.refreshServer(entry.emoji.server_id);
        }
      }
    },

    /** Sign-out: nothing of the account's servers or personal emoji stays, loads under way included. */
    reset() {
      cacheGeneration++;
      if (cleanupInterval !== null) {
        clearInterval(cleanupInterval);
        cleanupInterval = null;
      }

      this.serverCaches.clear();
      this.globalEmojiIndex.clear();
      this.nameIndex.clear();
      this.resolvedEmojis = {};
      this.isInitialized = false;
      this.lastGlobalUpdate = null;
      this.pendingInvalidations.clear();
      this._pendingEmojiLoads = null;
      this._loadingServerIds.clear();
      lookups.hits = 0;
      lookups.misses = 0;
      this._personalEmojiLoadedAt = 0;
      this._personalEmojiProfileId = null;

      debug.log('Emoji cache reset');
    },
  },
});