<!-- UserProfileView - Federated user profile page -->
<template>
  <div class="user-profile-wrapper">
    <ViewHeader
      :title="user ? plainDisplayName : t('activitypub.profile')"
      :subtitle="postsCount !== null ? t('activitypub.postsCountLabel', { count: postsCount }, postsCount) : undefined"
    />

    <!-- Main Content -->
    <div 
      ref="scrollContainerRef"
      class="user-profile-view"
      @scroll="handleScroll"
    >
      <!-- Loading State -->
      <div v-if="isLoading" class="loading-state" role="status">
        <LoadingSpinner :size="32" />
        <p>{{ t('activitypub.profileA11y.loading') }}</p>
      </div>

      <!-- Error State -->
      <div v-else-if="error" class="error-state">
        <Icon name="user-x" :size="48" />
        <h2>{{ t('activitypub.profileA11y.notFound') }}</h2>
        <p>{{ error }}</p>
        <button type="button" @click="$router.go(-1)" class="back-btn">
          <Icon name="arrow-left" />
          {{ t('activitypub.profileA11y.goBack') }}
        </button>
      </div>

      <!-- Profile Content -->
      <div v-else-if="user" class="profile-content">
        <!-- Profile Header -->
        <div class="profile-header">
          <div class="profile-banner">
            <BannerImage
              v-if="bannerSrc"
              :src="bannerSrc"
              :fallback-src="bannerFullSize"
              :width="BANNER_BOX.width"
              :height="BANNER_BOX.height"
              expandable
            />
          </div>

          <!-- Profile info container -->
          <div class="profile-info-container">
            <div class="avatar-row">
              <div class="avatar-wrapper">
                <Avatar
                  :src="user.avatar_url"
                  :alt="plainDisplayName"
                  size="xl"
                  class="profile-avatar"
                  expandable
                />
                <div v-if="!user.is_local" class="federation-badge" :title="t('activitypub.fromDomain', { domain: user.domain })">
                  <Icon name="federation" size="12" />
                </div>
              </div>

              <div v-if="!isCurrentUser" class="profile-actions">
                <button
                  type="button"
                  class="profile-icon-btn"
                  :aria-label="t('activitypub.mentionUser', { handle: user.username })"
                  :title="t('activitypub.mentionUser', { handle: user.username })"
                  @click="mentionUser"
                >
                  <Icon name="at-sign" :size="18" />
                </button>

                <div class="more-actions">
                  <button
                    ref="moreActionsBtnRef"
                    type="button"
                    class="profile-icon-btn"
                    data-testid="profile-more-btn"
                    :aria-label="t('activitypub.moreOptions')"
                    :title="t('activitypub.moreOptions')"
                    aria-haspopup="menu"
                    :aria-expanded="showActionsMenu"
                    :aria-controls="showActionsMenu ? profileMenuId : undefined"
                    @click.stop="showActionsMenu = !showActionsMenu"
                    @keydown="onProfileMenuKeydown"
                  >
                    <Icon name="more-horizontal" :size="18" />
                  </button>

                  <SocialMenu
                    v-if="showActionsMenu"
                    :id="profileMenuId"
                    data-testid="profile-menu"
                    :anchor="moreActionsBtnRef"
                    :label="t('activitypub.moreOptions')"
                    :initial-focus="profileMenuInitialFocus"
                    @close="showActionsMenu = false"
                  >
                    <button
                      v-if="shareableProfileUrl"
                      type="button"
                      role="menuitem"
                      class="social-menu-item"
                      data-testid="profile-menu-copy-link"
                      @click="copyProfileLink"
                    >
                      <Icon name="link" />
                      <span>{{ t('activitypub.profileA11y.copyProfileLink') }}</span>
                    </button>

                    <!-- View in remote instance (for federated users) -->
                    <a
                      v-if="!user.is_local && remoteProfileUrl"
                      :href="safeHref(remoteProfileUrl)"
                      target="_blank"
                      rel="noopener noreferrer"
                      role="menuitem"
                      class="social-menu-item"
                      @click="showActionsMenu = false"
                    >
                      <Icon name="external-link" />
                      <span>{{ t('activitypub.viewOnDomain', { domain: user.domain }) }}</span>
                    </a>

                    <button
                      v-if="!user.is_local"
                      type="button"
                      role="menuitem"
                      class="social-menu-item"
                      data-testid="profile-menu-refresh"
                      :disabled="isRefreshingProfile"
                      @click="refreshRemoteAccount"
                    >
                      <Icon name="refresh-cw" />
                      <span>{{ t('activitypub.profileA11y.refreshProfile') }}</span>
                    </button>

                    <div v-if="shareableProfileUrl || !user.is_local" role="separator" class="social-menu-divider"></div>

                    <button type="button" role="menuitem" class="social-menu-item" @click="handleMute">
                      <Icon name="volume-x" />
                      <span>{{ isMuted ? t('activitypub.profileA11y.unmute') : t('activitypub.profileA11y.mute') }}</span>
                    </button>

                    <button type="button" role="menuitem" class="social-menu-item danger" @click="handleBlock">
                      <Icon name="user-x" />
                      <span>{{ isBlocked ? t('activitypub.profileA11y.unblock') : t('activitypub.profileA11y.block') }}</span>
                    </button>

                    <button type="button" role="menuitem" class="social-menu-item danger" data-testid="profile-menu-report" @click="handleReport">
                      <Icon name="flag" />
                      <span>{{ t('activitypub.profileA11y.report') }}</span>
                    </button>
                  </SocialMenu>
                </div>

                <button
                  v-if="!isMoved || isFollowing || followRequested"
                  type="button"
                  :class="['follow-btn', { 'is-following': isFollowing || followRequested, 'is-loading': isFollowLoading }]"
                  :disabled="isFollowLoading"
                  :aria-busy="isFollowLoading"
                  :aria-label="followButtonLabel"
                  data-testid="profile-follow-btn"
                  @click="toggleFollow"
                >
                  <Icon v-if="isFollowLoading" name="loader" :size="16" class="spinning" />
                  <template v-else>
                    <span class="follow-label">{{ followButtonText }}</span>
                    <span v-if="isFollowing || followRequested" class="follow-label-hover">
                      {{ isFollowing ? t('activitypub.unfollow') : t('activitypub.cancelFollowRequest') }}
                    </span>
                  </template>
                </button>
              </div>

              <div v-else class="profile-actions">
                <RouterLink :to="{ name: 'UserSettings', params: { section: 'account' } }" class="edit-profile-btn">
                  {{ t('activitypub.editProfile') }}
                </RouterLink>
              </div>
            </div>

            <!-- Main profile content -->
            <div class="profile-main-content">
              <div class="profile-top-row">
                <div class="name-handle-section">
                  <div class="display-name-row">
                    <h1 class="display-name">
                      <DisplayName :userId="user.id" :fallback="user.display_name || user.username" />
                    </h1>
                    <Icon v-if="(user as any).verified" name="verified" class="verified-icon" />
                    <span v-if="user.is_local && user.is_admin" class="instance-badge admin" :title="t('activitypub.instanceAdmin')">
                      <Icon name="shield" :size="11" /> {{ t('activitypub.adminBadge') }}
                    </span>
                    <span v-else-if="user.is_local && user.is_moderator" class="instance-badge mod" :title="t('activitypub.instanceModerator')">
                      <Icon name="shield" :size="11" /> {{ t('activitypub.modBadge') }}
                    </span>
                  </div>
                  <p class="user-handle">
                    <span data-testid="profile-handle">{{ formatHandle(user, { full: true }) }}</span>
                    <CopyHandleButton :account="user" :size="15" />
                    <span
                      v-if="user.manually_approves_followers"
                      class="locked-badge"
                      role="img"
                      :aria-label="t('activitypub.lockedAccount')"
                      :title="t('activitypub.lockedAccount')"
                      data-testid="profile-locked-badge"
                    ><Icon name="lock" :size="14" /></span>
                  </p>
                </div>
              </div>

              <!-- Bio section -->
              <div v-if="user.bio" class="bio-section">
                <MonyContent :content="user.bio" />
              </div>

              <!-- Profile Fields (ActivityPub PropertyValue) -->
              <div v-if="userFields?.length" class="profile-fields-section">
                <div class="profile-fields-grid">
                  <div v-for="field in userFields" :key="field.name" class="profile-field-item">
                    <span class="field-label">{{ field.name }}</span>
                    <span class="field-value" v-html="formatFieldValue(field.value)"></span>
                  </div>
                </div>
              </div>

              <!-- Meta info row -->
              <div class="meta-info-row">
                <div v-if="user.created_at" class="join-date">
                  <Icon name="calendar" :size="16" />
                  <span>{{ t('activitypub.profileA11y.joined', { date: formatJoinDate(user.created_at) }) }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <MovedAccountNotice
          v-if="movedTo"
          class="moved-notice"
          :name="plainDisplayName"
          :target="movedTo"
        />

        <!-- Profile Tabs (WAI-ARIA tabs, manual activation) -->
        <div
          class="profile-tabs"
          role="tablist"
          :aria-label="t('activitypub.profileA11y.sections')"
          @keydown="tablistKeydown"
        >
          <button
            v-for="tab in profileTabs"
            :id="`profile-tab-${tab.id}`"
            :key="tab.id"
            type="button"
            role="tab"
            :aria-selected="activeTab === tab.id"
            aria-controls="profile-tabpanel"
            :tabindex="activeTab === tab.id ? 0 : -1"
            :data-testid="`profile-tab-${tab.id}`"
            @click="activeTab = tab.id"
            :class="['tab-btn', { active: activeTab === tab.id }]"
          >
            <Icon :name="tab.icon" />
            <span>{{ tab.label }}</span>
            <span v-if="tab.count !== undefined" class="tab-count">{{ tab.count }}</span>
            <template v-else-if="tab.hidden">
              <span class="tab-count tab-count-hidden" aria-hidden="true" :title="t('activitypub.countHiddenBy', { domain: user.domain })">–</span>
              <span class="sr-only">{{ t('activitypub.countHiddenBy', { domain: user.domain }) }}</span>
            </template>
          </button>
        </div>

        <!-- Tab Content -->
        <div
          id="profile-tabpanel"
          class="tab-content"
          role="tabpanel"
          :aria-labelledby="`profile-tab-${activeTab}`"
        >
          <h2 class="sr-only">{{ activeTabLabel }}</h2>
          <!-- Blocked User Banner -->
          <div v-if="isBlocked && !isCurrentUser" class="blocked-user-banner">
            <div class="blocked-banner-content">
              <Icon name="user-x" :size="48" class="blocked-icon" />
              <h3>{{ t('activitypub.profileA11y.youBlocked', { handle: user?.username }) }}</h3>
              <p>{{ t('activitypub.profileA11y.blockedHint') }}</p>
              <button type="button" @click="handleBlock" class="unblock-btn">
                {{ t('activitypub.profileA11y.unblock') }}
              </button>
            </div>
          </div>
          
          <!-- Posts Tab (hidden if blocked) -->
          <div v-else-if="activeTab === 'posts'" class="posts-tab">
            <!-- Pinned Posts -->
            <div v-if="pinnedPosts.length > 0" class="pinned-posts-section">
              <!-- MonyPost emits `delete`/`edit` as bare ids and handles
                   favorite/reblog/bookmark internally. The handlers below take
                   the full post to update the local list, so the loop variable
                   is passed explicitly. -->
              <MonyPost
                v-for="post in pinnedPosts"
                :key="post.id"
                :post="post"
                show-pinned-header
                @reply="replyToPost"
                @favorite="handleFavorite(post)"
                @reblog="handleReblog(post)"
                @bookmark="handleBookmark(post)"
                @delete="handleDelete(post)"
                @user-click="showUserProfile"
                @hashtag-click="navigateToHashtag"
                @show-conversation="showConversation"
              />
            </div>

            <PostsContainer
              ref="postsFeedRef"
              :posts="unpinnedUserPosts"
              :feed-label="t('activitypub.profileA11y.postsBy', { name: plainDisplayName })"
              :is-loading="isLoadingPosts"
              :has-more="hasMorePosts"
              :scroll-root="scrollContainerRef"
              :end-text="t('activitypub.profilePostsEnd', { name: plainDisplayName })"
              :empty-title="postsWithheld ? t('empty.profilePosts.withheldTitle') : t('activitypub.noMoniesHereYet')"
              :empty-message="postsWithheld
                ? t('empty.profilePosts.withheld', { domain: user.domain })
                : isCurrentUser ? t('empty.profilePosts.self') : t('empty.profilePosts.other', { name: plainDisplayName })"
              empty-icon="message-circle"
              @load-more="loadMorePosts"
              @reply="replyToPost"
              @favorite="handleFavorite"
              @reblog="handleReblog"
              @bookmark="handleBookmark"
              @delete="handleDelete"
              @user-click="showUserProfile"
              @hashtag-click="navigateToHashtag"
              @show-conversation="showConversation"
            />
          </div>

          <ProfileMediaGrid
            v-else-if="activeTab === 'media'"
            :author-id="user.id"
            :display-name="plainDisplayName"
            :is-own-profile="isCurrentUser"
            :outbox-url="user.is_local ? null : remoteOutboxUrl"
            :domain="user.domain"
            :scroll-root="scrollContainerRef"
            @imported="loadMediaCount"
          />

          <!-- Following Tab -->
          <div v-else-if="activeTab === 'following'" class="following-tab">
            <RemoteListNote
              v-if="isRemoteUser"
              :domain="user.domain || ''"
              :profile-url="remoteProfileUrl"
            />
            <EmptyState
              v-if="followingUsers.length === 0"
              icon="users"
              :title="isRemoteUser ? t('activitypub.noKnownAccounts') : t('activitypub.notFollowingAnyone')"
              :description="isRemoteUser ? undefined : isCurrentUser ? t('activitypub.notFollowingAnyoneYet') : t('empty.profileFollowing.other', { name: plainDisplayName })"
            />
            
            <div v-else class="users-grid">
              <ProfileCard
                v-for="followedUser in followingUsers"
                :key="followedUser.id"
                :user="followedUser"
                :is-compact="true"
                @click="showUserProfile"
              />
            </div>
          </div>

          <!-- Followers Tab -->
          <div v-else-if="activeTab === 'followers'" class="followers-tab">
            <RemoteListNote
              v-if="isRemoteUser"
              :domain="user.domain || ''"
              :profile-url="remoteProfileUrl"
            />
            <EmptyState
              v-if="followerUsers.length === 0"
              icon="users"
              :title="isRemoteUser ? t('activitypub.noKnownAccounts') : t('empty.profileFollowers.title')"
              :description="isRemoteUser ? undefined : isCurrentUser ? t('empty.profileFollowers.self') : t('empty.profileFollowers.other', { name: plainDisplayName })"
            />
            
            <div v-else class="users-grid">
              <ProfileCard
                v-for="follower in followerUsers"
                :key="follower.id"
                :user="follower"
                :is-compact="true"
                @click="showUserProfile"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
  
  <!-- User Profile Modal -->
  <UserProfileModal
    :show="showProfileModal"
    :user="selectedModalUser"
    @close="showProfileModal = false; selectedModalUser = null"
  />

  <ReportModal
    v-if="showReportModal && user"
    report-type="user"
    :target-user-id="user.id"
    :target-user="{ username: user.username, display_name: user.display_name, avatar_url: user.avatar_url, domain: user.domain, is_local: user.is_local }"
    @close="showReportModal = false"
  />
</template>

<script setup lang="ts">
import { safeHref } from '@/utils/sanitize';
import { markMaskedAnchors } from '@/utils/outsideLinks';
import { computed, ref, watch, onMounted, onUnmounted } from 'vue';
import { storeToRefs } from 'pinia';
import { debug } from '@/utils/debug'
import { throttle } from '@/utils/throttle'
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useActivityPubStore } from '@/stores/useActivityPub';
import { usePostReactionsStore } from '@/stores/postReactions';
import { useAuthStore } from '@/stores/auth';
import { useProfileStore } from '@/stores/useProfile';
import { useUserData } from '@/composables/useUserData'
import { useFeedRealtime, type FeedKind } from '@/composables/useFeedRealtime'
import { placeByDate } from '@/utils/realtimeFeed'
import { useMovedAccount } from '@/composables/useMovedAccount'
import { FOLLOW_ACTION_KEYS, useFollowAction } from '@/composables/useFollowAction'
import { runtimeConfig } from '@/services/runtimeConfig'
import { isRemoteProfile, profileCount, remoteCountFields } from '@/utils/profileCounts'

