// Journey: opening a forum post (create_forum_post, ForumNewPost).
//   - a refused title or tag check leaves the message and its attachment in the form, sends
//     nothing and starts no slow mode countdown;
//   - AutoMod blocking the first message or the title leaves no post, shows the member the
//     server's block notice with the draft intact, and leaves the event, the moderators' alert
//     and the timeout a blocked channel message leaves;
//   - a GIF picked with /gif or from the picker waits in the draft; the post is published on
//     Post, once, with the typed text; the form has no microphone;
//   - Post on an empty message says so; two presses while the create runs open one post; a slow
//     mode refusal names the wait and starts the composer's countdown;
//   - renaming a post to a name AutoMod blocks keeps the old name and leaves the event and the
//     alert of a blocked edit;
//   - a webhook's post whose first message AutoMod blocks answers 403, opens no post and leaves
//     the event and the alert.
//
// The GIF proxy (/api/federation/gifs) is answered here; media comes from media.gif.test.
// Webhook posts go to the federation backend's /webhooks/channels route (e2e/specs/backend.ts).

import { test, expect, type Page } from '@playwright/test'
import {
  addMember,
  adminClient,
  createUser,
  deleteUser,
  dismissAnnouncements,
  loadApp,
  seedServer,
  signIn,
  userClient,
  type SeededServer,
  type SpecUser,
} from './harness'
import { startBackend } from './backend'

test.describe.configure({ mode: 'serial' })

const admin = adminClient()
let owner: SpecUser
let drafter: SpecUser
let blocked: SpecUser
let picker: SpecUser
let hasty: SpecUser
let server: SeededServer
let modLogId: string
const forums: Record<'tagged' | 'moderated' | 'media' | 'slow', string> = { tagged: '', moderated: '', media: '', slow: '' }

// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const forumView = (page: Page) => page.getByTestId('forum-view')
const form = (page: Page) => page.getByTestId('forum-new-post')
const editor = (page: Page) => form(page).locator('[data-testid="message-input"] .rich-text-editor')
const formError = (page: Page) => form(page).getByTestId('forum-new-post-error')
const previews = (page: Page) => form(page).getByTestId('file-preview-item')
const picks = (page: Page) => form(page).getByTestId('forum-new-post-pick')
const cooling = (page: Page) => form(page).locator('.slowmode-indicator.cooling')
const editorText = async (page: Page) => (await editor(page).innerText()).replace(/ /g, ' ').trim()

async function openForum(page: Page, channelId: string) {
  await loadApp(page, `/chat/${server.id}/${channelId}`, forumView(page))
  await dismissAnnouncements(page)
  await expect(forumView(page)).toBeVisible({ timeout: 30000 })
}

async function openForm(page: Page) {
  await forumView(page).getByTestId('forum-new-post-btn').click()
  await expect(form(page)).toBeVisible({ timeout: 15000 })
}

async function typeMessage(page: Page, text: string) {
  await editor(page).click()
  await editor(page).pressSequentially(text, { delay: 10 })
}

async function attachPng(page: Page) {
  await form(page).getByTestId('composer-file-input').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG })
  await expect(previews(page).filter({ hasText: 'pixel.png' })).toContainText('Uploaded', { timeout: 15000 })
}

/** Counts create_forum_post requests the page sends from here on. */
function countCreates(page: Page): { count: number } {
  const seen = { count: 0 }
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/rpc/create_forum_post')) seen.count += 1
  })
  return seen
}

const threadsOf = async (channelId: string) => {
  const { data, error } = await admin.from('threads').select('id, name').eq('channel_id', channelId)
  if (error) throw new Error(`threads: ${error.message}`)
  return data ?? []
}

const messagesOf = async (channelId: string) => {
  const { data, error } = await admin.from('messages').select('id, content, thread_id, is_system').eq('channel_id', channelId)
  if (error) throw new Error(`messages: ${error.message}`)
  return data ?? []
}

