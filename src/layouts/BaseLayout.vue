<template>
  <div v-if="!isAppReady" class="loading-overlay">
    <div class="loading-spinner-container" role="status">
      <LoadingSpinner />
      <p class="loading-state-label">{{ t('a11y.loadingInstance', { name: instanceName }) }}</p>
    </div>
  </div>
  
  <div v-else class="base-layout" :class="{ 
    'sidebar-open': leftSidebarOpen, 
    'profile-open': rightSidebarOpen,
    'is-dragging': isDragging
  }">
    <SkipLink />

    <div 
      v-if="isMobile && (leftSidebarOpen || (hasRightSidebar && rightSidebarOpen) || isDragging)" 
      ref="backdropEl"
      class="mobile-overlay"
      aria-hidden="true"
      :style="overlayStyle"
      @click="closeMobileSidebars"
    ></div>
    
    <div v-if="isMobile && isAppReady" class="edge-indicators" aria-hidden="true">
      <div class="edge-indicator left" :class="{ active: touchState.isEdgeSwipe && touchState.startX <= 30 }"></div>
      <div v-if="hasRightSidebar" class="edge-indicator right" :class="{ active: touchState.isEdgeSwipe && touchState.startX >= windowWidth - 30 }"></div>
    </div>
    
    <!-- Server rail: fixed column on desktop, drawer on mobile -->
    <nav
      id="app-server-rail"
      ref="railEl"
      class="server-sidebar-container"
      data-region="rail"
      :aria-label="t('a11y.landmarks.servers')"
      :class="{ 'is-dragging': isDragging && dragDirection === 'left' }"
      :style="serverSidebarDragStyle"
    >
      <div 
        v-if="isMobile"
        class="user-profile-section"
      >
        <Teleport :to="mobileProfileOpen ? '#app' : undefined" :disabled="!mobileProfileOpen">
          <div 
            :class="{ 'mobile-profile-overlay': mobileProfileOpen }"
            @click="mobileProfileOpen ? closeMobileSidebars() : null"
          >
            <UserProfileComponent 
              :toggle-mobile-profile="toggleMobileProfile" 
              @click.stop
            />
          </div>
        </Teleport>
      </div>
      <ServerSidebar
        :servers="servers"
        @showPublicServers="$emit('showPublicServers')"
        @switch-to-activitypub="$emit('switchToActivityPub')"
        @switch-to-chat="$emit('switchToChat')"
      />
    </nav>
    
    <component
      :is="layoutProvidesMain ? 'div' : 'main'"
      :id="layoutProvidesMain ? undefined : MAIN_CONTENT_ID"
      :tabindex="layoutProvidesMain ? undefined : -1"
      class="content-area"
      data-region="content"
    >
      <RouterView 
        :left-sidebar-open="leftSidebarOpen"
        :right-sidebar-open="rightSidebarOpen"
        :is-mobile="isMobile"
        :voice-panel-open="voicePanelOpen"
        :is-d-m="isDMRoute"
        :is-dragging="isDragging"
        :drag-direction="dragDirection"
        :left-sidebar-drag-offset="leftSidebarDragOffset"
        :right-sidebar-drag-offset="rightSidebarDragOffset"
        @toggle-left-sidebar="toggleLeftSidebar"
        @toggle-right-sidebar="toggleRightSidebar"
        @showPublicServers="$emit('showPublicServers')"
      />
    </component>

    <!-- User Profile at Bottom (desktop only; mobile uses server rail above) -->
    <section
      v-if="!isMobile"
      ref="userPanelEl"
      class="user-profile-section"
      data-region="user"
      :aria-label="t('a11y.landmarks.userPanel')"
      :class="{ docked: userPanelDocked }"
    >
      <UserProfileComponent :docked="userPanelDocked" />
    </section>
    
    <ServerNotificationSettingsModal />
    <RolePickerModal />
    <BridgePrivacyModal />

    <!-- Always mounted; visibility is driven by the show prop -->
    <IncomingCallModal
      :show="showGlobalIncomingCall"
      :caller-id="globalIncomingCallData?.callerId || ''"
      :caller-name="globalIncomingCallData?.callerName || t('voice.unknownUser')"
      :caller-avatar="globalIncomingCallData?.callerAvatar || '/default_avatar.webp'"
      :call-type="globalIncomingCallData?.callType || 'voice'"
      :conversation-id="globalIncomingCallData?.conversationId || ''"
      @accept="handleGlobalCallAccept"
      @decline="handleGlobalCallDecline"
    />
    
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { debug } from '@/utils/debug'
import { useRoute, useRouter } from 'vue-router'
import { useToast } from 'vue-toastification'
import { useI18n } from 'vue-i18n'
import LoadingSpinner from '@/components/common/LoadingSpinner.vue'
import ServerSidebar from '@/components/ServerSidebar.vue'
import ServerNotificationSettingsModal from '@/components/ServerNotificationSettingsModal.vue'
import RolePickerModal from '@/components/roles/RolePickerModal.vue'
import BridgePrivacyModal from '@/components/BridgePrivacyModal.vue'
import UserProfileComponent from '@/components/UserProfileComponent.vue'
import { userPanelDocked } from '@/composables/useUserPanelDock'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useChatStore } from '@/stores/useChat'
import { useAuthStore } from '@/stores/auth'
import { useProfileStore } from '@/stores/useProfile'
import { useInstanceSettingsStore } from '@/stores/useInstanceSettings'
import { useMobileGestures } from '@/composables/useMobileGestures'
import { useLayoutState } from '@/composables/useLayoutState'
import { useTimelineSwipe } from '@/composables/useTimelineSwipe'
import { toStylePx } from '@/utils/appZoom'
import { routeAwareInitialization } from '@/services/RouteAwareInitialization'
import { supabase } from '@/supabase'
import { globalDMCallListener } from '@/services/GlobalDMCallListener'
import IncomingCallModal from '@/components/dm/IncomingCallModal.vue'
import { useUnifiedVoiceChannelStore } from '@/stores/unifiedVoiceChannel'
import { dmCallSignaling } from '@/services/DMCallSignaling'
import { realtimeConnectionManager } from '@/services/RealtimeConnectionManager'
import { useViewContextTracking } from '@/composables/useViewContext'
import SkipLink from '@/components/a11y/SkipLink.vue'
import { useDrawer } from '@/composables/useDrawer'
import { useRegionNavigation } from '@/composables/useRegionNavigation'
import { MAIN_CONTENT_ID } from '@/composables/useRouteA11y'
import { drawerPanelElements, drawerPanelIds, useDrawerPanel } from '@/composables/useLayoutState'
import { holdInert } from '@/utils/a11y/layers'

