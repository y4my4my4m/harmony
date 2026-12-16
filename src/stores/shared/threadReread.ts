import type { Message } from '@/types'
import { rereadHeldRows } from '@/stores/shared/gapFill'
import type { MessageEventHandlers } from '@/stores/shared/realtimeMessageEvent'
import { useProfileStore } from '@/stores/useProfile'
import { useReactionsStore } from '@/stores/useReactions'
import { Permission, roleService } from '@/services/RoleService'
import { debug } from '@/utils/debug'
import { isPendingRow } from '@/utils/messageWindow'

/**
 * Reads the replies a view held during a drop again, as a channel's rejoin does: their reactions,
 * and the rows changed or gone, handed to the view's realtime handlers. A channel that withholds
 * READ_MESSAGE_HISTORY returns no row of others from before the viewer's view of it: gone rows stay.
 */
export async function rereadThreadReplies(
  shown: readonly Message[],
  handlers: Pick<MessageEventHandlers, 'onUpdate' | 'onDelete'>,
  serverId: string | null,
): Promise<void> {
  const held = shown.filter(m => !isPendingRow(m))
  if (!held.length) return
  void useReactionsStore().fetchMultipleMessageReactions(held.map(m => m.id), true).catch(() => {})
  try {
    const { changed, gone } = await rereadHeldRows(held)
    for (const row of changed) await handlers.onUpdate({ new: row, old: null })
    if (!gone.length || !(await roleService.hasPermission(
      useProfileStore().profileId ?? '', serverId ?? '', Permission.READ_MESSAGE_HISTORY, held[0].channel_id,
    ))) return
    for (const id of gone) await handlers.onDelete({ old: { id } })
  } catch (error) {
    debug.warn('Thread reply re-read failed:', error)
  }
}
