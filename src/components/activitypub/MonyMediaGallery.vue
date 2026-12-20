<!-- MonyMediaGallery - Display media attachments in posts -->
<template>
  <div 
    v-if="mediaAttachments && mediaAttachments.length > 0" 
    ref="galleryRef"
    class="media-gallery"
    :class="galleryClass"
  >
    <!-- The reveal control comes first in reading order; until it is used the media
         is out of the accessibility tree and unfocusable (inert). One overlay for the
         whole gallery; the media stays blurred until revealed. -->
    <button
      v-if="isSensitive && !showSensitive"
      ref="revealBtn"
      type="button"
      class="sensitive-overlay"
      data-testid="media-reveal"
      @click.stop="setRevealed(true)"
    >
      <span class="sensitive-title">{{ t('activitypub.sensitiveContent') }}</span>
      <span class="sensitive-hint">{{ t('activitypub.clickToShow') }}</span>
    </button>
    <button
      v-else-if="isSensitive"
      ref="hideBtn"
      type="button"
      class="sensitive-hide-btn"
      :aria-label="t('activitypub.hideMedia')"
      :title="t('activitypub.hideMedia')"
      @click.stop="setRevealed(false)"
    >
      <Icon name="eye-off" :size="16" />
    </button>

    <div
      v-for="(media, index) in mediaAttachments"
      :key="media.id"
      class="media-item"
      :class="{ 'media-item-clickable': shouldOpenLightbox(media), 'media-item--player': playsInPlace(media) }"
      :inert="concealed || undefined"
      :aria-hidden="concealed ? 'true' : undefined"
    >
      <!-- A video this browser cannot play (an HLS playlist alone, outside WebKit): its
           poster, linked to the post. -->
      <a
        v-if="unplayable(media) && postUrl"
        class="media-open media-open--link"
        :href="safeHref(postUrl)"
        target="_blank"
        rel="noopener noreferrer"
        :aria-label="t('embeds.playOnSite', { site: postHost })"
        data-testid="post-video-link"
      >
        <img v-if="media.preview_url" :src="media.preview_url" alt="" class="media-image" :style="coverStyle(media)" loading="lazy" />
        <span class="media-play" aria-hidden="true"><Icon name="play" :size="22" /></span>
      </a>
      <div
        v-else-if="unplayable(media)"
        class="media-open media-open--link"
        role="img"
        :aria-label="mediaName(media)"
        data-testid="post-video-link"
      >
        <img v-if="media.preview_url" :src="media.preview_url" alt="" class="media-image" :style="coverStyle(media)" loading="lazy" />
        <span class="media-play" aria-hidden="true"><Icon name="play" :size="22" /></span>
      </div>

      <!-- Opens the lightbox: one button per tile, named by the image's description;
           Enter and Space both work. Tile controls sit beside it, not inside. -->
      <button
        v-else-if="shouldOpenLightbox(media)"
        type="button"
        class="media-open"
        :aria-label="media.type === 'image' ? undefined : mediaName(media)"
        @click.stop="openMedia(index)"
      >
        <img
          v-if="media.type === 'image'"
          :src="media.preview_url || getAttachmentThumbnailUrl(media.url, undefined, media.mime_type)"
          :alt="mediaName(media)"
          class="media-image"
          :style="coverStyle(media)"
          loading="lazy"
          @error="handleImageError"
        />
        <video
          v-else
          :src="media.url"
          :poster="media.preview_url"
          class="media-video"
          :style="coverStyle(media)"
          preload="metadata"
          muted
          playsinline
          :loop="media.type === 'gifv'"
          :autoplay="media.type === 'gifv'"
          aria-hidden="true"
          @error="handleVideoError"
        />
      </button>

      <!-- Video / GIFV played in place (a single video) -->
      <template v-else-if="isVideoMedia(media)">
        <!-- Several sources (a PeerTube video: an MP4 file, then its HLS playlist): the
             element takes the first it plays; `src` would bypass the list. The playlist plays
             through hls.js where HLS is not native (v-hls), with no list. Caption files on
             another host load only under CORS, so a video with captions is crossorigin. -->
        <video
          v-hls="{ src: scriptedPlaylist(media), lazy: true, onFail: () => hlsFailed.add(media.url) }"
          :src="scriptedPlaylist(media) || media.sources?.length ? undefined : media.url"
          :poster="media.preview_url"
          :crossorigin="captionsOf(media).length > 0 ? 'anonymous' : undefined"
          class="media-video"
          :style="coverStyle(media)"
          :controls="media.type !== 'gifv' && nativeVideoControls"
          preload="metadata"
          :loop="media.type === 'gifv'"
          :autoplay="media.type === 'gifv'"
          :muted="media.type === 'gifv'"
          :aria-label="mediaName(media)"
          data-testid="post-video"
          @error="handleVideoError"
        >
          <template v-if="!scriptedPlaylist(media)">
            <template v-if="media.sources?.length">
              <source v-for="source in ownSources(media)" :key="source.url" :src="source.url" :type="source.mediaType || undefined">
            </template>
            <source v-else :src="media.url" :type="media.mime_type || 'video/mp4'">
          </template>
          <track
            v-for="caption in captionsOf(media)"
            :key="caption.url"
            kind="subtitles"
            :src="caption.url"
            :srclang="caption.lang"
            :label="captionLabel(caption)"
          >
          {{ t('a11y.lightbox.videoUnsupported') }}
        </video>
        <VideoControls
          v-if="media.type !== 'gifv' && !nativeVideoControls"
          :label="mediaName(media)"
          :stated-duration="media.duration"
          :storyboard="videoStoryboard(media)"
          :chapters-url="videoChaptersUrl(media)"
          expandable
          @expand="openMedia(index, $event)"
        />
      </template>

      <!-- Audio -->
      <div v-else-if="media.type === 'audio'" class="media-audio">
        <div class="audio-info">
          <Icon name="music" />
          <span class="audio-title">{{ media.filename || t('activitypub.audio') }}</span>
        </div>
        <audio :src="media.url" controls preload="metadata" :aria-label="mediaName(media)">
          {{ t('a11y.lightbox.videoUnsupported') }}
        </audio>
      </div>

      <!-- Other file types -->
      <div v-else class="media-file">
        <Icon name="file" />
        <div class="file-info">
          <span class="file-name">{{ media.filename }}</span>
          <span class="file-size">{{ formatFileSize(media.size) }}</span>
        </div>
        <a
          :href="safeHref(media.url)"
          target="_blank"
          class="download-btn"
          :aria-label="t('activitypub.mediaA11y.download', { name: fileName(media) })"
        >
          <Icon name="download" />
        </a>
      </div>

      <!-- Mobile download affordance (no right-click / long-press save on touch) -->
      <button
        v-if="canDownloadMedia(media) && showSensitive"
        type="button"
        class="media-download-overlay"
        :aria-label="t('activitypub.mediaA11y.download', { name: fileName(media) })"
        :title="t('activitypub.mediaA11y.download', { name: fileName(media) })"
        @click.stop="downloadMedia(media)"
      >
        <Icon name="download" />
      </button>

      <button
        v-if="media.description && showSensitive"
        type="button"
        class="alt-badge"
        :aria-expanded="showAltText"
        :aria-controls="showAltText ? `${idBase}-alt-${index}` : undefined"
        :title="t('activitypub.altTextShow')"
        @click.stop="showAltText = !showAltText"
      >
        {{ t('activitypub.altBadge') }}
      </button>

      <!-- Media description (alt text) -->
      <div v-if="media.description && showAltText && showSensitive" :id="`${idBase}-alt-${index}`" class="media-description">
        {{ media.description }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { safeHref } from '@/utils/sanitize';
import { computed, nextTick, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { debug } from '@/utils/debug'
import type { MediaAttachment } from '@/types';
import Icon from '@/components/common/Icon.vue';
import VideoControls from '@/components/common/VideoControls.vue';
import { useNativeVideoControls } from '@/composables/useVideoPlayerPreference';
import { useLightbox, type LightboxMedia } from '@/composables/useLightbox';
import { downloadMediaFromUrl, filenameFromUrl } from '@/utils/downloadMedia';
import { storageDownloadUrl } from '@/utils/storageDownloadUrl';
import { attachmentObjectPosition } from '@/utils/focalPoint';
import { getAttachmentThumbnailUrl } from '@/utils/storageImageUtils';
import { uid } from '@/utils/a11y/focus';
import { hlsByScript, hlsPlaylist, isHlsFile, nativeHls, type VideoFile } from '@/utils/nativeHls';
import { videoCaptions, videoChaptersUrl, videoStoryboard, type VideoCaption } from '@/utils/videoTracks';
import vHls from '@/directives/hlsDirective';

interface Props {
  mediaAttachments: MediaAttachment[];
  isSensitive?: boolean;
  /** The post's page on its own server: where a video that cannot play here links. */
  postUrl?: string | null;
}

const props = withDefaults(defineProps<Props>(), {
  isSensitive: false,
  postUrl: null,
});

const { t } = useI18n();
const nativeVideoControls = useNativeVideoControls();
const { open: openLightbox } = useLightbox();

// State
const galleryRef = ref<HTMLElement | null>(null);
const revealBtn = ref<HTMLButtonElement | null>(null);
const hideBtn = ref<HTMLButtonElement | null>(null);
const idBase = uid('media');
const showSensitive = ref(!props.isSensitive);
const concealed = computed(() => props.isSensitive && !showSensitive.value);

/** Reveal and hide swap buttons in place; focus follows to the one now shown. */
async function setRevealed(revealed: boolean) {
  const hadFocus = !!galleryRef.value?.contains(document.activeElement);
  showSensitive.value = revealed;
  await nextTick();
  if (hadFocus) (revealed ? hideBtn.value : revealBtn.value)?.focus();
}

/** Caption files of a played video; none on a looping clip. */
function captionsOf(media: MediaAttachment): VideoCaption[] {
  return media.type === 'gifv' ? [] : videoCaptions(media);
}

/** A caption's menu label; speech-recognition captions say so. */
function captionLabel(caption: VideoCaption): string {
  return caption.auto ? t('videoPlayer.captionAuto', { label: caption.label }) : caption.label;
}

/** Accessible name of an attachment: its description, else its kind. */
function mediaName(media: MediaAttachment): string {
  if (media.description) return media.description;
  if (isVideoMedia(media)) return t('activitypub.video');
  if (media.type === 'audio') return media.filename || t('activitypub.audio');
  return t('activitypub.mediaA11y.imageNoDescription');
}

/**
 * File name of an attachment. A post of this instance stores the picked file's name in `name`
 * (useActivityPub uploadMedia); on a remote post `name` is the description.
 */
function fileName(media: MediaAttachment): string {
  if (media.filename) return media.filename;
  const raw = (media as unknown as { name?: unknown }).name;
  const stored = typeof raw === 'string' ? raw.trim() : '';
  if (stored && /\.[A-Za-z0-9]{1,8}$/.test(stored) && storageDownloadUrl(media.url, stored)) return stored;
  return filenameFromUrl(media.url, media.type || 'media');
}
const showAltText = ref(false);

// Computed
const galleryClass = computed(() => {
  const count = props.mediaAttachments.length;
  return {
    'single': count === 1,
    'double': count === 2,
    'triple': count === 3,
    'quad': count >= 4,
    'sensitive': props.isSensitive && !showSensitive.value
  };
});

// Multi-item cells are object-fit: cover; a single item is contain and stays centred.
function coverStyle(media: MediaAttachment): Record<string, string> | undefined {
  if (props.mediaAttachments.length < 2) return undefined;
  const position = attachmentObjectPosition(media);
  return position ? { objectPosition: position } : undefined;
}

function isVideoUrl(url: string): boolean {
  return /\.(mp4|webm|ogv|mov|gif)(\?|$)/i.test(url);
}

const viewableMedia = computed(() => props.mediaAttachments.filter(isViewableMedia));
const viewableCount = computed(() => viewableMedia.value.length);

function canDownloadMedia(media: MediaAttachment): boolean {
  return Boolean(media.url) && !unplayable(media);
}

async function downloadMedia(media: MediaAttachment) {
  if (!media.url) return;
  await downloadMediaFromUrl(media.url, fileName(media));
}

// Methods
const formatFileSize = (bytes?: number): string => {
  if (!bytes) return '';
  
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unitIndex = 0;
  
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  
  return `${size.toFixed(1)} ${units[unitIndex]}`;
};

const handleImageError = (event: Event) => {
  const img = event.target as HTMLImageElement;
  img.style.display = 'none';
  debug.warn('Failed to load image:', img.src);
};

const handleVideoError = (event: Event) => {
  const video = event.target as HTMLVideoElement;
  debug.warn('Failed to load video:', video.src);
};

const hlsNative = nativeHls();
const hlsScript = hlsByScript();
/** media.url of videos hls.js failed on: they fall back to their own sources. */
const hlsFailed = reactive(new Set<string>());

function videoFiles(media: MediaAttachment): VideoFile[] {
  return media.sources?.length
    ? media.sources
    : [{ url: media.url, mediaType: media.mime_type ?? (media as { mediaType?: string }).mediaType ?? '' }];
}

/** The playlist hls.js plays for a video: none where HLS is native, absent, or failed here. */
function scriptedPlaylist(media: MediaAttachment): string | null {
  if (!hlsScript || !isVideoMedia(media) || hlsFailed.has(media.url)) return null;
  return hlsPlaylist(videoFiles(media));
}

/** The element's own sources: the playlist first where HLS is native. */
function ownSources(media: MediaAttachment): VideoFile[] {
  const files = media.sources ?? [];
  if (!hlsNative) return files;
  const hls = (file: VideoFile) => isHlsFile(file.url, file.mediaType);
  return [...files.filter(hls), ...files.filter((file) => !hls(file))];
}

/** Every file of the video is an HLS playlist, and it plays neither natively nor through hls.js. */
function unplayable(media: MediaAttachment): boolean {
  if (hlsNative || !isVideoMedia(media)) return false;
  return videoFiles(media).every((file) => isHlsFile(file.url, file.mediaType)) && !scriptedPlaylist(media);
}

const postHost = computed(() => {
  try {
    return props.postUrl ? new URL(props.postUrl).hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
});

function isViewableMedia(media: MediaAttachment): boolean {
  if (unplayable(media)) return false;
  return media.type === 'image' || media.type === 'video' || media.type === 'gifv' || (media.type === 'unknown' && isVideoUrl(media.url));
}

function isVideoMedia(media: MediaAttachment): boolean {
  return media.type === 'video' || media.type === 'gifv' || (media.type === 'unknown' && isVideoUrl(media.url));
}

function shouldOpenLightbox(media: MediaAttachment): boolean {
  if (!isViewableMedia(media)) return false;
  if (viewableCount.value === 1 && isVideoMedia(media)) return false;
  return true;
}

/** A single video, drawn with its controls; an unplayable one is a poster without any. */
function playsInPlace(media: MediaAttachment): boolean {
  return isVideoMedia(media) && !unplayable(media) && !shouldOpenLightbox(media);
}

function toLightboxMedia(media: MediaAttachment): LightboxMedia {
  const alt = mediaName(media);
  if (!isVideoMedia(media)) return { url: media.url, type: 'image', alt, name: media.filename || undefined };
  const tracks = captionsOf(media).map((caption) => ({ src: caption.url, lang: caption.lang, label: captionLabel(caption) }));
  const storyboard = videoStoryboard(media);
  const chaptersUrl = videoChaptersUrl(media);
  return {
    url: media.url,
    type: 'video',
    alt,
    hls: hlsPlaylist(videoFiles(media)) ?? undefined,
    poster: media.preview_url || undefined,
    loop: media.type === 'gifv',
    name: media.filename || undefined,
    ...(tracks.length > 0 ? { tracks } : {}),
    ...(storyboard ? { storyboard } : {}),
    ...(chaptersUrl ? { chaptersUrl } : {}),
  };
}

/** Opens the post's viewable media at `index` of the attachments; `origin` is a video played in place. */
const openMedia = (index: number, origin?: HTMLVideoElement) => {
  const media = props.mediaAttachments[index];
  if (!media || !isViewableMedia(media)) return;
  let lightboxIndex = 0;
  for (let i = 0; i < index; i++) {
    const m = props.mediaAttachments[i];
    if (isViewableMedia(m)) lightboxIndex++;
  }
  // One sound at a time: the gallery's videos pause; the viewer pauses `origin` itself.
  galleryRef.value?.querySelectorAll<HTMLVideoElement>('video').forEach((v) => {
    if (v !== origin) v.pause();
  });
  openLightbox(viewableMedia.value.map(toLightboxMedia), lightboxIndex, { origin: origin ?? null });
};
</script>

<style scoped>
.media-gallery {
  margin-top: 0.75rem;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-color);
  overflow: hidden;
  position: relative;
}

.media-gallery.single {
  display: block;
}

.media-gallery.double {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  aspect-ratio: 16 / 9;
}

.media-gallery.triple {
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 2px;
  aspect-ratio: 16 / 9;
}

.media-gallery.triple .media-item:first-child {
  grid-row: 1 / 3;
}

.media-gallery.quad {
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 2px;
  aspect-ratio: 16 / 9;
}

.media-item {
  position: relative;
  min-height: 0;
  background: var(--background-secondary);
  overflow: hidden;
  transition: opacity 0.2s;
}

.media-gallery.sensitive .media-image,
.media-gallery.sensitive .media-video {
  filter: blur(28px);
  transform: scale(1.1);
}

.media-open {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  cursor: pointer;
}

.media-open:hover {
  opacity: 0.9;
}

.media-open:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: -2px;
}

.media-open--link {
  position: relative;
  min-height: 120px;
  background: var(--background-tertiary);
}

.media-play {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  background: rgba(0, 0, 0, 0.25);
  pointer-events: none;
}

.media-download-overlay {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  display: none;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.65);
  color: #fff;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}

@media (max-width: 768px) {
  .media-download-overlay {
    display: flex;
  }
}

@media (pointer: fine) {
  .media-item:hover .media-download-overlay {
    display: flex;
  }
}

.media-image,
.media-video {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.media-gallery.single .media-image,
.media-gallery.single .media-video {
  max-height: 400px;
  object-fit: contain;
  background: var(--background-tertiary);
}

.media-audio {
  padding: 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  min-height: 100px;
  justify-content: center;
}

.audio-info {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--text-primary);
}

.audio-title {
  font-weight: 500;
}

.media-file {
  padding: 1rem;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-height: 80px;
  color: var(--text-primary);
}

.file-info {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.file-name {
  font-weight: 500;
}

.file-size {
  font-size: 0.875rem;
  color: #80848e;
}

.download-btn {
  color: var(--text-link, var(--harmony-primary));
  text-decoration: none;
  padding: 0.5rem;
  border-radius: 6px;
  transition: background 0.2s;
}

.download-btn:hover {
  background: color-mix(in srgb, var(--harmony-primary) 10%, transparent);
}

.sensitive-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-height: 120px;
  border: none;
  background: rgba(0, 0, 0, 0.45);
  color: #fff;
  font: inherit;
  cursor: pointer;
}

.sensitive-overlay:hover {
  background: rgba(0, 0, 0, 0.55);
}

.media-gallery.single.sensitive {
  min-height: 160px;
}

.sensitive-title {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-semibold);
}

