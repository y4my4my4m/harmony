// Split out of the former monolithic src/types.ts. Import via '@/types'.
import type { RealtimeChannel } from '@supabase/supabase-js'
import type { Emoji } from './media'

export interface Server {
  id: string;
  name: string;
  description: string;
  owner: string;
  icon: string;
  banner?: string;
  /** Show `banner` above the channel list; the owner's choice. */
  sidebar_banner?: boolean;
  /** Rule titles shown in the invite accept flow; a copy of the welcome screen's rules when one exists. */
  rules?: string[];
  allow_cross_server_emojis: boolean;
  public: boolean;
  /** Discovery category id from SERVER_CATEGORIES; null when the owner has not chosen one. */
  category?: string | null;
  federation_enabled?: boolean;
  /** Listed in this instance's server directory for other instances; meaningful while public and federated. */
  federation_discoverable?: boolean;
  is_local_server?: boolean;
  /**
   * Domain part of a remote server's ActivityPub identity, e.g. `mony.dev`.
   * Selected by `useServerChannel.fetchServersForUser`, shown in the
   * server-tooltip on the main nav. Absent on local servers.
   */
  federation_domain?: string;
  /**
   * ActivityPub `inbox` URL for the (remote) server actor. Same provenance
   * as `federation_domain`.
   */
  federation_inbox_url?: string;
  /**
   * A copy's host federates polls in its channels (servers.federation_metadata.message_polls,
   * from the Group's harmony:polls); null or absent when it does not or the copy was not synced.
   */
  host_polls?: boolean | null;
  created_at?: string;
  folder_id?: string | null;
  position?: number;
  /** user_servers.muted: the rail hides the unread pill; mention badges remain. */
  muted?: boolean;
  /** user_servers.muted_until; null with `muted` mutes until unmuted. */
  muted_until?: string | null;
  /** Set by instance staff of the host: no new messages or members (staff_set_server_suspended). */
  suspended_at?: string | null;
  /** Shown to members in the suspension banner. */
  suspended_reason?: string | null;
}

export interface ServerFolder {
  id: string;
  user_id: string;
  name: string;
  color: string;
  position: number;
  is_expanded: boolean;
  created_at?: string;
  updated_at?: string;
  // Computed/joined data
  servers?: Server[];
}

/** A copy's channel or category as its home instance describes it; a key is absent when false. */
export interface ChannelHostFlags {
  messages?: boolean;
  voice?: boolean;
  private?: boolean;
}

export interface Channel {
  id: string;
  name: string;
  // type: 0 text, 1 voice, 15 forum (FORUM_CHANNEL_TYPE)
  type: number;
  // References channel_categories.id.
  // NOTE: the database column is `category`, not `category_id`.
  category: string | null;
  order: number;
  // Optional fields from database
  server_id?: string;
  description?: string;
  slowmode_seconds?: number;
  ap_id?: string;
  is_remote?: boolean;
  federation_status?: string;
  host_flags?: ChannelHostFlags;
}


export interface Category {
  id: string;
  name: string;
  order: number;
  server_id: string;
  expanded: boolean;
  host_flags?: ChannelHostFlags;
}
/**
 * Profile field (ActivityPub PropertyValue attachment).
 *
 * Backed by the `profiles.profile_fields` jsonb column. Federated out via
 * `toActivityPub.ts` as PropertyValue attachments on the actor; federated in
 * via `fromActivityPub.ts` from the same. `value` is HTML - a sanitized `<a>`
 * wrapper for URL-shaped values, plain text otherwise - and the display side
 * runs it through DOMPurify before injecting via v-html.
 */
export interface ProfileField {
  name: string;
  value: string;
  /** Mastodon-style link verification timestamp. Never set locally. */
  verified_at?: string | null;
}

/** Staff role of an account on its instance, as its actor's harmony:instanceRole names it. */
export type InstanceRole = 'admin' | 'moderator';

/**
 * A user inside the server/chat context: member lists, voice participants,
 * message authors, presence. Use Profile for ActivityPub/federation contexts
 * and the Supabase User from auth.getUser() for auth context.
 */
