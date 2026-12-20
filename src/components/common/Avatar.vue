<template>
  <div class="avatar-container" :class="[sizeClass, { 'interactive': interactive, 'avatar--phone': phone }]">
    <img
      :src="avatarUrl"
      :alt="alt"
      class="avatar-image"
      :class="{ 'avatar-image--expandable': fullSize }"
      loading="lazy"
      decoding="async"
      :role="fullSize ? 'button' : undefined"
      :tabindex="fullSize ? 0 : undefined"
      :aria-label="fullSize ? (alt ? t('a11y.avatar.viewNamed', { name: alt }) : t('a11y.avatar.view')) : undefined"
      @click="handleClick"
      @keydown.enter.prevent="handleClick"
      @keydown.space.prevent="handleClick"
      @error="handleImageError"
      @load="handleImageLoad"
    />

    <MediaLightbox v-if="lightboxOpen && fullSize" :visible="true" :imgs="[fullSize]" :alts="[alt ? t('a11y.avatar.imageNamed', { name: alt }) : t('a11y.avatar.image')]" @hide="lightboxOpen = false" />

    <div v-if="loading" class="avatar-loading">
      <LoadingSpinner :size="20" />
    </div>

    <StatusBadge v-if="status" class="avatar-status" :status="status" :is-mobile="isMobile" :label="!!alt" />

    <button
      v-if="editable"
      type="button"
      class="avatar-edit-btn"
      :aria-label="t('a11y.avatar.change')"
      :title="t('a11y.avatar.change')"
      @click="handleEdit"
      :disabled="loading"
    >
      <CameraIcon aria-hidden="true" />
    </button>

    <input
      v-if="editable"
      ref="fileInput"
      type="file"
      accept="image/*"
      style="display: none"
      tabindex="-1"
      aria-hidden="true"
      @change="handleFileSelect"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import { useT } from '@/composables/useT'
import { useToast } from 'vue-toastification'
import { debug } from '@/utils/debug'
import { getAvatarUrl, getFullSizeAvatarUrl } from '@/utils/avatarUtils'
import { devicePixels } from '@/utils/imageTransformUtils'
import { imageSourceError } from '@/utils/uploadValidation'
import { useImageCrop } from '@/composables/useImageCrop'
import LoadingSpinner from '@/components/common/LoadingSpinner.vue'
import MediaLightbox from '@/components/common/MediaLightbox.vue'
import CameraIcon from '@/components/icons/Camera.vue'
import StatusBadge, { type PresenceMark } from '@/components/common/StatusBadge.vue'

const toast = useToast()
const { cropImage } = useImageCrop()

type AvatarSize = 'mini' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'

interface Props {
  src?: string | null
  /**
   * Text alternative. Default "": the avatar is decorative beside the name it
   * accompanies. Give a name only where the avatar stands alone.
   */
  alt?: string
  size?: AvatarSize
  status?: PresenceMark
  /** Present from phones only: a phone replaces the dot while online, as on Discord. */
  isMobile?: boolean
  editable?: boolean
  interactive?: boolean
  loading?: boolean
  // Render size in device pixels, in place of the CSS box times
  // devicePixelRatio. A small placement (reaction tooltip) requests the
  // variant another placement already fetched (message list, "sm").
  fetchSize?: number
  /** Click opens the stored avatar in MediaLightbox; ignored for the default avatar. */
  expandable?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  alt: '',
  size: 'md',
  isMobile: false,
  editable: false,
  interactive: false,
  loading: false,
  expandable: false
})

const emit = defineEmits<{
  'click': []
  'upload': [file: File]
  'edit': []
}>()

const { t } = useT()


const imageError = ref(false)

const fileInput = ref<HTMLInputElement>()

// CSS box per size, px; matches the .avatar-* rules.
const sizeMap: Record<AvatarSize, number> = {
  mini: 16,
  xs: 20,
  sm: 40,
  md: 48,
  lg: 64,
  xl: 80,
  '2xl': 128
}

const avatarUrl = computed(() => {
  if (imageError.value) return '/default_avatar.webp'
  const pixelSize = props.fetchSize ?? devicePixels(sizeMap[props.size] || 40)
  return getAvatarUrl(props.src, pixelSize)
})

