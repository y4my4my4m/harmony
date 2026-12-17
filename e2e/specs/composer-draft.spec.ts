// Journey: the "New post" dialog keeps an unsent draft. Closing it by Escape, the close
// button or the backdrop and opening it again brings back the text, content warning,
// visibility, attachment and sensitive flag. Posting clears the draft, and so does closing
// the dialog emptied. A post moved back into the composer by "Delete and redraft" is kept
// the same way when that dialog closes.
//
// The dialog's toolbar stays inside it, on one row: empty, and with the character counter that
// typing adds, as a new post and as a quote, whose submit label is the widest.

import { test, expect, type Page } from '@playwright/test'
import { adminClient, createUser, deleteUser, dismissAnnouncements, signIn, type SpecUser } from './harness'

const admin = adminClient()
// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
// Timeline views compile on a cold dev server's first visit.
const APP_LOAD_MS = 90_000

let writer: SpecUser
let quoteTarget = ''

test.beforeAll(async () => {
  writer = await createUser(admin, 'cdr')
  quoteTarget = `a post to quote by ${writer.username}`
  const { error } = await admin.from('posts').insert({
    author_id: writer.id, visibility: 'public', is_local: true, content: [{ type: 'text', text: quoteTarget }],
  })
  if (error) throw new Error(`quote target: ${error.message}`)
})

test.afterAll(async () => {
  await admin.from('posts').delete().eq('author_id', writer?.id ?? '')
  await deleteUser(admin, writer)
})

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Create a post' })
const editor = (page: Page) => dialog(page).locator('.rich-text-editor')
const text = async (page: Page) => (await editor(page).innerText()).replace(/\u00a0/g, ' ').trim()

async function openNewPost(page: Page) {
  await page.getByTestId('compose-btn').click()
  await expect(dialog(page)).toBeVisible({ timeout: 15000 })
  await expect(editor(page)).toBeFocused()
}

/** Where the dialog's toolbar and its buttons lie, in CSS px. */
async function toolbarFit(page: Page) {
  const modal = page.locator('.composer-modal')
  await expect(modal).toBeVisible({ timeout: 15000 })
  await expect(modal.getByTestId('compose-submit')).toBeVisible()
  return modal.evaluate((el) => {
    const rect = (selector: string) => el.querySelector(selector)!.getBoundingClientRect()
    const row = el.querySelector('.compose-options')!
    const submit = rect('[data-testid="compose-submit"]')
    const firstTool = rect('.option-button')
    return {
      // Children wider than the row, in px.
      overflow: row.scrollWidth - row.clientWidth,
      // Space between the submit button and the dialog's right edge.
      margin: Math.round(el.getBoundingClientRect().right - submit.right),
      oneRow: Math.abs((submit.top + submit.bottom) / 2 - (firstTool.top + firstTool.bottom) / 2) < 8,
    }
  })
}

test('the composer dialog keeps its toolbar inside it, on one row', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, writer)
  await page.goto('/social/home')
  await dismissAnnouncements(page)
  await expect(page.getByTestId('timeline-feed')).toBeVisible({ timeout: APP_LOAD_MS })

  const inside = async (state: string) => {
    const fit = await toolbarFit(page)
    expect(fit.overflow, `${state}: the toolbar is no wider than its row`).toBeLessThanOrEqual(0)
    // .composer-body pads the dialog by 1.5rem.
    expect(fit.margin, `${state}: the submit button keeps the dialog padding`).toBeGreaterThanOrEqual(24)
    expect(fit.oneRow, `${state}: one row`).toBe(true)
  }

  await test.step('New post, empty and with the character counter', async () => {
    await openNewPost(page)
    await inside('empty')
    await page.keyboard.type('some text')
    await expect(dialog(page).getByTestId('compose-counter')).toBeVisible()
    await inside('with text')
    await editor(page).press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toBeHidden()
  })

  await test.step('Quote post, whose submit label is the widest', async () => {
    const target = page.locator('[data-testid="post-item"]').filter({ hasText: quoteTarget }).first()
    await expect(target).toBeVisible({ timeout: 30000 })
    await target.getByTestId('post-reblog-btn').click()
    await page.locator('.reblog-dropdown').getByTestId('reblog-option-quote').click()
    const quote = page.getByRole('dialog', { name: 'Quote post' })
    await expect(quote).toBeVisible({ timeout: 15000 })
    await inside('quote, empty')
    await page.keyboard.type('some text')
    await expect(quote.getByTestId('compose-counter')).toBeVisible()
    await inside('quote, with text')
    await quote.locator('.rich-text-editor').press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
    await page.keyboard.press('Escape')
    await expect(quote).toBeHidden()
  })
})

