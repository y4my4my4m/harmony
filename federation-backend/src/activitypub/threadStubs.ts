/**
 * Stub threads.
 *
 * A channel message names its thread (harmony:threadId). A thread not held here gets a stub
 * before the message is stored, so the message carries its thread_id from the insert: no thread
 * message is a top-level row at any time. A forum refuses one (refuse_forum_top_level_message),
 * and thread_message_handler counts the message and enrols its author.
 *
 * A stub (threads.federation_status 'stub') has the thread's id and the message's author as
 * creator (none for a message its Group speaks for, nor for a post of a forum hosted here: any
 * member's reply can arrive before the post's own first message). Its parent is the message
 * harmony:parentMessageId names when this channel holds it and it may parent the thread
 * (parentFor), else a "started a thread" notice posted here, as for a standalone thread. It
 * opens as "Thread" and takes the message's text as name once the message is stored: text
 * AutoMod blocks is in no row and no broadcast. A stub whose message is refused goes with it.
 *
 * The thread's ChatThread claims the stub (ThreadActivityHandler): its Create or the Group's
 * Update when one arrives; on a copy, the document at the thread's id, read once the message is
 * stored (fetchStubThread); in a forum hosted here, the Create that arrived before the message
 * and waited for it (heldThreadCreate).
 *
 * A post of a forum hosted here settles under its ChatThread only: the Create that waited for
 * it (heldThreadCreate), by any actor of the instance of the thread's id, else the document read
 * from that id (readPost); its creator is that ChatThread's. The message that opens it settles
 * it when one can be had then (settleStub). The settled post leaves 'stub', so the host's later
 * changes federate, and counts toward the forum's unread state. A post its ChatThread settles is
 * refused only for that ChatThread's tags: before its message is relayed, it goes with it
 * (dropRefusedPost). Settled, it keeps the messages their authors could send there as its
 * creator or as repliers (channelWriteAuthz.ts postMessagesRefused); an opening message it does
 * not keep goes unrelayed. A post whose ChatThread the instance of its id answers is gone (404,
 * 410 or another document) opens as its opener's would: the opener needs SEND_MESSAGES there
 * (mayOpenPost), else the message goes unrelayed with it. It stays a stub with no creator, named
 * by the message's text, its messages relayed, and so does one whose read failed (timeout, 5xx,
 * 429): its ChatThread's Create settles it or removes it with the Group's Delete
 * (dropUnsettledPost); sweepUnsettledPosts settles it the same way, and removes it after
 * UNSETTLED_POST_TTL_MS. A failed read or write refuses nothing: the post waits, once a member
 * who may open it wrote in it; until then a replier's message is to be delivered again, refused
 * before it is stored (admitToPost) or after (requireOpenedPost). A ChatThread settles or claims a
 * stub only when it names the stub's channel under the server's Group (ThreadActivityHandler).
 */

import { randomUUID } from 'crypto';
import { getSupabaseClient } from '../config/supabase.js';
import { AppError } from '../middleware/errorHandler.js';
import { logger } from '../utils/logger.js';
import { sameOrigin, sameUrl } from '../utils/apOrigin.js';
import { SignatureService } from './SignatureService.js';
import {
  mayOpenPost,
  resolveMessageInChannel,
  resolveThreadInChannel,
  THREAD_STUB_STATUS,
} from './channelWriteAuthz.js';
import { FORUM_CHANNEL_TYPE } from './forumFederation.js';

type Supabase = ReturnType<typeof getSupabaseClient>;

