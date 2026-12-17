import { computed, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'
import { useUserData, DEFAULT_USER_COLOR } from '@/composables/useUserData'
import { useNameColor } from '@/composables/useNameColor'
import { useT } from '@/composables/useT'
import { userDataService } from '@/services/userDataService'
import { BOT_NAME_COLOR } from '@/utils/botUtils'
import type { Message } from '@/types'
import { bridgedAuthorColor } from '@/services/bridgedChannelUsersService'
import {
  botAuthorId,
  bridgedAuthorName,
  getBridgeSource,
  getBridgedAuthor,
  getHarmonyProfileUserId,
  getRemoteAuthor,
  getWebhookAuthor,
  isBotAuthorMessage,
  isBridgedAuthorMessage,
} from '@/utils/messageAuthor'


export function useMessageAuthorPresentation(
  message: Ref<Message | null | undefined>,
  options?: { serverId?: MaybeRefOrGetter<string | null | undefined> },
) {
  const { getUser, getUserDisplayName, getUserAvatarUrl } = useUserData()
  const { nameColor } = useNameColor()
  const { t } = useT()

  // A bot author is asked for when the message changes bot, and while its cache entry is absent
  // again each time its retry time passes (userDataService.botRetryDelay). Its name is empty while
  // the first read runs, "Unknown bot" once a read ended without a row.
  const botReadEnded = ref<string | null>(null)
  watch(
    [
      () => botAuthorId(message.value),
      () => {
        const botId = botAuthorId(message.value)
        return !!botId && !!getUser(botId).value
      },
    ],
    ([botId, cached], _previous, onCleanup) => {
      if (!botId) return
      if (cached) {
        void userDataService.ensureBotsLoaded([botId])
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let stopped = false
      const ask = () => {
        void userDataService.ensureBotsLoaded([botId]).then(() => {
          if (stopped) return
          botReadEnded.value = botId
          const delay = userDataService.botRetryDelay(botId)
          if (delay > 0) timer = setTimeout(ask, delay)
        })
      }
      ask()
      onCleanup(() => {
        stopped = true
        clearTimeout(timer)
      })
    },
    { immediate: true },
  )

  const bridgeSource = computed(() => getBridgeSource(message.value))
  const isBridged = computed(() => isBridgedAuthorMessage(message.value))
  const profileUserId = computed(() => getHarmonyProfileUserId(message.value))

  const displayName = computed(() => {
    const msg = message.value
    if (!msg) return 'Deleted User'
    const bridged = getBridgedAuthor(msg)
    if (bridged) return bridgedAuthorName(bridged)
    const webhook = getWebhookAuthor(msg)
    if (webhook) return webhook.name
    const remote = getRemoteAuthor(msg)
    if (remote) return remote.name
    if (msg.bot_id) {
      return getUser(msg.bot_id).value?.displayName
        ?? (botReadEnded.value === msg.bot_id ? t('message.unknownBot') : '')
    }
    if (msg.user_id) return getUserDisplayName(msg.user_id).value || 'Unknown User'
    return 'Unknown User'
  })

  const avatarUrl = computed(() => {
    const msg = message.value
    if (!msg) return '/default_avatar.webp'
    const bridged = getBridgedAuthor(msg)
    if (bridged) return bridged.avatar_url || '/default_avatar.webp'
    const webhook = getWebhookAuthor(msg)
    if (webhook) return webhook.avatar_url || '/default_avatar.webp'
    const remote = getRemoteAuthor(msg)
    if (remote) return remote.avatar_url || '/default_avatar.webp'
    if (msg.bot_id) return getUser(msg.bot_id).value?.avatarUrl || '/default_avatar.webp'
    if (msg.user_id) return getUserAvatarUrl(msg.user_id).value
    return '/default_avatar.webp'
  })

  const usernameColor = computed(() => {
    const msg = message.value
    if (!msg) return DEFAULT_USER_COLOR
    if (isBridgedAuthorMessage(msg)) {
      const bridged = getBridgedAuthor(msg)
      return bridgedAuthorColor(bridged?.platform, bridged?.id)
    }
    if (isBotAuthorMessage(msg)) return BOT_NAME_COLOR
    if (msg.user_id) return nameColor(msg.user_id, toValue(options?.serverId))
    return DEFAULT_USER_COLOR
  })

  return {
    bridgeSource,
    isBridged,
    profileUserId,
    displayName,
    avatarUrl,
    usernameColor,
  }
}
