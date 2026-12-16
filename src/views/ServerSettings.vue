<template>
  <div
    class="server-settings"
    @compositionstart="fieldIme.compositionStart()"
    @compositionend="fieldIme.compositionEnd($event)"
  >
    <!-- Mobile Navigation Header -->
    <div class="mobile-nav" v-if="isMobile" ref="mobileNavEl">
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
      <h1 class="mobile-title">{{ showSidebar ? $t('server.serverSettings') : currentSectionLabel }}</h1>
      <button type="button" class="mobile-back-btn" @click="requestClose" :aria-label="$t('settings.a11y.close')">
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="currentColor" d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
        </svg>
      </button>
    </div>

    <!-- Desktop Header -->
    <div class="server-settings-header" v-if="!isMobile">
      <button type="button" class="back-button" @click="requestClose" :aria-label="$t('notFound.backToChat')">
        <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="currentColor" d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.42-1.41L7.83 13H20v-2z"/>
        </svg>
      </button>
      <h1 class="server-settings-title">
        {{ permissions.canEditBasicInfo ? $t('server.serverSettings') : $t('server.serverInformation') }}
      </h1>
      <div class="server-settings-actions" v-if="showGlobalSave">
        <button 
          class="btn btn-secondary" 
          @click="requestClose"
          :disabled="loading"
        >
          {{ $t('common.cancel') }}
        </button>
        <button 
          class="btn btn-primary" 
          @click="handleSave"
          :disabled="loading || !hasChanges"
        >
          <span v-if="loading" class="loading-spinner" aria-hidden="true"></span>
          {{ $t('server.saveChanges') }}
        </button>
      </div>
      <div v-else class="server-settings-actions">
        <button 
          class="btn btn-secondary" 
          @click="requestClose"
          :disabled="loading"
        >
          {{ $t('server.back') }}
        </button>
      </div>
    </div>

    <div class="server-settings-content">
      <!-- Sidebar Navigation -->
      <div 
        id="server-settings-sidebar"
        ref="sidebarEl"
        class="server-settings-sidebar" 
        :class="{ 'mobile-hidden': isMobile && !showSidebar }"
      >
        <nav class="settings-nav" :aria-label="$t('settings.a11y.sections')" data-testid="server-settings-nav">
          <div
            v-for="group in sectionGroups"
            :key="group.id"
            class="nav-section"
            :data-testid="`server-settings-nav-${group.id}`"
          >
            <h2 v-if="group.label" :id="`${navId}-${group.id}`" class="nav-section-title">{{ group.label }}</h2>
            <ul class="nav-list" :aria-labelledby="group.label ? `${navId}-${group.id}` : undefined">
              <li v-for="section in group.sections" :key="section.id">
                <button
                  type="button"
                  class="nav-item"
                  :class="{ active: activeSection === section.id }"
                  :aria-current="activeSection === section.id ? 'page' : undefined"
                  @click="setActiveSection(section.id)"
                >
                  {{ section.label }}<template v-if="section.id === 'reports' && serverReportsPending > 0">
                    <span class="report-count-badge" aria-hidden="true" data-testid="server-reports-badge">{{ badgeCount(serverReportsPending) }}</span>
                    <span class="sr-only">, {{ $t('moderation.reportAlert.pendingA11y', { count: serverReportsPending }, serverReportsPending) }}</span>
                  </template>
                </button>
              </li>
            </ul>
          </div>
        </nav>
      </div>

      <!-- Sidebar Overlay (mobile) -->
      <div 
        v-if="isMobile && showSidebar" 
        ref="overlayEl"
        class="sidebar-overlay"
        aria-hidden="true"
        @click="closeSidebar"
      ></div>

      <div class="server-settings-main">
        <!-- Keyed: every section of another server starts from that server's own state. -->
        <div ref="contentEl" :key="serverId" class="settings-container">
          <!-- Mobile Save Actions (shown at top on mobile when needed) -->
          <div v-if="isMobile && showGlobalSave" class="mobile-save-actions">
            <button 
              class="btn btn-primary btn-mobile" 
              @click="handleSave"
              :disabled="loading || !hasChanges"
            >
              <span v-if="loading" class="loading-spinner" aria-hidden="true"></span>
              {{ hasChanges ? $t('server.saveChanges') : $t('server.noChanges') }}
            </button>
          </div>

          <!-- A copy is managed on its host; a member leaves it from here. -->
          <ServerCopyBanner v-if="isCopy" :server="copyServer" :instance-tools="activeSection === 'instance'">
            <button type="button" class="btn btn-secondary btn-sm" data-testid="server-copy-leave" @click="leaveCopy">
              {{ $t('server.leaveServer') }}
            </button>
          </ServerCopyBanner>

          <AutoModOptInBanner
            v-if="permissions.canEditBasicInfo && activeSection !== 'automod'"
            :server-id="serverId"
            :status="automodStatus"
            @review="setActiveSection('automod')"
            @status-change="automodStatus = $event"
          />

          <!-- Server Overview Section -->
          <ServerBasicInfo
            v-if="activeSection === 'overview'"
            v-model:server="server"
            v-model:selectedFile="selectedFile"
            :selected-banner-file="selectedBannerFile"
            :owner-name="ownerName"
            :is-copy="isCopy"
            :copy-owner="copyOwner"
            :loading="loading"
            :permissions="permissions"
            @file-change="handleFileChange"
            @banner-change="handleBannerChange"
            @edit-rules="setActiveSection('welcome')"
          />

          <!-- Welcome screen and rules -->
          <ServerWelcomeSettings
            v-if="activeSection === 'welcome' && permissions.canEditBasicInfo"
            :server-id="serverId"
            @rules-saved="syncSavedRules"
          />

          <ServerNewcomerAlerts
            v-if="activeSection === 'overview' && permissions.canEditBasicInfo"
            :server-id="serverId"
          />

          <ServerSystemMessages
            v-if="activeSection === 'overview' && permissions.canEditBasicInfo"
            :server-id="serverId"
          />

          <ServerJoinRole
            v-if="activeSection === 'roles' && permissions.canManageRoles && server.is_local_server !== false"
            :server-id="serverId"
          />

          <!-- Roles Section: kept alive, so unsaved role edits survive a section switch. -->
          <KeepAlive>
            <RoleManagement
              v-if="activeSection === 'roles'"
              :server-id="serverId"
              @dirty-change="rolesDirty = $event"
            />
          </KeepAlive>

          <!-- Bans Section -->
          <ServerBans
            v-if="activeSection === 'bans'"
            :server-id="serverId"
          />

          <ServerAuditLog
            v-if="activeSection === 'audit-log' && permissions.canViewAuditLog"
            :server-id="serverId"
          />

          <!-- Reports about messages in this server -->
          <ReportsModeration
            v-if="activeSection === 'reports' && permissions.canModerateReports"
            :server-id="serverId"
          />

          <!-- AutoMod Section -->
          <ServerAutoMod
            v-if="activeSection === 'automod' && permissions.canEditBasicInfo"
            :server-id="serverId"
            @status-change="automodStatus = $event"
          />

          <InstanceServerPanel
            v-if="activeSection === 'instance' && isCopy && isInstanceStaff"
            :server-id="serverId"
          />

          <!-- Emoji Management Section -->
          <ServerEmojiManagement
            v-if="activeSection === 'emoji'"
            v-model:emojis="emojis"
            v-model:allowCrossServer="server.allow_cross_server_emojis"
            :server-id="serverId"
            :owner-id="server.owner"
            :loading="loading"
            :permissions="emojiPermissions"
            :is-copy="isCopy"
            @emoji-uploaded="handleEmojiUploaded"
            @emoji-deleted="handleEmojiDeleted"
            @emojis-bulk-deleted="handleEmojisBulkDeleted"
          />

          <StickerSettings
            v-if="activeSection === 'stickers' && serverStickers"
            scope="server"
            :server-id="serverId"
            :can-manage="permissions.canManageSoundboard"
            :title="t('stickers.manage.serverTitle')"
            :description="t('stickers.manage.serverDescription')"
          />

          <ServerSoundboardManagement
            v-if="activeSection === 'soundboard'"
            :server-id="serverId"
            :can-manage="permissions.canManageSoundboard"
          />

          <!-- Privacy Settings Section -->
          <ServerPrivacySettings
            v-if="activeSection === 'privacy'"
            :serverId="serverId"
            v-model:isPublic="server.public"
            :category="server.category ?? null"
            @update:category="server.category = $event"
            :federationEnabled="server.federation_enabled ?? false"
            @update:federationEnabled="server.federation_enabled = $event"
            :federationDiscoverable="server.federation_discoverable ?? false"
            @update:federationDiscoverable="server.federation_discoverable = $event"
            :loading="loading"
            :permissions="permissions"
          />
          <!-- Kept alive, so unsaved encryption edits survive a section switch. -->
          <KeepAlive>
            <ServerEncryptionSettings
              v-if="activeSection === 'privacy' && permissions.canChangePrivacySettings"
              :key="serverId"
              :ref="keepEncryptionSettings"
              :server-id="serverId"
            />
          </KeepAlive>

          <!-- Advanced Settings Section -->
          <template v-if="activeSection === 'advanced'">
            <!-- The stored name of the server loaded for serverId, not an unsaved edit. -->
            <ServerAdvancedSettings
              :server-id="serverId"
              :server-name="originalServer?.name ?? ''"
              :created-at="server.created_at"
              :loading="loading || !originalServer"
              :permissions="{ canDeleteServer: permissions.canDeleteServer }"
            />
            <ServerTemplateExport
              v-if="permissions.canEditBasicInfo"
              :server-id="serverId"
              :server-name="server.name"
            />
            <ServerBotsSettings
              v-if="permissions.canEditBasicInfo"
              :server-id="serverId"
            />
          </template>

          <OutgoingWebhooksPanel
            v-if="activeSection === 'outgoing-webhooks' && permissions.canManageWebhooks && hasCapability('outgoing-webhooks')"
            :server-id="serverId"
          />

          <BridgesSettings
            v-if="activeSection === 'bridges' && permissions.canEditBasicInfo"
            v-model:tab="bridgesTab"
            :server-id="serverId"
            :server-name="server.name"
            :link-return="bridgeLinkReturn"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { hasOpenLayer } from '@/utils/a11y/layers'
