// Two instances for journeys across instances: a.test and b.test from e2e/pair/pair.sh. Each
// browser context is one instance's page: /config.json names that instance's Supabase, the page's
// /api/federation/* goes to its backend, and the relay sockets of both names go to their backends.
// The backends federate with each other over TLS through the pair's gateway.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { parse } from 'dotenv'
import WebSocket from 'ws'
import type { Browser, BrowserContext, Page, Route } from '@playwright/test'
import { PASSWORD, signIn, type SpecUser } from './harness'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PAIR_ENV = path.join(ROOT, 'e2e/pair/pair.env')

export type Domain = 'a.test' | 'b.test'

export interface Instance {
  domain: Domain
  supabaseUrl: string
  anonKey: string
  backendUrl: string
  admin: SupabaseClient
}

export function pairUp(): boolean {
  return fs.existsSync(PAIR_ENV)
}

/** The pair's backends run their instances' federation jobs (pair.sh up with E2E_PAIR_JOBS=1). */
export function pairJobs(): boolean {
  return pairUp() && parse(fs.readFileSync(PAIR_ENV)).E2E_PAIR_JOBS === '1'
}

let cached: { a: Instance; b: Instance } | null = null

export function pairInstances(): { a: Instance; b: Instance } {
  if (cached) return cached
  const env = parse(fs.readFileSync(PAIR_ENV))
  const make = (domain: Domain, side: 'A' | 'B'): Instance => ({
    domain,
    supabaseUrl: env[`E2E_PAIR_SUPABASE_URL_${side}`],
    anonKey: env[`E2E_PAIR_ANON_KEY_${side}`],
    backendUrl: `http://127.0.0.1:${env[`E2E_PAIR_PORT_${side}`]}`,
    admin: createClient(env[`E2E_PAIR_SUPABASE_URL_${side}`], env[`E2E_PAIR_SERVICE_KEY_${side}`], {
      auth: { autoRefreshToken: false, persistSession: false },
    }),
  })
  cached = { a: make('a.test', 'A'), b: make('b.test', 'B') }
  return cached
}

/** A signed-up account of `on`, with a profile on its domain. */
export async function createUserOn(on: Instance, tag: string): Promise<SpecUser> {
  const username = `${tag}${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`
  const email = `${username}@e2e.harmony.local`
  const { data, error } = await on.admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (error || !data.user) throw new Error(`createUser ${username} on ${on.domain}: ${error?.message}`)
  const displayName = `Spec ${username}`
  const made = await on.admin.from('profiles').insert({
    id: data.user.id, auth_user_id: data.user.id, username, display_name: displayName, is_local: true, domain: on.domain,
    federated_id: `https://${on.domain}/users/${username}`, dm_policy: 'everyone',
  })
  if (made.error) throw new Error(`profile ${username}: ${made.error.message}`)
  await on.admin.from('notification_preferences').upsert({ user_id: data.user.id }, { onConflict: 'user_id' })
  return { id: data.user.id, email, username, displayName, password: PASSWORD }
}

/** `user` of `from` as a remote profile on `on`; its key is fetched from its actor on first use. */
export async function remoteProfileOn(on: Instance, from: Instance, user: SpecUser): Promise<string> {
  const actor = `https://${from.domain}/users/${user.username}`
  const { data, error } = await on.admin.from('profiles').insert({
    username: user.username, display_name: user.displayName, is_local: false, domain: from.domain,
    federated_id: actor, inbox_url: `${actor}/inbox`, shared_inbox_url: `https://${from.domain}/inbox`,
  }).select('id').single()
  if (error) throw new Error(`remote profile of ${user.username} on ${on.domain}: ${error.message}`)
  return data.id as string
}

function bridge(socket: Parameters<Parameters<Page['routeWebSocket']>[1]>[0], target: string): void {
  const upstream = new WebSocket(target)
  const queued: string[] = []
  const closeCode = (code: number | undefined) => (code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000)
  upstream.on('open', () => { for (const text of queued.splice(0)) upstream.send(text) })
  upstream.on('message', (data) => socket.send(data.toString()))
  upstream.on('close', (code, reason) => { socket.close({ code: closeCode(code), reason: reason.toString() }).catch(() => {}) })
  upstream.on('error', () => {})
  socket.onMessage((message) => {
    const text = typeof message === 'string' ? message : message.toString()
    if (upstream.readyState === WebSocket.OPEN) upstream.send(text)
    else queued.push(text)
  })
  socket.onClose((code, reason) => {
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close(closeCode(code), reason)
  })
}

/** The page as `on`'s web app: its Supabase, its backend, and both instances' relay sockets. */
export async function routeInstance(page: Page, on: Instance): Promise<void> {
  const { a, b } = pairInstances()
  await page.route('**/config.json*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ supabaseUrl: on.supabaseUrl, supabaseAnonKey: on.anonKey, domain: on.domain, instanceDomain: on.domain }),
  }))
  const forward = async (route: Route) => {
    const target = new URL(route.request().url())
    const rest = target.pathname.replace(/^\/api\/federation(?=\/)/, '')
    if (rest.startsWith('/activities/frame/')) {
      await route.continue({ url: `${on.backendUrl}${rest}${target.search}` })
      return
    }
    const response = await route.fetch({ url: `${on.backendUrl}${rest}${target.search}` }).catch((error: Error) => {
      if (page.isClosed() || /has been closed/.test(error.message)) return null
      throw error
    })
    if (response) await route.fulfill({ response }).catch(() => {})
  }
  await page.route('**/api/federation/**', forward)
  const wsOf = (inst: Instance) => `${inst.backendUrl.replace(/^http/, 'ws')}/activities/socket`
  await page.routeWebSocket(/^wss:\/\/a\.test\/api\/federation\/activities\/socket$/, (socket) => bridge(socket, wsOf(a)))
  await page.routeWebSocket(/^wss:\/\/b\.test\/api\/federation\/activities\/socket$/, (socket) => bridge(socket, wsOf(b)))
  await page.routeWebSocket(/^wss?:\/\/localhost(:\d+)?\/api\/federation\/activities\/socket$/, (socket) => bridge(socket, wsOf(on)))
}

/**
 * https://<from.domain>/api/federation/media/** to `from`'s backend, as DNS would; routeInstance
 * sends every /api/federation/* to the page's own backend. The backends name storage in their 302
 * by the stack's internal host; the redirect is followed at from.supabaseUrl.
 */
export async function routeMediaOf(page: Page, from: Instance): Promise<void> {
  await page.route(`https://${from.domain}/api/federation/media/**`, async (route) => {
    const target = new URL(route.request().url())
    const answer = await route.fetch({
      url: `${from.backendUrl}${target.pathname.replace(/^\/api\/federation/, '')}${target.search}`,
      maxRedirects: 0,
    })
    const location = answer.headers()['location']
    if (answer.status() !== 302 || !location) {
      await route.fulfill({ response: answer })
      return
    }
    const stored = new URL(location)
    await route.fulfill({ response: await route.fetch({ url: `${from.supabaseUrl}${stored.pathname}${stored.search}` }) })
  })
}

export async function openOn(browser: Browser, on: Instance, user: SpecUser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  await routeInstance(page, on)
  await signIn(page, user)
  return { context, page }
}

/** Polls `find` until it answers something truthy, for up to `ms`. */
export async function eventually<T>(find: () => Promise<T | null | undefined>, ms = 30_000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const got = await find()
    if (got) return got
    if (Date.now() > until) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 250))
  }
}
