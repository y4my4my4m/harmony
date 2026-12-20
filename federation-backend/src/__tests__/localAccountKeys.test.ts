import { describe, it, expect, vi, beforeEach } from 'vitest'
import crypto from 'crypto'
import express from 'express'
import supertest from 'supertest'

// A local account with no key gets one on first use: its first signed send, a read of its actor,
// /generate-keys after sign-up, or the maintenance sweep. First uses at once store one private
// key, and each publishes and uses that one. An actor document without a key is not cacheable.

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test', VERSION: 'test', NODE_ENV: 'test' },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../utils/ssrfProtection.js', () => ({ safeFetch: vi.fn(), validateExternalHostname: vi.fn(), validateExternalUrl: vi.fn() }))
vi.mock('../middleware/rateLimit.js', () => {
  const pass = (_req: any, _res: any, next: any) => next()
  return { discoveryLimiter: pass, reactionsLimiter: pass, repliesLimiter: pass, repliesStatusLimiter: pass }
})
vi.mock('../services/BlockedInstancesCache.js', () => ({ BlockedInstancesCache: { isBlocked: vi.fn(() => false) } }))
vi.mock('../queue/handlers/messageMediaCleanupHandler.js', () => ({ sweepMessageMedia: vi.fn() }))
vi.mock('../queue/handlers/driveHandler.js', () => ({ sweepDrive: vi.fn() }))

type Row = Record<string, any>
let tables: Record<string, Row[]> = {}
let keyWritesFail = false
let nextId = 1

/** Supabase double: user_private_keys has primary key id and a unique user_id. */
function fakeSupabase() {
  return {
    rpc: async (name: string) => ({
      data: name === 'check_key_consistency'
        ? tables.profiles
          .map((p) => ({
            user_id: p.id, username: p.username, has_public_key: !!p.public_key,
            has_private_key: tables.user_private_keys.some((k) => k.user_id === p.id),
          }))
          .filter((r) => r.has_public_key !== r.has_private_key)
        : null,
      error: null,
    }),
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = []
      let patch: Row | null = null
      let remove = false
      const run = () => {
        const rows = (tables[table] ??= [])
        const matched = rows.filter((row) => filters.every((f) => f(row)))
        if (patch) matched.forEach((row) => Object.assign(row, patch))
        if (remove) tables[table] = rows.filter((row) => !matched.includes(row))
        return matched.map((row) => ({ ...row }))
      }
      const write = (row: Row, opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) => {
        if (table === 'user_private_keys') {
          if (keyWritesFail) return { data: null, error: { message: 'connection lost' } }
          const held = tables.user_private_keys.find((k) => k.user_id === row.user_id)
          if (held && opts.onConflict !== 'user_id') {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "user_private_keys_user_id_key"' } }
          }
          if (held) {
            if (!opts.ignoreDuplicates) Object.assign(held, row)
            return { data: null, error: null }
          }
        }
        ;(tables[table] ??= []).push({ id: `row-${nextId++}`, ...row })
        return { data: null, error: null }
      }
      const b: any = {
        select: () => b,
        update(p: Row) { patch = p; return b },
        delete() { remove = true; return b },
        upsert: async (row: Row, opts?: any) => write(row, opts),
        insert: async (row: Row) => write(row),
        eq(col: string, val: any) { filters.push((row) => row[col] === val); return b },
        is(col: string, val: any) { filters.push((row) => (row[col] ?? null) === val); return b },
        not(col: string, _op: string, val: any) { filters.push((row) => (row[col] ?? null) !== val); return b },
        in(col: string, vals: any[]) { filters.push((row) => vals.includes(row[col])); return b },
        lt: () => b,
        or: () => b,
        limit: () => b,
        order: () => b,
        maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
        single: async () => {
          const rows = run()
          return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: 'no rows' } }
        },
        then(resolve: any) { return resolve({ data: run(), error: null }) },
      }
      return b
    },
  }
}
vi.mock('../config/supabase.js', () => ({
  getSupabaseClient: () => fakeSupabase(),
  getSupabaseClientWithAuth: () => fakeSupabase(),
}))