const { t, locale } = useI18n();

import { activityPubService } from '@/services/activityPubService';
import { services } from '@/services';
import { getBannerUrl, getRawBannerUrl } from '@/utils/bannerUtils';
import BannerImage from '@/components/common/BannerImage.vue';
import { getOriginalPost, getOriginalPostId } from '@/utils/postReblog';
import type { FederatedUser, TimelinePost } from '@/types';
import DOMPurify from 'dompurify';

// Components
import ViewHeader from '@/components/common/ViewHeader.vue'
import LoadingSpinner from '@/components/common/LoadingSpinner.vue'
import DisplayName from '@/components/DisplayName.vue'
import MonyContent from '@/components/activitypub/MonyContent.vue';
import MonyPost from '@/components/activitypub/MonyPost.vue';
import PostsContainer from '@/components/common/PostsContainer.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ProfileMediaGrid from '@/components/activitypub/ProfileMediaGrid.vue';
import ProfileCard from '@/components/common/ProfileCard.vue';
import UserProfileModal from '@/components/UserProfileModal.vue';
import ReportModal from '@/components/moderation/ReportModal.vue';
import MovedAccountNotice from '@/components/activitypub/MovedAccountNotice.vue';
import RemoteListNote from '@/components/activitypub/RemoteListNote.vue';
import Icon from '@/components/common/Icon.vue';
import Avatar from '@/components/common/Avatar.vue';
import CopyHandleButton from '@/components/common/CopyHandleButton.vue';
import { formatHandle } from '@/utils/handles';
import { profileUrl } from '@/utils/permalinks';
import { useToast } from 'vue-toastification';
import SocialMenu from '@/components/activitypub/SocialMenu.vue';
import { useMenuButton } from '@/composables/useMenu';
import { tablistKeydown } from '@/utils/tablistKeydown';