import { createImeKeyFilter } from '@/utils/editorShortcuts'
import { hasCapability } from '@/services/instanceCapabilities'
import { onMounted, ref, shallowRef, computed, watch, onUnmounted, defineAsyncComponent, nextTick, useId } from 'vue'
import { badgeCount, refreshServerPendingReports, useReportQueueCounts } from '@/composables/useReportQueueCounts'
import { debug } from '@/utils/debug'
import { useRoute, useRouter } from 'vue-router'
import { useToast } from 'vue-toastification'
import { useI18n } from 'vue-i18n'
import { useServerStore } from '@/stores/server'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { useEmojiCacheStore } from '@/stores/useEmojiCache'
import { useServerPermissions } from '@/composables/useServerPermissions'
import { getProfileWithAvatarUrl } from '@/services/ProfileService'
import { useLayoutState } from '@/composables/useLayoutState'
import type { Server, Emoji } from '@/types'
import { diffServerSettings } from '@/utils/serverSettings'
import { parseBridgeLinkReturn } from '@/utils/discordBridgeSetup'
import { useDrawer } from '@/composables/useDrawer'
import { useConfirmDialog } from '@/composables/useConfirmDialog'
import { useOpenServer } from '@/composables/useOpenServer'
import { useUnsavedLeaveGuard } from '@/composables/useUnsavedLeaveGuard'
import { focusSectionHeading } from '@/utils/a11y/settingsFocus'

