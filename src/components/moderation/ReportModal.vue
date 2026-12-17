<template>
  <Teleport :to="portalTarget">
    <div class="report-overlay" @click.self="$emit('close')">
      <div
        ref="dialogRef"
        class="report-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-modal-title"
        tabindex="-1"
      >
        <div class="modal-header">
          <h2 id="report-modal-title">{{ t('moderation.report') }}</h2>
          <button @click="$emit('close')" class="close-btn">
            <svg width="20" height="20" viewBox="0 0 24 24">
              <path fill="currentColor" d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
            </svg>
          </button>
        </div>

        <div class="modal-body">
          <p class="report-destination" data-testid="report-destination">
            {{ serverHereName
              ? t('moderation.reportDialog.goesToServer', { instance: instanceDomain, server: serverHereName })
              : t('moderation.reportDialog.goesTo', { instance: instanceDomain }) }}
          </p>

          <!-- Target info -->
          <div v-if="targetUser" class="target-info">
            <Avatar :src="targetUser.avatar_url" :alt="targetUser.username" size="sm" class="target-avatar" />
            <div>
              <span class="target-name">
                <DisplayName
                  v-if="targetUserId"
                  :user-id="targetUserId"
                  :fallback="targetUser.display_name || targetUser.username"
                />
                <DisplayName v-else :fallback="targetUser.display_name || targetUser.username" />
              </span>
              <span class="target-handle">@{{ targetUser.username }}</span>
            </div>
          </div>

          <!-- Proof: message preview -->
          <div v-if="reportType === 'message' && targetMessagePreview" class="proof-section">
            <label>{{ t('moderation.reportModal.reportedMessage') }}</label>
            <blockquote class="proof-quote">{{ targetMessagePreview }}</blockquote>
          </div>

          <!-- Proof: the sticker -->
          <div v-if="reportType === 'sticker' && targetSticker" class="proof-section" data-testid="report-sticker-proof">
            <label>{{ t('stickers.report.proof') }}</label>
            <img :src="targetSticker.url" :alt="targetSticker.description" class="proof-sticker" />
            <span class="proof-sticker-name">{{ targetSticker.name }}</span>
          </div>

          <!-- Proof: post preview -->
          <div v-if="reportType === 'post' && targetPostPreview" class="proof-section">
            <label>{{ t('moderation.reportModal.reportedPost') }}</label>
            <blockquote class="proof-quote">{{ targetPostPreview }}</blockquote>
          </div>

          <!-- Reason selection -->
          <div class="form-group">
            <label>{{ t('moderation.reportModal.whyReporting') }}</label>
            <div class="reason-options">
              <label
                v-for="reason in reportReasons"
                :key="reason.value"
                class="reason-option"
                :class="{ selected: selectedReason === reason.value }"
              >
                <input
                  type="radio"
                  :value="reason.value"
                  v-model="selectedReason"
                />
                <span>{{ reason.label }}</span>
              </label>
            </div>
          </div>

          <!-- Additional comment -->
          <div class="form-group">
            <label>{{ t('moderation.reportModal.additionalDetails') }}</label>
            <textarea
              v-model="comment"
              :placeholder="t('moderation.reportModal.detailsPlaceholder')"
              rows="3"
              maxlength="1000"
            ></textarea>
            <span class="char-count">{{ comment.length }}/1000</span>
          </div>

          <!-- Also to the moderators of the server hosting the message -->
          <label v-if="serverElsewhere" class="forward-option" data-testid="report-forward-server">
            <input type="checkbox" v-model="forwardToServer" />
            <span>
              {{ t('moderation.reportDialog.alsoToServer', { server: serverElsewhere.name, host: serverElsewhere.host }) }}
              <span class="forward-hint">{{ t('moderation.reportDialog.alsoToServerHint') }}</span>
            </span>
          </label>

          <!-- Forward to the remote instance -->
          <label v-if="accountForwardDomain" class="forward-option">
            <input type="checkbox" v-model="forward" />
            <span>
              {{ t('moderation.reportForward.label', { domain: accountForwardDomain }) }}
              <span class="forward-hint">{{ t('moderation.reportForward.hint') }}</span>
            </span>
          </label>

          <p v-if="errorMessage" class="report-error" role="alert">{{ errorMessage }}</p>
        </div>

        <div class="modal-footer">
          <button class="btn-cancel" @click="$emit('close')">{{ t('common.cancel') }}</button>
          <button
            class="btn-submit"
            @click="submitReport"
            :disabled="!selectedReason || isSubmitting"
          >
            {{ isSubmitting ? t('moderation.reportModal.submitting') : t('moderation.submit') }}
          </button>
        </div>

        <!-- Success state -->
        <div v-if="submitted" class="success-overlay">
          <div class="success-content">
            <span class="success-icon"><Icon name="check" :size="28" /></span>
            <h3>{{ t('moderation.reportModal.submitted') }}</h3>
            <p>{{ t('moderation.reportModal.thanks') }}</p>
            <div v-if="reportType === 'message' || reportType === 'post'" class="hide-prompt">
              <button class="btn-hide" @click="hideAndClose">
                {{ reportType === 'message' ? t('moderation.reportModal.hideMessage') : t('moderation.reportModal.hidePost') }}
              </button>
              <span class="hide-hint">{{ t('moderation.reportModal.hideHint') }}</span>
            </div>
            <button class="btn-done" @click="$emit('close')">{{ (reportType === 'message' || reportType === 'post') ? t('moderation.reportModal.keepVisible') : t('common.done') }}</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { reportService, REPORT_REASONS, type ReportReason } from '@/services/ReportService'
