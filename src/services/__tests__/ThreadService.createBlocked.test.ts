import { beforeEach, describe, expect, it, vi } from 'vitest'
import { supabase } from '@/supabase'

// A thread whose name an AutoMod rule blocks is refused with AUTOMOD_BLOCKED:<type>, the rule's
// notice in DETAIL and its block message in HINT (automod_thread_name_guard). The error create_thread
// and create_channel_thread reject with keeps them, so the caller shows the server's own text.

vi.mock('vue-toastification', () => ({ useToast: () => ({ error: vi.fn() }) }))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: vi.fn(async () => '11111111-1111-1111-1111-111111111111') },
}))

import { threadService } from '@/services/ThreadService'
import { moderationRejectionFromError } from '@/services/AutoModService'

const blocked = {
  code: 'P0001',
  message: 'AUTOMOD_BLOCKED:keyword',
  details: JSON.stringify({ rule_type: 'keyword', rule_name: 'Words', message: 'Thread titles stay clean here.' }),
  hint: 'Thread titles stay clean here.',
}

function answer(error: Record<string, unknown>) {
  vi.spyOn(supabase, 'rpc').mockImplementation((async () => ({ data: null, error })) as any)
}

const refusal = async (create: () => Promise<unknown>) => {
  try {
    await create()
  } catch (error) {
    return error
  }
  throw new Error('the create resolved')
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('thread creates AutoMod refuses', () => {
  it('createThread keeps the rule\'s notice: the caller shows its block message', async () => {
    answer(blocked)
    const error = await refusal(() => threadService.createThread({ message_id: 'm1', name: 'bad words' }))
    expect(error).toMatchObject({ message: 'AUTOMOD_BLOCKED:keyword', details: blocked.details, hint: blocked.hint })
    expect(moderationRejectionFromError(error)?.message).toBe('Thread titles stay clean here.')
  })

  it('createChannelThread keeps the rule\'s notice: the caller shows its block message', async () => {
    answer(blocked)
    const error = await refusal(() => threadService.createChannelThread('c1', 'bad words'))
    expect(moderationRejectionFromError(error)?.message).toBe('Thread titles stay clean here.')
  })

  it('a rule with no block message reads as its type\'s sentence; a timeout keeps its end', async () => {
    answer({ ...blocked, message: 'AUTOMOD_BLOCKED:invites', details: JSON.stringify({ rule_type: 'invites', rule_name: 'Invites', message: null }), hint: null })
    const plain = await refusal(() => threadService.createChannelThread('c1', 'discord.gg/x'))
    expect(moderationRejectionFromError(plain)?.message).toBe('Your message was blocked: invites to other servers are not allowed here.')

    answer({ code: 'P0001', message: 'MEMBER_TIMED_OUT:1893456000', details: null, hint: null })
    const timedOut = await refusal(() => threadService.createChannelThread('c1', 'later'))
    expect(moderationRejectionFromError(timedOut)).toMatchObject({ code: 'MEMBER_TIMED_OUT', details: { until: '1893456000' } })
  })
})