const serverChannelStore = useServerChannelStore()
const authStore = useAuthStore()
const profileStore = useProfileStore()
const instanceSettingsStore = useInstanceSettingsStore()
const voiceStore = useUnifiedVoiceChannelStore()
const route = useRoute()
const router = useRouter()

useViewContextTracking()

// Falls back to "Harmony" until instance settings load from the DB.
const instanceName = computed(() => instanceSettingsStore.settings.instanceName || 'Harmony')

const { touchState, handleTouchStart, handleTouchMove, handleTouchEnd } = useMobileGestures()
const { t } = useI18n()
const { 
  leftSidebarOpen, 
    rightSidebarOpen, 
    hasRightSidebar,
    leftDrawerWidth,
    rightDrawerWidth,
    isMobile, 
  voicePanelOpen,
  mobileProfileOpen,
  isDragging,
  dragDirection,
  leftSidebarDragOffset,
  rightSidebarDragOffset,
  serverSidebarDragStyle,
  toggleLeftSidebar,
  toggleRightSidebar,
  // eslint-disable-next-line unused-imports/no-unused-vars
  toggleVoicePanel,
  toggleMobileProfile,
  closeMobileSidebars,
  startDrag,
  updateDragOffset,
  endDragWithVelocity,
  cancelDrag
} = useLayoutState()

// Timeline swipe navigation for ActivityPub (used by global gesture handlers)
const {
  currentIndex: timelineIndex,
  navigateTo: timelineNavigateTo,
} = useTimelineSwipe({
  isMobile: () => isMobile.value,
  leftSidebarOpen: () => leftSidebarOpen.value,
  rightSidebarOpen: () => rightSidebarOpen.value,
  toggleLeftSidebar,
  toggleRightSidebar,
})

// Drawers: closed panels are inert; an open mobile drawer covers the page.
const railEl = ref<HTMLElement | null>(null)
const backdropEl = ref<HTMLElement | null>(null)
useDrawerPanel('left', 'app-server-rail', railEl)
useDrawer({
  open: leftSidebarOpen,
  elements: () => drawerPanelElements('left'),
  collapsible: isMobile,
  modal: isMobile,
  keep: () => [backdropEl.value],
  onClose: closeMobileSidebars,
  ids: () => drawerPanelIds('left'),
  moveFocus: () => !isDragging.value,
})
useDrawer({
  open: rightSidebarOpen,
  elements: () => drawerPanelElements('right'),
  modal: isMobile,
  keep: () => [backdropEl.value],
  onClose: closeMobileSidebars,
  ids: () => drawerPanelIds('right'),
  moveFocus: () => !isDragging.value,
})
useRegionNavigation()

// A view with meta.fullScreen covers the rail and the user panel; they leave the
// tab order and the accessibility tree while it is shown.
const userPanelEl = ref<HTMLElement | null>(null)
const coveredByView = computed(() => route.matched.some(r => r.meta?.fullScreen === true))
watch(
  [coveredByView, railEl, userPanelEl],
  ([covered, rail, panel], _previous, onCleanup) => {
    if (!covered) return
    const releases = [rail, panel].filter((el): el is HTMLElement => !!el).map(holdInert)
    onCleanup(() => releases.forEach((release) => release()))
  },
  { flush: 'post', immediate: true },
)

// ChatLayout and SocialLayout render their own <main> around the view.
const layoutProvidesMain = computed(() => route.matched.some(r => r.meta?.providesMain === true))

// Reactive refs owned by globalDMCallListener.
const showGlobalIncomingCall = globalDMCallListener.showIncomingCallModal
const globalIncomingCallData = globalDMCallListener.incomingCall


// eslint-disable-next-line unused-imports/no-unused-vars
const emit = defineEmits<{
  showPublicServers: []
  switchToActivityPub: []
  switchToChat: []
}>()

const isAppInitialized = ref(false)
const hasServersLoaded = ref(false)

const isAppReady = computed(() => {
  try {
    return isAppInitialized.value === true && hasServersLoaded.value === true
  } catch (error) {
    debug.error('Error accessing isAppInitialized or hasServersLoaded:', error)
    return false
  }
})

const isDMRoute = computed(() => {
  return route.path.startsWith('/dm')
})
const servers = computed(() => serverChannelStore.servers)
const windowWidth = computed(() => typeof window !== 'undefined' ? window.innerWidth : 768)

