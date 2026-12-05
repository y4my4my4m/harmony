import { useI18n } from 'vue-i18n'
import { useToast } from 'vue-toastification'
import { forumService } from '@/services/ForumService'
import { useThreadsStore } from '@/stores/useThreads'
import { debug } from '@/utils/debug'

/** Pins or unpins a forum post (set_forum_post_pinned); the post object takes the new state. */
export function useForumPostPin() {
  const { t } = useI18n()
  const toast = useToast()
  const threadsStore = useThreadsStore()

  return async (post: { id: string; pinned?: boolean }): Promise<boolean> => {
    const pinned = !post.pinned
    try {
      await forumService.setPostPinned(post.id, pinned)
      post.pinned = pinned
      threadsStore.patch(post.id, { pinned })
      return true
    } catch (error) {
      debug.error('Failed to pin forum post:', error)
      toast.error(t('forum.post.pinFailed'))
      return false
    }
  }
}
