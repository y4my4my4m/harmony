import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useChannelMessagePermissions } from '@/composables/useChannelMessagePermissions'
import { useProfileStore } from '@/stores/useProfile'
import { useServerChannelStore } from '@/stores/useServerChannel'
import { isForumChannel } from '@/utils/forumChannel'

interface ModeratedThread {
  id?: string
  channel_id?: string
  server_id?: string
  created_by?: string | null
  locked?: boolean
  archived?: boolean
}

/** A message of the thread as the viewer holds it. */
interface HeldThreadMessage {
  user_id?: string | null
  is_system?: boolean | null
}

/**
 * What the viewer may do to a thread, as the threads policies and guard_thread_client_write
 * decide (Discord's rules): MANAGE_THREADS in the thread's channel does everything; the author
 * renames, closes and reopens it while it is unlocked, and deletes it while it is unlocked and
 * holds no one else's message (threads_delete_authorized); locking and pinning are
 * MANAGE_THREADS only. `messages`, the thread's messages the viewer holds, hide Delete from the
 * author when one is someone else's; the server refuses the rest (ThreadService.deleteThread).
 * On a server hosted elsewhere MANAGE_THREADS is the host's. On an instance before 1.9.10
 * canManageThreads is MANAGE_CHANNELS, as that instance's threads policies read.
 */
export function useThreadModeration(
  thread: MaybeRefOrGetter<ModeratedThread | null | undefined>,
  messages?: MaybeRefOrGetter<readonly HeldThreadMessage[] | null | undefined>,
) {
  const profileStore = useProfileStore()
  const serverChannelStore = useServerChannelStore()

  const channelId = () => toValue(thread)?.channel_id ?? null
  const channel = computed(() => serverChannelStore.channels.find((c) => c.id === channelId()) ?? null)
  const serverId = () => toValue(thread)?.server_id ?? channel.value?.server_id ?? serverChannelStore.currentServerId ?? null

  const { canManageThreads } = useChannelMessagePermissions(serverId, channelId)

  const isAuthor = computed(() => {
    const author = toValue(thread)?.created_by
    return !!author && author === profileStore.profileId
  })
  const locked = computed(() => !!toValue(thread)?.locked)
  const isForumPost = computed(() => isForumChannel(channel.value))

  const canRename = computed(() => canManageThreads.value || (isAuthor.value && !locked.value))
  const canClose = computed(() => canManageThreads.value || (isAuthor.value && !locked.value))
  const canLock = computed(() => canManageThreads.value)
  const othersReplied = computed(() => {
    const author = toValue(thread)?.created_by
    return (toValue(messages) ?? []).some((m) => !m.is_system && m.user_id !== author)
  })
  const canDelete = computed(() => canManageThreads.value || (isAuthor.value && !locked.value && !othersReplied.value))
  const canPin = computed(() => canManageThreads.value && isForumPost.value)
  const canEditTags = computed(() => isForumPost.value && canRename.value)
  /** Any of the moderation actions: the menu shows its section. */
  const canModerate = computed(() => canRename.value || canClose.value || canLock.value || canDelete.value)

  return { canManageThreads, isAuthor, isForumPost, canRename, canClose, canLock, canDelete, canPin, canEditTags, canModerate }
}