const eventsOf = async (user: SpecUser) => {
  const { data, error } = await admin.from('automod_events')
    .select('rule_name, event_type, hits, actions, channel_id, message_id, content_excerpt')
    .eq('server_id', server.id).eq('user_id', user.id).order('last_hit_at', { ascending: true })
  if (error) throw new Error(`automod_events: ${error.message}`)
  return data ?? []
}

const alertsFor = async (user: SpecUser) => {
  const { data, error } = await admin.from('messages').select('id, metadata').eq('channel_id', modLogId).eq('is_system', true)
  if (error) throw new Error(`alerts: ${error.message}`)
  return (data ?? []).filter((m) => m.metadata?.type === 'automod_alert' && m.metadata?.automod?.user_id === user.id)
}

const gif = (i: number) => ({
  kind: 'gif',
  id: `g${i}`,
  title: `caption ${i}`,
  media_formats: {
    gif: { url: `https://media.gif.test/full/${i}.svg` },
    gifpreview: { url: `https://media.gif.test/thumb/${i}.svg` },
    mp4: { url: `https://media.gif.test/full/${i}.svg` },
    webm: { url: `https://media.gif.test/full/${i}.svg` },
  },
})

async function mockGifs(page: Page) {
  await page.route('**/api/federation/gifs/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: Array.from({ length: 8 }, (_, i) => gif(i)), page: 1, hasNext: false }) }),
  )
  await page.route('https://media.gif.test/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="100%" height="100%" fill="#345"/></svg>',
    }),
  )
}

test.beforeAll(async () => {
  owner = await createUser(admin, 'fnpo')
  drafter = await createUser(admin, 'fnpd')
  blocked = await createUser(admin, 'fnpb')
  picker = await createUser(admin, 'fnpp')
  hasty = await createUser(admin, 'fnph')
  server = await seedServer(admin, owner, `New posts ${owner.username}`)
  for (const user of [drafter, blocked, picker, hasty]) await addMember(admin, user, server.id)

  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const category = general?.category ?? null
  const channels = await admin.from('channels').insert([
    { server_id: server.id, name: 'tagged', type: 15, category, slowmode_seconds: 30 },
    { server_id: server.id, name: 'moderated', type: 15, category },
    { server_id: server.id, name: 'media', type: 15, category },
    { server_id: server.id, name: 'slow', type: 15, category, slowmode_seconds: 120 },
    { server_id: server.id, name: 'mod-log', type: 0, category },
  ]).select('id, name')
  if (channels.error) throw new Error(`channels: ${channels.error.message}`)
  for (const channel of channels.data ?? []) {
    if (channel.name === 'mod-log') modLogId = channel.id
    else forums[channel.name as keyof typeof forums] = channel.id
  }

  const tag = await admin.from('forum_tags').insert({ channel_id: forums.tagged, name: 'question', moderated: false, position: 0 })
  if (tag.error) throw new Error(`tag: ${tag.error.message}`)
  const settings = await admin.from('forum_settings').update({ require_tag: true }).eq('channel_id', forums.tagged)
  if (settings.error) throw new Error(`forum settings: ${settings.error.message}`)

  const asOwner = await userClient(owner)
  const automod = await asOwner.rpc('update_server_automod_settings', {
    p_server_id: server.id,
    p_settings: { enabled: true, exempt_bots: false, alert_channel_id: modLogId },
  })
  if (automod.error) throw new Error(`automod settings: ${automod.error.message}`)
  for (const rule of [
    { name: 'Words', rule_type: 'keyword', config: { keywords: ['forbiddenword'] }, actions: { block: true, alert: true, block_message: 'Keep it clean.' } },
    { name: 'Slurs', rule_type: 'keyword', config: { keywords: ['vileword'] }, actions: { block: true, alert: false, timeout_seconds: 300 } },
  ]) {
    const saved = await asOwner.rpc('upsert_server_automod_rule', { p_server_id: server.id, p_rule: rule })
    if (saved.error) throw new Error(`automod rule ${rule.name}: ${saved.error.message}`)
  }
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server.id)
  for (const user of [owner, drafter, blocked, picker, hasty]) await deleteUser(admin, user)
})

