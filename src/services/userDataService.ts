/**
 * User Data Service
 *
 * Single source of truth for user data: fetching and caching, presence, and
 * context-based subscriptions.
 *
 * Presence is kept in the database, keyed by the caller's profile: each tab
 * calls presence_heartbeat every HEARTBEAT_INTERVAL (every fifth while long idle,
 * idleBeatHeld), and presence_offline once when it goes Offline, when it
 * closes, and when long idle on an instance without presence-platforms
 * (sendPresence). The status is the account's: a choice
 * goes out once, through presence_set_status, and every tab takes the status the
 * heartbeat answers and the one presence:update carries on its own user channel
 * (`chosen`). Others' presence comes from
 * get_presence, which answers only for profiles sharing a server or a
 * conversation with the viewer, or that it follows, and changes arrive as
 * presence:update on server-presence:{serverId} and on the private user channel
 * (DM partners). Profile changes arrive the same way, as profile:updated. Only
 * profile and friends contexts receive no presence changes: they are re-read
 * every HEARTBEAT_INTERVAL while the tab is shown, and when it is shown again.
 */

import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from '@/supabase'
import type { DirectoryMember } from '@/services/memberDirectoryService'
import { UserStatus, type UserData, type UserContext, type CustomUserStatus, type DisplayNamePart } from '@/types'
import { activityTracker, AWAY_AFTER_MS, type IdleChangeDetail } from '@/services/ActivityTracker'
import { debug } from '@/utils/debug'
import { userStorage } from '@/utils/userScopedStorage'
import { loadEmojiData, isLoaded as unifiedEmojiLoaded } from '@/services/unifiedEmojiService'
import { useEmojiCacheStore } from '@/stores/useEmojiCache'
import { userEventChannel } from '@/services/UserEventChannel'
import { getClientDeviceId } from '@/utils/clientDeviceId'
import {
  createShortcodeRegex,
  parseEmojiShortcodeToken,
  findCustomEmojiInCache,
  getDbCachedEmoji,
  ensureCustomEmojisResolved,
  isDbMissCached,
  resolveUnifiedEmojiDisplay,
} from '@/services/emojiShortcodeResolver'
import { runtimeConfig } from '@/services/runtimeConfig'
import { hasCapability } from '@/services/instanceCapabilities'
import { presencePlatform } from '@/utils/platform'
import { ChannelCloseBackoff, channelRetryDelay, isChannelRefusal } from '@/utils/realtimeRefusal'
import { currentRealtimeToken, onMemberToken } from '@/services/realtimeMemberToken'

const EMOJI_SHORTCODE_TEST_REGEX = createShortcodeRegex()

/**
 * Server member lists larger than this hydrate online members first and
 * backfill the remaining (offline) profiles in the background, in chunks of
 * this size.
 */
const PROFILE_BACKFILL_CHUNK = 30
// get_bot_authors reads the first 100 ids it is given.
const BOT_AUTHORS_CHUNK = 100
const BOT_RETRY_MS = 30_000

/** A get_bot_authors row; get_bot_profile's answer carries the same fields. */
export interface BotAuthorRow {
  id: string
  username: string
  display_name: string | null
  avatar_url: string | null
}

/** Profiles a server list loads before its first paint, on an instance without the member directory. */
const FIRST_PAINT_PROFILES = 90

/** get_presence answers at most this many profiles per call. */
const PRESENCE_BATCH = 1000

// A device idle this long after its last input beats every IDLE_BEAT_EVERY heartbeat intervals
// (300 s); presence_state keeps an idle device live 390 s (20261205200001). Without
// presence-platforms it ends its presence until input instead, as 1.9.9's ActivityTracker
// OFFLINE_THRESHOLD did.
const IDLE_SLOW_AFTER_MS = 15 * 60 * 1000
const IDLE_BEAT_EVERY = 5
// A presence request waits this long at most for the one in flight: a stalled connection does not
// hold the tab's presence.
const PRESENCE_WAIT_MS = 30 * 1000
// presence_publish drops a change less than 1 s after the account's last one. An active heartbeat
// this soon after an idle one goes again this much later.
const IDLE_UNDO_MS = 1500

interface PresenceRow {
  profile_id: string
  status: UserStatus
  online: boolean
  is_mobile: boolean
}

/** Bulk member-list hydration - omit federation_metadata (large JSONB, rarely needed). */
const PROFILE_BULK_SELECT =
  'id, username, web_handle, display_name, avatar_url, banner_url, bio, color, status, domain, updated_at, created_at, is_local, custom_status, is_admin, is_moderator'

/**
 * PROFILE_BULK_SELECT plus the columns of the instance's release. profiles.instance_role is
 * 1.9.1 (instance-staff-roles); PostgREST answers 400 to a select naming a column it lacks.
 */
function profileBulkSelect(): string {
  return hasCapability('instance-staff-roles') ? `${PROFILE_BULK_SELECT}, instance_role` : PROFILE_BULK_SELECT
}

class UserDataService extends EventTarget {
  private users = new Map<string, UserData>()
  private contexts = new Map<string, UserContext>()
  private currentUserId: string | null = null
  private initialized = false
  // Handlers on the private user channel, and the access token the unload path
  // signs presence_offline with.
  private presenceOffs: Array<() => void> = []
  private presenceAccessToken: string | null = null
  private presenceAuthUnsub: (() => void) | null = null
  // Rebuilds server-presence topics refused on a token other than the one handed out.
  private presenceTokenOff: (() => void) | null = null

  // In-flight subscribeToContext calls; a second caller awaits the first.
  private pendingSubscriptions = new Map<string, Promise<void>>()
  
  // Status management
  private wasManuallySet = false
  private manualStatus: UserStatus | null = null
  private lastAutoStatus: UserStatus = UserStatus.Online
  
  // Cache settings
  private readonly CACHE_TTL = 5 * 60 * 1000 // 5 minutes
  // Retained profiles outside every subscribed context. Above any single view's working set.
  private readonly MAX_UNPINNED_USERS = 1000
  // Counts reads and loads; a profile's lastAccess is its value at the last one.
  private accessClock = 0
  private readonly HEARTBEAT_INTERVAL = 60 * 1000 // 60 seconds

  // Coalescing batch loader (DataLoader pattern). Collapses bursts of single-id
  // profile loads - e.g. one <DisplayName> per message/conversation - into a
  // single id=in.(...) query instead of N separate requests.
  private userLoadQueue = new Set<string>()
  private userLoadBatchPromise: Promise<void> | null = null
  // The running batch of each id it reads: a caller asking for one waits on it instead of
  // queueing a second read. Renders ask on every recompute.
  private loadsInFlight = new Map<string, Promise<void>>()
  // Ids that load as bots (get_bot_authors) in the same batch, and the time, ms, before which a
  // bot id that read no row or failed is not asked again.
  private botIds = new Set<string>()
  private botRetryAt = new Map<string, number>()
  // Advances at cleanup. A read that began under an earlier value writes nothing: its rows and
  // retry times are the signed-out account's.
  private session = 0

  private heartbeatTimer: NodeJS.Timeout | null = null
  // ms; the last heartbeat tick, or the timer's start.
  private lastTickAt = 0
  // The last tick sent no heartbeat after a resume in the background; coming into view sends it.
  private beatOwed = false
  // presence_offline sent for this tab, or in flight: its device row is gone until the next heartbeat.
  private presenceOfflineSent = false
  private deviceIdle = false
  // ms; the last request sent while idle.
  private idleSentAt = 0
  // Heartbeat intervals since this tab's last presence_heartbeat that succeeded.
  private intervalsSinceBeat = 0
  // Set by goOffline: nothing is published until cleanup.
  private presenceEnded = false
  private presencePublishes = new Set<Promise<void>>()
  // The publish in flight, and the one waiting for it. Requests of one tab go out one at a time:
  // two in flight land in either order, and the older one's idle flag could stand.
  private presenceSending: Promise<void> | null = null
  private presenceWaiting: Promise<void> | null = null
  // The status the last successful publish carried; null before the first.
  private lastPublishedStatus: UserStatus | null = null
  // Status choices made in this tab, and those still on their way to the server. The account's
  // status read before a choice of this tab settled is older than that choice.
  private statusChoices = 0
  private statusChoicesInFlight = 0
  private heartbeatFailures = 0
  private readonly MAX_HEARTBEAT_FAILURES = 3
  private customStatusExpiryTimer: ReturnType<typeof setTimeout> | null = null
  // Statuses of other users expire on every client showing them, not only on the one that
  // set them: the setter may be gone (a desktop app's activity lease).
  private statusExpirySweep: ReturnType<typeof setInterval> | null = null

  /** Emits `initialized` ({ userId }) each time it resolves with the current user loaded. */
  async initialize(userId: string, username: string, avatarUrl?: string, existingProfile?: any): Promise<void> {
    if (this.initialized && this.currentUserId === userId) {
      this.emitEvent('initialized', { userId })
      return
    }
    
    debug.log('Initializing User Data Service for:', username)
    
    // Await cleanup to prevent race conditions with subscriptions
    await this.cleanup()
    this.currentUserId = userId

    // Emoji data must load before display names resolve, or shortcodes and
    // unicode emojis render wrong on first paint. Served from IndexedDB.
    if (!unifiedEmojiLoaded.value) {
      try { await loadEmojiData() } catch { /* non-critical */ }
    }
    
    await this.initializeCurrentUser(userId, username, avatarUrl, existingProfile)
    
    await this.setupGlobalPresence()
    
    this.startHeartbeat()
    this.startStatusExpirySweep()
    
    this.initialized = true
    debug.log('User Data Service initialized')
    this.emitEvent('initialized', { userId })
  }

  /** Activity tracking; not needed for the initial render. */
  async initializeBackgroundFeatures(): Promise<void> {
    if (!this.initialized) {
      debug.warn('Cannot initialize background features - service not initialized')
      return
    }
    
    this.setupActivityTracking()
    debug.log('Background features initialized (activity tracking)')
  }
  
  private getStatusFromLocalStorage(): UserStatus | null {
    try {
      const saved = userStorage.getItem('user_status')
      if (saved !== null) {
        const statusNumber = parseInt(saved, 10)
        if (!isNaN(statusNumber) && statusNumber >= 0 && statusNumber <= 4) {
          debug.log('Found status backup in localStorage:', UserStatus[statusNumber])
          return statusNumber as UserStatus
        }
      }
    } catch (error) {
      debug.warn('Failed to read status from localStorage:', error)
    }
    return null
  }

  private getManualStatusFlag(): { wasManuallySet: boolean, manualStatus: UserStatus | null } {
    try {
      const saved = userStorage.getItem('manual_status_flag')
      if (saved) {
        const parsed = JSON.parse(saved)
        if (parsed.wasManuallySet && parsed.manualStatus !== null && parsed.manualStatus !== undefined) {
          return { wasManuallySet: true, manualStatus: parsed.manualStatus as UserStatus }
        }
      }
    } catch (_) { /* non-critical */ }
    return { wasManuallySet: false, manualStatus: null }
  }

  private saveManualStatusFlag(): void {
    try {
      userStorage.setItem('manual_status_flag', JSON.stringify({
        wasManuallySet: this.wasManuallySet,
        manualStatus: this.manualStatus
      }))
    } catch (_) { /* non-critical */ }
  }

  private clearManualStatusFlag(): void {
    try {
      userStorage.removeItem('manual_status_flag')
    } catch (_) { /* non-critical */ }
  }

