<template>
  <!-- Native client: choose which Harmony instance to talk to (mandatory on
       first run of a packaged build, reopenable from the login screen). -->
  <InstancePicker v-if="showInstancePicker" @close="showInstancePicker = false" />
  <div
    v-if="isTauriClient && isAuthRoute && !showInstancePicker"
    class="instance-bar"
  >
    <span class="instance-bar__dot" aria-hidden="true" />
    <span class="instance-bar__name">{{ storedInstanceName || $t('a11y.instance.noneSelected') }}</span>
    <!-- Signed-out counterpart of the server-rail update indicator -->
    <button v-if="updateReady" type="button" class="instance-bar__update" @click="openUpdatePrompt">
      {{ $t('updater.readyTitle') }}
    </button>
    <button
      type="button"
      class="instance-bar__change"
      :aria-label="$t('a11y.instance.change')"
      @click="showInstancePicker = true"
    >{{ $t('a11y.instance.changeShort') }}</button>
  </div>

  <!-- Conditional Layout Rendering -->
  <AuthLayout v-if="isAuthRoute" />
  
  <BaseLayout
    v-else
    @showPublicServers="handleShowPublicServers"
    @switchToActivityPub="handleSwitchToActivityPub"
    @switchToChat="handleSwitchToChat"
  />
  
  <LiveAnnouncer />
  <NotificationToast />
  <OfflineBanner />

  <!-- Global encryption-fallback prompt. Replaces `window.confirm` in the
       channel / DM / thread send paths so the dialog matches the rest of
       the app's UI and isn't a native browser alert. -->
  <EncryptionFallbackModal />

  <!-- Setup or unlock prompt for a send refused by an encrypted channel. -->
  <EncryptionActionHost v-if="!isAuthRoute" />

  <!-- Single app-wide confirm dialog host. Any component can call
       `useConfirmDialog().confirm({...})` without mounting its own modal. -->
  <UnifiedConfirmationModal
    :model-value="confirmDialogVisible"
    :title="confirmDialogTitle"
    :message="confirmDialogMessage"
    :confirm-button-text="confirmDialogConfirmText"
    :danger-action="confirmDialogDanger"
    :input="confirmDialogInput"
    @update:model-value="(v: boolean) => { if (!v) handleClose() }"
    @confirm="handleConfirm"
    @cancel="handleClose"
  />

  <!-- Crop step for avatar, banner and icon uploads; `useImageCrop().cropImage()`
       resolves once it closes. -->
  <ImageCropDialog
    v-if="cropRequest"
    :key="cropRequest.id"
    :file="cropRequest.file"
    :kind="cropRequest.kind"
    @confirm="settleCrop"
    @cancel="settleCrop(null)"
  />

  <!-- Discord-style "new login - was this you?" device-approval prompt.
       Non-blocking and skippable; not a mandatory verification wall. -->
  <DeviceApprovalPrompt v-if="!isAuthRoute" />
  
  <!-- Persistent Voice Connection (only when authenticated) -->
  <PersistentVoiceConnection v-if="!isAuthRoute" />
  <ActivityHost v-if="!isAuthRoute && inVoiceCall" />
  <PlayTogetherHost v-if="!isAuthRoute" />
  <ActivitiesLauncher v-if="!isAuthRoute && activitiesLauncherHere" />

  <!-- PWA Components. The install prompt waits for sign-in; on auth routes it
       covers the form on small screens. -->
  <PWAInstallBanner v-if="!isAuthRoute" />
  <PWAUpdateNotification />

  <!-- Native app updates: in-app updater on desktop, release notice on Android -->
  <DesktopUpdatePrompt v-if="isTauriDesktopClient" />
  <AndroidUpdateNotice v-if="isAndroidClient" />
  
  <!-- Push Notification Prompt (only for authenticated PWA users) -->
  <PushNotificationPrompt v-if="!isAuthRoute" />

  <!-- Suggest "Start app when you sign in" for installed PWAs on Chromium desktop -->
  <RunOnLoginPrompt v-if="!isAuthRoute" />
  
  <!-- Global Announcements Popup -->
  <AnnouncementPopup v-if="!isAuthRoute" />
  
  <!-- Global Modals (only when authenticated) -->
  <PublicServers
    v-if="showPublicServers && !isAuthRoute"
    @close="handleClosePublicServers"
  />

  <!-- "Leaving Harmony": masked links, and every outside link when the account asks for it.
       The second host shows links held from the call pop-out, in its window. -->
  <OutsideLinkDialog />
  <OutsideLinkDialog v-if="callPopout.root" :key="callPopout.generation" :portal="callPopout.root" />

  <!-- Clicked invite link from another (compatible) instance -->
  <JoinFederatedServer
    v-if="remoteInviteUrl && !isAuthRoute"
    :key="remoteInviteUrl"
    :initial-url="remoteInviteUrl"
    @close="remoteInvitePrompt.close()"
    @joined="remoteInvitePrompt.close()"
  />

  <!-- Floating live theme editor (Discord-style side panel over the app); loaded on first open -->
  <ThemeCustomizerPanel v-if="!isAuthRoute && themePanelOpened" />

  <!-- Mini player for video embeds scrolled out of view -->
  <FloatingVideoPlayer v-if="!isAuthRoute" />

  <!-- Media viewer opened through openLightbox -->
  <MediaLightboxHost />

  <!-- Support window opened through useFundingStore().openModal -->
  <SupportModalHost v-if="!isAuthRoute" />

  <!-- Emoji info card opened through openEmojiInfo / hoverEmojiInfo -->
  <EmojiInfoHost v-if="!isAuthRoute" />

  <!-- Post composer opened through useActivityPubStore().openComposer -->
  <ComposerHost v-if="!isAuthRoute" />

  <!-- Uploads and downloads, on every page until they settle -->
  <TransfersIndicator v-if="!isAuthRoute" />