// Dynamic overlay opacity during drag
const overlayStyle = computed(() => {
  if (!isDragging.value) return {}
  
  const progress = dragDirection.value === 'left'
    ? leftSidebarDragOffset.value / leftDrawerWidth.value
    : rightSidebarDragOffset.value / rightDrawerWidth.value
  
  return {
    opacity: progress * 0.6,
    transition: 'none'
  }
})

const handleGlobalCallAccept = async (acceptWithVideo: boolean) => {
  const incomingCall = globalDMCallListener.incomingCall.value
  if (!incomingCall) return

  if (!authStore.session?.user?.id) return

  // Dismiss the sheet before the server round-trip. The voice overlay reacts to
  // `voiceStore.isConnecting` and renders the joining state meanwhile.
  globalDMCallListener.dismissIncomingCall()
  voiceStore.isOverlayVisible = true

  // `dmCallSignaling.acceptCall` / `declineCall` and the
  // signaling channel key participants on PROFILE ids, not auth UUIDs. Passing
  // an auth UUID corrupts `activeCalls.participants` and breaks teardown.
  let currentUserId: string
  try {
    const { authContextService } = await import('@/services/AuthContextService')
    currentUserId = await authContextService.getCurrentProfileId()
  } catch (err) {
    debug.error('Failed to resolve profile id for call accept:', err)
    voiceStore.isOverlayVisible = false
    return
  }

  try {
    if (incomingCall.isFederated && incomingCall.callerFederatedId) {
      // Federated: this instance accepts over ActivityPub and returns a token
      // for the caller's room on the caller's LiveKit.
      debug.log('[Federated] Accepting federated call from:', incomingCall.callerFederatedId)

      const credentials = await dmCallSignaling.acceptFederatedCall(
        incomingCall.conversationId,
        currentUserId,
        incomingCall.callerFederatedId
      )
      if (!credentials) {
        voiceStore.isOverlayVisible = false
        useToast().error(t('voice.joinCallFailed'))
        return
      }

      await router.push(`/dm/${incomingCall.conversationId}`)

      const success = await voiceStore.joinVoiceChannel(credentials.roomName, 'dm', {
        livekit: { wsUrl: credentials.wsUrl, token: credentials.token },
      })

      if (success) {
        if (acceptWithVideo) {
          await voiceStore.toggleVideo()
        }
        await new Promise(resolve => setTimeout(resolve, 100))
        debug.log('[Federated] Joined federated call')
      } else {
        voiceStore.isOverlayVisible = false
      }
    } else {
      // Local: Supabase Realtime signaling. The ring can end (timeout, cancel)
      // between the click and the accept.
      if (!(await dmCallSignaling.acceptCall(incomingCall.conversationId, currentUserId))) {
        voiceStore.isOverlayVisible = false
        useToast().info(t('dm.callEnded'))
        return
      }

      await router.push(`/dm/${incomingCall.conversationId}`)

      const dmChannelId = `dm-${incomingCall.conversationId}`
      const success = await voiceStore.joinVoiceChannel(dmChannelId, 'dm')

      if (success) {
        if (acceptWithVideo) {
          await voiceStore.toggleVideo()
        }
        await new Promise(resolve => setTimeout(resolve, 100))
        debug.log('Joined call with maximized voice overlay')
      } else {
        voiceStore.isOverlayVisible = false
        useToast().error(voiceStore.joinError || t('voice.joinCallFailed'))
      }
    }
  } catch (error) {
    debug.error('Error accepting call:', error)
    voiceStore.isOverlayVisible = false
    useToast().error(t('voice.joinCallFailed'))
  }
}

const handleGlobalCallDecline = async () => {
  const incomingCall = globalDMCallListener.incomingCall.value
  if (!incomingCall) return

  if (!authStore.session?.user?.id) return

  // Profile id, not auth UUID; see handleGlobalCallAccept.
  let currentUserId: string
  try {
    const { authContextService } = await import('@/services/AuthContextService')
    currentUserId = await authContextService.getCurrentProfileId()
  } catch (err) {
    debug.error('Failed to resolve profile id for call decline:', err)
    return
  }

  try {
    if (incomingCall.isFederated && incomingCall.callerFederatedId) {
      // Federated: decline over ActivityPub.
      await dmCallSignaling.declineFederatedCall(
        incomingCall.conversationId,
        currentUserId,
        incomingCall.callerFederatedId
      )
    } else {
      // Local: Supabase Realtime.
      globalDMCallListener.markRingDeclined(incomingCall.conversationId)
      await dmCallSignaling.declineCall(incomingCall.conversationId, currentUserId)
    }
  } catch (error) {
    debug.error('Error declining call:', error)
  } finally {
    globalDMCallListener.dismissIncomingCall()
  }
}

// PWA cold-boot resilience.
// On OS-boot launch the network is often not up yet: auth succeeds (Supabase
// reads the session from localStorage synchronously) while the server-list
// fetch fails, leaving an authenticated session with no servers. That state is
// sticky because the auth watcher fires only on null→set. Recovery is driven by
// the `online` event, `visibilitychange`, and a one-shot timer; the timer
// covers the case where navigator.onLine stays true while requests fail.
let initInFlight = false
let initRetryTimer: ReturnType<typeof setTimeout> | null = null

const cancelInitRetryTimer = () => {
  if (initRetryTimer) {
    clearTimeout(initRetryTimer)
    initRetryTimer = null
  }
}

