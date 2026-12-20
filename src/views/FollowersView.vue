<template>
  <div class="followers-view" ref="scrollContainerRef">
    <!-- The tab bar is the page's visible header: each tab names its list and count. The h1 and
         the count sentence stay for screen readers' heading and page navigation. -->
    <header class="view-header">
      <h1 class="sr-only">{{ viewTitle }}</h1>
      <p class="sr-only">{{ viewSubtitle }}</p>

      <!-- WAI-ARIA tabs, manual activation. -->
      <div
        class="view-toggle"
        role="tablist"
        :aria-label="viewTitle"
        @keydown="tablistKeydown"
      >
        <button
          v-for="tab in tabs"
          :id="`follow-tab-${tab.id}`"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="currentView === tab.id"
          aria-controls="follow-tabpanel"
          :tabindex="currentView === tab.id ? 0 : -1"
          :data-testid="`follow-tab-${tab.id}`"
          @click="currentView = tab.id"
          :class="['toggle-btn', { active: currentView === tab.id }]"
        >
          <Icon :name="tab.icon" :size="16" class="toggle-icon" />
          <span class="toggle-label">{{ tab.label }}</span>
          <span class="count" :class="{ 'count-pending': tab.id === 'requests' && requestsCount > 0 }">{{ tab.count }}</span>
        </button>
      </div>
    </header>

    <div
      id="follow-tabpanel"
      class="followers-content"
      role="tabpanel"
      :aria-labelledby="`follow-tab-${currentView}`"
      :aria-busy="isLoading ? 'true' : 'false'"
    >
      <div v-if="isLoading && users.length === 0" class="loading-state" role="status">
        <LoadingSpinner :size="32" />
        <p>{{ t('common.loading') }}</p>
      </div>

      <EmptyState
        v-else-if="users.length === 0"
        :icon="currentView === 'followers' ? 'users' : currentView === 'requests' ? 'user-plus' : 'user-check'"
        :title="t(`empty.${currentView}.title`)"
        :description="t(`empty.${currentView}.description`)"
      >
        <template v-if="currentView === 'following'" #actions>
          <router-link to="/social/public" class="list-empty__button">
            <Icon name="globe" :size="16" />
            {{ t('empty.following.action') }}
          </router-link>
        </template>
      </EmptyState>

      <!-- Virtualized list -->
      <div v-else class="users-list">
        <div class="users-container" :style="{ height: `${usersTotalSize}px`, position: 'relative' }">
          <div
            v-for="virtualRow in usersVirtualRows"
            :key="users[virtualRow.index].id"
            :data-index="virtualRow.index"
            :ref="usersMeasureElement"
            class="virtual-user-row"
            :style="{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualRow.start}px)`
            }"
          >
            <div class="user-item">
              <UserCard
                show-banner
                :user="users[virtualRow.index]"
                :show-follow-btn="currentView !== 'requests' && users[virtualRow.index].id !== currentUserId"
                :show-more-actions="currentView !== 'requests'"
                @follow="handleFollow"
                @unfollow="handleUnfollow"
                @user-click="handleUserClick"
              />
              <div v-if="currentView === 'requests'" class="request-actions">
                <button
                  type="button"
                  class="request-btn accept"
                  data-testid="follow-request-accept"
                  :aria-label="t('today.social.acceptLabel', { name: personName(users[virtualRow.index]) })"
                  :disabled="processingRequests.has(users[virtualRow.index].id)"
                  @click="handleAcceptRequest(users[virtualRow.index])"
                >
                  <Icon name="check" />
                  {{ t('today.social.accept') }}
                </button>
                <button
                  type="button"
                  class="request-btn reject"
                  data-testid="follow-request-reject"
                  :aria-label="t('today.social.declineLabel', { name: personName(users[virtualRow.index]) })"
                  :disabled="processingRequests.has(users[virtualRow.index].id)"
                  @click="handleRejectRequest(users[virtualRow.index])"
                >
                  <Icon name="x" />
                  {{ t('today.social.decline') }}
                </button>
              </div>
              <div v-else-if="currentView === 'followers' && isOwnProfile" class="request-actions">
                <button
                  type="button"
                  class="request-btn reject"
                  data-testid="remove-follower-btn"
                  :aria-label="t('activitypub.followA11y.removeFollowerNamed', { name: personName(users[virtualRow.index]) })"
                  :disabled="processingRequests.has(users[virtualRow.index].id)"
                  @click="handleRemoveFollower(users[virtualRow.index])"
                >
                  <Icon name="user-x" />
                  {{ t('activitypub.removeFollower') }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Infinite scroll sentinel + fallback -->
        <div v-if="hasMore" ref="sentinelRef" class="load-more-section">
          <div v-if="isLoading" class="loading-more" role="status">
            <Icon name="loader" class="spinning" />
            <span>{{ t('common.loading') }}</span>
          </div>
          <button 
            v-else
            type="button"
            @click="loadMore"
            class="load-more-btn"
          >
            {{ t('activitypub.loadMore') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { debug } from '@/utils/debug'
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { useActivityPubStore } from '@/stores/useActivityPub';
import { useAuthStore } from '@/stores/auth';
import { useToast } from 'vue-toastification';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { activityPubService } from '@/services/activityPubService';
import { interactionService } from '@/services/InteractionService';
import { supabase } from '@/supabase';
import type { FederatedUser } from '@/types';

const { t } = useI18n();

import UserCard from '@/components/activitypub/UserCard.vue';
import Icon from '@/components/common/Icon.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import { tablistKeydown } from '@/utils/tablistKeydown';
import { plainDisplayName } from '@/utils/plainDisplayName';
import { useAnnouncer } from '@/composables/useAnnouncer';

const activityPubStore = useActivityPubStore();
const authStore = useAuthStore();
const router = useRouter();
const toast = useToast();
const { confirm } = useConfirmDialog();

interface Props {
  userId?: string;
  view?: 'followers' | 'following' | 'requests';
  userProfile?: any; // Optional: if provided, use its counts instead of querying
}

const props = withDefaults(defineProps<Props>(), {
  userId: undefined,
  view: 'followers',
  userProfile: undefined
});

const currentView = ref<'followers' | 'following' | 'requests'>(props.view);
const users = ref<FederatedUser[]>([]);
const isLoading = ref(false);
const hasMore = ref(true);
const followersCount = ref(0);
const followingCount = ref(0);
const requestsCount = ref(0);
const processingRequests = ref(new Set<string>());
const scrollContainerRef = ref<HTMLDivElement | null>(null);
const sentinelRef = ref<HTMLDivElement | null>(null);

const usersVirtualizer = useVirtualizer<HTMLDivElement, Element>(
  computed(() => ({
    count: users.value.length,
    getScrollElement: () => scrollContainerRef.value,
    estimateSize: () => 100,
    // Measurements follow the person, not the index, as the list pages and shrinks.
    getItemKey: (index: number) => users.value[index]?.id ?? index,
    overscan: 5,
  })) as any
);

const usersVirtualRows = computed(() => usersVirtualizer.value.getVirtualItems());
const usersTotalSize = computed(() => usersVirtualizer.value.getTotalSize());

// A row's ref fires before it is attached and the list renders before the scroll element
// exists, so the virtualizer measures nothing then; rows are re-measured on every resize,
// as PostsContainer does.
const rowResizeObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver((entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        if (el.isConnected && el.dataset.index !== undefined) usersVirtualizer.value.measureElement(el);
      }
    })
  : null;
const observedRows = new WeakSet<HTMLElement>();

const usersMeasureElement = (el: any) => {
  if (!el || !(el instanceof HTMLElement)) return;
  usersVirtualizer.value.measureElement(el);
  if (rowResizeObserver && !observedRows.has(el)) {
    rowResizeObserver.observe(el);
    observedRows.add(el);
  }
};

let scrollObserver: IntersectionObserver | null = null;

const setupScrollObserver = () => {
  if (scrollObserver) scrollObserver.disconnect();
  if (!sentinelRef.value) return;
  scrollObserver = new IntersectionObserver(
    (entries) => {
      if (entries[0]?.isIntersecting && hasMore.value && !isLoading.value) {
        loadMore();
      }
    },
    { root: scrollContainerRef.value as unknown as Element | null, rootMargin: '200px' }
  );
  scrollObserver.observe(sentinelRef.value as unknown as Element);
};

watch([hasMore, sentinelRef], () => setupScrollObserver());

const currentUserId = computed(() => authStore.session?.user?.id);

const targetUserId = computed(() => {
  return props.userId || currentUserId.value;
});

const isOwnProfile = computed(() => targetUserId.value === currentUserId.value);

const viewTitle = computed(() => {
  if (currentView.value === 'requests') return t('a11y.title.followRequests');
  return currentView.value === 'followers' ? t('activitypub.followers') : t('activitypub.following');
});

const viewSubtitle = computed(() => {
  if (currentView.value === 'requests') {
    const count = requestsCount.value;
    return t('activitypub.followA11y.requestsSubtitle', { count }, count);
  }
  const count = currentView.value === 'followers' ? followersCount.value : followingCount.value;
  return currentView.value === 'followers'
    ? t('activitypub.followA11y.followersSubtitle', { count }, count)
    : t('activitypub.followA11y.followingSubtitle', { count }, count);
});

const tabs = computed(() => [
  { id: 'followers' as const, label: t('activitypub.followers'), icon: 'users', count: followersCount.value },
  { id: 'following' as const, label: t('activitypub.following'), icon: 'user-check', count: followingCount.value },
  ...(isOwnProfile.value
    ? [{ id: 'requests' as const, label: t('activitypub.followA11y.requests'), icon: 'user-plus', count: requestsCount.value }]
    : []),
]);

const personName = (user: FederatedUser) => plainDisplayName(user.display_name, user.username);
const { polite } = useAnnouncer();

// A refresh supersedes every load before it; a page lands only while its load is the newest.
let usersLoadSeq = 0;

const loadUsers = async (refresh = false) => {
  const userId = targetUserId.value;
  if (!userId || (isLoading.value && !refresh)) return;

  const seq = refresh ? ++usersLoadSeq : usersLoadSeq;
  const view = currentView.value;
  isLoading.value = true;
  try {
    const PAGE_SIZE = 20;
    const options = {
      limit: PAGE_SIZE,
      offset: refresh ? 0 : users.value.length,
    };

    let result;
    if (view === 'followers') {
      result = await activityPubService.getFollowers(userId, options);
    } else if (view === 'requests') {
      result = await activityPubService.getFollowRequests(userId, options);
    } else {
      result = await activityPubService.getFollowing(userId, options);
    }
    if (seq !== usersLoadSeq) return;

    if (refresh) {
      users.value = result;
    } else {
      users.value.push(...result);
    }
    
    hasMore.value = result.length === PAGE_SIZE;
  } catch (error) {
    if (seq !== usersLoadSeq) return;
    debug.error(`Failed to load ${view}:`, error);
    toast.error(t('activitypub.followA11y.loadFailed'));
  } finally {
    if (seq === usersLoadSeq) isLoading.value = false;
  }
};

const loadRequestsCount = async () => {
  const userId = targetUserId.value;
  if (!isOwnProfile.value || !userId) return;

  try {
    const count = await activityPubService.getFollowRequestsCount(userId);
    if (targetUserId.value === userId) requestsCount.value = count;
  } catch (error) {
    debug.error('Failed to load follow requests count:', error);
  }
};

const loadCounts = async () => {
  const userId = targetUserId.value;
  if (!userId) return;

  loadRequestsCount();

  try {
    // Prop-supplied counts avoid the query.
    if (props.userProfile && props.userProfile.followers_count !== undefined) {
      followersCount.value = props.userProfile.followers_count || 0;
      followingCount.value = props.userProfile.following_count || 0;
      return;
    }
    
    // Count-only query; indexed lookup.
    const { data: userProfile, error } = await supabase
      .from('profiles')
      .select('followers_count, following_count')
      .eq('id', userId)
      .single();
    if (targetUserId.value !== userId) return;
    
    if (error) {
      debug.error('Failed to load counts:', error);
      return;
    }
    
    followersCount.value = userProfile.followers_count || 0;
    followingCount.value = userProfile.following_count || 0;
  } catch (error) {
    debug.error('Failed to load counts:', error);
  }
};

const loadMore = () => {
  if (hasMore.value && !isLoading.value) {
    loadUsers(false);
  }
};

const handleFollow = (_userId: string) => {
  // UserCard performs the follow via toggleFollow; only the count updates here.
  followingCount.value++;
};

const handleUnfollow = (userId: string) => {
  // UserCard performs the unfollow via toggleFollow; count and list update here.
  followingCount.value--;
  
  if (currentView.value === 'following') {
    users.value = users.value.filter(u => u.id !== userId);
  }
};

const handleAcceptRequest = async (user: FederatedUser) => {
  if (processingRequests.value.has(user.id)) return;
  processingRequests.value.add(user.id);
  try {
    await interactionService.acceptFollowRequest(user.id);
    users.value = users.value.filter(u => u.id !== user.id);
    requestsCount.value = Math.max(0, requestsCount.value - 1);
    followersCount.value++;
    toast.success(t('activitypub.followA11y.accepted', { name: personName(user) }));
    focusAfterRequest();
  } catch (error) {
    debug.error('Failed to accept follow request:', error);
    toast.error(t('activitypub.followA11y.acceptFailed'));
  } finally {
    processingRequests.value.delete(user.id);
  }
};

const handleRejectRequest = async (user: FederatedUser) => {
  if (processingRequests.value.has(user.id)) return;
  processingRequests.value.add(user.id);
  try {
    await interactionService.rejectFollowRequest(user.id);
    users.value = users.value.filter(u => u.id !== user.id);
    requestsCount.value = Math.max(0, requestsCount.value - 1);
    toast.success(t('activitypub.followA11y.rejected', { name: personName(user) }));
    focusAfterRequest();
  } catch (error) {
    debug.error('Failed to reject follow request:', error);
    toast.error(t('activitypub.followA11y.rejectFailed'));
  } finally {
    processingRequests.value.delete(user.id);
  }
};

// The answered row unmounts with the button that held focus; focus moves to the
// next request's Accept, else to the Requests tab.
const focusAfterRequest = () => {
  void nextTick(() => {
    const next = scrollContainerRef.value?.querySelector<HTMLElement>('[data-testid="follow-request-accept"]:not([disabled])');
    const fallback = scrollContainerRef.value?.querySelector<HTMLElement>('#follow-tab-requests');
    (next ?? fallback)?.focus();
    if (!next) polite(t('empty.requests.title'));
  });
};

// A remote follower is sent a Reject by the database, so its server stops delivering.
const handleRemoveFollower = async (user: FederatedUser) => {
  if (processingRequests.value.has(user.id)) return;
  const name = user.display_name || user.username;
  const confirmed = await confirm({
    title: t('activitypub.removeFollower'),
    message: t('activitypub.removeFollowerConfirm', { name }),
    confirmButtonText: t('activitypub.removeFollower'),
    dangerAction: true,
  });
  if (!confirmed) return;

  processingRequests.value.add(user.id);
  try {
    await interactionService.removeFollower(user.id);
    users.value = users.value.filter(u => u.id !== user.id);
    followersCount.value = Math.max(0, followersCount.value - 1);
    toast.success(t('activitypub.followerRemoved', { name }));
  } catch (error) {
    debug.error('Failed to remove follower:', error);
    toast.error(t('activitypub.removeFollowerFailed'));
  } finally {
    processingRequests.value.delete(user.id);
  }
};

const handleUserClick = (user: FederatedUser) => {
  let handle = user.handle
  if (!handle) {
    handle = user.is_local === false && user.domain
      ? `${user.username}@${user.domain}`
      : user.username
  }
  handle = handle.replace(/^@/, '')
  router.push({ name: 'UserProfile', params: { handle } });
};

watch(currentView, () => {
  users.value = [];
  hasMore.value = true;
  loadUsers(true);
});

watch(() => props.userId, () => {
  users.value = [];
  hasMore.value = true;
  loadCounts();
  loadUsers(true);
});

watch(() => props.view, (newView) => {
  currentView.value = newView;
});

onMounted(async () => {
  if (activityPubStore.followedUsers.size === 0 && authStore.session?.user) {
    await activityPubStore.loadFollowedUsers();
  }
  
  loadCounts();
  loadUsers(true);
  setupScrollObserver();
});

onUnmounted(() => {
  rowResizeObserver?.disconnect();
  if (scrollObserver) {
    scrollObserver.disconnect();
    scrollObserver = null;
  }
});
</script>

<style scoped>
.followers-view {
  max-width: 600px;
  margin: 0 auto;
  padding: 20px;
  height: 100%;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.view-header {
  position: sticky;
  top: -20px;
  z-index: 2;
  margin: -20px -20px 16px;
  padding: 20px 20px 0;
  background: var(--background-primary);
  border-bottom: 1px solid var(--border-color);
  container-type: inline-size;
}

/* Underline tabs, one per list, filling the column. */
.view-toggle {
  display: flex;
  gap: 4px;
}

.toggle-btn {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 12px 8px 14px;
  background: none;
  border: none;
  border-radius: var(--radius-base) var(--radius-base) 0 0;
  color: var(--text-secondary);
  cursor: pointer;
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
  transition: color 0.15s ease, background-color 0.15s ease;
}

.toggle-btn:hover {
  background: var(--background-modifier-hover);
  color: var(--text-primary);
}

.toggle-btn.active {
  color: var(--text-primary);
  font-weight: var(--font-weight-semibold);
}

.toggle-btn.active::after {
  content: '';
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: -1px;
  height: 3px;
  border-radius: 3px 3px 0 0;
  background: var(--harmony-primary);
}

.toggle-btn:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: -2px;
}

.toggle-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.count {
  color: var(--text-muted);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  font-variant-numeric: tabular-nums;
}

.toggle-btn.active .count {
  color: var(--text-secondary);
}

/* Pending requests: a filled badge, the one count that asks for action. */
.count-pending,
.toggle-btn.active .count-pending {
  min-width: 20px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
  text-align: center;
}

.request-actions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border-color);
}

