// Journey: a list or profile that is left while it still loads never shows up under the view
// opened next. The Followers list answers slowly; Following, opened meanwhile, lists the account
// followed and nothing else once Followers has answered. A profile whose lookup answers slowly is
// left for another; the profile shown stays the second one once the first lookup answers.
// Slowness is played by page.route() holding the first answer of one request.

import { test, expect, type Page, type Request, type Route } from '@playwright/test'
import { adminClient, createUser, deleteUser, signIn, userClient, type SpecUser } from './harness'

// page.route() does not see requests the app's service worker makes.
test.use({ serviceWorkers: 'block' })

const admin = adminClient()
let me: SpecUser
let followed: SpecUser
let fan: SpecUser

const HOLD_MS = 4000

test.beforeAll(async () => {
  me = await createUser(admin, 'vlrme')
  followed = await createUser(admin, 'vlrfol')
  fan = await createUser(admin, 'vlrfan')
  const mine = await userClient(me)
  const theirs = await userClient(fan)
  const a = await mine.from('follows').insert({ follower_id: me.id, following_id: followed.id, status: 'accepted' })
  if (a.error) throw new Error(`follow: ${a.error.message}`)
  const b = await theirs.from('follows').insert({ follower_id: fan.id, following_id: me.id, status: 'accepted' })
  if (b.error) throw new Error(`follow back: ${b.error.message}`)
})

test.afterAll(async () => {
  for (const user of [fan, followed, me]) await deleteUser(admin, user)
})

/**
 * Holds the first answer of the requests `match` picks for HOLD_MS; the rest pass. `asked`
 * resolves once that request was made, `released` once its answer reached the page.
 */
async function holdFirst(page: Page, match: (url: URL, request: Request) => boolean) {
  let held = false
  let ask!: () => void
  let release!: () => void
  const asked = new Promise<void>((resolve) => { ask = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route((url) => url.pathname.startsWith('/rest/v1/'), async (route: Route) => {
    const request = route.request()
    if (held || request.method() !== 'GET' || !match(new URL(request.url()), request)) return route.fallback()
    held = true
    ask()
    const response = await route.fetch()
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS))
    await route.fulfill({ response })
    release()
  })
  return { asked, released }
}

async function routerPush(page: Page, to: string) {
  await page.evaluate((path) => {
    const root = document.querySelector('#app') as unknown as {
      __vue_app__: { config: { globalProperties: { $router: { push: (to: string) => Promise<unknown> } } } }
    }
    return root.__vue_app__.config.globalProperties.$router.push(path)
  }, to)
}

test('Following opened while Followers loads lists the accounts followed', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, me)
  const { released } = await holdFirst(page, (url) =>
    url.pathname.endsWith('/rest/v1/follows')
    && (url.searchParams.get('select') ?? '').includes('follower:profiles')
    && url.searchParams.get('status') === 'eq.accepted')

  await page.goto('/social/followers')
  const followingTab = page.getByTestId('follow-tab-following')
  await expect(followingTab).toBeVisible({ timeout: 30000 })
  await followingTab.click()
  await expect(followingTab).toHaveAttribute('aria-selected', 'true')

  const rows = page.locator('#follow-tabpanel .user-item')
  await expect(rows).toHaveCount(1, { timeout: 15000 })
  await expect(rows).toContainText(followed.displayName)

  await released
  await page.waitForTimeout(1000)
  await expect(followingTab).toHaveAttribute('aria-selected', 'true')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText(followed.displayName)
  await expect(page.locator('#follow-tabpanel').getByText(fan.displayName)).toHaveCount(0)
})

test('a profile left while its lookup is slow does not replace the profile opened next', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, me)
  const { asked, released } = await holdFirst(page, (url) =>
    url.pathname.endsWith('/rest/v1/profiles')
    && url.searchParams.get('select') === '*'
    && url.searchParams.get('username') === `eq.${followed.username}`)

  await page.goto(`/@${followed.username}`)
  await asked
  await routerPush(page, `/@${fan.username}`)

  const handle = page.getByTestId('profile-handle')
  await expect(handle).toHaveCount(1, { timeout: 30000 })
  await expect(handle).toContainText(`@${fan.username}`)

  await released
  await page.waitForTimeout(1000)
  await expect(page).toHaveURL(new RegExp(`/@${fan.username}$`))
  await expect(handle).toHaveCount(1)
  await expect(handle).toContainText(`@${fan.username}`)
  await expect(handle).not.toContainText(followed.username)
})