const retryInitializationIfNeeded = async (reason: string) => {
  if (initInFlight) return
  // No-op unless authenticated with an incomplete server-list fetch.
  if (!authStore.session?.user?.id) return
  if (serverChannelStore.hasInitialized) return
  debug.log(`BaseLayout: retrying app initialization (${reason})`)
  await initializeApp()
}

const scheduleInitRetry = (reason: string) => {
  cancelInitRetryTimer()
  initRetryTimer = setTimeout(() => {
    initRetryTimer = null
    void retryInitializationIfNeeded(reason)
  }, 2000)
}

const handleOnlineRetry = () => {
  void retryInitializationIfNeeded('window.online')
}

const handleVisibilityRetry = () => {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'visible') {
    void retryInitializationIfNeeded('visibilitychange')
  }
}

// Loads only what the current route needs.
const initializeApp = async () => {
  if (initInFlight) {
    debug.log('BaseLayout: initializeApp already running, skipping duplicate call')
    return
  }
  initInFlight = true
  cancelInitRetryTimer()
  try {
    // main.ts initializes auth before mount; this delay covers the race.
    if (!authStore.session) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    const userId = authStore.session?.user?.id
    if (!userId) {
      isAppInitialized.value = true
      hasServersLoaded.value = true
      return
    }
    
    await router.isReady()
    
    const loadingStrategy = routeAwareInitialization.getLoadingStrategy(route)
    
    // Load the minimum needed to render, then mark ready.
    
    await serverChannelStore.initializeUserEnvironment(userId)

    // Start the routed channel's newest page now, so it downloads while the profile read
    // and userData.initialize below gate the first render. prefetchRoutedChannel only fills
    // the message cache; the channel view's fetchMessages then reuses the pending load.
    // It validates the route kind and the loaded channel (text, in the structure) itself.
    useChatStore().prefetchRoutedChannel(loadingStrategy.routeType, loadingStrategy.currentChannelId)

    // Profile must load before userData.initialize so avatar/color/banner/status
    // are present on first render.
    // Reuses the router guard's fetch when it already loaded this account's profile; the guard
    // runs first on authenticated routes, and a second round-trip here delays first render.
    await profileStore.ensureProfileByAuthUserId(userId).catch(err => {
      debug.warn('Profile fetch failed:', err)
    })
    
    const { useUserData } = await import('@/composables/useUserData')
    
    if (typeof useUserData !== 'function') {
      debug.error('useUserData is not a function:', typeof useUserData, useUserData)
      throw new Error(`useUserData is not a function, got: ${typeof useUserData}`)
    }
    
    const userData = useUserData()
    
    if (!userData || typeof userData.initialize !== 'function') {
      debug.error('userData.initialize is not a function:', typeof userData?.initialize, userData)
      throw new Error(`userData.initialize is not a function, got: ${typeof userData?.initialize}`)
    }
    
    // Falls back to auth session metadata when no profile row exists.
    const userProfile = profileStore.profile || {
      id: userId,
      username: authStore.session?.user?.user_metadata?.username || 'User',
      display_name: authStore.session?.user?.user_metadata?.display_name,
      avatar_url: authStore.session?.user?.user_metadata?.avatar_url,
      color: undefined,
      banner_url: undefined,
      status: undefined
    }
    
    if (typeof userData?.initialize !== 'function') {
      debug.error('userData.initialize is not a function before call:', typeof userData?.initialize, userData)
      throw new Error(`userData.initialize is not a function before call, got: ${typeof userData?.initialize}`)
    }
    
    try {
      await userData.initialize(
        userId,
        userProfile.username || userProfile.display_name || 'User',
        userProfile.avatar_url,
        userProfile
      )
    } catch (err) {
      debug.warn('UserData initialization failed:', err)
      // Non-fatal: the app renders without userData.
    }
    
    debug.log('UserData initialized with profile data (avatar, color, banner, status should all be available)')
    
    hasServersLoaded.value = true;
    isAppInitialized.value = true;
    
    // Non-blocking remainder.
    (async () => {
      try {
        if (!userData || typeof userData !== 'object') {
          debug.error('userData is invalid in background function:', typeof userData, userData)
          return
        }
        
        const { useServerUsersStore } = await import('@/stores/useServerUsers')
        const serverUsersStore = useServerUsersStore()
        serverUsersStore.initializeUserDataIntegration()
        
        await initializeRouteSpecificData(userId, loadingStrategy, userData).catch(err => {
          debug.warn('Background route data initialization failed:', err)
        })
      } catch (err) {
        debug.error('Background initialization errors:', err)
      }
    })()
    
    // Rejoin the previous voice channel, if any.
    setTimeout(async () => {
      try {
        const { useUnifiedVoiceChannelStore } = await import('@/stores/unifiedVoiceChannel')
        const voiceStore = useUnifiedVoiceChannelStore()
        await voiceStore.reconnectToVoiceChannel()
      } catch (error) {
        debug.error('Failed to reconnect to voice channel:', error)
      }
    }, 500)
    
    setTimeout(() => {
      initializeBackgroundData(userId, loadingStrategy)
    }, 100)
    
  } catch (error) {
    debug.error('Failed to initialize app:', error)
    // PWA cold-boot race: `initializeUserEnvironment` can throw before the
    // network is up, leaving a valid session with an empty server list. Marking
    // the app ready here would render ChatLayout's "join a server" splash to a
    // user who has servers. Keep the loading screen and defer to the retry
    // handlers (online / visibilitychange / one-shot timer). Mark ready only
    // when there is no session, so the router can route to login.
    if (authStore.session?.user?.id && !serverChannelStore.hasInitialized) {
      scheduleInitRetry('initial-failure')
      return
    }
    isAppInitialized.value = true
    hasServersLoaded.value = true
  } finally {
    initInFlight = false
  }
}