test('a refused title or tag check keeps the message and its attachment', async ({ page }) => {
  test.setTimeout(150_000)
  const creates = countCreates(page)
  const text = 'Where is the export button'
  await signIn(page, drafter)
  await openForum(page, forums.tagged)
  await openForm(page)
  await typeMessage(page, text)
  await attachPng(page)

  const draftIntact = async () => {
    expect(await editorText(page)).toBe(text)
    await expect(previews(page)).toHaveCount(1)
    await expect(previews(page).filter({ hasText: 'pixel.png' })).toContainText('Uploaded')
    await expect(cooling(page)).toHaveCount(0)
    expect(creates.count).toBe(0)
  }

  await test.step('Enter without a title', async () => {
    await editor(page).press('Enter')
    await expect(formError(page)).toHaveText('Give the post a title.')
    await draftIntact()
  })

  await test.step('Enter without the required tag', async () => {
    await form(page).getByTestId('forum-new-post-title').fill('Export help')
    await editor(page).press('Enter')
    await expect(formError(page)).toHaveText('This forum requires a tag.')
    await draftIntact()
  })

  await test.step('with a tag the post opens with the message and the attachment', async () => {
    await form(page).getByTestId('forum-tag-question').click()
    const created = page.waitForResponse((r) => r.url().includes('/rpc/create_forum_post'))
    await form(page).getByTestId('forum-new-post-submit').click()
    expect((await created).ok()).toBe(true)
    await expect(form(page)).toBeHidden({ timeout: 15000 })
    expect(creates.count).toBe(1)

    const threads = await threadsOf(forums.tagged)
    expect(threads.map((t) => t.name)).toEqual(['Export help'])
    const starter = (await messagesOf(forums.tagged)).filter((m) => m.thread_id === threads[0].id)
    expect(starter).toHaveLength(1)
    const parts = starter[0].content as Array<{ type: string; text?: string; fileName?: string }>
    expect(parts.filter((p) => p.type === 'text').map((p) => p.text).join('')).toBe(text)
    expect(parts.filter((p) => p.type === 'file').map((p) => p.fileName)).toEqual(['pixel.png'])
  })
})

