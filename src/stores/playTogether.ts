import { defineStore } from 'pinia'
import { computed, ref, shallowReactive, shallowRef, watch } from 'vue'
import { useToast } from 'vue-toastification'
import { i18n } from '@/i18n'
import { saveFile } from '@/services/downloads'
import { useUnifiedVoiceChannelStore } from '@/stores/unifiedVoiceChannel'
import { getAvatarUrl } from '@/utils/avatarUtils'
import { fetchAppRows, fetchCatalog, localizedApp, mergeApps, type ActivityApp } from '@/services/playTogether/catalog'
import {
  ActivityError,
  getSessions,
  remoteStart,
  remoteTicket,
  sessionTargetKey,
  startSession,
  targetKey,
  type ActivitySession,
  type ActivityTarget,
  type RemoteTicket,
} from '@/services/playTogether/sessions'
import { ActivityRuntime, type RuntimeView } from '@/services/playTogether/activityRuntime'
import { frameRefusal } from '@/services/playTogether/frameSupport'
import { ticketRelayAuth, type RelayAuth } from '@/services/playTogether/relayConnection'
import { PROTOCOL_VERSION, type SessionContext, type ThemeInfo } from '../../activities/sdk/protocol'

/**
 * Play together: the activity apps this instance offers, the sessions running where this client
 * looks, and the one session this client has joined.
 *
 * The joined session's frame lives in PlayTogetherHost (App.vue) and lays itself over the element
 * a visible panel registered (registerSlot): the DM or channel panel, or the call stage. With no
 * slot it keeps running hidden behind the mini card, so leaving the conversation does not leave the
 * game. Panel height (docked) is kept per device.
 *
 * A voice channel's game is one for its call and its chat. In that channel's call (onCallStage) it
 * plays on the call stage; elsewhere it docks above the channel's chat as a text channel's does.
 * Joining the call moves its frame to the stage. Leaving or moving away from that call leaves the
 * game, as on Discord; a member playing from the chat without the call keeps it until Leave, the
 * session's end or a refusal. A start in the call this client is in reaches it as
 * voice-channel-event {event: game} (receiveVoiceGame, 20261201300001).
 *
 * A session another instance hosts (session.host) is joined with a ticket this instance asks the host
 * for, on the host's relay, running this instance's own copy of the app: a built-in of the same
 * version, or a package with the same entry SHA-256. Nothing of the host's code runs here.
 */

const HEIGHT_KEY = 'harmony:play-together-height'
const NOTIFY_THROTTLE_MS = 8_000
/** After Leave: the relay has ended an emptied session and written its row. */
const LEAVE_REFRESH_MS = 1_500
export const PANEL_MIN_HEIGHT = 300
export const PANEL_DEFAULT_HEIGHT = 480

export interface JoinedSession {
  session: ActivitySession
  app: ActivityApp
  target: ActivityTarget
  runtime: ActivityRuntime
}

function storedHeight(): number {
  try {
    const value = Number(localStorage.getItem(HEIGHT_KEY))
    return Number.isFinite(value) && value >= PANEL_MIN_HEIGHT ? value : PANEL_DEFAULT_HEIGHT
  } catch {
    return PANEL_DEFAULT_HEIGHT
  }
}

export function sessionTarget(session: ActivitySession): ActivityTarget {
  return session.conversation_id
    ? { kind: 'conversation', id: session.conversation_id }
    : { kind: 'channel', id: session.channel_id!, serverId: session.server_id!, voice: session.context === 'voice' }
}

export function targetContext(target: ActivityTarget, conversationType?: string | null): SessionContext {
  if (target.kind === 'conversation') return conversationType === 'group' ? 'group' : 'direct'
  return target.voice ? 'voice' : 'channel'
}

