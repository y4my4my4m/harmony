<template>
  <!-- Full-screen overlay: edge swipes would open the layout's drawers behind it. -->
  <div
    class="user-settings"
    data-block-sidebar-gestures
    @compositionstart="fieldIme.compositionStart()"
    @compositionend="fieldIme.compositionEnd($event)"
  >
    <div class="user-settings-container">
      <div v-if="isMobile" ref="mobileNavEl" class="mobile-nav">
        <button
          type="button"
          class="mobile-menu-btn"
          :aria-label="$t('settings.a11y.sections')"
          v-bind="drawerToggleAttrs"
          @click="toggleSidebar"
        >
          <div class="hamburger-icon" aria-hidden="true">
            <span></span>
            <span></span>
            <span></span>
          </div>
        </button>
        <h1 class="mobile-title">{{ showSidebar ? $t('settings.userSettings') : currentSectionLabel }}</h1>
        <button type="button" class="mobile-close-btn" @click="requestClose" :aria-label="$t('settings.a11y.close')">
          <CloseIcon aria-hidden="true" />
        </button>
      </div>

      <!-- Sidebar Navigation -->
      <div 
        id="user-settings-sidebar"
        ref="sidebarEl"
        class="settings-sidebar" 
        :class="{ 'mobile-hidden': isMobile && !showSidebar }"
      >
        <div class="settings-sidebar-content">
          <h1 class="settings-title" v-if="!isMobile">{{ $t('settings.userSettings') }}</h1>
          
          <nav class="settings-nav" :aria-label="$t('settings.a11y.sections')" data-testid="user-settings-nav">
            <div class="nav-section">
              <h2 :id="`${navId}-user`" class="nav-section-title">{{ $t('settings.userSettings') }}</h2>
              <ul class="nav-list" :aria-labelledby="`${navId}-user`">
                <li v-for="section in userSections" :key="section.id">
                  <button
                    type="button"
                    class="nav-item"
                    :class="{ active: activeSection === section.id }"
                    :aria-current="activeSection === section.id ? 'page' : undefined"
                    @click="setActiveSection(section.id)"
                  >
                    <component :is="section.icon" class="nav-icon" aria-hidden="true" />
                    {{ $t(section.label) }}
                  </button>
                </li>
              </ul>
            </div>

            <div class="nav-section">
              <h2 :id="`${navId}-app`" class="nav-section-title">{{ $t('navigation.settings') }}</h2>
              <ul class="nav-list" :aria-labelledby="`${navId}-app`">
                <li v-for="section in appSections" :key="section.id">
                  <button
                    type="button"
                    class="nav-item"
                    :class="{ active: activeSection === section.id }"
                    :aria-current="activeSection === section.id ? 'page' : undefined"
                    @click="setActiveSection(section.id)"
                  >
                    <component :is="section.icon" class="nav-icon" aria-hidden="true" />
                    {{ $t(section.label) }}
                    <template v-if="section.id === 'announcements' && announcementUnreadCount > 0">
                      <span class="nav-badge" aria-hidden="true">
                        {{ announcementUnreadCount > 99 ? '99+' : announcementUnreadCount }}
                      </span>
                      <span class="sr-only">, {{ $t('settings.a11y.unreadAnnouncements', { count: announcementUnreadCount }, announcementUnreadCount) }}</span>
                    </template>
                  </button>
                </li>
              </ul>
            </div>

            <div class="nav-section" v-if="adminSections.length > 0 && isStaff">
              <h2 :id="`${navId}-admin`" class="nav-section-title">{{ $t('settings.administration') }}</h2>
              <ul class="nav-list" :aria-labelledby="`${navId}-admin`">
                <li v-for="section in adminSections" :key="section.id">
                  <router-link
                    :to="section.path"
                    class="nav-item admin-link"
                  >
                    <component :is="section.icon" class="nav-icon" aria-hidden="true" />
                    {{ $t(section.label) }}<template v-if="section.id === 'admin' && instancePending > 0">
                      <span class="nav-badge report-count-badge" aria-hidden="true" data-testid="admin-reports-badge">{{ badgeCount(instancePending) }}</span>
                      <span class="sr-only">, {{ $t('moderation.reportAlert.pendingA11y', { count: instancePending }, instancePending) }}</span>
                    </template>
                  </router-link>
                </li>
              </ul>
            </div>

            <div class="nav-section">
              <button 
                type="button"
                class="nav-item logout-btn"
                @click="handleLogout"
              >
                <LogoutIcon class="nav-icon" aria-hidden="true" />
                {{ $t('auth.logout') }}
              </button>
            </div>
          </nav>
          <SettingsBuildFooter />
        </div>
      </div>

      <!-- Sidebar Overlay (mobile) -->
      <div 
        v-if="isMobile && showSidebar" 
        ref="overlayEl"
        class="sidebar-overlay"
        aria-hidden="true"
        @click="closeSidebar"
      ></div>

      <!-- Main Content Area -->
      <div class="settings-main">
        <div ref="contentEl" class="settings-content">
          <!-- My Account Section -->
          <UserAccountSettings
            v-if="activeSection === 'account'"
            :profile="profile"
            :loading="loading"
            :banner-uploading="bannerUploading"
            :save-profile="handleProfileUpdate"
            @upload-avatar="handleAvatarUpload"
            @upload-banner="handleBannerUpload"
          />

          <SecuritySettings v-if="activeSection === 'security'" />

          <!-- Privacy & Safety Section (includes encryption) -->
          <PrivacySettings
            v-else-if="activeSection === 'privacy'"
            :profile="profile"
            :loading="loading"
          />

          <!-- My Bots -->
          <UserBotsManagement
            v-else-if="activeSection === 'bots'"
            :loading="loading"
          />

          <MyEmojisSettings v-else-if="activeSection === 'emojis'" />

          <StickerSettings
            v-else-if="activeSection === 'stickers' && personalStickers"
            scope="user"
            :can-manage="true"
            :title="t('stickers.manage.myTitle')"
            :description="t('stickers.manage.myDescription')"
          />

          <!-- Appearance Section -->
          <AppearanceSettings 
            v-else-if="activeSection === 'appearance'"
            :profile="profile"
            :loading="loading"
            @update-appearance="handleAppearanceUpdate"
          />

          <!-- Audio Themes Section -->
          <AudioThemeSettings 
            v-else-if="activeSection === 'audio'"
            :loading="loading"
          />

          <!-- Unified Notifications Section -->
          <NotificationSettings 
            v-else-if="activeSection === 'notifications'"
            :loading="loading"
            @update-notifications="handleNotificationsUpdate"
          />

          <!-- Instance Announcements Archive -->
          <AnnouncementsSettings
            v-else-if="activeSection === 'announcements'"
            :loading="loading"
          />

          <!-- Voice & Video Section -->
          <VoiceVideoSettings 
            v-else-if="activeSection === 'voice'"
            :loading="loading"
            @update-voice-settings="handleVoiceSettingsUpdate"
          />

          <!-- Keybinds Section -->
          <KeybindSettings 
            v-else-if="activeSection === 'keybinds'"
            :loading="loading"
            @update-keybinds="handleKeybindsUpdate"
          />

          <!-- Language Section -->
          <LanguageSettings 
            v-else-if="activeSection === 'language'"
            :loading="loading"
            @update-language="handleLanguageUpdate"
          />

          <!-- Advanced Settings -->
          <AdvancedSettings 
            v-else-if="activeSection === 'advanced'"
            :loading="loading"
            @update-advanced="handleAdvancedUpdate"
          />
        </div>
      </div>

      <!-- Close Button (desktop only) -->
      <button 
        v-if="!isMobile"
        type="button"
        class="settings-close"
        @click="requestClose"
        :aria-label="$t('settings.a11y.close')"
      >
        <CloseIcon aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { hasOpenLayer } from '@/utils/a11y/layers'