// Props
interface Props {
  profileHandle?: string;
  currentView?: string;
  viewType?: string;
  posts?: any[];
  isLoadingFeed?: boolean;
  hasMorePosts?: boolean;
  profileUser?: any;
  specialViewData?: any;
  hasMoreSpecialData?: boolean;
  postId?: string;
  leftSidebarOpen?: boolean;
  rightSidebarOpen?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  profileHandle: undefined,
  currentView: 'profile',
  viewType: 'profile',
  posts: () => [],
  isLoadingFeed: false,
  hasMorePosts: false,
  profileUser: undefined,
  specialViewData: undefined,
  hasMoreSpecialData: false,
  postId: undefined,
  leftSidebarOpen: false,
  rightSidebarOpen: false
});

// Emits
defineEmits<{
  toggleLeftSidebar: []
  toggleRightSidebar: []
  refreshTimeline: []
  openSearch: []
  postCreated: [post: any]
  switchFeed: [feed: string]
  replyToPost: [post: any]
  favoritePost: [postId: string]
  reblogPost: [postId: string]
  bookmarkPost: [postId: string]
  deletePost: [postId: string]
  showUserProfile: [user: any]
  loadMorePosts: []
  followUser: [userId: string]
  unfollowUser: [userId: string]
  clearAllBookmarks: []
  loadMoreSpecialData: []
  backToTimeline: []
}>()

// Stores
const activityPubStore = useActivityPubStore();
const { blockedUsers, mutedUsers } = storeToRefs(activityPubStore);
const authStore = useAuthStore();
const profileStore = useProfileStore();
const route = useRoute();
const router = useRouter();

// User data composable
const { getUserBannerUrl, fetchUserProfile } = useUserData()

const scrollContainerRef = ref<HTMLElement | null>(null);

// State
const user = ref<FederatedUser | null>(null);
const isLoading = ref(true);
const error = ref<string | null>(null);
const activeTab = ref('posts');
const showActionsMenu = ref(false);
const moreActionsBtnRef = ref<HTMLElement | null>(null);
const {
  menuId: profileMenuId,
  onTriggerKeydown: onProfileMenuKeydown,
  initialFocus: profileMenuInitialFocus,
} = useMenuButton(showActionsMenu);
const isFollowLoading = ref(false);
// Pending request to an account that approves followers manually.
const followRequested = ref(false);
const { movedTo, isMoved } = useMovedAccount(() => user.value);
const { action: followAction } = useFollowAction(() => user.value);

// Posts
const userPosts = ref<TimelinePost[]>([]);
const pinnedPosts = ref<TimelinePost[]>([]);
const isLoadingPosts = ref(false);
const hasMorePostsRef = ref(false);
const remoteOutboxUrl = ref<string | null>(null); // For remote user pagination
const oldestRemotePostId = ref<string | null>(null); // pagination cursor
const isLoadingMoreRemote = ref(false);
// Posts read per "load more", from the database and, for a remote account, the outbox.
const POSTS_PAGE_SIZE = 20;
// Outbox imports in a row that surface nothing older before "load more" stops.
const MAX_EMPTY_OUTBOX_IMPORTS = 3;
let emptyOutboxImports = 0;
const postsFeedRef = ref<InstanceType<typeof PostsContainer> | null>(null);
// The last database read of posts returned a full page: stored posts older than the last listed
// one may exist. Deletes leave it as it is.
const olderMayBeStored = ref(false);

// Realtime: prepends/edits/deletes arrive on `feed:user:{profile_id}`, where
// a DB trigger publishes every post event for this author. The kind ref
// changes with the route param, so navigation re-subscribes.
const feedKind = computed<FeedKind>(
  () => (user.value?.id ? `user:${user.value.id}` as const : 'home')
)
useFeedRealtime(feedKind, {
  onCreate: async (event) => {
    const target = user.value
    if (event.author_id !== target?.id) return
    if (userPosts.value.some(p => p.id === event.id)) return
    const fullPost = await activityPubService.loadPostWithAuthor(event.id)
    if (!fullPost || user.value?.id !== target.id) return
    // An outbox backfill or "load more" import arrives here older than what is listed.
    const placed = placeByDate(userPosts.value, fullPost as TimelinePost, olderMayBeStored.value)
    if (placed === userPosts.value) return
    userPosts.value = placed
    // A remote account's figure is its origin's.
    if (!isRemoteUser.value) target.posts_count = (target.posts_count ?? 0) + 1
    void loadMediaCount()
  },
  onUpdate: (event) => {
    if (event.author_id !== user.value?.id) return
    // The broadcast payload carries metadata, not content. Visibility
    // downgrades remove the post; content edits arrive through the per-post
    // component refetch. Count-update echoes are ignored.
    if (event.visibility === 'direct' || event.visibility === 'private') {
      userPosts.value = userPosts.value.filter(p => p.id !== event.id)
      void loadMediaCount()
    }
  },
  onDelete: (event) => {
    if (event.author_id !== user.value?.id) return
    const before = userPosts.value.length
    userPosts.value = userPosts.value.filter(p => p.id !== event.id)
    if (user.value && !isRemoteUser.value && before !== userPosts.value.length) {
      user.value.posts_count = Math.max(0, (user.value.posts_count ?? 1) - 1)
    }
    void loadMediaCount()
  },
})

// Posts with images or video visible to the viewer; null until counted.
const mediaCount = ref<number | null>(null);

// Social connections
const followingUsers = ref<FederatedUser[]>([]);
const followerUsers = ref<FederatedUser[]>([]);

// Modal state
const showProfileModal = ref(false);
const selectedModalUser = ref<FederatedUser | null>(null);

// Computed properties
const plainDisplayName = computed(() => {
  const dn: unknown = user.value?.display_name
  if (!dn) return user.value?.username || t('voice.unknownUser')
  if (typeof dn === 'string') return dn
  if (Array.isArray(dn)) {
    return (dn as any[]).map((part: any) => typeof part === 'string' ? part : (part.text || part.content || '')).join('')
  }
  return String(dn)
})

