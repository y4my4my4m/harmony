// A deleted thread takes its messages, both directions (delete_thread_messages, migration
// 20261203100001).
//
// Hosted here (the private server, the peer's user an accepted member):
//   - fx_alice deletes her thread of two messages through PostgREST: the thread and both
//     messages are gone. A Delete of each message and the thread's Delete are read off
//     federation_jobs (JobTap) and handed to their handlers, as the worker would after BullMQ,
//     and the peer's shared inbox receives the Group's Delete of each message and of the
//     ChatThread: an instance that keeps the messages of a deleted thread is told of each.
//
// Hosted by the peer (its Group, fx_bob a member of the copy):
//   - the Group's Delete of a copy's thread removes it with the peer user's message and
//     fx_bob's reply in it, leaves the channel's notice, and queues no Delete back.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { JobTap } from './outboundFederation.ts'
import { deliver } from './groupActor.ts'
import type { EmptyThreadContext } from './emptyThread.ts'

const AS = 'https://www.w3.org/ns/activitystreams'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function caseThreadDeleteMessages(ctx: EmptyThreadContext): Promise<void> {
  console.log('\nDeleted threads -> their messages go with them here, and with the Group\'s Delete on a copy')
  const { db, peer, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const group = `https://${ctx.instanceDomain}/servers/${ids.hostedServer}`
  const hasThread = async (id: string) =>
    !!(await db.from('threads').select('id').eq('id', id).maybeSingle()).data
  const rows = async (list: string[]) =>
    (await db.from('messages').select('id').in('id', list)).data?.length ?? -1

  const fed = await db.from('servers').update({ federation_enabled: true }).eq('id', ids.hostedServer)
  assert(!fed.error, 'federate the hosted server', fed.error?.message)

  const leftRows: string[] = []
  const leftThreads: string[] = []
  const tap = await JobTap.open(process.env.HMFED_PROJECT ?? 'hmfed')
  try {
    // Hosted here ---------------------------------------------------------------------------
    const alice = ctx.asUser(ids.aliceAuth)
    const { data: hostedThread, error: createError } = await alice.rpc('create_channel_thread', {
      p_channel_id: ids.hostedChannel, p_name: 'Deleted with its messages',
    })
    assert(!createError && hostedThread, 'fx_alice starts a thread in the hosted channel', createError?.message)
    leftThreads.push(hostedThread)
    const { data: notice } = await db.from('threads').select('parent_message_id').eq('id', hostedThread).maybeSingle()
    if (notice?.parent_message_id) leftRows.push(notice.parent_message_id)
    const first = crypto.randomUUID()
    const second = crypto.randomUUID()
    leftRows.push(first, second)
    const wrote = await alice.from('messages').insert([
      { id: first, channel_id: ids.hostedChannel, thread_id: hostedThread, user_id: ids.alice, content: [{ type: 'text', text: 'first of two' }] },
      { id: second, channel_id: ids.hostedChannel, thread_id: hostedThread, user_id: ids.alice, content: [{ type: 'text', text: 'second of two' }] },
    ])
    assert(!wrote.error, 'and writes two messages in it', wrote.error?.message)

    const removed = await alice.from('threads').delete().eq('id', hostedThread).select('id')
    eq(removed.data?.length, 1, 'fx_alice deletes the thread')
    eq(await rows([first, second]), 0, 'its two messages are gone')

    const messageJobs = [
      await tap.take((j) => j.name === 'federate-channel-message-delete' && j.data?.message_id === first),
      await tap.take((j) => j.name === 'federate-channel-message-delete' && j.data?.message_id === second),
    ]
    const threadJob = await tap.take((j) => j.name === 'federate-thread' && j.data?.type === 'delete' && j.data?.thread_id === hostedThread)
    assert(messageJobs[0] && messageJobs[1], 'a Delete of each message is queued')
    assert(threadJob, 'and the thread\'s Delete')

    const n = peer.captured.length
    const { handleChannelMessageDeleteJob } = await backend('queue/handlers/channelMessageHandler.ts')
    for (const job of messageJobs) if (job) await handleChannelMessageDeleteJob(job.data)
    if (threadJob) {
      const { handleThreadJob } = await backend('queue/handlers/threadHandler.ts')
      await handleThreadJob(threadJob.data)
    }
    const expected = [
      `https://${ctx.instanceDomain}/messages/${first}`,
      `https://${ctx.instanceDomain}/messages/${second}`,
      `https://${ctx.instanceDomain}/threads/${hostedThread}`,
    ]
    const deletes = () => peer.captured.slice(n)
      .filter((c) => c.url === '/inbox')
      .map((c) => JSON.parse(c.raw.toString('utf-8')))
      .filter((body) => body.type === 'Delete')
    const objectOf = (body: { object?: string | { id?: string } }) =>
      typeof body.object === 'string' ? body.object : body.object?.id
    for (let i = 0; i < 50 && !expected.every((url) => deletes().some((body) => objectOf(body) === url)); i++) await sleep(100)
    const received = deletes().filter((body) => expected.includes(objectOf(body) ?? ''))
    eq(received.map(objectOf).sort().join(' '), [...expected].sort().join(' '),
      'the peer\'s shared inbox receives one Delete of each message and one of the ChatThread')
    eq([...new Set(received.map((body) => body.actor))].join(' '), group, 'each is the Group\'s')

    // Hosted by the peer ----------------------------------------------------------------------
    const peerThread = crypto.randomUUID()
    const peerNotice = crypto.randomUUID()
    const peerMessage = crypto.randomUUID()
    const bobReply = crypto.randomUUID()
    leftRows.push(peerNotice, peerMessage, bobReply)
    leftThreads.push(peerThread)
    const noticeRow = await db.from('messages').insert({
      id: peerNotice, channel_id: ids.remoteChannel, is_system: true, content: [{ type: 'text', text: 'started a thread' }],
      metadata: { type: 'thread_created', standalone: true, thread_id: peerThread, actor_id: ids.remote },
    })
    assert(!noticeRow.error, 'seed the copy\'s thread notice', noticeRow.error?.message)
    const thread = await db.from('threads').insert({
      id: peerThread, channel_id: ids.remoteChannel, parent_message_id: peerNotice, name: 'Peer thread of two',
      created_by: ids.remote, ap_id: `${peer.base}/threads/${peerThread}`,
    })
    assert(!thread.error, 'seed a thread of the peer\'s user in the copy', thread.error?.message)
    const messages = await db.from('messages').insert([
      { id: peerMessage, channel_id: ids.remoteChannel, thread_id: peerThread, user_id: ids.remote,
        content: [{ type: 'text', text: 'peer wrote' }], metadata: { federated: true, ap_id: `${peer.base}/messages/${peerMessage}` } },
      { id: bobReply, channel_id: ids.remoteChannel, thread_id: peerThread, user_id: ids.bob,
        content: [{ type: 'text', text: 'bob replied' }], metadata: {} },
    ])
    assert(!messages.error, 'holding a message of the peer\'s user and a reply of fx_bob', messages.error?.message)

    const body = JSON.stringify({
      '@context': AS,
      id: `${peer.groupUrl}/activities/delete-${crypto.randomUUID()}`,
      type: 'Delete',
      actor: peer.groupUrl,
      object: { type: 'ChatThread', id: `${peer.base}/threads/${peerThread}`, context: `${peer.groupUrl}/channels/${ids.remoteChannel}` },
    })
    eq(await deliver(ctx.post, ctx.signedHeaders, `${ctx.localUrl}/inbox`, body, peer.groupKey.privateKey, `${peer.groupUrl}#main-key`),
      202, 'the Group\'s Delete of the copy\'s thread is taken (202)')
    eq(await hasThread(peerThread), false, 'the copy\'s thread is gone')
    eq(await rows([peerMessage, bobReply]), 0, 'with both messages in it')
    eq(await rows([peerNotice]), 1, 'the text channel keeps its notice')
    eq(await tap.take((j) => (j.name === 'federate-thread' && j.data?.thread_id === peerThread)
      || (j.name === 'federate-channel-message-delete' && (j.data?.message_id === peerMessage || j.data?.message_id === bobReply)), 2000), null,
      'the copy queues no Delete back')
  } finally {
    tap.close()
    await db.from('threads').delete().in('id', leftThreads)
    await db.from('messages').delete().in('id', leftRows)
  }
}
