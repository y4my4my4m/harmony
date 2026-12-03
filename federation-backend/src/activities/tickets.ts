/**
 * Activity tickets: how a player of another instance opens a relay socket here.
 *
 *   hat1.<payload>.<mac>
 *   payload  base64url JSON {s: session uuid, p: profile uuid (this instance's row), exp: epoch ms}
 *   mac      base64url HMAC-SHA256 of "hat1.<payload>", first 32 characters
 *
 * The key derives from SUPABASE_SERVICE_ROLE_KEY under the label `activity-ticket`, as voice join
 * ids derive theirs (services/voiceAccess.ts joinKey). A ticket names one session and one profile,
 * is reusable until it expires and is opaque to the instance that requested it.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import config from '../config/index.js'
import { TICKET_PREFIX } from './protocol.js'

export { TICKET_PREFIX }
export const TICKET_TTL_MS = 10 * 60_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_TICKET_LENGTH = 512

export interface Ticket {
  session: string
  profileId: string
  expiresAt: number
}

function ticketKey(secret: string): Buffer {
  return createHash('sha256').update(`activity-ticket:${secret}`).digest()
}

function mac(body: string, secret: string): string {
  return createHmac('sha256', ticketKey(secret)).update(body).digest('base64url').slice(0, 32)
}

export function isTicket(token: string): boolean {
  return token.startsWith(TICKET_PREFIX)
}

export function mintTicket(
  session: string,
  profileId: string,
  now = Date.now(),
  secret = config.SUPABASE_SERVICE_ROLE_KEY,
): Ticket & { token: string } {
  const expiresAt = now + TICKET_TTL_MS
  const payload = Buffer.from(JSON.stringify({ s: session, p: profileId, exp: expiresAt })).toString('base64url')
  const body = `${TICKET_PREFIX}${payload}`
  return { token: `${body}.${mac(body, secret)}`, session, profileId, expiresAt }
}

/** The ticket a token carries, or null for a forged, malformed or expired one. */
export function verifyTicket(token: string, now = Date.now(), secret = config.SUPABASE_SERVICE_ROLE_KEY): Ticket | null {
  if (typeof token !== 'string' || token.length > MAX_TICKET_LENGTH || !isTicket(token)) return null
  const dot = token.lastIndexOf('.')
  if (dot <= TICKET_PREFIX.length) return null
  const body = token.slice(0, dot)
  const given = Buffer.from(token.slice(dot + 1))
  const expected = Buffer.from(mac(body, secret))
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  let claims: { s?: unknown; p?: unknown; exp?: unknown }
  try {
    claims = JSON.parse(Buffer.from(body.slice(TICKET_PREFIX.length), 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof claims.s !== 'string' || !UUID.test(claims.s)) return null
  if (typeof claims.p !== 'string' || !UUID.test(claims.p)) return null
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now) return null
  return { session: claims.s.toLowerCase(), profileId: claims.p.toLowerCase(), expiresAt: claims.exp }
}