const hasMorePosts = computed(() => props.hasMorePosts || hasMorePostsRef.value);
const pinnedPostIds = computed(() => new Set(pinnedPosts.value.map(p => p.id)));
const unpinnedUserPosts = computed(() => userPosts.value.filter(p => !pinnedPostIds.value.has(p.id)));

// A remote account shows its origin's totals; its lists hold the accounts known here.
const isRemoteUser = computed(() => isRemoteProfile(user.value));
const postsCount = computed(() => profileCount(user.value, 'posts'));
// The account's server serves no outbox total: no outbox, a 401/403/404/410, or no totalItems.
const postsWithheld = computed(() => isRemoteUser.value && postsCount.value === null);
const followingCount = computed(() => profileCount(user.value, 'following'));
const followersCount = computed(() => profileCount(user.value, 'followers'));

interface ProfileTab {
  id: string;
  label: string;
  icon: string;
  count?: number;
  /** The account's server withholds the figure. */
  hidden?: boolean;
}

const countTab = (id: string, label: string, icon: string, count: number | null): ProfileTab =>
  count === null && user.value ? { id, label, icon, hidden: true } : { id, label, icon, count: count ?? 0 };

const profileTabs = computed<ProfileTab[]>(() => [
  countTab('posts', t('activitypub.monies'), 'message-circle', postsCount.value),
  {
    id: 'media',
    label: t('activitypub.media'),
    icon: 'image',
    count: mediaCount.value ?? undefined
  },
  countTab('following', t('activitypub.following'), 'user-plus', followingCount.value),
  countTab('followers', t('activitypub.followers'), 'users', followersCount.value),
]);

const activeTabLabel = computed(() => profileTabs.value.find((tab) => tab.id === activeTab.value)?.label ?? '');

const bannerUrl = computed(() => {
  if (!user.value) return null
  return getUserBannerUrl(user.value.id).value || (user.value as any).banner_url || null
})

// Banner box in CSS px: the profile column is at most 600 wide, the banner 3:1.
const BANNER_BOX = { width: 600, height: 200 } as const

const bannerSrc = computed(() => getBannerUrl(bannerUrl.value, BANNER_BOX))
const bannerFullSize = computed(() => getRawBannerUrl(bannerUrl.value))

// Infinite scroll for the posts tab.
const handleScroll = throttle(() => {
  if (!scrollContainerRef.value) return;
  
  const container = scrollContainerRef.value;
  const scrollTop = container.scrollTop;
  
  if (activeTab.value === 'posts' && !isLoadingPosts.value && !isLoadingMoreRemote.value) {
    const scrollHeight = container.scrollHeight;
    const clientHeight = container.clientHeight;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    
    if (distanceFromBottom < 300 && hasMorePostsRef.value) {
      loadMorePosts();
    }
  }
}, 100);

// Computed
const isCurrentUser = computed(() => {
  return authStore.session?.user?.id === user.value?.id;
});

const isFollowing = computed(() => {
  return user.value ? activityPubStore.isFollowing(user.value.id) : false;
});

const isMuted = computed(() => {
  if (!user.value) return false;
  return mutedUsers.value.has(user.value.id);
});

const isBlocked = computed(() => {
  if (!user.value) return false;
  return blockedUsers.value.has(user.value.id);
});

// This instance's address of the account: /@user, /@user@domain for a remote one.
const shareableProfileUrl = computed(() => (user.value ? profileUrl(user.value) : null));

const toast = useToast();

const copyProfileLink = async () => {
  showActionsMenu.value = false;
  const url = shareableProfileUrl.value;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    toast.success(t('activitypub.profileA11y.profileLinkCopied'));
  } catch {
    toast.error(t('activitypub.profileA11y.profileLinkCopyFailed'));
  }
};

const isRefreshingProfile = ref(false);

/**
 * Reads a remote account from its instance now (/lookup-user forceRefresh). The profile on
 * screen stays as it is when the instance cannot be reached.
 */
const refreshRemoteAccount = async () => {
  showActionsMenu.value = false;
  const target = user.value;
  if (!target || target.is_local || isRefreshingProfile.value) return;
  isRefreshingProfile.value = true;
  try {
    const fresh = await activityPubService.getUserByHandle(`${target.username}@${target.domain}`, true);
    if (user.value?.id !== target.id) return;
    if (fresh && fresh.id === target.id) {
      user.value = { ...target, ...fresh };
      // The shared user cache holds its own copy of the profile.
      await fetchUserProfile(target.id, true);
      toast.success(t('activitypub.profileA11y.profileRefreshed'));
    } else {
      toast.error(t('activitypub.profileA11y.profileRefreshFailed', { domain: target.domain }));
    }
  } catch (err) {
    debug.warn('Profile refresh failed:', err);
    if (user.value?.id === target.id) {
      toast.error(t('activitypub.profileA11y.profileRefreshFailed', { domain: target.domain }));
    }
  } finally {
    isRefreshingProfile.value = false;
  }
};

// Remote profile URL for "View on remote instance" link
const remoteProfileUrl = computed(() => {
  if (!user.value || user.value.is_local) return null;
  
  // URL stored on the ActivityPub actor.
  if ((user.value as any).url) {
    return (user.value as any).url;
  }
  
  // federated_id is the actor URL.
  if (user.value.federated_id) {
    return user.value.federated_id;
  }
  
  // Fallback shape, valid on Mastodon-compatible instances.
  return `https://${user.value.domain}/@${user.value.username}`;
});

const followButtonText = computed(() => {
  if (isFollowing.value) return t('activitypub.following');
  if (followRequested.value) return t('activitypub.requested');
  return t(FOLLOW_ACTION_KEYS[followAction.value].text);
});

// Starts with the visible label (voice control), then says what activating does.
const followButtonLabel = computed(() => {
  const handle = user.value?.username || '';
  if (isFollowing.value) return t('activitypub.profileA11y.followingUnfollow', { handle });
  if (followRequested.value) return t('activitypub.profileA11y.requestedCancel', { handle });
  return t(FOLLOW_ACTION_KEYS[followAction.value].label, { handle });
});

const loadRelationship = async () => {
  const target = user.value;
  if (!target?.id || isCurrentUser.value) return;
  try {
    const relationships = await services.interactions.getUserRelationships([target.id]);
    const rel = relationships[target.id] as { followRequestPending?: boolean } | undefined;
    if (user.value?.id === target.id) {
      followRequested.value = !!rel?.followRequestPending;
    }
  } catch (err) {
    debug.warn('Failed to load relationship:', err);
  }
};

// Profile fields from ActivityPub PropertyValue attachments
const userFields = computed(() => {
  if (!user.value) return [];
  const u = user.value as any;
  return u.fields || u.profile_fields || [];
});

const formatFieldValue = (value: string): string => {
  if (!value) return '';
  // PropertyValue fields come from a remote profile and are attacker-controlled.
  // DOMPurify strips disallowed tags and dangerous URI schemes (javascript:,
  // data:) from href/src. ALLOWED_URI_REGEXP narrows this to http(s)/mailto.
  const sanitized = DOMPurify.sanitize(value, {
    ALLOWED_TAGS: ['a', 'br', 'span', 'em', 'strong', 'b', 'i'],
    ALLOWED_ATTR: ['href', 'title'],
    ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
    ALLOW_DATA_ATTR: false,
  });
  // rel/target are forced onto links: external profile links open in a new tab
  // and must not leak window.opener. A regex pass suffices because the input
  // is already sanitized. A link whose text is a label asks before opening
  // (services/outsideLinks).
  return markMaskedAnchors(sanitized.replace(/<a\b(?![^>]*\btarget=)/gi, '<a target="_blank" rel="noopener noreferrer nofollow"'));
};

// Methods
const formatJoinDate = (dateString: string): string => {
  return new Intl.DateTimeFormat(locale.value, { month: 'long', year: 'numeric' }).format(new Date(dateString));
};

// Each load supersedes the one before it: a superseded load writes nothing, so a slow lookup
// never replaces the profile shown.
let profileLoadSeq = 0;

