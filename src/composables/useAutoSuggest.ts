import { ref, computed, nextTick, watch, onScopeDispose } from 'vue';
import type { Ref } from 'vue';
import { useEmojiCacheStore } from '@/stores/useEmojiCache';
import { useServerChannelStore } from '@/stores/useServerChannel';
import { memberDirectory } from '@/services/memberDirectory';
import { useInstanceSettingsStore } from '@/stores/useInstanceSettings';
import { userDataService } from '@/services/userDataService';
import { activityPubService } from '@/services/activityPubService';
import { roleService } from '@/services/RoleService';
import { useServerPermissions } from '@/composables/useServerPermissions';
import { useUnifiedEmoji } from '@/services/unifiedEmojiService';
import { ensureEmojiDataLoaded } from '@/composables/useEmojiLoader';
import { customEmojiIndex, searchCustomIndex } from '@/services/emojiSearchIndex';
import type { SuggestionItem, SuggestionPosition } from '@/components/AutoSuggest.vue';
import { debug } from '@/utils/debug';
import { cssZoom, styleRect, styleViewport } from '@/utils/appZoom';
import { supabase } from '@/supabase';
import {
  clearBridgedUsersCache,
  fetchBridgedChannelUsers,
  bridgedUserKey,
  type BridgedChannelUser,
} from '@/services/bridgedChannelUsersService';
import { runtimeConfig } from '@/services/runtimeConfig';
import { useFrequentEmojis } from '@/composables/useFrequentEmojis';
import { useChannelMessagePermissions } from '@/composables/useChannelMessagePermissions';
import { useExternalEmojiPolicy } from '@/composables/useExternalEmojiPolicy';
import { matrixMentionToken, parseMatrixId } from '@/utils/matrixMentions';
import { discordEmojiCdnUrl, discordEmojiRefFromPicked, discordEmojiToken } from '@/utils/discordEmoji';
import { getEmojiShortcodeForInsert } from '@/services/emojiShortcodeResolver';
import { HERE_MENTION_TOKEN, HERE_ROLE_ID } from '@/utils/hereMention';
import { isMassMentionWord } from '@/utils/massMentions';
import { isImeKeyEvent } from '@/utils/editorShortcuts';
import { normalizeSearchText } from '@/utils/searchTokens';
import { useT } from '@/composables/useT';
import { emoticonEmoji } from '@/utils/emoticons';
import { isForumChannel } from '@/utils/forumChannel';
import { emoticonPreferences } from '@/composables/useVisualTheme';
import {
  flattenBotCommands,
  getChannelBotCommands,
  type BotCommandBot,
  type BotCommandOption,
  type ChannelBotCommand,
  type FlatBotCommand,
} from '@/services/botCommandService';

export { clearBridgedUsersCache };

// Bridge bot presence is a server-level fact; cached per server id.
const bridgeBotCheckCache = new Map<string, { hasBridge: boolean; timestamp: number }>();
const BRIDGE_BOT_CHECK_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
/** Postgres: the select names a column the instance lacks; PostgREST answers 400 with it. */
const UNDEFINED_COLUMN = '42703';

// In-flight checks per server id; concurrent callers share one request.
const bridgeBotCheckPending = new Map<string, Promise<boolean>>();

export interface AutoSuggestTrigger {
  char: string;
  pattern: RegExp;
  type: 'emoji' | 'mention' | 'command' | 'channel';
}

export interface AutoSuggestState {
  isActive: boolean;
  triggerType: 'emoji' | 'mention' | 'command' | 'channel' | null;
  query: string;
  triggerPosition: number;
  selectedIndex: number;
  position: SuggestionPosition;
}

export interface AutoSuggestConfig {
  mode: 'chat' | 'activitypub';
  enableEmojis?: boolean;
  enableMentions?: boolean;
  /** '#' suggests the current server's channels (server chat only, not DMs). */
  enableChannels?: boolean;
  /** '/' suggests slash commands (chat mode). Off in message edits: a command acts on the composer. */
  enableCommands?: boolean;
  /** '/poll' is offered while this returns true. */
  pollsEnabled?: () => boolean;
  /** /rolemenu: a channel of a server this instance hosts. */
  roleMenusEnabled?: () => boolean;
  /** Server channel the text goes to; without USE_EXTERNAL_EMOJIS there, only its server's custom emoji are offered. */
  channelId?: () => string | null | undefined;
  /**
   * Server channel, and thread within it, whose bots' commands '/' offers after the built-ins.
   * Null in DMs, draft threads and message edits.
   */
  botCommandTarget?: () => BotCommandTarget | null;
  maxSuggestions?: number;
}

export interface BotCommandTarget {
  channelId: string;
  threadId: string | null;
  /** A channel of a copy: its commands are the host's. */
  remote?: boolean;
}

/** A bot command picked from the '/' list, waiting for its option values. */
export interface ActiveBotCommand {
  command: ChannelBotCommand;
  path: string[];
  fullName: string;
  options: BotCommandOption[];
  bot: BotCommandBot;
  channelId: string;
  threadId: string | null;
  remote: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A target names stored rows: draft threads ('draft:<id>') and optimistic ids are not uuids. */
export function isBotCommandTarget(target: BotCommandTarget | null | undefined): target is BotCommandTarget {
  if (!target || !UUID_RE.test(target.channelId)) return false;
  return target.threadId === null || UUID_RE.test(target.threadId);
}

interface RichTextEditorRef {
  getCursorPosition?: () => number;
  focus?: () => void;
  insertTextAtCursor?: (text: string) => void;
  $el?: HTMLElement;
}

type InputElementType = HTMLTextAreaElement | HTMLInputElement | RichTextEditorRef | any;

/** Rect the popup anchors to, CSS px: the caret line, or the input box when no caret rect exists. */
export interface SuggestionAnchorRect {
  left: number;
  top: number;
  bottom: number;
}

const POPUP_GAP = 4;
const VIEWPORT_INSET = 16;

/** DOM element of a textarea, an input, or a component ref exposing `$el` (RichTextEditor). */
export function inputDomElement(input: InputElementType | null | undefined): HTMLElement | null {
  if (!input) return null;
  if (typeof HTMLElement !== 'undefined' && input instanceof HTMLElement) return input;
  const el = (input as RichTextEditorRef).$el;
  return el && typeof el.getBoundingClientRect === 'function' ? el : null;
}

/**
 * Caret rect of a contenteditable `el` when the selection sits inside it,
 * else the box of `el`. Textareas and inputs expose no caret rect; x is
 * estimated at 8 px per character of the text before the caret.
 */
export function suggestionAnchorRect(el: HTMLElement): SuggestionAnchorRect {
  const box = styleRect(el);

  if ('selectionStart' in el && typeof (el as HTMLTextAreaElement).selectionStart === 'number') {
    const field = el as HTMLTextAreaElement;
    const before = (field.value ?? '').slice(0, field.selectionStart ?? 0);
    return { left: Math.max(box.left, box.left + before.length * 8 - 100), top: box.top, bottom: box.bottom };
  }

  const selection = el.ownerDocument.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    if (el.contains(range.startContainer)) {
      const caret = range.cloneRange();
      caret.collapse(true);
      // A collapsed range at a text-node boundary can report an empty rect;
      // getClientRects()[0] then carries the line box.
      const rects = caret.getClientRects?.();
      const rect = rects && rects.length > 0 ? rects[0] : caret.getBoundingClientRect?.();
      if (rect && (rect.top !== 0 || rect.bottom !== 0 || rect.left !== 0)) {
        const z = cssZoom();
        return { left: rect.left / z, top: rect.top / z, bottom: rect.bottom / z };
      }
    }
  }