// Components
import ServerBasicInfo from '@/components/settings/ServerBasicInfo.vue'
import InstanceServerPanel from '@/components/settings/server/InstanceServerPanel.vue'
import { getInstanceDomain } from '@/services/instanceConfig'
import { useProfileStore } from '@/stores/useProfile'
import ServerEmojiManagement from '@/components/settings/ServerEmojiManagement.vue'
import ServerPrivacySettings from '@/components/settings/ServerPrivacySettings.vue'
import OutgoingWebhooksPanel from '@/components/OutgoingWebhooksPanel.vue'
import ServerAdvancedSettings from '@/components/settings/ServerAdvancedSettings.vue'
import ServerEncryptionSettings from '@/components/settings/ServerEncryptionSettings.vue'
import ServerBotsSettings from '@/components/settings/ServerBotsSettings.vue'
import BridgesSettings from '@/components/settings/bridges/BridgesSettings.vue'
import { BRIDGES_SECTION, requestedSettingsSection } from '@/components/settings/bridges/bridgesSection'
import RoleManagement from '@/components/settings/RoleManagement.vue'
import ServerBans from '@/components/settings/server/ServerBans.vue'
import ServerNewcomerAlerts from '@/components/settings/server/ServerNewcomerAlerts.vue'
import ServerSystemMessages from '@/components/settings/server/ServerSystemMessages.vue'
import ServerJoinRole from '@/components/settings/server/ServerJoinRole.vue'
import ServerAutoMod from '@/components/settings/server/ServerAutoMod.vue'
import AutoModOptInBanner from '@/components/settings/server/AutoModOptInBanner.vue'
import ServerWelcomeSettings from '@/components/settings/server/ServerWelcomeSettings.vue'
import ServerAuditLog from '@/components/settings/server/ServerAuditLog.vue'
import ServerSoundboardManagement from '@/components/settings/server/ServerSoundboardManagement.vue'
import StickerSettings from '@/components/stickers/StickerSettings.vue'
import { useInstanceSettingsStore } from '@/stores/useInstanceSettings'
import { useStickersStore } from '@/stores/useStickers'
import { stickerSectionListed } from '@/utils/stickerLimits'
import ServerTemplateExport from '@/components/settings/server/ServerTemplateExport.vue'
import ServerCopyBanner from '@/components/settings/server/ServerCopyBanner.vue'
import { useLeaveServer } from '@/composables/useLeaveServer'
import { formatUserHandle } from '@/utils/reactionUsers'
import { getServerAutoMod, type AutoModState } from '@/services/AutoModService'
const ReportsModeration = defineAsyncComponent(() => import('@/components/admin/ReportsModeration.vue'))

interface Props {
  serverId: string
}

const props = defineProps<Props>()

// I18n
const { t } = useI18n()

// Layout State
const { isMobile } = useLayoutState()

// Composables
const router = useRouter()
const route = useRoute()
const serverStore = useServerStore()
const serverChannelStore = useServerChannelStore()
const emojiCacheStore = useEmojiCacheStore()
const toast = useToast()
const { serverSettingsPermissions } = useServerPermissions(() => props.serverId)

