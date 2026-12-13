/**
 * Stub threads.
 *
 * A channel message names its thread (harmony:threadId). A thread not held here gets a stub
 * before the message is stored, so the message carries its thread_id from the insert: no thread
 * message is a top-level row at any time. A forum refuses one (refuse_forum_top_level_message),
 * and thread_message_handler counts the message and enrols its author.
 *
 * A stub (threads.federation_status 'stub') has the thread's id and the message's author as
 * creator (none for a message its Group speaks for). Its parent is the message
 * harmony:parentMessageId names when this channel holds it, else a "started a thread" notice
 * posted here, as for a standalone thread. It opens as "Thread" and takes the message's text as
 * name once the message is stored: text AutoMod blocks is in no row and no broadcast. A stub
 * whose message is refused goes with it.
 *
 * The thread's ChatThread claims the stub (ThreadActivityHandler): its Create or the Group's
 * Update when one arrives; on a copy, the document at the thread's id, read once the message is
 * stored (fetchStubThread); in a forum hosted here, the Create that arrived before the message
 * and waited for it (heldThreadCreate).
 */

import { randomUUID } from 'crypto';
import { getSupabaseClient } from '../config/supabase.js';
import { logger } from '../utils/logger.js';
import { sameOrigin, sameUrl } from '../utils/apOrigin.js';
import { SignatureService } from './SignatureService.js';
import {
  resolveMessageInChannel,
  resolveThreadInChannel,
  THREAD_STUB_STATUS,
} from './channelWriteAuthz.js';

type Supabase = ReturnType<typeof getSupabaseClient>;

/** As resolveThreadInChannel reads a thread's UUID from its id. */
const THREAD_UUID = /\/threads\/([a-f0-9-]{36})/i;
const THREAD_PATH = /^\/threads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** threads_name_length_check. */
const MAX_THREAD_NAME = 100;
/** A stub's name until its first message is stored, and for a message with no text. */
const STUB_NAME = 'Thread';

export interface StubThread {
  id: string;
  /** This call made the row. */
  made: boolean;
  /** The notice this call posted as its parent. */
  noticeId: string | null;
}

/**
 * Name of a stub: the first text of its first message, at most 100 UTF-16 units. A surrogate cut
 * from its pair becomes U+FFFD: Postgres refuses it.
 */
export function stubName(content: unknown): string {
  const first = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.find((p: any) => p?.type === 'text' && typeof p.text === 'string' && p.text.trim())?.text
      : null;
  const name = typeof first === 'string' ? first.trim().slice(0, MAX_THREAD_NAME).toWellFormed().trim() : '';
  return name || STUB_NAME;
}

/**
 * The stub of thread `threadApId` in `channelId`, for a message about to be stored in it.
 * `authorId` is the message's author, null for one its Group speaks for (`authorName`). Null
 * when no row could be made; a thread made concurrently is returned as found.
 */
export async function openStubThread(
  supabase: Supabase,
  stub: {
    threadApId: string;
    channelId: string;
    authorId: string | null;
    authorName?: string | null;
    /** harmony:parentMessageId of the message. */
    parentRef?: unknown;
  },
): Promise<StubThread | null> {
  const id = stub.threadApId.match(THREAD_UUID)?.[1]?.toLowerCase() ?? randomUUID();
  const name = STUB_NAME;

  let parentId = typeof stub.parentRef === 'string'
    ? await resolveMessageInChannel(supabase, stub.parentRef, stub.channelId)
    : null;
  let noticeId: string | null = null;
  if (!parentId) {
    const { data: notice, error: noticeError } = await supabase
      .from('messages')
      .insert({
        channel_id: stub.channelId,
        content: [{ type: 'text', text: 'started a thread' }],
        is_system: true,
        metadata: {
          type: 'thread_created',
          thread_id: id,
          thread_name: name,
          standalone: true,
          ...(stub.authorId ? { actor_id: stub.authorId } : stub.authorName ? { actor_name: stub.authorName } : {}),
        },
      })
      .select('id')
      .single();
    if (noticeError || !notice) {
      logger.warn(`Notice of stub thread ${stub.threadApId} not posted: ${noticeError?.message}`);
      return null;
    }
    noticeId = notice.id;
    parentId = notice.id;
  }

  const { error } = await supabase.from('threads').insert({
    id,
    channel_id: stub.channelId,
    parent_message_id: parentId,
    name,
    created_by: stub.authorId,
    ap_id: stub.threadApId,
    federation_status: THREAD_STUB_STATUS,
    message_count: 0,
    member_count: 0,
  });
  if (error) {
    if (noticeId) await supabase.from('messages').delete().eq('id', noticeId);
    // 23505: the thread arrived meanwhile; that row is the thread when it is in this channel.
    if (error.code === '23505') {
      const raced = await resolveThreadInChannel(supabase, stub.threadApId, stub.channelId);
      if (raced.status === 'found') return { id: raced.id, made: false, noticeId: null };
    }
    logger.warn(`Stub thread ${stub.threadApId} not created: ${error.message}`);
    return null;
  }
  logger.info(`Created stub thread ${id} for ${stub.threadApId}`);
  return { id, made: true, noticeId };
}

/**
 * Removes a stub this call made, with its notice, when its message was not stored and it holds
 * none. `claimed`: also once its ChatThread claimed it; a post of a forum hosted here does not
 * outlive a refused first message.
 */
