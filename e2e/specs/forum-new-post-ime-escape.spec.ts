// Journey: Escape in the New Post title. The Escape that cancels an input method's conversion
// keeps the form, its title and its tag (Chromium: keydown with isComposing; WebKit: keyCode 229
// right after compositionend); a plain Escape closes it.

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
  type SeededServer,
  type SpecUser,
} from './harness'

const admin = adminClient()
const RUN = Date.now().toString(36).slice(-6)
let owner: SpecUser
let member: SpecUser
let server: SeededServer
let forumId = ''

const forumView = (page: Page) => page.getByTestId('forum-view')
const forms = (page: Page) => forumView(page).getByTestId('forum-new-post')
const title = (page: Page) => forms(page).getByTestId('forum-new-post-title')
const pickedTags = (page: Page) => forms(page).locator('.forum-tag-picker [data-testid="forum-tag-idea"][aria-pressed="true"]')

test.beforeAll(async () => {
  owner = await createUser(admin, 'fieo')
  member = await createUser(admin, 'fiem')
  server = await seedServer(admin, owner, `Escape ${RUN}`)
  await addMember(admin, member, server.id)
  const { data: general } = await admin.from('channels').select('category').eq('id', server.generalChannelId).single()
  const forum = await admin.from('channels')
    .insert({ server_id: server.id, name: 'ideas', type: 15, category: general?.category ?? null })
    .select('id').single()
  if (forum.error || !forum.data) throw new Error(`forum: ${forum.error?.message}`)
  forumId = forum.data.id
  const tag = await admin.from('forum_tags').insert({ channel_id: forumId, name: 'idea', position: 0 })
  if (tag.error) throw new Error(`tag: ${tag.error.message}`)
})

test.afterAll(async () => {
  await admin.from('servers').delete().eq('id', server?.id ?? '')
  await deleteUser(admin, owner)
  await deleteUser(admin, member)
})

test('the Escape that cancels a conversion keeps New Post; a plain Escape closes it', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, member)
  await loadApp(page, `/chat/${server.id}/${forumId}`, forumView(page))
  await dismissAnnouncements(page)
  await forumView(page).getByTestId('forum-new-post-btn').click()
  await expect(forms(page)).toHaveCount(1, { timeout: 15000 })
  await title(page).fill('にほんご')
  await forms(page).locator('.forum-tag-picker').getByTestId('forum-tag-idea').click()
  await expect(pickedTags(page)).toHaveCount(1)

  await test.step('Chromium: keydown Escape while composing', async () => {
    await title(page).evaluate((input) => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
    })
    await page.waitForTimeout(600)
    await expect(forms(page)).toHaveCount(1)
    await expect(title(page)).toHaveValue('にほんご')
    await expect(pickedTags(page)).toHaveCount(1)
  })

  await test.step('WebKit: keyCode 229 Escape right after compositionend', async () => {
    await title(page).evaluate((input) => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
      const escape = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
      Object.defineProperty(escape, 'keyCode', { value: 229 })
      input.dispatchEvent(escape)
    })
    await page.waitForTimeout(600)
    await expect(forms(page)).toHaveCount(1)
    await expect(title(page)).toHaveValue('にほんご')
    await expect(pickedTags(page)).toHaveCount(1)
  })

  await test.step('a plain Escape closes New Post', async () => {
    await title(page).press('Escape')
    await expect(forms(page)).toHaveCount(0, { timeout: 15000 })
  })
})
