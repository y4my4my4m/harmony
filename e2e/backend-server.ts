// The federation backend's HTTP app (createApp() from federation-backend/src/server.ts)
// for journey specs, on 127.0.0.1 at a free port, or on BACKEND_HOST:BACKEND_PORT (the
// containers of e2e/pair). Prints `listening <url>` once bound.
//
// Run with federation-backend's tsx, environment set by e2e/specs/backend.ts. No worker,
// Redis or realtime: queued jobs stay in the database, unless E2E_JOB_DATABASE_URL names the
// instance's database: each queue_federation_job notification then runs its handler here, once,
// without retries (e2e/pair with E2E_PAIR_JOBS=1).

import path from 'node:path'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const server: {
  createApp: () => { listen: (port: number, host: string, cb: () => void) => Server }
  attachActivityRelay: (server: Server, app: unknown) => unknown
} = await import(pathToFileURL(path.join(root, 'federation-backend/src/server.ts')).href)

const host = process.env.BACKEND_HOST || '127.0.0.1'
const app = server.createApp()
const http = app.listen(Number(process.env.BACKEND_PORT) || 0, host, () => {
  const { port } = http.address() as AddressInfo
  console.log(`listening http://${host}:${port}`)
})

server.attachActivityRelay(http, app)

if (process.env.E2E_JOB_DATABASE_URL) {
  const { default: pg } = await import(pathToFileURL(path.join(root, 'federation-backend/node_modules/pg/lib/index.js')).href)
  const { bullmqManager } = await import(pathToFileURL(path.join(root, 'federation-backend/src/queue/BullMQManager.ts')).href)
  const listener = new pg.Client({ connectionString: process.env.E2E_JOB_DATABASE_URL })
  await listener.connect()
  listener.on('notification', (message: { channel: string; payload?: string }) => {
    if (message.channel !== 'federation_jobs' || !message.payload) return
    let job: { name?: string; data?: Record<string, unknown> }
    try {
      job = JSON.parse(message.payload)
    } catch {
      return
    }
    const handler = job.name ? bullmqManager.handlerFor(job.name) : undefined
    if (!handler || !job.data) return
    handler(job.data).catch((error: unknown) => console.error(`job ${job.name} failed:`, error))
  })
  await listener.query('LISTEN federation_jobs')
  console.log('running federation jobs')
}

process.on('SIGTERM', () => http.close(() => process.exit(0)))