.request-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex: 1;
  padding: 8px 16px;
  border: none;
  border-radius: var(--radius-base);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
  transition: all 0.2s ease;
}

.request-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.request-btn.accept {
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

.request-btn.accept:hover:not(:disabled) {
  background: var(--harmony-primary-fill-hover);
}

.request-btn.reject {
  background: var(--background-tertiary);
  color: var(--text-secondary);
  border: 1px solid var(--border-color);
}

.request-btn.reject:hover:not(:disabled) {
  background: var(--background-modifier-hover);
  color: var(--text-primary);
}

.loading-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 24px;
  text-align: center;
  color: var(--text-secondary);
}

.users-container {
  width: 100%;
}

.virtual-user-row {
  padding: 8px 0;
}

.user-item {
  background: var(--background-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  padding: 16px;
  transition: all 0.2s ease;
}

.user-item:hover {
  background: var(--background-modifier-hover);
  border-color: var(--border-hover);
}

.load-more-section {
  display: flex;
  justify-content: center;
  padding: 24px;
}

.loading-more {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text-secondary);
  font-size: 0.875rem;
}

.load-more-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 24px;
  background: var(--background-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  color: var(--text-primary);
  cursor: pointer;
  transition: all 0.2s ease;
}

.load-more-btn:hover:not(:disabled) {
  background: var(--background-modifier-hover);
  border-color: var(--border-hover);
}

.load-more-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.spinning {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

@media (max-width: 768px) {
  .followers-view {
    padding: 16px;
  }

  .view-header {
    top: -16px;
    margin: -16px -16px 12px;
    padding: 8px 8px 0;
  }
}

/* The social column is often narrower than the window: icons go before labels truncate. */
@container (max-width: 520px) {
  .toggle-icon {
    display: none;
  }
}
</style>
