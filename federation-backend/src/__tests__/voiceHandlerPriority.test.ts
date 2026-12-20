import { describe, it, expect, vi, beforeEach } from 'vitest'

// Voice join and leave of a local member (queue/handlers/voiceHandler.ts) leave at priority 9,
// below every other live delivery and above the paced ones (DeliveryQueue.PACED_PRIORITY).

vi.mock('../config/index.js', () => ({
  default: { INSTANCE_DOMAIN: 'harmony.test' },
  config: { INSTANCE_DOMAIN: 'harmony.test' },
}))
vi.mock('../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
const enqueue = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../activitypub/DeliveryQueue.js', () => ({ DeliveryQueue: { enqueue }, PACED_PRIORITY: 10 }))
const recipients = vi.hoisted(() => vi.fn(async () => [] as any[]))
vi.mock('../utils/federationUtils.js', () => ({ getChannelRecipientGroups: recipients }))

const USER = '00000000-0000-4000-8000-0000000000b1'
const CHANNEL = '00000000-0000-4000-8000-0000000000c1'
const SERVER = '00000000-0000-4000-8000-0000000000a1'
let server: Record<string, unknown> = {}

vi.mock('../config/supabase.js', () => ({
  getSupabaseClient: () => ({
    from(table: string) {
      const row = table === 'profiles'
        ? { id: USER, username: 'ann', federated_id: null, is_local: true }
        : table === 'channels'
          ? { id: CHANNEL, name: 'Lounge', ap_id: null, server }
          : table === 'servers' ? server : null
      const builder: any = {
        select: () => builder,
        update: () => builder,
        eq: () => builder,
        single: () => Promise.resolve({ data: row, error: null }),
        then: (resolve: any) => resolve({ data: null, error: null }),
      }
      return builder
    },
  }),
}))

const { handleVoiceJoinJob, handleVoiceLeaveJob } = await import('../queue/handlers/voiceHandler.js')
const { PACED_PRIORITY } = await import('../activitypub/DeliveryQueue.js')

const job = { channel_id: CHANNEL, server_id: SERVER, user_id: USER } as any
const priorities = () => enqueue.mock.calls.map((call: any[]) => call[3])

beforeEach(() => {
  enqueue.mockClear()
  recipients.mockReset()
  recipients.mockResolvedValue([])
})

describe('voice join and leave', () => {
  describe('in a server hosted elsewhere, to its inbox', () => {
    beforeEach(() => {
      server = { id: SERVER, name: 'Elsewhere', federation_enabled: true, is_local_server: false, federation_inbox_url: 'https://host.test/servers/x/inbox' }
    })

    it('a join leaves at priority 9', async () => {
      await handleVoiceJoinJob(job)
      expect(enqueue.mock.calls.map((call: any[]) => [/Join$/.test(call[0].type), call[1]])).toEqual([[true, 'https://host.test/servers/x/inbox']])
      expect(priorities()).toEqual([9])
      expect(priorities()[0]).toBeLessThan(PACED_PRIORITY)
    })

    it('a leave leaves at priority 9', async () => {
      await handleVoiceLeaveJob(job)
      expect(enqueue.mock.calls.map((call: any[]) => [/Leave$/.test(call[0].type), call[1]])).toEqual([[true, 'https://host.test/servers/x/inbox']])
      expect(priorities()).toEqual([9])
    })
  })

  describe('in a server hosted here, to each member instance', () => {
    beforeEach(() => {
      server = { id: SERVER, name: 'Here', federation_enabled: true, is_local_server: true, federation_inbox_url: null }
      recipients.mockResolvedValue([{ instance: 'one.test', shared_inbox: 'https://one.test/inbox' }, { instance: 'two.test', shared_inbox: null }])
    })

    it('a join and a leave leave at priority 9', async () => {
      await handleVoiceJoinJob(job)
      await handleVoiceLeaveJob(job)
      expect(enqueue.mock.calls.map((call: any[]) => call[1])).toEqual([
        'https://one.test/inbox', 'https://two.test/inbox', 'https://one.test/inbox', 'https://two.test/inbox',
      ])
      expect(priorities()).toEqual([9, 9, 9, 9])
    })
  })
})
