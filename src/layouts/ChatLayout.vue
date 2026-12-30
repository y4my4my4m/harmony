<template>
  <NoServersSplash 
    v-if="shouldShowNoServersSplash"
    @showPublicServers="$emit('showPublicServers')"
  />
  
  <div v-else class="chat-layout" :class="{ 'is-dragging': isDragging }" :style="panelWidthVars">
    <header class="context-bar-container" data-region="context">
      <UnifiedContextBar
        mode="chat"
        :is-mobile="isMobile"
        :left-sidebar-open="leftSidebarOpen"
        :right-sidebar-open="rightSidebarOpen"
        :voice-panel-open="voicePanelOpen"
        :current-server="currentServer"
        :current-channel="currentChannel"
        :is-d-m="isDM"
        :current-view="(currentView as any)"
        :funding-config="fundingConfig"
        @toggle-left-sidebar="$emit('toggleLeftSidebar')"
        @toggle-right-sidebar="$emit('toggleRightSidebar')"
        @toggle-search="handleToggleSearch"
        @open-funding="fundingStore.openModal()"
      />
    </header>

    <div class="chat-layout-content" data-region="workspace">
      <nav
        id="app-channel-panel"
        ref="channelPanelEl"
        class="channel-sidebar-container" 
        data-region="nav"
        :aria-label="isDM ? t('a11y.landmarks.directMessages') : t('a11y.landmarks.channels')"
        :class="{ 
          'mobile-open': leftSidebarOpen,
          'is-dragging': isDragging && dragDirection === 'left'
        }"
        :style="leftSidebarStyle"
      >
        <AdaptiveChannelSidebar
          mode="chat"
          :current-server="currentServer"
          :channels="channels"
          :current-channel-id="currentChannelId"
          :categories="categories"
          :category-channels="categoryChannels"
          :is-d-m="isDM"
          @create-channel="handleCreateChannel"
          @conversation-selected="handleDMConversationSelected"
          @open-thread="handleSelectThread"
        />
      </nav>

      <div class="main-and-right-container" data-region="main">
        <!-- Header spans main content + right sidebar -->
        <div v-if="!isDM" class="chat-header-container" data-region="header">
          <ChatHeader
            v-if="currentChannel"
            :channel="currentChannel"
            :server="currentServer"
            :is-mobile="isMobile"
            :right-sidebar-open="rightSidebarOpen"
            @toggle-left-sidebar="$emit('toggleLeftSidebar')"
            @toggle-right-sidebar="$emit('toggleRightSidebar')"
            @toggle-search="handleToggleSearch"
            @show-pinned="showPinnedMessages = true"
            @show-threads="showAllThreads = true"
            @edit-channel="handleEditChannel"
          />
          <div v-else class="chat-placeholder-header">
            <div class="header-content">
              <button 
                v-if="isMobile"
                type="button"
                class="mobile-menu-btn"
                :aria-label="t('a11y.drawer.navigation')"
                v-bind="leftDrawerToggle"
                @click="$emit('toggleLeftSidebar')"
              >
                <svg viewBox="0 0 24 24" class="menu-icon" aria-hidden="true">
                  <path d="M3,6H21V8H3V6M3,11H21V13H3V11M3,16H21V18H3V16Z" fill="currentColor"/>
                </svg>
              </button>
              <h2>{{ currentServer?.name || t('navigation.chat') }}</h2>
            </div>
          </div>
        </div>

        <div class="content-row" data-region="body">
          <main :id="MAIN_CONTENT_ID" class="main-content-area" data-region="view" tabindex="-1">
            <PlayTogetherPanel
              v-if="playTarget"
              :target="playTarget"
            />
            <RouterView 
              :current-server="currentServer"
              :current-channel="currentChannel"
              :is-d-m="isDM"
              :server-id="serverId"
              :channel-id="channelId"
              :conversation-id="conversationId"
              @toggle-left-sidebar="$emit('toggleLeftSidebar')"
              @show-all-threads="showAllThreads = true"
              @show-pinned="showPinnedMessages = true"
            />
          </main>

          <!-- The call's chat beside the routed one while the call view is hidden -->
          <CallSideChat
            v-if="callChat.docked.value"
            :id="dockedCallChatId"
            class="docked-call-chat"
            :style="{ width: `${callChat.width.value}px` }"
            data-testid="docked-call-chat"
            @close="closeDockedCallChat"
          />

          <aside
            v-if="!isDM" 
            id="app-member-panel"
            ref="memberPanelEl"
            class="right-sidebar-container" 
            data-region="aside"
            :aria-label="t('a11y.landmarks.members')"
            :class="{ 
              'sidebar-open': rightSidebarOpen,
              'is-dragging': isDragging && dragDirection === 'right'
            }"
            :style="rightSidebarStyle"
          >
            <UserSidebar :visible="rightSidebarOpen" />
          </aside>
        </div>
      </div>
    </div>
    
    <CreateChannel
      v-if="!isDM"
      :serverId="currentServer?.id || ''"
      :categoryId="currentCategoryId"
      :show="showCreateChannelForm"
      @channelCreated="handleChannelCreated"
      @close="showCreateChannelForm = false"
    />
    
    <MessageSearchModal
      :show="showSearchModal"
      :server-id="isDM ? null : currentServer?.id"
      :conversation-id="isDM ? conversationId : null"
      :current-channel-id="currentChannelId"
      @close="showSearchModal = false"
      @message-click="goToMessage"
    />
    
    <PinnedMessagesPopup
      :is-visible="showPinnedMessages"
      :channel-id="currentChannelId"
      :conversation-id="routedConversationId"
      @close="showPinnedMessages = false"
      @jump-to-message="goToMessage"
    />
    
    <AllThreadsModal
      :is-visible="showAllThreads"
      :channel-id="currentChannelId"
      :server-id="currentServer?.id"
      @close="showAllThreads = false"
      @select-thread="handleSelectThread"
    />
    
    <ThreadView
      :is-visible="showThreadView"
      :thread-id="selectedThreadId"
      :initial-thread="selectedThread"
      @close="closeThreadView"
      @thread-updated="handleThreadUpdated"
    />
  </div>

  <ChannelEditModal
    :show="showChannelEditModal"
    :channel="editingChannel"
    @close="showChannelEditModal = false"
    @updated="showChannelEditModal = false"
  />

  <ServerWelcomeHost :is-dm="isDM" />