// Reactive state
const loading = ref(false)
const ownerName = ref('')
// The host owner of a copy, as its profile here names them; null while unknown.
const copyOwner = ref<{ displayName: string; handle: string | null } | null>(null)
const selectedFile = ref<File | null>(null)
const selectedBannerFile = ref<File | null>(null)
const emojis = ref<Emoji[]>([])
const activeSection = ref('overview')
// Mobile entry starts with the nav open (matches UserSettings) so users can
// orient themselves before a section fills the screen.
const showSidebar = ref(typeof window !== 'undefined' && window.innerWidth <= 768)
const windowWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1024)

const sidebarEl = ref<HTMLElement | null>(null)
const mobileNavEl = ref<HTMLElement | null>(null)
const overlayEl = ref<HTMLElement | null>(null)
const contentEl = ref<HTMLElement | null>(null)
const { confirm } = useConfirmDialog()

// Mobile: the section list is an off-canvas drawer, inert while closed and
// modal while open; the header with its toggle stays reachable.
const { toggleAttrs: drawerToggleAttrs } = useDrawer({
  open: showSidebar,
  elements: () => [sidebarEl.value],
  collapsible: isMobile,
  modal: isMobile,
  keep: () => [mobileNavEl.value, overlayEl.value],
  onClose: () => { showSidebar.value = false },
  ids: ['server-settings-sidebar'],
})

// Server state
const blankServer = (): Server => ({
  id: '',
  name: '',
  description: '',
  icon: '',
  owner: '',
  rules: [],
  allow_cross_server_emojis: true,
  public: false,
  created_at: undefined,
})
const server = ref<Server>(blankServer())

const originalServer = ref<Server | null>(null)
// The latest load of a server's settings; an answer of an earlier one is dropped.
let loadSeq = 0
type EncryptionSettings = InstanceType<typeof ServerEncryptionSettings>
const encryptionSettingsRef = shallowRef<EncryptionSettings | null>(null)
// Vue clears a template ref when KeepAlive deactivates the component; the kept instance stays
// valid, so its edits still count and save from any section.
const keepEncryptionSettings = (el: unknown) => {
  if (el) encryptionSettingsRef.value = el as EncryptionSettings
}
// Another server's settings start from that server's own instance (keyed by serverId).
watch(() => props.serverId, () => { encryptionSettingsRef.value = null })

const currentSectionLabel = computed(() => {
  const section = availableSections.value.find(s => s.id === activeSection.value)
  return section?.label || t('server.serverSettings')
})

// Computed permissions
const permissions = computed(() => serverSettingsPermissions.value)
const { serverPending } = useReportQueueCounts()
const serverReportsPending = computed(() => serverPending.get(props.serverId) ?? 0)
watch(() => permissions.value.canModerateReports && props.serverId, (id) => {
  if (id) void refreshServerPendingReports(id)
}, { immediate: true })

// A copy of a server hosted on another instance. The rail's row is known before the server loads.
const listedServer = computed(() => serverChannelStore.servers.find(s => s.id === props.serverId) ?? null)
const copyServer = computed(() => (server.value.id ? server.value : listedServer.value))
const isCopy = computed(() => copyServer.value?.is_local_server === false)

const profileStore = useProfileStore()
const isInstanceStaff = computed(() => profileStore.profile?.is_admin === true || profileStore.profile?.is_moderator === true)

const { leaveServer } = useLeaveServer()
const leaveCopy = () => { void leaveServer(props.serverId) }

const automodStatus = ref<AutoModState['status'] | null>(null)

const loadAutoModStatus = async () => {
  if (!permissions.value.canEditBasicInfo) return
  const serverId = props.serverId
  try {
    const status = (await getServerAutoMod(serverId)).status
    if (serverId === props.serverId) automodStatus.value = status
  } catch (error) {
    debug.warn('AutoMod status unavailable:', error)
  }
}
watch(() => [props.serverId, permissions.value.canEditBasicInfo], loadAutoModStatus, { immediate: true })

const emojiPermissions = computed(() => ({
  canUpload: permissions.value.canUploadEmojis,
  canDelete: permissions.value.canDeleteEmojis,
  canRename: permissions.value.canDeleteEmojis, // Same permission as delete for now
  canManageCrossServer: permissions.value.canManageCrossServerEmojis
}))

// Stickers of local servers only. Listed while max_stickers_per_server allows server stickers,
// or while the server holds some from before the instance turned them off.
const instanceSettings = useInstanceSettingsStore()
const stickersStore = useStickersStore()
const instanceSettingsRead = ref(false)
const heldServerStickers = ref<number | null>(null)
const serverStickers = computed(() => {
  if (server.value.is_local_server === false || !hasCapability('custom-stickers')) return false
  const cap = instanceSettings.isLoaded
    ? instanceSettings.settings.maxStickersPerServer
    : instanceSettingsRead.value ? 0 : null
  return stickerSectionListed(cap, heldServerStickers.value) === true
})

async function readServerStickers(serverId: string) {
  if (!hasCapability('custom-stickers')) return
  await instanceSettings.fetchSettings()
  instanceSettingsRead.value = true
  if (instanceSettings.isLoaded && instanceSettings.settings.maxStickersPerServer > 0) return
  try {
    const held = (await stickersStore.serverStickers(serverId)).length
    if (serverId === props.serverId) heldServerStickers.value = held
  } catch (error) {
    debug.warn('Server sticker count failed:', error)
    if (serverId === props.serverId) heldServerStickers.value = 0
  }
}
watch(() => props.serverId, (serverId) => {
  heldServerStickers.value = null
  if (serverId) void readServerStickers(serverId)
}, { immediate: true })