const loadUserProfile = async (handle: string, forceRefresh: boolean = false) => {
  const seq = ++profileLoadSeq;
  const current = () => seq === profileLoadSeq;
  debug.log(`Loading profile for handle: ${handle}${forceRefresh ? ' (force refresh)' : ''}`);
  isLoading.value = true;
  error.value = null;
  user.value = null;
  followRequested.value = false;
  mediaCount.value = null;
  remoteOutboxUrl.value = null;
  oldestRemotePostId.value = null;
  hasMorePostsRef.value = false;
  userPosts.value = [];
  pinnedPosts.value = [];
  followingUsers.value = [];
  followerUsers.value = [];
  
  try {
    if (handle.startsWith('@')) {
      handle = handle.substring(1);
    }
    
    debug.log(`Processing handle: ${handle}`);
    
    let found: FederatedUser | null = null;
    if (handle.includes('@')) {
      debug.log(`Resolving federated user...${forceRefresh ? ' (force refresh)' : ''}`);
      found = await activityPubService.getUserByHandle(handle, forceRefresh);
      if (!current()) return;
      
      if (found && !found.is_local && (found as any).outbox_url) {
        remoteOutboxUrl.value = (found as any).outbox_url;
        debug.log(`Saved outbox URL for remote pagination: ${remoteOutboxUrl.value}`);
      }
    } else {
      debug.log('Looking up local user...');
      
      // Local users resolve through the ActivityPub service first.
      try {
        debug.log(`Fetching user by handle: @${handle}`);
        found = await activityPubService.getUserByHandle(`@${handle}`);
      } catch (localError) {
        debug.log('ActivityPub lookup failed, trying profile service...');
        
        // Fallback: the handle may be the signed-in user.
        const currentUser = authStore.session?.user;
        const currentUsername = currentUser?.user_metadata?.username;
        
        if (currentUser && currentUsername === handle) {
          debug.log('Loading current user profile...');
          
          await profileStore.fetchProfile(currentUser.id);
          const profile = profileStore.profile;
          
          if (profile) {
            // Placeholder; the posts load sets the real count.
            const posts_count = 0;

            found = {
              id: currentUser.id,
              username: profile.username || currentUsername,
              domain: runtimeConfig.domain as string,
              handle: `@${profile.username || currentUsername}@${runtimeConfig.domain as string}`,
              display_name: profile.display_name || profile.username || currentUsername,
              avatar_url: profile.avatar_url || currentUser.user_metadata?.avatar_url || '/default_avatar.webp',
              bio: profile.bio || t('activitypub.fediverseUser'),
              is_local: true,
              followers_count: activityPubStore.followersCount || 0,
              following_count: activityPubStore.followingCount || 0,
              posts_count: posts_count,
              created_at: profile.created_at || currentUser.created_at || new Date().toISOString(),
              updated_at: profile.updated_at || new Date().toISOString()
            };
            
            debug.log(`Created user object with ActivityPub counts:`, {
              followers_count: found.followers_count,
              following_count: found.following_count,
              posts_count: found.posts_count
            });
          }
        } else {
          // Unresolved handle: synthesize a placeholder local profile.
          debug.log('Searching for user in system...');
          
          found = {
            id: handle,
            username: handle,
            domain: runtimeConfig.domain as string,
            handle: `@${handle}@${runtimeConfig.domain as string}`,
            display_name: handle,
            avatar_url: '/default_avatar.webp',
            bio: t('activitypub.fediverseUser'),
            is_local: true,
            followers_count: 0,
            following_count: 0,
            posts_count: 0,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
        }
      }
      if (!current()) return;
    }
    user.value = found;
    
    if (user.value) {
      debug.log('User profile loaded:', user.value.display_name);
      debug.log('User stats:', {
        posts: user.value.posts_count,
        following: user.value.following_count,
        followers: user.value.followers_count
      });
      if (isRemoteUser.value) void syncRemoteProfile(handle);
      await Promise.all([
        loadUserPosts(),
        loadPinnedPosts(),
        loadMediaCount(),
        loadFollowing(),
        loadFollowers(),
        loadRelationship()
      ]);
    } else {
      debug.log('User not found');
      error.value = t('activitypub.userNotFound');
    }
  } catch (err) {
    if (!current()) return;
    debug.error('Failed to load user profile:', err);
    error.value = t('activitypub.profileA11y.loadFailed');
  } finally {
    if (current()) isLoading.value = false;
  }
};

// Delay, ms, before the posts list is read again once the backend starts an outbox backfill.
const BACKFILL_RELOAD_MS = 4000;

/**
 * Re-reads a remote account's collection totals when stale and starts its outbox backfill
 * when due, both through the federation backend's /lookup-user.
 */
const syncRemoteProfile = async (handle: string) => {
  const target = user.value;
  if (!target) return;
  const result = await activityPubService.refreshRemoteProfile(handle);
  if (!result || user.value?.id !== target.id || result.user.id !== target.id) return;
  Object.assign(user.value, remoteCountFields(result.user));
  if (!remoteOutboxUrl.value && result.user.outbox_url) {
    remoteOutboxUrl.value = result.user.outbox_url;
    hasMorePostsRef.value = true;
  }
  if (result.backfilling) {
    setTimeout(() => {
      if (user.value?.id !== target.id) return;
      if (!isLoadingMoreRemote.value) void loadUserPosts();
      // The featured collection is read alongside the outbox.
      void loadPinnedPosts();
    }, BACKFILL_RELOAD_MS);
  }
};

const loadUserPosts = async (retryCount = 0) => {
  const target = user.value;
  if (!target) return;
  const isTarget = () => user.value?.id === target.id;
  
  isLoadingPosts.value = true;
  emptyOutboxImports = 0;
  try {
    debug.log(`Loading posts for user: ${target.username} (ID: ${target.id})${retryCount > 0 ? ` (retry ${retryCount})` : ''}`);
    
    // Same path for local and remote users.
    const posts = (await activityPubService.getUserPosts(target.id, { limit: POSTS_PAGE_SIZE })) as TimelinePost[] || [];
    if (!user.value || !isTarget()) return;
    olderMayBeStored.value = posts.length >= POSTS_PAGE_SIZE;

    // Retries poll while the backend backfills a freshly-imported remote
    // profile. The array is swapped, and reactions refetched, only when the
    // post set changed; unchanged polls must not repaint the list.
    const changed =
      posts.length !== userPosts.value.length ||
      posts.some((p, i) => p.id !== userPosts.value[i]?.id);
    if (changed) {
      userPosts.value = posts;
      if (posts.length > 0) {
        const postReactionsStore = usePostReactionsStore();
        postReactionsStore.fetchMultiplePostReactions(posts.map(p => p.id), true);
        activityPubStore.batchFetchRemoteReactions(posts);
      }
    }

    // Remote users always have "load more": the outbox can yield more.
    // Local users get it only on a full page.
    if (!user.value.is_local && remoteOutboxUrl.value) {
      hasMorePostsRef.value = true;
      debug.log(`Remote user - enabling infinite scroll (outbox: ${remoteOutboxUrl.value})`);
    } else {
      hasMorePostsRef.value = posts && posts.length >= POSTS_PAGE_SIZE;
    }
    debug.log(`Loaded ${userPosts.value.length} posts for ${user.value.username}`);
    
    // An empty remote profile may still be backfilling; poll a few times.
    if (!user.value.is_local && userPosts.value.length === 0 && retryCount < 3) {
      debug.log(`No posts yet for remote user, will retry in 2s (attempt ${retryCount + 1}/3)`);
      setTimeout(() => {
        if (isTarget()) loadUserPosts(retryCount + 1);
      }, 2000);
      return; // retry pending; leave isLoadingPosts set
    }

    // Only correct the displayed post count upward - the loaded page is
    // capped at 20, so its length must never overwrite a larger DB count.
    if (isCurrentUser.value && user.value && userPosts.value.length > (user.value.posts_count || 0)) {
      user.value.posts_count = userPosts.value.length;
    }

    try {
      debug.log('Posts sample:', userPosts.value.slice(0, 3).map(p => ({ 
        id: p.id, 
        content: p.content ? (typeof p.content === 'string' ? (p.content as string).substring(0, 50) : JSON.stringify(p.content).substring(0, 50)) : 'No content',
        content_type: typeof p.content,
        author: p.author?.username || p.author_id,
        visibility: p.visibility,
        created_at: p.created_at
      })));
    } catch (debugError) {
      debug.log('Posts debug error:', debugError);
      debug.log('Raw posts data:', userPosts.value.slice(0, 2));
    }
  } catch (error) {
    if (!isTarget()) return;
    debug.error('Failed to load user posts:', error);
    userPosts.value = [];
    hasMorePostsRef.value = false;
    olderMayBeStored.value = false;
  } finally {
    // Loading indicator stays on while retries are pending.
    if (isTarget() && (retryCount >= 3 || userPosts.value.length > 0 || user.value?.is_local)) {
      isLoadingPosts.value = false;
    }
  }
};

const loadMediaCount = async () => {
  const target = user.value;
  if (!target?.id) return;
  try {
    const count = await activityPubService.countProfileMedia(target.id);
    if (user.value?.id === target.id) mediaCount.value = count;
  } catch (err) {
    debug.warn('Failed to count profile media:', err);
  }
};

const loadFollowing = async () => {
  const target = user.value;
  if (!target) return;
  
  try {
    debug.log(`Loading following for user: ${target.username} (ID: ${target.id})`);
    
    // Same path for local and remote users.
    const following = await activityPubService.getFollowing(target.id, { limit: 50 });
    if (user.value?.id !== target.id) return;
    followingUsers.value = following || [];
    
    debug.log(`Loaded ${followingUsers.value.length} following for ${user.value?.username || 'unknown'}`);

    // following_count comes from the DB. This list is capped at the page size
    // of 50, so its length is not the count.
  } catch (error) {
    if (user.value?.id !== target.id) return;
    debug.error('Failed to load following:', error);
    followingUsers.value = [];
  }
};

const loadFollowers = async () => {
  const target = user.value;
  if (!target) return;
  
  try {
    debug.log(`Loading followers for user: ${target.username} (ID: ${target.id})`);
    
    // Same path for local and remote users.
    const followers = await activityPubService.getFollowers(target.id, { limit: 50 });
    if (user.value?.id !== target.id) return;
    followerUsers.value = followers || [];
    
    debug.log(`Loaded ${followerUsers.value.length} followers for ${user.value?.username || 'unknown'}`);
    debug.log('Follower users:', followerUsers.value.map(u => u?.display_name || u?.username || 'Unknown'));
    
    // Count comes from profiles.followers_count; it is not overwritten here.
    isLoading.value = false;
  } catch (error) {
    if (user.value?.id !== target.id) return;
    debug.error('Failed to load followers:', error);
    followerUsers.value = [];
  }
};

const loadPinnedPosts = async () => {
  const target = user.value;
  if (!target) return;
  try {
    const posts = await services.posts.getPinnedPosts(target.id);
    if (user.value?.id !== target.id) return;
    pinnedPosts.value = posts as TimelinePost[] || [];
    debug.log(`Loaded ${pinnedPosts.value.length} pinned posts for ${target.username}`);
  } catch (err) {
    if (user.value?.id !== target.id) return;
    debug.error('Failed to load pinned posts:', err);
    pinnedPosts.value = [];
  }
};

/** Stored posts older than the last one listed, keyset (created_at, id). */
const readOlderPosts = async (): Promise<TimelinePost[]> => {
  const oldest = userPosts.value[userPosts.value.length - 1];
  const target = user.value;
  if (!target || !oldest) return [];
  const posts = ((await activityPubService.getUserPosts(target.id, {
    limit: POSTS_PAGE_SIZE,
    before: oldest.created_at,
    beforeId: oldest.id,
  })) as TimelinePost[]) || [];
  if (user.value?.id !== target.id) return [];
  olderMayBeStored.value = posts.length >= POSTS_PAGE_SIZE;
  return posts;
};

/** Appends the posts not yet listed; returns how many were. */
const appendPosts = (posts: TimelinePost[]): number => {
  const knownIds = new Set(userPosts.value.map(p => p.id));
  const fresh = posts.filter(p => !knownIds.has(p.id));
  if (fresh.length === 0) return 0;
  userPosts.value = [...userPosts.value, ...fresh];

  const postReactionsStore = usePostReactionsStore();
  postReactionsStore.fetchMultiplePostReactions(fresh.map(p => p.id), true);
  activityPubStore.batchFetchRemoteReactions(fresh);
  return fresh.length;
};

const loadMorePosts = async () => {
  const target = user.value;
  if (!target || isLoadingPosts.value || isLoadingMoreRemote.value || !hasMorePostsRef.value) return;
  const isTarget = () => user.value?.id === target.id;
  
  isLoadingPosts.value = true;
  try {
    debug.log(`Loading more posts for user: ${target.username}`);

    if (userPosts.value.length === 0) {
      hasMorePostsRef.value = false;
      return;
    }

    const stored = await readOlderPosts();
    if (!user.value || !isTarget()) return;
    if (stored.length > 0) {
      appendPosts(stored);
      // A remote account's outbox can hold more than this instance stores.
      hasMorePostsRef.value = stored.length >= POSTS_PAGE_SIZE || (!user.value.is_local && !!remoteOutboxUrl.value);
      return;
    }

    if (user.value.is_local || !remoteOutboxUrl.value) {
      hasMorePostsRef.value = false;
      return;
    }

    // Nothing older is stored: import the outbox's next page, which the backend
    // continues from where the previous import stopped.
    isLoadingMoreRemote.value = true;
    try {
      const oldestPost = userPosts.value[userPosts.value.length - 1];
      const result = await activityPubService.importRemoteOutboxPage(user.value.id, remoteOutboxUrl.value, {
        maxId: oldestPost?.ap_id || oldestRemotePostId.value,
        limit: POSTS_PAGE_SIZE,
      });
      if (!isTarget()) return;
      oldestRemotePostId.value = result.oldestId;
      debug.log(`Federation response: has_more=${result.hasMore}`);

      const older = await readOlderPosts();
      if (!isTarget()) return;
      const added = appendPosts(older);
      if (added > 0) {
        emptyOutboxImports = 0;
        hasMorePostsRef.value = true;
        void loadMediaCount();
      } else {
        // An import that surfaces nothing older counts toward the stop, so the
        // scroll handler does not re-fire it without end.
        emptyOutboxImports++;
        hasMorePostsRef.value = result.hasMore && emptyOutboxImports < MAX_EMPTY_OUTBOX_IMPORTS;
      }
    } catch (fetchError) {
      // hasMore stays true: the feed shows the error with Retry rather than an end.
      debug.error('Remote fetch error:', fetchError);
      if (isTarget()) postsFeedRef.value?.failLoadMore();
    } finally {
      isLoadingMoreRemote.value = false;
    }
  } catch (error) {
    debug.error('Failed to load more posts:', error);
    hasMorePostsRef.value = false;
  } finally {
    isLoadingPosts.value = false;
  }
};

const toggleFollow = async () => {
  if (!user.value || isFollowLoading.value) return;
  
  isFollowLoading.value = true;
  try {
    if (isFollowing.value || followRequested.value) {
      // Deletes an accepted follow or withdraws a pending request.
      await activityPubStore.unfollowUser(user.value.id);
      followRequested.value = false;
    } else {
      const result = await activityPubStore.followUser(user.value.id) as { pending?: boolean } | undefined;
      followRequested.value = !!result?.pending;
    }
  } catch (error) {
    debug.error('Failed to toggle follow:', error);
  } finally {
    isFollowLoading.value = false;
  }
};

const mentionUser = () => {
  if (!user.value) return;
  
  const handle = user.value.handle || '';
  const mentionText = handle.startsWith('@') ? handle : `@${handle}`;
  activityPubStore.openComposer({
    content: `${mentionText} `
  });

  router.push('/social/home');
};

const handleMute = async () => {
  if (!user.value) return;
  
  try {
    if (isMuted.value) {
      await activityPubStore.unmuteUser(user.value.id);
    } else {
      await activityPubStore.muteUser(user.value.id);
    }
  } catch (error) {
    debug.error('Failed to toggle mute:', error);
  }
  showActionsMenu.value = false;
};

const handleBlock = async () => {
  if (!user.value) return;
  
  try {
    if (isBlocked.value) {
      await activityPubStore.unblockUser(user.value.id);
    } else {
      await activityPubStore.blockUser(user.value.id);
    }
  } catch (error) {
    debug.error('Failed to toggle block:', error);
  }
  showActionsMenu.value = false;
};

const showReportModal = ref(false);

const handleReport = () => {
  showReportModal.value = true;
  showActionsMenu.value = false;
};

// Accepts `User` (chat-side) and `FederatedUser` (federation-side): the
// `ProfileCard` emit carries either, depending on the source list.
const showUserProfile = (clickedUser: import('@/types').User | FederatedUser) => {
  selectedModalUser.value = clickedUser as FederatedUser;
  showProfileModal.value = true;
  debug.log(`Showing profile modal for: ${(clickedUser as FederatedUser).handle}`);
};

// eslint-disable-next-line unused-imports/no-unused-vars
const navigateToProfile = (clickedUser: FederatedUser) => {
  showProfileModal.value = false;
  selectedModalUser.value = null;
  
  // Routes take handles without the leading @.
  let handle = clickedUser.handle?.replace(/^@/, '') || clickedUser.username;
  
  // Local handles route without the domain suffix.
  const currentDomain = runtimeConfig.domain as string;
  if (handle.endsWith(`@${currentDomain}`)) {
    handle = handle.replace(`@${currentDomain}`, '');
  }
  
  debug.log(`Navigating to profile: ${handle} (from ${clickedUser.handle})`);
  debug.log(`Current route before navigation:`, route.path);
  
  router.push({ 
    name: 'UserProfile', 
    params: { handle } 
  }).then(() => {
    debug.log(`Navigation completed to: /@${handle}`);
  }).catch((error) => {
    debug.error(`Navigation failed:`, error);
  });
};

const replyToPost = (post: TimelinePost) => {
  // Reblogs address the original author and thread under the original note,
  // matching Mastodon/Pleroma/Misskey. The reblog wrapper's `author` is the
  // booster, not the reply target.
  const target = getOriginalPost(post);
  const handle = target.author?.handle || '';
  const mentionText = handle.startsWith('@') ? handle : `@${handle}`;
  activityPubStore.openComposer({
    replyTo: getOriginalPostId(post),
    content: `${mentionText} `
  });
  router.push('/social/home');
};

// Handlers take the full TimelinePost: PostsContainer forwards `posts[index]`
// for these chains. MonyPost handles favorite/reblog/bookmark internally and
// fires these only as a pass-through for consumers needing the post object.
const handleFavorite = async (post: TimelinePost) => {
  try {
    await activityPubStore.toggleFavorite(post.id);
  } catch (error) {
    debug.error('Failed to toggle favorite:', error);
  }
};

const handleReblog = async (post: TimelinePost) => {
  try {
    await activityPubStore.toggleReblog(post.id);
  } catch (error) {
    debug.error('Failed to toggle reblog:', error);
  }
};

const handleBookmark = async (post: TimelinePost) => {
  try {
    await activityPubStore.toggleBookmark(post.id);
  } catch (error) {
    debug.error('Failed to toggle bookmark:', error);
  }
};

const handleDelete = async (post: TimelinePost) => {
  try {
    await activityPubStore.deletePost(post.id);
    userPosts.value = userPosts.value.filter(p => p.id !== post.id);
  } catch (error) {
    debug.error('Failed to delete post:', error);
  }
};

const navigateToHashtag = (tag: string) => {
  debug.log(`#Navigating to hashtag: #${tag}`);
  router.push({ name: 'HashtagView', params: { tag } });
};

const showConversation = (postId: string) => {
  debug.log(`Showing conversation for post: ${postId}`);
  router.push({ name: 'PostDetail', params: { postId } });
};

// Handle comes from props or route params and is always URI-decoded; callers
// using encodeURIComponent send it as "user%40domain".
const currentHandle = computed(() => {
  const raw = props.profileHandle || (route.params.handle as string);
  if (!raw) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
});

// Guards against duplicate loads of the same handle.
let currentLoadingHandle: string | null = null;

// Single watcher for handle changes. Additional watchers on the same handle
// trigger the profile load three times.
watch(currentHandle, async (newHandle, oldHandle) => {
  // Skip unchanged handles and loads already in flight.
  if (!newHandle || typeof newHandle !== 'string') return;
  if (newHandle === currentLoadingHandle) {
    debug.log(`Skipping duplicate load for handle: ${newHandle}`);
    return;
  }
  
  debug.log(`Profile handle changed from ${oldHandle} to ${newHandle}`);
  currentLoadingHandle = newHandle;
  
  try {
    await loadUserProfile(newHandle);
  } finally {
    if (currentLoadingHandle === newHandle) {
      currentLoadingHandle = null;
    }
  }
}, { immediate: true });

onMounted(async () => {
  debug.log(`UserProfileView mounted with handle: ${currentHandle.value}`);
  
  await activityPubStore.initialize();
});

const handleClickOutside = (event: Event) => {
  if (showActionsMenu.value) {
    const target = event.target as Element;
    if (!target.closest('.more-actions')) {
      showActionsMenu.value = false;
    }
  }
};

document.addEventListener('click', handleClickOutside);

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside);
});
</script>