</template>

<script setup lang="ts">
import { hasCapability } from '@/services/instanceCapabilities'
import { computed, defineAsyncComponent, nextTick, ref, watch, onMounted, onUnmounted } from 'vue'
import { debug } from '@/utils/debug'
import { useRouter, useRoute } from 'vue-router'
import UnifiedContextBar from '@/components/common/UnifiedContextBar.vue'
import AdaptiveChannelSidebar from '@/components/common/AdaptiveChannelSidebar.vue'
import UserSidebar from '@/components/UserSidebar.vue'
import NoServersSplash from '@/components/NoServersSplash.vue'
import CreateChannel from '@/components/CreateChannel.vue'
import ChatHeader from '@/components/chat/ChatHeader.vue'
import PlayTogetherPanel from '@/components/playTogether/PlayTogetherPanel.vue'
import type { ActivityTarget } from '@/services/playTogether/sessions'
import { VOICE_CHANNEL_TYPE } from '@/utils/channelName'
import MessageSearchModal from '@/components/search/MessageSearchModal.vue'
import PinnedMessagesPopup from '@/components/PinnedMessagesPopup.vue'
import AllThreadsModal from '@/components/threads/AllThreadsModal.vue'
import ThreadView from '@/components/threads/ThreadView.vue'
import ChannelEditModal from '@/components/ChannelEditModal.vue'
import ServerWelcomeHost from '@/components/welcome/ServerWelcomeHost.vue'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useChatStore } from '@/stores/useChat'
import { useDMStore } from '@/stores/useDM'
import { useUserData } from '@/composables/useUserData'
import { useAppDrawers, useDrawerPanel, useLayoutState, useSidebarPanel } from '@/composables/useLayoutState'
import { useT } from '@/composables/useT'
import { MAIN_CONTENT_ID, useViewTitle } from '@/composables/useRouteA11y'
import { storeToRefs } from 'pinia'
import { useFundingStore } from '@/stores/useFunding'
import type { Message } from '@/types'
import { setCallChatOpen, useCallChat } from '@/components/voice/callChat'
import { restoreFocusIfLost } from '@/components/voice/voiceFocus'
import { uid } from '@/utils/a11y/focus'

