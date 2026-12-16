// The retry worker's pass over federation_delivery_queue by instance (federation-backend
// DeliveryQueue.processQueue, federation_due_deliveries, federation_paced_hold,
// federation_paced_after; migration 20261217100006). Each instance here is an inbox this case
// serves on its own port of the peer's host name, so another origin.
//   - an instance answering 503 with 300 paced rows overdue by hours, beside one with 30 due a
//     minute ago: the first pass gives the second its 15 and tries the first's oldest row alone,
//     whose 299 untried rows then follow its next attempt; the second pass gives the second its
//     other 15 and the first nothing;
//   - an endpoint marked dead: its 40 paced rows fail together, nothing sent;
//   - outbound federation off for one pass: the 5 paced rows due are cancelled, the 5 later ones
//     stay and leave once it is on;
//   - live retries: 20 due to one instance leave 15 in a pass; of 6 due to a port nobody listens
//     on, the first is tried and the lane stops;
//   - five ports nobody listens on, 20 older live retries each: one pass still delivers another
//     instance's three;
//   - a thread's Deletes paced to an inbox that answers the second one 503: the rows after it,
//     the ChatThread's last, follow its retry; another thread's Deletes paced then start at once
//     and leave on the next pass; once the retry is due the held ones leave in their order;
//   - fx_bob joins and leaves a voice channel of the peer's Group while its inbox answers 503
//     (queue/handlers/voiceHandler.ts): each retry is queued at priority 9, a live row.

import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'

const AS = 'https://www.w3.org/ns/activitystreams'

export interface DeliveryLanesContext {
  db: SupabaseClient
  peer: {
    base: string
    groupUrl: string
    extraPost?: (req: http.IncomingMessage, raw: Buffer, res: http.ServerResponse) => boolean
  }
  instanceDomain: string
  backendRoot: string
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; bob: string; remoteRef: string; remoteVoice: string }
}

interface Inbox {
  url: string
  /** Tags of the activities POSTed, in arrival order, with the status answered. */
  posts: Array<{ tag: string; status: number }>
  stop: () => Promise<void>
}

