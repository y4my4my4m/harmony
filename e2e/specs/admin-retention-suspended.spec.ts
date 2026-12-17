// Journey: Admin -> Retention counts suspended accounts and leaves them out of every rate
// (20261204100002_signup_cohorts_suspended.sql).
//
// Three accounts sign up this month and two are suspended. The current month's row shows Signups
// and Suspended as get_signup_cohorts answered them, and each rate's title divides by the accounts
// not suspended. Other specs add accounts to the shared stack, so figures are checked against the
// answer the page received, not a delta.

import { test, expect } from '@playwright/test'
import { adminClient, createUser, deleteUser, signIn, type SpecUser } from './harness'

const admin = adminClient()
let staff: SpecUser
const joined: SpecUser[] = []

test.beforeAll(async () => {
  staff = await createUser(admin, 'retadm')
  const { error } = await admin.from('profiles').update({ is_admin: true }).eq('id', staff.id)
  if (error) throw new Error(`promote admin: ${error.message}`)
  for (const name of ['retkeep', 'retspam', 'retspam']) joined.push(await createUser(admin, name))
  const { error: suspendError } = await admin.from('profiles')
    .update({ is_suspended: true, suspension_reason: 'retention journey' })
    .in('id', joined.slice(1).map((u) => u.id))
  if (suspendError) throw new Error(`suspend: ${suspendError.message}`)
})

test.afterAll(async () => {
  for (const user of [...joined, staff]) if (user) await deleteUser(admin, user)
})

interface CohortRow {
  cohort_start: string; signups: number; suspended: number; joined_server_not_suspended: number; has_push_not_suspended: number
}

test('the current cohort shows its suspended accounts and rates over the rest', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, staff)

  const answer = page.waitForResponse((r) => r.url().includes('/rest/v1/rpc/get_signup_cohorts'))
  await page.goto('/admin?tab=retention')
  const rows = (await (await answer).json()) as CohortRow[]
  const current = rows[rows.length - 1]
  expect(current.suspended).toBeGreaterThanOrEqual(2)
  expect(current.signups).toBeGreaterThan(current.suspended)

  const n = (v: number) => new Intl.NumberFormat('en').format(v)
  const counted = current.signups - current.suspended
  const row = page.locator('.cohort-table tbody tr').first()
  await expect(row.locator('td.col-count')).toHaveText([n(current.signups), n(current.suspended)], { timeout: 20000 })
  await expect(page.locator('.cohort-table thead th').nth(2)).toHaveText('Suspended')

  const cells = row.locator('td.cell')
  await expect(cells.nth(0)).toHaveAttribute('title', new RegExp(`^${n(current.joined_server_not_suspended)} of ${n(counted)} \\(`))
  await expect(cells.nth(8)).toHaveAttribute('title', new RegExp(`^${n(current.has_push_not_suspended)} of ${n(counted)} \\(`))
  await expect(page.getByText('every rate is over the accounts not suspended', { exact: false })).toBeVisible()
})