export interface User {
  id: string;
  username?: string;
  display_name?: string;
  avatar_url?: string;
  banner_url?: string;
  bio?: string;
  color?: string;
  is_admin?: boolean;
  is_moderator?: boolean;
  /** Staff role a remote account holds on its own instance. */
  instance_role?: InstanceRole | null;
  status: UserStatus;
  roles?: Role[]; // Server-specific roles
  created_at?: string;
  updated_at?: string;
  last_seen?: string;
  // Federation / profile fields surfaced by profile cards. Optional because
  // the chat-side `User` is built from a thinner slice of the profiles row.
  is_local?: boolean;
  domain?: string;
  followers_count?: number;
  following_count?: number;
  posts_count?: number;
  /** Custom name/value link rows shown in the profile view. */
  profile_fields?: ProfileField[];
  // Server activity fields shown in profile cards.
  message_count?: number;
  voice_time?: number;
  /** Ephemeral bridged person (not a Harmony profile row); id is `<bridge_source>:<bridge_id>`. */
  bridge_source?: BridgePlatform;
  /** Discord snowflake or Matrix MXID. */
  bridge_id?: string;
  bridge_joined_at?: string | null;
  bridge_custom_status?: { text: string; emoji: string | null } | null;
  /** The bridge reports this person's presence; `status` is meaningful only then. */
  bridge_presence?: boolean;
  accent_color?: string | null;
}

/**
 * Canonical user representation in the database/federation context: maps 1:1
 * with the profiles table and with ActivityPub actors. Used for federation,
 * profile pages, and follow relationships.
 */
export interface Profile {
  id: string;
  username: string;
  display_name?: string;
  bio?: string; // Include bio field
  avatar_url?: string;
  banner_url?: string; // Banner/header image
  domain?: string;
  status?: UserStatus;
  color?: string;
  is_admin?: boolean;
  is_moderator?: boolean;
  /** Staff role a remote account holds on its own instance. */
  instance_role?: InstanceRole | null;
  // ActivityPub fields
  federated_id?: string;
  ap_id?: string;
  followers_count?: number;
  following_count?: number;
  posts_count?: number;
  /** Custom name/value link rows. See ProfileField. */
  profile_fields?: ProfileField[];
  is_local?: boolean;
  created_at?: string;
  updated_at?: string;
  handle?: string;
  /** Actor URIs of this person's other accounts (ActivityPub alsoKnownAs). */
  also_known_as?: string[];
  /** Profile this account moved to; moved_to_uri is its actor URI (ActivityPub movedTo). */
  moved_to_id?: string | null;
  moved_to_uri?: string | null;
  moved_at?: string | null;
  // User preferences stored on the profile row (loaded by AppInitService /
  // useVisualTheme). Both fields are JSON blobs in Postgres.
  locale?: string;
  appearance_settings?: Record<string, unknown>;
}

export interface UserData {
  // Core identity
  id: string
  username: string
  /** @user or @user@domain - from profiles.web_handle */
  handle?: string
  displayName: string
  displayNameParts?: DisplayNamePart[] // Pre-resolved display name with inline emojis
  displayNameEmojis?: Array<{ id: string; name: string; url: string }> // Pinned emojis from federation_metadata

  // Profile data
  avatarUrl?: string
  bannerUrl?: string
  bio?: string
  color?: string
  domain?: string
  createdAt: string // When the user account was created
  updatedAt?: string // When the profile was last updated in database
  roles?: any[]
  isAdmin?: boolean
  isModerator?: boolean
  /** Staff role a remote account holds on its own instance (profiles.instance_role). */
  instanceRole?: InstanceRole | null
  /** A bot (public.bots) cached as a message author; never a member, mention target or presence. */
  isBot?: boolean
  messageCount?: number
  voiceTime?: number

  // Presence data (real-time)
  status: UserStatus
  customStatus?: CustomUserStatus  // Custom status text (Discord-style)
  isOnline: boolean
  isMobile: boolean  // Others: shown with the phone (published_mobile). Self: this device is a phone.
  isIdle?: boolean   // Self only: this device is idle (ActivityTracker)
  lastSeen: string
  lastHeartbeat: string

