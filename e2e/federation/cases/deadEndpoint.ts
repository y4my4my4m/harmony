// An endpoint failing for 7 days is dead and loses nothing; a signed request from its domain makes
// it live again (migration 20261220200001, DeliveryQueue.noteSignedRequest; Mastodon's
// DeliveryFailureTracker).
//   - the peer's shared inbox failing 7 days is dead: fx_alice's follow of the peer's user and the
//     user's follow of fx_alice stay, and so do the user's inboxes;
//   - a personal inbox of the peer refused with 410 for a day is dead too;
//   - the peer signs a Like to the shared inbox: within the failing-list read interval the shared
//     inbox is neither dead nor failing; the 410 inbox stays dead.

import crypto from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'

type Post = (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
type Sign = (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>

export interface DeadEndpointContext {
  db: SupabaseClient
  peer: { base: string; actorUrl: string; key: { privateKey: string } }
  localUrl: string
  instanceDomain: string
  post: Post
  signedHeaders: Sign
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { alice: string; remote: string }
}

/** FAILING_DOMAINS_READ_MS of the backend, and the margin past it. */
const REVIVE_WITHIN_MS = 10_000 + 15_000

export async function caseDeadEndpoint(ctx: DeadEndpointContext): Promise<void> {
  console.log('\na dead endpoint keeps its follows; a signed request from its domain makes it live again')
  const { db, peer, localUrl, instanceDomain, assert, eq, ids } = ctx
  const domain = new URL(peer.actorUrl).hostname.toLowerCase()

  const profile = await db.from('profiles').select('inbox_url, shared_inbox_url').eq('id', ids.remote).single()
  assert(!profile.error && profile.data, 'the peer\'s user has a local profile', profile.error?.message)
  const inboxes = { inbox_url: profile.data!.inbox_url, shared_inbox_url: profile.data!.shared_inbox_url }
  const endpoint: string = inboxes.shared_inbox_url ?? inboxes.inbox_url
  assert(endpoint, 'the peer\'s user has an inbox')
  const gone = `${peer.base}/users/dead-endpoint-gone/inbox`

  const before = await db.from('federation_endpoint_health').select('*').in('endpoint_url', [endpoint, gone])
  assert(!before.error, 'endpoint health reads', before.error?.message)
  await db.from('federation_endpoint_health').delete().in('endpoint_url', [endpoint, gone])

  const pairs = [
    { follower_id: ids.alice, following_id: ids.remote },
    { follower_id: ids.remote, following_id: ids.alice },
  ]
  const added: typeof pairs = []
  for (const pair of pairs) {
    const held = await db.from('follows').select('id').match(pair).maybeSingle()
    if (held.data) continue
    const made = await db.from('follows').insert({ ...pair, status: 'accepted' })
    assert(!made.error, 'a follow between fx_alice and the peer\'s user exists', made.error?.message)
    added.push(pair)
  }
  const follows = async () => {
    let n = 0
    for (const pair of pairs) if ((await db.from('follows').select('id').match(pair).maybeSingle()).data) n++
    return n
  }
  const health = async (url: string) =>
    (await db.from('federation_endpoint_health').select('is_dead, first_failure_at, consecutive_failures').eq('endpoint_url', url).maybeSingle()).data
  const failFor = async (url: string, status: number, age: string) => {
    const fail = () => db.rpc('update_endpoint_health', {
      p_endpoint_url: url, p_domain: domain, p_success: false, p_http_status: status, p_error_message: `HTTP ${status}`,
    })
    assert(!(await fail()).error, `a failure of ${url} is recorded`)
    const aged = await db.from('federation_endpoint_health').update({ first_failure_at: age }).eq('endpoint_url', url)
    assert(!aged.error, 'the first failure is backdated', aged.error?.message)
    assert(!(await fail()).error, `a later failure of ${url} is recorded`)
  }

  try {
    await failFor(endpoint, 521, new Date(Date.now() - 7 * 86_400_000 - 60_000).toISOString())
    await failFor(gone, 410, new Date(Date.now() - 25 * 3_600_000).toISOString())
    eq((await health(endpoint))?.is_dead, true, 'the shared inbox failing for 7 days is dead')
    eq((await health(gone))?.is_dead, true, 'the inbox refused with 410 for a day is dead')
    eq(await follows(), 2, 'a dead endpoint keeps both follows')
    const kept = await db.from('profiles').select('inbox_url, shared_inbox_url').eq('id', ids.remote).single()
    eq(JSON.stringify(kept.data), JSON.stringify(inboxes), 'a dead endpoint keeps the user\'s inboxes')

    const target = `${localUrl}/inbox`
    let revived = false
    for (const until = Date.now() + REVIVE_WITHIN_MS; !revived && Date.now() < until;) {
      const body = JSON.stringify({
        '@context': AS, id: `${peer.actorUrl}#like-${crypto.randomUUID()}`, type: 'Like', actor: peer.actorUrl,
        object: `https://${instanceDomain}/posts/${crypto.randomUUID()}`,
      })
      const status = await deliver(ctx.post, ctx.signedHeaders, target, body, peer.key.privateKey, `${peer.actorUrl}#main-key`)
      assert(status < 400 || status === 404, 'the inbox takes the signed Like', status)
      for (let i = 0; i < 10 && !revived; i++) {
        await new Promise((r) => setTimeout(r, 500))
        const row = await health(endpoint)
        revived = row?.is_dead === false && row.first_failure_at === null
      }
    }
    assert(revived, 'a signed request from the peer makes its shared inbox live', await health(endpoint))
    eq((await health(endpoint))?.consecutive_failures, 0, 'the live shared inbox has no failures counted')
    eq((await health(gone))?.is_dead, true, 'the inbox refused with 410 stays dead')
    eq(await follows(), 2, 'both follows are still there')
  } finally {
    await db.from('federation_endpoint_health').delete().in('endpoint_url', [endpoint, gone])
    if (before.data?.length) await db.from('federation_endpoint_health').insert(before.data)
    for (const pair of added) await db.from('follows').delete().match(pair)
  }
}