const initializeRouteSpecificData = async (userId: string, strategy: any, userData: any) => {
  try {
    if (strategy.routeType === 'server-channel') {
      // Warm chat stores in parallel. Only the emoji cache instance is used
      // below; the rest self-register on import.
      const [emojiCache] = await Promise.all([
        import('@/stores/useEmojiCache'),
        import('@/stores/useChat'),
        import('@/stores/useReactions'),
        import('@/stores/useTheme')
      ])

      const emojiCacheStore = emojiCache.useEmojiCacheStore()
      
      if (strategy.currentServerId) {
        // The open server's member list and its server-presence topic. The member sidebar
        // opens the same server; the directory answers both from one read.
        const { memberDirectory } = await import('@/services/memberDirectory')
        await memberDirectory.open(strategy.currentServerId)
      }
      
      const allServerIds = serverChannelStore.servers.map(server => server.id)
      const priorityServerId = strategy.currentServerId || allServerIds[0]

      if (priorityServerId) {
        await emojiCacheStore.initializeSelective(
          [priorityServerId],
          allServerIds.filter(id => id !== priorityServerId)
        )
      }
    }
    
    else if (strategy.routeType === 'dm' || strategy.routeType === 'dm-list') {
      // Warm DM stores in parallel. Only the emoji cache and DM store instances
      // are used below.
      const [emojiCache, { useDMStore }] = await Promise.all([
        import('@/stores/useEmojiCache'),
        import('@/stores/useDM'),
        import('@/stores/useReactions'),
        import('@/stores/useTheme')
      ])

      const emojiCacheStore = emojiCache.useEmojiCacheStore()
      const dmStore = useDMStore()
      
      const allServerIds = serverChannelStore.servers.map(server => server.id)
      if (allServerIds.length > 0) {
        const defaultServerId = serverChannelStore.currentServerId || allServerIds[0]
        await emojiCacheStore.initializeSelective(
          [defaultServerId],
          allServerIds.filter(id => id !== defaultServerId)
        )
      }
      
      // The awaits above can outlast a navigation: the conversation to open comes
      // from the route as it is now, not as it was at boot.
      const live = routeAwareInitialization.getLoadingStrategy(route)
      if (live.routeType === 'dm' && live.currentConversationId) {
        await dmStore.initializeDMEnvironmentForDirectAccess(userId, live.currentConversationId)
      } else if (live.routeType === 'dm-list') {
        await dmStore.initializeDMEnvironment(userId, false, true, 'immediate')
      } else {
        await dmStore.initializeDMEnvironment(userId, false, false, 'partial')
      }
      
      if (live.routeType === 'dm' && live.currentConversationId) {
        const conversationUserIds = dmStore.conversations
          .filter(conv => conv.type === 'direct' && conv.other_user)
          .map(conv => conv.other_user!.id)
          .filter(id => id !== userId)
        
        if (conversationUserIds.length > 0) {
          await userData.subscribeToDMPresence(conversationUserIds)
        }
      }
    }
    
    else if (strategy.routeType === 'social') {
      // Warm ActivityPub stores in parallel. Only the emoji cache and
      // ActivityPub store instances are used below.
      const [emojiCache, { useActivityPubStore }] = await Promise.all([
        import('@/stores/useEmojiCache'),
        import('@/stores/useActivityPub'),
        import('@/stores/useReactions'),
        import('@/stores/useTheme')
      ])

      const emojiCacheStore = emojiCache.useEmojiCacheStore()
      const activityPubStore = useActivityPubStore()
      
      await activityPubStore.loadFollowedUsers()
      
      const allServerIds = serverChannelStore.servers.map(server => server.id)
      if (allServerIds.length > 0) {
        const defaultServerId = serverChannelStore.currentServerId || allServerIds[0]
        await emojiCacheStore.initializeSelective(
          [defaultServerId],
          allServerIds.filter(id => id !== defaultServerId)
        )
      }
    }
    
    // Unknown routes get essentials only.
    else if (strategy.routeType === 'other' && serverChannelStore.servers.length > 0) {
      // Warm essential stores in parallel. Only the emoji cache is used below.
      const [emojiCache] = await Promise.all([
        import('@/stores/useEmojiCache'),
        import('@/stores/useReactions'),
        import('@/stores/useTheme')
      ])

      const emojiCacheStore = emojiCache.useEmojiCacheStore()
      
      const allServerIds = serverChannelStore.servers.map(server => server.id)
      const defaultServerId = serverChannelStore.currentServerId || allServerIds[0]
      const otherServerIds = allServerIds.filter(id => id !== defaultServerId)
      
      if (defaultServerId) {
        await emojiCacheStore.initializeSelective(
          [defaultServerId],
          otherServerIds
        )
      }
    }
    
    // DM contacts, for online status outside a conversation. Server members are not part of
    // it: a server's members load when the server is open, by range, and a message author's
    // profile loads with the message. Settings/admin routes render no DM sidebar.
    const baselineUserIds = new Set<string>()
    const skipBaselinePresence = strategy.routeType === 'settings'
    
    const isSingleDMView = strategy.routeType === 'dm' && strategy.currentConversationId
    
    if (!skipBaselinePresence && isSingleDMView) {
      try {
        // initializeDMEnvironmentForDirectAccess above already loaded this
        // conversation and its other participant; reuse it rather than
        // re-querying conversation_participants. Direct query is the fallback.
        const { useDMStore } = await import('@/stores/useDM')
        const currentConv = useDMStore().conversations.find(c => c.id === strategy.currentConversationId)
        const knownParticipantIds = currentConv
          ? (currentConv.type === 'direct' && currentConv.other_user
              ? [currentConv.other_user.id]
              : (currentConv.participants?.map(p => p.id) ?? []))
            .filter(id => id && id !== userId)
          : []

        if (knownParticipantIds.length > 0) {
          knownParticipantIds.forEach(id => baselineUserIds.add(id))
        } else {
          const { data: participants } = await supabase
            .from('conversation_participants')
            .select('user_id')
            .eq('conversation_id', strategy.currentConversationId)
            .neq('user_id', userId)
            .is('left_at', null)

          if (participants) {
            participants.forEach(p => baselineUserIds.add(p.user_id))
          }
        }
        
        // Remaining DM contacts load in the background off the DM store's
        // conversation list (populated by initializeDMEnvironmentForDirectAccess
        // and its deferred sidebar fetch). Direct query is the fallback.
        setTimeout(async () => {
          try {
            const otherUserIds = new Set<string>()

            const { useDMStore } = await import('@/stores/useDM')
            const dmStore = useDMStore()
            for (const conv of dmStore.conversations) {
              if (conv.id === strategy.currentConversationId) continue
              if (conv.type === 'direct' && conv.other_user) {
                otherUserIds.add(conv.other_user.id)
              } else if (conv.participants) {
                conv.participants.forEach(p => otherUserIds.add(p.id))
              }
            }
            otherUserIds.delete(userId)

            if (otherUserIds.size === 0) {
              const { data: allParticipations } = await supabase
                .from('conversation_participants')
                .select('conversation_id')
                .eq('user_id', userId)
                .is('left_at', null)
                .limit(100)

              const conversationIds = (allParticipations || [])
                .map(p => p.conversation_id)
                .filter(id => id !== strategy.currentConversationId)

              if (conversationIds.length > 0) {
                const { data: otherParticipants } = await supabase
                  .from('conversation_participants')
                  .select('user_id')
                  .in('conversation_id', conversationIds)
                  .neq('user_id', userId)
                  .is('left_at', null)

                ;(otherParticipants || []).forEach(p => otherUserIds.add(p.user_id))
              }
            }

            if (otherUserIds.size > 0) {
              await userData.ensureProfilesAvailable(Array.from(otherUserIds))
            }
          } catch (error) {
            debug.warn('Background DM contacts loading failed:', error)
          }
        }, 500)
      } catch (error) {
        debug.warn('Failed to load current conversation participants:', error)
      }
    } else if (!skipBaselinePresence && strategy.routeType !== 'dm') {
      try {
        const { data: participations } = await supabase
          .from('conversation_participants')
          .select('conversation_id')
          .eq('user_id', userId)
          .is('left_at', null)
          .limit(100)

        if (participations && participations.length > 0) {
          const conversationIds = participations.map(p => p.conversation_id)
          const { readAllRows } = await import('@/services/pagedRead')
          const otherParticipants = await readAllRows<{ user_id: string }>(() => supabase
            .from('conversation_participants')
            .select('user_id', { count: 'exact' })
            .in('conversation_id', conversationIds)
            .neq('user_id', userId)
            .is('left_at', null)
            .order('id'))

          otherParticipants.forEach(p => baselineUserIds.add(p.user_id))
        }
      } catch (error) {
        debug.warn('Failed to load DM contacts for global presence:', error)
      }
    }
    
    if (!skipBaselinePresence && baselineUserIds.size > 0) {
      await userData.ensureProfilesAvailable(Array.from(baselineUserIds))
    }
    
  } catch (error) {
    debug.error('Failed to initialize route-specific data:', error)
  }
}