  /** Persists across sessions. Expired entries are removed and return null. */
  private getCustomStatusFromLocalStorage(): CustomUserStatus | null {
    try {
      const saved = userStorage.getItem('custom_status')
      if (saved) {
        const customStatus = JSON.parse(saved) as CustomUserStatus
        if (customStatus.expiresAt && new Date(customStatus.expiresAt) < new Date()) {
          userStorage.removeItem('custom_status')
          return null
        }
        return customStatus
      }
    } catch (error) {
      debug.warn('Failed to read custom status from localStorage:', error)
    }
    return null
  }

  private saveCustomStatusToLocalStorage(customStatus: CustomUserStatus | undefined): void {
    try {
      if (customStatus) {
        userStorage.setItem('custom_status', JSON.stringify(customStatus))
      } else {
        userStorage.removeItem('custom_status')
      }
    } catch (error) {
      debug.warn('Failed to save custom status to localStorage:', error)
    }
  }

  /** Accepts the DB custom_status JSONB, either as an object or a string. */
  private parseCustomStatus(customStatusJson: any): CustomUserStatus | undefined {
    if (!customStatusJson) return undefined

    try {
      const status = typeof customStatusJson === 'string' 
        ? JSON.parse(customStatusJson) 
        : customStatusJson

      if (status.expires_at || status.expiresAt) {
        const expiresAt = status.expires_at || status.expiresAt
        if (new Date(expiresAt) < new Date()) {
          return undefined // Status has expired
        }
      }

      const customStatus: CustomUserStatus = {
        text: status.text || undefined,
        emoji: status.emoji || undefined,
        emoji_url: status.emoji_url || undefined,
        type: status.type || 'custom',
        expiresAt: status.expires_at || status.expiresAt || undefined,
        details: status.details || undefined,
        state: status.state || undefined,
        setAt: status.set_at || status.setAt || undefined,
      }

      // Empty status is undefined; activity-only (e.g. "Playing", no text) is kept.
      const hasContent = !!(customStatus.text || customStatus.emoji || customStatus.emoji_url)
      const hasActivity = customStatus.type && customStatus.type !== 'custom'
      if (!hasContent && !hasActivity) {
        return undefined
      }

      return customStatus
    } catch (error) {
      debug.warn('Failed to parse custom status:', error)
      return undefined
    }
  }
  
  private setupActivityTracking(): void {
    activityTracker.removeEventListener('idle-change', this.onIdleChange)
    activityTracker.addEventListener('idle-change', this.onIdleChange)
    activityTracker.startTracking({ hiddenIsIdle: presencePlatform() === 'mobile' })
  }

  private readonly onIdleChange = (event: Event) => {
    void this.setDeviceIdle((event as CustomEvent<IdleChangeDetail>).detail.idle)
  }

  /** This device's idle flag; the chosen status is unchanged. */
  private async setDeviceIdle(idle: boolean): Promise<void> {
    if (this.deviceIdle === idle) return
    this.deviceIdle = idle
    const self = this.currentUserId ? this.users.get(this.currentUserId) : undefined
    if (!self) return
    self.isIdle = idle
    this.emitEvent('user-updated', { userId: self.id })
    // Without presence-platforms a heartbeat carries no idle flag.
    if (idle && !hasCapability('presence-platforms') && !this.legacyAway()) return
    const undo = !idle && Date.now() - this.idleSentAt < IDLE_UNDO_MS
    await this.publishPresence()
    if (undo) setTimeout(() => { void this.publishPresence() }, IDLE_UNDO_MS)
  }

  private async initializeCurrentUser(userId: string, username: string, avatarUrl?: string, existingProfile?: any): Promise<void> {
    try {
      let profile = existingProfile
      
      if (!profile) {
        debug.log('Loading user profile from database...')
        const { data: profileData } = await supabase
          .from('profiles')
          .select('id, username, web_handle, display_name, avatar_url, banner_url, bio, color, status, domain, is_local, updated_at, created_at, custom_status, is_admin, is_moderator, federation_metadata')
          .eq('id', userId)
          .single()
        profile = profileData
      } else {
        debug.log('Using existing profile data, skipping database query')
      }
      
      if (profile) {
        // Database is authoritative; localStorage is the backup. The chosen
        // status lives in presence (Invisible included); profiles.status holds
        // a manual choice only and answers for a profile with no presence yet.
        let finalStatus = UserStatus.Online // default for an active user
        const { data: ownPresence } = await supabase.rpc('get_presence', { p_profile_ids: [userId] })
        const ownStatus = ((ownPresence ?? []) as PresenceRow[]).find(r => r.profile_id === userId)?.status
        const storedStatus: UserStatus | null | undefined = ownStatus ?? profile.status

        // The manual status flag survives tab close.
        const savedManualFlag = this.getManualStatusFlag()
        if (savedManualFlag.wasManuallySet) {
          this.wasManuallySet = true
          this.manualStatus = savedManualFlag.manualStatus
        }

        if (hasCapability('presence-platforms')) {
          // The account's status, whichever device chose it; this device's idle is apart from it.
          finalStatus = ownStatus ?? UserStatus.Online
        } else if (storedStatus !== null && storedStatus !== undefined) {
          if (storedStatus === UserStatus.Away || storedStatus === UserStatus.Busy || storedStatus === UserStatus.Invisible) {
            if (this.wasManuallySet && this.manualStatus === storedStatus) {
              // User explicitly chose this status - preserve it
              finalStatus = storedStatus
              debug.log('Preserving manually-set status from database:', UserStatus[finalStatus])
            } else if (storedStatus === UserStatus.Away && !this.wasManuallySet) {
              // Away in DB but no manual flag → was auto-idle, reset to Online
              finalStatus = UserStatus.Online
              debug.log('User was auto-idle Away, resetting to Online (user just opened the app)')
            } else if (this.wasManuallySet && this.manualStatus !== null) {
              // Manual flag exists but DB status diverged (e.g. auto-idle overrode manual) - restore manual choice
              finalStatus = this.manualStatus
              debug.log('Restoring manual status:', UserStatus[finalStatus])
            } else {
              finalStatus = storedStatus
              debug.log('Preserving status from database:', UserStatus[finalStatus])
            }
          } else if (storedStatus === UserStatus.Online) {
            finalStatus = UserStatus.Online
            debug.log('Status loaded from database:', UserStatus[finalStatus])
          } else {
            // Offline in DB - user is actively opening the app, reset to Online
            finalStatus = UserStatus.Online
            debug.log('User was offline in DB but is now active, setting to Online')
          }
        } else {
          // No status in database - use manual flag if set, otherwise localStorage backup
          const backupStatus = this.getStatusFromLocalStorage()
          if (this.wasManuallySet && this.manualStatus !== null) {
            finalStatus = this.manualStatus
            debug.log('Using manually-set status from localStorage flag:', UserStatus[finalStatus])
          } else if (backupStatus === UserStatus.Busy || backupStatus === UserStatus.Invisible) {
            finalStatus = backupStatus
            debug.log('Using user-preferred status from localStorage backup:', UserStatus[finalStatus])
          } else {
            // Default to Online - user is actively using the app
            debug.log('No valid status found, defaulting to Online (user is active)')
          }
        }
        
        let customStatus = this.parseCustomStatus(profile.custom_status)
        
        // If DB has expired custom_status, clear it so the row stays clean
        if (profile.custom_status && !customStatus && profile.id === userId) {
          const raw = typeof profile.custom_status === 'string' ? JSON.parse(profile.custom_status) : profile.custom_status
          const expiresAt = raw?.expires_at || raw?.expiresAt
          if (expiresAt && new Date(expiresAt) < new Date()) {
            try {
              await supabase.rpc('clear_custom_status', { p_user_id: userId })
              debug.log('Cleared expired custom status from database')
            } catch (_) { /* non-critical */ }
          }
        }
        
        // For current user, try localStorage as backup if database doesn't have it
        if (!customStatus && profile.id === userId) {
          const backupStatus = this.getCustomStatusFromLocalStorage()
          if (backupStatus) {
            customStatus = backupStatus
            // Sync backup to database
            try {
              await supabase.rpc('set_custom_status', {
                p_user_id: userId,
                p_type: backupStatus.type || 'custom',
                p_text: backupStatus.text || '',
                p_emoji: backupStatus.emoji || null,
                p_emoji_url: (backupStatus as any).emoji_url || null,
                p_details: (backupStatus as any).details || null,
                p_state: (backupStatus as any).state || null,
                p_duration_minutes: null,
              })
              debug.log('Synced localStorage custom status to database')
            } catch (syncError) {
              debug.warn('Failed to sync custom status to database:', syncError)
            }
          }
        }
        
        const currentDisplayName = profile.display_name || profile.username || username
        const dnEmojis = this.extractDisplayNameEmojis(profile.federation_metadata)
        const userData: UserData = {
          id: profile.id,
          username: profile.username || username,
          handle: profile.web_handle ?? undefined,
          displayName: currentDisplayName,
          displayNameEmojis: dnEmojis,
          displayNameParts: this.resolveDisplayNameParts(currentDisplayName, dnEmojis),
          avatarUrl: profile.avatar_url || avatarUrl,
          bannerUrl: profile.banner_url,
          bio: profile.bio,
          color: profile.color,
          domain: profile.domain || runtimeConfig.domain as string,
          isLocal: profile.is_local ?? (
            !profile.domain || 
            profile.domain === runtimeConfig.domain
          ),
          status: finalStatus,
          customStatus: customStatus,
          isOnline: true,
          isMobile: presencePlatform() === 'mobile',
          lastSeen: new Date().toISOString(),
          lastHeartbeat: new Date().toISOString(),
          lastCacheUpdate: new Date().toISOString(),
          createdAt: profile.created_at || new Date().toISOString(),
          isAdmin: profile.is_admin || false,
          isModerator: profile.is_moderator || false,
          source: 'database'
        }
        
        this.users.set(userId, userData)
        debug.log('Current user initialized:', userData.displayName, 'Final Status:', UserStatus[finalStatus])
      } else {
        // No profile exists - check if user had a manual status preference
        const savedFlag = this.getManualStatusFlag()
        const backupStatus = this.getStatusFromLocalStorage()
        const initialStatus = (savedFlag.wasManuallySet && savedFlag.manualStatus !== null)
          ? savedFlag.manualStatus
          : (backupStatus === UserStatus.Away || backupStatus === UserStatus.Busy || backupStatus === UserStatus.Invisible)
          ? backupStatus
          : UserStatus.Online
        
        const userData: UserData = {
          id: userId,
          username: username,
          displayName: username,
          avatarUrl: avatarUrl,
          status: initialStatus,
          customStatus: undefined,
          isOnline: true,
          isMobile: presencePlatform() === 'mobile',
          isLocal: true,
          lastSeen: new Date().toISOString(),
          lastHeartbeat: new Date().toISOString(),
          lastCacheUpdate: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          source: 'cache'
        }
        
        this.users.set(userId, userData)
        debug.log('Current user initialized with minimal data:', username, 'Status:', UserStatus[initialStatus])
      }
      
      this.emitEvent('user-updated', { userId })
      
    } catch (error) {
      debug.error('Failed to initialize current user:', error)
      throw error
    }
  }
  