  // Cache metadata
  isLocal: boolean // true if loaded from local cache, false if fetched from server
  lastCacheUpdate: string // When we last fetched/updated this data in our local cache
  source: 'database' | 'presence' | 'cache'
  /** userDataService's access counter at the last read or load; orders cache eviction. */
  lastAccess?: number
}

export type DisplayNamePart =
  | { type: 'text'; text: string }
  | { type: 'emoji'; emoji: { id: string; name: string; url: string } }

/**
 * Custom user status (Discord-style "Playing X", "Listening to Y", etc.)
 */
export interface CustomUserStatus {
  text: string           // The status text
  emoji?: string         // Optional emoji (can be custom emoji ID or unicode)
  emoji_url?: string     // URL for custom emoji image
  expiresAt?: string     // When the status expires (ISO date string)
  // Rich presence fields
  type?: 'custom' | 'playing' | 'listening' | 'watching' | 'competing' | 'streaming'
  details?: string       // Additional details (e.g., game name, song name)
  state?: string         // Current state (e.g., "In Queue", "Playing Solo")
  setAt?: string         // When the status was set
}

export interface UserContext {
  id: string
  type: 'server' | 'dm' | 'global' | 'profile' | 'friends'
  userIds: Set<string>
  channel?: RealtimeChannel
  lastSync: Date
  /** userIds holds the members loaded so far, not the whole membership. */
  partial?: boolean
}

/**
 * User presence status (Discord-style)
 */
export enum UserStatus {
  Offline = 0,        // Not connected
  Online = 1,         // Active and available
  Away = 2,           // Idle or manually set away (yellow moon)
  Busy = 3,           // Do Not Disturb - suppresses notifications (red)
  Invisible = 4       // Appears offline to others but still connected
}
export interface TextContent {
  type: 'text';
  text: string;
  /** Stands in for the card part before it (utils/cardParts.ts). */
  cardFallback?: boolean;
}

export interface UrlContent {
  type: 'url';
  url: string;
  preview: boolean;
  embedId?: string;
  /** Link text of a masked link `[label](url)` (utils/maskedLinks); absent: the URL shows. */
  label?: string;
}

export type EmbedProvider =
  | 'harmony-post' | 'harmony-profile' | 'harmony-invite' | 'harmony-remote-invite' | 'harmony-drive' | 'fediverse-post' | 'youtube' | 'spotify' | 'generic'
  | 'soundcloud' | 'apple-music' | 'bandcamp' | 'deezer' | 'tidal' | 'reddit'
  | 'x' | 'instagram' | 'bluesky';

/** One photo, video or GIF of a post preview. Mirrors EmbedMedia in federation-backend/src/services/socialEmbeds.ts. */
export interface EmbedMediaItem {
  /** `gif`: a silent looping clip. */
  type: 'image' | 'video' | 'gif';
  url: string;
  width?: number;
  height?: number;
  /** Still frame of a video or GIF. */
  poster?: string;
  /** Seconds. */
  duration?: number;
  alt?: string;
  /** Container type when it is not MP4 (an HLS playlist). */
  mime?: string;
  /** HLS playlist of the same video, played where HLS is native (WebKit). */
  hls?: string;
}

export interface EmbedSocialAuthor {
  name?: string;
  /** With the leading @. */
  handle?: string;
  avatar?: string;
  url?: string;
}

export interface EmbedSocialQuote {
  url: string;
  author: EmbedSocialAuthor;
  text?: string;
  /** ISO 8601. */
  publishedAt?: string;
  media?: EmbedMediaItem[];
}

/** The post of an X, Instagram or Bluesky link. Its media is EmbedPayload.media. */
export interface EmbedSocialPost {
  platform: 'x' | 'instagram' | 'bluesky';
  url: string;
  author: EmbedSocialAuthor;
  text?: string;
  /** ISO 8601. */
  publishedAt?: string;
  quote?: EmbedSocialQuote;
}

