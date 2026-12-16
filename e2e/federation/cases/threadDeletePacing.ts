// A deleted thread's Deletes to a member instance before 1.9.10 wait in federation_delivery_queue,
// paced (queue/handlers/threadHandler.ts, DeliveryQueue.pace), and the version deciding it is the
// instance's NodeInfo at most an hour old (instanceSoftware.ts harmonyHostsSince). Delivered and
// cancelled rows go three days after they were queued (DeliveryQueue.pruneFinished).
//
// Hosted here (the private server, the peer's user an accepted member). The peer serves no
// NodeInfo: a read of it goes unanswered.
//   - the peer's row names Harmony 1.9.10, read two hours ago: the thread's Delete job reads its
//     NodeInfo again, unanswered, and counts it as older. Nothing reaches the peer at once: the
//     Delete of each of the thread's three messages, then the ChatThread's, are queued at the
//     lowest priority, one due every 2 s, and sent by the queue's pass in that order;
//   - a delivery of priority 5 due beside them leaves first in the pass;
//   - the peer's row read half an hour ago is not read again: the ChatThread's Delete alone, at once;
//   - of rows queued four days ago, delivered and cancelled ones are pruned, pending and failed
//     ones stay, as does a delivered row of two days ago.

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

export interface ThreadDeletePacingContext {
  db: SupabaseClient
  peer: { base: string; captured: Captured[] }
  instanceDomain: string
  backendRoot: string
  asUser: (authUserId: string) => SupabaseClient
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; aliceAuth: string; hostedServer: string; hostedChannel: string }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function caseThreadDeletePacing(ctx: ThreadDeletePacingContext): Promise<void> {
  console.log('\nThread delete, paced -> an older copy\'s message Deletes leave through the queue, after live deliveries')
  const { db, peer, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')
  const { DeliveryQueue } = await backend('activitypub/DeliveryQueue.ts')
  const { forgetInstanceSoftware } = await backend('activitypub/instanceSoftware.ts')
  const peerHost = new URL(peer.base).host
  const peerDomain = new URL(peer.base).hostname
  const group = `https://${ctx.instanceDomain}/servers/${ids.hostedServer}`
  const { data: before } = await db.from('federated_instances').select('*').eq('domain', peerHost).maybeSingle()
  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  const leftThreads: string[] = []
  const leftRows: string[] = []
  const queueRows: string[] = []

  const peerRead = async (hoursAgo: number) => {
    const at = new Date(Date.now() - hoursAgo * 3600_000).toISOString()
    const { error } = await db.from('federated_instances').upsert({
      domain: peerHost, software: 'harmony', version: '1.9.10',
      metadata: { software_source: 'nodeinfo', nodeinfo_read_at: at, software_checked_at: at },
    }, { onConflict: 'domain' })
    assert(!error, `the peer's NodeInfo named Harmony 1.9.10 ${hoursAgo} h ago`, error?.message)
    forgetInstanceSoftware(peerHost)
    return at
  }
  const bodiesFrom = (from: number) => peer.captured.slice(from)
    .filter((c) => c.url === '/inbox')
    .map((c) => JSON.parse(c.raw.toString('utf-8')))
  const objectOf = (body: { object?: string | { id?: string } }) => (typeof body.object === 'string' ? body.object : body.object?.id)
  const paced = async () => ((await db.from('federation_delivery_queue')
    .select('id, status, priority, attempts, next_attempt_at, sender_server_id, activity_data')
    .eq('target_inbox_url', `${peer.base}/inbox`).eq('priority', 10).order('next_attempt_at', { ascending: true })).data ?? []) as any[]

  // fx_alice's thread holding three of her messages, deleted; its job run here.
  const deleteThread = async (name: string, inline: boolean) => {
    const alice = ctx.asUser(ids.aliceAuth)
    const { data: thread, error } = await alice.rpc('create_channel_thread', { p_channel_id: ids.hostedChannel, p_name: name })
    assert(!error && thread, `fx_alice starts "${name}" in #general`, error?.message)
    leftThreads.push(thread)
    const { data: parent } = await db.from('threads').select('parent_message_id').eq('id', thread).maybeSingle()
    if (parent?.parent_message_id) leftRows.push(parent.parent_message_id)
    const messages = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    leftRows.push(...messages)
    const wrote = await db.from('messages').insert(messages.map((id, i) => ({
      id, channel_id: ids.hostedChannel, thread_id: thread, user_id: ids.alice, content: [{ type: 'text', text: `reply ${i}` }],
    })))
    assert(!wrote.error, 'holding three of her messages', wrote.error?.message)
    await tap.sync()
    const removed = await alice.from('threads').delete().eq('id', thread).select('id')
    eq(removed.data?.length, 1, `fx_alice deletes "${name}"`)
    const job = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'delete' && j.data?.thread_id === thread)
    assert(job, 'its Delete job is queued')
    const n = peer.captured.length
    if (job) await handleThreadJob(job.data)
    const threadUrl = `https://${ctx.instanceDomain}/threads/${thread}`
    for (let i = 0; i < 50 && inline && !bodiesFrom(n).some((b) => objectOf(b) === threadUrl); i++) await sleep(100)
    await sleep(500)
    return { n, threadUrl, messageUrls: messages.map((id) => `https://${ctx.instanceDomain}/messages/${id}`) }
  }

  try {
    const fed = await db.from('servers').update({ federation_enabled: true }).eq('id', ids.hostedServer)
    assert(!fed.error, 'federate the hosted server', fed.error?.message)

    // Read two hours ago: read again, unanswered, so older.
    const readAt = await peerRead(2)
    const stale = await deleteThread('Paced away', false)
    const { data: row } = await db.from('federated_instances').select('version, metadata').eq('domain', peerHost).maybeSingle()
    assert(Date.parse(row?.metadata?.software_checked_at) > Date.now() - 60_000, 'the job read the peer\'s NodeInfo again', row?.metadata)
    eq(row?.metadata?.nodeinfo_read_at, readAt, 'which went unanswered')
    const stalePaced = [...stale.messageUrls, stale.threadUrl]
    eq(bodiesFrom(stale.n).map(objectOf).filter((o) => stalePaced.includes(o ?? '')).length, 0, 'nothing reaches the peer at once')

    const rows = (await paced()).filter((r) => stalePaced.includes(objectOf(r.activity_data) ?? ''))
    queueRows.push(...rows.map((r) => r.id))
    eq(rows.length, 4, 'the Delete of each of its three messages and the ChatThread\'s wait in the delivery queue')
    assert(rows.every((r) => r.status === 'pending' && r.attempts === 0 && r.sender_server_id === ids.hostedServer
      && r.activity_data?.actor === group && r.activity_data?.type === 'Delete'),
    'pending, unattempted, each the Group\'s Delete', rows)
    eq(objectOf(rows[3]?.activity_data ?? {}), stale.threadUrl, 'the ChatThread\'s last')
    eq(rows[3]?.activity_data?.object?.['harmony:withMessages'], true, 'naming its messages as gone')
    const due = rows.map((r) => Date.parse(r.next_attempt_at))
    eq(due.slice(1).map((t, i) => t - due[i]).join(','), '2000,2000,2000', 'one due every 2 s: 30 a minute')

    // A delivery of priority 5 due beside them.
    const liveId = crypto.randomUUID()
    const liveObject = `https://${ctx.instanceDomain}/messages/${crypto.randomUUID()}`
    const live = await db.from('federation_delivery_queue').insert({
      id: liveId, target_inbox_url: `${peer.base}/inbox`, target_domain: peerDomain, sender_server_id: ids.hostedServer,
      activity_data: {
        '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${ctx.instanceDomain}/activities/${crypto.randomUUID()}`,
        type: 'Delete', actor: group, object: liveObject,
      },
      priority: 5, status: 'pending', attempts: 1, max_attempts: 17, next_attempt_at: new Date(Date.now() - 1000).toISOString(),
    })
    assert(!live.error, 'a retry of priority 5 to the peer is due', live.error?.message)
    queueRows.push(liveId)
    // Due now, in their order.
    for (const [k, r] of rows.entries()) {
      await db.from('federation_delivery_queue').update({ next_attempt_at: new Date(Date.now() - 60_000 + k).toISOString() }).eq('id', r.id)
    }

    const n = peer.captured.length
    await DeliveryQueue.processQueue()
    const passed = bodiesFrom(n).map(objectOf)
      .filter((o): o is string => typeof o === 'string' && (o === liveObject || stalePaced.includes(o)))
    eq(passed[0], liveObject, 'the queue\'s pass sends the retry first')
    eq([...passed.slice(1, 4)].sort().join(' '), [...stale.messageUrls].sort().join(' '), 'then each message Delete')
    eq(passed[4], stale.threadUrl, 'then the ChatThread\'s')
    const after = (await paced()).filter((r) => rows.some((x) => x.id === r.id))
    eq(after.map((r) => r.status).join(','), 'delivered,delivered,delivered,delivered', 'and marks them delivered')

    // Read half an hour ago: not read again.
    const freshAt = await peerRead(0.5)
    const fresh = await deleteThread('Not paced', true)
    const { data: kept } = await db.from('federated_instances').select('metadata').eq('domain', peerHost).maybeSingle()
    eq(kept?.metadata?.software_checked_at, freshAt, 'a NodeInfo read half an hour old is not read again')
    eq(bodiesFrom(fresh.n).map(objectOf).join(' '), fresh.threadUrl, 'the peer on 1.9.10 receives the ChatThread\'s Delete')
    eq((await paced()).filter((r) => [...fresh.messageUrls, fresh.threadUrl].includes(objectOf(r.activity_data) ?? '')).length, 0,
      'and nothing is queued')

    // Rows queued four days ago, and one two days ago.
    const old = new Date(Date.now() - 4 * 24 * 3600_000).toISOString()
    const recent = new Date(Date.now() - 2 * 24 * 3600_000).toISOString()
    const finished = ['delivered', 'cancelled', 'pending', 'failed', 'delivered'].map((status, k) => ({
      id: crypto.randomUUID(), target_inbox_url: `${peer.base}/inbox`, target_domain: peerDomain, sender_server_id: ids.hostedServer,
      activity_data: { type: 'Delete' }, priority: 5, status, attempts: 1, max_attempts: 17,
      created_at: k === 4 ? recent : old, last_attempt_at: k === 4 ? recent : old,
      next_attempt_at: new Date(Date.now() + 3600_000).toISOString(),
    }))
    const seeded = await db.from('federation_delivery_queue').insert(finished)
    assert(!seeded.error, 'seed rows queued four days ago, delivered, cancelled, pending and failed, and one delivered two days ago', seeded.error?.message)
    queueRows.push(...finished.map((r) => r.id))
    const pruned = await DeliveryQueue.pruneFinished()
    assert(pruned >= 2, 'the prune deletes finished rows', pruned)
    const { data: kept4 } = await db.from('federation_delivery_queue').select('id, status, created_at').in('id', finished.map((r) => r.id))
    eq((kept4 ?? []).map((r: any) => `${r.status}:${r.created_at === null ? '?' : Date.parse(r.created_at) < Date.now() - 3 * 24 * 3600_000}`)
      .sort().join(' '), 'delivered:false failed:true pending:true', 'the old delivered and cancelled rows go; the others stay')
  } finally {
    tap.close()
    if (before) await db.from('federated_instances').upsert(before, { onConflict: 'domain' })
    else await db.from('federated_instances').delete().eq('domain', peerHost)
    forgetInstanceSoftware(peerHost)
    if (queueRows.length) await db.from('federation_delivery_queue').delete().in('id', queueRows)
    if (leftThreads.length) await db.from('threads').delete().in('id', leftThreads)
    if (leftThreads.length) await db.from('federation_deleted_thread_messages').delete().in('thread_id', leftThreads)
    if (leftRows.length) await db.from('messages').delete().in('id', leftRows)
  }
}