type SectionGroup = 'general' | 'expression' | 'integrations' | 'moderation' | 'advanced'

interface SettingsSection {
  id: string
  label: string
  group: SectionGroup
}

// Available sections based on permissions, in nav order.
const availableSections = computed<SettingsSection[]>(() => {
  const p = permissions.value
  // A copy offers what describes this instance's view of it: the overview and its emojis.
  if (isCopy.value) {
    return [
      { id: 'overview', label: t('server.overview'), group: 'general' },
      { id: 'emoji', label: t('server.emoji'), group: 'general' },
      // This instance's tools for a server hosted elsewhere: instance staff only.
      ...(isInstanceStaff.value
        ? [{ id: 'instance', label: t('instanceServer.panel.title', { instance: getInstanceDomain() }), group: 'general' as const }]
        : []),
    ]
  }
  return [
    { id: 'overview', label: t('server.overview'), group: 'general' },
    // Served by the server's home instance; set_server_welcome refuses remote servers.
    ...(p.canEditBasicInfo && server.value.is_local_server !== false
      ? [{ id: 'welcome', label: t('serverWelcome.settings.navLabel'), group: 'general' as const }]
      : []),
    { id: 'privacy', label: t('server.privacySettings'), group: 'general' },
    { id: 'roles', label: t('server.roles', 'Roles'), group: 'general' },
    { id: 'emoji', label: t('server.emoji'), group: 'expression' },
    // MANAGE_EMOJIS manages them (can_manage_server_stickers).
    ...(serverStickers.value ? [{ id: 'stickers', label: t('stickers.manage.navLabel'), group: 'expression' as const }] : []),
    // server_sounds holds local servers' sounds only.
    ...(server.value.is_local_server !== false
      ? [{ id: 'soundboard', label: t('soundboard.settings.navLabel'), group: 'expression' as const }]
      : []),
    // list_outgoing_webhooks requires MANAGE_WEBHOOKS on a local server.
    ...(p.canManageWebhooks && hasCapability('outgoing-webhooks')
      ? [{ id: 'outgoing-webhooks', label: t('outgoingWebhooks.navLabel'), group: 'integrations' as const }]
      : []),
    // The discord_bridge_* and Matrix bridge manager RPCs require MANAGE_SERVER.
    ...(p.canEditBasicInfo ? [{ id: BRIDGES_SECTION, label: t('bridges.navLabel'), group: 'integrations' as const }] : []),
    // MANAGE_SERVER on a local server; the RPCs refuse anyone else.
    ...(p.canEditBasicInfo ? [{ id: 'automod', label: t('automod.title'), group: 'moderation' as const }] : []),
    ...(p.canModerateReports ? [{ id: 'reports', label: t('server.reports', 'Reports'), group: 'moderation' as const }] : []),
    // get_server_bans requires BAN_MEMBERS.
    ...(p.canManageBans ? [{ id: 'bans', label: t('server.bans'), group: 'moderation' as const }] : []),
    ...(p.canViewAuditLog ? [{ id: 'audit-log', label: t('serverAuditLog.navLabel'), group: 'moderation' as const }] : []),
    { id: 'advanced', label: t('server.advancedSettings'), group: 'advanced' },
  ]
})

const navId = `server-settings-nav-${useId()}`
const SECTION_GROUPS: SectionGroup[] = ['general', 'expression', 'integrations', 'moderation', 'advanced']

const sectionGroups = computed(() => SECTION_GROUPS
  .map((id) => ({
    id,
    label: id === 'general' || id === 'advanced' ? null : t(`server.settingsNavGroups.${id}`),
    sections: availableSections.value.filter((s) => s.group === id),
  }))
  .filter((g) => g.sections.length > 0))

// ?section= opens that section once it is available: permissions can load after the view does.
// A section the user picked first stays. discord-bridge and matrix-bridge open a Bridges tab.
let requested = requestedSettingsSection(route.query)
const bridgesTab = ref(requested.bridgeTab)
let requestedSectionApplied = false
function applyRequestedSection(sections: SettingsSection[]) {
  const section = requested.section
  if (!section || requestedSectionApplied || !sections.some(s => s.id === section)) return
  requestedSectionApplied = true
  if (activeSection.value !== 'overview') return
  activeSection.value = section
  showSidebar.value = false
}
watch(availableSections, applyRequestedSection, { immediate: true })

// ?linked=1 / ?link_error=: the Discord instance bot's OAuth2 return, read once and dropped from
// the URL. It applies to the first visit of the Bridges section only.
const bridgeLinkReturn = ref<ReturnType<typeof parseBridgeLinkReturn>>(null)
function readBridgeLinkReturn() {
  bridgeLinkReturn.value = parseBridgeLinkReturn(route.query)
  if (!bridgeLinkReturn.value) return
  const { linked: _linked, link_error: _linkError, ...rest } = route.query
  void router.replace({ query: rest })
}
readBridgeLinkReturn()
watch(activeSection, (_section, previous) => {
  if (previous === BRIDGES_SECTION) bridgeLinkReturn.value = null
})