import { remoteDomainOf, serverHostedElsewhere } from '@/utils/reportModeration'
import Avatar from '@/components/common/Avatar.vue'
import Icon from '@/components/common/Icon.vue'
import DisplayName from '@/components/DisplayName.vue'
import { runtimeConfig } from '@/services/runtimeConfig'
import { usePortalTarget } from '@/composables/usePortalTarget'

const portalTarget = usePortalTarget()

interface Props {
  reportType: 'user' | 'post' | 'message' | 'server' | 'sticker'
  targetUserId?: string
  targetPostId?: string
  targetMessageId?: string
  targetServerId?: string
  targetMessagePreview?: string
  targetPostPreview?: string
  /** The sticker of a 'sticker' report. */
  targetSticker?: { id: string; name: string; description: string; url: string } | null
  targetUser?: {
    username: string
    display_name?: string
    avatar_url?: string
    domain?: string | null
    is_local?: boolean | null
  }
  /** Server of a reported channel message. */
  targetServer?: {
    name?: string | null
    is_local_server?: boolean | null
    federation_domain?: string | null
  } | null
}

const props = defineProps<Props>()
const { t } = useI18n()

const emit = defineEmits<{
  close: []
  hide: [type: 'message' | 'post', id: string]
}>()

const selectedReason = ref<ReportReason | ''>('')
const comment = ref('')
const forward = ref(false)
const forwardToServer = ref(true)
const isSubmitting = ref(false)
const submitted = ref(false)
const errorMessage = ref('')
const reportReasons = REPORT_REASONS

const instanceDomain = computed(() => runtimeConfig.domain as string)

const remoteDomain = computed(() =>
  remoteDomainOf(props.targetUser, instanceDomain.value))

// A message in a server hosted here also reaches its moderators (create_report scope_server_id).
const serverHereName = computed(() => {
  const server = props.targetServer
  if (props.reportType !== 'message' || !server || server.is_local_server === false) return null
  return server.name?.trim() || null
})

const serverElsewhere = computed(() =>
  props.reportType === 'message'
    ? serverHostedElsewhere(props.targetServer, instanceDomain.value)
    : null)

// The server's host reads the report through its Group; a second copy to the same instance is not sent.
const accountForwardDomain = computed(() =>
  remoteDomain.value && remoteDomain.value !== serverElsewhere.value?.host ? remoteDomain.value : null)

const submitReport = async () => {
  if (!selectedReason.value || isSubmitting.value) return

  isSubmitting.value = true
  errorMessage.value = ''
  try {
    const result = await reportService.createReport({
      reported_user_id: props.targetUserId,
      reported_post_id: props.targetPostId,
      reported_message_id: props.targetMessageId,
      reported_server_id: props.targetServerId,
      reported_sticker_id: props.reportType === 'sticker' ? props.targetSticker?.id : undefined,
      report_type: props.reportType,
      reason: selectedReason.value,
      comment: comment.value || undefined,
      forward: !!accountForwardDomain.value && forward.value,
      forward_to_server: !!serverElsewhere.value && forwardToServer.value,
      // The server stores this only when the message is encrypted.
      evidence_text: props.reportType === 'message' ? props.targetMessagePreview : undefined,
    })

    if (result.ok) {
      submitted.value = true
    } else {
      errorMessage.value = result.message
    }
  } finally {
    isSubmitting.value = false
  }
}

const hideAndClose = () => {
  const id = props.reportType === 'message' ? props.targetMessageId : props.targetPostId
  if (id) {
    emit('hide', props.reportType as 'message' | 'post', id)
  }
  emit('close')
}

const dialogRef = ref<HTMLElement | null>(null)
let returnFocusTo: HTMLElement | null = null

const onKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || event.isComposing) return
  event.stopPropagation()
  if (!isSubmitting.value) emit('close')
}

onMounted(() => {
  const active = document.activeElement
  if (active instanceof HTMLElement && active !== document.body) returnFocusTo = active
  document.addEventListener('keydown', onKeydown)
  dialogRef.value?.focus()
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  if (returnFocusTo?.isConnected) returnFocusTo.focus()
})
</script>

<style scoped>
.report-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10000;
  backdrop-filter: blur(4px);
}

.report-modal {
  position: relative;
  background: var(--background-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  width: calc(90 * var(--app-vw));
  max-width: 480px;
  max-height: calc(85 * var(--app-vh));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  outline: none;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 20px 24px;
  border-bottom: 1px solid var(--border-color);
}

.modal-header h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
  color: var(--text-primary);
}

