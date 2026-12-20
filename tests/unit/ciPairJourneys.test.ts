// @vitest-environment node
/**
 * Journeys across two instances skip unless e2e/pair is up, so only CI's e2e-pair job runs them:
 * it names every such spec, and brings the pair up with the federation jobs the forum spec needs.
 * A spec that starts a bot gateway (e2e/specs/botGateway.ts) needs bot-gateway's packages there.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const ROOT = resolve(__dirname, '../..')
const SPECS = join(ROOT, 'e2e/specs')

interface Step { run?: string; env?: Record<string, string>; 'working-directory'?: string }
interface Job { env?: Record<string, string>; steps: Step[] }
const job = (parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, Job> }).jobs['e2e-pair']

/** Specs that skip on the pair: they call pairUp() or pairJobs() of e2e/specs/pair.ts. */
const pairSpecs = readdirSync(SPECS)
  .filter((name) => name.endsWith('.spec.ts'))
  .filter((name) => /\bpair(Up|Jobs)\(\)/.test(readFileSync(join(SPECS, name), 'utf8')))

describe("CI's e2e-pair job", () => {
  const journeys = job.steps.find((step) => step.run?.includes('playwright test'))

  it('runs every spec that skips without the pair', () => {
    expect(pairSpecs).toContain('forum-federated.spec.ts')
    expect(pairSpecs).toContain('play-together-federated.spec.ts')
    for (const name of pairSpecs) expect(journeys?.run).toContain(`e2e/specs/${name}`)
  })

  it('brings the pair up with federation jobs, and tells the specs they are required', () => {
    const up = job.steps.find((step) => step.run?.includes('e2e/pair/pair.sh up'))
    expect(up).toBeDefined()
    expect({ ...job.env, ...up?.env }.E2E_PAIR_JOBS).toBe('1')
    expect({ ...job.env, ...journeys?.env }.E2E_PAIR_JOBS).toBe('1')
  })

  it('installs bot-gateway when a spec starts a bot gateway', () => {
    const gatewaySpecs = pairSpecs.filter((name) => /from '\.\/botGateway'/.test(readFileSync(join(SPECS, name), 'utf8')))
    expect(gatewaySpecs).toContain('bot-commands-federated.spec.ts')
    expect(job.steps.some((step) => step.run === 'npm ci' && step['working-directory'] === 'bot-gateway')).toBe(true)
  })

  it('a spec that needs the jobs fails without them when they are required', () => {
    const forum = readFileSync(join(SPECS, 'forum-federated.spec.ts'), 'utf8')
    expect(forum).toMatch(/const required = process\.env\.E2E_PAIR_JOBS === '1'/)
    expect(forum).toMatch(/test\.skip\(!required && !pairJobs\(\)/)
    expect(forum).toMatch(/if \(!pairJobs\(\)\) throw new Error/)
  })
})