const generalHasChanges = computed(() => {
  if (!originalServer.value || originalServer.value.id !== props.serverId) return false
  return (
    server.value.name !== originalServer.value.name ||
    server.value.description !== originalServer.value.description ||
    JSON.stringify(server.value.rules ?? []) !== JSON.stringify(originalServer.value.rules ?? []) ||
    server.value.icon !== originalServer.value.icon ||
    server.value.allow_cross_server_emojis !== originalServer.value.allow_cross_server_emojis ||
    server.value.public !== originalServer.value.public ||
    (server.value.category ?? null) !== (originalServer.value.category ?? null) ||
    server.value.federation_enabled !== originalServer.value.federation_enabled ||
    !!server.value.federation_discoverable !== !!originalServer.value.federation_discoverable ||
    !!server.value.sidebar_banner !== !!originalServer.value.sidebar_banner ||
    selectedFile.value !== null ||
    selectedBannerFile.value !== null ||
    server.value.banner !== originalServer.value.banner
  )
})

const hasChanges = computed(() => {
  if (!permissions.value.canSaveChanges) return false
  const encryptionChanged = encryptionSettingsRef.value?.hasChanges ?? false
  return generalHasChanges.value || encryptionChanged
})

// Roles save through their own editor; their unsaved edits only hold the exit.
const rolesDirty = ref(false)
const hasUnsavedEdits = computed(() => hasChanges.value || rolesDirty.value)

// Sections editing `server` or the encryption settings, which handleSave writes. Other
// sections save through their own controls. Pending edits keep the bar on any section.
const GLOBAL_SAVE_SECTIONS = new Set(['overview', 'privacy', 'emoji'])
const showGlobalSave = computed(() =>
  permissions.value.canSaveChanges && (GLOBAL_SAVE_SECTIONS.has(activeSection.value) || hasChanges.value))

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

