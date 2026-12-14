import type { Message } from '@/types'

export function hasUndecrypted(rows: readonly Message[]): boolean {
  return rows.some((m) => m.encrypted && !m.decrypted)
}

/**
 * `current` with the rows a decryption pass over `snapshot` returned. A pass awaits key reads:
 * only rows still the snapshot's objects take their decrypted copy, so a list replaced
 * meanwhile (another channel or conversation, a reload) and rows changed meanwhile (an edit)
 * keep what they hold. `current` itself when nothing changed.
 */
export function withDecryptedRows(
  current: Message[],
  snapshot: readonly Message[],
  decrypted: readonly Message[],
): Message[] {
  const before = new Map(snapshot.map((row) => [row.id, row]))
  const after = new Map(decrypted.map((row) => [row.id, row]))
  let changed = false
  const next = current.map((row) => {
    const fresh = before.get(row.id) === row ? after.get(row.id) : undefined
    if (!fresh || fresh === row) return row
    changed = true
    return fresh
  })
  return changed ? next : current
}
