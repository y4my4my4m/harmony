import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/index.js', () => ({ default: { SUPABASE_SERVICE_ROLE_KEY: 'service-key' } }))

const { TICKET_TTL_MS, isTicket, mintTicket, verifyTicket } = await import('../tickets.js')

const SESSION = 'dddddddd-0000-4000-8000-000000000001'
const PROFILE = 'eeeeeeee-0000-4000-8000-000000000001'
const NOW = 1_800_000_000_000

describe('activity tickets', () => {
  it('names its session, profile and expiry, 10 minutes out', () => {
    const ticket = mintTicket(SESSION, PROFILE, NOW)
    expect(isTicket(ticket.token)).toBe(true)
    expect(ticket.token.startsWith('hat1.')).toBe(true)
    expect(verifyTicket(ticket.token, NOW + 1000)).toEqual({ session: SESSION, profileId: PROFILE, expiresAt: NOW + TICKET_TTL_MS })
  })

  it('is reusable until it expires, and refused after', () => {
    const { token } = mintTicket(SESSION, PROFILE, NOW)
    expect(verifyTicket(token, NOW + TICKET_TTL_MS - 1)).not.toBeNull()
    expect(verifyTicket(token, NOW + TICKET_TTL_MS)).toBeNull()
  })

  it('refuses one minted under another key', () => {
    expect(verifyTicket(mintTicket(SESSION, PROFILE, NOW, 'other-key').token, NOW)).toBeNull()
  })

  it('refuses a payload changed under its mac', () => {
    const { token } = mintTicket(SESSION, PROFILE, NOW)
    const [prefix, payload, mac] = [token.slice(0, 5), token.slice(5, token.lastIndexOf('.')), token.slice(token.lastIndexOf('.') + 1)]
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    const forged = Buffer.from(JSON.stringify({ ...claims, s: 'dddddddd-0000-4000-8000-000000000099' })).toString('base64url')
    expect(verifyTicket(`${prefix}${forged}.${mac}`, NOW)).toBeNull()
  })

  it.each([
    ['an access token', 'eyJhbGciOiJIUzI1NiJ9.e30.sig'],
    ['a bare prefix', 'hat1.'],
    ['no mac', 'hat1.abc'],
    ['an overlong token', `hat1.${'a'.repeat(600)}.mac`],
  ])('refuses %s', (_name, token) => {
    expect(verifyTicket(token, NOW)).toBeNull()
  })
})