test('AutoMod blocks a post: notice, draft, event, alert and timeout, and no post', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, blocked)
  await openForum(page, forums.moderated)
  await openForm(page)
  const title = form(page).getByTestId('forum-new-post-title')

  const post = async () => {
    const answered = page.waitForResponse((r) => r.url().includes('/rpc/create_forum_post'))
    await form(page).getByTestId('forum-new-post-submit').click()
    return answered
  }
  const rewrite = async (text: string) => {
    await editor(page).click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.press('Backspace')
    await editor(page).pressSequentially(text, { delay: 10 })
  }

  await test.step('a blocked first message', async () => {
    await title.fill('Export help')
    await typeMessage(page, 'this has a forbiddenword in it')
    await attachPng(page)
    expect((await post()).status()).toBe(200)

    await expect(formError(page)).toHaveText('Keep it clean.')
    await expect(form(page)).toBeVisible()
    await expect(title).toHaveValue('Export help')
    expect(await editorText(page)).toBe('this has a forbiddenword in it')
    await expect(previews(page)).toHaveCount(1)

    const events = await eventsOf(blocked)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      rule_name: 'Words', event_type: 'message', hits: 1, actions: ['alert', 'block'],
      channel_id: forums.moderated, message_id: null,
    })
    expect(events[0].content_excerpt).toBe('Export help\nthis has a forbiddenword in it')
    expect(await alertsFor(blocked)).toHaveLength(1)
    expect(await threadsOf(forums.moderated)).toHaveLength(0)
    expect(await messagesOf(forums.moderated)).toHaveLength(0)
  })

  await test.step('a blocked title over a clean message', async () => {
    await title.fill('A forbiddenword title')
    await rewrite('nothing wrong here')
    expect((await post()).status()).toBe(200)

    await expect(formError(page)).toHaveText('Keep it clean.')
    expect(await editorText(page)).toBe('nothing wrong here')
    const events = (await eventsOf(blocked)).filter((e) => e.rule_name === 'Words')
    expect(events.reduce((sum, e) => sum + e.hits, 0)).toBe(2)
    expect(events.at(-1)?.content_excerpt).toBe('A forbiddenword title\nnothing wrong here')
    expect(await threadsOf(forums.moderated)).toHaveLength(0)
  })

  await test.step('a rule with a timeout times the member out', async () => {
    await title.fill('Weekly thread')
    await rewrite('a vileword here')
    expect((await post()).status()).toBe(200)

    await expect(formError(page)).toContainText('Your message was blocked: it contains a word this server does not allow. You are timed out until')
    const slurs = (await eventsOf(blocked)).filter((e) => e.rule_name === 'Slurs')
    expect(slurs).toHaveLength(1)
    expect(slurs[0]).toMatchObject({ event_type: 'message', hits: 1, actions: ['block', 'timeout'] })
    const { data: timeouts } = await admin.from('server_member_timeouts').select('source, until')
      .eq('server_id', server.id).eq('user_id', blocked.id)
    expect(timeouts).toHaveLength(1)
    expect(timeouts![0].source).toBe('automod')
    expect(new Date(timeouts![0].until).getTime()).toBeGreaterThan(Date.now())
  })

  await test.step('the timeout refuses the next post', async () => {
    await rewrite('a clean message')
    expect((await post()).ok()).toBe(false)
    await expect(formError(page)).toContainText('You are timed out in this server until')
    expect(await editorText(page)).toBe('a clean message')
    expect(await threadsOf(forums.moderated)).toHaveLength(0)
    expect(await messagesOf(forums.moderated)).toHaveLength(0)
  })
})

test('a GIF pick waits in the draft and the form has no microphone', async ({ page }) => {
  test.setTimeout(150_000)
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockGifs(page)
  const creates = countCreates(page)
  await signIn(page, picker)
  await openForum(page, forums.media)
  await openForm(page)

  await test.step('the composer offers GIFs and no microphone', async () => {
    await expect(form(page).getByTestId('composer-gif')).toHaveCount(1)
    await expect(form(page).locator('.mic-trigger')).toHaveCount(0)
  })

  await form(page).getByTestId('forum-new-post-title').fill('Cats')

  await test.step('a /gif pick joins the draft', async () => {
    await editor(page).click()
    await page.keyboard.type('/gif')
    await expect(page.locator('#auto-suggest-listbox')).toBeVisible({ timeout: 10000 })
    await page.keyboard.press('Enter')
    await expect(page.locator('.inline-gif-item')).toHaveCount(8, { timeout: 15000 })
    await page.locator('.inline-gif-item').first().click()

    await expect(picks(page)).toHaveCount(1)
    await expect(page.locator('.inline-gif-item')).toHaveCount(0)
    expect(await editorText(page)).toBe('')
    expect(creates.count).toBe(0)
  })

  await test.step('a GIF from the picker joins it, after text is typed', async () => {
    await typeMessage(page, 'look at this')
    await form(page).getByTestId('composer-gif').click()
    const popup = page.getByTestId('media-picker')
    await expect(popup.locator('.gif-item').first()).toBeVisible({ timeout: 15000 })
    // Picked by caption: masonry columns put the second GIF anywhere in DOM order.
    await popup.locator('.gif-item').filter({ has: page.getByAltText('caption 1', { exact: true }) }).click()

    await expect(popup).toHaveCount(0)
    await expect(picks(page)).toHaveCount(2)
    expect(await editorText(page)).toBe('look at this')
    expect(creates.count).toBe(0)
    expect(await threadsOf(forums.media)).toHaveLength(0)
  })

  await test.step('Post publishes the text and both GIFs, once', async () => {
    const created = page.waitForResponse((r) => r.url().includes('/rpc/create_forum_post'))
    await form(page).getByTestId('forum-new-post-submit').click()
    expect((await created).ok()).toBe(true)
    await expect(form(page)).toBeHidden({ timeout: 15000 })
    expect(creates.count).toBe(1)

    const threads = await threadsOf(forums.media)
    expect(threads.map((t) => t.name)).toEqual(['Cats'])
    const starter = (await messagesOf(forums.media)).filter((m) => m.thread_id === threads[0].id)
    expect(starter).toHaveLength(1)
    const parts = starter[0].content as Array<{ type: string; text?: string; url?: string }>
    expect(parts.filter((p) => p.type === 'text').map((p) => p.text).join('')).toBe('look at this')
    expect(parts.filter((p) => p.type === 'file').map((p) => p.url)).toEqual([
      'https://media.gif.test/full/0.svg',
      'https://media.gif.test/full/1.svg',
    ])
  })
})