import { createImeKeyFilter } from '@/utils/editorShortcuts'
import { ref, onMounted, computed, watch, onUnmounted, nextTick, useId, provide } from 'vue'
import { badgeCount, refreshInstancePendingReports, useReportQueueCounts } from '@/composables/useReportQueueCounts'
import { debug } from '@/utils/debug'
import { useRouter, useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '@/stores/auth'
import { useProfileStore } from '@/stores/useProfile'
import { updateProfile, uploadAvatar, uploadBanner } from '@/services/ProfileService'
import { normalizeAvatarForStorage } from '@/utils/avatarUtils'
import { createSettingsNavigator, type SettingsSection } from '@/utils/settingsUtils'
import { useUserData } from '@/composables/useUserData'
import { useMobileGestures } from '@/composables/useMobileGestures'
import type { User } from '@/types'
import { useToast } from 'vue-toastification'

// Components
import UserAccountSettings from '@/components/settings/user/UserAccountSettings.vue'
import PrivacySettings from '@/components/settings/user/PrivacySettings.vue'
import SecuritySettings from '@/components/settings/user/SecuritySettings.vue'
import AppearanceSettings from '@/components/settings/user/AppearanceSettings.vue'
import AudioThemeSettings from '@/components/settings/user/AudioThemeSettings.vue'
import NotificationSettings from '@/components/settings/user/NotificationSettings.vue'
import VoiceVideoSettings from '@/components/settings/user/VoiceVideoSettings.vue'
import KeybindSettings from '@/components/settings/user/KeybindSettings.vue'
import LanguageSettings from '@/components/settings/user/LanguageSettings.vue'
import AdvancedSettings from '@/components/settings/user/AdvancedSettings.vue'
import UserBotsManagement from '@/components/settings/user/UserBotsManagement.vue'
import MyEmojisSettings from '@/components/settings/user/MyEmojisSettings.vue'
import StickerSettings from '@/components/stickers/StickerSettings.vue'
import AnnouncementsSettings from '@/components/settings/user/AnnouncementsSettings.vue'
import SettingsBuildFooter from '@/components/settings/user/SettingsBuildFooter.vue'
import { useAnnouncementUnreadCount } from '@/composables/useAnnouncementUnreadCount'
import { useDrawer } from '@/composables/useDrawer'
import { useConfirmDialog } from '@/composables/useConfirmDialog'
import { accountDraftDirty, discardAccountDraft } from '@/composables/useAccountDraft'
import { focusSectionHeading } from '@/utils/a11y/settingsFocus'
import { CLOSE_USER_SETTINGS, leaveSettings, markedState, settingsEntryOf } from '@/utils/settingsHistory'

// Icons
import UserIcon from '@/components/icons/User.vue'
import ShieldIcon from '@/components/icons/Shield.vue'
import LockIcon from '@/components/icons/Lock.vue'
import PaletteIcon from '@/components/icons/Palette.vue'
import VoiceIcon from '@/components/icons/VoiceIcon.vue'
import BellIcon from '@/components/icons/Bell.vue'
import MegaphoneIcon from '@/components/icons/Megaphone.vue'
import MicIcon from '@/components/icons/Mic.vue'
import KeyboardIcon from '@/components/icons/Keyboard.vue'
import GlobeIcon from '@/components/icons/Globe.vue'
import CogIcon from '@/components/icons/Cog.vue'
import RobotIcon from '@/components/icons/Robot.vue'
import EmojiIcon from '@/components/icons/EmojiIcon.vue'
import StickerIcon from '@/components/icons/StickerIcon.vue'
import { hasCapability } from '@/services/instanceCapabilities'
import { useInstanceSettingsStore } from '@/stores/useInstanceSettings'
import { useStickersStore } from '@/stores/useStickers'
import { stickerSectionListed } from '@/utils/stickerLimits'
import LogoutIcon from '@/components/icons/Logout.vue'
import CloseIcon from '@/components/icons/Close.vue'

// Props
interface Props {
  section?: string
}

const props = withDefaults(defineProps<Props>(), {
  section: 'account'
})

// Composables
const router = useRouter()
const route = useRoute()
const authStore = useAuthStore()
const profileStore = useProfileStore()
const toast = useToast()
const { t } = useI18n()
const settingsNav = createSettingsNavigator(router)
const { updateCurrentUserProfile } = useUserData()
const { handleTouchStart, handleTouchMove, handleTouchEnd } = useMobileGestures()
const { confirm } = useConfirmDialog()

// The Settings history stack this view was entered on (utils/settingsHistory.ts). Every
// entry the view shows records it, so a later visit to any of them finds the same base.
const settingsEntry = settingsEntryOf(typeof window !== 'undefined' ? window.history.state : null)
function markHistoryEntry() {
  if (typeof window === 'undefined') return
  const marked = markedState(window.history.state, settingsEntry)
  if (marked) window.history.replaceState(marked, '')
}
markHistoryEntry()
watch(() => route.fullPath, markHistoryEntry, { flush: 'post' })

// Reactive state
const loading = ref(false)
const bannerUploading = ref(false)
const profile = ref<User | null>(null)
const activeSection = ref(props.section || 'account')
// On mobile, entering settings without a specific section starts with the
// nav open so users see where they are before a section takes over the
// screen. Deep links to a section keep it closed.
// NOTE: check the raw route param, not `props.section` - withDefaults gives
// that a fallback of 'account', so it's never falsy and this check always
// failed (the gear/status-picker entry point pushes { name: 'UserSettings' }
// with no params, same as a bare "/settings" visit).
const showSidebar = ref(
  typeof window !== 'undefined' && window.innerWidth <= 768 && !route.params.section
)
const windowWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1024)

