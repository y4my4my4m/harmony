<template>
  <Teleport :to="portalTarget">
    <div v-if="show" class="modal-overlay" @click="$emit('close')">
      <div
        ref="dialogEl"
        class="modal-container"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        tabindex="-1"
        @click.stop
      >
        <div class="modal-header" :class="{ 'ban-header': mode === 'ban' }">
          <h2 :id="titleId" class="modal-title">{{ mode === 'ban' ? t('a11y.moderation.banMember') : t('a11y.moderation.kickMember') }}</h2>
          <button type="button" class="modal-close" :aria-label="t('common.close')" :title="t('common.close')" @click="$emit('close')">
            <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="currentColor" d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/>
            </svg>
          </button>
        </div>

        <div class="modal-body">
          <!-- Member selector (when no user pre-selected) -->
          <div v-if="needsMemberSelect && !selectedMember" class="form-group">
            <label :for="`${uid}-member-search`">{{ t('moderation.kickBan.member') }}</label>
            <div class="member-search-wrapper">
              <input
                :id="`${uid}-member-search`"
                ref="memberSearchInput"
                v-model="memberSearch"
                type="text"
                class="form-input"
                role="combobox"
                aria-autocomplete="list"
                :aria-expanded="listOpen ? 'true' : 'false'"
                :aria-controls="`${uid}-member-list`"
                :aria-activedescendant="listOpen && activeIndex >= 0 ? `${uid}-member-${activeIndex}` : undefined"
                :placeholder="t('moderation.kickBan.searchPlaceholder')"
                autocomplete="off"
                data-testid="kickban-member-search"
                @focus="showDropdown = true"
                @blur="showDropdown = false"
                @input="onMemberSearchInput"
                @keydown="onMemberSearchKeydown"
              />
              <ul
                v-show="listOpen"
                :id="`${uid}-member-list`"
                class="member-list"
                role="listbox"
                :aria-label="t('moderation.kickBan.member')"
                @mousedown.prevent
              >
                <li
                  v-for="(m, index) in filteredMembers"
                  :id="`${uid}-member-${index}`"
                  :key="m.id"
                  class="member-option"
                  :class="{ selected: index === activeIndex }"
                  role="option"
                  :aria-selected="index === activeIndex ? 'true' : 'false'"
                  @click="selectMember(m)"
                >
                  <Avatar :src="m.avatar_url" size="xs" />
                  <span><DisplayName :user-id="m.id" :fallback="m.display_name || m.username" /></span>
                  <span class="member-option-username">@{{ m.username }}</span>
                </li>
              </ul>
              <div v-if="showDropdown && memberSearch && filteredMembers.length === 0" class="member-list member-list-empty">
                <span>{{ t('moderation.kickBan.noMembers') }}</span>
              </div>
            </div>
          </div>

          <!-- User preview (when user is known) -->
          <div v-if="targetUser" class="user-preview">
            <Avatar
              :src="targetUser.avatar_url"
              size="sm"
            />
            <div class="user-info">
              <span class="user-display-name"><DisplayName :user-id="targetUser.id" :fallback="targetDisplayName" /></span>
              <span class="user-username">@{{ targetUser.username }}</span>
            </div>
            <button
              v-if="needsMemberSelect"
              type="button"
              class="clear-member-btn"
              :aria-label="t('moderation.kickBan.changeMember', { name: targetDisplayName })"
              :title="t('moderation.kickBan.changeMember', { name: targetDisplayName })"
              @click="clearSelectedMember"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/>
              </svg>
            </button>
          </div>

          <div v-if="mode === 'ban' && targetUser" :id="`${uid}-ban-warning`" class="warning-banner">
            {{ t('moderation.kickBan.banWarning') }}
          </div>

          <div class="form-group">
            <label :for="`${uid}-reason`">{{ t('moderation.reason') }}</label>
            <textarea
              :id="`${uid}-reason`"
              ref="reasonInput"
              v-model="reason"
              class="form-textarea"
              :placeholder="mode === 'ban' ? t('moderation.kickBan.reasonPlaceholderBan') : t('moderation.kickBan.reasonPlaceholderKick')"
              maxlength="512"
              rows="2"
            />
          </div>

          <div class="form-group">
            <label :for="`${uid}-delete-messages`">{{ t('moderation.kickBan.deleteMessages') }}</label>
            <select :id="`${uid}-delete-messages`" v-model="deleteSeconds" class="form-select">
              <option v-for="opt in deleteOptions" :key="opt.value" :value="opt.value">
                {{ t(DELETE_OPTION_KEYS[opt.value]) }}
              </option>
            </select>
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn-cancel" @click="$emit('close')" :disabled="isLoading">{{ t('common.cancel') }}</button>
          <button
            type="button"
            class="btn-confirm"
            :class="{ 'btn-ban': mode === 'ban' }"
            :aria-describedby="mode === 'ban' && targetUser ? `${uid}-ban-warning` : undefined"
            :aria-busy="isLoading || undefined"
            @click="confirm"
            :disabled="isLoading || !targetUser"
          >
            <span v-if="isLoading" class="loading-spinner" aria-hidden="true"></span>
            <span :class="{ 'sr-only': isLoading }">{{ mode === 'ban' ? t('a11y.moderation.ban') : t('a11y.moderation.kick') }}</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onUnmounted, useId } from 'vue'