export interface FediverseEmbedSummary {
  authorName: string;
  authorHandle: string;
  authorAvatar?: string;
  authorUrl: string;
  content: string;
  published: string;
  attachments?: Array<{
    url: string;
    mediaType?: string;
    alt?: string;
  }>;
  sensitive?: boolean;
  contentWarning?: string;
  platform?: string;
  postUrl: string;
  stats?: {
    replies?: number;
    reblogs?: number;
    favourites?: number;
  };
}

export interface HarmonyEmbedSummary {
  postId: string;
  instanceDomain: string;
  visibility: 'public' | 'unlisted' | 'followers' | 'direct';
  isLocal: boolean;
  author?: {
    id?: string;
    username?: string;
    display_name?: string;
    domain?: string;
    avatar_url?: string | null;
    color?: string | null;
  };
}

/**
 * The account of a profile link to this instance (provider harmony-profile). The database's
 * snapshot (fetch_link_preview) carries every field; a card the client builds has username
 * and domain only and reads the rest.
 */
export interface HarmonyProfileSummary {
  username: string;
  /** null: an account of this instance. */
  domain: string | null;
  id?: string;
  display_name?: string | null;
  avatar_url?: string | null;
  bio?: string | null;
  is_local?: boolean;
  federated_id?: string | null;
  followers_count?: number | null;
  following_count?: number | null;
  posts_count?: number | null;
  locked?: boolean;
}

/**
 * The server card of an invite link to another Harmony instance (provider
 * harmony-remote-invite). Mirrors RemoteInviteCard in
 * federation-backend/src/services/remoteInvitePreview.ts.
 */
export interface RemoteInviteSummary {
  status: 'valid' | 'invalid' | 'closed';
  code: string;
  /** host[:port] of the link: the instance hosting the server. */
  domain: string;
  instance: { name: string; icon: string | null };
  /** Valid cards only. */
  server?: {
    name: string;
    description: string | null;
    icon: string | null;
    memberCount: number | null;
    /** Null from hosts before 1.9.4. */
    onlineCount: number | null;
    /** The Group's actor id, on `domain`. */
    id: string | null;
  };
}

export interface EmbedPayload {
  cacheKey: string;
  url: string;
  normalizedUrl: string;
  provider: EmbedProvider;
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
  icon?: string;
  color?: string;
  html?: string;
  width?: number;
  height?: number;
  /** Preview is media only (GIF page etc.); render the image, not a link
      card. */
  mediaOnly?: boolean;
  /** A playable video (og:video, or the link answering with video). */
  video?: { url: string; type?: string; width?: number; height?: number };
  /** The page could not be read; no card renders. */
  failed?: boolean;
  /** Where a short link led (music services). */
  canonicalUrl?: string;
  /** The provider's player page, from the server's preview. */
  player?: { url: string; height?: number };
  /** Every photo, video and GIF of a post, in order; `image` and `video` hold the first. */
  media?: EmbedMediaItem[];
  /** The post of an X, Instagram or Bluesky link. */
  social?: EmbedSocialPost;
  harmony?: HarmonyEmbedSummary;
  profile?: HarmonyProfileSummary;
  remoteInvite?: RemoteInviteSummary;
  fediverse?: FediverseEmbedSummary;
  oEmbed?: Record<string, any>;
  localPostId?: string;
  fetchedAt: string;
  expiresAt: string;
}

export interface EmbedContent {
  type: 'embed';
  url: string;
  provider: EmbedProvider;
  previewId: string;
  collapsed?: boolean;
}

export interface MentionContent {
  type: 'mention';
  userId: string;
  username: string;
  domain: string;
  isLocal: boolean;
  isBridged?: boolean;
  bridgeSource?: 'discord' | 'matrix';
  /**
   * Display name carried alongside the mention for rendering. Populated when
   * the mention resolves against the profile cache.
   */
  displayName?: string;
}

export interface RoleMentionContent {
  type: 'role_mention';
  /** A role's UUID, or `here` for @here (utils/hereMention.ts). */
  roleId: string;
  roleName: string;
  roleColor: string | null;
}