// Computed properties
const isMobile = computed(() => windowWidth.value <= 768)

const navId = `user-settings-nav-${useId()}`
const sidebarEl = ref<HTMLElement | null>(null)
const mobileNavEl = ref<HTMLElement | null>(null)
const overlayEl = ref<HTMLElement | null>(null)
const contentEl = ref<HTMLElement | null>(null)

// Mobile: the section list is an off-canvas drawer, inert while closed and
// modal while open; the header with its toggle stays reachable. At /settings the
// list is the page itself and takes no Back entry of its own: Back leaves Settings.
const { toggleAttrs: drawerToggleAttrs } = useDrawer({
  open: showSidebar,
  elements: () => [sidebarEl.value],
  collapsible: isMobile,
  modal: isMobile,
  keep: () => [mobileNavEl.value, overlayEl.value],
  onClose: () => { showSidebar.value = false },
  ids: ['user-settings-sidebar'],
  history: () => !!route.params.section,
})

// Back from a section to /settings on a phone shows the list again.
watch(() => route.params.section, (section, previous) => {
  if (!section && previous && isMobile.value) showSidebar.value = true
})

const currentSectionLabel = computed(() => {
  const allSections = [...userSections.value, ...appSections.value]
  const section = allSections.find(s => s.id === activeSection.value)
  return section ? t(section.label) : t('settings.title')
})

