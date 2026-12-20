<template>
  <span class="display-name" :class="{ truncate }" :style="nameStyle">
    <template v-if="finalParts && finalParts.length > 0">
      <template v-for="(part, i) in finalParts" :key="i">
        <span v-if="part.type === 'text'">{{ part.text }}</span>
        <img
          v-else-if="part.type === 'emoji'"
          class="display-name-emoji"
          :src="getEmojiUrl(part.emoji.url, 48)"
          :alt="`:${part.emoji.name}:`"
          :title="`:${part.emoji.name}:`"
          draggable="false"
        />
        <img
          v-else-if="part.type === 'unicode-emoji' && part.svgUrl"
          class="display-name-emoji"
          :src="part.svgUrl"
          :alt="part.unicode"
          :title="part.unicode"
          draggable="false"
        />
        <span v-else-if="part.type === 'unicode-emoji'">{{ part.unicode }}</span>
      </template>
    </template>
    <template v-else>{{ plainName }}</template>
  </span>
</template>

<script lang="ts">
const pendingUserFetches = new Set<string>()
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
</script>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { useNameColor } from '@/composables/useNameColor'
import { useT } from '@/composables/useT'
import { useUserData } from '@/composables/useUserData'
import { useUnifiedEmoji } from '@/services/unifiedEmojiService'
import { userDataService } from '@/services/userDataService'
import { getEmojiUrl } from '@/utils/emojiUtils'
import type { DisplayNamePart } from '@/types'

type RenderPart =
  | DisplayNamePart
  | { type: 'unicode-emoji'; unicode: string; svgUrl: string | null }

const UNICODE_EMOJI_REGEX = /[\u{1F1E6}-\u{1F1FF}]{2}|(\p{Emoji_Presentation}|\p{Emoji}\uFE0F)(\u200D(\p{Emoji_Presentation}|\p{Emoji}\uFE0F))*/gu
const SHORTCODE_REGEX = /:([a-zA-Z0-9_+~-]+):/

// A person's name on screen: custom and unicode emoji drawn, and with `colored` the name colour
// (useNameColor). The only renderer of names; lint:names (.eslintrc.names.cjs) rejects others.
const props = defineProps<{
  userId?: string | null
  parts?: DisplayNamePart[]
  fallback?: string
  /** A fixed colour (bots, bridged and webhook authors); wins over `colored`. */
  color?: string
  /** Draws the name in its colour: the highest coloured role in `serverId`, else the profile's. */
  colored?: boolean
  /** Server whose roles colour the name; null or absent gives the profile colour. */
  serverId?: string | null
  truncate?: boolean
}>()

const { getUserDisplayName, getUserDisplayNameParts, getUser, fetchUserProfile } = useUserData()
const { resolveEmoji, isNativePack, isLoaded: emojiPackLoaded } = useUnifiedEmoji()

// Lazy-fetch unknown users so display names resolve with proper emoji parts.
// pendingUserFetches is module-level to deduplicate across all DisplayName instances.
// The source is the id while its profile is absent: a profile the cache evicted under a
// mounted name is fetched again, and an id with no profile row is asked once.
watch(
  () => (props.userId && !getUser(props.userId).value ? props.userId : null),
  (uid) => {
    if (!uid || !UUID_REGEX.test(uid) || pendingUserFetches.has(uid)) return
    pendingUserFetches.add(uid)
    fetchUserProfile(uid).finally(() => pendingUserFetches.delete(uid))
  },
  { immediate: true }
)

const resolvedParts = computed<DisplayNamePart[] | undefined>(() => {
  if (props.parts) return props.parts
  if (props.userId) return getUserDisplayNameParts(props.userId).value
  return undefined
})

/**
 * Post-process resolved parts: split unicode emojis out of text parts
 * and resolve them through the current emoji pack (twemoji/native).
 */
const finalParts = computed<RenderPart[] | undefined>(() => {
  let parts = resolvedParts.value

  // Parts the cache lacks are resolved from the plain name: a cached profile's (resolved before
  // the emoji data loaded; getUserDisplayName has stripped its shortcodes when the instance or the
  // theme hides custom emoji in names), or the fallback text. Fallback text may name a bridged or
  // a remote author, whose shortcodes name its own instance's emoji: it draws the unified pack's
  // emoji and none of this instance's, as a remote profile's name draws only its own emoji. A
  // caller holding a name's emoji passes `parts`.
  const user = props.userId ? getUser(props.userId).value : null
  if (!parts || parts.length === 0) {
    const text = plainName.value
    if (!text) return undefined

    if (SHORTCODE_REGEX.test(text) && emojiPackLoaded.value) {
      const resolved = user && user.isLocal !== false
        ? userDataService.resolveDisplayNameParts(text, user.displayNameEmojis)
        : userDataService.resolveDisplayNameParts(text, user?.displayNameEmojis, { customEmoji: false })
      if (resolved && resolved.length > 0) {
        parts = resolved
      }
    }
  }

  if (!parts || parts.length === 0) {
    const text = plainName.value
    if (!text) return undefined
    const processed = processTextForUnicodeEmojis(text)
    if (processed.length === 1 && processed[0].type === 'text') return undefined
    return processed
  }

  const result: RenderPart[] = []
  for (const part of parts) {
    if (part.type === 'text') {
      result.push(...processTextForUnicodeEmojis(part.text))
    } else {
      result.push(part)
    }
  }
  return result
})

function processTextForUnicodeEmojis(text: string): RenderPart[] {
  if (!text) return []

  // Native pack or unloaded emoji data: pass text through and let the browser
  // render unicode emojis itself.
  if (isNativePack.value || !emojiPackLoaded.value) {
    return [{ type: 'text' as const, text }]
  }

  const parts: RenderPart[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null

  UNICODE_EMOJI_REGEX.lastIndex = 0
  while ((match = UNICODE_EMOJI_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', text: text.substring(lastIndex, match.index) })
    }
    const resolved = resolveEmoji(match[0])
    parts.push({
      type: 'unicode-emoji',
      unicode: match[0],
      svgUrl: resolved.display.type === 'svg' ? resolved.display.content : null
    })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    parts.push({ type: 'text', text: text.substring(lastIndex) })
  }

  return parts.length > 0 ? parts : [{ type: 'text', text }]
}

// An id with no profile and no fallback reads "Unknown user"; an empty fallback draws nothing, as
// the text it stands for did.
const plainName = computed(() => {
  if (props.userId) {
    const user = getUser(props.userId).value
    if (user) return getUserDisplayName(props.userId).value
    return props.fallback ?? t('profileModal.unknownUser')
  }
  return props.fallback ?? ''
})

const { nameColor } = useNameColor()
const { t } = useT()

const nameStyle = computed(() => {
  if (props.color) return { color: props.color }
  if (props.colored && props.userId) return { color: nameColor(props.userId, props.serverId) }
  return undefined
})
</script>

<style scoped>
.display-name {
  display: inline;
  vertical-align: baseline;
}

.display-name.truncate {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}

.display-name-emoji {
  height: 1.2em;
  width: auto;
  vertical-align: -0.2em;
  object-fit: contain;
}
</style>
