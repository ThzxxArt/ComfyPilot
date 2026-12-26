<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NFormItem, NInput, NInputNumber, NSelect, NSwitch, NTag, NText } from 'naive-ui'
import type { LaunchProfile } from '@shared/types'
import { formatArgv, parseArgv } from '@shared/argv'
import { ipc } from '@/composables/useIpc'
import {
  LAUNCH_ARG_ERROR_KEYS,
  launchArgWarningKey,
  recommendLaunchProfile,
  renderLaunchProfile,
  validateLaunchArgs,
  warnLaunchArgs
} from '@shared/launchArgs'

/**
 * Structured ComfyUI launch tuning editor.
 * 0.1.11: flattened — the editor is a plain form (sections, not collapsible
 * groups). Host views own the page title/tabs; there is no second same-named
 * collapse anymore. Warnings are version-aware when the host passes the
 * running instance's `onlineVersion` (renderer previously could not).
 */
const props = defineProps<{
  /** Instance whose cli_args.py supplies live flag suggestions. */
  instanceId?: string
  /** Live GPU facts (store.system.gpus) — enables the VRAM advisor. */
  gpus?: Array<{ vramTotal?: number }>
  /** Running instance version (onlineVersion) — tightens recent-flag warnings. */
  version?: string
  /** Original profile — drives the "N changed" indicator. */
  baseline?: LaunchProfile
}>()
const profile = defineModel<LaunchProfile>({ required: true })
/** Free-form arguments are edited with the shared argv parser (0.2.0). */
const extraArgs = defineModel<string[]>('extraArgs', { default: () => [] })
const extraText = ref(formatArgv(extraArgs.value))
const extraError = ref('')

watch(extraText, (text) => {
  const parsed = parseArgv(text)
  extraError.value = parsed.errors[0] || ''
  if (!parsed.errors.length) extraArgs.value = parsed.tokens
})
// External reset (instance switch / saved value) refreshes the text, but never
// while the user is mid-edit with an error.
watch(extraArgs, (args) => {
  const formatted = formatArgv(args || [])
  if (formatted !== extraText.value && !extraError.value) extraText.value = formatted
})
const { t } = useI18n()
const catalog = ref<string[]>([])
onMounted(async () => {
  try {
    catalog.value = await ipc('instance.launchArgCatalog', props.instanceId)
  } catch {
    catalog.value = []
  }
})

function addSuggestion(flag: string): void {
  const tokens = parseArgv(extraText.value).tokens
  if (tokens.some((tkn) => tkn === flag || tkn.startsWith(`${flag}=`))) return
  extraText.value = formatArgv([...tokens, flag])
}

const recommended = computed(() => recommendLaunchProfile(props.gpus))
const vramGbText = computed(() => {
  const bytes = Math.max(0, ...(props.gpus || []).map((g) => Number(g.vramTotal) || 0))
  return bytes > 0 ? String(Math.round(bytes / 1024 ** 3)) : ''
})

function applyRecommendation(): void {
  const rec = recommended.value
  if (!rec) return
  profile.value = { ...profile.value, ...rec }
}

const opt = (label: string, value: string): { label: string; value: string } => ({
  label: t(label),
  value
})

const vramOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optGpuOnly', 'gpu-only'),
  opt('launchArgs.optHighvram', 'highvram'),
  opt('launchArgs.optLowvram', 'lowvram'),
  opt('launchArgs.optNovram', 'novram'),
  opt('launchArgs.optCpu', 'cpu')
])
const cacheOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optCacheClassic', 'classic'),
  opt('launchArgs.optCacheLru', 'lru'),
  opt('launchArgs.optCacheNone', 'none'),
  opt('launchArgs.optCacheHighRam', 'high-ram')
])
const previewOptions = computed(() => [
  { label: t('launchArgs.optPreviewNone'), value: 'none' },
  opt('launchArgs.optPreviewAuto', 'auto'),
  opt('launchArgs.optPreviewLatent', 'latent2rgb'),
  opt('launchArgs.optPreviewTaesd', 'taesd')
])
const attentionOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optAttnSplit', 'split'),
  opt('launchArgs.optAttnQuad', 'quad'),
  opt('launchArgs.optAttnPytorch', 'pytorch'),
  opt('launchArgs.optAttnSage', 'sage'),
  opt('launchArgs.optAttnFlash', 'flash'),
  opt('launchArgs.optAttnCk', 'ck')
])
const upcastOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optUpcastForce', 'force'),
  opt('launchArgs.optUpcastDisable', 'disable')
])
const unetOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optUnetFp32', 'fp32'),
  opt('launchArgs.optUnetFp64', 'fp64'),
  opt('launchArgs.optUnetBf16', 'bf16'),
  opt('launchArgs.optUnetFp16', 'fp16'),
  opt('launchArgs.optUnetFp8e4', 'fp8_e4m3fn'),
  opt('launchArgs.optUnetFp8e5', 'fp8_e5m2'),
  opt('launchArgs.optUnetFp8e8', 'fp8_e8m0fnu')
])
const vaeOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optVaeFp16', 'fp16'),
  opt('launchArgs.optVaeFp32', 'fp32'),
  opt('launchArgs.optVaeBf16', 'bf16')
])
const textEncOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optTeFp8e4', 'fp8_e4m3fn'),
  opt('launchArgs.optTeFp8e5', 'fp8_e5m2'),
  opt('launchArgs.optTeFp16', 'fp16'),
  opt('launchArgs.optTeFp32', 'fp32'),
  opt('launchArgs.optTeBf16', 'bf16')
])
const asyncOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optAsyncOn', 'on'),
  opt('launchArgs.optAsyncOff', 'off')
])
const tritonOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optTritonOn', 'on'),
  opt('launchArgs.optTritonOff', 'off')
])
const assetsOptions = computed(() => [
  { label: t('launchArgs.optDefault'), value: 'default' },
  opt('launchArgs.optAssetsOn', 'on'),
  opt('launchArgs.optAssetsOff', 'off')
])