// My stickers is listed while max_personal_stickers_per_user allows personal stickers, or while
// the account holds some from before the instance turned them off. The count is read once per
// visit, so removing the last one keeps the section open.
const instanceSettings = useInstanceSettingsStore()
const stickersStore = useStickersStore()
const instanceSettingsRead = ref(false)
const heldPersonalStickers = ref<number | null>(null)
const personalStickers = computed<boolean | null>(() => {
  if (!hasCapability('custom-stickers')) return false
  const cap = instanceSettings.isLoaded
    ? instanceSettings.settings.maxPersonalStickersPerUser
    : instanceSettingsRead.value ? 0 : null
  return stickerSectionListed(cap, heldPersonalStickers.value)
})

async function readPersonalStickers() {
  if (!hasCapability('custom-stickers')) return
  await instanceSettings.fetchSettings()
  instanceSettingsRead.value = true
  if (instanceSettings.isLoaded && instanceSettings.settings.maxPersonalStickersPerUser > 0) return
  const profileId = profileStore.profile?.id
  try {
    heldPersonalStickers.value = profileId ? (await stickersStore.myStickers(profileId)).length : 0
  } catch (error) {
    debug.warn('Personal sticker count failed:', error)
    heldPersonalStickers.value = 0
  }
}

// Navigation sections
const userSections = computed(() => [
  { id: 'account', label: 'settings.account', icon: UserIcon },
  { id: 'security', label: 'settings.security', icon: LockIcon },
  { id: 'privacy', label: 'settings.privacy', icon: ShieldIcon },
  { id: 'bots', label: 'settings.myBots', icon: RobotIcon },
  { id: 'emojis', label: 'settings.myEmojis.title', icon: EmojiIcon },
  ...(personalStickers.value ? [{ id: 'stickers', label: 'stickers.manage.myTitle', icon: StickerIcon }] : [])
])

const appSections = computed(() => [
  { id: 'announcements', label: 'settings.announcements.title', icon: MegaphoneIcon },
  { id: 'notifications', label: 'settings.notifications.title', icon: BellIcon },
  { id: 'appearance', label: 'settings.appearance.title', icon: PaletteIcon },
  { id: 'voice', label: 'settings.voice.title', icon: MicIcon },
  { id: 'keybinds', label: 'settings.keybinds.title', icon: KeyboardIcon },
  { id: 'audio', label: 'settings.audio.title', icon: VoiceIcon },
  { id: 'language', label: 'settings.language.title', icon: GlobeIcon },
  { id: 'advanced', label: 'settings.advanced.title', icon: CogIcon },
])

// Reactive unread-announcement count for the sidebar badge. The composable
// is module-level so this stays in sync with any other consumer (e.g. the
// "View past announcements" link in the AnnouncementPopup footer) without
// extra plumbing. `autoRefresh` triggers an initial fetch on mount.
const {
  unreadCount: announcementUnreadCount,
} = useAnnouncementUnreadCount({ autoRefresh: true })

const adminSections = computed(() => {
  if (!authStore.session?.user?.id) return []
  
  // Visibility is gated in the template by `isStaff`; moderators reach the same panel.
  return [
    { id: 'admin', label: isAdmin.value ? 'settings.instanceAdmin' : 'settings.instanceModeration', icon: CogIcon, isExternal: true, path: '/admin' },
  ]
})

// Valid sections
const validSections = computed(() => [
  ...userSections.value.map(s => s.id),
  ...appSections.value.map(s => s.id)
])

