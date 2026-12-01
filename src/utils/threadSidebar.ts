/**
 * Threads the channel sidebar lists, as on Discord: the ones the account has joined, plus the
 * thread it has open. The rest are in the channel's thread list (AllThreadsModal).
 */
export function sidebarThreads<T extends { id: string; is_member?: boolean }>(
  threads: T[],
  openThreadId: string | null,
): T[] {
  return threads.filter(thread => thread.is_member === true || thread.id === openThreadId)
}
