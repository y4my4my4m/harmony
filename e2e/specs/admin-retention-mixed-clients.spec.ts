// Journey: Admin -> Retention for both client versions (20261204100002_signup_cohorts_suspended.sql).
//
// Three accounts sign up this month and join a server; two of them are suspended. A 1.9.9 admin
// app divides joined_server, joined_other_server, has_push and follows_anyone by signups, so those
// columns still count the suspended members. This app reads their *_not_suspended twins over the
// accounts not suspended. Other specs add accounts to the shared stack, so figures are checked
// against the answer the page received, not a delta.

import { test, expect } from '@playwright/test'
import { addMember, adminClient, createUser, deleteUser, seedServer, signIn, type SpecUser } from './harness'

const admin = adminClient()
let staff: SpecUser
let host: SpecUser
const joined: SpecUser[] = []

test.beforeAll(async () => {
  staff = await createUser(admin, 'rmadm')
  const { error } = await admin.from('profiles').update({ is_admin: true }).eq('id', staff.id)
  if (error) throw new Error(`promote admin: ${error.message}`)
  host = await createUser(admin, 'rmhost')
  const server = await seedServer(admin, host, `Retention ${host.username}`)
  for (const name of ['rmkeep', 'rmspam', 'rmspam']) {
    const user = await createUser(admin, name)
    await addMember(admin, user, server.id)
    joined.push(user)
  }
  const { error: suspendError } = await admin.from('profiles')
    .update({ is_suspended: true, suspension_reason: 'retention journey' })
    .in('id', joined.slice(1).map((u) => u.id))
  if (suspendError) throw new Error(`suspend: ${suspendError.message}`)
})

test.afterAll(async () => {
  for (const user of [...joined, host, staff]) if (user) await deleteUser(admin, user)
})

interface CohortRow {
  signups: number
  suspended: number
  joined_server: number
  joined_other_server: number
  joined_server_not_suspended: number
  joined_other_server_not_suspended: number
}

test('suspended members count in the columns 1.9.9 reads, and in no rate here', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page, staff)

  const answer = page.waitForResponse((r) => r.url().includes('/rest/v1/rpc/get_signup_cohorts'))
  await page.goto('/admin?tab=retention')
  const rows = (await (await answer).json()) as CohortRow[]
  const current = rows[rows.length - 1]

  // The two suspended members joined another's server: the columns of every account hold them.
  expect(current.joined_server - current.joined_server_not_suspended).toBeGreaterThanOrEqual(2)
  expect(current.joined_other_server - current.joined_other_server_not_suspended).toBeGreaterThanOrEqual(2)
  expect(current.joined_server).toBeLessThanOrEqual(current.signups)

  const n = (v: number) => new Intl.NumberFormat('en').format(v)
  const counted = current.signups - current.suspended
  const cells = page.locator('.cohort-table tbody tr').first().locator('td.cell')
  await expect(cells.nth(0)).toHaveAttribute('title', new RegExp(`^${n(current.joined_server_not_suspended)} of ${n(counted)} \\(`), { timeout: 20000 })
  await expect(cells.nth(1)).toHaveAttribute('title', new RegExp(`^${n(current.joined_other_server_not_suspended)} of ${n(counted)} \\(`))
})