  /**
   * Starts this tab's presence. The unload hook is installed first: a tab
   * closed during start-up still reaches it.
   */
  private async setupGlobalPresence(): Promise<void> {
    if (!this.currentUserId) return

    if (typeof window !== 'undefined') {
      ;(window as any).__harmonyPresenceCleanup = () => this.presenceOfflineKeepalive()
    }

    this.presenceAuthUnsub?.()
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      this.presenceAccessToken = session?.access_token ?? null
    })
    this.presenceAuthUnsub = () => data.subscription.unsubscribe()
    void supabase.auth.getSession().then(({ data: { session } }) => {
      this.presenceAccessToken = session?.access_token ?? this.presenceAccessToken
    })

    this.presenceOffs.forEach(off => off())
    this.presenceOffs = [
      userEventChannel.on('presence:update', (payload) => this.applyPresenceUpdate(payload)),
      // A conversation partner's profile change. A profile not cached is read when shown.
      userEventChannel.on('profile:updated', (payload) => {
        const userId = payload?.user_id
        if (typeof userId !== 'string' || !this.users.has(userId)) return
        void this.handleProfileUpdate('user', { new: payload })
      }),
      userEventChannel.on('_reconnected', () => { void this.refreshContextPresence(true) }),
    ]
    if (typeof document !== 'undefined') {
      const onVisible = () => {
        if (document.visibilityState !== 'visible') return
        // An idle device beats on ActivityTracker's idle-change.
        if (this.beatOwed && !this.deviceIdle) void this.publishPresence()
        this.beatOwed = false
        void this.refreshContextPresence(false)
      }
      document.addEventListener('visibilitychange', onVisible)
      this.presenceOffs.push(() => document.removeEventListener('visibilitychange', onVisible))
    }

    await this.publishPresence()
  }

  /**
   * This tab's presence: a heartbeat, or offline for UserStatus.Offline. A call while a publish is
   * in flight waits for it, PRESENCE_WAIT_MS at most; calls made meanwhile share the waiting
   * publish, which reads this tab's state when it is sent.
   */
  private publishPresence(): Promise<void> {
    if (this.presenceEnded) return Promise.resolve()
    if (this.presenceWaiting) return this.presenceWaiting
    const ahead = this.presenceSending
    const session = this.session
    let run: Promise<void>
    if (ahead) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const waited = Promise.race([
        ahead.catch(() => {}),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, PRESENCE_WAIT_MS) }),
      ])
      run = waited.then(() => {
        clearTimeout(timer)
        if (this.presenceWaiting === run) this.presenceWaiting = null
        if (this.presenceEnded || session !== this.session) return
        this.presenceSending = run
        return this.sendPresence()
      })
      this.presenceWaiting = run
    } else {
      run = this.sendPresence()
      this.presenceSending = run
    }
    this.presencePublishes.add(run)
    return run.finally(() => {
      this.presencePublishes.delete(run)
      if (this.presenceSending === run) this.presenceSending = null
    })
  }

  private async sendPresence(): Promise<void> {
    if (!this.currentUserId) return
    const userData = this.users.get(this.currentUserId)
    if (!userData) return

    const platforms = hasCapability('presence-platforms')
    // An instance without presence-platforms keeps the status of the last heartbeat of any of the
    // account's devices. 1.9.9's client there sends Away for an Online account from AWAY_AFTER_MS
    // after its last input and ends its presence at IDLE_SLOW_AFTER_MS; so does this one, since
    // two idle devices on different rules publish a change each minute.
    const offline = userData.status === UserStatus.Offline || (!platforms && this.longIdle())
    if (offline && this.presenceOfflineSent) return
    this.presenceOfflineSent = offline
    if (this.deviceIdle) this.idleSentAt = Date.now()
    const deviceId = getClientDeviceId()
    const platform = presencePlatform()
    // No status: a tab's cached status may be older than a choice made on another device. An
    // instance without presence-platforms takes the three-argument call and the status in it.
    const heartbeat = platforms
      ? { p_device_id: deviceId, p_is_mobile: platform === 'mobile', p_platform: platform, p_idle: this.deviceIdle }
      : { p_device_id: deviceId, p_is_mobile: platform === 'mobile',
          p_status: userData.status === UserStatus.Online && this.legacyAway() ? UserStatus.Away : userData.status }
    // An answer to a beat sent while a choice of this tab was on its way may predate it.
    const settled = this.statusChoicesInFlight === 0
    const choices = this.statusChoices
    const { data, error } = offline
      ? await supabase.rpc('presence_offline', { p_device_id: deviceId })
      : await supabase.rpc('presence_heartbeat', heartbeat)
    if (error) {
      debug.warn('Presence update failed:', error.message)
      if (offline) this.presenceOfflineSent = false
      return
    }
    if (!offline) this.intervalsSinceBeat = 0
    // presence_heartbeat answers the account's status.
    if (!offline && platforms && settled && choices === this.statusChoices) this.adoptAccountStatus(data)
    // A change of status moves this user in lists ordered by presence; no broadcast of its
    // own reaches this client. Not the first publish: a list read before it already places
    // the caller by the status it chose.
    const status = this.users.get(this.currentUserId)?.status ?? userData.status
    const changed = this.lastPublishedStatus !== null && this.lastPublishedStatus !== status
    this.lastPublishedStatus = status
    if (changed) this.emitEvent('presence-event', { userId: this.currentUserId, self: true })
  }

  /** Ends this tab's presence from an unloading page, which may not finish a normal request. */
  private presenceOfflineKeepalive(): void {
    if (!this.presenceAccessToken) return
    try {
      void fetch(`${SUPABASE_URL}/rest/v1/rpc/presence_offline`, {
        method: 'POST',
        keepalive: true,
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${this.presenceAccessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ p_device_id: getClientDeviceId() }),
      }).catch(() => {})
    } catch {
      // The page is going away; presence_sweep ends the tab after 150 s.
    }
  }

  /**
   * Ends this tab's presence, for sign-out. A heartbeat landing after presence_offline would
   * list the device again until presence_sweep; heartbeats stop first, and one in flight is
   * answered before presence_offline is sent.
   */
  async goOffline(): Promise<void> {
    if (!this.currentUserId) return
    this.presenceEnded = true
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    await Promise.allSettled([...this.presencePublishes])
    const { error } = await supabase.rpc('presence_offline', { p_device_id: getClientDeviceId() })
    if (error) debug.warn('presence_offline failed:', error.message)
  }

  /**
   * The account's status as the server holds it, chosen on any of its devices. Not taken while
   * a choice of this tab is on its way, nor into an Offline tab.
   */
  private adoptAccountStatus(status: unknown): void {
    if (status !== UserStatus.Online && status !== UserStatus.Away
        && status !== UserStatus.Busy && status !== UserStatus.Invisible) return
    if (this.statusChoicesInFlight > 0 || !this.currentUserId) return
    const self = this.users.get(this.currentUserId)
    if (!self || self.status === status || self.status === UserStatus.Offline) return
    self.status = status
    self.lastCacheUpdate = new Date().toISOString()
    this.lastPublishedStatus = status
    this.emitEvent('status-changed', { userId: self.id, status })
    this.emitEvent('user-updated', { userId: self.id })
    this.emitEvent('presence-event', { userId: self.id, self: true })
  }

  /** presence:update from server-presence or the user channel, or a get_presence row. */
  private applyPresenceUpdate(data: any): void {
    const userId = data?.user_id
    if (typeof userId !== 'string') return
    // The account's own row on its user channel: `chosen` is the status picked on one of its devices.
    if (userId === this.currentUserId) {
      this.adoptAccountStatus(data.chosen)
      return
    }
    // Heard by the member directory, whose group counts move with members it has not loaded.
    this.emitEvent('presence-event', { userId, online: data.online === true })
    if (data.online === true) {
      this.updateUserFromGlobalPresence(userId, {
        status: data.status,
        is_mobile: data.is_mobile === true,
        online_at: new Date().toISOString(),
      })
    } else {
      this.markUserOffline(userId)
    }
  }

  /** Online rows of get_presence for these profiles, keyed by profile id. */
  private async fetchPresenceRows(userIds: string[]): Promise<Map<string, PresenceRow>> {
    const rows = new Map<string, PresenceRow>()
    const ids = [...new Set(userIds)].filter(id => id && id !== this.currentUserId)
    for (let i = 0; i < ids.length; i += PRESENCE_BATCH) {
      const { data, error } = await supabase.rpc('get_presence', { p_profile_ids: ids.slice(i, i + PRESENCE_BATCH) })
      if (error) {
        debug.warn('get_presence failed:', error.message)
        continue
      }
      for (const row of (data ?? []) as PresenceRow[]) {
        if (row.online && row.profile_id !== this.currentUserId) rows.set(row.profile_id, row)
      }
    }
    return rows
  }

  /** Applies get_presence rows to cached profiles; a profile without a row is offline. */
  private applyPresenceRows(userIds: string[], rows: Map<string, PresenceRow>): void {
    for (const id of userIds) {
      const row = rows.get(id)
      if (row) {
        this.applyPresenceUpdate({ user_id: id, online: true, status: row.status, is_mobile: row.is_mobile })
      } else if (id !== this.currentUserId) {
        this.markUserOffline(id)
      }
    }
  }

  async fetchPresence(userIds: string[]): Promise<void> {
    const session = this.session
    const rows = await this.fetchPresenceRows(userIds)
    if (session !== this.session) return
    this.applyPresenceRows(userIds, rows)
  }

  /** The signed-in session's mark; a read begun under another mark is the signed-out account's. */
  currentSession(): number {
    return this.session
  }

  /**
   * Re-reads presence for subscribed contexts. Server members (server-presence) and
   * DM partners (the user channel) receive their changes and are re-read only when `all`.
   */
  private async refreshContextPresence(all: boolean): Promise<void> {
    const ids = new Set<string>()
    for (const context of this.contexts.values()) {
      if (!all && (context.type === 'server' || context.type === 'dm')) continue
      context.userIds.forEach(id => ids.add(id))
    }
    if (ids.size > 0) await this.fetchPresence([...ids])
    // After a reconnect the broadcasts in between are lost: lists ordered by presence re-read.
    if (all) this.emitEvent('presence-event', { resync: true })
  }

  private markUserOffline(userId: string): void {
    if (userId === this.currentUserId) return
    const userData = this.users.get(userId)
    if (!userData?.isOnline) return

    userData.isOnline = false
    userData.lastSeen = new Date().toISOString()
    // Away/Busy is preserved; only Online becomes Offline.
    if (userData.status === UserStatus.Online) {
      userData.status = UserStatus.Offline
    }

    this.emitEvent('user-updated', { userId })
    this.emitEvent('global-presence-updated', { userId, isOnline: false })
  }

  /** Presence carries no profile fields; a profile not in the cache is skipped. */
  private updateUserFromGlobalPresence(userId: string, presence: { status?: UserStatus; is_mobile?: boolean; online_at?: string }): void {
    const existing = this.users.get(userId)
    if (!existing) return
    const userStatus = presence.status ?? existing.status ?? UserStatus.Online
    const nextMobile = presence.is_mobile ?? existing.isMobile ?? false

    // Fast path: nothing user-visible changed, so no reactive write and no event.
    // Each emit re-renders every Avatar/DisplayName/Status component, remounting
    // <img> elements: avatar flicker under network latency.
    if (existing.isOnline === true && existing.status === userStatus && existing.isMobile === nextMobile) {
      existing.lastSeen = presence.online_at || new Date().toISOString()
      existing.lastHeartbeat = existing.lastSeen
      return
    }

    this.users.set(userId, {
      ...existing,
      status: userStatus,
      isOnline: true,
      isMobile: nextMobile,
      lastSeen: presence.online_at || new Date().toISOString(),
      lastHeartbeat: presence.online_at || new Date().toISOString(),
      lastCacheUpdate: new Date().toISOString(),
    })

    this.emitEvent('user-updated', { userId })
    this.emitEvent('global-presence-updated', { userId, isOnline: true })
  }

  
  /**
   * A tick more than one HEARTBEAT_INTERVAL late ran in a page the OS suspended, possibly before
   * visibilitychange: an idle device sends nothing then. Its idle heartbeat or presence_offline
   * would publish just ahead of the active heartbeat that follows, which presence_publish's 1 s
   * limit holds until presence_sweep. visibilitychange, input or the next tick decides, as
   * ActivityTracker check does for a late check. A resumed page that is hidden and past its idle
   * time (a phone woken for a push) sends nothing while ActivityTracker holds its idle check;
   * coming into view sends the heartbeat.
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.lastTickAt = Date.now()

    this.heartbeatTimer = setInterval(async () => {
      const now = Date.now()
      const resumed = now - this.lastTickAt > 2 * this.HEARTBEAT_INTERVAL
      this.lastTickAt = now
      this.beatOwed = (resumed || this.beatOwed) && !this.deviceIdle
        && typeof document !== 'undefined' && document.visibilityState === 'hidden' && activityTracker.isOverdue()
      if (this.currentUserId) {
        const userData = this.users.get(this.currentUserId)
        if (!this.idleBeatHeld() && !this.beatOwed && !(resumed && this.deviceIdle)) {
          if (userData) userData.lastHeartbeat = new Date().toISOString()
          await this.publishPresence()
        }
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          await this.refreshContextPresence(false)
        }
      }
    }, this.HEARTBEAT_INTERVAL)
  }
  
  /** Idle, and IDLE_SLOW_AFTER_MS or more since this device's last input. */
  private longIdle(): boolean {
    return this.deviceIdle && Date.now() - activityTracker.lastActivityAt() >= IDLE_SLOW_AFTER_MS
  }

  /** Idle on 1.9.9's rule: AWAY_AFTER_MS or more since this device's last input, hidden or not. */
  private legacyAway(): boolean {
    return this.deviceIdle && Date.now() - activityTracker.lastActivityAt() >= AWAY_AFTER_MS
  }

  /**
   * Whether this interval's heartbeat waits: a long idle device beats every IDLE_BEAT_EVERY
   * intervals, counted from its last heartbeat that succeeded. Without presence-platforms it sends
   * presence_offline and nothing after it (sendPresence).
   */
  private idleBeatHeld(): boolean {
    if (!hasCapability('presence-platforms') || !this.longIdle()) return false
    this.intervalsSinceBeat++
    return this.intervalsSinceBeat < IDLE_BEAT_EVERY
  }

  private async handleConnectionLost(): Promise<void> {
    if (!this.currentUserId) return
    
    debug.log('Connection lost - setting user offline')
    
    try {
      await this.updateCurrentUserStatus(UserStatus.Offline, false)
    } catch (error) {
      debug.error('Failed to set offline status on connection loss:', error)
    }
  }
  
  /**
   * `partial`: userIds are the members loaded so far (member directory); joins and leaves are
   * announced and not applied. `preloaded`: the profiles and their presence are already cached
   * (primeMembers), so nothing is fetched here.
   */
  async subscribeToContext(
    contextId: string,
    type: 'server' | 'dm' | 'profile' | 'friends',
    userIds: string[],
    options: { partial?: boolean; preloaded?: boolean } = {},
  ): Promise<void> {
    const existing = this.contexts.get(contextId)
    if (existing) {
      if (options.preloaded) {
        existing.partial = !!options.partial
        this.setContextMembers(contextId, userIds)
      }
      // A refused server channel is tried again when the user comes back to the server.
      if (type === 'server' && !existing.channel && (existing as any)._presenceRefused) {
        ;(existing as any)._presenceRefused = false
        await this.setupServerPresence(contextId, true)
        return
      }
      debug.log(`Already subscribed to ${type} context:`, contextId, '- skipping duplicate subscription')
      return
    }
    
    const pending = this.pendingSubscriptions.get(contextId)
    if (pending) {
      debug.log(`Subscription already in progress for ${type} context:`, contextId, '- awaiting it')
      return pending
    }
    
    let release!: () => void
    const mine = new Promise<void>(resolve => { release = resolve })
    this.pendingSubscriptions.set(contextId, mine)
    const session = this.session
    
    try {
      debug.log(`Subscribing to ${type} context:`, contextId, `(${userIds.length} users)`)

      // Online-first hydration for large server member lists: online members
      // (or, before global presence syncs, the first chunk) load up front so
      // the list paints immediately; remaining offline profiles backfill in
      // the background. Keeps big servers from blocking the member list on
      // every profile.
      let offlineBackfillIds: string[] = []
      let presence = new Map<string, PresenceRow>()
      if (!options.preloaded) {
        presence = await this.fetchPresenceRows(userIds)
        if (type === 'server' && userIds.length > PROFILE_BACKFILL_CHUNK) {
          // Online members first, FIRST_PAINT_PROFILES of them before the list paints; the
          // rest of the online members, then the offline ones, follow in the background.
          const ordered = [...userIds.filter(id => presence.has(id)), ...userIds.filter(id => !presence.has(id))]
          offlineBackfillIds = ordered.slice(FIRST_PAINT_PROFILES)
          await this.loadUsersData(ordered.slice(0, FIRST_PAINT_PROFILES))
        } else {
          // Small contexts (DMs, friends, small servers): load everyone.
          await this.loadUsersData(userIds)
        }
        if (session !== this.session) return

        this.applyPresenceRows(userIds, presence)
      }

      const context: UserContext = {
        id: contextId,
        type,
        userIds: new Set(userIds),
        lastSync: new Date(),
        partial: !!options.partial,
      }
      
      this.contexts.set(contextId, context)

      // The context must be registered BEFORE subscribers are notified. The
      // profile load above emits `data-refreshed` while this context does
      // NOT yet exist, so the reactive member-list computed recomputes
      // against an empty context. Without this explicit notify the list
      // stays blank until an unrelated event (e.g. a presence change) bumps
      // reactivity.
      this.emitEvent('context-updated', { contextId })

      if (type === 'server') {
        await this.setupServerPresence(contextId)
      }

      // Backfill the remaining profiles in the background.
      if (offlineBackfillIds.length > 0) {
        void this.backfillContextProfiles(contextId, offlineBackfillIds, presence)
      }

      debug.log(`Subscribed to ${type} context:`, contextId)
    } finally {
      if (this.pendingSubscriptions.get(contextId) === mine) this.pendingSubscriptions.delete(contextId)
      release()
    }
  }

  /**
   * Progressively load a context's remaining profiles (typically offline
   * members) in the background, emitting `context-updated` after each chunk so
   * the member list fills in without blocking the initial paint. Bails if the
   * context is torn down mid-backfill.
   */
  private async backfillContextProfiles(contextId: string, userIds: string[], presence: Map<string, PresenceRow>): Promise<void> {
    const session = this.session
    const live = () => session === this.session && this.contexts.has(contextId)
    for (let i = 0; i < userIds.length; i += PROFILE_BACKFILL_CHUNK) {
      if (!live()) return
      const chunk = userIds.slice(i, i + PROFILE_BACKFILL_CHUNK)
      try {
        const fetched = await this.loadUsersData(chunk)
        if (!live()) return
        this.applyPresenceRows(chunk, presence)
        // A fully cached chunk is already in the list from the subscribe-time
        // notify; re-emitting re-sorts the member list once per chunk.
        if (fetched) this.emitEvent('context-updated', { contextId })
      } catch (error) {
        debug.warn(`Profile backfill chunk failed for context ${contextId}:`, error)
      }
    }
    // The snapshot is as old as the backfill is long, and a broadcast for a profile not yet
    // cached changed nothing: presence is read again for the profiles loaded here.
    if (live()) await this.fetchPresence(userIds)
    debug.log(`Profile backfill complete for context ${contextId} (${userIds.length} users)`)
  }
  
  /**
   * Setup server broadcast channel.
   *
   * This channel is BROADCAST-ONLY. It receives:
   *   - presence_event broadcasts from the database: member join/leave,
   *     profile updates, emoji changes, and presence:update for members
   *
   * It does NOT use Supabase Presence (`.track()` + `.on('presence', ...)`):
   * unsubscribing on a server switch fired `presence:leave` for every peer and
   * read as going offline, and a peer could track another member's key.
   * Online/offline comes from the database (presence_heartbeat, get_presence).
   *
   * `CHANNEL_ERROR` and `TIMED_OUT` retry. A server close (CLOSED) ends the
   * channel: realtime-js does not rejoin it.
   */
  private async setupServerPresence(serverId: string, isRetry = false): Promise<void> {
    const channelName = `server-presence:${serverId}`
    debug.log('Subscribing to server broadcast channel:', serverId)

    // Prior channel + retry timer on this context are torn down before a new
    // subscribe; otherwise duplicates accumulate. The prior channel is detached
    // first, so its callbacks during removal are ignored.
    const prior = this.contexts.get(serverId)
    if (prior && (prior as any)._presenceRetryTimer) {
      clearTimeout((prior as any)._presenceRetryTimer)
      ;(prior as any)._presenceRetryTimer = null
    }
    const priorChannel = prior?.channel
    if (prior && priorChannel) {
      prior.channel = undefined
      try {
        await supabase.removeChannel(priorChannel)
      } catch (err) {
        debug.warn(`[Realtime] failed to remove previous server-presence:${serverId} channel:`, err)
      }
    }
    const context = this.contexts.get(serverId)
    // Torn down meanwhile (logout, leave server).
    if (!context) return

    const channel = supabase.channel(channelName, { config: { private: true } })
      .on('broadcast', { event: 'presence_event' }, (payload) => {
        const data = payload.payload ?? payload
        const type = data?.type as string
        console.log(`[Realtime] presence_event on server-presence:${serverId}`, { type, data })
        if (type === 'member:join') {
          this.handleServerMemberJoin(serverId, { new: { user_id: data.user_id } })
        } else if (type === 'member:leave') {
          this.handleServerMemberLeave(serverId, { old: { user_id: data.user_id } })
        } else if (type === 'profile:updated') {
          this.handleProfileUpdate(serverId, { new: data })
        } else if (type === 'presence:update') {
          this.applyPresenceUpdate(data)
        } else if (type?.startsWith('emoji:')) {
          this.handleEmojiBroadcast(data)
        }
      })

    // Registered before subscribe: the status callback checks it is the context's current channel.
    context.channel = channel

    // Set by an error; the next SUBSCRIBED re-reads what the channel missed.
    let missed = isRetry
    // realtime-js rejoins an errored channel on its own timer and calls this again for each
    // attempt, until the channel is removed.
    channel.subscribe((status: string, err?: Error) => {
      const ctx = this.contexts.get(serverId)
      // A removed or replaced channel, or a context torn down (logout, leave server).
      if (!ctx || ctx.channel !== channel) return
      const state = ctx as any
      if (status === 'SUBSCRIBED') {
        console.log(`[Realtime] server-presence:${serverId} → SUBSCRIBED`)
        state._presenceRetryAttempt = 0
        ;(state._presenceCloseBackoff ??= new ChannelCloseBackoff()).joined()
        if (state._presenceRetryTimer) {
          clearTimeout(state._presenceRetryTimer)
          state._presenceRetryTimer = null
        }
        if (missed) {
          missed = false
          void this.fetchPresence([...ctx.userIds])
          this.emitEvent('presence-event', { contextId: serverId, resync: true })
        }
      } else if (status === 'CLOSED') {
        ctx.channel = undefined
        // A pending retry opens the replacement.
        if (state._presenceRetryTimer) return
        const delay = (state._presenceCloseBackoff ??= new ChannelCloseBackoff()).next()
        debug.warn(`[Realtime] server-presence:${serverId} closed by the server; rebuilding in ${Math.round(delay)} ms`)
        state._presenceRetryTimer = setTimeout(() => {
          state._presenceRetryTimer = null
          if (!this.contexts.has(serverId)) return
          this.setupServerPresence(serverId, true).catch(retryErr => {
            debug.error(`[Realtime] server-presence:${serverId} retry failed:`, retryErr)
          })
        }, delay)
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        // Refused: not a member of the server, or the instance lacks the read policy.
        if (isChannelRefusal(err)) {
          console.warn(`[Realtime] server-presence:${serverId} refused; not retrying`, err?.message)
          ctx.channel = undefined
          if (state._presenceRetryTimer) {
            clearTimeout(state._presenceRetryTimer)
            state._presenceRetryTimer = null
          }
          state._presenceRetryAttempt = 0
          state._presenceRefused = true
          state._presenceRefusedToken = currentRealtimeToken()
          this.presenceTokenOff ??= onMemberToken((token) => this.retryRefusedPresence(token))
          supabase.removeChannel(channel).catch((removeErr) => {
            debug.warn(`[Realtime] failed to remove refused server-presence:${serverId} channel:`, removeErr)
          })
          return
        }
        missed = true
        // One app retry at a time; the rejoins realtime-js makes meanwhile neither re-arm nor count.
        if (state._presenceRetryTimer) return
        debug.error(`[Realtime] server-presence:${serverId} → ${status}`, err?.message)
        const attempt = state._presenceRetryAttempt ?? 0
        state._presenceRetryAttempt = attempt + 1
        // The timer lives on the context so unsubscribing cancels it.
        state._presenceRetryTimer = setTimeout(() => {
          state._presenceRetryTimer = null
          if (!this.contexts.has(serverId)) return
          this.setupServerPresence(serverId, true).catch(retryErr => {
            debug.error(`[Realtime] server-presence:${serverId} retry failed:`, retryErr)
          })
        }, channelRetryDelay(attempt))
      } else {
        console.log(`[Realtime] server-presence:${serverId} →`, status)
      }
    })
  }

  /** Rebuilds each server-presence topic refused on a token other than `token`. */
  private retryRefusedPresence(token: string): void {
    for (const [serverId, context] of this.contexts) {
      const state = context as any
      if (context.type !== 'server' || context.channel || !state._presenceRefused) continue
      if (state._presenceRefusedToken === token) continue
      state._presenceRefused = false
      this.setupServerPresence(serverId, true).catch(err => {
        debug.error(`[Realtime] server-presence:${serverId} retry failed:`, err)
      })
    }
  }

  private async handleServerMemberJoin(serverId: string, payload: any): Promise<void> {
    const newUserId = payload.new.user_id
    debug.log(`New member joined server ${serverId}:`, newUserId)
    
    const context = this.contexts.get(serverId)
    if (context) {
      // A partial context holds loaded members only; the directory places the new one.
      if (!context.partial) {
        context.userIds.add(newUserId)
        await this.loadUsersData([newUserId])
      }

      this.emitEvent('context-updated', { contextId: serverId, type: 'member-join', userId: newUserId })
    }
  }

  /**
   * Fires on user_servers row delete: the user left the server, as opposed
   * to switching away from viewing it.
   */
  private async handleServerMemberLeave(serverId: string, payload: any): Promise<void> {
    const leftUserId = payload.old.user_id
    debug.log(`Member left server ${serverId}:`, leftUserId)

    const context = this.contexts.get(serverId)
    if (context) {
      // Removes the user from this server's member list only.
      // `userData.isOnline` is untouched: leaving one server does not make a
      // user offline globally, and global presence owns online/offline.
      context.userIds.delete(leftUserId)

      this.emitEvent('context-updated', { contextId: serverId, type: 'member-leave', userId: leftUserId })
    }
  }

  /** Applies avatar, display name, color, and bio changes from DB events. */
  private async handleProfileUpdate(serverId: string, payload: any): Promise<void> {
    const updatedProfile = payload.new
    const userId = updatedProfile.user_id || updatedProfile.id
    
    debug.log(`Profile update received for user ${userId} in server ${serverId}:`, {
      display_name: updatedProfile.display_name,
      avatar_url: updatedProfile.avatar_url,
      banner_url: updatedProfile.banner_url,
      color: updatedProfile.color
    })
    
    const userData = this.users.get(userId)
    if (userData) {
      if (updatedProfile.federation_metadata !== undefined) {
        const dnEmojis = this.extractDisplayNameEmojis(updatedProfile.federation_metadata)
        if (dnEmojis) {
          userData.displayNameEmojis = dnEmojis
        }
      }
      if (updatedProfile.display_name !== undefined) {
        userData.displayName = updatedProfile.display_name
        userData.displayNameParts = this.profileNameParts(userData)
      }
      if (updatedProfile.avatar_url !== undefined) {
        userData.avatarUrl = updatedProfile.avatar_url
      }
      if (updatedProfile.banner_url !== undefined) {
        userData.bannerUrl = updatedProfile.banner_url
      }
      if (updatedProfile.bio !== undefined) {
        userData.bio = updatedProfile.bio
      }
      if (updatedProfile.color !== undefined) {
        userData.color = updatedProfile.color
      }
      if (updatedProfile.username !== undefined) {
        userData.username = updatedProfile.username
      }
      if (updatedProfile.custom_status !== undefined) {
        userData.customStatus = this.parseCustomStatus(updatedProfile.custom_status)
      }
      
      userData.lastCacheUpdate = new Date().toISOString()
      userData.source = 'database'
      
      this.emitEvent('user-updated', { userId })
      
      debug.log(`Updated user data for ${userData.displayName} in server ${serverId}`)
    } else {
      debug.log(`Loading fresh user data for ${userId} after profile update`)
      await this.loadUsersData([userId])
      
      this.emitEvent('user-updated', { userId })
    }
    
    this.emitEvent('context-updated', { 
      contextId: serverId, 
      type: 'profile-update', 
      userId 
    })
  }
  
  /**
   * Relay emoji broadcast events to the emoji cache store.
   */
  private handleEmojiBroadcast(data: any): void {
    try {
      const emojiStore = useEmojiCacheStore()
      const eventType = data.type === 'emoji:insert' ? 'INSERT'
                      : data.type === 'emoji:update' ? 'UPDATE'
                      : data.type === 'emoji:delete' ? 'DELETE'
                      : null
      if (!eventType) return
      emojiStore.handleEmojiUpdate({ eventType, new: data.new, old: data.old })
    } catch (err) {
      debug.warn('Failed to relay emoji broadcast:', err)
    }
  }

  /** Resolves true when any id needed a fetch. */
  private async loadUsersData(userIds: string[]): Promise<boolean> {
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    
    // Filter: load if missing, stale, has Unknown username, or presence snapshot
    // still needs a DB row for custom display-name emoji shortcodes.
    const missingUserIds = userIds.filter(id => {
      if (!uuidPattern.test(id)) {
        debug.warn(`Skipping non-UUID user ID in loadUsersData: ${id}`)
        return false
      }
      const existing = this.users.get(id)
      const hasUnknownUsername = !existing?.username || existing.username === 'Unknown' || existing.username === 'unknown'
      const needsPresenceEnrichment = existing?.source === 'presence' &&
        typeof existing.displayName === 'string' &&
        (EMOJI_SHORTCODE_TEST_REGEX.lastIndex = 0, EMOJI_SHORTCODE_TEST_REGEX.test(existing.displayName))
      return !existing || this.isUserDataStale(id) || hasUnknownUsername || needsPresenceEnrichment
    })
    
    if (missingUserIds.length === 0) return false

    // Coalesced into a single batched fetch. Many UI elements (e.g. one
    // <DisplayName> per message) call this with a single id in the same
    // tick; unbatched that is an N+1 storm of id=in.(oneId) queries. Callers
    // in the same microtask window share one id=in.(...) request, and the
    // cache check above keeps already-loaded users out of the queue.
    const waits: Promise<void>[] = []
    const toQueue = missingUserIds.filter(id => {
      const running = this.loadsInFlight.get(id)
      if (running) waits.push(running)
      return !running
    })

    if (toQueue.length > 0) {
      toQueue.forEach(id => this.userLoadQueue.add(id))
      if (!this.userLoadBatchPromise) {
        this.userLoadBatchPromise = new Promise<void>((resolve) => {
          queueMicrotask(() => {
            const batchIds = Array.from(this.userLoadQueue)
            this.userLoadQueue.clear()
            this.userLoadBatchPromise = null
            const run = this.executeUserLoad(batchIds)
            batchIds.forEach(id => this.loadsInFlight.set(id, run))
            run.finally(() => {
              batchIds.forEach(id => { if (this.loadsInFlight.get(id) === run) this.loadsInFlight.delete(id) })
              resolve()
            })
          })
        })
      }
      waits.push(this.userLoadBatchPromise)
    }

    await Promise.all(waits)
    return true
  }

  /**
   * Profile fetch for a coalesced, de-duplicated set of IDs.
   * Called only by loadUsersData() via the batch queue.
   */
  private async executeUserLoad(missingUserIds: string[]): Promise<void> {
    if (missingUserIds.length === 0) return

    debug.log(`Loading user data for ${missingUserIds.length} users`)

    const botIds = missingUserIds.filter(id => this.botIds.has(id))
    const profileIds = missingUserIds.filter(id => !this.botIds.has(id))
    const session = this.session

    try {
      const [profileLoaded, botLoaded] = await Promise.all([
        this.loadProfileRows(profileIds),
        this.loadBotRows(botIds),
      ])
      const loadedIds = [...profileLoaded, ...botLoaded]

      if (loadedIds.length > 0) {
        debug.log(`Loaded ${loadedIds.length} user profiles from database`)
        await this.enrichDisplayNameEmojis(profileLoaded)
        if (session !== this.session) return
        this.pruneUserCache()
        this.emitEvent('data-refreshed', { userIds: loadedIds })
      }
    } catch (error) {
      debug.error('Failed to load user data:', error)
    }
  }

  /** profiles rows for these ids into the cache; returns the ids read. */
  private async loadProfileRows(ids: string[]): Promise<string[]> {
    const loaded: string[] = []
    const session = this.session
    // The microtask batch coalescer merges dozens of single-id callers into
    // one id=in.(...) query. Requests are chunked so reverse proxies don't
    // 502, which surfaces in the browser as a bogus CORS error.
    for (let i = 0; i < ids.length; i += PROFILE_BACKFILL_CHUNK) {
      const chunk = ids.slice(i, i + PROFILE_BACKFILL_CHUNK)
      const { data: profiles, error } = await supabase
        .from('profiles')
        .select(profileBulkSelect())
        .in('id', chunk)
      if (session !== this.session) return []

      if (error) {
        debug.error('Failed to load user data chunk:', error)
        continue
      }

      profiles?.forEach((profile: any) => {
        this.users.set(profile.id, this.userFromProfile(profile))
        loaded.push(profile.id)
      })
    }
    return loaded
  }

  /**
   * Bots for these ids into the cache: get_bot_authors, 100 ids per call. An instance without
   * 'bot-authors' is read in the 1.9.9 client's order: the bots table (public and owned bots,
   * inactive ones included), then get_bot_profile for the ids it left out (bots installed in a
   * server of the caller; inactive bots and installations excluded). An id that reads no row is
   * not asked again for CACHE_TTL, a failed one for BOT_RETRY_MS: every load re-renders the rows
   * that asked.
   */
  private async loadBotRows(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return []
    const session = this.session
    const rows: BotAuthorRow[] = []
    const failed = new Set<string>()
    if (hasCapability('bot-authors')) {
      for (let i = 0; i < ids.length; i += BOT_AUTHORS_CHUNK) {
        const chunk = ids.slice(i, i + BOT_AUTHORS_CHUNK)
        const { data, error } = await supabase.rpc('get_bot_authors', { p_bot_ids: chunk })
        if (error) {
          debug.error('Failed to load bot authors:', error)
          chunk.forEach(id => failed.add(id))
          continue
        }
        rows.push(...((data ?? []) as BotAuthorRow[]))
      }
    } else {
      const unread: string[] = []
      for (let i = 0; i < ids.length; i += PROFILE_BACKFILL_CHUNK) {
        const chunk = ids.slice(i, i + PROFILE_BACKFILL_CHUNK)
        // eslint-disable-next-line no-restricted-syntax -- the user cache's own bot read, on an instance without get_bot_authors
        const { data, error } = await supabase
          .from('bots')
          .select('id, username, display_name, avatar_url')
          .in('id', chunk)
        if (error) {
          debug.error('Failed to load bots:', error)
          chunk.forEach(id => failed.add(id))
          continue
        }
        const read = new Set(((data ?? []) as BotAuthorRow[]).map(row => row.id))
        rows.push(...((data ?? []) as BotAuthorRow[]))
        unread.push(...chunk.filter(id => !read.has(id)))
      }
      await Promise.all(unread.map(async (id) => {
        const { data, error } = await supabase.rpc('get_bot_profile', { p_bot_id: id })
        if (error) failed.add(id)
        else if (data) rows.push(data as BotAuthorRow)
      }))
    }
    if (session !== this.session) return []
    const now = Date.now()
    const found = new Set(rows.map(row => row.id))
    for (const row of rows) this.users.set(row.id, this.userFromBot(row))
    for (const id of ids) {
      if (found.has(id)) this.botRetryAt.delete(id)
      else this.botRetryAt.set(id, now + (failed.has(id) ? BOT_RETRY_MS : this.CACHE_TTL))
    }
    return [...found]
  }

  /** ms until a bot id that read no row, or failed, is asked again; 0 when it may be asked now. */
  botRetryDelay(botId: string): number {
    return Math.max(0, (this.botRetryAt.get(botId) ?? 0) - Date.now())
  }

  /** Cache entry for a bot: the user shape with isBot set, presence off. */
  private userFromBot(row: BotAuthorRow): UserData {
    const existing = this.users.get(row.id)
    const now = new Date().toISOString()
    const dn = row.display_name || row.username
    return {
      id: row.id,
      username: row.username,
      displayName: dn,
      displayNameParts: this.resolveDisplayNameParts(dn),
      avatarUrl: row.avatar_url || undefined,
      domain: runtimeConfig.domain as string,
      isLocal: true,
      isBot: true,
      status: UserStatus.Offline,
      isOnline: false,
      isMobile: false,
      lastSeen: existing?.lastSeen ?? now,
      lastHeartbeat: existing?.lastHeartbeat ?? now,
      lastCacheUpdate: now,
      createdAt: existing?.createdAt ?? now,
      source: 'database',
      lastAccess: ++this.accessClock,
    }
  }

  /**
   * Loads bots as message authors into this cache, batched with profile loads. A bot then reads
   * through getUser, DisplayName and Avatar as any user does.
   */
  async ensureBotsLoaded(botIds: string[]): Promise<void> {
    const now = Date.now()
    const ids = botIds.filter(id => !(now < (this.botRetryAt.get(id) ?? 0)))
    if (ids.length === 0) return
    ids.forEach(id => this.botIds.add(id))
    await this.loadUsersData(ids)
  }

  /**
   * Caches bots another read answered with these columns; no request follows. `session`: the
   * currentSession() the read began under; rows read under an ended session are dropped.
   */
  primeBots(rows: BotAuthorRow[], session = this.session): void {
    if (session !== this.session) return
    const ids: string[] = []
    for (const row of rows) {
      if (!row?.id || !row.username) continue
      this.botIds.add(row.id)
      this.botRetryAt.delete(row.id)
      this.users.set(row.id, this.userFromBot(row))
      ids.push(row.id)
    }
    if (ids.length === 0) return
    this.pruneUserCache()
    this.emitEvent('data-refreshed', { userIds: ids })
  }

  /** A bot's owner saved its name or avatar: the cached entry takes the new values at once. */
  applyBotUpdate(update: { id: string; display_name?: string | null; avatar_url?: string | null }): void {
    const existing = this.users.get(update.id)
    if (!existing?.isBot) return
    this.users.set(update.id, this.userFromBot({
      id: update.id,
      username: existing.username,
      display_name: update.display_name !== undefined ? update.display_name : existing.displayName,
      avatar_url: update.avatar_url !== undefined ? update.avatar_url : existing.avatarUrl ?? null,
    }))
    this.emitEvent('data-refreshed', { userIds: [update.id] })
  }

  /** Cache entry for a profiles row; presence and pinned emojis carry over from the entry it replaces. */
  private userFromProfile(profile: any): UserData {
    const existing = this.users.get(profile.id)
    const dn = profile.display_name || profile.username || 'Unknown'
    const isLocal: boolean = profile.is_local ?? (
      !profile.domain ||
      profile.domain === runtimeConfig.domain
    )
    return {
      id: profile.id,
      username: profile.username || 'Unknown',
      handle: profile.web_handle ?? undefined,
      displayName: dn,
      displayNameEmojis: existing?.displayNameEmojis,
      displayNameParts: this.resolveDisplayNameParts(dn, existing?.displayNameEmojis, { customEmoji: isLocal }),
      avatarUrl: profile.avatar_url,
      bannerUrl: profile.banner_url,
      bio: profile.bio,
      color: profile.color,
      domain: profile.domain || runtimeConfig.domain as string,
      isLocal,
      // profiles.status is the user's manual choice; a cached entry holds presence, which wins.
      status: existing ? existing.status : (profile.status ?? UserStatus.Offline),
      customStatus: this.parseCustomStatus(profile.custom_status),
      isOnline: existing?.isOnline ?? false,
      isMobile: existing?.isMobile ?? false,
      lastSeen: existing?.lastSeen ?? profile.updated_at ?? new Date().toISOString(),
      lastHeartbeat: existing?.lastHeartbeat ?? new Date().toISOString(),
      lastCacheUpdate: new Date().toISOString(),
      createdAt: profile.created_at || new Date().toISOString(),
      updatedAt: profile.updated_at,
      isAdmin: profile.is_admin ?? existing?.isAdmin ?? false,
      isModerator: profile.is_moderator ?? existing?.isModerator ?? false,
      instanceRole: profile.instance_role ?? null,
      source: 'database',
      lastAccess: ++this.accessClock,
    }
  }

  /**
   * Caches members the directory answered: the profile columns of a bulk read with presence
   * as the caller sees it. No request follows unless a display name carries custom emoji.
   * `session` as primeBots.
   */
  async primeMembers(members: DirectoryMember[], session = this.session): Promise<void> {
    if (session !== this.session) return
    const ids: string[] = []
    for (const member of members) {
      if (!member?.id) continue
      const user = this.userFromProfile(member)
      if (member.id !== this.currentUserId) {
        user.isOnline = member.online === true
        user.isMobile = member.online === true && member.is_mobile === true
        if (member.online) {
          user.status = (member.presence_status as UserStatus) || UserStatus.Online
        } else if (user.status === UserStatus.Online) {
          // As markUserOffline: Away and Busy stay, Online reads Offline.
          user.status = UserStatus.Offline
        }
      } else {
        const self = this.users.get(member.id)
        if (self) {
          // The current user's status and presence are this client's own.
          user.status = self.status
          user.isOnline = self.isOnline
          user.isMobile = self.isMobile
        }
      }
      this.users.set(member.id, user)
      ids.push(member.id)
    }
    if (ids.length === 0) return
    await this.enrichDisplayNameEmojis(ids)
    if (session !== this.session) return
    this.pruneUserCache()
    this.emitEvent('data-refreshed', { userIds: ids })
  }

  /** Members a subscribed context holds; 0 for none. */
  getContextMemberCount(contextId: string): number {
    return this.contexts.get(contextId)?.userIds.size ?? 0
  }

  /** Replaces the members of a subscribed context. */
  setContextMembers(contextId: string, userIds: string[]): void {
    const context = this.contexts.get(contextId)
    if (!context) return
    context.userIds = new Set(userIds)
    context.lastSync = new Date()
    this.emitEvent('context-updated', { contextId })
  }

  /**
   * Lazy-load federation_metadata only for profiles whose display name contains
   * custom-emoji shortcodes. Avoids shipping large JSONB blobs in every bulk
   * member-list hydration.
   */
  private async enrichDisplayNameEmojis(userIds: string[]): Promise<void> {
    const session = this.session
    const needEnrich = userIds.filter(id => {
      const u = this.users.get(id)
      if (!u || u.isBot || u.displayNameEmojis?.length) return false
      if (typeof u.displayName !== 'string') return false
      EMOJI_SHORTCODE_TEST_REGEX.lastIndex = 0
      return EMOJI_SHORTCODE_TEST_REGEX.test(u.displayName)
    })
    if (needEnrich.length === 0) return

    const enrichedIds: string[] = []

    for (let i = 0; i < needEnrich.length; i += PROFILE_BACKFILL_CHUNK) {
      const chunk = needEnrich.slice(i, i + PROFILE_BACKFILL_CHUNK)
      const { data, error } = await supabase
        .from('profiles')
        .select('id, federation_metadata')
        .in('id', chunk)
      if (session !== this.session) return

      if (error || !data?.length) continue

      for (const row of data as Array<{ id: string; federation_metadata: unknown }>) {
        const dnEmojis = this.extractDisplayNameEmojis(row.federation_metadata)
        if (!dnEmojis?.length) continue
        const existing = this.users.get(row.id)
        if (!existing) continue
        existing.displayNameEmojis = dnEmojis
        existing.displayNameParts = this.profileNameParts(existing)
        enrichedIds.push(row.id)
      }
    }

    if (enrichedIds.length > 0) {
      this.emitEvent('data-refreshed', { userIds: enrichedIds })
    }
  }
  
  /** Returns the snake_case `User` shape kept for backwards compatibility. */
  getUserProfile(userId: string): any | null {
    const userData = this.users.get(userId)
    if (!userData) return null
    userData.lastAccess = ++this.accessClock
    
    return {
      id: userData.id,
      username: userData.username,
      display_name: userData.displayName,
      avatar_url: userData.avatarUrl,
      banner_url: userData.bannerUrl,
      bio: userData.bio,
      color: userData.color,
      created_at: userData.createdAt,
      updated_at: userData.updatedAt,
      status: userData.status,
      domain: userData.domain,
      roles: userData.roles || [],
      is_admin: userData.isAdmin || false,
      is_moderator: userData.isModerator || false,
      instance_role: userData.instanceRole ?? null,
      is_local: userData.isLocal,
      online_at: userData.lastSeen,
      last_seen: userData.lastSeen
    }
  }
  
  /** Fetches from the database when forced, uncached, or stale. A forced fetch keeps presence fields. */
  async fetchUserProfile(userId: string, forceRefresh: boolean = false): Promise<any | null> {
    // loadUsersData skips a fresh entry; an expired one is read again and merged.
    if (forceRefresh) this.expireUserData(userId)
    if (!this.users.has(userId) || this.isUserDataStale(userId)) {
      await this.loadUsersData([userId])
    }

    return this.getUserProfile(userId)
  }

  /** Marks a cached user stale so the next load reads its row. */
  private expireUserData(userId: string): void {
    const existing = this.users.get(userId)
    if (existing) this.users.set(userId, { ...existing, lastCacheUpdate: new Date(0).toISOString() })
  }
  
  async fetchMultipleUserProfiles(userIds: string[], forceRefresh: boolean = false): Promise<Record<string, any>> {
    if (forceRefresh) {
      userIds.forEach(id => this.users.delete(id))
    }
    
    await this.loadUsersData(userIds)
    
    const results: Record<string, any> = {}
    userIds.forEach(userId => {
      const profile = this.getUserProfile(userId)
      if (profile) {
        results[userId] = profile
      }
    })
    
    return results
  }

  /** Entry point for external stores. */
  async ensureUsersLoaded(userIds: string[]): Promise<void> {
    await this.loadUsersData(userIds)
  }

  /** Stale once the cache entry is older than CACHE_TTL. */
  private isUserDataStale(userId: string): boolean {
    const userData = this.users.get(userId)
    if (!userData) return true

    const age = Date.now() - new Date(userData.lastCacheUpdate).getTime()
    return age > this.CACHE_TTL
  }

  // Evicts the least recently read profiles outside every context, past MAX_UNPINNED_USERS.
  // Context members and the current user never count against the limit: a context of any
  // size leaves room for the authors, DM partners and voice occupants a view shows.
  private pruneUserCache(): void {
    const pinned = new Set<string>()
    if (this.currentUserId) pinned.add(this.currentUserId)
    for (const context of this.contexts.values()) {
      for (const id of context.userIds) pinned.add(id)
    }

    const evictable: Array<[string, number]> = []
    for (const [id, user] of this.users) {
      if (!pinned.has(id)) evictable.push([id, user.lastAccess ?? 0])
    }
    if (evictable.length <= this.MAX_UNPINNED_USERS) return

    evictable.sort((a, b) => a[1] - b[1])
    for (let i = 0; i < evictable.length - this.MAX_UNPINNED_USERS; i++) {
      this.users.delete(evictable[i][0])
    }
  }
  
  async updateCurrentUserStatus(status: UserStatus, isManual: boolean = true): Promise<void> {
    if (!this.currentUserId) throw new Error('No current user')
    
    debug.log('Updating current user status to:', UserStatus[status], isManual ? '(manual)' : '(automatic)')
    
    const userData = this.users.get(this.currentUserId)
    if (!userData) throw new Error('Current user data not found')
    
    if (isManual) {
      if (status === UserStatus.Away || status === UserStatus.Busy || status === UserStatus.Invisible) {
        this.wasManuallySet = true
        this.manualStatus = status
        this.saveManualStatusFlag()
        debug.log('Status manually set to:', UserStatus[status])
      } else if (status === UserStatus.Online) {
        this.wasManuallySet = false
        this.manualStatus = null
        this.clearManualStatusFlag()
        debug.log('Status manually set to Online - clearing manual flag')
      }
    }
    
    const previous = userData.status
    userData.status = status
    userData.lastCacheUpdate = new Date().toISOString()
    userData.lastHeartbeat = new Date().toISOString()

    // The account's status changes by this call alone (presence_set_status); heartbeats carry
    // none. An instance without presence-platforms reads the status from the heartbeat.
    const choice = isManual && status !== UserStatus.Offline && hasCapability('presence-platforms')
    if (choice) {
      this.statusChoices++
      this.statusChoicesInFlight++
    }

    try {
      // profiles.status is readable by anyone and push reads Busy from it: it
      // holds a manual choice only, Invisible as Online. Automatic changes and
      // liveness go to presence alone.
      if (isManual) {
        const { error } = await supabase
          .from('profiles')
          .update({ status: status === UserStatus.Invisible ? UserStatus.Online : status })
          .eq('id', this.currentUserId)
        if (error) {
          throw new Error(`Database update failed: ${error.message}`)
        }
      }

      if (choice) {
        const { error } = await supabase.rpc('presence_set_status', { p_status: status })
        if (error) {
          throw new Error(`Status update failed: ${error.message}`)
        }
      }

      await this.publishPresence()
      
      // Backup to localStorage
      try {
        userStorage.setItem('user_status', status.toString())
        debug.log('Status backed up to localStorage')
      } catch (localStorageError) {
        debug.warn('Failed to backup status to localStorage:', localStorageError)
      }
      
      this.emitEvent('status-changed', { userId: this.currentUserId, status })
      debug.log('Status updated successfully to:', UserStatus[status])
      
    } catch (error) {
      debug.error('Failed to update status:', error)
      // NOTE: the local change is already applied; only the DB write failed.
      // With presence-platforms the account kept its status: the change is undone, unless a
      // later choice is on its way.
      const self = this.users.get(this.currentUserId)
      if (choice && self && self.status === status && this.statusChoicesInFlight === 1) {
        self.status = previous
        this.emitEvent('user-updated', { userId: self.id })
      }
      throw error
    } finally {
      if (choice) this.statusChoicesInFlight--
    }
  }

  /**
   * @param customStatus - undefined clears the status.
   * @param durationMinutes - null or omitted means no expiry.
   */
  async setCustomStatus(customStatus: CustomUserStatus | undefined, durationMinutes?: number): Promise<void> {
    if (!this.currentUserId) throw new Error('No current user')
    
    const userData = this.users.get(this.currentUserId)
    if (!userData) throw new Error('Current user data not found')
    
    debug.log('Setting custom status:', customStatus?.text || '(clearing)')
    
    if (this.customStatusExpiryTimer) {
      clearTimeout(this.customStatusExpiryTimer)
      this.customStatusExpiryTimer = null
    }
    
    userData.customStatus = customStatus
    userData.lastCacheUpdate = new Date().toISOString()
    
    this.saveCustomStatusToLocalStorage(customStatus)
    
    // Expiry is cleared client-side at expiresAt; there is no pg_cron job.
    if (customStatus?.expiresAt) {
      const expiresAtMs = new Date(customStatus.expiresAt).getTime()
      const delay = Math.max(0, expiresAtMs - Date.now())
      this.customStatusExpiryTimer = setTimeout(() => {
        this.customStatusExpiryTimer = null
        this.clearCustomStatus().catch((err) => debug.warn('Auto-clear custom status failed:', err))
      }, delay)
    }
    
    // Persist to database for federation
    try {
      if (customStatus) {
        await supabase.rpc('set_custom_status', {
          p_user_id: this.currentUserId,
          p_type: (customStatus as any).type || 'custom',
          p_text: customStatus.text,
          p_emoji: customStatus.emoji,
          p_emoji_url: (customStatus as any).emoji_url,
          p_details: (customStatus as any).details,
          p_state: (customStatus as any).state,
          p_duration_minutes: durationMinutes || null,
        })
      } else {
        await supabase.rpc('clear_custom_status', {
          p_user_id: this.currentUserId,
        })
      }
    } catch (error) {
      debug.warn('Failed to persist custom status to database:', error)
      // Local state is already updated; execution continues.
    }

    this.emitEvent('custom-status-changed', { userId: this.currentUserId, customStatus })
    debug.log('Custom status updated and broadcast')
  }

  /**
   * Custom status with an activity type.
   * @param text - Primary status text.
   * @param options - emoji, details, state, duration.
   */
  async setRichPresence(
    type: 'custom' | 'playing' | 'listening' | 'watching' | 'competing' | 'streaming',
    text: string,
    options?: {
      emoji?: string
      emoji_url?: string
      details?: string
      state?: string
      durationMinutes?: number
    }
  ): Promise<void> {
    const customStatus: any = {
      type,
      text,
      emoji: options?.emoji,
      emoji_url: options?.emoji_url,
      details: options?.details,
      state: options?.state,
    }
    
    if (options?.durationMinutes) {
      customStatus.expiresAt = new Date(Date.now() + options.durationMinutes * 60 * 1000).toISOString()
    }
    
    await this.setCustomStatus(customStatus, options?.durationMinutes)
  }

  async clearCustomStatus(): Promise<void> {
    await this.setCustomStatus(undefined)
  }

  getCustomStatus(): CustomUserStatus | undefined {
    if (!this.currentUserId) return undefined
    return this.users.get(this.currentUserId)?.customStatus
  }

  /** Falls back to the database when the value is not cached. */
  async getUserCustomStatus(userId: string): Promise<CustomUserStatus | undefined> {
    const userData = this.users.get(userId)
    if (userData?.customStatus !== undefined) {
      return userData.customStatus
    }
    
    // If user data exists but customStatus is undefined, try to load it
    if (userData) {
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('custom_status')
          .eq('id', userId)
          .single()
        
        if (profile?.custom_status) {
          const customStatus = this.parseCustomStatus(profile.custom_status)
          userData.customStatus = customStatus
          return customStatus
        }
      } catch (error) {
        debug.warn('Failed to fetch user custom status:', error)
      }
    } else {
      // Not cached: the full profile load includes custom_status.
      await this.loadUsersData([userId])
      return this.users.get(userId)?.customStatus
    }
    
    return undefined
  }

  isCurrentUserMobile(): boolean {
    if (!this.currentUserId) return false
    return this.users.get(this.currentUserId)?.isMobile || false
  }
  
  
  /**
   * Updates this client's cache. Other clients learn the change from the database
   * (broadcast_profile_change).
   */
  async updateCurrentUserProfile(profileData: {
    displayName?: string
    avatarUrl?: string
    bannerUrl?: string
    bio?: string
    color?: string
    username?: string
  }): Promise<void> {
    if (!this.currentUserId) throw new Error('No current user')
    
    debug.log('Updating current user profile:', profileData)
    
    const userData = this.users.get(this.currentUserId)
    if (!userData) throw new Error('Current user data not found')
    
    if (profileData.displayName !== undefined) {
      userData.displayName = profileData.displayName
      userData.displayNameParts = this.resolveDisplayNameParts(profileData.displayName, userData.displayNameEmojis)
    }
    if (profileData.avatarUrl !== undefined) userData.avatarUrl = profileData.avatarUrl
    if (profileData.bannerUrl !== undefined) userData.bannerUrl = profileData.bannerUrl
    if (profileData.bio !== undefined) userData.bio = profileData.bio
    if (profileData.color !== undefined) userData.color = profileData.color
    if (profileData.username !== undefined) userData.username = profileData.username
    userData.lastCacheUpdate = new Date().toISOString()
    
    this.emitEvent('user-updated', { userId: this.currentUserId })
  }
  
  getUser(userId: string): UserData | null {
    const user = this.users.get(userId)
    if (!user) return null
    user.lastAccess = ++this.accessClock
    return user
  }
  
  getCurrentUser(): UserData | null {
    return this.currentUserId ? this.users.get(this.currentUserId) || null : null
  }
  
  getUsersInContext(contextId: string): UserData[] {
    const context = this.contexts.get(contextId)
    if (!context) return []
    
    return Array.from(context.userIds)
      .map(id => this.users.get(id))
      .filter(Boolean) as UserData[]
  }
  
  /** Every cached person; bots are authors only. */
  getAllUsers(): UserData[] {
    return Array.from(this.users.values()).filter(user => !user.isBot)
  }
  
  getOnlineUsers(): UserData[] {
    return Array.from(this.users.values()).filter(user => user.isOnline && !user.isBot)
  }
  
  async unsubscribeFromContext(contextId: string): Promise<void> {
    const context = this.contexts.get(contextId)
    if (context) {
      // The retry timer attached in `setupServerPresence`'s
      // CHANNEL_ERROR branch is cancelled here too. A pending retry would
      // otherwise resurrect the channel after teardown; the in-timer
      // `this.contexts.has` guard keeps that correct, but the timer still
      // pins memory until it fires.
      if ((context as any)._presenceRetryTimer) {
        clearTimeout((context as any)._presenceRetryTimer)
        ;(context as any)._presenceRetryTimer = null
      }
      // Detached first: unsubscribe() reports CLOSED inline.
      const channel = context.channel
      context.channel = undefined
      if (channel) {
        await channel.unsubscribe()
      }
    }

    this.contexts.delete(contextId)
    debug.log('Unsubscribed from context:', contextId)
  }
  
  /** Drops every cached status whose expiresAt has passed, announcing each. */
  dropExpiredStatuses(now: number = Date.now()): void {
    for (const [userId, data] of this.users) {
      const expiresAt = data.customStatus?.expiresAt
      if (expiresAt && Date.parse(expiresAt) <= now) {
        data.customStatus = undefined
        this.emitEvent('custom-status-changed', { userId, customStatus: undefined })
      }
    }
  }

  private startStatusExpirySweep(): void {
    if (this.statusExpirySweep) return
    this.statusExpirySweep = setInterval(() => this.dropExpiredStatuses(), 30_000)
  }

  private emitEvent(type: string, data: any): void {
    this.dispatchEvent(new CustomEvent(type, { detail: data }))
  }
  
  /**
   * Extract display_name_emojis from federation_metadata.
   * Normalizes to { id, name, url } so display names render for uncached
   * users (e.g. a server card owner).
   */
  private extractDisplayNameEmojis(federationMetadata: any): Array<{ id: string; name: string; url: string }> | undefined {
    if (!federationMetadata) return undefined
    try {
      const meta = typeof federationMetadata === 'string' ? JSON.parse(federationMetadata) : federationMetadata
      if (Array.isArray(meta.display_name_emojis) && meta.display_name_emojis.length > 0) {
        return meta.display_name_emojis.map((e: any) => {
          const name = (e.name || '').replace(/:/g, '')
          return { id: e.id || e.name || name || '', name, url: e.url || '' }
        }).filter((e: { name: string; url: string }) => e.name && e.url)
      }
    } catch { /* ignore */ }
    return undefined
  }

  /**
   * Resolve display name shortcodes into structured parts.
   * Priority: pinnedEmojis (from federation_metadata) > emoji cache > unified emoji pack.
   * Called once per profile load/update - not on every render. `customEmoji: false` reads the
   * unified pack alone: a name of unknown origin, whose shortcodes may name another instance's
   * emoji, draws none of this instance's and looks none up.
   */
  resolveDisplayNameParts(
    displayName: string | any[],
    pinnedEmojis?: Array<{ id: string; name: string; url: string }>,
    options: { customEmoji?: boolean } = {},
  ): DisplayNamePart[] | undefined {
    const customEmoji = options.customEmoji !== false
    if (!displayName) return undefined

    if (typeof displayName !== 'string') {
      if (Array.isArray(displayName)) return displayName as DisplayNamePart[]
      return undefined
    }

    EMOJI_SHORTCODE_TEST_REGEX.lastIndex = 0
    if (!EMOJI_SHORTCODE_TEST_REGEX.test(displayName)) return undefined

    // Lazy-loads emoji data. unifiedEmojiService calls
    // reResolveAllDisplayNames() when the load completes.
    if (!unifiedEmojiLoaded.value) {
      loadEmojiData().catch(() => {})
    }

    const pinnedMap = new Map<string, { id: string; name: string; url: string }>()
    if (pinnedEmojis) {
      for (const e of pinnedEmojis) {
        pinnedMap.set(e.name, e)
      }
    }

    const parts: DisplayNamePart[] = []
    const pendingDbTokens: string[] = []
    let lastIndex = 0
    let match: RegExpExecArray | null

    // Fresh regex per call - never share `g`-flag regexes with `.exec()` loops
    // (see emojiShortcodeResolver.createShortcodeRegex for rationale).
    const matcher = createShortcodeRegex()
    while ((match = matcher.exec(displayName)) !== null) {
      const token = match[1]
      const parsed = parseEmojiShortcodeToken(token)

      if (match.index > lastIndex) {
        parts.push({ type: 'text', text: displayName.substring(lastIndex, match.index) })
      }

      const pinned =
        pinnedMap.get(parsed.token) ??
        pinnedMap.get(parsed.baseName)

      let emojiPart: { id: string; name: string; url: string } | null = null
      if (pinned?.url) {
        emojiPart = { id: pinned.id || pinned.name || '', name: pinned.name, url: pinned.url }
      } else {
        const fromCache = customEmoji ? findCustomEmojiInCache(parsed.token) ?? getDbCachedEmoji(parsed.token) : null
        if (fromCache?.url) {
          emojiPart = { id: fromCache.id, name: fromCache.name, url: fromCache.url }
        } else {
          emojiPart = resolveUnifiedEmojiDisplay(parsed.baseName)
        }
      }

      if (emojiPart?.url) {
        parts.push({ type: 'emoji', emoji: emojiPart })
      } else {
        parts.push({ type: 'text', text: match[0] })
        // Tokens already proven absent are not enqueued; otherwise
        // ensureCustomEmojisResolved → reResolveAllDisplayNames loops.
        if (customEmoji && !parsed.isUuid && !isDbMissCached(parsed.token)) {
          pendingDbTokens.push(parsed.token)
        }
      }

      lastIndex = match.index + match[0].length
    }

    if (lastIndex < displayName.length) {
      parts.push({ type: 'text', text: displayName.substring(lastIndex) })
    }

    if (pendingDbTokens.length > 0) {
      ensureCustomEmojisResolved(pendingDbTokens)
        .then(resolved => {
          // Re-resolve only when a token loaded; otherwise missing emojis
          // loop forever.
          if (resolved > 0) this.reResolveAllDisplayNames()
        })
        .catch(() => {})
    }

    const hasEmoji = parts.some(p => p.type === 'emoji')
    return hasEmoji ? parts : undefined
  }

  /**
   * A cached profile's name parts. A remote profile's shortcodes draw the emoji its instance sent
   * (display_name_emojis) and none of this instance's custom emoji.
   */
  private profileNameParts(user: UserData): DisplayNamePart[] | undefined {
    return this.resolveDisplayNameParts(user.displayName, user.displayNameEmojis, { customEmoji: user.isLocal !== false })
  }

  /**
   * Re-resolve display name parts for all cached users.
   * Called when the emoji cache updates (emoji renamed/deleted/added).
   */
  reResolveAllDisplayNames(): void {
    let changed = false
    for (const [_userId, userData] of this.users) {
      const newParts = this.profileNameParts(userData)
      const hadParts = !!userData.displayNameParts
      const hasParts = !!newParts
      if (hadParts !== hasParts || JSON.stringify(userData.displayNameParts) !== JSON.stringify(newParts)) {
        userData.displayNameParts = newParts
        changed = true
      }
    }
    if (changed) {
      this.emitEvent('user-updated', { reason: 'emoji-cache-changed' })
    }
  }

  /**
   * No-op: presence is read per context and kept current by heartbeats and
   * presence:update events, not on route changes.
   */
  async refreshGlobalPresence(): Promise<void> {
    // Intentionally empty.
  }
  
  async cleanup(): Promise<void> {
    debug.log('Cleaning up User Data Service')
    this.session++
    this.userLoadQueue.clear()
    this.loadsInFlight.clear()
    this.pendingSubscriptions.clear()

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.statusExpirySweep) {
      clearInterval(this.statusExpirySweep)
      this.statusExpirySweep = null
    }
    this.presenceOfflineSent = false
    this.deviceIdle = false
    this.beatOwed = false
    this.intervalsSinceBeat = 0
    activityTracker.removeEventListener('idle-change', this.onIdleChange)
    activityTracker.stopTracking()
    this.presenceEnded = false
    this.presenceSending = null
    this.presenceWaiting = null
    this.lastPublishedStatus = null

    if (this.customStatusExpiryTimer) {
      clearTimeout(this.customStatusExpiryTimer)
      this.customStatusExpiryTimer = null
    }
    
    // Unsubscribes every context and cancels pending presence-error retry
    // timers (see unsubscribeFromContext).
    for (const context of this.contexts.values()) {
      if ((context as any)._presenceRetryTimer) {
        clearTimeout((context as any)._presenceRetryTimer)
        ;(context as any)._presenceRetryTimer = null
      }
      const channel = context.channel
      context.channel = undefined
      if (channel) {
        await channel.unsubscribe()
      }
    }
    
    this.presenceOffs.forEach(off => off())
    this.presenceOffs = []
    this.presenceAuthUnsub?.()
    this.presenceAuthUnsub = null
    this.presenceAccessToken = null

    // Clears the pagehide hook installed by `setupGlobalPresence`.
    // Otherwise a logout followed by a tab close calls untrack against a
    // torn-down service. The next sign-in re-installs it.
    if (typeof window !== 'undefined' && (window as any).__harmonyPresenceCleanup) {
      delete (window as any).__harmonyPresenceCleanup
    }
    
    this.users.clear()
    this.contexts.clear()
    // Which bots an account sees depends on its servers.
    this.botIds.clear()
    this.botRetryAt.clear()
    this.currentUserId = null
    this.initialized = false
    
    debug.log('User Data Service cleaned up')
  }
  
  async refresh(): Promise<void> {
    debug.log('Refreshing all user data')
    
    const userIds = Array.from(this.users.keys())
    this.users.clear()
    
    if (userIds.length > 0) {
      await this.loadUsersData(userIds)
    }
    
    if (this.currentUserId) {
      const userData = this.users.get(this.currentUserId)
      if (userData) {
        await this.initializeCurrentUser(this.currentUserId, userData.username, userData.avatarUrl)
      }
    }
    
    this.emitEvent('data-refreshed', {})
    debug.log('User data refreshed')
  }
  
  getStats() {
    return {
      totalUsers: this.users.size,
      onlineUsers: this.getOnlineUsers().length,
      contexts: this.contexts.size,
      currentUser: this.currentUserId,
      initialized: this.initialized,
      presenceActive: this.presenceOffs.length > 0
    }
  }
  
  /** Used for mention parsing. Searches the cache only. */
  findUserIdByUsername(username: string, domain?: string): string | null {
    // The local host is the bare form. A bare username matches local users
    // only; a remote user of the same name is a different account.
    const localDomain = ((runtimeConfig.domain as string) || '').toLowerCase();
    if (domain && domain.toLowerCase() === localDomain) domain = undefined;
    const searchKey = domain ? `${username}@${domain}`.toLowerCase() : username.toLowerCase();
    
    for (const [userId, userData] of this.users.entries()) {
      if (userData.isBot) continue
      if (!domain && userData.isLocal && userData.username.toLowerCase() === searchKey) {
        return userId;
      }
      
      // Remote users, or an explicit domain, match on username@domain.
      if (domain && userData.domain) {
        const userKey = `${userData.username}@${userData.domain}`.toLowerCase();
        if (userKey === searchKey) {
          return userId;
        }
      }
    }
    
    return null;
  }

  // triggerPresenceSync removed: no per-server presence state remains to
  // sync. To force-refresh a context, call `refresh()` (re-loads from DB) or
  // `refreshGlobalPresence()`.

  
  getOnlineUsersInContext(contextId: string): { online: UserData[], offline: UserData[] } {
    const context = this.contexts.get(contextId)
    if (!context) {
      return { online: [], offline: [] }
    }
    
    const users = Array.from(context.userIds)
      .map(id => this.users.get(id))
      .filter(Boolean) as UserData[]
    
    const online = users.filter(user => user.isOnline)
    const offline = users.filter(user => !user.isOnline)
    
    return { online, offline }
  }
}

export const userDataService = new UserDataService()