</template>

<script setup lang="ts">
import { ref, computed, defineAsyncComponent, watch } from 'vue'
import { useThemeEditorPanel } from '@/composables/useThemeEditorPanel'
import { warmLazyUi } from '@/utils/warmLazyUi'
import { debug } from '@/utils/debug'
import { useRouter, useRoute } from 'vue-router'
import { installInternalLinkInterceptor } from '@/utils/internalLinks'
import { setEmojiStill } from '@/utils/stillEmoji'
import { emojiAnimationEnabled } from '@/composables/useVisualTheme'
import { installOutsideLinks } from '@/services/outsideLinks'
import OutsideLinkDialog from '@/components/OutsideLinkDialog.vue'
import { callPopout } from '@/components/voice/callPopout'
import { installInterfaceSounds } from '@/utils/interfaceSounds'
import { useRemoteInvitePrompt } from '@/composables/useRemoteInvitePrompt'
import JoinFederatedServer from '@/components/JoinFederatedServer.vue'
import BaseLayout from '@/layouts/BaseLayout.vue'
import AuthLayout from '@/layouts/AuthLayout.vue'
import NotificationToast from '@/components/NotificationToast.vue'
import LiveAnnouncer from '@/components/a11y/LiveAnnouncer.vue'
import { useRouteA11y } from '@/composables/useRouteA11y'
import { setAnnouncerMoreLabel } from '@/composables/useAnnouncer'
import { useI18n } from 'vue-i18n'
import OfflineBanner from '@/components/OfflineBanner.vue'
import EncryptionFallbackModal from '@/components/EncryptionFallbackModal.vue'
import EncryptionActionHost from '@/components/encryption/EncryptionActionHost.vue'
import DeviceApprovalPrompt from '@/components/encryption/DeviceApprovalPrompt.vue'
import PersistentVoiceConnection from '@/components/PersistentVoiceConnection.vue'
import { useUnifiedVoiceChannelStore } from '@/stores/unifiedVoiceChannel'
import { useAuthStore } from '@/stores/auth'
import { usePlayTogetherStore } from '@/stores/playTogether'
import { useActivityButton } from '@/components/activities/useActivityButton'
import PWAInstallBanner from '@/components/PWAInstallBanner.vue'
import PWAUpdateNotification from '@/components/PWAUpdateNotification.vue'
import PushNotificationPrompt from '@/components/PushNotificationPrompt.vue'
import RunOnLoginPrompt from '@/components/RunOnLoginPrompt.vue'
import PublicServers from '@/components/PublicServers.vue'
import AnnouncementPopup from '@/components/announcements/AnnouncementPopup.vue'
import UnifiedConfirmationModal from '@/components/shared/UnifiedConfirmationModal.vue'
import InstancePicker from '@/components/InstancePicker.vue'
import FloatingVideoPlayer from '@/components/embeds/FloatingVideoPlayer.vue'
import MediaLightboxHost from '@/components/common/MediaLightboxHost.vue'
import EmojiInfoHost from '@/components/emoji/EmojiInfoHost.vue'
import ComposerHost from '@/components/activitypub/ComposerHost.vue'
import SupportModalHost from '@/components/funding/SupportModalHost.vue'
import TransfersIndicator from '@/components/common/TransfersIndicator.vue'
import DesktopUpdatePrompt from '@/components/updater/DesktopUpdatePrompt.vue'
import AndroidUpdateNotice from '@/components/updater/AndroidUpdateNotice.vue'
import { needsInstanceSelection, getStoredInstance, isTauriRuntime } from '@/services/instanceConfig'
import { isAndroidApp } from '@/services/androidReleaseNotice'
import { isTauriDesktop } from '@/utils/platform'
import { useStatusBarTheme } from '@/composables/useStatusBarTheme'
import { useConfirmDialog } from '@/composables/useConfirmDialog'
import { useImageCrop } from '@/composables/useImageCrop'
import { useDesktopUpdater } from '@/composables/useDesktopUpdater'