/** profile.assets is boolean|undefined; the select uses tri-state strings. */
const assetsChoice = computed<'default' | 'on' | 'off'>({
  get: () =>
    profile.value.assets === true ? 'on' : profile.value.assets === false ? 'off' : 'default',
  set: (v) => {
    profile.value = {
      ...profile.value,
      assets: v === 'default' ? undefined : v === 'on'
    }
  }
})

const fullArgs = computed(() => [...renderLaunchProfile(profile.value), ...(extraArgs.value || [])])
const errors = computed(() => validateLaunchArgs(fullArgs.value))
const warnings = computed(() =>
  warnLaunchArgs(fullArgs.value, { version: props.version || undefined })
)

/** How many fields differ from the host-provided baseline (0.1.11). */
const changedCount = computed(() => {
  const base = (props.baseline || {}) as Record<string, unknown>
  const cur = (profile.value || {}) as Record<string, unknown>
  const keys = new Set([...Object.keys(base), ...Object.keys(cur)])
  let n = 0
  const norm = (v: unknown): unknown => (v === 'default' || v === '' || v === null ? undefined : v)
  for (const k of keys) {
    const a = norm(base[k])
    const b = norm(cur[k])
    if (a === undefined && b === undefined) continue
    if (a !== b) n += 1
  }
  return n
})

function warningText(w: { code: string; flag: string }): string {
  return t(launchArgWarningKey(w.code), { flag: w.flag })
}

function errorText(e: { code: string; flag?: string }): string {
  if (e.code === 'invalid-number') return t('launchArgs.errInvalidNumber', { flag: e.flag || '' })
  return t(LAUNCH_ARG_ERROR_KEYS[e.code] || 'launchArgs.errGeneric', { flag: e.flag || '' })
}
</script>