/** A section the view may show; My stickers waits while personalStickers is undecided. */
const sectionAllowed = (section: string) =>
  validSections.value.includes(section) || (section === 'stickers' && personalStickers.value === null)

// My stickers opened before the instance settings were read: it closes once they turn it off.
watch(personalStickers, (listed) => {
  if (listed === false && activeSection.value === 'stickers') {
    router.replace({ name: 'UserSettings', params: { section: 'account' } })
  }
})

// Methods
const handleResize = () => {
  if (typeof window !== 'undefined') {
    windowWidth.value = window.innerWidth
    if (!isMobile.value) {
      showSidebar.value = false
    }
  }
}

const toggleSidebar = () => {
  showSidebar.value = !showSidebar.value
}

const closeSidebar = () => {
  showSidebar.value = false
}

// Touch gesture handlers for opening sidebar from anywhere
const onSettingsTouchStart = (event: TouchEvent) => {
  handleTouchStart(event, isMobile.value)
}

const onSettingsTouchMove = (event: TouchEvent) => {
  handleTouchMove(event, isMobile.value, showSidebar.value, {
    onSwipeRight: () => {},
    onSwipeLeft: () => {},
    onDragStart: () => {},
    onDragMove: () => {}
  })
}

const onSettingsTouchEnd = (event: TouchEvent) => {
  handleTouchEnd(event, isMobile.value, {
    onSwipeRight: () => {
      // Swipe right to open sidebar
      if (!showSidebar.value) {
        showSidebar.value = true
      }
    },
    onSwipeLeft: () => {
      // Swipe left to close sidebar
      if (showSidebar.value) {
        showSidebar.value = false
      }
    },
    onDragEnd: () => {}
  })
}

const setActiveSection = async (sectionId: string) => {
  // A phone's list at /settings is the Settings page: a section picked there is a new
  // history entry, so Back returns to the list. Elsewhere the section replaces the entry.
  const fromListPage = isMobile.value && !route.params.section
  activeSection.value = sectionId
  // Close sidebar on mobile after selection
  if (isMobile.value) {
    closeSidebar()
  }
  if (fromListPage) settingsNav.navigateToSection(sectionId as SettingsSection)
  else settingsNav.replaceSection(sectionId as SettingsSection)
  // The pressed item stays behind (or offscreen on mobile); the new section's
  // heading takes focus and is read.
  await nextTick()
  focusSectionHeading(contentEl.value)
}

let closePromptOpen = false

/** Leaves Settings; unsaved My account edits are discarded only after confirmation. */
async function requestClose(): Promise<boolean> {
  if (accountDraftDirty.value) {
    if (closePromptOpen) return false
    closePromptOpen = true
    try {
      const discard = await confirm({
        title: t('settings.unsaved.title'),
        message: t('settings.unsaved.message'),
        confirmButtonText: t('settings.unsaved.discard'),
        dangerAction: true,
      })
      if (!discard) return false
      discardAccountDraft()
    } finally {
      closePromptOpen = false
    }
  }
  await leaveSettings(router, settingsEntry)
  return true
}
provide(CLOSE_USER_SETTINGS, requestClose)

const onBeforeUnload = (event: BeforeUnloadEvent) => {
  if (!accountDraftDirty.value) return
  event.preventDefault()
  event.returnValue = ''
}

const handleLogout = async () => {
  try {
    await authStore.logout()
    toast.success(t('settings.toasts.loggedOut'))
  } catch (error) {
    debug.error('Error logging out:', error)
    toast.error(t('settings.toasts.logoutFailed'))
  }
}

/** Resolves true once the profile is stored. */
const handleProfileUpdate = async (updatedProfile: Partial<User>): Promise<boolean> => {
  if (!authStore.session?.user) return false

  try {
    loading.value = true
    // Exclude username from updates - it cannot be changed until federation is fixed
    const { username, ...profileToUpdate } = updatedProfile
    await updateProfile(profileToUpdate)
    profile.value = { ...profile.value, ...profileToUpdate } as User
    // Keep the cached store profile authoritative so reopening settings shows
    // the saved values without another fetch.
    if (profileStore.profile) {
      profileStore.profile = { ...profileStore.profile, ...profileToUpdate } as typeof profileStore.profile
    }
    
    // Broadcast profile updates to all connected clients for real-time updates
    await updateCurrentUserProfile({
      displayName: updatedProfile.display_name,
      avatarUrl: updatedProfile.avatar_url,
      color: (updatedProfile as any).color,
      bio: (updatedProfile as any).bio,
      // Note: verified field not included as it's not in UserPresence interface
    })
    
    toast.success(t('settings.toasts.profileUpdated'))
    return true
  } catch (error) {
    debug.error('Error updating profile:', error)
    toast.error(t('settings.toasts.profileUpdateFailed'))
    return false
  } finally {
    loading.value = false
  }
}