import { moderationService, DELETE_MESSAGE_OPTIONS, type DeleteMessageDuration } from '@/services/ModerationService'
import { userDataService } from '@/services/userDataService'
import { getUserIdsForServer, getProfiles } from '@/services/usersService'
import { memberDirectory } from '@/services/memberDirectory'
import { useProfileStore } from '@/stores/useProfile'
import Avatar from '@/components/common/Avatar.vue'
import DisplayName from '@/components/DisplayName.vue'
import { useT } from '@/composables/useT'
import { useDialog } from '@/composables/useDialog'
import { useAnnouncer } from '@/composables/useAnnouncer'
import { usePortalTarget } from '@/composables/usePortalTarget'

const portalTarget = usePortalTarget()

interface MemberInfo {
  id: string
  username: string
  display_name?: string | null
  avatar_url?: string | null
}

const props = defineProps<{
  show: boolean
  mode: 'kick' | 'ban'
  user: MemberInfo
  serverId: string
}>()

const emit = defineEmits<{
  close: []
  done: [result: { success: boolean; messagesDeleted?: number }]
}>()

const DELETE_OPTION_KEYS: Record<DeleteMessageDuration, string> = {
  0: 'moderation.kickBan.deleteOptions.none',
  3600: 'moderation.kickBan.deleteOptions.hour',
  86400: 'moderation.kickBan.deleteOptions.day',
  604800: 'moderation.kickBan.deleteOptions.week',
}

const { t } = useT()
const { polite } = useAnnouncer()
const uid = `kbm-${useId()}`
const dialogEl = ref<HTMLElement | null>(null)
const { titleId } = useDialog({ open: () => props.show, element: dialogEl, onClose: () => emit('close') })

const profileStore = useProfileStore()
const reason = ref('')
const deleteSeconds = ref<DeleteMessageDuration>(0)
const isLoading = ref(false)
const deleteOptions = DELETE_MESSAGE_OPTIONS

const memberSearch = ref('')
const memberSearchInput = ref<HTMLInputElement | null>(null)
const selectedMember = ref<MemberInfo | null>(null)
const serverMembers = ref<MemberInfo[]>([])
const showDropdown = ref(false)
const activeIndex = ref(-1)
const reasonInput = ref<HTMLTextAreaElement | null>(null)

const needsMemberSelect = computed(() => !props.user.id)

const targetUser = computed<MemberInfo | null>(() => {
  if (props.user.id) return props.user;
  return selectedMember.value;
})

const targetDisplayName = computed(() => targetUser.value?.display_name || targetUser.value?.username || '')

// Member ids are profile ids (get_current_profile_id()), which need not equal the auth user id.
const currentUserId = computed(() => profileStore.profile?.id || '')

// A server whose member list is windowed holds only the members near the sidebar's viewport:
// the instance searches the rest.
const searchesInstance = computed(() =>
  memberDirectory.serverId === props.serverId && memberDirectory.mode === 'windowed')
const foundMembers = ref<{ query: string; members: MemberInfo[] } | null>(null)
let memberSearchTimer: ReturnType<typeof setTimeout> | null = null
let memberSearchSeq = 0

watch(memberSearch, (text) => {
  if (memberSearchTimer) clearTimeout(memberSearchTimer)
  memberSearchTimer = null
  const query = text.trim()
  const seq = ++memberSearchSeq
  if (!query || !searchesInstance.value) {
    foundMembers.value = null
    return
  }
  memberSearchTimer = setTimeout(async () => {
    memberSearchTimer = null
    const found = await memberDirectory.searchMembers(props.serverId, query, 10).catch(() => null)
    if (seq !== memberSearchSeq || !found) return
    foundMembers.value = {
      query,
      members: found.map(m => ({ id: m.id, username: m.username ?? '', display_name: m.display_name, avatar_url: m.avatar_url })),
    }
  }, 150)
})
onUnmounted(() => { if (memberSearchTimer) clearTimeout(memberSearchTimer) })

