<template>
  <section class="sp-card" :aria-labelledby="`${uid}-title`" data-testid="signup-providers">
    <h3 :id="`${uid}-title`" class="sp-title">{{ t('adminSignupProviders.title') }}</h3>
    <p class="sp-hint">{{ t('adminSignupProviders.intro') }}</p>

    <p v-if="loadError" class="sp-error" role="alert">{{ loadError }}</p>
    <p v-else-if="loaded && !rows.length" class="sp-hint" data-testid="signup-providers-none">{{ t('adminSignupProviders.noneTab', { tab: t('admin.panel.tabs.config') }) }}</p>

    <form v-else-if="loaded" class="sp-form" novalidate @submit.prevent="save">
      <p v-if="switchOn" class="sp-note" role="status" data-testid="signup-providers-switch-on">
        {{ t('adminSignupProviders.switchOn') }}
      </p>

      <ul class="sp-list">
        <li
          v-for="row in rows"
          :key="row.id"
          class="sp-row"
          :data-testid="`signup-provider-${row.id}`"
        >
          <div class="sp-row-main">
            <label class="sp-name" :for="`${uid}-${row.id}-mode`">{{ row.name }}</label>
            <select
              :id="`${uid}-${row.id}-mode`"
              v-model="row.mode"
              class="sp-input sp-select"
              :aria-describedby="`${uid}-${row.id}-effect`"
              data-testid="signup-provider-mode"
            >
              <option value="follow">{{ t('adminSignupProviders.follow') }}</option>
              <option value="open">{{ t('adminSignupProviders.open', { provider: row.name }) }}</option>
              <option value="domains">{{ t('adminSignupProviders.domains') }}</option>
            </select>
          </div>
          <p
            :id="`${uid}-${row.id}-effect`"
            class="sp-hint"
            :class="{ 'sp-warn': row.mode === 'open' && row.public }"
            data-testid="signup-provider-effect"
          >
            {{ effect(row) }}
          </p>
          <template v-if="row.mode === 'domains'">
            <label class="sp-label" :for="`${uid}-${row.id}-domains`">
              {{ t('adminSignupProviders.domainsLabel', { provider: row.name }) }}
            </label>
            <textarea
              :id="`${uid}-${row.id}-domains`"
              v-model="row.domains"
              class="sp-input"
              rows="3"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              :aria-invalid="invalidRow === row.id ? 'true' : undefined"
              :aria-describedby="`${uid}-${row.id}-domains-hint`"
              data-testid="signup-provider-domain-list"
            />
            <span :id="`${uid}-${row.id}-domains-hint`" class="sp-hint">{{ t('adminSignupProviders.domainsHint') }}</span>
          </template>
        </li>
      </ul>

      <p class="sp-error" role="alert" data-testid="signup-providers-error">{{ formError }}</p>
      <div>
        <button type="submit" class="sp-btn" :disabled="saving || !changed" data-testid="signup-providers-save">
          {{ t('adminSignupProviders.save') }}
        </button>
      </div>
    </form>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { useToast } from 'vue-toastification'
import { useAuthStore } from '@/stores/auth'
import {
  loadSignupProviders,
  saveSignupProviders,
  type RegistrationPolicy,
  type SignupMode,
  type SignupProvider,
} from '@/services/SignupProvidersService'
import { parseBlockedDomains } from '@/utils/signupLimits'
import { debug } from '@/utils/debug'

interface Row {
  id: string
  name: string
  public: boolean
  mode: SignupMode
  /** One domain per line, as typed. */
  domains: string
}

const { t } = useI18n()
const toast = useToast()
const authStore = useAuthStore()
const uid = useId()

const saved = ref<SignupProvider[]>([])
const rows = ref<Row[]>([])
const switchOn = ref(false)
const registration = ref<RegistrationPolicy>(null)
const loaded = ref(false)
const loadError = ref('')
const formError = ref('')
const invalidRow = ref<string | null>(null)
const saving = ref(false)

function toRows(providers: SignupProvider[]): Row[] {
  return providers.map((p) => ({
    id: p.id,
    name: p.name,
    public: p.public,
    mode: p.signup.mode,
    domains: p.signup.domains.join('\n'),
  }))
}