const handleAvatarUpload = async (file: File) => {
  if (!authStore.session?.user) return
  
  try {
    loading.value = true
    const result = await uploadAvatar(file, authStore.session.user.id)
    
    if (!result.success) {
      throw new Error(result.error || t('settings.toasts.avatarUploadFailed'))
    }
    
    // Ensure we normalize the avatar URL for storage
    const normalizedPath = normalizeAvatarForStorage(result.url || '')
    await updateProfile({ avatar_url: normalizedPath || undefined })
    profile.value = { ...profile.value, avatar_url: normalizedPath } as User
    if (profileStore.profile) {
      profileStore.profile = { ...profileStore.profile, avatar_url: normalizedPath } as typeof profileStore.profile
    }
    
    // Broadcast avatar update to all connected clients for real-time updates
    await updateCurrentUserProfile({
      avatarUrl: normalizedPath || undefined
    })
    
    toast.success(t('settings.toasts.avatarUpdated'))
  } catch (error: any) {
    debug.error('Error uploading avatar:', error)
    toast.error(error?.message || t('settings.toasts.avatarUploadFailed'))
  } finally {
    loading.value = false
  }
}

const handleBannerUpload = async (file: File) => {
  debug.log('Banner upload started:', file.name, file.size)
  
  if (!authStore.session?.user) {
    debug.error('No authenticated user for banner upload')
    return
  }
  
  try {
    bannerUploading.value = true
    debug.log('Uploading banner to storage...')
    const result = await uploadBanner(file, authStore.session.user.id)
    
    if (!result.success) {
      toast.error(result.error || t('settings.toasts.bannerUploadFailed'))
      return
    }
    
    debug.log('Banner uploaded to:', result.url)
    
    const storagePath = result.url || ''
    
    profile.value = { ...profile.value, banner_url: storagePath } as User
    if (profileStore.profile) {
      profileStore.profile = { ...profileStore.profile, banner_url: storagePath } as typeof profileStore.profile
    }
    
    // Broadcast banner update (non-blocking - don't let broadcast failure undo a successful upload)
    try {
      await updateCurrentUserProfile({
        bannerUrl: storagePath || undefined
      })
    } catch (broadcastError) {
      debug.error('Banner broadcast failed (upload still succeeded):', broadcastError)
    }
    
    toast.success(t('settings.toasts.bannerUpdated'))
    debug.log('Banner upload completed successfully')
  } catch (error: any) {
    debug.error('Error uploading banner:', error)
    toast.error(error?.message || t('settings.toasts.bannerUploadFailed'))
  } finally {
    bannerUploading.value = false
  }
}

const isAdmin = computed(() => {
  return profile.value?.is_admin || false
})

const isStaff = computed(() => isAdmin.value || profile.value?.is_moderator === true)
const { instancePending } = useReportQueueCounts()
watch(isStaff, (staff) => { if (staff) void refreshInstancePendingReports() }, { immediate: true })

const handleAppearanceUpdate = async (appearanceSettings: any) => {
  debug.log('Appearance settings updated:', appearanceSettings)
}

const handleNotificationsUpdate = async (notificationSettings: any) => {
  debug.log('Notification settings updated:', notificationSettings)
}


const handleVoiceSettingsUpdate = async (voiceSettings: any) => {
  debug.log('Voice settings updated:', voiceSettings)
}

const handleKeybindsUpdate = async (keybinds: any) => {
  debug.log('Keybinds updated:', keybinds)
}

const handleLanguageUpdate = async (language: string) => {
  debug.log('Language updated:', language)
}

const handleAdvancedUpdate = async (advancedSettings: any) => {
  debug.log('Advanced settings updated:', advancedSettings)
}

// Watchers
watch(() => route.params.section, (newSection) => {
  const sectionStr = Array.isArray(newSection) ? newSection[0] : newSection
  if (sectionStr && sectionAllowed(sectionStr)) {
    activeSection.value = sectionStr
  } else if (sectionStr) {
    // Invalid section, redirect to default
    router.replace({ name: 'UserSettings', params: { section: 'account' } })
  }
}, { immediate: true })

watch(() => props.section, (newSection) => {
  if (newSection && sectionAllowed(newSection)) {
    activeSection.value = newSection
  }
}, { immediate: true })