// Background loading of non-critical data
const initializeBackgroundData = async (userId: string, _strategy: any) => {
  try {
    // Global broadcast handlers: new conversations and metadata updates.
    const { useDMStore } = await import('@/stores/useDM')
    const dmStore = useDMStore()
    await dmStore.registerGlobalBroadcastHandlers(userId)

    const { useNotificationStore } = await import('@/stores/useNotification')
    const notificationStore = useNotificationStore()
    await notificationStore.initializeUnreadCountOnly(userId)

    // Re-registers this device's push target for the signed-in account without
    // prompting: the browser's Web Push subscription, or the Android app's FCM token or
    // UnifiedPush endpoint. Desktop Tauri has no push. The Android app also routes
    // notification taps from here on, including the one that cold-started it.
    const { isTauriRuntime } = await import('@/services/instanceConfig')
    const { isAndroidApp } = await import('@/services/androidPush')
    if (!isTauriRuntime() || isAndroidApp()) {
      const { usePushNotifications } = await import('@/composables/usePushNotifications')
      const push = usePushNotifications()
      if (isAndroidApp()) void push.startAndroidPush()
      void push.reconcile()
    }

    const { useUserData } = await import('@/composables/useUserData')
    const userData = useUserData()
    await userData.initializeBackgroundFeatures()
    
    const typingService = await import('@/services/TypingIndicatorService')
    await typingService.typingIndicatorService.initialize()
  } catch (error) {
    debug.error('Background loading failed:', error)
  }
}



// Teardown of the account whose session ended here. Another account's session can follow in this
// layout (stores/auth clearForAccount): its start-up waits.
let accountTeardown: Promise<void> = Promise.resolve()

