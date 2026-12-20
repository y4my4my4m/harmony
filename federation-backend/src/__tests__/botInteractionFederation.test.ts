import { beforeEach, describe, expect, it, vi } from 'vitest'

// The slash command a bot's message answers, across instances (interactionLine.ts), and the host's
// job sending an interaction to its invoker's instance (botInteractionRemoteHandler.ts).

const cfg = vi.hoisted(() => ({ INSTANCE_DOMAIN: 'host.test', PUBLIC_SUPABASE_URL: 'https://db.host.test', SUPABASE_URL: 'http://kong:8000' }))
vi.mock('../config/index.js', () => ({ default: cfg, config: cfg }))
vi.mock('../utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../utils/urlUtils.js', () => ({ getFullAvatarUrl: (p: string | null) => (p ? `https://host.test/a/${p}` : null) }))
vi.mock('../activitypub/DeliveryQueue.js', () => ({ DeliveryQueue: { enqueue: vi.fn(async () => {}) } }))

type Row = Record<string, any>
let tables: Record<string, Row[]> = {}
function from(name: string) {
  const filters: Array<(r: Row) => boolean> = []
  const rows = () => (tables[name] ?? []).filter((r) => filters.every((f) => f(r)))
  const chain: any = {
    select: () => chain,
    eq: (col: string, value: unknown) => { filters.push((r) => r[col] === value); return chain },
    in: (col: string, values: unknown[]) => { filters.push((r) => values.includes(r[col])); return chain },
    maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
    then: (resolve: any) => resolve({ data: rows(), error: null }),
  }
  return chain
}
vi.mock('../config/supabase.js', () => ({ getSupabaseClient: () => ({ from }) }))

const { withInteractionActors, harmonyInteraction, interactionMetadata } = await import('../activitypub/interactionLine.js')
const { handleBotInteractionRemoteJob } = await import('../queue/handlers/botInteractionRemoteHandler.js')
const { DeliveryQueue } = await import('../activitypub/DeliveryQueue.js')

const BOB = '22222222-0000-4000-8000-000000000002'
const ZED = '99999999-0000-4000-8000-000000000001'
const IID = 'dddddddd-0000-4000-8000-000000000001'
const SERVER = 'bbbbbbbb-0000-4000-8000-000000000001'

beforeEach(() => {
  vi.mocked(DeliveryQueue.enqueue).mockClear()
  tables = {
    profiles: [
      { id: BOB, username: 'bob', is_local: true, federated_id: null },
      { id: ZED, username: 'zed', is_local: false, federated_id: 'https://peer.test/users/zed' },
    ],
    bots: [{ id: 'f0000000-0000-4000-8000-000000000001', username: 'pokebot', display_name: 'PokéBot', avatar_url: 'p.png' }],
    bot_interactions: [{
      id: IID, bot_id: 'f0000000-0000-4000-8000-000000000001', server_id: SERVER, channel_id: 'cccccccc-0000-4000-8000-000000000001',
      thread_id: null, user_id: ZED, command_name: 'catch', status: 'responded', error: null, ephemeral: true,
      response_message_id: null, revision: 3, respond_by: new Date(Date.now() + 1000).toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      replies: [{ id: 'r1', created_at: '2026-12-20T00:00:00Z', content: [{ type: 'emoji', emoji: { name: 'ball', url: 'emojis/ball.png' } }] }],
    }],
  }
})

describe('the interaction line', () => {
  it('names the invoker by actor URL on a bot message, local or remote', async () => {
    const rows = [
      { bot_id: 'b', metadata: { interaction: { id: IID, name: 'catch', user_id: BOB } } },
      { bot_id: 'b', metadata: { interaction: { id: IID, name: 'catch', user_id: ZED, followup: true } } },
    ]
    await withInteractionActors({ from }, rows)
    expect(rows.map(harmonyInteraction)).toEqual([
      { id: IID, name: 'catch', actor: 'https://host.test/users/bob' },
      { id: IID, name: 'catch', actor: 'https://peer.test/users/zed', followup: true },
    ])
    expect(harmonyInteraction({ metadata: { interaction: { id: IID, name: 'x' } } })).toBeUndefined()
  })

  it('stores the profile held for the actor, and none for an unknown one', async () => {
    expect(await interactionMetadata({ id: IID, name: 'catch', actor: 'https://host.test/users/bob' }))
      .toEqual({ id: IID, name: 'catch', user_id: BOB })
    expect(await interactionMetadata({ id: IID, name: 'catch', actor: 'https://peer.test/users/zed', followup: true }))
      .toEqual({ id: IID, name: 'catch', user_id: ZED, followup: true })
    expect(await interactionMetadata({ id: IID, name: 'catch', actor: 'https://nowhere.test/users/x' })).toEqual({ id: IID, name: 'catch' })
    expect(await interactionMetadata({ id: 'nope', name: 'catch' })).toBeNull()
  })
})

describe('bot-interaction-remote', () => {
  it('sends the whole interaction to the invoker\'s instance, signed by the Group', async () => {
    await handleBotInteractionRemoteJob({ id: IID })
    const [payload, endpoint, signer] = vi.mocked(DeliveryQueue.enqueue).mock.calls[0] as any[]
    expect(endpoint).toBe('https://peer.test/api/federation/bot-commands/interaction')
    expect(signer).toEqual({ serverId: SERVER })
    expect(payload.v).toBe(1)
    expect(payload.actor).toBe(`https://host.test/servers/${SERVER}`)
    expect(payload.interaction).toMatchObject({
      id: IID, server: `https://host.test/servers/${SERVER}`, actor: 'https://peer.test/users/zed', command: 'catch',
      status: 'responded', ephemeral: true, revision: 3, response: null,
      bot: { username: 'pokebot', avatar_url: 'https://host.test/a/p.png' },
    })
    expect(payload.interaction.replies[0].content[0].emoji.url).toBe('https://db.host.test/emojis/ball.png')
  })

  it('sends nothing for a local invoker', async () => {
    tables.bot_interactions[0].user_id = BOB
    await handleBotInteractionRemoteJob({ id: IID })
    expect(DeliveryQueue.enqueue).not.toHaveBeenCalled()
  })
})