// Escape closes the settings view, as the close button does, from any field;
// unsaved My account edits ask first. Escape that cancels an input method's conversion stays in
// the field (ImeKeyFilter: Chromium's isComposing, WebKit's keyCode 229 just after compositionend).
const fieldIme = createImeKeyFilter()
const handleSettingsKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || fieldIme.isImeKey(event)) return
  const target = event.target as HTMLElement | null
  // A dialog, menu or drawer above the view owns this Escape (utils/a11y/layers.ts).
  if (event.defaultPrevented || hasOpenLayer() || target?.closest('.modal-overlay')) return
  void requestClose()
}

// Lifecycle
onMounted(async () => {
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', handleResize)
    handleResize() // Set initial width
    
    window.addEventListener('touchstart', onSettingsTouchStart, { passive: true })
    window.addEventListener('touchmove', onSettingsTouchMove, { passive: false })
    window.addEventListener('touchend', onSettingsTouchEnd, { passive: true })

    document.addEventListener('keydown', handleSettingsKeydown)
    window.addEventListener('beforeunload', onBeforeUnload)
  }

  const routeSection = Array.isArray(route.params.section) ? route.params.section[0] : route.params.section
  const initialSection = routeSection || props.section || 'account'
  
  if (sectionAllowed(initialSection)) {
    activeSection.value = initialSection
  } else {
    activeSection.value = 'account'
    router.replace({ name: 'UserSettings', params: { section: 'account' } })
  }

  // Reuse the profile already cached in the store (warmed at login / app init)
  // instead of an extra DB round-trip every time Settings opens. Shallow-clone
  // so local edits in the form don't mutate the shared store object.
  if (profileStore.profile) {
    profile.value = { ...(profileStore.profile as unknown as User) }
  } else if (authStore.session?.user?.id) {
    try {
      loading.value = true
      // fetchProfileByAuthUserId keys on auth_user_id (correct) and populates
      // the store cache for everyone else.
      await profileStore.fetchProfileByAuthUserId(authStore.session.user.id)
      profile.value = profileStore.profile
        ? { ...(profileStore.profile as unknown as User) }
        : null
    } catch (error) {
      debug.error('Error fetching profile:', error)
      toast.error(t('settings.toasts.profileLoadFailed'))
    } finally {
      loading.value = false
    }
  }
  void readPersonalStickers()
})

onUnmounted(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', handleResize)
    window.removeEventListener('touchstart', onSettingsTouchStart)
    window.removeEventListener('touchmove', onSettingsTouchMove)
    window.removeEventListener('touchend', onSettingsTouchEnd)
    document.removeEventListener('keydown', handleSettingsKeydown)
    window.removeEventListener('beforeunload', onBeforeUnload)
  }
})
</script>

<style scoped>
.user-settings {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  width: calc(100 * var(--app-vw));
  height: calc(100 * var(--app-vh));
  background-color: rgba(0, 0, 0, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  padding: 0;
  margin: 0;
}

.user-settings-container {
  width: calc(100 * var(--app-vw));
  height: calc(100 * var(--app-vh));
  max-width: none;
  background-color: var(--background-tertiary);
  border-radius: 0;
  display: flex;
  position: relative;
  overflow: hidden;
  box-shadow: none;
}

/* Mobile Navigation */
.mobile-nav {
  display: none;
  height: 60px;
  background-color: var(--background-secondary);
  border-bottom: 1px solid var(--background-quaternary);
  padding: 0 16px;
  align-items: center;
  justify-content: space-between;
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 1001;
}

.mobile-menu-btn {
  display: flex;
  min-width: 40px;
  min-height: 40px;
  align-items: center;
  justify-content: center;
  background: none;
  border: none;
  padding: 8px;
  cursor: pointer;
  border-radius: var(--radius-sm);
  transition: background-color 0.15s ease;
}

.mobile-menu-btn:hover {
  background-color: var(--background-quaternary);
}

.hamburger-icon {
  width: 24px;
  height: 18px;
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
}

.hamburger-icon span {
  display: block;
  height: 2px;
  width: 100%;
  background-color: var(--text-secondary);
  border-radius: 1px;
  transition: all 0.3s ease;
}




.mobile-title {
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
  margin: 0;
  text-align: center;
  flex: 1;
}

.mobile-close-btn {
  min-width: 40px;
  min-height: 40px;
  background: none;
  border: none;
  padding: 8px;
  cursor: pointer;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s ease;
}

.mobile-close-btn:hover {
  background-color: var(--background-quaternary);
  color: var(--text-primary);
}

/* Sidebar */
.settings-sidebar {
  width: 260px;
  background-color: var(--background-secondary);
  border-right: 1px solid var(--background-quaternary);
  display: flex;
  flex-direction: column;
  transition: transform 0.3s ease;
}

.settings-sidebar-content {
  padding: 24px 16px;
  flex: 1;
  overflow-y: auto;
}

.settings-title {
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
  margin: 0 0 24px 0;
  padding: 0 8px;
}

.settings-nav {
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.nav-section {
  display: flex;
  flex-direction: column;
}

.nav-section-title {
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.02em;
  margin: 0 0 8px 8px;
}

.nav-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  text-align: left;
  cursor: pointer;
  border-radius: var(--radius-base);
  transition: all 0.15s ease;
  min-height: 44px; /* Better touch target */
}

.nav-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.nav-list .nav-item {
  width: 100%;
}

.nav-item:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: -2px;
}