export async function dropEmptyStub(supabase: Supabase, stub: StubThread, claimed = false): Promise<void> {
  if (!stub.made) return;
  let query = supabase.from('threads').delete().eq('id', stub.id).eq('message_count', 0);
  if (!claimed) query = query.eq('federation_status', THREAD_STUB_STATUS);
  const { data: gone, error } = await query.select('id');
  if (error) {
    logger.warn(`Empty stub thread ${stub.id} not removed: ${error.message}`);
    return;
  }
  if (gone?.length && stub.noticeId) await supabase.from('messages').delete().eq('id', stub.noticeId);
}

/**
 * The Create of ChatThread `threadApId` by `actorUrl` that arrived before the thread's first
 * message. A forum hosted here opens a post with its first message; until then the Create rests
 * in ap_activities, where both inboxes store what they verified. The newest of the few rows that
 * match is picked here: ORDER BY created_at LIMIT 1 walks idx_ap_activities_created through
 * the whole table when none does, and idx_ap_activities_actor bounds this read to one actor.
 */
export async function heldThreadCreate(supabase: Supabase, actorUrl: string, threadApId: string): Promise<any | null> {
  const { data, error } = await supabase
    .from('ap_activities')
    .select('activity_data, created_at')
    .eq('actor_ap_id', actorUrl)
    .eq('ap_type', 'Create')
    .eq('activity_data->object->>type', 'ChatThread')
    .eq('activity_data->object->>id', threadApId);
  if (error) {
    logger.warn(`Create of ${threadApId} not read from ap_activities: ${error.message}`);
    return null;
  }
  const newest = (data ?? []).reduce<any>(
    (latest, row: any) => (!latest || String(row.created_at) > String(latest.created_at) ? row : latest), null);
  const held = newest?.activity_data;
  return held && typeof held === 'object' ? held : null;
}

function isThreadUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return THREAD_PATH.test(url.pathname) && !url.search;
  } catch {
    return false;
  }
}

/**
 * Reads the ChatThread of `threadApId` from its id and applies it as its Group's Create, on a
 * copy whose host named the thread. The host serves a thread under its own id only
 * (threadRoutes.ts), to a member who can view its channel: a local member signs the GET. A
 * thread another member instance named waits for the Group's Create or Update.
 */
export async function fetchStubThread(supabase: Supabase, serverId: string, threadApId: string): Promise<boolean> {
  const { data: server } = await supabase
    .from('servers')
    .select('id, ap_id, is_local_server')
    .eq('id', serverId)
    .maybeSingle();
  if (!server || server.is_local_server !== false || typeof server.ap_id !== 'string') return false;
  if (!sameOrigin(threadApId, server.ap_id) || !isThreadUrl(threadApId)) return false;

  const { ServerDiscoveryService } = await import('../services/ServerDiscoveryService.js');
  const signAs = await ServerDiscoveryService.pickSigningMember(server.id);
  if (!signAs) return false;

  const response = await SignatureService.signedApFetch(threadApId, {
    headers: { Accept: 'application/activity+json' },
    timeoutMs: 10_000,
    signAs,
  });
  if (!response.ok) {
    logger.info(`ChatThread ${threadApId} not read: ${response.status}`);
    return false;
  }
  const document: any = await response.json();
  if (document?.type !== 'ChatThread' || !sameUrl(document.id, threadApId)) return false;

  const { handleThreadActivity } = await import('./ThreadActivityHandler.js');
  const { ActivityProcessor } = await import('./ActivityProcessor.js');
  const result = await handleThreadActivity({
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${threadApId}#read`,
    type: 'Create',
    actor: server.ap_id,
    published: new Date().toISOString(),
    // A thread no profile opened is served without attributedTo: its Group's own.
    object: { ...document, attributedTo: typeof document.attributedTo === 'string' ? document.attributedTo : server.ap_id },
  }, {
    serverId: server.id,
    ensureRemoteUser: (url) => ActivityProcessor['ensureRemoteUser'](url),
  });
  if (!result.success) logger.info(`ChatThread ${threadApId} read from its host not applied: ${result.error}`);
  return result.success;
}

/**
 * After the first message of stub `stub` is stored (`content`): the thread's ChatThread, where
 * one can be had now, else the message's text as the stub's name. `forum`: the channel is a
 * forum.
 */
export async function settleStub(
  supabase: Supabase,
  stub: StubThread,
  ctx: { serverId: string; hosted: boolean; forum: boolean; actorUrl: string; threadApId: string; content: unknown },
): Promise<void> {
  if (!stub.made) return;
  if (ctx.hosted && ctx.forum) {
    const held = await heldThreadCreate(supabase, ctx.actorUrl, ctx.threadApId);
    if (held) {
      const { handleThreadActivity } = await import('./ThreadActivityHandler.js');
      // The row's actor is the signer both inboxes verified; the stored body is not read for it.
      const result = await handleThreadActivity({ ...held, actor: ctx.actorUrl }, { serverId: ctx.serverId });
      if (result.success) return;
      logger.warn(`Create of ${ctx.threadApId} not applied to its first message: ${result.error}`);
    }
  }

  const name = stubName(ctx.content);
  if (name !== STUB_NAME) {
    const { error } = await supabase
      .from('threads')
      .update({ name })
      .eq('id', stub.id)
      .eq('federation_status', THREAD_STUB_STATUS);
    if (error) logger.warn(`Stub thread ${stub.id} not named: ${error.message}`);
  }
  if (!ctx.hosted) {
    // Detached: the message is stored whatever the host answers.
    fetchStubThread(supabase, ctx.serverId, ctx.threadApId).catch((err) =>
      logger.info(`ChatThread ${ctx.threadApId} not read: ${(err as Error)?.message ?? err}`));
  }
}