<template>
  <div class="profile-editor">
    <NText depth="3" class="pe-note">{{ t('launchArgs.intro') }}</NText>
    <div v-if="props.gpus?.length || (props.baseline && changedCount > 0)" class="pe-toolbar">
      <div v-if="props.gpus?.length" class="pe-recommend">
        <NButton size="tiny" secondary :disabled="!recommended" @click="applyRecommendation">
          {{ t('launchArgs.recommend') }}
        </NButton>
        <NText depth="3" class="pe-hint">
          {{
            recommended
              ? t('launchArgs.recommendApply', { gb: vramGbText })
              : t('launchArgs.recommendNone', { gb: vramGbText })
          }}
        </NText>
      </div>
      <NTag v-if="props.baseline && changedCount > 0" size="tiny" type="warning" round>
        {{ t('launchArgs.changedCount', { n: changedCount }) }}
      </NTag>
    </div>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gVram') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fVram')" class="pe-field">
          <NSelect v-model:value="profile.vram" :options="vramOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fReserveVram')" class="pe-field">
          <NInputNumber
            v-model:value="profile.reserveVram"
            :min="0"
            :max="1024"
            :step="0.5"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fVramHeadroom')" class="pe-field">
          <NInputNumber
            v-model:value="profile.vramHeadroom"
            :min="0"
            :max="1024"
            :step="0.5"
            clearable
          />
        </NFormItem>
      </div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fFastDisk')" class="pe-field">
          <NSwitch v-model:value="profile.fastDisk" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDisableSmartMemory')" class="pe-field">
          <NSwitch v-model:value="profile.disableSmartMemory" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDisableCudaGraphs')" class="pe-field">
          <NSwitch v-model:value="profile.disableCudaGraphs" />
        </NFormItem>
      </div>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.vramNote') }}</NText>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gPreview') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fPreview')" class="pe-field">
          <NSelect v-model:value="profile.previewMethod" :options="previewOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fPreviewSize')" class="pe-field">
          <NInputNumber v-model:value="profile.previewSize" :min="16" :max="8192" clearable />
        </NFormItem>
      </div>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.previewNote') }}</NText>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gCache') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fCache')" class="pe-field">
          <NSelect v-model:value="profile.cache" :options="cacheOptions" />
        </NFormItem>
        <NFormItem
          v-if="profile.cache === 'lru'"
          :label="t('launchArgs.fCacheLru')"
          class="pe-field"
        >
          <NInputNumber v-model:value="profile.cacheLru" :min="1" :max="100000" clearable />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fCacheRam')" class="pe-field">
          <NInputNumber v-model:value="profile.cacheRam" :min="0" :max="4096" clearable />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fCacheRamInactive')" class="pe-field">
          <NInputNumber
            v-model:value="profile.cacheRamInactive"
            :min="0"
            :max="4096"
            :disabled="profile.cacheRam == null"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fMaxConcurrent')" class="pe-field">
          <NInputNumber
            v-model:value="profile.maxConcurrentWorkflows"
            :min="1"
            :max="100000"
            :precision="0"
            clearable
          />
        </NFormItem>
      </div>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.cacheRamNote') }}</NText>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gAttention') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fAttention')" class="pe-field">
          <NSelect v-model:value="profile.attention" :options="attentionOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fUpcast')" class="pe-field">
          <NSelect v-model:value="profile.attentionUpcast" :options="upcastOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDisableXformers')" class="pe-field">
          <NSwitch v-model:value="profile.disableXformers" />
        </NFormItem>
      </div>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gPrecision') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fUnet')" class="pe-field">
          <NSelect v-model:value="profile.unetPrecision" :options="unetOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fVae')" class="pe-field">
          <NSelect v-model:value="profile.vaePrecision" :options="vaeOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fTextEnc')" class="pe-field">
          <NSelect v-model:value="profile.textEncoderPrecision" :options="textEncOptions" />
        </NFormItem>
      </div>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gIo') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fAsyncOffload')" class="pe-field">
          <NSelect v-model:value="profile.asyncOffload" :options="asyncOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDisablePinnedMemory')" class="pe-field">
          <NSwitch v-model:value="profile.disablePinnedMemory" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fMmapTorchFiles')" class="pe-field">
          <NSwitch v-model:value="profile.mmapTorchFiles" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fTriton')" class="pe-field">
          <NSelect v-model:value="profile.tritonBackend" :options="tritonOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fNvmlPressure')" class="pe-field">
          <NSwitch v-model:value="profile.disableNvmlPressure" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDisableDynamicVram')" class="pe-field">
          <NSwitch v-model:value="profile.disableDynamicVram" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDisableFastDisk')" class="pe-field">
          <NSwitch v-model:value="profile.disableFastDisk" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDisableComfyCompiler')" class="pe-field">
          <NSwitch v-model:value="profile.disableComfyCompiler" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fForceNonBlocking')" class="pe-field">
          <NSwitch v-model:value="profile.forceNonBlocking" />
        </NFormItem>
      </div>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gBase') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fBaseDirectory')" class="pe-field">
          <NInput
            v-model:value="profile.baseDirectory"
            :placeholder="t('launchArgs.baseDirPlaceholder')"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fUserDirectory')" class="pe-field">
          <NInput
            v-model:value="profile.userDirectory"
            :placeholder="t('launchArgs.baseDirPlaceholder')"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fModelsDirectory')" class="pe-field">
          <NInput
            v-model:value="profile.modelsDirectory"
            :placeholder="t('launchArgs.baseDirPlaceholder')"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fDefaultDevice')" class="pe-field">
          <NInputNumber v-model:value="profile.defaultDevice" :min="0" :max="31" clearable />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fCudaDevice')" class="pe-field">
          <NInput v-model:value="profile.cudaDevice" placeholder="all / 0,1" clearable />
        </NFormItem>
      </div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fOutputDirectory')" class="pe-field">
          <NInput
            v-model:value="profile.outputDirectory"
            :placeholder="t('launchArgs.baseDirPlaceholder')"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fInputDirectory')" class="pe-field">
          <NInput
            v-model:value="profile.inputDirectory"
            :placeholder="t('launchArgs.baseDirPlaceholder')"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fTempDirectory')" class="pe-field">
          <NInput
            v-model:value="profile.tempDirectory"
            :placeholder="t('launchArgs.baseDirPlaceholder')"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fPreviewsDirectory')" class="pe-field">
          <NInput
            v-model:value="profile.previewsDirectory"
            :placeholder="t('launchArgs.baseDirPlaceholder')"
            clearable
          />
        </NFormItem>
      </div>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.baseDirNote') }}</NText>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.storageDirNote') }}</NText>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gNetwork') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fCors')" class="pe-field">
          <NInput
            v-model:value="profile.corsHeader"
            :placeholder="t('launchArgs.fCorsPlaceholder')"
            clearable
          />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fMaxUpload')" class="pe-field">
          <NInputNumber v-model:value="profile.maxUploadSize" :min="0.1" :max="1000000" clearable />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fMultiUser')" class="pe-field">
          <NSwitch v-model:value="profile.multiUser" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fOffline')" class="pe-field">
          <NSwitch v-model:value="profile.offline" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fAssets')" class="pe-field">
          <NSelect v-model:value="assetsChoice" :options="assetsOptions" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fAssetHashing')" class="pe-field">
          <NSwitch v-model:value="profile.assetHashing" />
        </NFormItem>
      </div>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.assetsNote') }}</NText>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gMisc') }}</div>
      <div class="pe-row">
        <NFormItem :label="t('launchArgs.fDisableAutoLaunch')" class="pe-field">
          <NSwitch v-model:value="profile.disableAutoLaunch" />
        </NFormItem>
        <NFormItem :label="t('launchArgs.fVerbose')" class="pe-field">
          <NSwitch v-model:value="profile.verbose" />
        </NFormItem>
      </div>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.autoLaunchNote') }}</NText>
    </section>

    <section class="pe-section">
      <div class="pe-section-title">{{ t('launchArgs.gCustom') }}</div>
      <NFormItem
        :label="t('instance.extraArgs')"
        :validation-status="extraError ? 'error' : undefined"
        :feedback="extraError || t('instance.extraArgsHint')"
      >
        <NInput
          v-model:value="extraText"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 5 }"
          :placeholder="t('instance.extraArgsPlaceholder')"
        />
      </NFormItem>
      <NText depth="3" class="pe-hint">{{ t('launchArgs.customHint') }}</NText>
      <div v-if="catalog.length" class="pe-suggest">
        <span class="pe-hint">{{ t('launchArgs.suggestions') }}</span>
        <NTag
          v-for="flag in catalog.slice(0, 16)"
          :key="flag"
          size="tiny"
          round
          class="pe-suggest-tag"
          @click="addSuggestion(flag)"
        >
          {{ flag }}
        </NTag>
      </div>
    </section>

    <div class="pe-result">
      <div class="pe-result-title">
        {{ t('launchArgs.resultPreview') }}
        <NTag v-if="errors.length" size="tiny" type="error" round>
          {{ t('launchArgs.conflictCount', { n: errors.length }) }}
        </NTag>
      </div>
      <code class="pe-result-args mono">
        {{ fullArgs.length ? fullArgs.join(' ') : t('launchArgs.noExtraArgs') }}
      </code>
      <div v-if="errors.length" class="pe-errors">
        <div v-for="(e, i) in errors" :key="i" class="pe-error">• {{ errorText(e) }}</div>
      </div>
      <div v-if="warnings.length" class="pe-warns">
        <div v-for="(w, i) in warnings" :key="i" class="pe-warn">• {{ warningText(w) }}</div>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