const filteredMembers = computed(() => {
  const q = memberSearch.value.toLowerCase();
  const found = foundMembers.value
  if (found && found.query === memberSearch.value.trim()) {
    return found.members.filter(m => m.id !== currentUserId.value).slice(0, 10)
  }
  const members = serverMembers.value.filter(m => m.id !== currentUserId.value);
  if (!q) return members.slice(0, 10);
  return members
    .filter(m => m.username?.toLowerCase().includes(q) || m.display_name?.toLowerCase().includes(q))
    .slice(0, 10);
})

const listOpen = computed(() => showDropdown.value && filteredMembers.value.length > 0)

function selectMember(m: MemberInfo) {
  selectedMember.value = m;
  showDropdown.value = false;
  memberSearch.value = '';
  activeIndex.value = -1;
  polite(t('moderation.kickBan.memberSelected', { name: m.display_name || m.username }));
  nextTick(() => reasonInput.value?.focus());
}

function onMemberSearchInput() {
  showDropdown.value = true;
  activeIndex.value = -1;
}

function moveActive(index: number) {
  activeIndex.value = index;
  nextTick(() => document.getElementById(`${uid}-member-${index}`)?.scrollIntoView?.({ block: 'nearest' }));
}

// WAI-ARIA APG combobox: list autocomplete, focus stays on the input,
// aria-activedescendant names the highlighted option.
function onMemberSearchKeydown(event: KeyboardEvent) {
  const count = filteredMembers.value.length;
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault();
      showDropdown.value = true;
      if (count > 0) moveActive(activeIndex.value < count - 1 ? activeIndex.value + 1 : 0);
      break;
    case 'ArrowUp':
      event.preventDefault();
      showDropdown.value = true;
      if (count > 0) moveActive(activeIndex.value > 0 ? activeIndex.value - 1 : count - 1);
      break;
    case 'Enter':
      if (listOpen.value && activeIndex.value >= 0) {
        event.preventDefault();
        selectMember(filteredMembers.value[activeIndex.value]);
      }
      break;
    case 'Escape':
      if (listOpen.value || activeIndex.value >= 0) {
        event.preventDefault();
        showDropdown.value = false;
        activeIndex.value = -1;
      }
      break;
  }
}

watch(
  () => showDropdown.value && !!memberSearch.value && filteredMembers.value.length === 0,
  (empty) => { if (empty) polite(t('moderation.kickBan.noMembers')) },
)

function clearSelectedMember() {
  selectedMember.value = null;
  memberSearch.value = '';
  nextTick(() => {
    showDropdown.value = true;
    memberSearchInput.value?.focus();
  });
}

async function loadServerMembers(serverId: string): Promise<MemberInfo[]> {
  // Try cached context first
  const contextUsers = userDataService.getUsersInContext(serverId);
  if (contextUsers.length > 0) {
    return contextUsers.map(u => ({
      id: u.id,
      username: u.username,
      display_name: u.displayName,
      avatar_url: u.avatarUrl
    }));
  }
  // No member list open for this server: every member, ids in pages, profiles in chunks.
  const userIds = await getUserIdsForServer(serverId);
  if (userIds.length === 0) return [];
  const profiles = await getProfiles(userIds);
  return profiles.map(p => ({
    id: p.id,
    username: p.username,
    display_name: p.display_name,
    avatar_url: p.avatar_url
  }));
}

// The picker's members and searches belong to one opening for one server. Closing the dialog or
// changing the server drops them and any answer still in flight.
let memberLoadSeq = 0
function resetMemberPicker() {
  memberLoadSeq++;
  memberSearchSeq++;
  if (memberSearchTimer) clearTimeout(memberSearchTimer);
  memberSearchTimer = null;
  serverMembers.value = [];
  memberSearch.value = '';
  foundMembers.value = null;
  selectedMember.value = null;
  showDropdown.value = false;
  activeIndex.value = -1;
}

watch(() => [props.show, props.serverId] as const, async ([visible, serverId], previous) => {
  if (previous) resetMemberPicker();
  if (!visible) {
    reason.value = '';
    deleteSeconds.value = 0;
    return;
  }
  if (!needsMemberSelect.value) return;
  const load = ++memberLoadSeq;
  const members = await loadServerMembers(serverId).catch((): MemberInfo[] => []);
  if (load !== memberLoadSeq) return;
  serverMembers.value = members;
  nextTick(() => {
    showDropdown.value = true;
    memberSearchInput.value?.focus();
  });
}, { immediate: true })

async function confirm() {
  if (!targetUser.value) return;
  isLoading.value = true
  try {
    const action = props.mode === 'ban' ? moderationService.banMember : moderationService.kickMember
    const result = await action(props.serverId, targetUser.value.id, reason.value || undefined, deleteSeconds.value)
    emit('done', result)
  } finally {
    isLoading.value = false
    reason.value = ''
    deleteSeconds.value = 0
    selectedMember.value = null
  }
}
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  padding: 16px;
}

