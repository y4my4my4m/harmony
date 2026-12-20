// A new thread's name from another instance passes the host's AutoMod as its creator's
// (federation-backend ThreadActivityHandler.ts, x-harmony-actor on the insert;
// automod_thread_name_guard, 20261203100001).
//
// Hosted here (the private server, the peer's user an accepted member), AutoMod on with a keyword
// rule that blocks:
//   - the peer's user's ChatThread Create of a standalone thread in #general named with the
//     keyword is acknowledged and opens no thread, and leaves no notice;
//   - the same with a clean name opens the thread, the peer's user its creator.

import crypto from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }
const RULE = 'hmfed thread name automod'
const WORD = 'zorbleflux'

export interface ThreadNameAutomodContext {
  db: SupabaseClient
  peer: { base: string; actorUrl: string; key: { privateKey: string } }
  localUrl: string
  instanceDomain: string
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { remote: string; hostedServer: string; hostedChannel: string }
}

export async function caseThreadNameAutomod(ctx: ThreadNameAutomodContext): Promise<void> {
  console.log('\nThread name AutoMod -> a remote thread whose name the host\'s AutoMod blocks opens nothing')
  const { db, peer, ids, assert, eq } = ctx
  const group = `https://${ctx.instanceDomain}/servers/${ids.hostedServer}`
  const inbox = `${ctx.localUrl}/servers/${ids.hostedServer}/inbox`
  const blocked = crypto.randomUUID()
  const clean = crypto.randomUUID()
  const threadUrl = (id: string) => `${peer.base}/threads/${id}`
  const create = (id: string, name: string) => deliver(ctx.post, ctx.signedHeaders, inbox, JSON.stringify({
    '@context': [AS, HARMONY], id: `${peer.base}/activities/${crypto.randomUUID()}`, type: 'Create', actor: peer.actorUrl,
    published: new Date().toISOString(),
    object: {
      type: 'ChatThread', id: threadUrl(id), name, context: `${group}/channels/${ids.hostedChannel}`, attributedTo: peer.actorUrl,
      'harmony:standalone': true, 'harmony:serverId': ids.hostedServer, 'harmony:channelId': ids.hostedChannel,
    },
  }), peer.key.privateKey, `${peer.actorUrl}#main-key`)
  const threads = async (id: string) => ((await db.from('threads').select('id, name, created_by')
    .or(`id.eq.${id},ap_id.eq.${threadUrl(id)}`)).data ?? []) as Array<{ id: string; name: string; created_by: string }>
  const notices = async (id: string) => ((await db.from('messages').select('id').eq('is_system', true)
    .eq('metadata->>thread_id', id)).data ?? []).length

  const { data: settings } = await db.from('server_automod_settings').select('enabled').eq('server_id', ids.hostedServer).maybeSingle()
  try {
    await db.from('server_automod_rules').delete().eq('server_id', ids.hostedServer).eq('name', RULE)
    const enabled = await db.from('server_automod_settings').upsert({ server_id: ids.hostedServer, enabled: true }, { onConflict: 'server_id' })
    assert(!enabled.error, 'AutoMod is enabled on the hosted server', enabled.error?.message)
    const rule = await db.from('server_automod_rules').insert({
      server_id: ids.hostedServer, name: RULE, rule_type: 'keyword',
      config: { keywords: [WORD] }, actions: { block: true, alert: false, timeout_seconds: 0 },
    })
    assert(!rule.error, 'and blocks a keyword', rule.error?.message)

    eq(await create(blocked, `${WORD} for sale`), 202, 'the peer\'s user\'s thread named with the keyword is acknowledged (202)')
    eq((await threads(blocked)).length, 0, 'no thread opens')
    eq(await notices(blocked), 0, 'and no notice stays')

    eq(await create(clean, 'A clean thread'), 202, 'the same with a clean name is acknowledged (202)')
    const opened = await threads(clean)
    eq(opened.map((t) => `${t.name}:${t.created_by === ids.remote}`).join(' '), 'A clean thread:true',
      'and opens the thread, the peer\'s user its creator')
  } finally {
    await db.from('threads').delete().in('id', [blocked, clean])
    await db.from('messages').delete().eq('is_system', true).in('metadata->>thread_id', [blocked, clean])
    await db.from('server_automod_rules').delete().eq('server_id', ids.hostedServer).eq('name', RULE)
    if (settings) await db.from('server_automod_settings').update({ enabled: settings.enabled }).eq('server_id', ids.hostedServer)
    else await db.from('server_automod_settings').delete().eq('server_id', ids.hostedServer)
  }
}