const sizeClass = computed(() => `avatar-${props.size}`)
/** StatusBadge draws a phone in place of the dot. */
const phone = computed(() => props.isMobile && props.status === 'online')

const lightboxOpen = ref(false)
const fullSize = computed(() => (props.expandable && !props.editable ? getFullSizeAvatarUrl(props.src) : null))

const handleClick = () => {
  if (fullSize.value) lightboxOpen.value = true
  if (props.interactive) {
    emit('click')
  }
}

const handleEdit = () => {
  if (props.editable) {
    emit('edit')
    fileInput.value?.click()
  }
}

const handleFileSelect = async (event: Event) => {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  target.value = ''

  if (file) {
    // Bucket limits apply at upload, to the original or its shrunk copy.
    const validationError = imageSourceError(file)
    if (validationError) {
      toast.error(validationError)
      return
    }

    const cropped = await cropImage(file, 'avatar')
    if (cropped) emit('upload', cropped)
  }
}

// Transient imgproxy/R2 failures must not pin the avatar to the default.
// Retry with backoff. Retry state resets only on a successful load of the real
// image; a failed fallback never schedules a retry, otherwise the two broken
// states alternate forever.
const MAX_RETRIES = 3
const RETRY_DELAYS_MS = [400, 1200, 3000]
const retryCount = ref(0)
let retryTimer: ReturnType<typeof setTimeout> | null = null