watch(() => authStore.session?.user?.id, async (userId) => {
  await accountTeardown
  if (userId && authStore.session?.user?.id === userId && !globalDMCallListener.isInitialized()) {
    await globalDMCallListener.initialize(userId)
  }
}, { immediate: true })

watch(() => authStore.session, async (newSession, oldSession) => {
  if (!oldSession && newSession) {
    await accountTeardown
    if (authStore.session?.user?.id === newSession.user?.id) await initializeApp()
  }
  else if (oldSession && !newSession) {
    accountTeardown = tearDownAccount()
  }
})

async function tearDownAccount(): Promise<void> {
  try {
    const { userDataService } = await import('@/services/userDataService')
    await userDataService.cleanup()
    debug.log('Global presence cleanup completed')
  } catch (error) {
    debug.error('Failed to cleanup user data:', error)
  }

  try {
    const { statePersistence } = await import('@/services/StatePersistence')
    await statePersistence.cleanup()
    debug.log('State persistence cleanup completed')
  } catch (error) {
    debug.error('Failed to cleanup state persistence:', error)
  }

  try {
    const { cleanupViewContext } = await import('@/composables/useViewContext')
    await cleanupViewContext()

    const typingService = await import('@/services/TypingIndicatorService')
    await typingService.typingIndicatorService.cleanup()
    debug.log('Session heartbeat cleanup completed')
  } catch (error) {
    debug.error('Failed to cleanup session heartbeat:', error)
  }

  globalDMCallListener.cleanup()

  isAppInitialized.value = false
  hasServersLoaded.value = false
}

// Presence refresh on route change, debounced against rapid navigation.
let presenceRefreshTimeout: ReturnType<typeof setTimeout> | null = null
const PRESENCE_REFRESH_DEBOUNCE_MS = 500

watch(() => route.name, async (newRouteName, oldRouteName) => {
  if (newRouteName !== oldRouteName && isAppInitialized.value && authStore.session?.user?.id) {
    if (presenceRefreshTimeout) {
      clearTimeout(presenceRefreshTimeout)
    }
    
    presenceRefreshTimeout = setTimeout(async () => {
      try {
        const { useUserData } = await import('@/composables/useUserData')
        const userData = useUserData()
        await userData.refreshGlobalPresence()
      } catch (error) {
        debug.error('Failed to refresh global presence:', error)
      }
    }, PRESENCE_REFRESH_DEBOUNCE_MS)
  }
})

let previousRouteType: string | null = null

// Re-initializes stores when the route type changes, e.g. /chat → /dm.
watch(() => route.path, async (newPath) => {
  if (!isAppInitialized.value || !authStore.session?.user?.id) return
  
  const userId = authStore.session.user.id
  const newStrategy = routeAwareInitialization.getLoadingStrategy(route)
  
  if (previousRouteType === newStrategy.routeType) return
  
  debug.log('Route context changed:', { from: previousRouteType, to: newStrategy.routeType, path: newPath })
  previousRouteType = newStrategy.routeType
  
  if (newStrategy.routeType === 'dm' || newStrategy.routeType === 'dm-list') {
    try {
      const { useDMStore } = await import('@/stores/useDM')
      const dmStore = useDMStore()

      // Unconditional re-init: realtime subscriptions are torn down on leaving
      // the chat/DM layout and must be re-established on return. A warm cache
      // renders immediately and revalidates in the background.
      debug.log('Initializing DM store for navigation to:', newPath)

      if (newStrategy.routeType === 'dm' && newStrategy.currentConversationId) {
        await dmStore.initializeDMEnvironmentForDirectAccess(userId, newStrategy.currentConversationId)
      } else {
        await dmStore.initializeDMEnvironment(userId, false, true, 'immediate')
      }
    } catch (error) {
      debug.error('Failed to initialize DM store on navigation:', error)
    }
  }
})

// Mobile gesture handlers.

/** Overlays with horizontal scroll (e.g. media picker tabs) must not trigger sidebar swipes. */
const shouldIgnoreSidebarGesture = (event: TouchEvent) => {
  const target = event.target
  if (!(target instanceof Element)) return false
  return !!target.closest('[data-block-sidebar-gestures]')
}

const wrappedTouchStart = (event: TouchEvent) => {
  if (shouldIgnoreSidebarGesture(event)) return
  const openSide = leftSidebarOpen.value ? 'left' : rightSidebarOpen.value && hasRightSidebar.value ? 'right' : null
  handleTouchStart(event, isMobile.value, openSide)
}

const wrappedTouchMove = (event: TouchEvent) => {
  if (shouldIgnoreSidebarGesture(event)) return
  const hasOpenSidebars = leftSidebarOpen.value || rightSidebarOpen.value
  const isActivityPubTimeline = route.path.startsWith('/social') && timelineIndex.value >= 0

  handleTouchMove(event, isMobile.value, hasOpenSidebars, {
    onSwipeRight: () => {},
    onSwipeLeft: () => {},
    onDragStart: (direction) => {
      if (isActivityPubTimeline && !hasOpenSidebars) return
      debug.log('Drag started:', direction)
      startDrag(direction)
    },
    onDragMove: (deltaX, direction) => {
      if (isActivityPubTimeline && !hasOpenSidebars) return
      updateDragOffset(toStylePx(deltaX), direction)
    }
  })
}