test('closing New post keeps the draft until it is posted or emptied', async ({ page }) => {
  test.setTimeout(240_000)
  const draft = `kept draft by ${writer.username}`

  await test.step('write a post with a warning, a visibility and an attachment', async () => {
    await signIn(page, writer)
    await page.goto('/social/home')
    await dismissAnnouncements(page)
    await expect(page.getByTestId('timeline-feed')).toBeVisible({ timeout: APP_LOAD_MS })

    await openNewPost(page)
    await page.keyboard.type(draft, { delay: 10 })
    await dialog(page).getByRole('button', { name: 'Content warning' }).click()
    await dialog(page).getByRole('textbox', { name: 'Content warning' }).fill('cw for the draft')
    await dialog(page).getByTestId('compose-visibility').click()
    await page.locator('[data-testid="compose-visibility-menu"] [data-visibility="unlisted"]').click()
    await dialog(page).locator('input[type="file"]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PNG })
    await expect(dialog(page).locator('.remove-btn')).toHaveCount(1)
    await dialog(page).getByRole('button', { name: 'Mark media as sensitive' }).click()
  })

  for (const how of ['Escape', 'the close button', 'the backdrop'] as const) {
    await test.step(`closing by ${how} and opening again brings it all back`, async () => {
      if (how === 'Escape') await page.keyboard.press('Escape')
      else if (how === 'the close button') await dialog(page).getByRole('button', { name: 'Close' }).first().click()
      else await page.locator('.composer-overlay').click({ position: { x: 8, y: 8 } })
      await expect(dialog(page)).toBeHidden()

      await openNewPost(page)
      await expect.poll(() => text(page)).toBe(draft)
      await expect(dialog(page).getByRole('textbox', { name: 'Content warning' })).toHaveValue('cw for the draft')
      await expect(dialog(page).getByTestId('compose-visibility')).toHaveAccessibleName('Visibility: Unlisted')
      await expect(dialog(page).locator('.remove-btn')).toHaveCount(1)
      await expect(dialog(page).getByRole('button', { name: 'Mark media as sensitive' })).toHaveAttribute('aria-pressed', 'true')
    })
  }

  await test.step('posting clears the draft', async () => {
    // Text only: the attachment is not what this journey is about.
    await dialog(page).locator('.remove-btn').click()
    await dialog(page).getByRole('button', { name: 'Content warning' }).click()
    const written = page.waitForResponse(
      (r) => r.url().includes('/rest/v1/posts') && r.request().method() === 'POST',
      { timeout: 30000 },
    )
    await dialog(page).getByTestId('compose-submit').click()
    expect((await written).ok()).toBe(true)
    await expect(dialog(page)).toBeHidden({ timeout: 30000 })

    await openNewPost(page)
    await expect.poll(() => text(page)).toBe('')
    await expect(dialog(page).getByTestId('compose-visibility')).toHaveAccessibleName('Visibility: Public')
    await expect(dialog(page).getByRole('textbox', { name: 'Content warning' })).toHaveCount(0)
  })

  await test.step('closing the dialog emptied clears the draft', async () => {
    await page.keyboard.type('short lived', { delay: 10 })
    await page.keyboard.press('Escape')
    await openNewPost(page)
    await expect.poll(() => text(page)).toBe('short lived')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await expect.poll(() => text(page)).toBe('')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toBeHidden()
    await openNewPost(page)
    await expect.poll(() => text(page)).toBe('')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toBeHidden()
  })

  await test.step('a redrafted post is kept when its dialog closes', async () => {
    const posted = page.locator('[data-testid="post-item"]').filter({ hasText: draft }).first()
    await expect(posted).toBeVisible({ timeout: 30000 })
    await posted.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('menu', { name: 'More options' }).getByRole('menuitem', { name: 'Delete and redraft' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete and redraft' }).click()
    await expect(dialog(page)).toBeVisible({ timeout: 30000 })
    await expect.poll(() => text(page)).toBe(draft)
    await expect(dialog(page).getByTestId('compose-visibility')).toHaveAccessibleName('Visibility: Unlisted')

    await page.keyboard.press('Escape')
    await expect(dialog(page)).toBeHidden()
    await openNewPost(page)
    await expect.poll(() => text(page)).toBe(draft)
    await expect(dialog(page).getByTestId('compose-visibility')).toHaveAccessibleName('Visibility: Unlisted')
  })
})
