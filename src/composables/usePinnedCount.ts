import { computed, toValue, watch, type MaybeRefOrGetter } from 'vue'
import { usePinsStore, pinScopeKey } from '@/stores/usePins'

/**
 * Number of pins of a channel or conversation. The cached count renders at once and a fetch on
 * entering revalidates it; realtime rows and local pin ops keep it current afterwards.
 */
export function usePinnedCount(
  channelId: MaybeRefOrGetter<string | null | undefined>,
  conversationId: MaybeRefOrGetter<string | null | undefined> = null,
) {
  const pinsStore = usePinsStore()
  watch(
    () => pinScopeKey(toValue(channelId), toValue(conversationId)),
    (scope) => {
      if (scope) void pinsStore.loadCount(toValue(channelId), toValue(conversationId), { entering: true })
    },
    { immediate: true },
  )
  return computed(() => pinsStore.pinnedCount(pinScopeKey(toValue(channelId), toValue(conversationId))))
}