const setActiveSection = async (sectionId: string) => {
  activeSection.value = sectionId
  // Close sidebar on mobile after selection
  if (isMobile.value) {
    closeSidebar()
  }
  await nextTick()
  focusSectionHeading(contentEl.value)
}
const fetchServer = async (serverId: string, seq: number) => {
  try {
    loading.value = true
    const data = await serverStore.getServer(serverId)
    if (seq !== loadSeq) return
    if (data) {
      server.value = { ...data }
      originalServer.value = { ...data }

      const owner = server.value.owner ? await getProfileWithAvatarUrl(server.value.owner) : null
      if (seq !== loadSeq) return
      ownerName.value = owner?.username ?? 'Unknown User'
      copyOwner.value = owner
        ? {
            displayName: owner.display_name || owner.username,
            handle: formatUserHandle({ username: owner.username, domain: owner.domain, isLocal: owner.is_local }),
          }
        : null
    }
  } catch (error) {
    if (seq !== loadSeq) return
    debug.error('Error fetching server:', error)
    toast.error(t('server.failedToLoadServerSettings'))
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

const fetchEmojis = async (serverId: string, seq: number) => {
  try {
    const cached = emojiCacheStore.getServerEmojis(serverId)
    if (cached.length > 0) {
      emojis.value = cached
      return
    }
    await emojiCacheStore.loadEmojisForServers([serverId])
    if (seq !== loadSeq) return
    emojis.value = emojiCacheStore.getServerEmojis(serverId)
  } catch (error) {
    if (seq !== loadSeq) return
    debug.error('Error fetching emojis:', error)
    toast.error(t('server.failedToLoadEmojis'))
  }
}

const loadServer = (serverId: string) => {
  const seq = ++loadSeq
  return Promise.all([fetchServer(serverId, seq), fetchEmojis(serverId, seq)])
}

/** Another server's settings: nothing loaded or edited for the one before carries over. */
const resetForServer = () => {
  loadSeq++
  server.value = blankServer()
  originalServer.value = null
  emojis.value = []
  selectedFile.value = null
  selectedBannerFile.value = null
  ownerName.value = ''
  copyOwner.value = null
  automodStatus.value = null
  rolesDirty.value = false
  serverRemoved.value = false
  loading.value = false
  activeSection.value = 'overview'
  requested = requestedSettingsSection(route.query)
  requestedSectionApplied = false
  bridgesTab.value = requested.bridgeTab
  readBridgeLinkReturn()
  applyRequestedSection(availableSections.value)
}

const syncSavedRules = (titles: string[]) => {
  server.value = { ...server.value, rules: titles }
  if (originalServer.value) originalServer.value = { ...originalServer.value, rules: titles }
}

const handleFileChange = (file: File | null) => {
  if (!permissions.value.canChangeServerIcon) return
  selectedFile.value = file
}

const handleBannerChange = (file: File | null) => {
  if (!permissions.value.canChangeServerIcon) return
  selectedBannerFile.value = file
}

const handleEmojiUploaded = (newEmoji: Emoji) => {
  emojis.value.push(newEmoji)
  emojiCacheStore.invalidate({ serverId: props.serverId })
}

const handleEmojiDeleted = (emojiId: string) => {
  const index = emojis.value.findIndex(emoji => emoji.id === emojiId)
  if (index > -1) {
    emojis.value.splice(index, 1)
  }
  emojiCacheStore.invalidate({ serverId: props.serverId })
}

const handleEmojisBulkDeleted = (emojiIds: string[]) => {
  const deletedSet = new Set(emojiIds)
  emojis.value = emojis.value.filter(emoji => !deletedSet.has(emoji.id))
  emojiCacheStore.invalidate({ serverId: props.serverId })
}

const handleSave = async () => {
  if (!permissions.value.canSaveChanges) {
    toast.error(t('server.noPermissionSaveChanges'))
    return
  }

  // A save outlived by a switch to another server's settings writes nothing to its view.
  const serverId = props.serverId
  const seq = loadSeq
  try {
    loading.value = true

    if (generalHasChanges.value) {
      const changes = { id: serverId, ...diffServerSettings(originalServer.value ?? {}, server.value) }
      const success = await serverStore.updateServer(changes, selectedFile.value || undefined, selectedBannerFile.value || undefined)
      if (!success) throw new Error('Update failed')
      // Re-fetch so uploaded file paths (banner, icon) are reflected in UI
      const freshData = await serverStore.getServer(serverId)
      if (seq !== loadSeq) return
      if (freshData) {
        server.value = { ...freshData }
      }
      originalServer.value = { ...server.value }
      selectedFile.value = null
      selectedBannerFile.value = null
    }

    if (encryptionSettingsRef.value?.hasChanges) {
      await encryptionSettingsRef.value.saveSettings()
      if (seq !== loadSeq) return
      // saveSettings reports its own failure inline, which another section hides.
      if (encryptionSettingsRef.value?.hasChanges) throw new Error('Encryption settings not saved')
    }

    toast.success(t('server.serverUpdatedSuccess'))
    // Save stays in Settings; a Save button that went disabled took focus with it.
    await nextTick()
    if (document.activeElement === document.body) void focusSectionHeading(contentEl.value)
  } catch (error) {
    debug.error('Error updating server:', error)
    toast.error(t('server.failedToUpdateServer'))
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// The edited server's last-viewed (else default) channel.
const openServer = useOpenServer()
const back = () => openServer(props.serverId)

// A server that drops out of the list (deleted, or left) takes its edits with it: its
// settings leave without asking.
const serverRemoved = ref(false)
watch(
  () => serverChannelStore.servers.some(s => s.id === props.serverId),
  (listed, wasListed) => {
    if (wasListed && !listed) serverRemoved.value = true
  },
)

// Back, the Android back gesture, links and another server's settings ask as the close buttons do.
const { confirmLeave } = useUnsavedLeaveGuard({
  dirty: () => hasUnsavedEdits.value && !serverRemoved.value,
  params: ['serverId'],
  ask: () => confirm({
    title: t('settings.unsaved.title'),
    message: t('settings.unsaved.message'),
    confirmButtonText: t('settings.unsaved.discard'),
    dangerAction: true,
  }),
})

/** Leaves settings; unsaved edits are discarded only after confirmation. */
const requestClose = async () => {
  if (await confirmLeave()) await back()
}

// SSR-safe beforeunload handler
const handleBeforeUnload = (e: BeforeUnloadEvent) => {
  if (hasUnsavedEdits.value) {
    e.preventDefault()
    e.returnValue = ''
  }
}

// Escape closes the server settings view (matches the close-button
// behavior). Skipped if a modal-overlay is currently open above us. Escape that cancels an input
// method's conversion stays in the field (ImeKeyFilter: Chromium's isComposing, WebKit's keyCode
// 229 just after compositionend).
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
    document.addEventListener('keydown', handleSettingsKeydown)
  }

  await loadServer(props.serverId)
})

// The route reuses this view for another server's settings (/server/:serverId).
watch(() => props.serverId, (serverId) => {
  resetForServer()
  void loadServer(serverId)
})

onUnmounted(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', handleResize)
    window.removeEventListener('beforeunload', handleBeforeUnload)
    document.removeEventListener('keydown', handleSettingsKeydown)
  }
})