test('an empty message, a second press and slow mode', async ({ page }) => {
  test.setTimeout(150_000)
  const creates = countCreates(page)
  await signIn(page, hasty)
  await openForum(page, forums.slow)
  await openForm(page)
  await form(page).getByTestId('forum-new-post-title').fill('Once')

  await test.step('Post on an empty message says a message is missing', async () => {
    await form(page).getByTestId('forum-new-post-submit').click()
    await expect(formError(page)).toHaveText('Write a message or add a file.')
    expect(creates.count).toBe(0)
  })

  await test.step('Enter twice while the create runs opens one post', async () => {
    await page.route('**/rpc/create_forum_post', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      await route.fallback()
    })
    await typeMessage(page, 'first post')
    await editor(page).press('Enter')
    await editor(page).press('Enter')
    await expect(form(page)).toBeHidden({ timeout: 20000 })
    await page.unroute('**/rpc/create_forum_post')

    expect(creates.count).toBe(1)
    expect((await threadsOf(forums.slow)).map((t) => t.name)).toEqual(['Once'])
  })

  await test.step('a post within slow mode is refused with the wait, and the countdown starts', async () => {
    // The opened post covers the list.
    await expect(page.locator('.thread-panel')).toBeVisible({ timeout: 15000 })
    await page.keyboard.press('Escape')
    await expect(page.locator('.thread-panel')).toBeHidden({ timeout: 15000 })
    await openForm(page)
    await form(page).getByTestId('forum-new-post-title').fill('Twice')
    await typeMessage(page, 'second post')
    await expect(cooling(page)).toHaveCount(0)
    const answered = page.waitForResponse((r) => r.url().includes('/rpc/create_forum_post'))
    await form(page).getByTestId('forum-new-post-submit').click()
    expect((await answered).ok()).toBe(false)

    await expect(formError(page)).toHaveText(/^Slowmode is on - you can send again in \d+s$/)
    await expect(cooling(page)).toHaveCount(1)
    expect(await editorText(page)).toBe('second post')
    await expect(form(page).getByTestId('forum-new-post-title')).toHaveValue('Twice')
    expect((await threadsOf(forums.slow)).map((t) => t.name)).toEqual(['Once'])
  })
})