const CallSideChat = defineAsyncComponent(() => import('@/components/voice/CallSideChat.vue'))

interface Props {
  leftSidebarOpen: boolean
  rightSidebarOpen: boolean
  isMobile: boolean
  voicePanelOpen: boolean
  isDM?: boolean
  serverId?: string
  channelId?: string
  conversationId?: string
  viewType?: string
  currentView?: string
  // Drag state props from BaseLayout
  isDragging?: boolean
  dragDirection?: 'left' | 'right' | null
  leftSidebarDragOffset?: number
  rightSidebarDragOffset?: number
}

const props = withDefaults(defineProps<Props>(), {
  isDM: false,
  viewType: 'chat',
  currentView: 'chat',
  isDragging: false,
  dragDirection: null,
  leftSidebarDragOffset: 0,
  rightSidebarDragOffset: 0
})

const callChat = useCallChat()
const dockedCallChatId = uid('docked-call-chat')

// Focus returns to the dock's Chat button, which opened the panel.
const closeDockedCallChat = () => {
  setCallChatOpen(false)
  void nextTick(() => restoreFocusIfLost(document.querySelector<HTMLElement>('[data-testid="dock-chat-toggle"]')))
}

// eslint-disable-next-line unused-imports/no-unused-vars
const emit = defineEmits<{
  toggleLeftSidebar: []
  toggleRightSidebar: []
  toggleVoicePanel: []
  showPublicServers: []
}>()

const serverChannelStore = useServerChannelStore()
const router = useRouter()
const route = useRoute()

const {
  SERVER_SIDEBAR_WIDTH,
  leftDrawerWidth,
  rightDrawerWidth,
  channelPanelWidth,
  memberPanelWidth,
  closeMobileSidebars,
} = useLayoutState()

useUserData();

const showCreateChannelForm = ref(false)
const currentCategoryId = ref<string | undefined>()
const showPinnedMessages = ref(false)
const showAllThreads = ref(false)
const showThreadView = ref(false)
const selectedThreadId = ref<string | undefined>()
const selectedThread = ref<any>(null)
const showChannelEditModal = ref(false)
const editingChannel = ref<any>(null)

const servers = computed(() => serverChannelStore.servers)
const channels = computed(() => serverChannelStore.channels)
const categories = computed(() => serverChannelStore.categories)
const categoryChannels = computed(() => serverChannelStore.categoryChannels)
const currentChannelId = computed(() => serverChannelStore.currentChannelId || '')
const currentServer = computed(() => serverChannelStore.currentServer)
const currentChannel = computed(() => {
  return channels.value.find(c => c.id === currentChannelId.value)
})

// Play together above a text channel of a server this instance hosts.
const playTarget = computed<ActivityTarget | null>(() => {
  const channel = currentChannel.value
  const server = currentServer.value
  const type = Number(channel?.type ?? 0)
  // A copy's channel shows the sessions its server's instance hosts (get_activity_sessions answers them).
  if (props.isDM || !channel || !server?.id || (type !== 0 && type !== VOICE_CHANNEL_TYPE)
    || (server.is_local_server === false && !hasCapability('federated-activities'))) return null
  return { kind: 'channel', id: channel.id, serverId: server.id, voice: type === VOICE_CHANNEL_TYPE }
})

const serverId = computed(() => props.serverId || currentServer.value?.id)
const channelId = computed(() => props.channelId || currentChannelId.value)
const conversationId = computed(() => props.conversationId)
// The conversation is a param of the child route; the layout's own props do not carry it.
const routedConversationId = computed(() => (props.isDM ? (route.params.conversationId as string | undefined) : undefined))

const shouldShowNoServersSplash = computed(() => {
  // An empty server list means "no servers" only after the fetch completed.
  // Without the guard, a failed initial fetch (slow network on PWA cold-boot)
  // renders the onboarding splash to users who do have servers.
  // `hasInitialized` is set only in the success path of
  // `initializeUserEnvironment`, separating the genuine empty case from a
  // transient failure.
  return !props.isDM
    && serverChannelStore.hasInitialized
    && servers.value.length === 0
})