  return { left: box.left, top: box.top, bottom: box.bottom };
}

/**
 * Popup origin in CSS px: below the anchor, above it when the space
 * below cannot hold the popup, on the roomier side when neither can.
 * x starts 12 px left of the anchor and is clamped to the viewport inset.
 */
export function placeSuggestionPopup(
  anchor: SuggestionAnchorRect,
  popup: { width: number; height: number },
  viewport: { width: number; height: number },
): SuggestionPosition {
  const below = anchor.bottom + POPUP_GAP;
  const above = anchor.top - POPUP_GAP - popup.height;
  const fitsBelow = below + popup.height <= viewport.height - VIEWPORT_INSET;
  const fitsAbove = above >= VIEWPORT_INSET;

  let y: number;
  if (fitsBelow) y = below;
  else if (fitsAbove) y = above;
  else y = viewport.height - anchor.bottom >= anchor.top ? below : Math.max(VIEWPORT_INSET, above);

  const maxX = viewport.width - popup.width - VIEWPORT_INSET;
  const x = Math.max(VIEWPORT_INSET, Math.min(anchor.left - 12, maxX));

  return { x, y };
}

export function useAutoSuggest(
  inputElement: Ref<InputElementType | null>,
  getCurrentText?: () => string,
  updateText?: (newText: string, cursorPosition?: number) => void,
  config: AutoSuggestConfig = { mode: 'chat' }
) {
  const emojiCacheStore = useEmojiCacheStore();
  const serverChannelStore = useServerChannelStore();
  const { hasCurrentUserPermission, Permission, isCurrentUserServerOwner } = useServerPermissions();
  const { searchEmojiHits, unicodeToShortcode, isLoaded: unifiedLoaded, isNativePack, getTwemojiUrl } = useUnifiedEmoji();
  const { frequentEmojis } = useFrequentEmojis();
  const { restricted: externalRestricted, serverId: policyServerId } =
    useExternalEmojiPolicy(() => config.channelId?.() ?? null);
  const { canMentionEveryone } = useChannelMessagePermissions(
    () => serverChannelStore.currentServerId,
    () => config.channelId?.() ?? serverChannelStore.currentChannelId,
  );

  const finalConfig = {
    enableEmojis: true,
    enableMentions: true,
    enableChannels: false,
    enableCommands: true,
    maxSuggestions: 10,
    ...config,
    mode: config.mode || 'chat'
  } as Required<AutoSuggestConfig>;

  const state = ref<AutoSuggestState>({
    isActive: false,
    triggerType: null,
    query: '',
    triggerPosition: 0,
    selectedIndex: 0,
    position: { x: 0, y: 0 }
  });

  // Active parameterized command (e.g. /gif waiting for query input)
  const activeCommand = ref<{ name: string; params: { name: string; description: string }[] } | null>(null);
  // Bot command waiting for its options. Separate from activeCommand: a bot command named like
  // a built-in never reaches the built-in's handling.
  const activeBotCommand = ref<ActiveBotCommand | null>(null);
  const { t } = useT();

  // Bot commands of the target the last '/' was typed in.
  const botCommands = ref<{ key: string; items: FlatBotCommand[] } | null>(null);
  let botCommandsRequest = 0;

  // Search results, ActivityPub mode only.
  const activityPubUsers = ref<any[]>([]);

  // Chat mode, a server whose member list is windowed: members the instance found for a
  // query, so a member this client has not loaded is suggested like any other.
  const serverMemberMatches = ref<{ serverId: string; query: string; ids: string[] } | null>(null);
  let memberSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let memberSearchSeq = 0;
  const MEMBER_SEARCH_MS = 150;

  const searchServerMembersDebounced = (serverId: string | null, rawQuery: string) => {
    if (memberSearchTimer) clearTimeout(memberSearchTimer);
    memberSearchTimer = null;
    const query = rawQuery.trim();
    const seq = ++memberSearchSeq;
    if (!serverId || !query || memberDirectory.serverId !== serverId || memberDirectory.mode !== 'windowed') return;
    memberSearchTimer = setTimeout(async () => {
      memberSearchTimer = null;
      try {
        const found = await memberDirectory.searchMembers(serverId, query, finalConfig.maxSuggestions);
        // The latest query wins.
        if (seq !== memberSearchSeq || !found) return;
        serverMemberMatches.value = { serverId, query, ids: found.map(m => m.id) };
      } catch (error) {
        debug.warn('Member search failed:', error);
      }
    }, MEMBER_SEARCH_MS);
  };
  
  // Bridged people, fetched from bot-gateway.
  const bridgedUsers = ref<BridgedChannelUser[]>([]);
  const bridgedUsersLoaded = ref(false);
  const bridgedUsersChannelId = ref<string | null>(null);

  // Server roles for @role mentions
  const serverRoles = ref<any[]>([]);
  const serverRolesLoaded = ref(false);
  const serverRolesServerId = ref<string | null>(null);

  const triggers: AutoSuggestTrigger[] = [];
  
  if (finalConfig.enableEmojis) {
    // The `(?<=^|[^a-zA-Z0-9_+\\-])` lookbehind restricts the match to a `:` that
    // opens a shortcode, and not one a backslash escapes. Without it the closing `:` of `:joy:` matches with an
    // empty capture group, and an empty query lists every cached custom emoji.
    // `:joy:` yields no match; `:joy` matches with query `joy`.
    triggers.push({
      char: ':',
      pattern: /(?<=^|[^a-zA-Z0-9_+\\-]):([a-zA-Z0-9_+-]*)$/,
      type: 'emoji'
    });
  }
  
  if (finalConfig.mode === 'chat' && finalConfig.enableCommands) {
    // Bot command names follow Discord: ^[-_\p{L}\p{N}]{1,32}$.
    triggers.push({
      char: '/',
      pattern: /^\/([\p{L}\p{N}_-]*)$/u,
      type: 'command'
    });
  }

  if (finalConfig.enableChannels && finalConfig.mode === 'chat') {
    triggers.push({
      char: '#',
      // Same shape as the parser's hashtag/channel token so what autocomplete
      // inserts is exactly what parseContentToMessageParts resolves. The lookbehind keeps
      // the whitespace before '#' out of the match: match.index is the '#', where the
      // insert starts.
      pattern: /(?<=^|\s)#([\p{L}\p{N}_-]*)$/u,
      type: 'channel'
    });
  }

  if (finalConfig.enableMentions) {
    triggers.push({
      char: '@',
      // \s* before $ tolerates trailing whitespace: contenteditable (ActivityPub Composer)
      // reports the cursor after a trailing space; textarea (chat) gives exact selectionStart.
      // The query is any text a display name holds. Chat filters known members, so it may run
      // over spaces, up to four words; ActivityPub searches the server per keystroke, one word.
      // Listed last: `@bob #dev` is a channel query, not a member named "bob #dev". U+FF20 is the
      // @ of a Japanese input mode. The lookbehind keeps the whitespace out of the
      // match: match.index is the @.
      pattern: finalConfig.mode === 'chat'
        ? /(?<=^|\s)[@＠]((?:[^\s@＠]+(?: [^\s@＠]+){0,3})?)\s*$/u
        : /(?<=^|\s)[@＠]([^\s@＠]*)\s*$/u,
      type: 'mention'
    });
  }

  // Server emojis plus the unified pack. Empty query is allowed: ":" alone lists
  // custom emojis. Ranking and tiers: emojiSearchIndex.
  const emojiSuggestions = computed((): SuggestionItem[] => {
    if (!finalConfig.enableEmojis || state.value.triggerType !== 'emoji') {
      return [];
    }
    
    ensureEmojiDataLoaded()

    const query = state.value.query.toLowerCase();
    const limit = finalConfig.maxSuggestions;
    type Ranked = { item: SuggestionItem; tier: number; len: number; kind: number; order: number };
    const ranked: Ranked[] = [];
    const customNames = new Set<string>();

    const customEntries = customEmojiIndex(emojiCacheStore.resolvedEmojis, serverChannelStore.currentServerId ?? null);
    const offered = externalRestricted.value
      ? customEntries.filter((entry) => entry.serverId === policyServerId.value)
      : customEntries;
    for (const hit of searchCustomIndex(offered, query, limit)) {
      const { emoji, serverName, name, order } = hit.item;
      customNames.add(name);
      ranked.push({
        item: {
          id: emoji.id,
          name: emoji.name,
          display_name: emoji.display_name,
          url: emoji.url,
          server_name: serverName,
          emoji,
        },
        tier: hit.tier,
        len: hit.matched.length,
        kind: 0,
        order,
      });
    }

    // Discord emoji have no emojis row; the recent list is their only source.
    // They insert as `:discord:[a:]<name>:<id>:`.
    const seenDiscord = new Set<string>();
    frequentEmojis.value.forEach((recent, order) => {
      if (externalRestricted.value) return;
      const ref = discordEmojiRefFromPicked(recent);
      if (!ref) return;
      const lower = ref.name.toLowerCase();
      if (!lower.includes(query)) return;
      const token = discordEmojiToken(ref);
      if (seenDiscord.has(token)) return;
      seenDiscord.add(token);
      const url = discordEmojiCdnUrl(ref);
      ranked.push({
        item: {
          id: token,
          name: ref.name,
          display_name: ref.name,
          url,
          server_name: 'Discord',
          emoji: { id: token, name: ref.name, url, domain: 'discord.com' },
        },
        tier: lower === query ? 0 : lower.startsWith(query) ? 1 : 3,
        len: lower.length,
        kind: 0,
        order,
      });
    });

    // Unified pack: twemoji or native, per pack selection.
    type UnifiedHit = ReturnType<typeof searchEmojiHits>[number];
    const unifiedItem = (hit: UnifiedHit, shown: string): SuggestionItem => {
      const emoji = hit.item.emoji;
      const svgUrl = isNativePack.value ? null : getTwemojiUrl(emoji.unicode);
      return {
        id: emoji.unicode || emoji.shortcode,
        name: shown,
        display_name: emoji.description || shown,
        url: isNativePack.value ? undefined : svgUrl || undefined,
        native: isNativePack.value || !svgUrl ? emoji.unicode : undefined,
        server_name: t('server.emojis'),
        emoji: {
          id: emoji.unicode || emoji.shortcode,
          name: shown,
          url: svgUrl || undefined,
          native: emoji.unicode,
          source: 'unified'
        }
      };
    };
    if (unifiedLoaded.value && query.length >= 2) {
      for (const hit of searchEmojiHits(query, limit)) {
        // Listed before a custom emoji of the same name, which is `name~1` in text: the bare
        // `:name:` is the default's (emojiShortcodeResolver.customEmojiIndex).
        const sharesCustomName = hit.item.names.some(n => customNames.has(n));
        ranked.push({
          item: unifiedItem(hit, hit.tier <= 1 ? hit.matched : hit.item.label),
          tier: hit.tier,
          len: hit.matched.length,
          kind: sharesCustomName ? -1 : 1,
          order: hit.item.order,
        });
      }
    }

    // A query that with its colon is an emoticon (`:P`, `:D`) lists that emoticon's emoji first,
    // as the text converts to it on send. Not alone: a list of one would take Enter from a
    // message that needs no pick.
    const emoticonUnicode = ranked.length > 0 && unifiedLoaded.value && emoticonPreferences().convertSent
      ? emoticonEmoji(`:${state.value.query}`)
      : undefined;
    if (emoticonUnicode) {
      const hit = searchEmojiHits(unicodeToShortcode(emoticonUnicode) ?? '', 1)[0];
      if (hit && hit.item.emoji.unicode === emoticonUnicode) {
        ranked.push({ item: unifiedItem(hit, hit.item.label), tier: -1, len: 0, kind: 0, order: 0 });
      }
    }

    return ranked
      .sort((a, b) => a.tier - b.tier || a.len - b.len || a.kind - b.kind || a.order - b.order)
      .slice(0, limit)
      .map(r => r.item);
  });

  const mentionSuggestions = computed((): SuggestionItem[] => {
    if (!finalConfig.enableMentions || state.value.triggerType !== 'mention') {
      return [];
    }
    // Chat mode filters on the query; ActivityPub renders search results, empty until they arrive.
    const query = normalizeSearchText(state.value.query || '');
    if (finalConfig.mode === 'chat' && !query) {
      return [];
    }

    if (finalConfig.mode === 'chat') {
      // Candidates are scoped to the current server's members.
      const suggestions: SuggestionItem[] = [];
      let usersToSearch: any[] = [];

      const currentServerId = serverChannelStore.currentServerId;
      
      debug.log(`AutoSuggest: bridgedUsers count = ${bridgedUsers.value.length}, loaded = ${bridgedUsersLoaded.value}`);
      
      if (currentServerId) {
        usersToSearch = userDataService.getUsersInContext(currentServerId);
        debug.log(`AutoSuggest: Using server context ${currentServerId}, found ${usersToSearch.length} server members`);
      } else {
        // No server context: fall back to every known user.
        usersToSearch = userDataService.getAllUsers();
        debug.log(`AutoSuggest: No server context, falling back to all users (${usersToSearch.length} total)`);
      }

      const seenUsers = new Set<string>();

      // Members the instance found. Matches for the query as it stands are taken as found;
      // matches for an earlier query stay while they still match, until the answer arrives.
      const found = serverMemberMatches.value;
      const foundNow = new Set<string>();
      if (found && found.serverId === currentServerId) {
        const current = found.query === (state.value.query || '').trim();
        const loaded = new Set(usersToSearch.map(u => u.id));
        for (const id of found.ids) {
          const userData = userDataService.getUser(id);
          if (!userData) continue;
          if (current) foundNow.add(id);
          if (!loaded.has(id)) usersToSearch = [...usersToSearch, userData];
        }
      }
      
      for (const userData of usersToSearch) {
        if (seenUsers.has(userData.id)) {
          continue;
        }
        seenUsers.add(userData.id);
        
        const displayName = normalizeSearchText(userData.displayName || '');
        const usernameStr = normalizeSearchText(userData.username || '');

        if (foundNow.has(userData.id) || displayName.includes(query) || usernameStr.includes(query)) {
          const isLocal = userData.isLocal;
          const currentDomain = runtimeConfig.domain as string;
          const userDomain = userData.domain || currentDomain;
          // A bare @everyone or @here is the mass mention; a user of that name keeps the host.
          const bare = isLocal && !isMassMentionWord(userData.username);
          const displayText = bare ? `@${userData.username}` : `@${userData.username}@${userDomain}`;
          
          const mentionText = `@${userData.id}@${userDomain}`;

          suggestions.push({
            id: userData.id,
            display_name: userData.displayName,
            username: userData.username,
            avatar: userData.avatarUrl,
            display_text: displayText, // shown in the input
            mention_text: mentionText, // persisted to the DB
            user: userData
          });
        }
      }
      
      // NOTE: the bridge bot check runs in handleInput on '@'; this list stays empty until then.
      for (const bridgedUser of bridgedUsers.value) {
        const bridgedKey = bridgedUserKey(bridgedUser);
        if (seenUsers.has(bridgedKey)) {
          continue;
        }
        seenUsers.add(bridgedKey);
        
        const displayName = normalizeSearchText(bridgedUser.displayName || '');
        const usernameStr = normalizeSearchText(bridgedUser.username || '');
        
        if (displayName.includes(query) || usernameStr.includes(query)) {
          const matrix = bridgedUser.source === 'matrix' ? parseMatrixId(bridgedUser.id) : null;
          // Discord `@d!ID:username`; Matrix `<@matrix:URI-encoded MXID>`.
          const mentionText = bridgedUser.source === 'matrix' ? matrixMentionToken(bridgedUser.id) : `@d!${bridgedUser.id}:${bridgedUser.username}`;
          if (!mentionText) continue;
          
          suggestions.push({
            id: bridgedKey,
            display_name: bridgedUser.displayName,
            username: bridgedUser.username,
            avatar: bridgedUser.avatarUrl,
            display_text: `@${bridgedUser.username}`,
            mention_text: mentionText,
            isBridged: true,
            bridgeSource: bridgedUser.source || 'discord',
            user: {
              id: bridgedUser.id,
              username: bridgedUser.username,
              displayName: bridgedUser.displayName,
              avatarUrl: bridgedUser.avatarUrl,
              domain: matrix?.domain || 'discord.com',
              isLocal: false
            }
          });
        }
      }

      // MENTION_EVERYONE covers @everyone, @here and roles not marked mentionable, resolved in
      // this channel as handle_role_mention_notifications resolves it.
      const canMentionAll = canMentionEveryone.value;
      for (const role of serverRoles.value) {
        if (!canMentionAll && (role.is_default || !role.mentionable)) continue;

        const roleName = normalizeSearchText(role.name || '');
        
        if (roleName.includes(query)) {
          suggestions.push({
            id: `role:${role.id}`,
            display_name: role.name,
            username: role.name,
            avatar: undefined,
            display_text: `@${role.name}`,
            mention_text: `@role:${role.id}`,
            isRole: true,
            roleColor: role.color || (role.is_default ? '#99AAB5' : undefined),
            role: role
          });
        }
      }
      if (canMentionAll && currentServerId && HERE_ROLE_ID.includes(query)) {
        suggestions.push({
          id: `role:${HERE_ROLE_ID}`,
          display_name: HERE_ROLE_ID,
          username: HERE_ROLE_ID,
          avatar: undefined,
          display_text: `@${HERE_ROLE_ID}`,
          mention_text: HERE_MENTION_TOKEN,
          isRole: true,
          roleColor: '#99AAB5',
        });
      }

      // Final dedup by id across users, bridged users and roles.
      const uniqueSuggestions = suggestions.filter((item, index, self) => 
        index === self.findIndex(s => s.id === item.id)
      );

      return uniqueSuggestions
        .sort((a, b) => {
          // Roles first, then users
          if (a.isRole && !b.isRole) return -1;
          if (!a.isRole && b.isRole) return 1;
          
          const aDisplay = normalizeSearchText(a.display_name || '');
          const bDisplay = normalizeSearchText(b.display_name || '');
          const aUsername = normalizeSearchText(a.username || '');
          const bUsername = normalizeSearchText(b.username || '');

          if (aDisplay === query || aUsername === query) return -1;
          if (bDisplay === query || bUsername === query) return 1;

          if (aDisplay.startsWith(query) || aUsername.startsWith(query)) return -1;
          if (bDisplay.startsWith(query) || bUsername.startsWith(query)) return 1;

          return 0;
        })
        .slice(0, finalConfig.maxSuggestions);
        
    } else if (finalConfig.mode === 'activitypub') {
      // ActivityPub: search results are used unfiltered; there is no server scope.
      // RPC search_federated_users returns user_id, not id; DisplayName and cache priming key on it.
      return activityPubUsers.value.map(user => {
        const profileId = (user as { user_id?: string }).user_id ?? (user as { id?: string }).id ?? '';
        let handle = user.handle || `@${user.username}${!user.is_local && user.domain ? '@' + user.domain : ''}`;
        if (!handle.startsWith('@')) {
          handle = '@' + handle;
        }
        return {
          id: profileId,
          display_name: user.display_name,
          username: user.username,
          avatar: user.avatar_url,
          handle: handle,
          user: user
        };
      }).filter(s => s.id).slice(0, finalConfig.maxSuggestions);
    }

    return [];
  });

  interface SlashCommand {
    id: string;
    name: string;
    /** vue-i18n key; also the description of the query parameter when `params` is set. */
    descriptionKey: string;
    permission: string;
    params?: { name: string }[];
    /** Optional instance-setting gate; command is hidden when this returns false. */
    enabled?: () => boolean;
  }

  const instanceSettings = useInstanceSettingsStore();

  const SLASH_COMMANDS: SlashCommand[] = [
    { id: 'cmd:kick', name: 'kick', descriptionKey: 'autoSuggest.commands.kick', permission: 'KICK_MEMBERS' },
    { id: 'cmd:ban', name: 'ban', descriptionKey: 'autoSuggest.commands.ban', permission: 'BAN_MEMBERS' },
    { id: 'cmd:gif', name: 'gif', descriptionKey: 'autoSuggest.commands.gif', permission: '', params: [{ name: 'query' }] },
    { id: 'cmd:sticker', name: 'sticker', descriptionKey: 'autoSuggest.commands.sticker', permission: '', params: [{ name: 'query' }] },
    { id: 'cmd:clip', name: 'clip', descriptionKey: 'autoSuggest.commands.clip', permission: '', params: [{ name: 'query' }], enabled: () => instanceSettings.gifClipsEnabled },
    { id: 'cmd:meme', name: 'meme', descriptionKey: 'autoSuggest.commands.meme', permission: '', params: [{ name: 'query' }], enabled: () => instanceSettings.gifMemesEnabled },
    { id: 'cmd:aiemoji', name: 'aiemoji', descriptionKey: 'autoSuggest.commands.aiemoji', permission: '', params: [{ name: 'query' }], enabled: () => instanceSettings.gifAiEmojisEnabled },
    { id: 'cmd:poll', name: 'poll', descriptionKey: 'polls.createTitle', permission: '', enabled: () => finalConfig.pollsEnabled?.() === true },
    { id: 'cmd:rolemenu', name: 'rolemenu', descriptionKey: 'autoSuggest.commands.rolemenu', permission: 'MANAGE_ROLES', enabled: () => finalConfig.roleMenusEnabled?.() === true },
  ];

  const currentBotTarget = (): BotCommandTarget | null => {
    const target = finalConfig.botCommandTarget?.() ?? null;
    return isBotCommandTarget(target) ? target : null;
  };
  const botTargetKey = (target: BotCommandTarget) => `${target.channelId}:${target.threadId ?? ''}${target.remote ? ':remote' : ''}`;

  // Asked on every '/' keystroke; botCommandService answers from its 60 s cache.
  /**
   * The instance's emoji and the viewer's own, into the emoji cache `:name` reads. Server emoji
   * load with their server; these two groups load here and in the pickers. The store skips the
   * request while its copy is fresh.
   */
  const loadOwnEmojis = async () => {
    let profileId: string | null = null;
    try {
      const { authContextService } = await import('@/services/AuthContextService');
      profileId = (await authContextService.getCurrentContext()).profileId ?? null;
    } catch {
      // Signed out or not ready: the instance group alone.
    }
    try {
      await emojiCacheStore.loadPersonalEmojis(profileId);
    } catch (err) {
      debug.warn('Failed to load instance and personal emoji:', err);
    }
  };

  const loadBotCommands = (target: BotCommandTarget) => {
    const key = botTargetKey(target);
    const request = ++botCommandsRequest;
    void getChannelBotCommands(target.channelId, target.threadId, target.remote === true).then((commands) => {
      if (request !== botCommandsRequest) return;
      botCommands.value = { key, items: flattenBotCommands(commands) };
    });
  };

  const botCommandSuggestions = (query: string): SuggestionItem[] => {
    const target = currentBotTarget();
    const loaded = botCommands.value;
    if (!target || !loaded || loaded.key !== botTargetKey(target)) return [];
    // A command whose name holds the query, then every command of a bot whose name starts with it:
    // "/ody" lists Ody's commands.
    const byName = (item: (typeof loaded.items)[number]) => item.command.name.toLowerCase().includes(query);
    const byBot = (item: (typeof loaded.items)[number]) => {
      if (!query) return false;
      const bot = item.command.bot;
      return [bot.username, bot.display_name].some(name => name?.trim().toLowerCase().startsWith(query));
    };
    return [...loaded.items.filter(byName), ...loaded.items.filter(item => !byName(item) && byBot(item))]
      .map(item => {
        const bot = item.command.bot;
        return {
          id: `botcmd:${item.command.id}:${item.path.join(' ')}`,
          name: item.fullName,
          display_name: `/${item.fullName}`,
          description: item.description,
          isCommand: true,
          isBotCommand: true,
          botCommand: item,
          botName: bot.display_name?.trim() || bot.username,
          botId: bot.id,
          avatar: bot.avatar_url || '/default_avatar.webp',
        };
      });
  };

  const commandSuggestions = computed((): SuggestionItem[] => {
    if (state.value.triggerType !== 'command') return [];
    const query = (state.value.query || '').toLowerCase();
    const isOwner = isCurrentUserServerOwner.value;
    const builtIns = SLASH_COMMANDS
      .filter(cmd => {
        if (!cmd.name.includes(query)) return false;
        if (cmd.enabled && !cmd.enabled()) return false;
        if (!cmd.permission) return true;
        if (isOwner) return true;
        return hasCurrentUserPermission(Permission[cmd.permission as keyof typeof Permission]);
      })
      .map(cmd => ({
        id: cmd.id,
        name: cmd.name,
        display_name: `/${cmd.name}`,
        description: t(cmd.descriptionKey),
        isCommand: true,
        commandParams: cmd.params?.map(param => ({ name: param.name, description: t(cmd.descriptionKey) })),
      }));
    return [...builtIns, ...botCommandSuggestions(query)];
  });

  // Membership-scoped: the store holds channels only for servers the user belongs to.
  const channelSuggestions = computed((): SuggestionItem[] => {
    if (!finalConfig.enableChannels || state.value.triggerType !== 'channel') return [];
    const serverId = serverChannelStore.currentServerId;
    if (!serverId) return [];

    const query = state.value.query.toLowerCase();
    return serverChannelStore.channels
      .filter(c => (c.type === 0 || isForumChannel(c)) && c.name.toLowerCase().includes(query))
      .slice(0, finalConfig.maxSuggestions)
      .map(c => ({
        id: c.id,
        name: c.name,
        display_name: `#${c.name}`,
        description: c.description,
        isChannel: true,
        serverId: c.server_id || serverId,
      }));
  });

  const suggestions = computed((): SuggestionItem[] => {
    switch (state.value.triggerType) {
      case 'emoji':
        return emojiSuggestions.value;
      case 'mention':
        return mentionSuggestions.value;
      case 'command':
        return commandSuggestions.value;
      case 'channel':
        return channelSuggestions.value;
      default:
        return [];
    }
  });

  const headerText = computed((): string => {
    switch (state.value.triggerType) {
      case 'emoji':
        return t('server.emojis');
      case 'command':
        return t('bots.commands.header');
      case 'channel':
        return t('server.channels');
      case 'mention':
        if (finalConfig.mode === 'chat') {
          const currentServerId = serverChannelStore.currentServerId;
          return currentServerId ? t('autoSuggest.headers.serverMembers') : t('autoSuggest.headers.users');
        }
        return t('autoSuggest.headers.users');
      default:
        return '';
    }
  });

  let currentSearchAbortController: AbortController | null = null;
  let currentSearchQuery = '';
  
  // Result is cached per server for BRIDGE_BOT_CHECK_CACHE_TTL; concurrent calls share one query.
  const hasBridgeBots = async (serverId: string | null): Promise<boolean> => {
    if (!serverId) {
      return false;
    }
    
    const cached = bridgeBotCheckCache.get(serverId);
    if (cached && Date.now() - cached.timestamp < BRIDGE_BOT_CHECK_CACHE_TTL) {
      return cached.hasBridge;
    }
    
    const pendingRequest = bridgeBotCheckPending.get(serverId);
    if (pendingRequest) {
      debug.log(`Bridge bot check already pending for server ${serverId}, reusing request`);
      return pendingRequest;
    }
    
    const requestPromise = (async () => {
      try {
        const readBots = (columns: string) => supabase
          .from('bot_server_permissions')
          // eslint-disable-next-line no-restricted-syntax -- reads bot_type and bridge_platform; draws no bot
          .select(`bot:bots(${columns})`)
          .eq('server_id', serverId)
          .eq('is_active', true);
        let { data, error } = await readBots('id, bot_type, bridge_platform');
        // bots.bridge_platform is 1.9.8 (20261117900001); the native app also opens older instances.
        if (error?.code === UNDEFINED_COLUMN) ({ data, error } = await readBots('id, bot_type'));
        
        if (error) {
          debug.warn('Failed to check for bridge bots:', error);
          // Negative result is cached; a failing query repeats at most once per TTL.
          bridgeBotCheckCache.set(serverId, { hasBridge: false, timestamp: Date.now() });
          return false;
        }
        
        // Matrix bridge bots carry bridge_platform and no bot_type (20261117900001). RLS hides a
        // private bot's row from members other than its owner: it may be a bridge, and the
        // bridged-users endpoint answers for it.
        const bridgeBots = (data || []).filter((perm: any) =>
          !perm.bot || perm.bot.bot_type === 'bridge' || perm.bot.bridge_platform != null);
        const hasBridge = bridgeBots.length > 0;
        
        bridgeBotCheckCache.set(serverId, { hasBridge, timestamp: Date.now() });
        
        if (hasBridge) {
          debug.log(`Server ${serverId} may have ${bridgeBots.length} bridge bot(s)`);
        }
        return hasBridge;
      } catch (error) {
        debug.warn('Error checking for bridge bots:', error);
        bridgeBotCheckCache.set(serverId, { hasBridge: false, timestamp: Date.now() });
        return false;
      } finally {
        bridgeBotCheckPending.delete(serverId);
      }
    })();
    
    bridgeBotCheckPending.set(serverId, requestPromise);
    
    return requestPromise;
  };

  // Called only when the server has bridge bots. Whether this channel has a bridge
  // mapping is decided by the API; absence yields an empty list.
  const fetchBridgedUsers = async (channelId: string) => {
    if (!channelId) {
      return;
    }

    try {
      const result = await fetchBridgedChannelUsers(channelId);
      if (channelId !== serverChannelStore.currentChannelId) return;
      bridgedUsers.value = result.users;
      bridgedUsersChannelId.value = channelId;
      bridgedUsersLoaded.value = true;
    } catch {
      if (channelId !== serverChannelStore.currentChannelId) return;
      bridgedUsers.value = [];
      bridgedUsersLoaded.value = true;
    }
  };

  const fetchServerRoles = async (serverId: string) => {
    if (!serverId) {
      serverRoles.value = [];
      return;
    }
    
    if (serverRolesLoaded.value && serverRolesServerId.value === serverId) {
      return;
    }
    
    try {
      const roles = await roleService.getRolesForServer(serverId);
      serverRoles.value = roles;
      serverRolesServerId.value = serverId;
      serverRolesLoaded.value = true;
      debug.log(`Loaded ${serverRoles.value.length} mentionable roles for server ${serverId}`);
    } catch (error) {
      debug.warn('Failed to fetch server roles:', error);
      serverRoles.value = [];
      serverRolesLoaded.value = true;
    }
  };

  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  
  const searchActivityPubUsersDebounced = (query: string) => {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => searchActivityPubUsers(query), 150);
  };

  // Latest query wins: earlier searches are aborted and stale results discarded.
  const searchActivityPubUsers = async (query: string) => {
    debug.log('[DEBUG] searchActivityPubUsers called:', { query, mode: finalConfig.mode });
    
    if (finalConfig.mode !== 'activitypub' || query.length < 1) {
      activityPubUsers.value = [];
      return;
    }

    if (currentSearchAbortController) {
      currentSearchAbortController.abort();
    }
    
    currentSearchAbortController = new AbortController();
    currentSearchQuery = query;

    try {
      debug.log('[DEBUG] searchActivityPubUsers: Calling activityPubService.searchUsers...');
      
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Search timeout after 5s')), 5000);
      });
      
      const searchPromise = activityPubService.searchUsers(query, finalConfig.maxSuggestions);
      
      const users = await Promise.race([searchPromise, timeoutPromise]);
      
      // Stale responses are dropped.
      if (query === currentSearchQuery) {
        debug.log('[DEBUG] searchActivityPubUsers: Got results:', users?.length || 0, 'users');
        activityPubUsers.value = users;
        // Primes userDataService so DisplayName resolves custom emoji shortcodes in the dropdown.
        for (const u of users || []) {
          const profileId = (u as { user_id?: string }).user_id ?? (u as { id?: string }).id;
          if (profileId) {
            userDataService.fetchUserProfile(profileId, true).catch(() => {});
          }
        }
      } else {
        debug.log('[DEBUG] searchActivityPubUsers: Ignoring stale results for:', query);
      }
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        debug.log('[DEBUG] searchActivityPubUsers: Search aborted');
        return;
      }
      debug.error('[DEBUG] searchActivityPubUsers: ERROR:', error);
      debug.error('Failed to search ActivityPub users:', error);
      // Clearing is scoped to the current query; a stale timed-out search must not
      // wipe fresh results.
      if (query === currentSearchQuery) {
        activityPubUsers.value = [];
      }
    }
  };

  const calculateCursorPosition = (): SuggestionPosition => {
    const el = inputDomElement(inputElement.value);
    if (!el) {
      return { x: 0, y: 0 };
    }

    const suggestionCount = suggestions.value.length;
    // px, matching AutoSuggest.vue styling.
    const headerHeight = finalConfig.enableEmojis || finalConfig.enableMentions ? 32 : 0;
    const itemHeight = 44;
    const maxHeight = 240;
    const padding = 8;
    const popupHeight = Math.min(headerHeight + (suggestionCount * itemHeight) + padding, maxHeight);
    const popupWidth = state.value.triggerType === 'command' ? 380 : 280;

    return placeSuggestionPopup(
      suggestionAnchorRect(el),
      { width: popupWidth, height: popupHeight },
      styleViewport(el),
    );
  };

  const dismissActiveCommand = () => {
    activeCommand.value = null;
  };

  const dismissBotCommand = () => {
    activeBotCommand.value = null;
  };

  const handleInput = (value: string, cursorPosition: number) => {
    const textBeforeCursor = value.substring(0, cursorPosition);
    // RichTextEditor emits \u00A0 for spaces and \s does not match it; normalized before matching.
    const normalizedForMatch = textBeforeCursor.replace(/\u00A0/g, ' ');
    
    debug.log('[DEBUG] handleInput called:', { value: value.substring(0, 50), cursorPosition, textBeforeCursor: textBeforeCursor.substring(textBeforeCursor.length - 20) });
    
    let foundTrigger = false;
    
    for (const trigger of triggers) {
      const match = normalizedForMatch.match(trigger.pattern);
      debug.log('[DEBUG] Checking trigger:', trigger.type, 'pattern:', trigger.pattern, 'match:', match);
      if (match && match.index !== undefined) {
        foundTrigger = true;
        const query = match[1] || '';
        
        debug.log('[DEBUG] Trigger found!', { type: trigger.type, query, matchIndex: match.index });
        
        // Each pattern's match starts at its trigger character.
        const triggerPosition = match.index;

        // An open popup keeps its position; the suggestions watcher re-places it
        // once per list change instead of forcing layout on every keystroke.
        const keepPosition = state.value.isActive && state.value.triggerType === trigger.type;
        state.value = {
          isActive: true,
          triggerType: trigger.type,
          query,
          triggerPosition,
          selectedIndex: 0,
          position: keepPosition ? state.value.position : calculateCursorPosition()
        };
        
        if (trigger.type === 'command') {
          const target = currentBotTarget();
          if (target) loadBotCommands(target);
        }

        if (trigger.type === 'emoji' && !keepPosition) void loadOwnEmojis();

        // Bridge bot check and role load run on '@', not on server change.
        if (trigger.type === 'mention' && finalConfig.mode === 'chat') {
          const serverId = serverChannelStore.currentServerId;
          const channelId = serverChannelStore.currentChannelId;
          
          if (serverId && serverId !== serverRolesServerId.value) {
            fetchServerRoles(serverId);
          }
          
          searchServerMembersDebounced(serverId, query);

          checkBridgeBotsIfNeeded(serverId).then(hasBridge => {
            if (hasBridge && channelId && channelId !== bridgedUsersChannelId.value) {
              fetchBridgedUsers(channelId);
            }
          }).catch(err => {
            debug.warn('Failed to check bridge bots:', err);
          });
        }
        
        debug.log('[DEBUG] State set to active:', state.value);

        if (trigger.type === 'mention' && finalConfig.mode === 'activitypub') {
          searchActivityPubUsersDebounced(query);
        }
        
        break;
      }
    }
    
    if (!foundTrigger && state.value.isActive) {
      debug.log('[DEBUG] No trigger found, closing suggestions');
      closeSuggestions();
    }
  };

  // Guards selectSuggestion against re-entry.
  const isSelecting = ref(false);

  const handleKeyDown = (event: KeyboardEvent): boolean => {    
    if (!state.value.isActive || suggestions.value.length === 0) {
      return false;
    }
    // Arrows pick IME candidates and Enter commits them while a composition is open.
    if (isImeKeyEvent(event)) return false;

    switch (event.key) {
      case 'ArrowUp':
        event.preventDefault();
        state.value.selectedIndex = Math.max(0, state.value.selectedIndex - 1);
        return true;
        
      case 'ArrowDown':
        event.preventDefault();
        state.value.selectedIndex = Math.min(suggestions.value.length - 1, state.value.selectedIndex + 1);
        return true;
        
      case 'Enter':
      case 'Tab':
        event.preventDefault();
        if (suggestions.value[state.value.selectedIndex]) {
          selectSuggestion(suggestions.value[state.value.selectedIndex]);
        }
        return true;
        
      case 'Escape':
        event.preventDefault();
        closeSuggestions();
        return true;
        
      default:
        return false;
    }
  };

  // Replaces the trigger text with the suggestion and returns the new text.
  const selectSuggestion = (suggestion: SuggestionItem): string => {
    if (isSelecting.value) {
      debug.log('Preventing duplicate selection');
      return '';
    }
    
    isSelecting.value = true;
    
    try {
      const currentText = getCurrentText ? getCurrentText() : '';
      
      const triggerStart = state.value.triggerPosition;
      
      // Trigger text runs over the query, which may hold spaces, to the next space, newline, or
      // end of text.
      const textFromTrigger = currentText.substring(triggerStart);
      const queryEnd = 1 + state.value.query.length;
      const endMatch = textFromTrigger.substring(queryEnd).match(/^[^\s\n]*/);
      const triggerLength = queryEnd + (endMatch ? endMatch[0].length : 0);
      const triggerEnd = triggerStart + triggerLength;
      
      debug.log('selectSuggestion detailed debug:', {
        currentText,
        triggerPosition: state.value.triggerPosition,
        query: state.value.query,
        triggerStart,
        triggerEnd,
        triggerLength,
        textToReplace: currentText.substring(triggerStart, triggerEnd),
        textBeforeTrigger: currentText.substring(0, triggerStart),
        textAfterTrigger: currentText.substring(triggerEnd)
      });
      
      let insertText = '';

      if (state.value.triggerType === 'command' && suggestion.isBotCommand) {
        closeSuggestions();
        const item = suggestion.botCommand as FlatBotCommand | undefined;
        const target = currentBotTarget();
        if (!item || !target) return currentText;
        activeCommand.value = null;
        activeBotCommand.value = {
          command: item.command,
          path: item.path,
          fullName: item.fullName,
          options: item.options,
          bot: item.command.bot,
          channelId: target.channelId,
          threadId: target.threadId,
          remote: target.remote === true,
        };
        if (updateText) {
          updateText('', 0);
        }
        return '';
      }

      if (state.value.triggerType === 'command' && suggestion.isCommand) {
        closeSuggestions();

        // Parameterized commands clear the input and enter command mode.
        if (suggestion.commandParams?.length) {
          activeCommand.value = { name: suggestion.name || '', params: suggestion.commandParams };
          if (updateText) {
            updateText('', 0);
          }
          return '';
        }

        // Bare commands dispatch 'harmony-command' and clear the trigger text.
        window.dispatchEvent(new CustomEvent('harmony-command', { detail: { command: suggestion.name } }));
        const clearedText = currentText.substring(0, triggerStart) + currentText.substring(triggerEnd);
        if (updateText) {
          updateText(clearedText.trim() ? clearedText : '', triggerStart);
        }
        return clearedText.trim() ? clearedText : '';
      }
      
      if (state.value.triggerType === 'channel') {
        insertText = `#${suggestion.name} `;
      } else if (state.value.triggerType === 'emoji') {
        // Unified emojis insert the unicode character; custom emojis their shortcode, with ~N
        // naming the Nth emoji of a shared name, as the emoji picker inserts them.
        if (suggestion.emoji?.source === 'unified' && (suggestion.native || suggestion.emoji?.native)) {
          insertText = (suggestion.native || suggestion.emoji.native) + ' ';
        } else if (suggestion.emoji) {
          insertText = getEmojiShortcodeForInsert({
            ...suggestion.emoji,
            display_name: suggestion.display_name ?? suggestion.emoji.display_name,
          }) + ' ';
        } else {
          insertText = `:${suggestion.name}: `;
        }
      } else if (state.value.triggerType === 'mention') {
        if (finalConfig.mode === 'activitypub') {
          // Matches what RichTextEditor renders as data-display-text:
          //   local users  → @username        (no domain)
          //   remote users → @username@domain
          if (suggestion.user?.is_local) {
            insertText = `@${suggestion.username} `;
          } else {
            insertText = (suggestion.handle || `@${suggestion.username}`) + ' ';
          }
          debug.log('ActivityPub mention insert:', {
            handle: suggestion.handle,
            username: suggestion.username,
            domain: suggestion.user?.domain,
            is_local: suggestion.user?.is_local,
            insertText
          });
        } else {
          // Chat mode inserts display_text; RichTextEditor resolves the user id when it
          // builds the mention element. Bridged and role mentions carry their own encoding.
          if (suggestion.isBridged && suggestion.mention_text) {
            insertText = suggestion.mention_text + ' '; // @d!ID:username
          } else if (suggestion.isRole && suggestion.mention_text) {
            insertText = suggestion.mention_text + ' '; // @role:UUID
          } else if (suggestion.display_text) {
            insertText = suggestion.display_text + ' '; // @username or @username@domain
          } else {
            insertText = `@${suggestion.username} `;
          }
        }
      }
      
      // A space already after the trigger text stands in for the inserted one.
      const after = currentText.substring(triggerEnd);
      const spaceFollows = insertText.endsWith(' ') && /^[ \u00A0]/.test(after);
      if (spaceFollows) insertText = insertText.slice(0, -1);
      const newText = currentText.substring(0, triggerStart) + insertText + after;

      // Cursor lands after the inserted text, past its trailing space.
      const newCursorPosition = triggerStart + insertText.length + (spaceFollows ? 1 : 0);
      
      debug.log('Final replacement:', { 
        insertText, 
        newText,
        oldLength: currentText.length,
        newLength: newText.length,
        newCursorPosition
      });
      
      if (updateText) {
        updateText(newText, newCursorPosition);
      }
      
      closeSuggestions();
      
      return newText;
    } finally {
      isSelecting.value = false;
    }
  };

  const closeSuggestions = () => {
    state.value.isActive = false;
    state.value.triggerType = null;
    state.value.query = '';
    state.value.selectedIndex = 0;
    activityPubUsers.value = [];
    serverMemberMatches.value = null;
    memberSearchSeq++;
    if (memberSearchTimer) clearTimeout(memberSearchTimer);
    memberSearchTimer = null;
  };

  const updatePosition = () => {
    if (state.value.isActive) {
      const next = calculateCursorPosition();
      const prev = state.value.position;
      if (next.x !== prev.x || next.y !== prev.y) state.value.position = next;
    }
  };

  // List length determines popup height, which determines the anchor point.
  watch(suggestions, () => {
    if (state.value.isActive) {
      nextTick(() => {
        updatePosition();
      });
    }
  });
  
  // Composable-local memo of the bridge bot check; null means unchecked.
  const currentServerHasBridgeBots = ref<boolean | null>(null);
  const currentServerIdForBridgeCheck = ref<string | null>(null);
  
  const checkBridgeBotsIfNeeded = async (serverId: string | null) => {
    if (!serverId) {
      currentServerHasBridgeBots.value = false;
      return false;
    }
    
    if (currentServerIdForBridgeCheck.value === serverId && currentServerHasBridgeBots.value !== null) {
      return currentServerHasBridgeBots.value;
    }
    
    if (currentServerIdForBridgeCheck.value !== serverId) {
      currentServerIdForBridgeCheck.value = serverId;
      currentServerHasBridgeBots.value = await hasBridgeBots(serverId);
    }
    
    return currentServerHasBridgeBots.value || false;
  };

  // Channel change invalidates the bridged user list; the refetch waits for the next '@'.
  watch(() => serverChannelStore.currentChannelId, (newChannelId) => {
    if (newChannelId !== bridgedUsersChannelId.value) {
      bridgedUsersLoaded.value = false;
      bridgedUsers.value = [];
      bridgedUsersChannelId.value = null;
      if (serverChannelStore.currentServerId !== currentServerIdForBridgeCheck.value) {
        currentServerHasBridgeBots.value = null;
        currentServerIdForBridgeCheck.value = null;
      }
    }
  });

  // Capture phase: scroll events of inner scrollers (the message list) do not
  // bubble to window.
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
  }

  onScopeDispose(() => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    }
  });

  return {
    state,
    suggestions,
    headerText,
    activeCommand,
    activeBotCommand,
    handleInput,
    handleKeyDown,
    selectSuggestion,
    closeSuggestions,
    dismissActiveCommand,
    dismissBotCommand,
    updatePosition
  };
}