.nav-item:hover {
  background-color: var(--background-quaternary);
  color: var(--text-primary);
}

.nav-item.active {
  background-color: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

.nav-icon {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
}

.nav-badge {
  /* Pushes itself to the right edge of the nav item without affecting
     other items (which don't render a badge). Sized small enough that it
     doesn't fight the label visually but still readable for "99+". */
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--radius-full);
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
  font-size: 11px;
  font-weight: var(--font-weight-bold);
  line-height: 1;
}

.nav-item.active .nav-badge {
  /* Already inside a primary-colored active nav item; flip to a neutral
     pill so the badge stays visible against the accent background. */
  background: rgba(255, 255, 255, 0.22);
  color: var(--text-on-primary);
}

.logout-btn {
  color: var(--text-danger) !important;
  margin-top: 16px;
}

.logout-btn:hover {
  background-color: color-mix(in srgb, var(--error) 10%, transparent) !important;
  color: var(--text-danger) !important;
}

/* Main Content */
.settings-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.settings-content {
  flex: 1;
  overflow-y: auto;
  padding: 24px 32px;
}

/* Close Button */
.settings-close {
  position: absolute;
  top: 16px;
  right: 16px;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: none;
  background-color: var(--background-modifier-hover);
  color: var(--text-secondary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s ease;
  z-index: 1002;
}

.settings-close:hover {
  background-color: var(--background-modifier-active);
  color: var(--text-primary);
}

/* Sidebar Overlay */
.sidebar-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: rgba(0, 0, 0, 0.5);
  z-index: 999;
}

/* Mobile Styles */
@media (max-width: 768px) {
  .user-settings {
    padding: 0;
  }
  
  .user-settings-container {
    height: calc(100 * var(--app-vh));
    height: calc(100 * var(--app-dvh));
    border-radius: 0;
    max-width: none;
    padding-top: env(safe-area-inset-top, 0px);
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }

  .mobile-nav {
    display: flex;
    top: env(safe-area-inset-top, 0px);
  }
  
  /* Offsets include the safe-area insets the container pads by. */
  .settings-sidebar {
    position: fixed;
    top: calc(60px + env(safe-area-inset-top, 0px));
    bottom: 0;
    left: 0;
    width: 280px;
    padding-bottom: env(safe-area-inset-bottom, 0px);
    z-index: 1000;
    box-shadow: 2px 0 8px rgba(0, 0, 0, 0.3);
  }

  .settings-sidebar.mobile-hidden {
    transform: translateX(-100%);
    box-shadow: none;
  }
  
  .settings-main {
    margin-top: 60px; /* Space for mobile nav */
  }
  
  .settings-content {
    padding: 20px 16px;
  }
  
  .settings-title {
    font-size: var(--font-size-lg);
  }

  /* Hide desktop close button on mobile */
  .settings-close {
    display: none;
  }

  /* Improve touch targets on mobile */
  .nav-item {
    padding: 16px 20px;
    min-height: 48px;
    font-size: 15px;
  }

  .nav-icon {
    width: 22px;
    height: 22px;
  }

  .nav-section-title {
    font-size: 13px;
    margin: 0 0 12px 12px;
  }

  .settings-nav {
    gap: 20px;
  }
}

/* Extra small screens */
@media (max-width: 480px) {
  .settings-sidebar {
    width: calc(100 * var(--app-vw));
  }
  
  .settings-content {
    padding: 16px 12px;
  }

  .mobile-title {
    font-size: var(--font-size-base);
  }
}

/* Transitions and animations */
@media (prefers-reduced-motion: no-preference) {
  .settings-sidebar {
    transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
  }

  .hamburger-icon span {
    transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
  }

  .sidebar-overlay {
    animation: fadeIn 0.3s ease;
  }
}

@keyframes fadeIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

.nav-badge.report-count-badge {
  background: var(--error-fill);
  color: var(--text-on-primary);
}
</style>