const isTauriClient = isTauriRuntime()
const isTauriDesktopClient = isTauriDesktop()
const isAndroidClient = isAndroidApp()
const { isReady: updateReady, openUpdatePrompt } = useDesktopUpdater()
const showInstancePicker = ref(needsInstanceSelection())
const storedInstanceName = computed(() => getStoredInstance()?.name ?? null)

useStatusBarTheme()

const {
  confirmDialogVisible,
  confirmDialogTitle,
  confirmDialogMessage,
  confirmDialogConfirmText,
  confirmDialogDanger,
  confirmDialogInput,
  handleConfirm,
  handleClose,
} = useConfirmDialog()

const ImageCropDialog = defineAsyncComponent(() => import('@/components/common/ImageCropDialog.vue'))
const ThemeCustomizerPanel = defineAsyncComponent(() => import('@/components/settings/user/ThemeCustomizerPanel.vue'))
const ActivityHost = defineAsyncComponent(() => import('@/components/activities/ActivityHost.vue'))
const PlayTogetherHost = defineAsyncComponent(() => import('@/components/playTogether/PlayTogetherHost.vue'))
const ActivitiesLauncher = defineAsyncComponent(() => import('@/components/activities/ActivitiesLauncher.vue'))
const playTogether = usePlayTogetherStore()
// A call's launcher opens in the call view while that is shown, in its window (UnifiedVoiceOverlay).
const callLauncherOpen = useActivityButton().visible
const activitiesLauncherHere = computed(() => {
  if (!playTogether.launcher) return false
  return !(callLauncherOpen.value && (voiceStore.isOverlayVisible || callPopout.window))
})
// Mounted from the first open on, so its close transition plays.
const { isOpen: themePanelOpen } = useThemeEditorPanel()
const themePanelOpened = ref(themePanelOpen.value)
watch(themePanelOpen, (open) => { if (open) themePanelOpened.value = true })
const { cropRequest, settle: settleCrop } = useImageCrop()
import { onMounted, onUnmounted } from 'vue'
import { hapticManager } from '@/utils/hapticFeedback'
import { initializeAppSettings } from '@/services/AppInitService'

let hapticClickHandler: ((e: Event) => void) | null = null
let identityChangedHandler: ((e: Event) => void) | null = null
let uninstallLinkInterceptor: (() => void) | null = null
let uninstallInterfaceSounds: (() => void) | null = null
let stopEmojiStillWatch: (() => void) | null = null

const router = useRouter()
useRouteA11y(router)
const { t: translate } = useI18n()
setAnnouncerMoreLabel((count) => translate('a11y.announcer.more', { count }, count))
const remoteInvitePrompt = useRemoteInvitePrompt()
const remoteInviteUrl = remoteInvitePrompt.pendingUrl
const route = useRoute()
const voiceStore = useUnifiedVoiceChannelStore()
const inVoiceCall = computed(() => voiceStore.isConnected)