test('a blocked rename keeps the name of the post and is recorded', async ({ page }) => {
  test.setTimeout(120_000)
  const asDrafter = await userClient(drafter)
  const opened = await asDrafter.rpc('create_forum_post', {
    p_channel_id: forums.moderated,
    p_title: 'Rename me',
    p_tag_ids: [],
    p_message: { content: [{ type: 'text', text: 'a post to rename' }], metadata: { created_via: 'harmony_client' } },
  })
  if (opened.error || !opened.data?.thread_id) throw new Error(`post: ${opened.error?.message ?? 'no thread'}`)
  const threadId: string = opened.data.thread_id
  const storedName = async () => (await admin.from('threads').select('name').eq('id', threadId).single()).data?.name

  await signIn(page, drafter)
  await openForum(page, forums.moderated)
  await forumView(page).getByTestId(`forum-post-${threadId}`).locator('.forum-post-open').click()
  const panel = page.locator('.thread-panel')
  const heading = panel.locator('.thread-info h3')
  await expect(heading).toHaveText('Rename me', { timeout: 15000 })

  const rename = async (name: string) => {
    await panel.getByRole('button', { name: 'Thread options' }).click()
    await panel.getByRole('menuitem', { name: 'Edit thread' }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByLabel('Thread name').fill(name)
    const answered = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/rest/v1/threads'))
    await dialog.getByRole('button', { name: 'Save' }).click()
    expect((await answered).ok()).toBe(true)
    await expect(dialog).toBeHidden({ timeout: 15000 })
  }

  await test.step('a name AutoMod blocks is not taken', async () => {
    await rename('A forbiddenword name')
    expect(await storedName()).toBe('Rename me')
    await expect(heading).toHaveText('Rename me')
    await expect(page.locator('.Vue-Toastification__toast--error').filter({ hasText: 'Keep it clean.' })).toHaveCount(1, { timeout: 15000 })

    const events = (await eventsOf(drafter)).filter((e) => e.event_type === 'edit')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      rule_name: 'Words', hits: 1, actions: ['alert', 'block'], channel_id: forums.moderated,
      message_id: null, content_excerpt: 'A forbiddenword name',
    })
    expect(await alertsFor(drafter)).toHaveLength(1)
  })

  await test.step('a clean name is', async () => {
    await rename('Renamed post')
    await expect(heading).toHaveText('Renamed post', { timeout: 15000 })
    expect(await storedName()).toBe('Renamed post')
    expect((await eventsOf(drafter)).filter((e) => e.event_type === 'edit')).toHaveLength(1)
  })
})

test('AutoMod blocks a webhook post: 403, the event and the alert, and no post', async () => {
  test.setTimeout(120_000)
  const asOwner = await userClient(owner)
  const created = await asOwner.rpc('create_channel_webhook', { p_channel_id: forums.media, p_name: 'CI' })
  if (created.error || !created.data?.token) throw new Error(`webhook: ${created.error?.message ?? 'no token'}`)
  const hook = created.data as { id: string; token: string }
  const titles = async () => (await threadsOf(forums.media)).map((t) => t.name).sort()
  const before = await titles()

  const backend = await startBackend()
  try {
    const execute = (body: Record<string, unknown>) =>
      fetch(`${backend.url}/webhooks/channels/${hook.id}/${hook.token}?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    const refused = await execute({ content: 'Build failed: forbiddenword', thread_name: 'Blocked build' })
    expect(refused.status).toBe(403)
    expect((await refused.json()).code).toBe('AUTOMOD_BLOCKED')
    expect(await titles()).toEqual(before)

    const { data: events, error } = await admin.from('automod_events')
      .select('rule_name, event_type, hits, actions, channel_id, message_id, content_excerpt, bot_id')
      .eq('server_id', server.id).is('user_id', null)
    if (error) throw new Error(`automod_events: ${error.message}`)
    expect(events).toHaveLength(1)
    expect(events![0]).toMatchObject({
      rule_name: 'Words', event_type: 'message', hits: 1, actions: ['alert', 'block'],
      channel_id: forums.media, message_id: null, content_excerpt: 'Blocked build\nBuild failed: forbiddenword',
    })
    const { data: alerts } = await admin.from('messages').select('metadata').eq('channel_id', modLogId).eq('is_system', true)
    expect((alerts ?? []).filter((m) => m.metadata?.automod?.bot_id === events![0].bot_id)).toHaveLength(1)

    const posted = await execute({ content: 'Build 42 passed', thread_name: 'Build 42' })
    expect(posted.status).toBe(200)
    expect(await titles()).toEqual([...before, 'Build 42'].sort())
  } finally {
    await backend.stop()
  }
})