.close-btn {
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 4px;
  border-radius: 4px;
}

.close-btn:hover {
  background: var(--background-modifier-hover);
}

.modal-body {
  flex: 1;
  overflow-y: auto;
  padding: 20px 24px;
}

.report-destination {
  margin: 0 0 16px;
  font-size: 14px;
  color: var(--text-secondary);
}

.target-info {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px;
  background: var(--background-secondary);
  border-radius: 8px;
  margin-bottom: 20px;
}

.target-avatar {
  flex-shrink: 0;
}

.target-name {
  display: block;
  font-weight: 600;
  color: var(--text-primary);
  font-size: 14px;
}

.target-handle {
  display: block;
  font-size: 13px;
  color: var(--text-secondary);
}

.proof-section {
  margin-bottom: 20px;
}

.proof-section label {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 8px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.proof-sticker {
  display: block;
  max-width: 120px;
  max-height: 120px;
  object-fit: contain;
}

.proof-sticker-name {
  font-size: 13px;
  color: var(--text-secondary);
}

.proof-quote {
  margin: 0;
  padding: 10px 14px;
  border-left: 3px solid var(--harmony-primary);
  background: var(--background-secondary);
  border-radius: 0 6px 6px 0;
  color: var(--text-primary);
  font-size: 14px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 120px;
  overflow-y: auto;
}

.form-group {
  margin-bottom: 20px;
}

.form-group label {
  display: block;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 10px;
}

.reason-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.reason-option {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px 10px 16px;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  cursor: pointer;
  font-size: 14px;
  color: var(--text-secondary);
  transition: all 0.15s;
}

.reason-option:hover {
  background: var(--background-modifier-hover);
}

.reason-option.selected {
  border-color: var(--harmony-primary);
  background: color-mix(in srgb, var(--harmony-primary) 10%, transparent);
  color: var(--text-primary);
}

.reason-option input[type="radio"] {
  flex-shrink: 0;
  margin: 0;
  width: 18px;
  height: 18px;
  accent-color: var(--harmony-primary);
  vertical-align: middle;
  margin-right: 8px;
}

.reason-option span {
  flex: 1;
  padding-right: 8px;
  vertical-align: middle;
}

textarea {
  width: 100%;
  padding: 10px 12px;
  background: var(--background-secondary);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  color: var(--text-primary);
  font-size: 14px;
  resize: vertical;
  font-family: inherit;
}

textarea:focus {
  outline: none;
  border-color: var(--harmony-primary);
}

.forward-option {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font-size: 14px;
  color: var(--text-primary);
  cursor: pointer;
  margin-bottom: 12px;
}

.forward-option input[type="checkbox"] {
  margin-top: 3px;
  accent-color: var(--harmony-primary);
}

.forward-hint {
  display: block;
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 2px;
}

.report-error {
  color: var(--text-danger);
  font-size: 13px;
  margin: 0;
}

.char-count {
  display: block;
  text-align: right;
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 4px;
}

.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  padding: 16px 24px;
  border-top: 1px solid var(--border-color);
}

.btn-cancel, .btn-submit, .btn-done {
  padding: 10px 20px;
  border-radius: 6px;
  font-weight: 600;
  cursor: pointer;
  font-size: 14px;
}

.btn-cancel {
  background: transparent;
  border: 1px solid var(--border-color);
  color: var(--text-secondary);
}

.btn-cancel:hover {
  background: var(--background-modifier-hover);
}

.btn-submit {
  background: var(--error-fill);
  border: none;
  color: var(--text-on-primary);
}

.btn-submit:hover:not(:disabled) {
  background: var(--error-fill-hover);
}

.btn-submit:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.success-overlay {
  position: absolute;
  inset: 0;
  background: var(--background-primary);
  display: flex;
  align-items: center;
  justify-content: center;
}

.success-content {
  text-align: center;
  padding: 40px;
}

.success-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 64px;
  height: 64px;
  background: var(--success);
  color: var(--text-on-primary);
  border-radius: 50%;
  margin-bottom: 16px;
}

.success-content h3 {
  margin: 0 0 8px;
  color: var(--text-primary);
  font-size: 20px;
}

.success-content p {
  color: var(--text-secondary);
  font-size: 14px;
  margin: 0 0 24px;
}

.hide-prompt {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  margin-bottom: 12px;
}

.btn-hide {
  padding: 10px 24px;
  border-radius: 6px;
  font-weight: 600;
  cursor: pointer;
  font-size: 14px;
  background: var(--error-fill);
  border: none;
  color: var(--text-on-primary);
}

.btn-hide:hover {
  background: var(--error-fill-hover);
}

.hide-hint {
  font-size: 12px;
  color: var(--text-muted);
}

.btn-done {
  background: var(--harmony-primary-fill);
  border: none;
  color: var(--text-on-primary);
}

.btn-done:hover {
  background: var(--harmony-primary-fill-hover);
}
</style>