export interface EmojiContent {
  type: 'emoji';
  emoji: Emoji;
}

export interface HashtagContent {
  type: 'hashtag';
  name: string;        // hashtag name without #
  id: string;          // database UUID
  count?: number;      // usage count (optional for display)
  last_updated?: string; // last usage timestamp (optional)
  normalized?: string; // normalized name for searching (optional)
}

/** Discord-style #channel reference inside a server chat message. */
export interface ChannelMentionContent {
  type: 'channel_mention';
  channelId: string;
  serverId: string;
  name: string; // channel name without #
  /** Set when the reference came from a message share link - clicking jumps to the message. */
  messageId?: string;
}

export interface FileContent {
  type: 'file';
  /** Legacy parts: the public or remote URL. Parts with `path`: a signed URL that
      clients before 1.6.6 render, valid seven days from upload. */
  url: string;
  /** message_media object name; see services/privateMedia.ts. */
  path?: string;
  fileType: string; // e.g., 'image', 'video'
  fileName?: string; // Optional file name
  fileSize?: number; // Optional file size in bytes
  /** Description for people who cannot see the image or video; never the file name.
      Remote ActivityPub parts carry the attachment's `name` here. */
  altText?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  /** The sticker part this image stands in for; clients that render stickers hide it. */
  stickerId?: string;
}

/**
 * A custom sticker, at most one per message. It travels beside a FileContent image with the
 * same url and `stickerId` = `id`, which clients before 1.9.2 and non-Harmony software render.
 */
export interface StickerContent {
  type: 'sticker';
  /** stickers.id on the sender's instance. */
  id: string;
  url: string;
  name: string;
  /** Alt text; required. */
  description: string;
  width?: number;
  height?: number;
  mimeType?: string;
  /** Host of a sticker from another instance; absent for this instance's own. */
  domain?: string;
}

export interface SystemContent {
  type: 'system';
  event_type: string; // 'join' | 'leave'
  user: {
    id: string;
    username: string;
    display_name: string;
    avatar_url?: string;
  };
  initiated_by?: {
    id: string;
    username: string;
    display_name: string;
    avatar_url?: string;
  } | null;
  timestamp: string;
}

/**
 * A poll, as posted. message_polls holds its answers, votes and current end;
 * the message's text part spells the poll out for text-only readers.
 */
export interface PollContent {
  type: 'poll';
  pollId: string;
  question: string;
  options?: string[];
  allowMultiple?: boolean;
  expiresAt?: string | null;
}

/**
 * A role menu card: the self-assignable roles of `serverId` (of `group`, or all when null), which
 * each viewer toggles on themselves. The message's text part names the roles for text-only readers.
 */
export interface RoleMenuContent {
  type: 'role_menu';
  serverId: string;
  group: string | null;
  title?: string;
}

export type CardMedia =
  /** An account's avatar; `ring` draws a progress ring (0 to 1) around it, `badge` a pill on it. */
  | { kind: 'user'; user: string; ring?: number; badge?: string }
  /** The icon of the server the message is in. */
  | { kind: 'server' }
  | { kind: 'emoji'; emoji: string };

/** An entry of a card block; which fields are set depends on the block. */
export interface CardItem {
  label?: string;
  value?: string;
  name?: string;
  text?: string;
  note?: string;
  rank?: number;
  user?: string;
  /** 0 to 1. */
  progress?: number;
  color?: string;
}

export type CardBlock =
  | { kind: 'text'; text: string }
  /** `value`: 0 to 1. */
  | { kind: 'progress'; value: number; start?: string; end?: string }
  | { kind: 'stats' | 'fields' | 'ranking' | 'commands' | 'chips'; title?: string; items: CardItem[] };

/** A card of a bot's message (utils/cardParts.ts). Text fields are plain; `text` takes inline Markdown. */
export interface CardContent {
  type: 'card';
  eyebrow?: string;
  title?: string;
  text?: string;
  media?: CardMedia;
  aside?: { value: string; label?: string };
  blocks: CardBlock[];
  footer?: string;
}

export type EncryptedPayloadMap = Record<string, string>