/** What the row's choice does under the current registration policy; the domain list explains itself. */
function effect(row: Row): string {
  const provider = row.name
  if (row.mode === 'open') return t('adminSignupProviders.openHint', { provider })
  if (row.mode === 'domains') return ''
  if (registration.value === 'open') return t('adminSignupProviders.followOpenHint', { provider })
  if (registration.value === 'invite') return t('adminSignupProviders.followInviteHint', { provider })
  if (registration.value === 'closed') return t('adminSignupProviders.followClosedHint', { provider })
  return t('adminSignupProviders.followHint', { provider })
}

const changed = computed(() => JSON.stringify(rows.value) !== JSON.stringify(toRows(saved.value)))

async function save() {
  if (saving.value) return
  formError.value = ''
  invalidRow.value = null

  const next: SignupProvider[] = []
  for (const row of rows.value) {
    let domains: string[] = []
    if (row.mode === 'domains') {
      const parsed = parseBlockedDomains(row.domains)
      if (parsed.invalid !== null) {
        invalidRow.value = row.id
        formError.value = t('adminSignupProviders.invalidDomain', { domain: parsed.invalid })
        return
      }
      if (!parsed.domains.length) {
        invalidRow.value = row.id
        formError.value = t('adminSignupProviders.noDomains', { provider: row.name })
        return
      }
      domains = parsed.domains
    }
    next.push({ id: row.id, name: row.name, public: row.public, signup: { mode: row.mode, domains } })
  }

  saving.value = true
  try {
    await saveSignupProviders(next, authStore.session?.user?.id ?? '')
    saved.value = next
    rows.value = toRows(next)
    toast.success(t('adminSignupProviders.saved'))
  } catch (error) {
    debug.error('Saving sign-up through providers failed:', error)
    formError.value = t('adminSignupProviders.saveFailed')
  } finally {
    saving.value = false
  }
}

onMounted(async () => {
  try {
    const result = await loadSignupProviders()
    saved.value = result.providers
    rows.value = toRows(result.providers)
    switchOn.value = result.switchOn === true
    registration.value = result.registration
    loaded.value = true
  } catch (error) {
    debug.error('Loading sign-in providers failed:', error)
    loadError.value = t('adminSignupProviders.loadFailed')
  }
})
</script>

<style scoped>
.sp-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--background-secondary);
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md);
  min-width: 0;
}

.sp-title {
  margin: 0;
  font-size: var(--font-size-md, 1rem);
  font-weight: 600;
  color: var(--text-primary);
}

.sp-hint {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--text-muted);
  line-height: 1.4;
}

.sp-warn {
  color: var(--warning, var(--text-secondary));
}

.sp-note {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-left: 3px solid var(--warning, var(--harmony-primary));
  background: var(--background-tertiary);
  font-size: var(--font-size-sm);
  color: var(--text-primary);
}

.sp-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.sp-list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--border-primary);
  border-radius: var(--radius-md);
  background: var(--background-tertiary);
}

.sp-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  min-width: 0;
}

.sp-row + .sp-row {
  border-top: 1px solid var(--border-primary);
}

.sp-row-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-4);
}

.sp-name {
  flex: 0 0 140px;
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.sp-select {
  flex: 1 1 260px;
  max-width: 420px;
  cursor: pointer;
}

.sp-hint:empty {
  display: none;
}

.sp-label {
  margin: var(--space-1) 0 0;
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--text-secondary);
}

.sp-input {
  width: 100%;
  min-width: 0;
  background: var(--background-secondary);
  border: 1px solid var(--border-primary);
  border-radius: 4px;
  padding: 8px 10px;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  font-family: inherit;
  resize: vertical;
}

.sp-input:focus {
  outline: none;
  border-color: var(--harmony-primary);
}

.sp-input[aria-invalid='true'] {
  border-color: var(--danger);
}

.sp-error {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--danger);
}

.sp-error:empty {
  display: none;
}

.sp-btn {
  padding: 8px 16px;
  border: none;
  border-radius: 4px;
  background: var(--harmony-primary);
  color: var(--text-on-primary, #fff);
  font-size: var(--font-size-sm);
  font-weight: 600;
  cursor: pointer;
}

.sp-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