// Watch for unsaved changes warning
watch(hasUnsavedEdits, (newValue) => {
  if (typeof window !== 'undefined') {
    if (newValue) {
      window.addEventListener('beforeunload', handleBeforeUnload)
    } else {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }
})
</script>

<style scoped>
.server-settings {
  display: flex;
  flex-direction: column;
  height: 100%;
  background-color: var(--background-tertiary);
  color: var(--text-primary);
}

/* Mobile Navigation */
/* Stacks above .sidebar-overlay (z-index 999). */
.mobile-nav {
  display: none;
  position: relative;
  z-index: 1001;
  height: 60px;
  background-color: var(--background-secondary);
  border-bottom: 1px solid var(--background-quaternary);
  padding: 0 16px;
  align-items: center;
  justify-content: space-between;
  box-shadow: 0 1px 0 rgba(0, 0, 0, 0.2);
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
  border-radius: 4px;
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
  font-size: 18px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
  text-align: center;
  flex: 1;
}

.mobile-back-btn {
  min-width: 40px;
  min-height: 40px;
  background: none;
  border: none;
  padding: 8px;
  cursor: pointer;
  border-radius: 4px;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s ease;
}

.mobile-back-btn:hover {
  background-color: var(--background-quaternary);
  color: var(--text-primary);
}

/* Desktop Header */
.server-settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 24px;
  background-color: var(--background-secondary);
  border-bottom: 1px solid var(--background-quaternary);
  box-shadow: 0 1px 0 rgba(0, 0, 0, 0.2);
}

.back-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  border-radius: 4px;
  transition: all 0.15s ease;
}

.back-button:hover {
  background-color: var(--background-quaternary);
  color: var(--text-primary);
}

.server-settings-title {
  font-size: 20px;
  font-weight: 600;
  margin: 0;
  color: var(--text-primary);
}

.server-settings-actions {
  display: flex;
  gap: 12px;
}

.btn {
  padding: 8px 16px;
  border-radius: 4px;
  border: none;
  font-weight: 500;
  font-size: 14px;
  cursor: pointer;
  transition: all 0.15s ease;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
}

.btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.btn-primary {
  background-color: var(--harmony-primary-fill);
  color: var(--text-on-primary, #ffffff);
}

.btn-primary:hover:not(:disabled) {
  background-color: var(--harmony-primary-fill-hover);
}

.btn-secondary {
  background-color: transparent;
  color: var(--text-secondary);
  border: 1px solid var(--border-primary);
}

.btn-secondary:hover:not(:disabled) {
  background-color: var(--background-quaternary);
  color: var(--text-primary);
}

.btn-mobile {
  width: 100%;
  padding: 12px 16px;
  font-size: 15px;
  min-height: 48px;
}

.loading-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255, 255, 255, 0.3);
  border-top: 2px solid #ffffff;
  border-radius: 50%;
  animation: spin 1s linear infinite;
}

/* Content Layout */
.server-settings-content {
  display: flex;
  flex: 1;
  overflow: hidden;
}

.server-settings-sidebar {
  width: 240px;
  background-color: var(--background-secondary);
  border-right: 1px solid var(--background-quaternary);
  padding: 24px 0;
  overflow-y: auto;
  transition: transform 0.3s ease;
}

.settings-nav {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.nav-section {
  display: flex;
  flex-direction: column;
}

.nav-section-title {
  margin: 0 0 4px;
  padding: 0 24px;
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-bold);
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.nav-item {
  display: flex;
  align-items: center;
  padding: 12px 24px;
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: 14px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: all 0.15s ease;
  border-left: 3px solid transparent;
  min-height: 44px; /* Better touch target */
}

.nav-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.report-count-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-left: 8px;
  min-width: 18px;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--radius-full);
  background: var(--error-fill);
  color: var(--text-on-primary);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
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
  background-color: var(--background-quaternary);
  color: var(--text-primary);
  border-left-color: var(--harmony-primary);
}

.server-settings-main {
  flex: 1;
  overflow-y: auto;
  padding: 24px;
}

.settings-container {
  max-width: 740px;
  margin: 0 auto;
}

/* Mobile Save Actions */
.mobile-save-actions {
  margin-bottom: 24px;
  padding: 16px;
  background-color: var(--background-secondary);
  border-radius: 8px;
  border: 1px solid var(--background-quaternary);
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

/* Animations */
@keyframes spin {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}

/* Mobile Styles */
@media (max-width: 768px) {
  .mobile-nav {
    display: flex;
  }

  .server-settings-header {
    display: none;
  }
  

  /* Below the mobile nav, which BaseLayout insets by the top safe area. */
  .server-settings-sidebar {
    position: fixed;
    top: calc(60px + env(safe-area-inset-top, 0px));
    bottom: 0;
    left: 0;
    width: 280px;
    padding-bottom: env(safe-area-inset-bottom, 0px);
    z-index: 1000;
    box-shadow: 2px 0 8px rgba(0, 0, 0, 0.3);
  }

  .server-settings-sidebar.mobile-hidden {
    transform: translateX(-100%);
    box-shadow: none;
  }
  
  .server-settings-main {
    padding: 16px;
  }

  /* Improve touch targets on mobile */
  .nav-item {
    padding: 16px 24px;
    min-height: 48px;
    font-size: 15px;
  }

  .mobile-title {
    font-size: 16px;
  }

  .settings-container {
    max-width: none;
  }
}

/* Extra small screens */
@media (max-width: 480px) {
  .server-settings-sidebar {
    width: calc(100 * var(--app-vw));
  }
  
  .server-settings-main {
    padding: 12px;
  }

  .mobile-title {
    font-size: 15px;
  }
}

/* Transitions and animations */
@media (prefers-reduced-motion: no-preference) {
  .server-settings-sidebar {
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
</style>