/** metadata.webhook: the name and avatar a channel webhook posted under. */
export interface MessageWebhookAuthor {
  id: string;
  name: string;
  avatar_url: string | null;
}

/** metadata.remote_author: a bot, webhook or bridged person a federated server's host names. */
export interface MessageRemoteAuthor {
  kind: 'bot' | 'webhook' | 'bridge';
  id: string;
  name: string;
  avatar_url: string | null;
}

/** metadata.interaction: the slash command a bot reply answers. Set by the bot gateway only. */
export interface MessageInteraction {
  id: string;
  /** Full command path: "weather", "bridge clone-server". */
  name: string;
  user_id: string;
  followup?: boolean;
}

export type MessagePart = TextContent | UrlContent | EmbedContent | MentionContent | RoleMentionContent | EmojiContent | HashtagContent | ChannelMentionContent | FileContent | StickerContent | SystemContent | PollContent | RoleMenuContent | CardContent;

export type BridgePlatform = 'discord' | 'matrix';

/** A relayed person, read from metadata.discord_user or metadata.matrix_user (utils/messageAuthor.ts). */
export interface BridgeAuthor {
  platform: BridgePlatform;
  /** Discord snowflake or Matrix MXID. */
  id: string;
  username: string;
  display_name?: string;
  avatar_url?: string;
}

/** Stored shape of metadata.discord_user and metadata.matrix_user. */
export interface BridgedPersonMetadata {
  id: string;
  username?: string;
  display_name?: string;
  avatar_url?: string;
}

export interface Reaction {
  id: string;
  created_at: Date;
  message_id: string;
  emoji_id: string;
  user_id: string;
  count: number; // doesn't exist in the database, we're transforming it
  emoji: Emoji; // doesn't exist in the database, we're transforming it
  reactions: Reaction[]; // doesn't exist in the database, we're transforming it
  /**
   * Per-reaction metadata. Bridged reactions carry the originating person
   * (discord_user or matrix_user) so the UI renders the bridge source instead
   * of doing a Harmony profile lookup.
   */
  metadata?: {
    discord_user?: BridgedPersonMetadata;
    matrix_user?: BridgedPersonMetadata;
    [key: string]: unknown;
  };
}

// Reactions for one emoji, aggregated.
export interface ReactionGroup {
  emoji_id: string | null;
  emoji: Emoji;
  count: number;
  /**
   * Server-computed membership of the current user in this reaction group.
   * Source of truth for the "reacted" highlight, in place of a client-side
   * user_id compare, which confuses auth id with profile id.
   */
  current_user_reacted?: boolean;
  reactions: ReactionActor[];
}

/** One participant in a reaction group (a user or a bot), with tooltip fields. */
export interface ReactionActor {
  reaction_id: string;
  user_id?: string;
  bot_id?: string;
  username?: string;
  display_name?: string;
  avatar_url?: string;
  metadata?: Reaction['metadata'];
}

/**
 * Why an encrypted message did not decrypt.
 *   forged       its signature does not verify against the sender's signing key, or is absent
 *   missing_key  the session key is not held; a key request may bring it
 *   other        anything else, including a sender key that cannot be read or is revoked
 */
export type DecryptionErrorKind = 'forged' | 'missing_key' | 'other';