/** An inbox on its own port of `host`; `answer` gives the status for an activity's tag. */
async function inbox(host: string, answer: (tag: string, seen: number) => number = () => 202): Promise<Inbox> {
  const posts: Inbox['posts'] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let tag = ''
      try {
        tag = String(JSON.parse(Buffer.concat(chunks).toString('utf-8')).id ?? '').split('/lanes-').pop() ?? ''
      } catch { /* not JSON */ }
      const status = answer(tag, posts.filter((p) => p.tag === tag).length)
      posts.push({ tag, status })
      res.writeHead(status).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve))
  return {
    url: `http://${host}:${(server.address() as { port: number }).port}/inbox`,
    posts,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** A URL on a port of `host` nothing listens on. */
async function closedPort(host: string): Promise<string> {
  const server = http.createServer()
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return `http://${host}:${port}/inbox`
}

export async function caseDeliveryLanes(ctx: DeliveryLanesContext): Promise<void> {
  console.log('\nDelivery lanes -> the retry worker reads each instance apart, holds a failed paced row\'s batch, stops at an unreachable instance')
  const { db, peer, ids, assert, eq } = ctx
  const backend = (p: string) => import(pathToFileURL(path.join(ctx.backendRoot, 'src', p)).href)
  const { DeliveryQueue } = await backend('activitypub/DeliveryQueue.ts')
  const { invalidateFederationSwitches } = await backend('services/FederationSwitches.ts')
  const { handleVoiceJoinJob, handleVoiceLeaveJob } = await backend('queue/handlers/voiceHandler.ts')
  const host = new URL(peer.base).hostname
  const actor = `https://${ctx.instanceDomain}/users/fx_alice`
  const activity = (tag: string) => ({
    '@context': AS, id: `https://${ctx.instanceDomain}/activities/lanes-${tag}`, type: 'Delete', actor,
    object: `https://${ctx.instanceDomain}/messages/${crypto.randomUUID()}`,
  })
  const at = (ms: number) => new Date(Date.now() + ms).toISOString()
  const urls: string[] = []
  const servers: Inbox[] = []
  const voiceRows: string[] = []
  const serve = async (answer?: (tag: string, seen: number) => number) => {
    const s = await inbox(host, answer)
    servers.push(s)
    urls.push(s.url)
    return s
  }
  /** Rows as DeliveryQueue.pace stores them: one batch, due `stepMs` apart from `firstDue`. */
  const paced = (url: string, prefix: string, n: number, firstDue: number, stepMs = 2000) => {
    const queuedAt = at(firstDue - 1000)
    return Array.from({ length: n }, (_, i) => ({
      target_inbox_url: url, target_domain: host, activity_data: activity(`${prefix}${i}`), sender_id: ids.alice,
      priority: 10, status: 'pending', attempts: 0, max_attempts: 17, created_at: queuedAt,
      next_attempt_at: at(firstDue + i * stepMs),
    }))
  }
  const live = (url: string, prefix: string, n: number, queued = -600_000) => Array.from({ length: n }, (_, i) => ({
    target_inbox_url: url, target_domain: host, activity_data: activity(`${prefix}${i}`), sender_id: ids.alice,
    priority: 5, status: 'pending', attempts: 1, max_attempts: 17,
    created_at: at(queued + i * 1000), next_attempt_at: at(-60_000),
  }))
  const seed = async (rows: Record<string, unknown>[], what: string) => {
    let failure: string | undefined
    for (let i = 0; i < rows.length && !failure; i += 200) {
      failure = (await db.from('federation_delivery_queue').insert(rows.slice(i, i + 200))).error?.message
    }
    assert(!failure, what, failure)
  }
  const rowsOf = async (url: string) => ((await db.from('federation_delivery_queue')
    .select('id, status, attempts, next_attempt_at, error_message, activity_data')
    .eq('target_inbox_url', url).order('next_attempt_at', { ascending: true })).data ?? []) as any[]
  const outbound = async (on: boolean) => {
    const r = await db.from('instance_config').upsert(
      { config_key: 'enable_outbound_federation', config_value: on }, { onConflict: 'config_key' })
    assert(!r.error, `outbound federation ${on ? 'on' : 'off'}`, r.error?.message)
    invalidateFederationSwitches()
  }
  const tagOf = (row: { activity_data: { id: string } }) => row.activity_data.id.split('/lanes-').pop() ?? ''
  const tags = (s: Inbox) => s.posts.map((p) => p.tag).join(' ')
  const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${prefix}${from + i}`).join(' ')

  try {
    // An instance answering 503 with an overdue backlog, beside a healthy one.
    const down = await serve(() => 503)
    const up = await serve()
    await seed(paced(down.url, 'd', 300, -2 * 3600_000), '300 paced rows to an instance answering 503, overdue by two hours')
    await seed(paced(up.url, 'u', 30, -60_000), 'and 30 to another, due from a minute ago')

    await DeliveryQueue.processQueue()
    eq(tags(up), range('u', 0, 15), 'the first pass gives the healthy instance its 15, oldest first')
    eq(tags(down), 'd0', 'and tries the other\'s oldest row alone')
    const held = await rowsOf(down.url)
    const failed = held.find((r) => tagOf(r) === 'd0')
    eq([failed?.attempts, failed?.status].join(','), '1,pending', 'which waits for its retry')
    const retryAt = Date.parse(failed?.next_attempt_at)
    assert(retryAt > Date.now() + 4 * 60_000, 'five minutes on', failed?.next_attempt_at)
    const rest = held.filter((r) => tagOf(r) !== 'd0')
    eq(rest.map(tagOf).join(' '), range('d', 1, 300), 'its 299 untried rows keep their order')
    eq(rest.map((r) => Date.parse(r.next_attempt_at) - retryAt).filter((d, i) => d !== (i + 1) * 2000).length, 0,
      'and follow its retry, 2 s apart')

    await DeliveryQueue.processQueue()
    eq(tags(up), range('u', 0, 30), 'the second pass gives the healthy instance its other 15')
    eq(tags(down), 'd0', 'and the other nothing')
    eq((await rowsOf(up.url)).filter((r) => r.status === 'delivered').length, 30, 'all 30 delivered')

    // An endpoint marked dead after its rows were paced.
    const dead = await serve()
    await seed(paced(dead.url, 'x', 40, -60_000), '40 paced rows to an inbox')
    const marked = await db.from('federation_endpoint_health').upsert({ endpoint_url: dead.url, domain: host, is_dead: true }, { onConflict: 'endpoint_url' })
    assert(!marked.error, 'whose endpoint is then marked dead', marked.error?.message)
    await DeliveryQueue.processQueue()
    eq(dead.posts.length, 0, 'a pass sends it nothing')
    eq((await rowsOf(dead.url)).map((r) => `${r.status}:${r.error_message}`).filter((s) => s !== 'failed:Endpoint marked as dead').length, 0,
      'and fails its 40 paced rows together')

    // Outbound federation off for one pass.
    const paused = await serve()
    await seed([...paced(paused.url, 'p', 5, -60_000), ...paced(paused.url, 'q', 5, 3600_000)], '5 paced rows due and 5 due in an hour')
    await outbound(false)
    try {
      await DeliveryQueue.processQueue()
    } finally {
      await outbound(true)
    }
    eq(paused.posts.length, 0, 'with outbound federation off a pass sends nothing')
    eq((await rowsOf(paused.url)).map((r) => `${tagOf(r)}:${r.status}`).join(' '),
      [...range('p', 0, 5).split(' ').map((t) => `${t}:cancelled`), ...range('q', 0, 5).split(' ').map((t) => `${t}:pending`)].join(' '),
      'cancels the rows due and keeps the later ones')
    await db.from('federation_delivery_queue').update({ next_attempt_at: at(-1000) })
      .eq('target_inbox_url', paused.url).eq('status', 'pending')
    await DeliveryQueue.processQueue()
    eq(paused.posts.map((p) => p.tag).sort().join(' '), range('q', 0, 5), 'which leave once it is on and they are due')

    // Live retries.
    const busy = await serve()
    const refused = await closedPort(host)
    urls.push(refused)
    await seed(live(busy.url, 'b', 20), '20 live retries due to one instance')
    await seed(live(refused, 'r', 6), 'and 6 to a port nobody listens on')
    await DeliveryQueue.processQueue()
    eq(tags(busy), range('b', 0, 15), 'a pass delivers 15 of one instance\'s live retries, oldest first')
    eq((await rowsOf(refused)).map((r) => `${tagOf(r)}:${r.attempts}`).sort().join(' '), 'r0:2 r1:1 r2:1 r3:1 r4:1 r5:1',
      'and tries the unreachable instance once: its lane stops at the failure')

    for (let k = 0; k < 5; k++) {
      const down = await closedPort(host)
      urls.push(down)
      await seed(live(down, `z${k}-`, 20, -3600_000), `20 live retries an hour old to closed port ${k + 1} of 5`)
    }
    const well = await serve()
    await seed(live(well.url, 'w', 3, -60_000), 'and 3 a minute old to a listening one')
    await DeliveryQueue.processQueue()
    eq(tags(well), range('w', 0, 3), 'which a single pass delivers')

    // A thread's Deletes paced to an inbox that answers the second one 503 once.
    const flaky = await serve((tag, seen) => (tag === 'm1' && seen === 0 ? 503 : 202))
    const thread = ['m0', 'm1', 'm2', 'thread-x'].map(activity)
    await DeliveryQueue.pace(thread, flaky.url, ids.alice)
    const dueNow = async (url: string, order: string[]) => {
      for (const [k, tag] of order.entries()) {
        await db.from('federation_delivery_queue').update({ next_attempt_at: at(-60_000 + k * 10) })
          .eq('target_inbox_url', url).eq('activity_data->>id', `https://${ctx.instanceDomain}/activities/lanes-${tag}`)
      }
    }
    await dueNow(flaky.url, ['m0', 'm1', 'm2', 'thread-x'])
    await DeliveryQueue.processQueue()
    eq(tags(flaky), 'm0 m1', 'the pass delivers m0; m1 is answered 503 and stops the lane')
    const afterFail = await rowsOf(flaky.url)
    const m1 = afterFail.find((r) => tagOf(r) === 'm1')
    const m1At = Date.parse(m1?.next_attempt_at)
    eq(afterFail.filter((r) => ['m2', 'thread-x'].includes(tagOf(r)))
      .map((r) => `${tagOf(r)}+${Date.parse(r.next_attempt_at) - m1At}`).join(' '), 'm2+2000 thread-x+4000',
    'm2 and the ChatThread\'s Delete follow m1\'s retry, the ChatThread\'s last')

    const before = Date.now()
    await DeliveryQueue.pace(['y0', 'y1', 'thread-y'].map(activity), flaky.url, ids.alice)
    const y0 = (await rowsOf(flaky.url)).find((r) => tagOf(r) === 'y0')
    assert(Date.parse(y0?.next_attempt_at) < before + 60_000, 'another thread paced then starts at once, not behind m1\'s retry', y0?.next_attempt_at)
    await dueNow(flaky.url, ['y0', 'y1', 'thread-y'])
    await DeliveryQueue.processQueue()
    eq(tags(flaky), 'm0 m1 y0 y1 thread-y', 'and leaves on the next pass, while m1\'s thread waits')

    await dueNow(flaky.url, ['m1', 'm2', 'thread-x'])
    await DeliveryQueue.processQueue()
    eq(tags(flaky), 'm0 m1 y0 y1 thread-y m1 m2 thread-x', 'm1\'s retry is due: m1, then m2, then the ChatThread\'s Delete')
    eq((await rowsOf(flaky.url)).filter((r) => r.status === 'delivered').length, 7, 'all seven delivered')

    // Voice in a server hosted on the peer, whose Group inbox answers 503.
    const groupInbox = `${peer.groupUrl}/inbox`
    const previousPost = peer.extraPost
    const since = new Date(Date.now() - 1000).toISOString()
    peer.extraPost = (req, raw, res) => {
      if (req.url === new URL(groupInbox).pathname) {
        res.writeHead(503).end()
        return true
      }
      return previousPost?.(req, raw, res) ?? false
    }
    try {
      const job = { channel_id: ids.remoteVoice, server_id: ids.remoteRef, user_id: ids.bob }
      await handleVoiceJoinJob(job)
      await handleVoiceLeaveJob(job)
    } finally {
      peer.extraPost = previousPost
    }
    const { data: voice } = await db.from('federation_delivery_queue')
      .select('id, priority, attempts, activity_data').eq('target_inbox_url', groupInbox).gte('created_at', since)
      .in('activity_data->>type', ['harmony:VoiceChannelJoin', 'harmony:VoiceChannelLeave'])
    voiceRows.push(...(voice ?? []).map((r: any) => r.id))
    eq((voice ?? []).map((r: any) => `${r.activity_data.type}:${r.priority}:${r.attempts}`).sort().join(' '),
      'harmony:VoiceChannelJoin:9:1 harmony:VoiceChannelLeave:9:1',
      'fx_bob\'s voice join and leave, answered 503, are queued for retry at priority 9')
  } finally {
    if (voiceRows.length) await db.from('federation_delivery_queue').delete().in('id', voiceRows)
    for (const s of servers) await s.stop()
    if (urls.length) {
      await db.from('federation_delivery_queue').delete().in('target_inbox_url', urls)
      await db.from('federation_endpoint_health').delete().in('endpoint_url', urls)
    }
  }
}
