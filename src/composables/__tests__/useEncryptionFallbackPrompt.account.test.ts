/**
 * A plaintext consent belongs to the account that gave it: the next account on the device is
 * asked again, after a sign-out and when another account's session replaces it; a prompt still
 * open at sign-out is declined.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const account = vi.hoisted(() => ({ current: 'account-a' as string | null }))
vi.mock('@/utils/userScopedStorage', () => ({ userStorage: { getCurrentUser: () => account.current } }))

import {
  encryptionFallbackPromptState,
  forgetPlaintextFallbackConsents,
  useEncryptionFallbackPrompt,
} from '../useEncryptionFallbackPrompt'

const locked = () => vi.fn()
  .mockRejectedValueOnce({ code: 'ENCRYPTION_UNAVAILABLE' })
  .mockResolvedValueOnce('sent')
const opts = { scope: 'dm' as const, contextKey: 'dm:shared-conversation' }

describe('plaintext consent per account', () => {
  beforeEach(() => {
    account.current = 'account-a'
    forgetPlaintextFallbackConsents()
  })

  it('asks the next account again after a sign-out', async () => {
    const { runWithEncryptionFallback } = useEncryptionFallbackPrompt()
    const confirm = vi.fn().mockReturnValue(true)
    await runWithEncryptionFallback(locked(), { ...opts, confirm })
    await runWithEncryptionFallback(locked(), { ...opts, confirm })
    expect(confirm).toHaveBeenCalledTimes(1)

    forgetPlaintextFallbackConsents()
    account.current = 'account-b'
    const send = locked()
    const result = await runWithEncryptionFallback(send, { ...opts, confirm })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ result: 'sent', status: 'ok' })
  })

  it('asks another account whose session replaced the first without a sign-out', async () => {
    const { runWithEncryptionFallback } = useEncryptionFallbackPrompt()
    const confirm = vi.fn().mockReturnValue(true)
    await runWithEncryptionFallback(locked(), { ...opts, confirm })

    account.current = 'account-b'
    const declined = vi.fn().mockReturnValue(false)
    const send = vi.fn().mockRejectedValue({ code: 'ENCRYPTION_UNAVAILABLE' })
    const result = await runWithEncryptionFallback(send, { ...opts, confirm: declined })
    expect(declined).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ status: 'declined' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({ allowPlaintextFallback: false })
  })

  it('declines a prompt still open at sign-out', async () => {
    const { runWithEncryptionFallback } = useEncryptionFallbackPrompt()
    const send = vi.fn().mockRejectedValue({ code: 'ENCRYPTION_UNAVAILABLE' })
    const pending = runWithEncryptionFallback(send, opts)
    await vi.waitFor(() => expect(encryptionFallbackPromptState.value.open).toBe(true))

    forgetPlaintextFallbackConsents()
    expect(encryptionFallbackPromptState.value.open).toBe(false)
    expect(await pending).toEqual({ status: 'declined' })
    expect(send).toHaveBeenCalledTimes(1)
  })
})