/** As resolveThreadInChannel reads a thread's UUID from its id. */
const THREAD_UUID = /\/threads\/([a-f0-9-]{36})/i;
const THREAD_PATH = /^\/threads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** threads_name_length_check. */
const MAX_THREAD_NAME = 100;
/** A stub's name until its first message is stored, and for a message with no text. */
const STUB_NAME = 'Thread';
/** How long a post of a forum hosted here waits unsettled for its ChatThread. */
export const UNSETTLED_POST_TTL_MS = 24 * 3600_000;
/** Read of a post from the instance of its id, response body included. */
const POST_READ_TIMEOUT_MS = 5_000;
/** Unsettled posts each sweepUnsettledPosts pass reads. */
const SWEEP_BATCH = 20;
/** Reads of a post: each pass for its first SWEEP_EAGER_MS, then once per SWEEP_LATER_MS. */
const SWEEP_EAGER_MS = 10 * 60_000;
const SWEEP_LATER_MS = 30 * 60_000;

export interface StubThread {
  id: string;
  /** This call made the row. */
  made: boolean;
  /** The notice this call posted as its parent. */
  noticeId: string | null;
  /** threads.created_by of the row this call made. */
  creatorId?: string | null;
  /** The opening message's author, as whose rename AutoMod judges the stub's name. */
  authorId?: string | null;
}

/**
 * Message `messageId` may parent thread `threadId`: the thread's own "started a thread" notice,
 * or, outside a forum, a message that is no such notice; either one no other thread has as
 * parent. A forum post's parent is its notice, which goes with the post (delete_thread_messages),
 * and a thread's parent takes the thread with it (threads_parent_message_id_fkey).
 */