// Auth route detection. A Drive address opens in the app for a signed-in member.
const authStore = useAuthStore()
const isAuthRoute = computed(() => {
  const authRoutes = ['/login', '/register', '/reset-password', '/new-profile', '/404-public', '/logout']
  return authRoutes.includes(route.path) || route.name === 'NotFoundPublic'
    || (route.name === 'DriveLink' && !authStore.isLoggedIn)
})

// Global modal state
const showPublicServers = ref(false)

// Event handlers
const handleShowPublicServers = () => {
  showPublicServers.value = true
}

const handleClosePublicServers = () => {
  showPublicServers.value = false
}

const handleSwitchToActivityPub = () => {
  router.push({ name: 'Social', params: { timeline: 'home' } })
}

const handleSwitchToChat = () => {
  router.push({ name: 'Chat' })
}

onMounted(() => {
  warmLazyUi()
  // Theme/language settings load in the background; rendering does not wait.
  initializeAppSettings().catch(err => {
    debug.error('Failed to initialize app settings:', err)
  })
  
  // Haptic feedback for interactive elements: exactly one delegated click
  // listener, resolving the strongest matching pattern and returning after the
  // first hit. Per-selector listeners would fire several triggers on one tap
  // and accumulate across remounts. Removed on unmount.
  const hapticSelectors: Array<{ selector: string; pattern: string }> = [
    { selector: '.card-interactive', pattern: 'medium' },
    { selector: 'a[href]', pattern: 'selection' },
    { selector: 'button', pattern: 'light' },
    { selector: '.interactive-element', pattern: 'light' },
  ]
  hapticClickHandler = (e: Event) => {
    if (!hapticManager.enabled) return
    const target = e.target as HTMLElement
    for (const { selector, pattern } of hapticSelectors) {
      if (target.closest(selector)) {
        hapticManager.trigger({ pattern: pattern as any })
        return
      }
    }
  }
  document.addEventListener('click', hapticClickHandler)
  
  if (import.meta.env.DEV) {
    import('@/services/StatusLifecycleDebugger').then(({ statusDebugger }) => {
      statusDebugger.startDebugging()
      debug.log('Status lifecycle debugger started. Type showHelp() for available commands.')
    })
  }

  // Non-blocking notice when a contact's encryption identity changes (TOFU).
  // A dismissible toast, not a blocking verification modal.
  identityChangedHandler = (e: Event) => {
    handleIdentityChanged(e as CustomEvent).catch(err =>
      debug.warn('Failed to surface identity-change notice:', err),
    )
  }
  window.addEventListener('harmony-identity-changed', identityChangedHandler)

  // Same-instance links (e.g. invite URLs) navigate in-app instead of opening
  // a new PWA window / external browser
  uninstallLinkInterceptor = installInternalLinkInterceptor(router)
  installOutsideLinks()
  stopEmojiStillWatch = watch(emojiAnimationEnabled, (animated) => setEmojiStill(!animated), { immediate: true })
  uninstallInterfaceSounds = installInterfaceSounds()
})

onUnmounted(() => {
  if (hapticClickHandler) {
    document.removeEventListener('click', hapticClickHandler)
    hapticClickHandler = null
  }
  if (identityChangedHandler) {
    window.removeEventListener('harmony-identity-changed', identityChangedHandler)
    identityChangedHandler = null
  }
  uninstallLinkInterceptor?.()
  uninstallLinkInterceptor = null
  uninstallInterfaceSounds?.()
  stopEmojiStillWatch?.()
  setEmojiStill(false)
  uninstallInterfaceSounds = null
})

async function handleIdentityChanged(e: CustomEvent) {
  const detail = (e?.detail || {}) as { userId?: string }
  const userId = detail.userId
  if (!userId) return

  const [{ useNotificationStore }, { userDataService }] = await Promise.all([
    import('@/stores/useNotification'),
    import('@/services/userDataService'),
  ])

  let name = ''
  let avatar: string | undefined
  try {
    const profile = await userDataService.fetchUserProfile(userId)
    name = profile?.displayName || profile?.username || name
    avatar = profile?.avatar_url || profile?.avatar || undefined
  } catch { /* fall back to generic copy */ }

  const notifications = useNotificationStore()
  notifications.showToast(
    'server_update',
    translate('encryption.identityChanged.title'),
    name
      ? translate('encryption.identityChanged.message', { name })
      : translate('encryption.identityChanged.messageUnnamed'),
    8000,
    avatar,
    undefined,
    undefined,
    userId,
  )
}
</script>