.sensitive-hint {
  font-size: var(--font-size-sm);
  opacity: 0.85;
}

.sensitive-hide-btn {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: var(--radius-md);
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  cursor: pointer;
}

.alt-badge {
  position: absolute;
  left: 8px;
  bottom: 8px;
  z-index: 2;
  padding: 2px 6px;
  border: none;
  border-radius: var(--radius-sm);
  background: rgba(0, 0, 0, 0.7);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.03em;
  cursor: pointer;
}

/* A video played in place has its controls along the bottom, native or Harmony's: the badge
   and the description it opens stand at the top. */
.media-item--player .alt-badge {
  top: 8px;
  bottom: auto;
}

/* Beside the hide button of a sensitive gallery: 8px inset, 32px button, 8px gap. */
.media-gallery:has(.sensitive-hide-btn) .media-item--player .alt-badge {
  left: 48px;
}

.sensitive-overlay:focus-visible,
.sensitive-hide-btn:focus-visible,
.alt-badge:focus-visible {
  outline: 2px solid var(--harmony-primary);
  outline-offset: 2px;
}

.media-description {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  z-index: 1;
  background: rgba(0, 0, 0, 0.75);
  color: #fff;
  padding: 0.75rem 0.75rem 2.25rem;
  font-size: 0.875rem;
  max-height: 100%;
  overflow-y: auto;
}

/* Under the badge at the top; the lower half stays the player's. */
.media-item--player .media-description {
  top: 0;
  bottom: auto;
  padding: 2.25rem 0.75rem 0.75rem;
  max-height: 50%;
}
</style>