<style scoped>
/* ===== MODERN PROFILE VIEW ===== */

.user-profile-wrapper {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--background-primary);
}

/* ===== MAIN CONTENT ===== */

/* Stable gutter, like the feed scroller: the profile column sits on the timeline's axis
   whether or not the active tab overflows. */
.user-profile-view {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  scroll-behavior: smooth;
}


.loading-state,
.error-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: calc(100 * var(--app-vh) - 64px);
  text-align: center;
  color: var(--text-tertiary);
  padding: 2rem;
}

.error-state h2 {
  color: var(--text-primary);
  margin: 1rem 0 0.5rem;
}

.back-btn {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  background: var(--harmony-primary-fill);
  border: none;
  border-radius: var(--radius-md);
  color: var(--text-on-primary);
  padding: 0.75rem 1.5rem;
  cursor: pointer;
  margin-top: 1rem;
  transition: all 0.2s ease;
}

.back-btn:hover {
  background: var(--harmony-primary-fill-hover);
}

.profile-content {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 600px;
  margin: 0 auto;
  min-height: 100%;
}

/* The profile column draws the only pair of side rules; columns nested in it draw none. */
@media (min-width: 769px) {
  .profile-content {
    border-left: 1px solid var(--border-color);
    border-right: 1px solid var(--border-color);
  }
}

