import { onBeforeUnmount, onMounted, watch } from 'vue'
import { useForumStore } from '@/stores/useForum'
import { isOptimisticThreadId } from '@/stores/useThreads'
import { isOptimisticId } from '@/stores/shared/optimisticMessages'

/** Reads of one open post closer together than this go out as one. */
export const POST_READ_DELAY_MS = 500

/** Id of the newest message of `messages` the server has stored. */
export function newestStoredId(messages: ReadonlyArray<{ id: string }>): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isOptimisticId(messages[i].id)) return messages[i].id
  }
  return undefined
}

/**
 * Marks a forum post read while a thread view shows it: when it opens, when a message arrives,
 * and when the page becomes visible again. `post` returns null for any other thread and while
 * the view is closed; `newest` the id of the newest stored message shown.
 */
export function useForumPostRead(
  post: () => { id: string; last_message_at?: string | null } | null | undefined,
  newest: () => string | null | undefined,
): void {
  const forumStore = useForumStore()
  let marked = ''
  // The post on screen, and whether it is unread since it opened: each opening reads it once.
  let shown: string | undefined
  let opening = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const send = () => {
    timer = null
    const thread = post()
    if (!thread?.id || isOptimisticThreadId(thread.id)) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const key = `${thread.id}:${newest() ?? ''}`
    if (key === marked && !opening) return
    marked = key
    opening = false
    void forumStore.markPostRead(thread.id, thread.last_message_at)
  }

  const mark = () => {
    const id = post()?.id
    if (id !== shown) {
      shown = id
      opening = !!id
    }
    if (!id) return
    // A post is read at once when it opens; later arrivals wait for the delay.
    if (opening) {
      if (timer) clearTimeout(timer)
      send()
    } else if (!timer) {
      timer = setTimeout(send, POST_READ_DELAY_MS)
    }
  }

  watch(() => [post()?.id, newest()], mark, { immediate: true })
  onMounted(() => document.addEventListener('visibilitychange', mark))
  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', mark)
    if (timer) clearTimeout(timer)
  })
}
