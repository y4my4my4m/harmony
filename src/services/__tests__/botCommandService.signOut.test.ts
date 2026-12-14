/**
 * The bots of a command list read for an account that signs out meanwhile (clearBotCommandCache
 * runs at sign-out) are not cached for the next account.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/services/instanceCapabilities', () => ({ hasCapability: (name: string) => name === 'bot-commands' }))
const primeBots = vi.hoisted(() => vi.fn())
vi.mock('@/services/userDataService', () => ({ userDataService: { primeBots } }))

import { supabase } from '@/supabase'
import { clearBotCommandCache, getChannelBotCommands, type ChannelBotCommand } from '@/services/botCommandService'

const rpc = supabase.rpc as unknown as ReturnType<typeof vi.fn>
const bot = { id: 'b0000000-0000-4000-8000-000000000001', username: 'helper', display_name: 'Helper', avatar_url: null }
const command = { id: 'c1', name: 'ping', description: 'Ping', options: [], bot } as unknown as ChannelBotCommand

describe('bot command lists across a sign-out', () => {
  it('a list answered after the sign-out primes no bot', async () => {
    let answer: (value: unknown) => void = () => {}
    rpc.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const reading = getChannelBotCommands('channel-a')
    clearBotCommandCache()
    answer({ data: [command], error: null })
    expect(await reading).toEqual([command])
    expect(primeBots).not.toHaveBeenCalled()
  })

  it('a list answered in the same session primes its bots', async () => {
    rpc.mockResolvedValueOnce({ data: [command], error: null })
    await getChannelBotCommands('channel-b')
    expect(primeBots).toHaveBeenCalledWith([bot])
  })
})