export interface Message {
  id: string;
  created_at: Date;
  updated_at?: Date; // Timestamp when message was last edited
  channel_id?: string;
  conversation_id?: string; // for DMs
  thread_id?: string; // for thread messages
  user_id?: string; // Optional - for user messages
  bot_id?: string; // Optional - for bot messages
  content: MessagePart[];
  reply_to?: string;
  reactions?: Reaction[]; // doesn't exist in the database, we're transforming it
  is_system?: boolean; // for system messages like join/leave announcements
  encrypted?: boolean; // true if this message is encrypted
  decrypted?: boolean; // true if this message was encrypted and successfully decrypted (client-side flag)
  /**
   * Client-side flag: the message is encrypted, decryption failed for lack of
   * a session key, and it predates the current encryption identity, so the key
   * is unrecoverable and retry/request cannot succeed. UI shows a
   * "permanently unavailable" state instead of a retryable glyph.
   */
  decryption_unrecoverable?: boolean;
  /** Client-side: why decryption failed; absent once decrypted. */
  decryption_error?: DecryptionErrorKind;
  /**
   * Client-side: a decrypted message whose (session, message index) an earlier-sent message of
   * another id holds. One ciphertext stored twice; the copy is authentic but out of place.
   */
  decryption_replayed?: boolean;
  /**
   * Client-side verification flag for cryptographic sender binding (Megolm v2).
   *  - `true`  → signature verified against the sender's published signing key.
   *  - `false` → decrypted, sender not verified. UI shows an "unverified author" indicator.
   *  - absent  → plaintext, or decryption failed (see decryption_error).
   */
  sender_verified?: boolean;
  encryption_metadata?: {
    algorithm: string;
    encrypted_for: string[];
    sender_key_id: string;
    timestamp: number;
    encrypted_keys?: Record<string, string>; // Map of user_id -> encrypted symmetric key (hybrid encryption)
    iv?: string; // Initialization vector for AES-GCM
    // Megolm v2 sender-binding fields
    signature?: string;
    signing_key_fingerprint?: string;
    session_id?: string;
    message_index?: number;
    sender_user_id?: string;
  };
  /** message_media objects an encrypted message names; null when unknown. */
  media_paths?: string[] | null;
  metadata?: Record<string, any> & {
    embeds?: Record<string, EmbedPayload>;
    webhook?: MessageWebhookAuthor;
    remote_author?: MessageRemoteAuthor;
    matrix_user?: BridgedPersonMetadata;
    interaction?: MessageInteraction;
  }; // for federated messages and other metadata
  sending?: boolean; // local state: true while message is being sent to server
  failed?: boolean; // local state: true when message failed to send after retries
  edit_pending?: boolean; // local state: true while an edit shown on screen is being saved
  // Pinning
  is_pinned?: boolean;
  pinned_at?: string;
  pinned_by?: string;
}

// ROLE AND PERMISSION TYPES
// Full implementation in src/services/RoleService.ts

// Legacy; retained for backwards compatibility.
export interface Role {
  id: string;
  name: string;
  permissions: string[];
  color: string;
  position?: number;
  hoist?: boolean;
  mentionable?: boolean;
}

// Legacy. New code uses Permission from RoleService.
export enum Permission {
  VIEW_CHANNEL = 'VIEW_CHANNEL',
  SEND_MESSAGE = 'SEND_MESSAGES',
  MANAGE_MESSAGES = 'MANAGE_MESSAGES',
  MANAGE_CHANNEL = 'MANAGE_CHANNELS',
}

// THREAD TYPES
// Discord-style threaded conversations

export interface Thread {
  id: string;
  channel_id: string;
  parent_message_id: string;
  name: string;
  created_by: string;
  created_at: string;
  archived: boolean;
  archived_at?: string;
  auto_archive_duration: number; // minutes: 60, 1440, 4320, 10080
  locked: boolean;
  message_count: number;
  member_count: number;
  last_message_id?: string;
  last_message_at?: string;
  /** Forum post tags (forum_tags ids), in order; empty outside forums. */
  applied_tags?: string[];
  /** The forum's pinned post. */
  pinned?: boolean;
  ap_id?: string;
  /** threads_federation_status_check. 'stub': a federated thread whose own activity has not arrived. */
  federation_status?: 'pending' | 'queued' | 'processing' | 'completed' | 'failed' | 'skipped' | 'synced' | 'stub' | null;
  federation_metadata?: Record<string, any>;
}

export interface ThreadMember {
  id: string;
  thread_id: string;
  user_id: string;
  joined_at: string;
  last_read_message_id?: string;
  flags?: number;
}

export interface ThreadMessage extends Message {
  thread_id: string;
}

// PINNED MESSAGE TYPES

export interface PinnedMessage {
  id: string;
  message_id: string;
  channel_id?: string;
  conversation_id?: string;
  pinned_by: string;
  pinned_at: string;
  message?: Message;
}

