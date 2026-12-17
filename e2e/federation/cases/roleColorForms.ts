// Role colours across a copy in the three hex forms a role holds (server_role_color_checked,
// 20261216100002): #rgb, #rrggbb, #rrggbbaa (federation-backend copyMirror.ts rolesToAp,
// parseGroupRoles).
//   - hosted here: roles coloured #F0A and #11223380 are listed in the Group's harmony:roles
//     as #f0a and #11223380;
//   - hosted by the peer: the Group's Update listing roles coloured #ABC, #aabbccdd and #abcd
//     stores #abc and #aabbccdd on the copy, and no colour for #abcd. The copy's name and other
//     roles are sent as they stand, so they stay.

import crypto from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { deliver } from './groupActor.ts'

const AS = 'https://www.w3.org/ns/activitystreams'
const HARMONY = { harmony: 'https://mony.lol/ns#' }

// Fixed so a failure names a row.
const HOST_SHORT = 'fed00456-0000-0000-0000-0000000000a1'
const HOST_ALPHA = 'fed00456-0000-0000-0000-0000000000a2'
const COPY_SHORT = 'fed00456-0000-0000-0000-0000000000b1'
const COPY_ALPHA = 'fed00456-0000-0000-0000-0000000000b2'
const COPY_BAD = 'fed00456-0000-0000-0000-0000000000b3'

export interface RoleColorFormsContext {
  db: SupabaseClient
  peer: { actorUrl: string; groupUrl: string; key: { privateKey: string }; groupKey: { privateKey: string } }
  localUrl: string
  instanceDomain: string
  post: (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string }>
  get: (url: string, headers?: Record<string, string>) => Promise<{ status: number; body: string; json: any }>
  signedHeaders: (url: string, body: string, privateKey: string, keyId: string) => Record<string, string>
  signedGetHeaders: (url: string, privateKey: string, keyId: string) => Record<string, string>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { hostedServer: string; remoteRef: string }
}

async function poll<T>(find: () => Promise<T | null | undefined>, ms = 5000): Promise<T | null | undefined> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got || Date.now() > until) return got
    await new Promise((r) => setTimeout(r, 100))
  }
}

export async function caseRoleColorForms(ctx: RoleColorFormsContext): Promise<void> {
  console.log('\nRole colours -> #rgb and #rrggbbaa cross to and from copies')
  const { db, peer, localUrl, instanceDomain, ids, assert, eq } = ctx
  const group = `https://${instanceDomain}/servers/${ids.hostedServer}`
  const roleUrl = (id: string) => `${peer.groupUrl}/roles/${id}`

  try {
    // Hosted here.
    await db.from('server_roles').delete().in('id', [HOST_SHORT, HOST_ALPHA])
    const seeded = await db.from('server_roles').insert([
      { id: HOST_SHORT, server_id: ids.hostedServer, name: 'Short', color: '#F0A', position: 3, permissions: 0 },
      { id: HOST_ALPHA, server_id: ids.hostedServer, name: 'Alpha', color: '#11223380', position: 4, permissions: 0 },
    ])
    assert(!seeded.error, 'seed roles coloured #F0A and #11223380 on the hosted server', seeded.error?.message)
    const groupUrl = `${localUrl}/servers/${ids.hostedServer}`
    const doc = await ctx.get(groupUrl, ctx.signedGetHeaders(groupUrl, peer.key.privateKey, `${peer.actorUrl}#main-key`))
    eq(doc.status, 200, 'the peer\'s user reads the Group')
    const listed = (Array.isArray(doc.json?.['harmony:roles']) ? doc.json['harmony:roles'] : []) as Array<{ id: string; color: unknown }>
    const colorOf = (id: string) => listed.find((r) => r.id === `${group}/roles/${id}`)?.color
    eq([colorOf(HOST_SHORT), colorOf(HOST_ALPHA)].join(' '), '#f0a #11223380', 'its harmony:roles carry both colours')

    // Hosted by the peer.
    const { data: copy } = await db.from('servers').select('name').eq('id', ids.remoteRef).maybeSingle()
    const { data: standing } = await db.from('server_roles')
      .select('name, color, position, hoist, mentionable, unicode_emoji, ap_id')
      .eq('server_id', ids.remoteRef).not('ap_id', 'is', null)
    const kept = (standing ?? []).map((r: any) => ({
      type: 'harmony:Role', id: r.ap_id, name: r.name, color: r.color, position: r.position, hoist: r.hoist === true,
      mentionable: r.mentionable !== false, ...(r.unicode_emoji ? { unicodeEmoji: r.unicode_emoji } : {}),
    }))
    const update = {
      '@context': [AS, HARMONY], id: `${peer.groupUrl}/activities/${crypto.randomUUID()}`, type: 'Update', actor: peer.groupUrl,
      published: new Date().toISOString(),
      object: {
        id: peer.groupUrl, type: 'Group', name: copy?.name ?? 'Peer private', 'harmony:ChatServer': true,
        'harmony:roles': [
          ...kept,
          { type: 'harmony:Role', id: roleUrl(COPY_SHORT), name: 'Short', color: '#ABC', position: 1, hoist: false },
          { type: 'harmony:Role', id: roleUrl(COPY_ALPHA), name: 'Alpha', color: '#aabbccdd', position: 2, hoist: false },
          { type: 'harmony:Role', id: roleUrl(COPY_BAD), name: 'Bad', color: '#abcd', position: 3, hoist: false },
        ],
      },
    }
    const status = await deliver(ctx.post, ctx.signedHeaders, `${localUrl}/inbox`, JSON.stringify(update),
      peer.groupKey.privateKey, `${peer.groupUrl}#main-key`)
    assert(status < 300, 'the inbox takes the peer Group\'s Update', status)
    const copied = await poll(async () => {
      const { data } = await db.from('server_roles').select('ap_id, color')
        .eq('server_id', ids.remoteRef).in('ap_id', [COPY_SHORT, COPY_ALPHA, COPY_BAD].map(roleUrl))
      return (data ?? []).length === 3 ? data : null
    })
    const stored = (id: string) => (copied ?? []).find((r: any) => r.ap_id === roleUrl(id))?.color ?? null
    eq([stored(COPY_SHORT), stored(COPY_ALPHA), stored(COPY_BAD)].join(' '), '#abc #aabbccdd ',
      'the copy stores #abc and #aabbccdd, and no colour for #abcd')
    const { data: after } = await db.from('server_roles').select('ap_id').eq('server_id', ids.remoteRef).in('ap_id', kept.map((r) => r.id))
    eq((after ?? []).length, kept.length, 'the copy\'s other roles stay')
  } finally {
    await db.from('server_roles').delete().in('id', [HOST_SHORT, HOST_ALPHA])
    await db.from('server_roles').delete().eq('server_id', ids.remoteRef).in('ap_id', [COPY_SHORT, COPY_ALPHA, COPY_BAD].map(roleUrl))
  }
}
