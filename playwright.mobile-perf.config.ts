// Run-only config for the production-build mobile startup profile
// (e2e/specs/startup-mobile-perf.spec.ts). It serves the built dist/ with vite
// preview, so build first against the ephemeral stack, e.g.
//   set -a; source e2e/stack.env; set +a; npm run build
//   MOBILE_PERF_BASE_URL=http://localhost:54942 npx playwright test -c playwright.mobile-perf.config.ts
// See docs/startup-performance.md. The ordinary playwright.config.ts stays untouched.
import { defineConfig } from '@playwright/test'
import { config as dotenv } from 'dotenv'
import { fileURLToPath } from 'url'
import path from 'path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Disposable stack credentials, written by e2e/stack.sh.
dotenv({ path: path.resolve(__dirname, 'e2e/stack.env') })

// The profiler spec is opt-in; this config is the opt-in.
process.env.MOBILE_PERF ||= '1'

const baseURL = process.env.MOBILE_PERF_BASE_URL || 'http://localhost:54942'
const port = new URL(baseURL).port || '54942'

export default defineConfig({
  testDir: './e2e/specs',
  testMatch: 'startup-mobile-perf.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  timeout: 600_000,
  use: {
    baseURL,
    headless: true,
    actionTimeout: 30_000,
    trace: 'off',
    video: 'off',
    // Hosts that install Chrome outside /opt/google/chrome set CHROME_PATH.
    ...(process.env.CHROME_PATH ? { launchOptions: { executablePath: process.env.CHROME_PATH } } : { channel: 'chrome' }),
  },
  webServer: {
    command: `npm run preview -- --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
