import { defineStore } from 'pinia'
import { ref } from 'vue'
import { userStorage } from '@/utils/userScopedStorage'

const STORAGE_KEY = 'message-drafts'
const SAVE_DEBOUNCE_MS = 500
const MAX_DRAFTS = 100

export const useDraftsStore = defineStore('drafts', () => {
  const drafts = ref<Record<string, string>>({})
  // The signed-in account whose drafts `drafts` holds (userStorage's current user); null with
  // nobody signed in, when drafts stay in memory only.
  let account: string | null = null
  let saveTimer: ReturnType<typeof setTimeout> | null = null

  function cancelSave() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
  }

  function load() {
    cancelSave()
    account = userStorage.getCurrentUser()
    drafts.value = {}
    if (!account) return
    try {
      const raw = userStorage.getItem(STORAGE_KEY)
      if (raw) {
        drafts.value = JSON.parse(raw)
      }
    } catch {
      drafts.value = {}
    }
  }

  /** Another account signed in, or none, since the drafts were read: its own drafts replace them. */
  function follow() {
    if (userStorage.getCurrentUser() !== account) load()
  }

  function persistNow() {
    if (!account || userStorage.getCurrentUser() !== account) return
    try {
      userStorage.setItem(STORAGE_KEY, JSON.stringify(drafts.value))
    } catch { /* quota exceeded - silently drop */ }
  }

  function persistDebounced() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      persistNow()
    }, SAVE_DEBOUNCE_MS)
  }

  function makeKey(type: 'channel' | 'conversation' | 'thread', id: string): string {
    return `${type}:${id}`
  }

  // An emptied draft is written at once, not after the debounce: a send empties it, and a
  // stored draft still holding the sent text comes back on the next start.
  function persistRemoval() {
    cancelSave()
    persistNow()
  }

  function saveDraft(key: string, content: string) {
    follow()
    const trimmed = content.trim()
    if (!trimmed) {
      const had = key in drafts.value
      delete drafts.value[key]
      if (had) persistRemoval()
      return
    }
    drafts.value[key] = content
    evictOldest()
    persistDebounced()
  }

  function getDraft(key: string): string {
    follow()
    return drafts.value[key] ?? ''
  }

  function clearDraft(key: string) {
    follow()
    const had = key in drafts.value
    delete drafts.value[key]
    if (had) persistRemoval()
  }

  function evictOldest() {
    const keys = Object.keys(drafts.value)
    if (keys.length > MAX_DRAFTS) {
      const toRemove = keys.slice(0, keys.length - MAX_DRAFTS)
      for (const k of toRemove) {
        delete drafts.value[k]
      }
    }
  }

  // A reload, a closed tab or an app sent to the background inside the debounce window would
  // keep the draft as it was before the last keystrokes.
  function flush() {
    if (!saveTimer) return
    cancelSave()
    persistNow()
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })
  }

  /** Sign-out: the account's drafts leave memory; a save still waiting is dropped. */
  function reset() {
    cancelSave()
    account = null
    drafts.value = {}
  }

  load()

  return { drafts, makeKey, saveDraft, getDraft, clearDraft, load, flush, reset }
})
