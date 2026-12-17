<!-- The post composer window, wherever it is opened from (useActivityPubStore().openComposer):
     new post, reply, quote. Loaded on first open.

     Teleported to <body> on each open. The composer shares the modal layer
     (--z-modal-backdrop), where the element mounted last is in front: it covers a modal it is
     opened from and is outside what that modal made inert. -->
<template>
  <Teleport v-if="store.isComposerOpen" to="body">
    <Composer
      mode="modal"
      :type="composerType"
      :is-open="store.isComposerOpen"
      :reply-to-post="store.composerState.replyToPost"
      :quote-post="store.composerState.quotePost"
      :quote-author="store.composerState.quoteAuthor"
      :initial-content="store.composerState.content"
      :initial-content-warning="store.composerState.contentWarning"
      :initial-sensitive="store.composerState.sensitive"
      :default-visibility="store.composerState.visibility"
      :keep-draft="composerType === 'post' && !store.composerState.replyTo"
      @close="store.closeComposer()"
      @posted="onPosted"
    />
  </Teleport>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useToast } from 'vue-toastification'
import { useActivityPubStore } from '@/stores/useActivityPub'
import { isSocialPath } from '@/utils/permalinks'

const Composer = defineAsyncComponent(() => import('./Composer.vue'))
const store = useActivityPubStore()
const route = useRoute()
const toast = useToast()
const { t } = useI18n()

const composerType = computed(() => {
  if (store.composerState.replyToPost) return 'reply'
  if (store.composerState.quotePost) return 'quote'
  return 'post'
})

// Social views show the new post in their feed; elsewhere a toast confirms it.
function onPosted() {
  if (!isSocialPath(route.path)) toast.success(t('activitypub.postPublished'))
}
</script>
