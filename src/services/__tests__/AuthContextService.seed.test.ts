import { describe, it, expect, beforeEach, vi } from 'vitest'
import { supabase } from '@/supabase'
import { authContextService } from '@/services/AuthContextService'

// The session-restore suspension check reads the caller's profile row, so it hands the
// profile id it saw to AuthContextService. These tests pin what that seed may and may not do:
// it saves a second read of the same row, never stands in for the server-validated auth user,
// and never survives a cache clear.

function profilesChain(profile: Record<string, unknown> | null) {
  const maybeSingle = vi.fn().mockResolvedValue({ data: profile, error: null })
  const chain: any = { select: vi.fn(() => chain), eq: vi.fn(() => chain), maybeSingle }
  ;(supabase.from as any).mockReturnValue(chain)
  return { chain, maybeSingle }
}

function authUser(id: string) {
  return { id, email: `${id}@example.test` }
}

describe('AuthContextService profile-id seed', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    authContextService.clearCache()
  })

  it('reuses the seeded profile id for the same auth user, without reading the row again', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u1') }, error: null })
    const { maybeSingle } = profilesChain({ id: 'profile-1' })

    authContextService.seedProfileId('u1', 'profile-1')
    const context = await authContextService.getCurrentContext()

    expect(context).toMatchObject({ isAuthenticated: true, profileId: 'profile-1' })
    expect(context.authUser?.id).toBe('u1')
    expect(maybeSingle).not.toHaveBeenCalled()
  })

  it('still resolves the auth user with the server, seeded or not', async () => {
    const getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u1') }, error: null })
    ;(supabase.auth as any).getUser = getUser
    profilesChain({ id: 'profile-1' })

    authContextService.seedProfileId('u1', 'profile-1')
    await authContextService.getCurrentContext()

    expect(getUser).toHaveBeenCalledTimes(1)
  })

  it('ignores a seed left for another account and reads this one\'s row', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u2') }, error: null })
    const { maybeSingle } = profilesChain({ id: 'profile-2' })

    authContextService.seedProfileId('u1', 'profile-1')
    const context = await authContextService.getCurrentContext()

    expect(context).toMatchObject({ isAuthenticated: true, profileId: 'profile-2' })
    expect(maybeSingle).toHaveBeenCalledTimes(1)
  })

  it('consumes the seed, so it cannot be applied twice', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u2') }, error: null })
    profilesChain({ id: 'profile-2' })

    authContextService.seedProfileId('u1', 'profile-1')
    await authContextService.getCurrentContext()

    // Ignored for u2 and consumed on the way: it is not left for a later resolution.
    expect((authContextService as any).seededProfile).toBeNull()
  })

  it('does not apply the seed when a sign-out lands while getUser is in flight', async () => {
    let answerUser!: (value: unknown) => void
    ;(supabase.auth as any).getUser = vi.fn(() => new Promise((resolve) => { answerUser = resolve }))
    const { maybeSingle } = profilesChain({ id: 'profile-1' })

    authContextService.seedProfileId('u1', 'profile-1')
    const pending = authContextService.getCurrentContext()
    // Sign-out (or an account change) clears the cache while the server call is unanswered.
    authContextService.clearCache()
    answerUser({ data: { user: authUser('u1') }, error: null })

    const context = await pending
    expect(context.profileId).toBe('profile-1')
    // The id came from the row, not from the seed that was dropped mid-flight.
    expect(maybeSingle).toHaveBeenCalledTimes(1)
  })

  it('does not let a seeded id outlive the row it was read from (profile created anew)', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u1') }, error: null })
    profilesChain({ id: 'profile-new' })

    authContextService.seedProfileId('u1', 'profile-old')
    // Profile creation clears the cache; the seeded id belongs to a row that no longer answers.
    authContextService.clearCache()
    const context = await authContextService.getCurrentContext()

    expect(context).toMatchObject({ profileId: 'profile-new' })
  })

  it('drops the seed on clearCache, so a signed-out account\'s id is never reused', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u1') }, error: null })
    const { maybeSingle } = profilesChain({ id: 'profile-1' })

    authContextService.seedProfileId('u1', 'profile-1')
    authContextService.clearCache()
    const context = await authContextService.getCurrentContext()

    expect(context).toMatchObject({ profileId: 'profile-1' })
    expect(maybeSingle).toHaveBeenCalledTimes(1)
  })

  it('refuses the seeded profile when the server rejects the session', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({
      data: { user: null },
      error: { name: 'AuthApiError', message: 'session_not_found' },
    })
    const { maybeSingle } = profilesChain({ id: 'profile-1' })

    authContextService.seedProfileId('u1', 'profile-1')
    const context = await authContextService.getCurrentContext()

    expect(context.isAuthenticated).toBe(false)
    expect(context.profileId).toBeNull()
    expect(maybeSingle).not.toHaveBeenCalled()
  })

  it('refuses the seeded profile when the server no longer returns that user', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: null }, error: null })
    profilesChain({ id: 'profile-1' })

    authContextService.seedProfileId('u1', 'profile-1')
    const context = await authContextService.getCurrentContext()

    expect(context.isAuthenticated).toBe(false)
  })

  it('keeps the existing behaviour with no seed: the profile id comes from the row', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u1') }, error: null })
    const { maybeSingle } = profilesChain({ id: 'profile-1' })

    const context = await authContextService.getCurrentContext()

    expect(context).toMatchObject({ isAuthenticated: true, profileId: 'profile-1' })
    expect(maybeSingle).toHaveBeenCalledTimes(1)
  })

  it('does not cache an authenticated context for a user with no profile row', async () => {
    ;(supabase.auth as any).getUser = vi.fn().mockResolvedValue({ data: { user: authUser('u1') }, error: null })
    const { maybeSingle } = profilesChain(null)

    const first = await authContextService.getCurrentContext()
    const second = await authContextService.getCurrentContext()

    expect(first.isAuthenticated).toBe(false)
    expect(second.isAuthenticated).toBe(false)
    // Transient (signup before the profile row exists): not pinned, so the next call retries.
    expect(maybeSingle).toHaveBeenCalledTimes(2)
  })
})