@use '@/styles/variables.scss' as *;

.profile-editor {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pe-note,
.pe-hint {
  font-size: 12px;
  display: block;
  line-height: 1.6;
}

.pe-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}

.pe-recommend {
  display: flex;
  align-items: center;
  gap: 10px;
}

.pe-recommend .pe-hint {
  margin-bottom: 0;
}

/* Flat sections (0.1.11) — no collapsed groups, no nested same-name header. */
.pe-section {
  padding: 10px 0 12px;
  border-bottom: 1px dashed $color-border;

  &:last-of-type {
    border-bottom: none;
  }
}

.pe-section-title {
  font-size: 13px;
  font-weight: 700;
  color: $color-text;
  margin-bottom: 8px;
}

.pe-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.pe-field {
  min-width: 210px;
  flex: 1;
}

.pe-result {
  border: 1px solid $color-border;
  border-radius: 12px;
  padding: 10px 12px;
  background: $color-bg-soft;
  margin-top: 4px;
}

.pe-result-title {
  font-size: 12.5px;
  font-weight: 600;
  color: $color-text-secondary;
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.pe-result-args {
  display: block;
  font-size: 11.5px;
  color: $color-text-secondary;
  word-break: break-all;
  white-space: pre-wrap;
}

.pe-errors {
  margin-top: 6px;
}

.pe-error {
  font-size: 12px;
  color: $color-danger;
  line-height: 1.7;
}

.pe-warns {
  margin-top: 4px;
}

.pe-warn {
  font-size: 12px;
  color: $color-warning;
  line-height: 1.7;
}
.pe-suggest {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}
.pe-suggest-tag {
  cursor: pointer;
}
</style>
