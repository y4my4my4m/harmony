// The threads of a channel this account is a member of, read once per channel, for a restricted
// thread:update no list here holds (useThreads.applyBroadcast).

import { supabase } from '@/supabase'

// By `<profile id>:<channel id>`. A later join arrives as thread:joined, which holds the thread.
const joinedByChannel = new Map<string, { read: Promise<void>; ids: Set<string> }>()

async function readJoinedThreads(profileId: string, channelId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('thread_members')
    .select('thread_id, threads!inner(channel_id)')
    .eq('user_id', profileId)
    .eq('threads.channel_id', channelId)
  if (error) throw error
  return (data ?? []).map((row: { thread_id: string }) => row.thread_id)
}

/**
 * `profileId` is a member of thread `threadId` of `channelId`: one read of its memberships in the
 * channel, kept until forgetJoinedThreads. A failed read throws, and is made again at the next call.
 */
export async function isJoinedThread(profileId: string, channelId: string, threadId: string): Promise<boolean> {
  const key = `${profileId}:${channelId}`
  let joined = joinedByChannel.get(key)
  if (!joined) {
    const ids = new Set<string>()
    joined = { ids, read: readJoinedThreads(profileId, channelId).then((read) => { for (const id of read) ids.add(id) }) }
    joinedByChannel.set(key, joined)
  }
  try {
    await joined.read
  } catch (error) {
    if (joinedByChannel.get(key) === joined) joinedByChannel.delete(key)
    throw error
  }
  return joined.ids.has(threadId)
}

/** A thread this account left. */
export function forgetJoinedThread(threadId: string): void {
  for (const joined of joinedByChannel.values()) joined.ids.delete(threadId)
}

/** Every membership read: the account signed out or another took the tab. */
export function forgetJoinedThreads(): void {
  joinedByChannel.clear()
}