.modal-container {
  background: var(--bg-secondary);
  border-radius: var(--radius-md);
  width: 100%;
  max-width: 440px;
  max-height: calc(90 * var(--app-vh));
  overflow-y: auto;
  box-shadow: var(--shadow-modal);
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 16px 0;
}

.modal-title {
  font-size: 1.15rem;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

.modal-close {
  background: none;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 4px;
  border-radius: 4px;
  display: flex;
}
.modal-close:hover {
  color: var(--text-primary);
}

.modal-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.user-preview {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  background: var(--bg-tertiary);
  border-radius: 8px;
}


.user-info {
  display: flex;
  flex-direction: column;
}

.user-display-name {
  font-weight: 600;
  color: var(--text-primary);
  font-size: 0.95rem;
}

.user-username {
  color: var(--text-muted);
  font-size: 0.8rem;
}

.warning-banner {
  padding: 10px 12px;
  background: color-mix(in srgb, var(--error) 15%, transparent);
  border-left: 3px solid var(--error);
  border-radius: var(--radius-sm);
  color: var(--text-primary);
  font-size: 0.85rem;
  line-height: 1.4;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.form-group label {
  font-size: 0.75rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.02em;
  color: var(--text-secondary);
}

.form-textarea,
.form-select {
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: 4px;
  padding: 10px;
  color: var(--text-primary);
  font-size: 0.9rem;
  resize: none;
  font-family: inherit;
}
.form-textarea:focus,
.form-select:focus {
  outline: none;
  border-color: var(--accent-color, var(--harmony-primary));
}

.form-select {
  cursor: pointer;
  appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%23949ba4' d='M6 8.825a.5.5 0 0 1-.354-.146l-4-4a.5.5 0 0 1 .708-.708L6 7.617l3.646-3.646a.5.5 0 0 1 .708.708l-4 4A.5.5 0 0 1 6 8.825z'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 10px center;
  padding-right: 30px;
}

.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 0 16px 16px;
}

.btn-cancel,
.btn-confirm {
  padding: 8px 20px;
  border-radius: 4px;
  font-size: 0.875rem;
  font-weight: 500;
  border: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
}

.btn-cancel {
  background: transparent;
  color: var(--text-secondary);
}
.btn-cancel:hover:not(:disabled) {
  text-decoration: underline;
}

.btn-confirm {
  background: var(--accent-color, var(--harmony-primary));
  color: var(--text-on-primary);
}
.btn-confirm:hover:not(:disabled) {
  background: var(--accent-hover, var(--harmony-primary-hover));
}
.btn-confirm.btn-ban {
  background: var(--error);
}
.btn-confirm.btn-ban:hover:not(:disabled) {
  background: var(--error-hover);
}

.btn-confirm:disabled,
.btn-cancel:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.loading-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255, 255, 255, 0.3);
  border-top-color: var(--text-primary);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.form-input {
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: 4px;
  padding: 10px;
  color: var(--text-primary);
  font-size: 0.9rem;
  font-family: inherit;
  width: 100%;
  box-sizing: border-box;
}
.form-input:focus {
  outline: none;
  border-color: var(--accent-color, var(--harmony-primary));
}

.member-search-wrapper {
  position: relative;
}

.member-list {
  list-style: none;
  padding: 0;
  position: absolute;
  left: 0;
  right: 0;
  max-height: 180px;
  overflow-y: auto;
  margin-top: 4px;
  border-radius: 4px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  z-index: 10;
  box-shadow: var(--shadow-medium);
}

.member-list-empty {
  padding: 12px;
  color: var(--text-muted);
  font-size: 0.85rem;
  text-align: center;
}

.member-option {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  cursor: pointer;
  font-size: 0.85rem;
  color: var(--text-primary);
}
.member-option:hover {
  background: var(--background-modifier-hover);
}
.member-option.selected {
  background: color-mix(in srgb, var(--harmony-primary) 20%, transparent);
}


.member-option-username {
  color: var(--text-muted);
  font-size: 0.78rem;
  margin-left: auto;
}

.clear-member-btn {
  background: none;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 4px;
  border-radius: 4px;
  display: flex;
  margin-left: auto;
  flex-shrink: 0;
}
.clear-member-btn:hover {
  color: var(--text-primary);
  background: var(--background-modifier-hover);
}

@media (max-width: 480px) {
  .modal-container {
    max-width: 100%;
  }
  .modal-footer {
    flex-direction: column-reverse;
  }
  .btn-cancel,
  .btn-confirm {
    width: 100%;
    justify-content: center;
  }
}
</style>
