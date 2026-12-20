// The key pair of an account that has none yet (federation-backend SignatureService.ts
// ensureUserKeys, ActorService.ts serveLocalActor). Keys are generated on first use, and the first
// uses can meet: a first signed send while other instances read the sender's actor.
//
//   - fx_carol, with no key: a signed send and eight reads of the actor at once store one private
//     key; every actor document carries its public key, and the send verifies with it;
//   - a private key stored and its public key not yet on the profile: the actor carries the public
//     key of the stored one, and the stored one stays.
//
// The reads differ by query, so the document cache (middleware/documentCache.ts) builds each.

import crypto from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'

export interface AccountKeysContext {
  db: SupabaseClient
  localUrl: string
  backendRoot: string
  get: (url: string, headers?: Record<string, string>) => Promise<{ status: number; json: any }>
  assert: (cond: unknown, msg: string, detail?: unknown) => void
  eq: (actual: unknown, expected: unknown, msg: string) => void
  ids: { carol: string }
}

export async function caseAccountKeys(ctx: AccountKeysContext): Promise<void> {
  console.log('\nAccount keys -> first uses at once store one key and publish it')
  const { db, localUrl, assert, eq } = ctx
  const { carol } = ctx.ids
  const { SignatureService } = await import(pathToFileURL(path.join(ctx.backendRoot, 'src', 'activitypub/SignatureService.ts')).href)
  const run = crypto.randomUUID().slice(0, 8)
  const actor = async (n: number) =>
    (await ctx.get(`${localUrl}/users/fx_carol?read=${run}-${n}`, { Accept: 'application/activity+json' })).json
  const storedPublicKeys = async () => {
    const { data } = await db.from('user_private_keys').select('private_key').eq('user_id', carol)
    return (data ?? []).map((row) => crypto.createPublicKey(row.private_key).export({ type: 'spki', format: 'pem' }).toString())
  }

  await db.from('user_private_keys').delete().eq('user_id', carol)
  await db.from('profiles').update({ public_key: null }).eq('id', carol)

  const target = 'https://peer.hmfed.test/inbox'
  const [signed, ...actors] = await Promise.all([
    SignatureService.signRequest(target, 'POST', { type: 'Create' }, carol),
    ...Array.from({ length: 8 }, (_, n) => actor(n)),
  ])
  const stored = await storedPublicKeys()
  eq(stored.length, 1, 'a first signed send and eight reads of the actor at once store one private key')
  const served = actors.map((doc: any) => doc?.publicKey?.publicKeyPem ?? null)
  assert(served.every((pem: string | null) => pem === stored[0]), 'every read of the actor carries its public key',
    served.map((pem: string | null) => (pem === null ? 'none' : pem === stored[0] ? 'stored' : 'other')))
  const { headers } = signed
  const signature = /signature="([^"]+)"/.exec(headers.Signature)?.[1] ?? ''
  const signingString = `(request-target): post /inbox\nhost: ${headers.Host}\ndate: ${headers.Date}\ndigest: ${headers.Digest}`
  assert(crypto.createVerify('SHA256').update(signingString).verify(served[0] ?? stored[0], signature, 'base64'),
    'and the send verifies with it')

  await db.from('profiles').update({ public_key: null }).eq('id', carol)
  eq((await actor(8))?.publicKey?.publicKeyPem, stored[0], 'a stored key not yet on the profile is published by a read of the actor')
  eq((await storedPublicKeys()).join(), stored[0], 'and stays the account\'s key')
}