<style>
  /* Figtree - self-hosted variable font (OFL-1.1) */
  @font-face {
    font-family: 'Figtree';
    font-style: normal;
    font-weight: 300 900;
    font-display: swap;
    src: url('/assets/fonts/Figtree-latin.woff2') format('woff2');
    unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
  }
  @font-face {
    font-family: 'Figtree';
    font-style: normal;
    font-weight: 300 900;
    font-display: swap;
    src: url('/assets/fonts/Figtree-latin-ext.woff2') format('woff2');
    unicode-range: U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF;
  }

  /* NoRe Sans Pixel Pro v2 - original pixel-style Latin webfont by @y4my4m.
     Fonts are lazy-loaded via `font-display: swap`, so users on the default
     "system" font don't pay any download cost for these. */
  @font-face {
    font-family: 'NoRe Sans Pixel Pro';
    font-style: normal;
    font-weight: 400;
    font-display: swap;
    src: url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Regular.woff2') format('woff2'),
         url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Regular.ttf') format('truetype');
  }
  @font-face {
    font-family: 'NoRe Sans Pixel Pro';
    font-style: normal;
    font-weight: 700;
    font-display: swap;
    src: url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Bold.woff2') format('woff2'),
         url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Bold.ttf') format('truetype');
  }
  @font-face {
    font-family: 'NoRe Sans Pixel Pro';
    font-style: normal;
    font-weight: 900;
    font-display: swap;
    src: url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Black.woff2') format('woff2'),
         url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Black.ttf') format('truetype');
  }
  @font-face {
    font-family: 'NoRe Sans Pixel Pro';
    font-style: italic;
    font-weight: 400;
    font-display: swap;
    src: url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Italic.woff2') format('woff2'),
         url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-Italic.ttf') format('truetype');
  }
  @font-face {
    font-family: 'NoRe Sans Pixel Pro';
    font-style: italic;
    font-weight: 700;
    font-display: swap;
    src: url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-BoldItalic.woff2') format('woff2'),
         url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-BoldItalic.ttf') format('truetype');
  }
  @font-face {
    font-family: 'NoRe Sans Pixel Pro';
    font-style: italic;
    font-weight: 900;
    font-display: swap;
    src: url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-BlackItalic.woff2') format('woff2'),
         url('/assets/fonts/nore-sans-pixel-pro-v2/fonts/NoReSansPixelPro-BlackItalic.ttf') format('truetype');
  }

  /* Global styles. font-family deliberately reads `--font-family` so the
     Appearance settings font picker can swap the whole UI typeface live. */
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    font-family: var(--font-family);
  }

  #app {
    width: 100%;
    height: 100%;
  }

  .instance-bar {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 9999;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: calc(env(safe-area-inset-top, 0px) + 8px) 14px 8px;
    background: var(--background-floating);
    border-bottom: 1px solid var(--border-primary);
    font-size: var(--font-size-sm);
    color: var(--text-secondary);
  }

  .instance-bar__dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--success);
    flex-shrink: 0;
  }

  .instance-bar__name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .instance-bar__change {
    border: 1px solid var(--border-hover);
    background: transparent;
    color: var(--text-link);
    border-radius: var(--radius-full);
    padding: 4px 12px;
    font-size: var(--font-size-xs);
    cursor: pointer;
    flex-shrink: 0;
  }

  .instance-bar__change:hover {
    background: var(--background-modifier-hover);
    color: var(--text-primary);
  }

  .instance-bar__update {
    border: none;
    background: var(--success);
    color: var(--text-on-primary);
    border-radius: var(--radius-full);
    padding: 4px 12px;
    font-size: var(--font-size-xs);
    font-weight: var(--font-weight-semibold);
    cursor: pointer;
    flex-shrink: 0;
  }

  .instance-bar__update:hover {
    background: var(--success-hover);
  }
</style>