.profile-header {
  position: relative;
  flex-shrink: 0;
}

.profile-banner {
  position: relative;
  overflow: hidden;
  aspect-ratio: 3 / 1;
  width: 100%;
  background-color: var(--background-tertiary);
}

.profile-info-container {
  position: relative;
  padding: 0 var(--space-4) var(--space-4);
}

/* --avatar-overlap: how far the avatar reaches up into the banner. */
.avatar-row {
  --avatar-overlap: 40px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  margin-top: calc(-1 * var(--avatar-overlap));
  margin-bottom: var(--space-3);
}

.avatar-wrapper {
  position: relative;
  display: inline-block;
  flex-shrink: 0;
}

.profile-avatar {
  border: 4px solid var(--background-primary);
  border-radius: var(--radius-full);
  background: var(--background-secondary);
}

.federation-badge {
  position: absolute;
  bottom: 4px;
  right: 4px;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-full);
  background: var(--harmony-primary-fill);
  border: 2px solid var(--background-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-on-primary);
}

/* Below the banner's bottom edge; only the avatar overlaps it. */
.profile-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding-top: calc(var(--avatar-overlap) + var(--space-3));
}

.profile-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  transition: background-color var(--transition-fast);
}

.profile-icon-btn:hover {
  background: var(--background-modifier-hover);
}

.follow-btn,
.edit-profile-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 120px;
  height: 36px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-bold);
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
}