const wrappedTouchEnd = (event: TouchEvent) => {
  if (shouldIgnoreSidebarGesture(event)) return
  const isActivityPub = route.path.startsWith('/social')
  const isOnTimeline = isActivityPub && timelineIndex.value >= 0

  handleTouchEnd(event, isMobile.value, {
    onSwipeRight: () => {
      if (isDragging.value) return
      if (isOnTimeline) {
        timelineNavigateTo('right')
      } else if (!isActivityPub) {
        debug.log('Quick swipe right, opening left sidebar')
        toggleLeftSidebar()
      } else {
        toggleLeftSidebar()
      }
    },
    onSwipeLeft: () => {
      if (isDragging.value) return
      if (isOnTimeline) {
        timelineNavigateTo('left')
      } else if (!isActivityPub) {
        debug.log('Quick swipe left, opening right sidebar')
        toggleRightSidebar()
      } else {
        toggleRightSidebar()
      }
    },
    onDragEnd: (velocity, direction) => {
      if (isOnTimeline && !leftSidebarOpen.value && !rightSidebarOpen.value) {
        // velocity is positive when finger moved right, negative when left
        const swipeDirection = velocity > 0 ? 'right' : 'left'
        timelineNavigateTo(swipeDirection)
        cancelDrag()
        return
      }
      debug.log('Drag ended:', { velocity, direction })
      endDragWithVelocity(velocity, direction)
    }
  })
}

onMounted(() => {
  realtimeConnectionManager.initialize()
  
  if (typeof window !== 'undefined') {
    window.addEventListener('touchstart', wrappedTouchStart, { passive: true })
    window.addEventListener('touchmove', wrappedTouchMove, { passive: false }) // non-passive: handleTouchMove calls preventDefault
    window.addEventListener('touchend', wrappedTouchEnd, { passive: true })
    // PWA cold-boot recovery signals; no-ops on the success path.
    window.addEventListener('online', handleOnlineRetry)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityRetry)
  }
  
  initializeApp()
})

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('touchstart', wrappedTouchStart)
    window.removeEventListener('touchmove', wrappedTouchMove)
    window.removeEventListener('touchend', wrappedTouchEnd)
    window.removeEventListener('online', handleOnlineRetry)
  }
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityRetry)
  }
  cancelInitRetryTimer()
  
  globalDMCallListener.cleanup()
  
  realtimeConnectionManager.cleanup()
})
</script>

<style scoped>
.loading-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: var(--background-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
}

.base-layout {
  width: 100%;
  height: calc(100 * var(--app-vh));
  height: calc(100 * var(--app-dvh)); /* mobile: exclude browser chrome so content isn't clipped */
  /* At every width: iPad, and iPhone in landscape, are wider than the mobile
     breakpoint. Fixed drawers pad themselves. */
  padding: var(--safe-top) var(--safe-right) var(--shell-safe-bottom) var(--safe-left);
  display: flex;
  background: var(--background-primary);
  position: relative;
  overflow: hidden;
}

.mobile-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.6);
  z-index: 199;
  backdrop-filter: blur(4px);
  transition: opacity 0.3s cubic-bezier(0.32, 0.72, 0, 1);
}

.base-layout.is-dragging .mobile-overlay {
  transition: none;
}

.edge-indicators {
  position: fixed;
  top: 0;
  bottom: 0;
  width: 100%;
  height: calc(100 * var(--app-vh));
  pointer-events: none;
  z-index: 300;
}

.edge-indicator {
  position: absolute;
  width: 4px;
  height: calc(100 * var(--app-vh));
  background: var(--harmony-primary);
  opacity: 0;
  transition: opacity 0.15s ease;
}

.edge-indicator.left {
  left: 0;
  border-radius: 0 4px 4px 0;
}

.edge-indicator.right {
  right: 0;
  border-radius: 4px 0 0 4px;
}

.edge-indicator.active {
  opacity: 0.6;
}

.server-sidebar-container {
  width: 72px;
  flex-shrink: 0;
  background: var(--background-tertiary);
  z-index: 100;
  padding-top: 26px;
  /* The user panel (72px tall, 10px off the bottom) covers the rail's foot. */
  padding-bottom: 92px;
  box-sizing: border-box;
  will-change: transform;
}

.content-area {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* Offsets are from the padding box, which spans the shell's safe-area padding. */
.user-profile-section {
  position: absolute;
  left: calc(10px + var(--safe-left));
  bottom: calc(10px + var(--shell-safe-bottom));
  width: 72px;
  z-index: 101;
}

/* Docked: the 64px avatar centred in the 72px rail. */
.user-profile-section.docked {
  left: calc(4px + var(--safe-left));
}

/* Mobile responsiveness */
@media (max-width: 768px) {
  .base-layout.sidebar-open .server-sidebar-container {
    transform: translateX(0);
  }
  
  .server-sidebar-container {
    position: fixed;
    top: 0;
    left: 0;
    height: calc(100 * var(--app-vh));
    height: calc(100 * var(--app-dvh));
    z-index: 200;
    transform: translateX(-100%);
    padding-top: var(--safe-top);
    padding-bottom: calc(92px + var(--shell-safe-bottom));
    /* Spring settle on release */
    transition: transform 0.35s cubic-bezier(0.32, 0.72, 0, 1);
  }

  .server-sidebar-container.is-dragging {
    transition: none !important;
  }

  .mobile-profile-overlay {
    position: fixed;
    bottom: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.3);
    z-index: 9999;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding-bottom: 10px;
    box-sizing: border-box;
  }
  .user-profile-section {
    position: absolute;
    left: 6px;
    bottom: calc(10px + var(--shell-safe-bottom));
    width: 64px;
    z-index: 101;
    margin: 0 auto;
    display: flex;
    justify-content: center;
    align-items: center;
  }
}
</style>
