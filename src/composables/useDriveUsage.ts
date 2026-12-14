import { computed, ref } from 'vue'
import { driveAvailable, getDriveUsage, type DriveUsage } from '@/services/drive/driveService'

/** Drive usage of the signed-in account, shared by the composer and Drive. */
const usage = ref<DriveUsage | null>(null)
let inflight: Promise<void> | null = null
let fetchedAt = 0
// Advances at reset (sign-out). A read begun under an earlier value writes nothing.
let generation = 0

/** Usage older than this is fetched again on refresh(), ms. */
const STALE_MS = 30_000

async function load(): Promise<void> {
  const began = generation
  if (!(await driveAvailable())) return
  const next = await getDriveUsage()
  if (began !== generation) return
  usage.value = next
  fetchedAt = Date.now()
}

export function refreshDriveUsage(force = false): Promise<void> {
  if (!force && Date.now() - fetchedAt < STALE_MS) return Promise.resolve()
  if (!inflight) {
    const run: Promise<void> = load().catch(() => {}).finally(() => { if (inflight === run) inflight = null })
    inflight = run
  }
  return inflight
}

/** Sign-out: the account's usage leaves; a read under way writes nothing. */
export function resetDriveUsage(): void {
  generation++
  inflight = null
  usage.value = null
  fetchedAt = 0
}

export function useDriveUsage() {
  // Drive off has no storage limit: nothing is full.
  const full = computed(() =>
    !!usage.value && usage.value.enabled !== false && usage.value.used_bytes >= usage.value.quota_bytes)
  const fraction = computed(() =>
    usage.value && usage.value.quota_bytes > 0 ? Math.min(1, usage.value.used_bytes / usage.value.quota_bytes) : 0)
  return { usage, full, fraction, refresh: refreshDriveUsage }
}