const clearRetryTimer = () => {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

const scheduleRetry = () => {
  clearRetryTimer()
  if (retryCount.value >= MAX_RETRIES) return
  const delay = RETRY_DELAYS_MS[retryCount.value] ?? 3000
  retryTimer = setTimeout(() => {
    retryTimer = null
    retryCount.value++
    // Clearing imageError returns the real URL from the computed, which
    // re-issues the request through the same <img> tag.
    imageError.value = false
  }, delay)
}

const handleImageError = () => {
  // imageError already true means the fallback default image failed. Stay in
  // the broken state rather than loop.
  if (imageError.value) {
    debug.warn('Avatar fallback image failed to load:', avatarUrl.value)
    clearRetryTimer()
    return
  }
  debug.log(`Avatar image error for URL: ${avatarUrl.value} (retry ${retryCount.value}/${MAX_RETRIES})`)
  imageError.value = true
  scheduleRetry()
}

const handleImageLoad = () => {
  // Resetting imageError here would re-trigger the broken src on a successful
  // fallback load and loop forever. Failures clear only when the real image
  // loads - imageError is false there because the computed returned the real URL.
  if (!imageError.value && retryCount.value > 0) {
    retryCount.value = 0
    clearRetryTimer()
  }
}

watch(() => props.src, () => {
  imageError.value = false
  retryCount.value = 0
  clearRetryTimer()
})

onUnmounted(() => {
  clearRetryTimer()
})
</script>

<style scoped>
.avatar-container {
  position: relative;
  display: inline-block;
  flex-shrink: 0;
}

.avatar-container.interactive {
  cursor: pointer;
}

.avatar-image--expandable {
  cursor: zoom-in;
}

.avatar-image {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
  background-color: var(--background-quaternary);
  transition: all 0.2s ease;
  /* border: 2px solid var(--background-senary); */
}

/* Size classes mirror the voice overlay. */
.avatar-mini {
  width: 16px;
  height: 16px;
}

.avatar-xs {
  width: 20px;
  height: 20px;
}

.avatar-sm {
  width: 40px;
  height: 40px;
}

.avatar-md {
  width: 48px;
  height: 48px;
}

.avatar-lg {
  width: 64px;
  height: 64px;
}

.avatar-xl {
  width: 80px;
  height: 80px;
}

.avatar-2xl {
  width: 128px;
  height: 128px;
}

.avatar-loading {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  border-radius: 50%;
  background-color: var(--background-quaternary);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 0;
}

/* Status indicator mirrors the voice overlay. */
.avatar-status {
  position: absolute;
  border-radius: 50%;
  border: 2px solid var(--background-secondary);
  bottom: -2px;
  right: -2px;
  width: 12px;
  height: 12px;
}

.avatar-sm .avatar-status {
  width: 8px;
  height: 8px;
  border-width: 1px;
}

.avatar-md .avatar-status {
  width: 12px;
  height: 12px;
  border-width: 2px;
}

.avatar-lg .avatar-status {
  width: 16px;
  height: 16px;
  border-width: 2px;
}

.avatar-xl .avatar-status {
  width: 20px;
  height: 20px;
  border-width: 3px;
}

.avatar-status.status-online {
  background-color: var(--status-online, #43b581);
}

.avatar-status.status-away {
  background-color: var(--status-away, #faa81a);
}

.avatar-status.status-busy {
  background-color: var(--status-busy, #f04747);
}

.avatar-status.status-offline {
  background-color: var(--status-offline, #747f8d);
}

.avatar-status.status-invisible {
  background-color: transparent;
  border: 2px solid var(--status-offline, #747f8d);
  box-sizing: border-box;
}

/*
 * The phone: a glyph --phone-w by 1.5 times as tall, its ring --phone-ring cut out of the picture
 * as Discord masks it, so the surface behind shows through on any background. --phone-hole is
 * the glyph plus the ring on each side, its corner radius the glyph's plus the ring.
 */
.avatar-container {
  --phone-w: 10px;
  --phone-ring: 2px;
  --phone-hole: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='19'%3E%3Crect width='14' height='19' rx='4'/%3E%3C/svg%3E");
}

.avatar-sm {
  --phone-w: 10px;
  --phone-ring: 1px;
  --phone-hole: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='17'%3E%3Crect width='12' height='17' rx='3'/%3E%3C/svg%3E");
}

.avatar-md {
  --phone-w: 12px;
  --phone-ring: 2px;
  --phone-hole: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='22'%3E%3Crect width='16' height='22' rx='4.4'/%3E%3C/svg%3E");
}

.avatar-lg {
  --phone-w: 14px;
  --phone-ring: 2px;
  --phone-hole: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='18' height='25'%3E%3Crect width='18' height='25' rx='4.8'/%3E%3C/svg%3E");
}

.avatar-xl {
  --phone-w: 16px;
  --phone-ring: 3px;
  --phone-hole: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='22' height='30'%3E%3Crect width='22' height='30' rx='6.2'/%3E%3C/svg%3E");
}

.avatar-status.status-phone {
  display: block;
  box-sizing: content-box;
  width: var(--phone-w);
  height: calc(var(--phone-w) * 1.5);
  border: var(--phone-ring) solid transparent;
  border-radius: 0;
  padding: 0;
  background: none;
}

/*
 * The circle is part of the mask, not border-radius: a rounded clip draws its anti-aliased edge
 * through the hole. Circle minus hole: subtract, -webkit-mask-composite source-out for WebKit
 * and Chromium before 120.
 */
.avatar--phone .avatar-image {
  border-radius: 0;
  -webkit-mask-image: radial-gradient(circle closest-side, #000 98%, transparent 100%), var(--phone-hole);
  mask-image: radial-gradient(circle closest-side, #000 98%, transparent 100%), var(--phone-hole);
  -webkit-mask-size: 100% 100%, calc(var(--phone-w) + var(--phone-ring) * 2) calc(var(--phone-w) * 1.5 + var(--phone-ring) * 2);
  mask-size: 100% 100%, calc(var(--phone-w) + var(--phone-ring) * 2) calc(var(--phone-w) * 1.5 + var(--phone-ring) * 2);
  -webkit-mask-position: 0 0, right -2px bottom -2px;
  mask-position: 0 0, right -2px bottom -2px;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-composite: source-out;
  mask-composite: subtract;
}

.avatar-edit-btn {
  position: absolute;
  bottom: -2px;
  right: -2px;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: none;
  background-color: var(--harmony-primary-fill);
  color: var(--text-on-primary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.15s ease;
  box-shadow: var(--shadow-small);
}

.avatar-edit-btn:hover:not(:disabled) {
  background-color: var(--harmony-primary-fill-hover);
}

.avatar-edit-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.avatar-sm .avatar-edit-btn {
  width: 18px;
  height: 18px;
}

.avatar-md .avatar-edit-btn {
  width: 24px;
  height: 24px;
}

.avatar-lg .avatar-edit-btn {
  width: 28px;
  height: 28px;
}

.avatar-xl .avatar-edit-btn {
  width: 32px;
  height: 32px;
}

@keyframes spin {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}
</style>