function errorKey(code: string): string {
  const known = ['ACTIVITY_APP_UNAVAILABLE', 'ACTIVITY_CONTEXT_UNSUPPORTED', 'ACTIVITY_RATE_LIMITED', 'NOT_FOUND',
    'SERVER_NOT_LOCAL', 'CHANNEL_TYPE', 'NOT_IN_CALL', 'CANNOT_SEND', 'MEMBER_TIMED_OUT', 'NOT_LOCAL_ACCOUNT',
    'WEBVIEW_OUTDATED', 'PACKAGE_DESKTOP_ONLY', 'ENDED', 'FULL', 'UNSUPPORTED_VERSION', 'HOST_UNSUPPORTED',
    'HOST_UNREACHABLE', 'FEDERATION_OFF', 'RATE_LIMITED']
  return `playTogether.errors.${known.includes(code) ? code : 'UNKNOWN'}`
}

/**
 * Why this client cannot play what the host runs, as [i18n key, values]; null when it can. The
 * host's relay must speak this client's protocol; the app must be this instance's own copy of the
 * host's: a built-in of the same version (when the host's catalog names it), or a package with the
 * same entry SHA-256.
 */
export function remoteProblem(app: ActivityApp | undefined, ticket: Pick<RemoteTicket, 'host' | 'relay' | 'app'>): [string, Record<string, unknown>] | null {
  const versions = ticket.relay.versions
  if (!versions.includes(PROTOCOL_VERSION)) {
    return Math.max(...versions) < PROTOCOL_VERSION
      ? ['playTogether.errors.HOST_OLDER', { host: ticket.host }]
      : ['playTogether.errors.SELF_OLDER', { host: ticket.host }]
  }
  if (!app || !app.enabled) return ['playTogether.errors.APP_NOT_HERE', { name: ticket.app.name }]
  if (ticket.app.builtin) {
    if (app.source !== 'builtin') return ['playTogether.errors.APP_NOT_HERE', { name: ticket.app.name }]
    if (ticket.app.version && ticket.app.version !== app.version) {
      return ['playTogether.errors.APP_VERSION_DIFFERS', { name: ticket.app.name, host: ticket.host, version: ticket.app.version }]
    }
    return null
  }
  if (app.source !== 'package' || !ticket.app.entrySha256 || app.entry !== `${ticket.app.entrySha256}.js`) {
    return ['playTogether.errors.APP_NOT_HERE', { name: ticket.app.name }]
  }
  return null
}

function currentTheme(): ThemeInfo {
  const style = getComputedStyle(document.documentElement)
  const accent = style.getPropertyValue('--harmony-primary').trim() || '#0EA5E9'
  const background = getComputedStyle(document.body).backgroundColor
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(background)
  const luminance = rgb ? (0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3])) / 255 : 0
  return {
    scheme: luminance > 0.5 ? 'light' : 'dark',
    accent,
    reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  }
}