// The splash replaces both panels; DMs have no member list.
useSidebarPanel('left', () => !shouldShowNoServersSplash.value, () => channelPanelWidth.value)
useSidebarPanel('right', () => !props.isDM && !shouldShowNoServersSplash.value, () => memberPanelWidth.value)

const { t } = useT()
const channelPanelEl = ref<HTMLElement | null>(null)
const memberPanelEl = ref<HTMLElement | null>(null)
useDrawerPanel('left', 'app-channel-panel', channelPanelEl)
useDrawerPanel('right', 'app-member-panel', memberPanelEl)
const { leftDrawerToggle } = useAppDrawers()

const dmStoreForTitle = useDMStore()
useViewTitle(() => {
  if (props.isDM) {
    const conv = props.conversationId
      ? dmStoreForTitle.conversations.find(c => c.id === props.conversationId)
      : null
    if (!conv) return t('dm.title')
    const name = conv.type === 'group'
      ? conv.name
      : conv.other_user?.display_name || conv.other_user?.username
    return name ? `${name} – ${t('dm.title')}` : t('dm.title')
  }
  if (route.name === 'ThreadView') return currentServer.value?.name ? `${t('a11y.title.thread')} – ${currentServer.value.name}` : t('a11y.title.thread')
  if (currentChannel.value && currentServer.value) return `#${currentChannel.value.name} – ${currentServer.value.name}`
  return currentServer.value?.name ?? ''
})

// Widths for the max-width 768px rules below: the values registered above as
// the drag spans.
const panelWidthVars = computed(() => ({
  '--channel-panel-width': `${channelPanelWidth.value}px`,
  '--member-panel-width': `${memberPanelWidth.value}px`,
}))

const leftSidebarStyle = computed(() => {
  if (!props.isMobile) return {}
  
  if (props.isDragging && props.dragDirection === 'left') {
    // Slides in from the left, interpolated by drag offset. Open position
    // clears the server rail, which moves with it (BaseLayout).
    const progress = props.leftSidebarDragOffset / leftDrawerWidth.value
    const closedPosition = -channelPanelWidth.value
    const openPosition = SERVER_SIDEBAR_WIDTH
    const currentPosition = closedPosition + (openPosition - closedPosition) * progress
    
    return {
      transform: `translateX(${currentPosition}px)`,
      transition: 'none'
    }
  }
  
  return {}
})

const rightSidebarStyle = computed(() => {
  if (!props.isMobile) return {}
  
  if (props.isDragging && props.dragDirection === 'right') {
    // Right sidebar slides in from right
    const progress = props.rightSidebarDragOffset / rightDrawerWidth.value
    const closedPosition = 100 // Hidden off screen (percentage)
    // eslint-disable-next-line unused-imports/no-unused-vars
    const openPosition = 0 // Fully visible
    const currentPosition = closedPosition - (closedPosition * progress)
    
    return {
      transform: `translateX(${currentPosition}%)`,
      transition: 'none'
    }
  }
  
  return {}
})

const showSearchModal = ref(false)

const handleToggleSearch = () => {
  showSearchModal.value = true
}

// Opens a message where it is: in its thread, its channel or its conversation.
const goToMessage = (message: Message, searchQuery?: string, inServerId?: string | null) => {
  const messageServerId = inServerId || currentServer.value?.id
  if (message.thread_id && messageServerId) {
    router.push({
      name: 'ThreadView',
      params: { serverId: messageServerId, threadId: message.thread_id },
      query: { messageId: message.id, ...(searchQuery ? { searchQuery } : {}) }
    })
  } else if (message.channel_id) {
    router.push({
      name: 'ChatChannel',
      params: {
        serverId: messageServerId || '',
        channelId: message.channel_id
      },
      query: {
        messageId: message.id,
        ...(searchQuery ? { searchQuery } : {})
      }
    })
  } else if (message.conversation_id) {
    router.push({
      name: 'DMConversation',
      params: {
        conversationId: message.conversation_id
      },
      query: {
        messageId: message.id,
        ...(searchQuery ? { searchQuery } : {})
      }
    })
  }
}

const handleSelectThread = (thread: any) => {
  selectedThreadId.value = thread.id
  selectedThread.value = thread
  showThreadView.value = true
}

const closeThreadView = () => {
  showThreadView.value = false
  selectedThreadId.value = undefined
  selectedThread.value = null
}

