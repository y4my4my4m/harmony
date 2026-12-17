import { beforeEach, describe, expect, it, vi } from 'vitest'
import { supabase } from '@/supabase'

// A thread's parent message written by a bot: the bot's name and avatar come from the user
// cache (userDataService.ensureBotsLoaded, getUser), never from an embedded read of bots.

const bots = vi.hoisted(() => ({
  cache: {} as Record<string, { id: string; username: string; displayName: string; avatarUrl?: string }>,
  ensureBotsLoaded: vi.fn(async (_ids: string[]) => {}),
}))

vi.mock('@/services/userDataService', () => ({
  userDataService: {
    ensureBotsLoaded: bots.ensureBotsLoaded,
    getUser: (id: string) => bots.cache[id] ?? null,
  },
}))
vi.mock('@/services/AuthContextService', () => ({
  authContextService: { getCurrentProfileId: vi.fn(async () => '11111111-1111-1111-1111-111111111111') },
}))
vi.mock('@/utils/messageEmbedUtils', () => ({ ensureMessageEmbeds: vi.fn() }))
vi.mock('@/utils/messageDecryption', () => ({ processMessageDecryption: async (rows: unknown[]) => rows }))

import { threadService } from '@/services/ThreadService'
import { getForeignAuthor } from '@/utils/messageAuthor'

const BOT = 'b0700000-0000-4000-8000-000000000001'
const selects: Record<string, string> = {}

function serve(parent: Record<string, unknown>) {
  vi.spyOn(supabase, 'from').mockImplementation(((table: string) => {
    const rows: Record<string, unknown> = {
      threads: { id: 't1', channel_id: 'c1', created_by: null, parent_message_id: 'm1', name: 'A thread' },
      channels: { name: 'general', server_id: 's1' },
      messages: { id: 'm1', channel_id: 'c1', content: [{ type: 'text', text: 'hi' }], user_id: null, metadata: {}, ...parent },
      thread_members: null,
    }
    const chain: any = {
      select: (columns: string) => { selects[table] = columns; return chain },
      eq: () => chain,
      single: async () => ({ data: rows[table], error: null }),
      maybeSingle: async () => ({ data: rows[table], error: null }),
    }
    return chain
  }) as any)
}

beforeEach(() => {
  vi.restoreAllMocks()
  bots.ensureBotsLoaded.mockClear()
  bots.cache = {}
})

describe('getThread, a parent message written by a bot', () => {
  it('reads no bots row with the message and names the bot from the user cache', async () => {
    bots.cache[BOT] = { id: BOT, username: 'ody', displayName: 'Ody :robot:', avatarUrl: '/ody.webp' }
    serve({ bot_id: BOT })
    const thread = await threadService.getThread('t1', true)

    expect(selects.messages).not.toMatch(/bots/)
    expect(bots.ensureBotsLoaded).toHaveBeenCalledWith([BOT])
    expect(getForeignAuthor(thread!.parent_message)).toEqual({ name: 'Ody :robot:', avatar_url: '/ody.webp' })
  })

  it('leaves the message as read when the bot cannot be read', async () => {
    serve({ bot_id: BOT })
    const thread = await threadService.getThread('t1', true)
    expect(bots.ensureBotsLoaded).toHaveBeenCalledWith([BOT])
    expect(thread!.parent_message).not.toHaveProperty('bot')
  })

  it('looks up no bot for a bridged person or a webhook speaking through one, nor for a member', async () => {
    serve({ bot_id: BOT, metadata: { discord_user: { id: '42', username: 'gus', display_name: 'Gus' } } })
    expect(getForeignAuthor((await threadService.getThread('t1', true))!.parent_message)?.name).toBe('Gus')
    serve({ bot_id: BOT, metadata: { webhook: { id: 'w1', name: 'Deploys', avatar_url: null } } })
    expect(getForeignAuthor((await threadService.getThread('t1', true))!.parent_message)?.name).toBe('Deploys')
    serve({ bot_id: null, user_id: 'u1' })
    await threadService.getThread('t1', true)
    expect(bots.ensureBotsLoaded).not.toHaveBeenCalled()
  })
})