const actorRouter = (await import('../activitypub/ActorService.js')).default
const { SignatureService } = await import('../activitypub/SignatureService.js')
const { handleMaintenanceJob } = await import('../queue/handlers/maintenanceHandler.js')

const app = express()
app.use(express.json())
app.use(actorRouter)

const AP = 'application/activity+json'
const readActor = (path = '/users/alice') => supertest(app).get(path).set('Accept', AP)
const publicOf = (privateKey: string) => crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString()
const storedKeys = () => tables.user_private_keys.filter((k) => k.user_id === 'alice-id').map((k) => publicOf(k.private_key))

beforeEach(() => {
  keyWritesFail = false
  tables = {
    user_private_keys: [],
    profiles: [{
      id: 'alice-id', username: 'alice', display_name: 'Alice', domain: 'harmony.test', is_local: true, auth_user_id: 'alice-auth',
      public_key: null, deleted_at: null, federated_id: 'https://harmony.test/users/alice',
    }],
  }
})

describe('keys of a local account on first use', () => {
  it('a signed send, two reads of the actor and /generate-keys at once share one key', async () => {
    const [signed, actor, page, generated] = await Promise.all([
      SignatureService.signRequest('https://remote.test/inbox', 'POST', { type: 'Create' }, 'alice-id'),
      readActor(),
      readActor('/@alice'),
      supertest(app).post('/generate-keys').send({ user_id: 'alice-id' }),
    ])

    const [key, ...others] = storedKeys()
    expect(others).toEqual([])
    expect(actor.body.publicKey?.publicKeyPem).toBe(key)
    expect(page.body.publicKey?.publicKeyPem).toBe(key)
    expect(generated.status).toBe(200)
    expect(tables.profiles[0].public_key).toBe(key)
    const { signature } = SignatureService.parseSignatureHeader(signed.headers.Signature)
    const text = `(request-target): post /inbox\nhost: remote.test\ndate: ${signed.headers.Date}\ndigest: ${signed.headers.Digest}`
    expect(crypto.createVerify('RSA-SHA256').update(text).verify(key, signature, 'base64')).toBe(true)
  })

  it('a read of the actor publishes a stored key the profile does not carry yet', async () => {
    const { privateKey, publicKey } = await SignatureService.generateKeyPair()
    tables.user_private_keys.push({ id: 'k1', user_id: 'alice-id', private_key: privateKey })

    const res = await readActor()

    expect(res.body.publicKey.publicKeyPem).toBe(publicKey)
    expect(res.headers['cache-control']).toBe('public, max-age=300')
    expect(storedKeys()).toEqual([publicKey])
  })

  it('an actor whose key could not be stored is answered without one, and no cache keeps it', async () => {
    keyWritesFail = true
    const res = await readActor()
    expect(res.status).toBe(200)
    expect(res.body.id).toBe('https://harmony.test/users/alice')
    expect(res.body.publicKey).toBeUndefined()
    expect(res.headers['cache-control']).toBe('no-store')
  })

  it.each(['keygen-sweep', 'cleanup-orphans'] as const)('the %s job publishes a stored key and keeps it', async (task) => {
    const { privateKey, publicKey } = await SignatureService.generateKeyPair()
    tables.user_private_keys.push({ id: 'k1', user_id: 'alice-id', private_key: privateKey })

    await handleMaintenanceJob({ task })

    expect(tables.profiles[0].public_key).toBe(publicKey)
    expect(storedKeys()).toEqual([publicKey])
  })

  it('the keygen-sweep job gives an account with no key one', async () => {
    await handleMaintenanceJob({ task: 'keygen-sweep' })
    expect(storedKeys()).toEqual([tables.profiles[0].public_key])
  })
})