export const usePlayTogetherStore = defineStore('playTogether', () => {
  const toast = useToast()
  const t = (key: string, values?: Record<string, unknown>) => i18n.global.t(key, values ?? {}) as string
  const locale = () => String(i18n.global.locale.value)

  /* Apps ------------------------------------------------------------------------------------- */

  const apps = ref<ActivityApp[]>([])
  const appsLoaded = ref(false)
  let appsPending: Promise<void> | null = null

  function loadApps(force = false): Promise<void> {
    if (appsPending && !force) return appsPending
    appsPending = (async () => {
      try {
        const [catalog, rows] = await Promise.all([fetchCatalog(), fetchAppRows()])
        apps.value = mergeApps(catalog, rows)
      } catch {
        apps.value = []
      } finally {
        appsLoaded.value = true
      }
    })()
    return appsPending
  }

  const enabledApps = computed(() => apps.value.filter((app) => app.enabled))

  function appsFor(context: SessionContext): ActivityApp[] {
    return enabledApps.value.filter((app) => app.contexts.includes(context))
  }

  function appById(id: string): ActivityApp | undefined {
    return apps.value.find((app) => app.id === id)
  }

  function appLabel(app: ActivityApp): { name: string; description: string } {
    return localizedApp(app, locale())
  }

  /* Sessions where this client looks --------------------------------------------------------- */

  const sessions = ref<Record<string, ActivitySession[]>>({})
  // Bumped by reset(): an answer asked for before it belongs to another account.
  let account = 0

  async function refresh(target: ActivityTarget): Promise<ActivitySession[]> {
    const asked = account
    const list = await getSessions(target).catch(() => null)
    if (asked !== account) return []
    if (list) sessions.value = { ...sessions.value, [targetKey(target)]: list }
    return list ?? sessions.value[targetKey(target)] ?? []
  }

  function sessionIn(target: ActivityTarget): ActivitySession | null {
    return sessions.value[targetKey(target)]?.find((s) => s.status === 'active') ?? null
  }

  /* The joined session ------------------------------------------------------------------------ */

  const joined = shallowRef<JoinedSession | null>(null)
  // Shallow: the runtime replaces each field whole, and unwrapping the recursive Json of member
  // states exceeds the type checker's instantiation depth.
  const view = shallowReactive<RuntimeView>({ status: 'connecting', members: [], hostId: null, you: null, canEnd: false, final: null, frameReady: false, escaped: false })
  const mode = ref<'docked' | 'expanded'>('docked')
  const panelHeight = ref(storedHeight())
  const slots = shallowRef<HTMLElement[]>([])
  const slot = computed(() => slots.value[0] ?? null)
  const launcher = ref<{ target: ActivityTarget; conversationType?: string | null } | null>(null)
  const pageVisible = ref(typeof document === 'undefined' || document.visibilityState === 'visible')
  /** The frame is in the call's pop-out window (PlayTogetherHost), shown whatever the app's window is. */
  const inPopout = ref(false)
  let lastNotify = 0

  const visible = computed(() => !!slot.value && (inPopout.value || pageVisible.value))

  /**
   * The joined game is a voice channel's and this client is in that channel's call on this
   * instance: the game belongs on the call stage. A reconnecting call keeps its channel.
   */
  const onCallStage = computed(() => {
    const target = joined.value?.target
    if (target?.kind !== 'channel' || !target.voice) return false
    const voice = useUnifiedVoiceChannelStore()
    return voice.currentChannelId === target.id && !voice.isFederatedChannel
  })

  function resetView(): void {
    Object.assign(view, { status: 'connecting', members: [], hostId: null, you: null, canEnd: false, final: null, frameReady: false, escaped: false })
  }

  function isJoined(sessionId: string): boolean {
    return joined.value?.session.id === sessionId
  }

  async function start(appId: string, target: ActivityTarget): Promise<boolean> {
    const app = appById(appId)
    const refusal = app ? frameRefusal(app) : null
    if (refusal) {
      toast.error(t(errorKey(refusal)))
      return false
    }
    const asked = account
    try {
      let started: { session: ActivitySession; existing: boolean; ticket?: RemoteTicket }
      try {
        started = await startSession(appId, target)
      } catch (error) {
        // A channel of a server another instance hosts: that instance starts it.
        if (!(error instanceof ActivityError) || error.code !== 'SERVER_NOT_LOCAL' || target.kind !== 'channel') throw error
        const ticket = await remoteStart(target.id, appId)
        if (!ticket.session) throw new ActivityError('HOST_UNREACHABLE')
        started = { session: ticket.session, existing: ticket.existing === true, ticket }
      }
      const { session, existing } = started
      if (asked !== account) return false
      if (existing && session.app_id !== appId) {
        toast.info(t('playTogether.alreadyRunning', { name: session.app_name }))
      }
      sessions.value = { ...sessions.value, [targetKey(target)]: [session] }
      return join(session, started.ticket)
    } catch (error) {
      if (asked !== account) return false
      toast.error(t(errorKey(error instanceof ActivityError ? error.code : 'UNKNOWN')))
      return false
    }
  }

  /** `ticket`: a remote start's, used for the first connection. */
  async function join(session: ActivitySession, ticket?: RemoteTicket): Promise<boolean> {
    if (isJoined(session.id)) return true
    const asked = account
    await loadApps()
    if (asked !== account) return false
    const app = appById(session.app_id)
    if (!app || !app.enabled) {
      toast.error(session.host
        ? t('playTogether.errors.APP_NOT_HERE', { name: session.app_name })
        : t(errorKey('ACTIVITY_APP_UNAVAILABLE')))
      return false
    }
    const refusal = frameRefusal(app)
    if (refusal) {
      toast.error(t(errorKey(refusal)))
      return false
    }
    let relayAuth: RelayAuth | undefined
    if (session.host) {
      try {
        ticket ??= await remoteTicket(session.id)
      } catch (error) {
        if (asked !== account) return false
        toast.error(t(errorKey(error instanceof ActivityError ? error.code : 'UNKNOWN')))
        void refresh(sessionTarget(session))
        return false
      }
      if (asked !== account) return false
      const problem = remoteProblem(app, ticket)
      if (problem) {
        toast.error(t(problem[0], problem[1]))
        return false
      }
      relayAuth = ticketRelayAuth(session.id, ticket)
    }
    leave()
    resetView()
    mode.value = 'docked'
    const runtime = new ActivityRuntime(
      session,
      (member) => (member.avatarUrl ? getAvatarUrl(member.avatarUrl, 128) : null),
      view,
      {
        locale,
        theme: currentTheme,
        visible: () => visible.value,
        notify: (text) => {
          if (visible.value) return
          const now = Date.now()
          if (now - lastNotify < NOTIFY_THROTTLE_MS) return
          lastNotify = now
          toast.info(`${appLabel(app).name}: ${text}`)
        },
        leave: () => leave(),
        relayAuth,
        save: async (blob, name) => {
          const url = URL.createObjectURL(blob)
          try {
            await saveFile(url, name)
            return true
          } catch {
            return false
          } finally {
            setTimeout(() => URL.revokeObjectURL(url), 60_000)
          }
        },
      },
    )
    joined.value = { session, app, target: sessionTarget(session), runtime }
    runtime.start()
    if (onCallStage.value) useUnifiedVoiceChannelStore().isOverlayVisible = true
    return true
  }

  function leave(): void {
    const current = joined.value
    if (!current) return
    current.runtime.destroy()
    joined.value = null
    resetView()
    void refresh(current.target)
    // The relay ends a session the leave emptied and then writes the row; read it again after.
    const asked = account
    setTimeout(() => { if (asked === account) void refresh(current.target) }, LEAVE_REFRESH_MS)
  }

  /** The account signed out: its sessions, its running game and an open launcher go with it. */
  function reset(): void {
    account++
    appsPending = null
    joined.value?.runtime.destroy()
    joined.value = null
    resetView()
    mode.value = 'docked'
    launcher.value = null
    sessions.value = {}
    announced.clear()
  }

  function endForEveryone(): void {
    joined.value?.runtime.end()
  }

  function openLauncher(target: ActivityTarget, conversationType?: string | null): void {
    void loadApps()
    void refresh(target)
    launcher.value = { target, conversationType }
  }

  /** Why this account cannot join a session it can see, as a sentence. NOT_IN_CALL: an instance before 1.9.9. */
  function refusalText(code: string): string {
    return code === 'NOT_IN_CALL' ? t('playTogether.joinTheCall') : t(errorKey(code))
  }

  function closeLauncher(): void {
    launcher.value = null
  }

  /** Shows the joined session's conversation or channel. */
  async function returnTo(): Promise<void> {
    const current = joined.value
    if (!current) return
    const target = current.target
    // Loaded here: the router's views import this store.
    const { default: router } = await import('@/router')
    if (target.kind === 'conversation') await router.push(`/dm/${target.id}`)
    else if (onCallStage.value) useUnifiedVoiceChannelStore().isOverlayVisible = true
    else await router.push(`/chat/${target.serverId}/${target.id}`)
  }

  function registerSlot(el: HTMLElement): void {
    slots.value = [el, ...slots.value.filter((s) => s !== el)]
  }

  function unregisterSlot(el: HTMLElement): void {
    slots.value = slots.value.filter((s) => s !== el)
  }

  function setPanelHeight(height: number): void {
    panelHeight.value = Math.max(PANEL_MIN_HEIGHT, Math.round(height))
    try {
      localStorage.setItem(HEIGHT_KEY, String(panelHeight.value))
    } catch {
      /* per-device convenience */
    }
  }

  /** Refusal text for a relay or database code. */
  function errorText(code: string): string {
    return t(errorKey(code))
  }

  watch(visible, (value) => joined.value?.runtime.setVisible(value))

  // Entering the call of the voice channel whose game this client plays: the call view opens with
  // the game on its stage. Leaving that call, or moving to another, leaves the game. A reconnecting
  // call keeps its channel; a game left or ended first is not left again.
  watch(onCallStage, (now, before) => {
    if (now && !before) {
      useUnifiedVoiceChannelStore().isOverlayVisible = true
      return
    }
    const target = joined.value?.target
    if (before && !now && target?.kind === 'channel' && target.voice
      && useUnifiedVoiceChannelStore().currentChannelId !== target.id) leave()
  })

  /* Voice channel games announced to the call ------------------------------------------------- */

  // Sessions whose start this client has sounded.
  const announced = new Set<string>()

  /**
   * voice-channel-event {event: game} from the voice topics: a voice channel's session started, or
   * its status changed. Where this client reads that channel (its call, or a view that read it
   * before) the list takes the session at once and is read again for this account's refusal. A start
   * in the call this client is in sounds voice_channel_activity, unless this account started it.
   */
  function receiveVoiceGame(payload: { channelId?: unknown; session?: unknown } | null | undefined): void {
    const session = payload?.session as ActivitySession | null | undefined
    const channelId = typeof payload?.channelId === 'string' ? payload.channelId : null
    if (!channelId || !session || typeof session.id !== 'string' || session.channel_id !== channelId
      || session.context !== 'voice' || !session.server_id) return
    const target = sessionTarget(session)
    const key = targetKey(target)
    const voice = useUnifiedVoiceChannelStore()
    const inCall = voice.currentChannelId === channelId && !voice.isFederatedChannel
    if (!inCall && !(key in sessions.value)) return
    const others = (sessions.value[key] ?? []).filter((s) => s.id !== session.id)
    sessions.value = { ...sessions.value, [key]: session.status === 'active' ? [...others, session] : others }
    void refresh(target)
    if (session.status !== 'active' || !inCall || !voice.isConnected || announced.has(session.id) || isJoined(session.id)) return
    announced.add(session.id)
    // Deafened: no call audio, no call sounds.
    if (!voice.localState?.isDeafened) void announceStart(session)
  }

  /** The start sound, under the notification settings (sound_voice_activity, quiet hours). */
  async function announceStart(session: ActivitySession): Promise<void> {
    const asked = account
    const [{ useProfileStore }, { useNotificationStore }] = await Promise.all([
      import('@/stores/useProfile'),
      import('@/stores/useNotification'),
    ])
    if (asked !== account) return
    if (session.started_by && session.started_by === useProfileStore().profile?.id) return
    await useNotificationStore().playNotificationSound('voice_channel_activity')
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      pageVisible.value = document.visibilityState === 'visible'
    })
  }

  watch(() => view.final, (final) => {
    if (!final || !joined.value) return
    if (final.kind === 'refused') toast.error(errorText(final.refusal))
    else if (final.kind === 'replaced') toast.info(t('playTogether.openedElsewhere'))
    else if (final.kind === 'unauthorized' || final.kind === 'error') toast.error(t('playTogether.errors.UNKNOWN'))
    if (final.kind !== 'ended') {
      const target = joined.value.target
      joined.value.runtime.destroy()
      joined.value = null
      resetView()
      void refresh(target)
    }
  })

  return {
    apps,
    appsLoaded,
    enabledApps,
    loadApps,
    appsFor,
    appById,
    appLabel,
    sessions,
    refresh,
    sessionIn,
    joined,
    view,
    mode,
    panelHeight,
    slot,
    visible,
    onCallStage,
    inPopout,
    launcher,
    isJoined,
    start,
    join,
    leave,
    endForEveryone,
    reset,
    openLauncher,
    closeLauncher,
    refusalText,
    receiveVoiceGame,
    returnTo,
    registerSlot,
    unregisterSlot,
    setPanelHeight,
    errorText,
    pushTheme: () => joined.value?.runtime.pushTheme(currentTheme()),
    sessionTargetKey,
  }
})