const handleThreadUpdated = (thread: any) => {
  selectedThread.value = thread
}

const handleEditChannel = (channel: any) => {
  editingChannel.value = channel
  showChannelEditModal.value = true
}

// Ctrl+K / Cmd+K opens the search modal.
const handleKeyDown = (event: KeyboardEvent) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'k') {
    event.preventDefault()
    handleToggleSearch()
  }
}

onMounted(() => {
  document.addEventListener('keydown', handleKeyDown)
})

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeyDown)

  const chatStore = useChatStore()
  const dmStore = useDMStore()
  chatStore.unsubscribeFromMessages()
  // resetData: false preserves the conversation list cache, so returning to
  // DMs renders from cache instead of showing a loading spinner.
  dmStore.cleanup(false)
})

const handleCreateChannel = (categoryId: string | null) => {
  currentCategoryId.value = categoryId || undefined
  showCreateChannelForm.value = true
}

const handleDMConversationSelected = (conversationId: string) => {
  router.push(`/dm/${conversationId}`)
}

const handleChannelCreated = (channel?: any) => {
  showCreateChannelForm.value = false
  currentCategoryId.value = undefined
  if (channel) {
    serverChannelStore._handleChannelInsert({ new: channel })
  }
}

const navigateToDefaultIfNeeded = async () => {
  // Auto-navigate only from the bare /chat route, with no params.
  if (!props.isDM && route.name === 'Chat' && !route.params.serverId && !route.params.channelId) {
    debug.log('Auto-navigating to default server/channel')
    
    if (serverChannelStore.servers.length === 0) {
      // 100ms grace period for the server list to arrive.
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    
    if (serverChannelStore.servers.length > 0) {
      let targetServerId = serverChannelStore.currentServerId
      let targetChannelId = serverChannelStore.currentChannelId
      
      if (!targetServerId) {
        targetServerId = serverChannelStore.servers[0].id
        serverChannelStore.setCurrentServer(targetServerId)
        
        await serverChannelStore.fetchCategoriesAndChannels(targetServerId)
      }
      
      // currentChannelId outlives a server switch. Mid-switch it names the
      // previous server's channel, and routing to it loads that channel's
      // messages under the new server before the default channel resolves.
      if (targetChannelId && !serverChannelStore.channels.some(c => c.id === targetChannelId)) {
        targetChannelId = null
      }

      if (!targetChannelId && serverChannelStore.channels.length > 0) {
        targetChannelId = serverChannelStore.landingChannelFor(targetServerId)
        if (targetChannelId) {
          serverChannelStore.setCurrentChannel(targetChannelId)
        }
      }
      
      if (targetServerId && targetChannelId) {
        debug.log('Navigating to:', { serverId: targetServerId, channelId: targetChannelId })
        router.replace({ 
          name: 'ChatChannel', 
          params: { 
            serverId: targetServerId, 
            channelId: targetChannelId 
          } 
        })
      }
    }
  }
}

watch(() => [route.name, route.params, serverChannelStore.servers.length], navigateToDefaultIfNeeded, { immediate: false })

watch(
  () => [route.params.channelId, route.params.conversationId],
  ([channelId, conversationId], prev) => {
    const [prevChannelId, prevConversationId] = prev ?? []
    if (channelId === prevChannelId && conversationId === prevConversationId) return
    if (!channelId && !conversationId) return
    closeMobileSidebars()
    // Search, pins and an open thread belong to the channel or conversation left behind.
    showSearchModal.value = false
    showPinnedMessages.value = false
    if (showThreadView.value && selectedThread.value?.channel_id !== channelId) closeThreadView()
  }
)

// The full thread view has no channel or conversation param.
watch(
  () => route.params.threadId,
  (threadId, prevThreadId) => {
    if (threadId && threadId !== prevThreadId) closeMobileSidebars()
  }
)

// Sync route params to store when navigating to /chat/:serverId/:channelId
watch(
  () => route.params.serverId as string | undefined,
  async (routeServerId) => {
    if (!routeServerId || props.isDM) return
    if (serverChannelStore.servers.length === 0) return

    if (serverChannelStore.currentServerId !== routeServerId) {
      serverChannelStore.setCurrentServer(routeServerId)
    }

    if (serverChannelStore._loadedCategoriesServerId !== routeServerId) {
      await serverChannelStore.fetchCategoriesAndChannels(routeServerId)
    }

    const routeChannelId = route.params.channelId as string | undefined
    if (routeChannelId && serverChannelStore.currentChannelId !== routeChannelId) {
      serverChannelStore.setCurrentChannel(routeChannelId, routeServerId)
    }
  },
  { immediate: true }
)

// load() returns the store's copy while it is fresh: a mount reads nothing.
const fundingStore = useFundingStore()
const { config: fundingConfig } = storeToRefs(fundingStore)

onMounted(() => {
  navigateToDefaultIfNeeded()
  void fundingStore.load()
})
</script>

<style scoped>
.chat-layout {
  width: 100%;
  /* Fills BaseLayout's content area, which is 100dvh less the safe-area
     padding. */
  height: 100%;
  display: flex;
  flex-direction: column;
  position: relative;
}

.chat-layout-content {
  flex: 1;
  display: flex;
  flex-direction: row;
  overflow: hidden;
}

.channel-sidebar-container {
  width: 295px;
  flex-shrink: 0;
  background: var(--background-tertiary);
  position: relative;
  z-index: 40;
  will-change: transform;
}

.main-and-right-container {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.chat-header-container {
  flex-shrink: 0;
  background: var(--background-primary);
  z-index: 60;
}

.chat-placeholder-header {
  height: 48px;
  background: var(--background-primary);
  border-bottom: 1px solid var(--border-color);
  display: flex;
  align-items: center;
  padding: 0 16px;
}

.header-content {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
}

.mobile-menu-btn {
  display: none;
  background: none;
  border: none;
  color: var(--text-primary);
  cursor: pointer;
  padding: 8px;
  border-radius: 4px;
  transition: background-color 0.2s;
}

.mobile-menu-btn:hover {
  background: var(--background-secondary);
}

.menu-icon {
  width: 20px;
  height: 20px;
}

.chat-placeholder-header h2 {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

.content-row {
  flex: 1;
  display: flex;
  flex-direction: row;
  overflow: hidden;
}

.main-content-area {
  position: relative;
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.chat-content-area {
  flex: 1;
  overflow: hidden;
}

/* The resize handle sets the width; the routed chat keeps the larger share of the row. */
.docked-call-chat {
  flex-shrink: 0;
  max-width: 40%;
  min-height: 0;
}

.right-sidebar-container {
  flex-shrink: 0;
  /* spring easing */
  transition: transform 0.35s cubic-bezier(0.32, 0.72, 0, 1), width 0.35s cubic-bezier(0.32, 0.72, 0, 1);
  transform: translateX(100%);
  width: 0px;
  will-change: transform;
}


.right-sidebar-container.sidebar-open {
  transform: translateX(0);
  height: 100%;
  width: 240px;
  border-left: 1px solid var(--border-color);
}

@media (max-width: 768px) {
  
  .context-bar-container {
    display: none;
  }
  .channel-sidebar-container,
  .right-sidebar-container {
    position: fixed;
    top: 0;
    bottom: 0;
    padding-top: var(--safe-top);
    padding-bottom: var(--safe-bottom);
    z-index: 200;
    /* spring easing, applied on drag release */
    transition: transform 0.35s cubic-bezier(0.32, 0.72, 0, 1), width 0.2s cubic-bezier(0.32, 0.72, 0, 1);
  }

  /* Disable transitions during active drag */
  .channel-sidebar-container.is-dragging,
  .right-sidebar-container.is-dragging {
    transition: none !important;
  }

  .channel-sidebar-container.mobile-open {
    transform: translateX(72px);
    width: var(--channel-panel-width, 240px);
    left: 0;
  }
  .channel-sidebar-container {
    transform: translateX(calc(-1 * var(--channel-panel-width, 240px)));
    width: var(--channel-panel-width, 240px);
    left: 0;
  }
  .right-sidebar-container {
    transform: translateX(100%);
    width: var(--member-panel-width, 280px);
    right: 0;
    background: var(--background-secondary);
  }
  .right-sidebar-container.sidebar-open {
    transform: translateX(0);
    width: var(--member-panel-width, 280px);
  }
  
  .main-content-area {
    width: 100%;
    height: 100%;
  }
}
</style>
