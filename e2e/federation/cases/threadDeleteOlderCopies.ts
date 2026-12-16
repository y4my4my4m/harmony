// A deleted thread's messages on member instances before 1.9.10 (queue/handlers/threadHandler.ts,
// federation_deleted_thread_messages, migration 20261214200002).
//
// Hosted here (the private server, the peer's user an accepted member). The peer's version is the
// one its federated_instances row names, as a NodeInfo read records it:
//   - Harmony 1.9.9: fx_alice deletes her thread holding her message and one of the peer's user;
//     the thread's Delete job queues the Group's Delete of each message, under the id it arrived
//     with, then the ChatThread's with harmony:withMessages true, which the delivery queue's pass
//     sends in that order (cases/threadDeletePacing.ts). A copy before 1.9.10 keeps a deleted
//     thread's messages in the channel otherwise;
//   - Harmony 1.9.10: the same sends the ChatThread's Delete alone, at once;
//   - a thread Delete job queued before the upgrade names no keeps_messages: its ChatThread's
//     Delete says harmony:withMessages false, as that host kept the messages.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import { JobTap } from './outboundFederation.ts'

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  raw: Buffer
}

export interface ThreadDeleteOlderCopiesContext {
  db: SupabaseClient
  peer: { base: string; captured: Captured[] }
  instanceDomain: string
  backendRoot: string
  asUser: (authUserId: string) => SupabaseClient
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; aliceAuth: string; remote: string; hostedServer: string; hostedChannel: string }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function caseThreadDeleteOlderCopies(ctx: ThreadDeleteOlderCopiesContext): Promise<void> {
  console.log('\nThread delete, older copies -> a copy before 1.9.10 is told of each message the thread took')
  const { db, peer, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')
  const { DeliveryQueue } = await backend('activitypub/DeliveryQueue.ts')
  const peerHost = new URL(peer.base).host
  const group = `https://${ctx.instanceDomain}/servers/${ids.hostedServer}`
  const { data: before } = await db.from('federated_instances').select('*').eq('domain', peerHost).maybeSingle()
  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  const leftThreads: string[] = []
  const leftRows: string[] = []

  const peerRuns = async (version: string) => {
    const at = new Date().toISOString()
    const row = {
      domain: peerHost, software: 'harmony', version,
      metadata: { software_source: 'nodeinfo', nodeinfo_read_at: at, software_checked_at: at },
    }
    const { error } = await db.from('federated_instances').upsert(row, { onConflict: 'domain' })
    assert(!error, `the peer's NodeInfo names Harmony ${version}`, error?.message)
    const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
    forgetInstanceSoftware(peerHost)
  }
  const deletesTo = (from: number) => peer.captured.slice(from)
    .filter((c) => c.url === '/inbox')
    .map((c) => JSON.parse(c.raw.toString('utf-8')))
    .filter((body) => body.type === 'Delete')
  const objectOf = (body: { object?: string | { id?: string } }) => (typeof body.object === 'string' ? body.object : body.object?.id)

  // fx_alice's thread holding her message and one the peer's user sent.
  const deleteThread = async () => {
    const alice = ctx.asUser(ids.aliceAuth)
    const { data: thread, error } = await alice.rpc('create_channel_thread', { p_channel_id: ids.hostedChannel, p_name: 'Gone with its messages' })
    assert(!error && thread, 'fx_alice starts a thread in #general', error?.message)
    leftThreads.push(thread)
    const { data: parent } = await db.from('threads').select('parent_message_id').eq('id', thread).maybeSingle()
    if (parent?.parent_message_id) leftRows.push(parent.parent_message_id)
    const own = crypto.randomUUID()
    const theirs = crypto.randomUUID()
    const theirsApId = `${peer.base}/messages/${crypto.randomUUID()}`
    leftRows.push(own, theirs)
    const wrote = await db.from('messages').insert([
      { id: own, channel_id: ids.hostedChannel, thread_id: thread, user_id: ids.alice, content: [{ type: 'text', text: 'mine' }] },
      { id: theirs, channel_id: ids.hostedChannel, thread_id: thread, user_id: ids.remote, content: [{ type: 'text', text: 'theirs' }],
        federation_status: 'completed', metadata: { federated: true, ap_id: theirsApId } },
    ])
    assert(!wrote.error, 'holding fx_alice\'s message and the peer user\'s', wrote.error?.message)
    await tap.sync()
    const removed = await alice.from('threads').delete().eq('id', thread).select('id')
    eq(removed.data?.length, 1, 'fx_alice deletes the thread')
    const job = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'delete' && j.data?.thread_id === thread)
    eq(job?.data?.keeps_messages, false, 'its Delete is queued naming its messages as gone')
    const { data: record } = await db.from('federation_deleted_thread_messages').select('thread_id').eq('thread_id', thread).maybeSingle()
    assert(record, 'and the messages it took are recorded')
    const n = peer.captured.length
    if (job) await handleThreadJob(job.data)
    const threadUrl = `https://${ctx.instanceDomain}/threads/${thread}`
    const ownUrl = `https://${ctx.instanceDomain}/messages/${own}`
    // Paced Deletes wait in federation_delivery_queue, one due every 2 s.
    for (let i = 0; i < 40 && !deletesTo(n).some((b) => objectOf(b) === threadUrl); i++) {
      await DeliveryQueue.processQueue()
      await sleep(250)
    }
    await sleep(300)
    const received = deletesTo(n).filter((b) => [threadUrl, ownUrl, theirsApId].includes(objectOf(b) ?? ''))
    const record2 = await db.from('federation_deleted_thread_messages').select('thread_id').eq('thread_id', thread).maybeSingle()
    return {
      threadUrl,
      ownUrl,
      theirsApId,
      objects: received.map(objectOf).sort(),
      last: objectOf(received[received.length - 1] ?? {}),
      actors: [...new Set(received.map((b) => b.actor))],
      withMessages: received.find((b) => objectOf(b) === threadUrl)?.object?.['harmony:withMessages'],
      recordLeft: !!record2.data,
    }
  }

  try {
    const fed = await db.from('servers').update({ federation_enabled: true }).eq('id', ids.hostedServer)
    assert(!fed.error, 'federate the hosted server', fed.error?.message)

    await peerRuns('1.9.9')
    const older = await deleteThread()
    eq(older.objects.join(' '), [older.ownUrl, older.theirsApId, older.threadUrl].sort().join(' '),
      'a peer on 1.9.9 receives the Delete of each message, under the id it arrived with, and of the ChatThread')
    eq(older.last, older.threadUrl, 'the ChatThread\'s last: the messages go while the thread stands')
    eq(older.actors.join(' '), group, 'each is the Group\'s')
    eq(older.withMessages, true, 'the ChatThread\'s names its messages as gone')
    eq(older.recordLeft, false, 'and the record of its messages is removed')

    await peerRuns('1.9.10')
    const newer = await deleteThread()
    eq(newer.objects.join(' '), newer.threadUrl, 'a peer on 1.9.10 receives the ChatThread\'s Delete alone')
    eq(newer.withMessages, true, 'naming its messages as gone')

    // A job queued before the upgrade.
    const queued = crypto.randomUUID()
    const n = peer.captured.length
    await handleThreadJob({ type: 'delete', thread_id: queued, ap_id: null, channel_id: ids.hostedChannel, server_id: ids.hostedServer })
    const queuedUrl = `https://${ctx.instanceDomain}/threads/${queued}`
    for (let i = 0; i < 50 && !deletesTo(n).some((b) => objectOf(b) === queuedUrl); i++) await sleep(100)
    const old = deletesTo(n).find((b) => objectOf(b) === queuedUrl)
    eq(old?.object?.['harmony:withMessages'], false, 'a Delete job queued before 1.9.10 names the thread\'s messages as kept')
  } finally {
    tap.close()
    if (before) await db.from('federated_instances').upsert(before, { onConflict: 'domain' })
    else await db.from('federated_instances').delete().eq('domain', peerHost)
    const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
    forgetInstanceSoftware(peerHost)
    if (leftThreads.length) await db.from('threads').delete().in('id', leftThreads)
    if (leftThreads.length) await db.from('federation_deleted_thread_messages').delete().in('thread_id', leftThreads)
    if (leftRows.length) await db.from('messages').delete().in('id', leftRows)
  }
}
