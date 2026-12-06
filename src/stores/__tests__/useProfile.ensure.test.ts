// The current profile is fetched once per auth user: the layout calls ensure after the router
// guard already fetched, and that second call must not hit the network again. A different auth
// user refetches, so a stale profile from a previous account is never reused as the current one.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { services } from '@/services'
import { useProfileStore } from '@/stores/useProfile'

const profile = (id: string) => ({ id, username: `u-${id}`, display_name: id }) as any
const fetch = vi.spyOn(services.profiles, 'fetchProfileByAuthUserId')
const fetchById = vi.spyOn(services.profiles, 'fetchProfile')

describe('profile ensure-by-auth-user', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    fetch.mockReset()
    fetchById.mockReset()
  })

  it('fetches once per auth user and records whose profile it is', async () => {
    fetch.mockResolvedValue(profile('p1'))
    const store = useProfileStore()

    await store.ensureProfileByAuthUserId('auth-1')
    await store.ensureProfileByAuthUserId('auth-1')

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(store.profileAuthUserId).toBe('auth-1')
  })

  it('refetches for a different auth user even while a profile is loaded', async () => {
    fetch.mockResolvedValueOnce(profile('p1')).mockResolvedValueOnce(profile('p2'))
    const store = useProfileStore()

    await store.ensureProfileByAuthUserId('auth-1')
    await store.ensureProfileByAuthUserId('auth-2')

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(store.profile?.id).toBe('p2')
    expect(store.profileAuthUserId).toBe('auth-2')
  })

  it('retries after a failed fetch', async () => {
    fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(profile('p1'))
    const store = useProfileStore()

    await store.ensureProfileByAuthUserId('auth-1')
    await store.ensureProfileByAuthUserId('auth-1')

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(store.profileFetchFailed).toBe(false)
  })

  it('refetches after clearProfile', async () => {
    fetch.mockResolvedValue(profile('p1'))
    const store = useProfileStore()

    await store.ensureProfileByAuthUserId('auth-1')
    store.clearProfile()
    await store.ensureProfileByAuthUserId('auth-1')

    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not reuse a profile replaced by fetchProfile as the recorded account', async () => {
    fetch.mockResolvedValueOnce(profile('p1'))
    fetchById.mockResolvedValueOnce(profile('p2'))
    const store = useProfileStore()

    await store.ensureProfileByAuthUserId('auth-1')
    // A foreign-profile view replaces the store's profile under the same marker.
    await store.fetchProfile('profile-2')

    expect(store.profileAuthUserId).toBeNull()

    fetch.mockResolvedValueOnce(profile('p1-again'))
    await store.ensureProfileByAuthUserId('auth-1')

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(store.profile?.id).toBe('p1-again')
  })
})