.follow-btn {
  border: 1px solid var(--harmony-primary);
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

.follow-btn:hover:not(:disabled) {
  background: var(--harmony-primary-fill-hover);
  border-color: var(--harmony-primary-hover);
}

.follow-btn.is-following {
  border-color: var(--border-primary);
  background: transparent;
  color: var(--text-primary);
}

.follow-btn.is-following:hover:not(:disabled),
.follow-btn.is-following:focus-visible {
  border-color: var(--error);
  background: color-mix(in srgb, var(--error) 10%, transparent);
  color: var(--text-danger);
}

.follow-label-hover {
  display: none;
}

.follow-btn.is-following:hover:not(:disabled) .follow-label,
.follow-btn.is-following:focus-visible .follow-label {
  display: none;
}

.follow-btn.is-following:hover:not(:disabled) .follow-label-hover,
.follow-btn.is-following:focus-visible .follow-label-hover {
  display: inline;
}

.follow-btn:disabled {
  cursor: progress;
}

.edit-profile-btn {
  width: auto;
  padding: 0 var(--space-4);
  border: 1px solid var(--border-primary);
  background: transparent;
  color: var(--text-primary);
  text-decoration: none;
}

.edit-profile-btn:hover {
  background: var(--background-modifier-hover);
}

.profile-icon-btn:focus-visible,
.follow-btn:focus-visible,
.edit-profile-btn:focus-visible {
  outline: 2px solid var(--harmony-primary);
  outline-offset: 2px;
}

.profile-main-content {
  flex: 1;
}

.profile-top-row {
  margin-bottom: var(--space-3);
}

.name-handle-section {
  min-width: 0;
}

.display-name-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.instance-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  font-size: 0.6875rem;
  font-weight: var(--font-weight-semibold);
  padding: 0.125rem 0.4rem;
  border-radius: var(--radius-sm);
  color: var(--text-primary);
}

.instance-badge.admin {
  background: color-mix(in srgb, var(--harmony-accent) 20%, transparent);
}

.instance-badge.mod {
  background: color-mix(in srgb, var(--harmony-primary) 20%, transparent);
}

.display-name {
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-bold);
  color: var(--text-primary);
  margin: 0;
  line-height: 1.25;
  overflow-wrap: anywhere;
}

.verified-icon {
  color: var(--text-link);
  flex-shrink: 0;
}

.user-handle {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  margin: 2px 0 0;
  overflow-wrap: anywhere;
}

.locked-badge {
  display: inline-flex;
  vertical-align: -2px;
  margin-left: 4px;
  color: var(--text-muted);
}

.bio-section {
  margin-bottom: 1rem;
  font-size: 0.95rem;
  line-height: 1.5;
  color: var(--text-secondary);
}

.profile-fields-section {
  margin-bottom: 1rem;
}

.profile-fields-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.profile-field-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0.5rem 0.75rem;
  background: var(--bg-secondary);
  border-radius: var(--radius-md);
  min-width: 120px;
  flex: 1;
  max-width: 280px;
}

.profile-field-item .field-label {
  font-size: 0.75rem;
  font-weight: var(--font-weight-semibold);
  color: var(--text-muted);
}

.profile-field-item .field-value {
  font-size: 0.875rem;
  color: var(--text-primary);
  word-break: break-word;
}

.profile-field-item .field-value :deep(a) {
  color: var(--primary);
  text-decoration: none;
}

.profile-field-item .field-value :deep(a:hover) {
  text-decoration: underline;
}

.meta-info-row {
  margin-bottom: 0.5rem;
  display: flex;
  align-items: center;
  gap: 1rem;
}

.join-date {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--text-tertiary);
  font-size: 0.875rem;
  width: 100%;
}

.more-actions {
  position: relative;
}

.profile-tabs {
  display: flex;
  border-bottom: 1px solid var(--border-primary);
  background: var(--background-quaternary);
  flex-shrink: 0;
}

.tab-btn {
  display: flex;
  flex: 1 1 0;
  min-width: 0;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  background: none;
  border: none;
  color: var(--text-tertiary);
  padding: 1rem 0.5rem;
  cursor: pointer;
  transition: all 0.2s;
  border-bottom: 2px solid transparent;
  white-space: nowrap;
}

.tab-btn:focus-visible {
  outline: 2px solid var(--harmony-primary);
  outline-offset: -2px;
}

.tab-btn:hover {
  color: var(--text-primary);
  background: var(--background-modifier-hover);
}

.tab-btn.active {
  color: var(--text-link);
  border-bottom-color: var(--harmony-primary);
}

.tab-count {
  background: var(--background-modifier-active);
  color: var(--text-tertiary);
  padding: 0.25rem 0.5rem;
  border-radius: var(--radius-lg);
  font-size: 0.75rem;
  font-weight: var(--font-weight-semibold);
}

.tab-btn.active .tab-count {
  background: color-mix(in srgb, var(--harmony-primary) 20%, transparent);
  color: var(--text-link);
}

.tab-count-hidden {
  cursor: help;
}

.tab-content {
  flex: 1;
  overflow-y: auto;
}

.posts-tab {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* .user-profile-view scrolls the feed; PostsContainer's own scroller never overflows
   here, so its reserved gutter would only narrow the list inside the profile column. */
.posts-tab :deep(.posts-container) {
  scrollbar-gutter: auto;
}

@media (min-width: 769px) {
  .posts-tab :deep(.feed-column) {
    border-left: none;
    border-right: none;
  }
}

.following-tab,
.followers-tab {
  padding: 1.5rem;
  padding-bottom: 100px;
}

.users-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 1rem;
}

.moved-notice {
  margin: 0 1rem 1rem;
}

/* Blocked User Banner */
.blocked-user-banner {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 4rem 2rem;
  text-align: center;
  background: var(--background-secondary);
  border-radius: var(--radius-lg);
  margin: 1rem;
}

.blocked-banner-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1rem;
  max-width: 300px;
}

.blocked-banner-content .blocked-icon {
  color: var(--text-muted);
  opacity: 0.6;
}

.blocked-banner-content h3 {
  color: var(--text-primary);
  margin: 0;
  font-size: 1.25rem;
}

.blocked-banner-content p {
  color: var(--text-muted);
  margin: 0;
  font-size: 0.9rem;
}

.unblock-btn {
  margin-top: 0.5rem;
  padding: 8px 24px;
  background: transparent;
  border: 1px solid var(--harmony-primary);
  color: var(--text-link);
  border-radius: var(--radius-full);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
  transition: background-color var(--transition-fast), color var(--transition-fast);
}

.unblock-btn:hover {
  background: var(--harmony-primary-fill);
  color: var(--text-on-primary);
}

.load-more-container {
  margin-top: 1rem;
  text-align: center;
}

.load-more-btn {
  background: var(--background-tertiary);
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md);
  color: var(--text-primary);
  padding: 0.75rem 1.5rem;
  cursor: pointer;
  transition: all 0.2s;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  margin: 0 auto;
}

.load-more-btn:hover:not(:disabled) {
  border-color: var(--border-hover);
  background: var(--background-modifier-hover);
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

/* ===== RESPONSIVE DESIGN ===== */

@media (max-width: 768px) {
  .profile-info-container {
    padding: 0 var(--space-3) var(--space-3);
  }

  .profile-icon-btn {
    width: 40px;
    height: 40px;
  }

  .follow-btn,
  .edit-profile-btn {
    height: 40px;
  }

  .users-grid {
    grid-template-columns: 1fr;
  }
  
  .following-tab, .followers-tab {
    padding: 0.75rem 1rem;
  }

  .profile-tabs {
    flex-direction: row;
    width: 100%;
    justify-content: stretch;
    max-width: 100%;
  }
  
  .tab-btn {
    padding: 0.75rem 0.25rem;
    font-size: 0.9rem;
    text-align: center;
    flex-direction: column;
    gap: 0.25rem;
  }

}

@media (max-width: 480px) {
  .profile-content {
    min-height: calc(100 * var(--app-vh) - 56px);
  }
  
  .loading-state,
  .error-state {
    min-height: calc(100 * var(--app-vh) - 56px);
  }
}
</style>