export async function parentFor(supabase: Supabase, messageId: string, threadId: string): Promise<boolean> {
  const { data: message } = await supabase
    .from('messages')
    .select('id, channel_id, is_system, metadata')
    .eq('id', messageId)
    .maybeSingle();
  if (!message) return false;
  const metadata = message.metadata as Record<string, unknown> | null;
  if (message.is_system === true && metadata?.type === 'thread_created') {
    if (String(metadata.thread_id ?? '').toLowerCase() !== threadId.toLowerCase()) return false;
  } else {
    const { data: channel } = await supabase.from('channels').select('type').eq('id', message.channel_id).maybeSingle();
    if (!channel || Number(channel.type) === FORUM_CHANNEL_TYPE) return false;
  }
  // idx_threads_parent_message.
  const { data: parented, error } = await supabase
    .from('threads')
    .select('id')
    .eq('parent_message_id', messageId);
  return !error && !(parented ?? []).some((t: { id: string }) => t.id !== threadId);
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
 * `authorId` is the message's author, null for one its Group speaks for (`authorName`). `post`:
 * a post of a forum hosted here, which has no creator until it settles. Null when no row could
 * be made; a thread made concurrently is returned as found.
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
    post?: boolean;
  },
): Promise<StubThread | null> {
  const id = stub.threadApId.match(THREAD_UUID)?.[1]?.toLowerCase() ?? randomUUID();
  const name = STUB_NAME;
  const creatorId = stub.post ? null : stub.authorId;

  let parentId = typeof stub.parentRef === 'string'
    ? await resolveMessageInChannel(supabase, stub.parentRef, stub.channelId)
    : null;
  if (parentId && !(await parentFor(supabase, parentId, id))) parentId = null;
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
          ...(creatorId ? { actor_id: creatorId } : stub.authorName ? { actor_name: stub.authorName } : {}),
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
    created_by: creatorId,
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
  return { id, made: true, noticeId, creatorId, authorId: stub.authorId };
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
 * Removes the stored message settleStub refused, and its post while that is still the stub it
 * opened; neither reached another instance. A DELETE of the message queues no Delete
 * (trigger_queue_channel_message_delete_federation reads is_deleted), nor does the stub then
 * holding none (trigger_queue_thread_delete_federation).
 */
export async function dropRefusedPost(supabase: Supabase, stub: StubThread, messageId: string): Promise<void> {
  const { error } = await supabase.from('messages').delete().eq('id', messageId);
  if (error) {
    logger.warn(`First message ${messageId} of refused post ${stub.id} not removed: ${error.message}`);
    return;
  }
  await dropEmptyStub(supabase, stub);
}

/**
 * Removes an unsettled post of a forum hosted here with its messages, which were relayed: the
 * stub holds them, so trigger_queue_thread_delete_federation queues the Group's Delete.
 */
export async function dropUnsettledPost(supabase: Supabase, threadId: string): Promise<void> {
  const { error } = await supabase
    .from('threads')
    .delete()
    .eq('id', threadId)
    .eq('federation_status', THREAD_STUB_STATUS);
  if (error) logger.warn(`Unsettled post ${threadId} not removed: ${error.message}`);
}

/** The name of a stub that stays one, judged as its opening message's author's rename. */
async function nameUnsettled(supabase: Supabase, stub: StubThread, name: string): Promise<void> {
  if (name === STUB_NAME) return;
  let named = supabase.from('threads').update({ name }).eq('id', stub.id).eq('federation_status', THREAD_STUB_STATUS);
  const judgedAs = stub.creatorId ?? stub.authorId;
  if (judgedAs) named = named.setHeader('x-harmony-actor', judgedAs);
  const { error } = await named;
  if (error) logger.warn(`Unsettled post ${stub.id} not named: ${error.message}`);
}

/**
 * The Create of ChatThread `threadApId` that arrived before the post opened. A forum hosted here
 * opens a post with a message; until then the Create rests in ap_activities, where both inboxes
 * store what they verified, under its signer (actor_ap_id). held_chat_thread_creates reads the
 * rows naming the thread (idx_ap_activities_chat_thread_create, 20261214200002); the newest by
 * an actor of the instance of the thread's id is picked: only that instance opens the thread.
 * Throws when the read fails.
 */
export async function heldThreadCreate(
  supabase: Supabase,
  threadApId: string,
): Promise<{ actorUrl: string; activity: any } | null> {
  const { data, error } = await supabase.rpc('held_chat_thread_creates', { p_thread_ap_id: threadApId });
  if (error) throw new Error(`Create of ${threadApId} not read from ap_activities: ${error.message}`);
  const newest = ((data ?? []) as any[])
    .filter((row) => typeof row?.actor_ap_id === 'string' && sameOrigin(row.actor_ap_id, threadApId)
      && row.activity_data && typeof row.activity_data === 'object')
    .reduce<any>((latest, row) => (!latest || String(row.created_at) > String(latest.created_at) ? row : latest), null);
  return newest ? { actorUrl: newest.actor_ap_id, activity: newest.activity_data } : null;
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
 * 'unread': no ChatThread of the post was had; its read failed. 'gone': none was had, and the
 * instance of its id answered 404, 410 or another document, or the id is no thread URL.
 * 'undecided': one was had, and a failed read or write left it unapplied.
 * 'applied-without-opening': applied, and the post does not keep the message that opened it.
 */
type PostOutcome = 'applied' | 'applied-without-opening' | 'refused' | 'unread' | 'gone' | 'undecided';

/** A post's ChatThread applied as its creator's Create; `openingMessage` is not relayed yet. */
async function applyPost(activity: any, serverId: string, openingMessage?: string): Promise<PostOutcome> {
  const { handleThreadActivity } = await import('./ThreadActivityHandler.js');
  const result = await handleThreadActivity(activity, { serverId, keepRefusedPost: true, openingMessage });
  if (result.success) return result.pending ? 'undecided' : result.openingMessageRefused ? 'applied-without-opening' : 'applied';
  if (result.temporary) {
    logger.warn(`Post ${activity?.object?.id} not settled: ${result.error}`);
    return 'undecided';
  }
  logger.info(`Post ${activity?.object?.id} refused with its ChatThread: ${result.error}`);
  return 'refused';
}

/**
 * The ChatThread at `threadApId`, read from the instance that named it (signed as this
 * instance's actor; threadRoutes.ts serves a thread a member opened in a copy to a signer on the
 * server's host), its attributedTo an account of that instance. The read, body included, takes
 * at most POST_READ_TIMEOUT_MS.
 */
async function fetchPost(threadApId: string): Promise<any | 'unread' | 'gone'> {
  if (!isThreadUrl(threadApId)) return 'gone';
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(new Error(`read of ${threadApId} took over ${POST_READ_TIMEOUT_MS} ms`)), POST_READ_TIMEOUT_MS);
  let document: any;
  try {
    const response = await SignatureService.signedApFetch(threadApId, {
      headers: { Accept: 'application/activity+json' },
      timeoutMs: POST_READ_TIMEOUT_MS,
      signal: budget.signal,
    });
    if (!response.ok) {
      logger.info(`Post ${threadApId} not read from its instance: ${response.status}`);
      await response.body?.cancel().catch(() => undefined);
      return response.status === 404 || response.status === 410 ? 'gone' : 'unread';
    }
    document = await response.json();
  } catch (err) {
    logger.info(`Post ${threadApId} not read from its instance: ${(err as Error)?.message ?? err}`);
    // SyntaxError: the whole body was read and is no JSON.
    return err instanceof SyntaxError ? 'gone' : 'unread';
  } finally {
    clearTimeout(timer);
  }
  if (document?.type !== 'ChatThread' || !sameUrl(document.id, threadApId)
      || typeof document.attributedTo !== 'string' || !sameOrigin(document.attributedTo, threadApId)) {
    return 'gone';
  }
  return document;
}

/**
 * Post `threadApId` of server `serverId` hosted here: its ChatThread (`document`, else
 * fetchPost's) applied as the Create of its attributedTo. A refused one stays; the caller
 * removes it.
 */
export async function readPost(
  serverId: string, threadApId: string, openingMessage?: string, document?: any,
): Promise<PostOutcome> {
  document ??= await fetchPost(threadApId);
  if (document === 'unread' || document === 'gone') return document;
  return applyPost({
    '@context': 'https://www.w3.org/ns/activitystreams',
    id: `${threadApId}#read`,
    type: 'Create',
    actor: document.attributedTo,
    published: new Date().toISOString(),
    object: document,
  }, serverId, openingMessage);
}

/**
 * Post `threadApId` settled under its ChatThread: the held Create, else the document at its id
 * (`document` when it is already read). Throws when the held Create could not be read.
 */
async function settleUnderChatThread(
  supabase: Supabase,
  serverId: string,
  threadApId: string,
  openingMessage?: string,
  document?: unknown,
): Promise<PostOutcome> {
  const held = await heldThreadCreate(supabase, threadApId);
  const outcome = held
    // The row's actor is the signer both inboxes verified; the stored body is not read for it.
    ? await applyPost({ ...held.activity, actor: held.actorUrl }, serverId, openingMessage)
    : 'unread';
  if (outcome !== 'unread' && outcome !== 'undecided') return outcome;
  const read = await readPost(serverId, threadApId, openingMessage, document);
  if (read !== 'unread' && read !== 'gone') return read;
  return outcome === 'undecided' ? outcome : read;
}

/** Where the next sweepUnsettledPosts pass resumes: the created_at and id of the last post read. */
let sweepCursor: { createdAt: string; id: string } | null = null;
/** When each unsettled post was last read by a pass. */
const sweepReadAt = new Map<string, number>();

/** Forgets the sweep's position and read times. */
export function resetUnsettledPostSweep(): void {
  sweepCursor = null;
  sweepReadAt.clear();
}

/** The settle of unsettled post `stub` (settleStub) once more. 'waits' when no ChatThread was had or a read failed. */
async function settleWaitingPost(supabase: Supabase, stub: { ap_id: string }, serverId: string): Promise<'settled' | 'refused' | 'waits'> {
  const outcome = await settleUnderChatThread(supabase, serverId, stub.ap_id);
  if (outcome === 'applied' || outcome === 'applied-without-opening') return 'settled';
  return outcome === 'refused' ? 'refused' : 'waits';
}

/**
 * Unsettled posts of forums hosted here (settleStub), SWEEP_BATCH a pass in created_at order,
 * each pass resuming after the last post the previous one read and starting over past the
 * newest. A post is settled again (settleWaitingPost) each pass for its first SWEEP_EAGER_MS and
 * once per SWEEP_LATER_MS after; it goes with its messages when its ChatThread is refused or
 * UNSETTLED_POST_TTL_MS has passed. A failed read refuses nothing. A pass reads idx_threads_stub.
 */
export async function sweepUnsettledPosts(supabase: Supabase, now = Date.now()): Promise<void> {
  let query = supabase
    .from('threads')
    .select(`id, ap_id, created_at,
      channel:channels!threads_channel_id_fkey!inner(type, server:servers!channels_server_id_fkey!inner(id, is_local_server))`)
    .eq('federation_status', THREAD_STUB_STATUS)
    .eq('channel.type', FORUM_CHANNEL_TYPE)
    .eq('channel.server.is_local_server', true)
    .lt('created_at', new Date(now - 60_000).toISOString());
  if (sweepCursor) {
    const at = `"${sweepCursor.createdAt}"`;
    query = query.or(`created_at.gt.${at},and(created_at.eq.${at},id.gt.${sweepCursor.id})`);
  }
  const { data: stubs, error } = await query
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(SWEEP_BATCH);
  if (error) {
    logger.warn(`Unsettled posts not read: ${error.message}`);
    return;
  }
  const batch = (stubs ?? []) as any[];
  const last = batch[batch.length - 1];
  sweepCursor = batch.length === SWEEP_BATCH && last ? { createdAt: last.created_at, id: last.id } : null;

  for (const stub of batch) {
    const serverId = stub.channel?.server?.id;
    const age = now - Date.parse(stub.created_at);
    if (!serverId || !(age >= 0) || typeof stub.ap_id !== 'string') continue;
    if (age >= UNSETTLED_POST_TTL_MS) {
      logger.info(`Post ${stub.id} removed: no ChatThread settled it in ${UNSETTLED_POST_TTL_MS / 3600_000} h`);
      await dropUnsettledPost(supabase, stub.id);
      sweepReadAt.delete(stub.id);
      continue;
    }
    const readAt = sweepReadAt.get(stub.id);
    if (age >= SWEEP_EAGER_MS && readAt !== undefined && now - readAt < SWEEP_LATER_MS) continue;
    sweepReadAt.set(stub.id, now);
    try {
      const outcome = await settleWaitingPost(supabase, stub, serverId);
      if (outcome === 'refused') await dropUnsettledPost(supabase, stub.id);
      if (outcome !== 'waits') sweepReadAt.delete(stub.id);
    } catch (err) {
      logger.warn(`Post ${stub.id} not settled: ${(err as Error)?.message ?? err}`);
    }
  }
  for (const [id, at] of sweepReadAt) {
    if (now - at > UNSETTLED_POST_TTL_MS) sweepReadAt.delete(id);
  }
}

/**
 * After message `messageId` that opened stub `stub` is stored (`content`): the thread's
 * ChatThread, where one can be had now, else the message's text as the stub's name. `forum`: the
 * channel is a forum. False when the caller removes the message, which it relays to no instance
 * (dropRefusedPost): with its post, a post of a forum hosted here its ChatThread refused; alone,
 * from a post that settled and does not keep it. A post whose settle fails on a read or write
 * waits unsettled for the sweep. `postDocument`: the ChatThread admitToPost read.
 */
export async function settleStub(
  supabase: Supabase,
  stub: StubThread,
  ctx: {
    serverId: string; channelId: string; hosted: boolean; forum: boolean; threadApId: string;
    messageId: string; content: unknown; postDocument?: unknown;
  },
): Promise<boolean> {
  if (!stub.made) return true;
  const name = stubName(ctx.content);
  if (ctx.hosted && ctx.forum) {
    try {
      const outcome = await settleUnderChatThread(supabase, ctx.serverId, ctx.threadApId, ctx.messageId, ctx.postDocument);
      if (outcome === 'applied') return true;
      if (outcome === 'refused' || outcome === 'applied-without-opening') return false;
      if (outcome === 'gone' && stub.authorId
          && await mayOpenPost(supabase, stub.authorId, ctx.serverId, ctx.channelId) === false) {
        logger.info(`Post ${ctx.threadApId} refused: its instance has no ChatThread of it, and its opener lacks SEND_MESSAGES`);
        return false;
      }
    } catch (err) {
      logger.warn(`Post ${ctx.threadApId} not settled: ${(err as Error)?.message ?? err}`);
    }
    // Unsettled until its ChatThread is had (sweepUnsettledPosts); named by its text meanwhile.
    await nameUnsettled(supabase, stub, name);
    return true;
  }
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
  return true;
}

interface ForumPost {
  threadId: string;
  serverId: string;
  channelId: string;
}

/** Post `threadId` is settled, or a member who may open it (mayOpenPost) wrote in it. */
async function postOpened(supabase: Supabase, post: ForumPost): Promise<boolean> {
  const { data: thread } = await supabase
    .from('threads').select('federation_status').eq('id', post.threadId).maybeSingle();
  if (thread?.federation_status !== THREAD_STUB_STATUS) return true;
  const { data: messages, error } = await supabase
    .from('messages').select('user_id').eq('thread_id', post.threadId).not('user_id', 'is', null);
  if (error) return true;
  for (const author of new Set((messages ?? []).map((m: { user_id: string }) => m.user_id))) {
    if (await mayOpenPost(supabase, author, post.serverId, post.channelId) !== false) return true;
  }
  return false;
}

/** A 503: the sending instance delivers the message again, to the settled post. */
const postNotOpen = () =>
  new AppError(503, 'The post is not open: no ChatThread of it was read, and no member who may open it wrote in it');

/**
 * Before a message of `authorId` to an unsettled post of a forum hosted here is stored: its
 * insert notifies people, and bots read the row. An author who may open the post (mayOpenPost)
 * goes on, and one who may not where postOpened holds (`threadId`: a post held here) or the
 * post's Create waits (heldThreadCreate). Else a post held here throws a 503, and one not held
 * is read now: its ChatThread goes to settleStub, 'gone' refuses the message for good, a failed
 * read throws a 503.
 */
export async function admitToPost(
  supabase: Supabase,
  post: Omit<ForumPost, 'threadId'> & { threadId: string | null; threadApId: string },
  authorId: string,
): Promise<any | 'gone' | undefined> {
  const { threadId } = post;
  if (await mayOpenPost(supabase, authorId, post.serverId, post.channelId) !== false) return undefined;
  if (threadId) {
    if (await postOpened(supabase, { ...post, threadId })) return undefined;
    throw postNotOpen();
  }
  if (await heldThreadCreate(supabase, post.threadApId).catch(() => null)) return undefined;
  const document = await fetchPost(post.threadApId);
  if (document === 'unread') throw postNotOpen();
  if (document === 'gone') logger.info(`Post ${post.threadApId} refused: its instance has no ChatThread of it, and its opener lacks SEND_MESSAGES`);
  return document;
}

/**
 * For message `messageId` stored in unsettled post `threadId` of a forum hosted here, before it
 * is relayed: where postOpened does not hold, the message goes, the post with it when it holds
 * no other, and a 503 is thrown. What admitToPost read has changed since, or a read failed.
 */
export async function requireOpenedPost(supabase: Supabase, post: ForumPost, messageId: string): Promise<void> {
  if (await postOpened(supabase, post)) return;
  await dropRefusedPost(supabase, { id: post.threadId, made: true, noticeId: null }, messageId);
  throw postNotOpen();
}
