// @vitest-environment node
/**
 * npm run lint:names (.eslintrc.names.cjs): one fixture per shape the rule rejects, and the
 * shapes it lets through. A fixture is linted as the file its path names; no file is written.
 */
import { resolve } from 'node:path'
import { ESLint } from 'eslint'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const eslint = new ESLint({ cwd: ROOT, useEslintrc: false, overrideConfigFile: resolve(ROOT, '.eslintrc.names.cjs') })

/** The rules that reported `code` linted as `path`; one name may match several selectors of a rule. */
async function reported(path: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: resolve(ROOT, path) })
  return [...new Set(result.messages.map((m) => `${m.ruleId}${m.fatal ? ' (fatal)' : ''}`))]
}
const template = (body: string, path = 'src/components/Fixture.vue') => reported(path, `<template>\n  <div>\n    ${body}\n  </div>\n</template>\n`)
const script = (body: string, path = 'src/services/fixture.ts') => reported(path, `${body}\n`)

const NAME = 'vue/no-restricted-syntax'
const BOTS = 'no-restricted-syntax'

describe('lint:names, names in template text', () => {
  it.each([
    ['a display name getter', '<span>{{ getUserDisplayName(id).value }}</span>'],
    ['a getter on an object', '<span>{{ users.getAuthorDisplayName(message).value }}</span>'],
    ['a displayName member', '<span>{{ user.displayName }}</span>'],
    ['a display_name column', '<span>{{ profile.display_name || profile.username }}</span>'],
    ['a prefixed display_name column', '<span>{{ thread.creator_display_name }}</span>'],
    ['a displayName identifier', '<span>{{ displayName }}</span>'],
    ['a name held as *DisplayName', '<span>{{ partnerDisplayName }}</span>'],
    ['the target_name of a share', '<span class="drive-share__item-name">{{ share.target_name || share.target_id }}</span>'],
    ['the name of a quoted author', '<a class="social-embed__name">{{ quote.author.name || quote.author.handle }}</a>'],
    ['the name of an author', '<span>{{ author.name }}</span>'],
    ['the name of a *Author', '<span>{{ quoteAuthor.name }}</span>'],
    ['the name of a member called *Author', '<span>{{ props.replyAuthor.name }}</span>'],
  ])('rejects %s', async (_what, body) => {
    expect(await template(body)).toEqual([NAME])
  })

  it.each([
    ['DisplayName with the name as its fallback', '<DisplayName :fallback="quote.author.name || quote.author.handle" />'],
    ['DisplayName by id', '<DisplayName :user-id="share.target_id" :fallback="share.target_name" />'],
    ['a name in an attribute', '<img :alt="author.name" :title="user.display_name" :aria-label="displayName" />'],
    ['a server and a channel name', '<span>{{ server.name }} #{{ channel.name }}</span>'],
    ['an author\'s handle', '<span>{{ quote.author.handle }}</span>'],
    ['a username', '<span>@{{ person.username }}</span>'],
    ['text marked as no name', '<!-- eslint-disable-next-line vue/no-restricted-syntax -- a server or a channel, not a person -->\n    <span>{{ share.target_name }}</span>'],
  ])('lets through %s', async (_what, body) => {
    expect(await template(body)).toEqual([])
  })

  it('does not lint DisplayName itself', async () => {
    expect(await template('<span>{{ displayName }}</span>', 'src/components/DisplayName.vue')).toEqual([])
  })
})

describe('lint:names, reads of the bots table', () => {
  it.each([
    ['the table', `supabase.from('bots').select('id, username, display_name').eq('id', id)`],
    ['an embed with a foreign key hint', `supabase.from('messages').select('id, bot_id, bot:bots!messages_bot_id_fkey(id, username, display_name, avatar_url)').eq('id', id)`],
    ['an embed in a template string', 'supabase.from(\'bot_server_permissions\').select(`bot:bots(${columns})`).eq(\'server_id\', serverId)'],
    ['an embed without an alias', `supabase.from('bot_server_permissions').select('bot_id, bots(username, avatar_url)')`],
    ['an inner embed', `supabase.from('bot_server_permissions').select('bot_id, bot:bots!inner(id, username)')`],
    ['an embed first in the select', `supabase.from('bot_server_permissions').select('bots(username)')`],
  ])('rejects %s', async (_what, body) => {
    expect(await script(body)).toEqual([BOTS])
  })

  it('rejects an embed in a component script', async () => {
    const code = `<script setup lang="ts">\nconst rows = supabase.from('messages').select('id, bot:bots(username)')\n</script>\n`
    expect(await reported('src/components/Fixture.vue', code)).toEqual([BOTS])
  })

  it.each([
    ['another table whose name ends in bots', `supabase.from('robots').select('id, owner:robots(name)')`],
    ['bot columns of another table', `supabase.from('bot_server_permissions').select('bot_id, is_active')`],
    ['text about bots', `const text = 'No bots (yet) in this server'.length + 'bots'.length`],
    ['a read marked as drawing no bot', `supabase.from('bot_server_permissions')\n  // eslint-disable-next-line no-restricted-syntax -- reads bot_type; draws no bot\n  .select('bot:bots(bot_type)')`],
  ])('lets through %s', async (_what, body) => {
    expect(await script(body)).toEqual([])
  })

  it('leaves bot management and tests alone', async () => {
    const read = `supabase.from('bots').select('id, bot:bots(username)')`
    expect(await script(read, 'src/components/settings/user/fixture.ts')).toEqual([])
    expect(await script(read, 'src/services/__tests__/fixture.test.ts')).toEqual([])
  })
})
