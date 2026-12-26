/**
 * ComfyUI workflow → API prompt conversion.
 *
 * Formats:
 *  - API:  { "<id>": { class_type, inputs } }
 *  - UI:   { nodes, links, ... }
 *
 * Widget mapping strategy:
 *  1. Prefer builtin widget order tables for popular node types
 *  2. Else node.widgets[].name metadata when present
 *  3. Else map widgets_values to widget-backed inputs only when the full order is known
 * Leftover values are filled into unlinked inputs by type, then declaration order.
 */
export type ApiPrompt = Record<string, { class_type: string; inputs: Record<string, unknown> }>

interface UiNode {
  id: number | string
  type: string
  mode?: number
  inputs?: Array<{ name: string; link?: number | null; widget?: { name?: string }; type?: string }>
  outputs?: Array<{ links?: number[] | null; name?: string; type?: string }>
  widgets_values?: unknown[] | Record<string, unknown>
  widgets?: Array<{ name?: string }>
  properties?: Record<string, unknown>
}

interface UiWorkflow {
  nodes?: UiNode[]
  links?: Array<[number, number, number, number, number, string] | number[]>
  definitions?: unknown
}

/** Names that must not become own keys on the API inputs object. */
const UNSAFE_INPUT_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function setInputValue(inputs: Record<string, unknown>, name: string, value: unknown): void {
  if (!name || UNSAFE_INPUT_KEYS.has(name)) return
  Object.defineProperty(inputs, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  })
}

// ---------- unsupported workflow features ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SUBGRAPH_TYPE_RE = /^subgraph(?:node)?(?:[^a-z]|$)/i

export const SUBGRAPH_UNSUPPORTED_MESSAGE =
  'Subgraph workflows are not supported yet: this workflow uses definitions/subgraphs that cannot be converted to an API prompt'

function nonEmptyDefinitionValue(value: unknown): boolean {
  if (value == null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0
  return value !== ''
}

function graphHasUnsupportedSubgraph(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (seen.has(value)) return false
  seen.add(value)
  const graph = value as Record<string, unknown>
  const defs = graph.definitions
  if (defs != null) {
    if (Array.isArray(defs)) {
      if (defs.length > 0) return true
    } else if (typeof defs === 'object') {
      const defsObj = defs as Record<string, unknown>
      if (nonEmptyDefinitionValue(defsObj.subgraphs)) return true
      for (const [key, v] of Object.entries(defsObj)) {
        if (key === 'subgraphs') continue
        if (nonEmptyDefinitionValue(v)) return true
      }
    } else if (defs !== '') {
      return true
    }
  }
  if (Array.isArray(graph.nodes)) {
    for (const raw of graph.nodes) {
      if (!raw || typeof raw !== 'object') continue
      const node = raw as Record<string, unknown>
      const type = typeof node.type === 'string' ? node.type : ''
      if (type && (UUID_RE.test(type) || SUBGRAPH_TYPE_RE.test(type))) return true
      const props = node.properties
      if (props && typeof props === 'object' && !Array.isArray(props)) {
        const p = props as Record<string, unknown>
        if (nonEmptyDefinitionValue(p.subgraph) || nonEmptyDefinitionValue(p.subgraphId)) {
          return true
        }
      }
    }
  }
  if (!Array.isArray(graph.nodes)) {
    for (const key of ['workflow', 'prompt']) {
      if (graphHasUnsupportedSubgraph(graph[key], seen)) return true
    }
  }
  return false
}

/**
 * Detect workflows using ComfyUI subgraphs/graph definitions. These cannot be
 * flattened into a reliable API prompt yet, so callers must reject them with a
 * readable error instead of emitting a prompt with missing/wrong links.
 */
export function subgraphWorkflowError(value: unknown): string | null {
  return graphHasUnsupportedSubgraph(value) ? SUBGRAPH_UNSUPPORTED_MESSAGE : null
}

/** Node types that must never enter the API prompt. */
const NON_EXECUTABLE_TYPES = new Set([
  'Note',
  'Reroute',
  'PrimitiveNode',
  'Primitive',
  'Group',
  'MarkdownNote'
])

/** Widget names that exist only in the UI and must NOT be sent as API inputs. */
const UI_ONLY_WIDGETS = new Set([
  'control_after_generate',
  'upload',
  'choose file to upload',
  'image_upload',
  'audio_upload',
  'video_upload',
  'auto',
  'fixed',
  'increment',
  'decrement',
  'randomize'
])

/**
 * Common widget orders for built-in / popular nodes.
 * First N widgets_values map to these names in order.
 */
const WIDGET_ORDER: Record<string, string[]> = {
  KSampler: [
    'seed',
    'control_after_generate',
    'steps',
    'cfg',
    'sampler_name',
    'scheduler',
    'denoise'
  ],
  KSamplerAdvanced: [
    'add_noise',
    'noise_seed',
    'control_after_generate',
    'steps',
    'cfg',
    'sampler_name',
    'scheduler',
    'start_at_step',
    'end_at_step',
    'return_with_leftover_noise'
  ],
  CheckpointLoaderSimple: ['ckpt_name'],
  LoraLoader: ['lora_name', 'strength_model', 'strength_clip'],
  CLIPTextEncode: ['text'],
  EmptyLatentImage: ['width', 'height', 'batch_size'],
  EmptySD3LatentImage: ['width', 'height', 'batch_size'],
  LatentUpscale: ['upscale_method', 'width', 'height', 'crop', 'samples'],
  LatentUpscaleBy: ['upscale_method', 'scale_by', 'samples'],
  SaveImage: ['filename_prefix'],
  LoadImage: ['image', 'upload'],
  LoadAudio: ['audio', 'upload'],
  LoadVideo: [
    'video',
    'force_rate',
    'force_size',
    'custom_width',
    'custom_height',
    'frame_load_cap',
    'skip_first_frames',
    'select_every_nth'
  ],
  PreviewImage: [],
  ImageScale: ['upscale_method', 'width', 'height', 'crop', 'image'],
  ImageScaleBy: ['upscale_method', 'scale_by', 'image'],
  VAEDecode: ['samples', 'vae'],
  VAEEncode: ['pixels', 'vae'],
  ControlNetApplyAdvanced: [
    'strength',
    'start_percent',
    'end_percent',
    'positive',
    'negative',
    'control_net',
    'image',
    'vae'
  ],
  ConditioningCombine: ['conditioning_1', 'conditioning_2'],
  ConditioningConcat: ['conditioning_to', 'conditioning_from'],
  ConditioningSetArea: ['conditioning', 'width', 'height', 'x', 'y', 'strength'],
  ConditioningSetMask: ['conditioning', 'mask', 'set_cond_area', 'strength'],
  LatentComposite: ['samples_to', 'samples_from', 'x', 'y', 'resize_source'],
  LatentBlend: ['samples1', 'samples2', 'blend_factor'],
  SetLatentNoiseMask: ['samples', 'mask'],
  RepeatLatentBatch: ['amount', 'samples'],
  LatentFromBatch: ['batch_index', 'length', 'samples'],
  RebatchLatents: ['batch_size', 'samples'],
  ImageBatch: ['image1', 'image2'],
  ImagePadForOutpaint: ['left', 'top', 'right', 'bottom', 'feathering', 'image'],
  unCLIPCheckpointLoader: ['ckpt_name'],
  CheckpointLoader: ['config_name', 'ckpt_name'],
  UNETLoader: ['unet_name', 'weight_dtype'],
  CLIPLoader: ['clip_name', 'type'],
  DualCLIPLoader: ['clip_name1', 'clip_name2', 'type'],
  VAELoader: ['vae_name'],
  LoraLoaderModelOnly: ['lora_name', 'strength_model'],
  ModelSamplingDiscrete: ['sampling', 'zsnr'],
  ModelSamplingFlux: ['max_shift', 'base_shift', 'width', 'height'],
  FluxGuidance: ['guidance', 'conditioning'],
  FluxDisableRoPE: ['conditioning'],
  FluxApplyRoPE: ['conditioning', 'pos', 'grid', 'max_size'],
  CLIPVisionLoader: ['clip_name'],
  CLIPVisionEncode: ['crop', 'clip_vision', 'image'],
  StyleModelLoader: ['style_model_name'],
  StyleModelApply: ['style_model', 'conditioning'],
  unCLIPConditioning: ['strength', 'noise_augmentation', 'conditioning', 'clip_vision_output'],
  GLIGENLoader: ['gligen_name'],
  GLIGENTextBoxApply: [
    'position',
    'size',
    'conditioning',
    'clip',
    'gligen_textbox_model',
    'text',
    'strength'
  ],
  DiffusersLoader: ['unet_path', 'vae_path', 'weight_dtype'],
  DifferentialDiffusion: ['model', 'conditioning'],
  UNETLoaderGGUF: ['unet_name', 'weight_dtype'],
  ControlNetLoader: ['control_net_name'],
  UpscaleModelLoader: ['model_name'],
  LoadImageMask: ['image', 'channel'],
  SAMLoader: ['model_name', 'device_mode']
}

function isPrimitiveNodeType(type: string): boolean {
  return type === 'PrimitiveNode' || type === 'Primitive' || type.startsWith('Primitive')
}

function isNonExecutable(type: string): boolean {
  return (
    NON_EXECUTABLE_TYPES.has(type) ||
    type.startsWith('Note') ||
    type === 'Reroute' ||
    isPrimitiveNodeType(type)
  )
}

export function isApiPrompt(value: unknown): value is ApiPrompt {
  if (!value || typeof value !== 'object') return false
  const entries = Object.entries(value as Record<string, unknown>)
  if (!entries.length) return false
  return entries.every(([, v]) => {
    const n = v as { class_type?: string; inputs?: unknown }
    return typeof n?.class_type === 'string' && n.inputs && typeof n.inputs === 'object'
  })
}

export function isUiWorkflow(value: unknown): value is UiWorkflow {
  if (!value || typeof value !== 'object') return false
  const v = value as UiWorkflow
  return Array.isArray(v.nodes)
}

function widgetValueMatchesType(inputType: string | undefined, value: unknown): boolean {
  if (value == null) return true
  if (!inputType) return true
  const t = inputType.toUpperCase()
  if (typeof value === 'number')
    return t === 'INT' || t === 'FLOAT' || t === 'NUMBER' || t === 'SEED'
  if (typeof value === 'boolean') return t === 'BOOLEAN' || t === 'BOOL'
  if (typeof value === 'string') return t !== 'INT' && t !== 'FLOAT' && t !== 'BOOLEAN'
  return false
}

function isNamedWidgetMap(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function mapNamedWidgets(
  node: UiNode,
  values: Record<string, unknown>,
  linkedNames: Set<string>
): Record<string, unknown> {
  const inputs: Record<string, unknown> = {}
  const ordered: string[] = []
  const seen = new Set<string>()
  const addName = (name: string | undefined): void => {
    if (!name || seen.has(name)) return
    seen.add(name)
    ordered.push(name)
  }
  const knownOrder = WIDGET_ORDER[node.type]
  if (knownOrder && knownOrder.length) {
    for (const name of knownOrder) addName(name)
  } else if (Array.isArray(node.widgets)) {
    for (const w of node.widgets) addName(w?.name)
  }
  // Include explicit map keys not covered by the known order, deterministically.
  for (const key of Object.keys(values).sort()) addName(key)

  for (const name of ordered) {
    if (!Object.prototype.hasOwnProperty.call(values, name)) continue
    if (UNSAFE_INPUT_KEYS.has(name) || UI_ONLY_WIDGETS.has(name) || linkedNames.has(name)) continue
    const value = values[name]
    if (value === undefined) continue
    setInputValue(inputs, name, value)
  }
  return inputs
}

function mapWidgets(node: UiNode, linkedNames: Set<string>): Record<string, unknown> {
  const inputs: Record<string, unknown> = {}
  if (isNamedWidgetMap(node.widgets_values)) {
    return mapNamedWidgets(node, node.widgets_values, linkedNames)
  }
  const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
  if (!values.length) return inputs

  // Prefer a known full builtin order; else widgets metadata; else widget-backed
  // names only when they cover the complete widgets_values list (never partial).
  let widgetNames: string[] = []
  const knownOrder = WIDGET_ORDER[node.type]
  if (knownOrder && knownOrder.length) {
    widgetNames = knownOrder
  } else if (Array.isArray(node.widgets) && node.widgets.length) {
    widgetNames = node.widgets.map((w) => w?.name || '').filter(Boolean)
  } else {
    const widgetLike = (node.inputs || []).filter((i) => i.widget?.name)
    const names = widgetLike.map((w) => w.widget?.name || w.name)
    if (names.length && names.length === values.length) {
      widgetNames = names
    }
  }

  const used = new Set<number>()
  for (let i = 0; i < values.length; i++) {
    const name = widgetNames[i]
    if (!name) continue
    used.add(i)
    if (UI_ONLY_WIDGETS.has(name)) continue
    if (linkedNames.has(name)) continue
    setInputValue(inputs, name, values[i])
  }

  // Leftover values → unlinked inputs: type match first, then declaration order
  const leftovers: number[] = []
  for (let i = 0; i < values.length; i++) {
    if (!used.has(i)) leftovers.push(i)
  }
  if (leftovers.length) {
    const candidates = (node.inputs || []).filter(
      (inp) =>
        inp?.name &&
        !linkedNames.has(inp.name) &&
        !Object.prototype.hasOwnProperty.call(inputs, inp.name) &&
        !UI_ONLY_WIDGETS.has(inp.name)
    )
    const deferred: typeof candidates = []
    for (const inp of candidates) {
      const li = leftovers.findIndex((idx) => widgetValueMatchesType(inp.type, values[idx]))
      if (li >= 0) {
        setInputValue(inputs, inp.name, values[leftovers[li]])
        leftovers.splice(li, 1)
      } else {
        deferred.push(inp)
      }
    }
    for (const inp of deferred) {
      if (!leftovers.length) break
      setInputValue(inputs, inp.name, values[leftovers.shift()!])
    }
  }

  return inputs
}

function extractPrimitiveValue(node: UiNode): { found: boolean; value?: unknown } {
  const raw = node.widgets_values
  if (Array.isArray(raw)) {
    if (raw.length > 0) return { found: true, value: raw[0] }
  } else if (isNamedWidgetMap(raw)) {
    const obj = raw
    const preferred = [
      'value',
      'primitive',
      'text',
      'string',
      'number',
      'int',
      'float',
      'seed',
      'boolean'
    ]
    for (const key of preferred) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        return { found: true, value: obj[key] }
      }
    }
    if (Array.isArray(node.widgets)) {
      for (const w of node.widgets) {
        const name = w?.name
        if (name && Object.prototype.hasOwnProperty.call(obj, name)) {
          return { found: true, value: obj[name] }
        }
      }
    }
    const keys = Object.keys(obj)
      .filter((k) => !UNSAFE_INPUT_KEYS.has(k))
      .sort()
    const fallbackKey = keys.find((k) => !UI_ONLY_WIDGETS.has(k))
    if (fallbackKey) return { found: true, value: obj[fallbackKey] }
  }
  if (node.widgets_values === undefined && node.properties) {
    if (Object.prototype.hasOwnProperty.call(node.properties, 'value')) {
      return { found: true, value: node.properties.value }
    }
  }
  return { found: false }
}

interface LinkOrigin {
  id: string
  slot: number
  type?: string
}

type ResolvedOrigin =
  { kind: 'link'; nodeId: string; slot: number } | { kind: 'value'; value: unknown }

function normalizeTypeName(type: string | undefined): string {
  return String(type || '')
    .trim()
    .toUpperCase()
}

function typesCompatible(a: string | undefined, b: string | undefined): boolean {
  const na = normalizeTypeName(a)
  const nb = normalizeTypeName(b)
  if (!na || !nb) return false
  if (na === nb || na === '*' || nb === '*') return true
  const pa = na
    .split(/[,|]/)
    .map((s) => s.trim())
    .filter(Boolean)
  const pb = nb
    .split(/[,|]/)
    .map((s) => s.trim())
    .filter(Boolean)
  return pa.some((part) => pb.includes(part))
}

/**
 * Resolve a link origin through Reroute / bypassed / PrimitiveNode chains to
 * either the nearest executable source node+slot or a PrimitiveNode literal.
 *
 * Muted nodes (mode 2) are removed from the graph and must never act as a
 * bypass passthrough. Bypassed nodes (mode 4) reconnect by type when metadata
 * is available, falling back to same-index routing only when types are absent.
 */
function resolveLinkOrigin(
  originId: string,
  originSlot: number,
  nodesById: Map<string, UiNode>,
  links: Map<number, LinkOrigin>,
  seen = new Set<string>(),
  typeHint?: string
): ResolvedOrigin | null {
  const key = `${originId}:${originSlot}`
  if (seen.has(key)) return null
  seen.add(key)

  const node = nodesById.get(originId)
  if (!node) return null
  // Muted nodes are removed from execution — never pass links or values through.
  if (node.mode === 2) return null

  if (isPrimitiveNodeType(node.type)) {
    const primitive = extractPrimitiveValue(node)
    return primitive.found ? { kind: 'value', value: primitive.value } : null
  }

  if (!isNonExecutable(node.type) && node.mode !== 4) {
    return { kind: 'link', nodeId: originId, slot: originSlot }
  }

  // Reroute: single in, single out — follow its input link
  if (node.type === 'Reroute') {
    const inLink = node.inputs?.[0]?.link
    if (inLink != null) {
      const prev = links.get(Number(inLink))
      if (prev) {
        return resolveLinkOrigin(prev.id, prev.slot, nodesById, links, seen, prev.type || typeHint)
      }
    }
    return null
  }

  // Bypassed executable node: reconnect output to a matching input link.
  if (!isNonExecutable(node.type) && node.mode === 4) {
    const inputs = node.inputs || []
    if (!inputs.length) return null
    const follow = (inLink: number | null | undefined): ResolvedOrigin | null => {
      if (inLink == null) return null
      const prev = links.get(Number(inLink))
      if (!prev) return null
      return resolveLinkOrigin(prev.id, prev.slot, nodesById, links, seen, prev.type || typeHint)
    }
    const outInfo = Array.isArray(node.outputs) ? node.outputs[originSlot] : undefined
    const outputType = normalizeTypeName(outInfo?.type || typeHint)
    if (!outputType) {
      // No type metadata: preserve the legacy same-index (clamped) fallback.
      const idx = Math.min(originSlot, inputs.length - 1)
      return follow(inputs[idx]?.link)
    }
    const sameIndex = inputs[originSlot]
    if (sameIndex) {
      const sameLink = sameIndex.link != null ? links.get(Number(sameIndex.link)) : undefined
      const sameType = normalizeTypeName(sameIndex.type || sameLink?.type)
      if (!sameType || typesCompatible(sameType, outputType)) return follow(sameIndex.link)
    }
    for (const inp of inputs) {
      if (!inp || inp.link == null) continue
      const prev = links.get(Number(inp.link))
      if (!prev) continue
      const inputType = normalizeTypeName(inp.type || prev.type)
      if (inputType && typesCompatible(inputType, outputType)) return follow(inp.link)
    }
    return null
  }

  return null
}

export function uiWorkflowToApiPrompt(wf: UiWorkflow): ApiPrompt {
  const subErr = subgraphWorkflowError(wf)
  if (subErr) throw new Error(subErr)
  const prompt: ApiPrompt = {}

  const links = new Map<number, LinkOrigin>()
  for (const link of wf.links || []) {
    if (!Array.isArray(link) || link.length < 4) continue
    const [linkId, originId, originSlot] = link as Array<number | string>
    const rawType = link.length > 5 ? link[5] : undefined
    links.set(Number(linkId), {
      id: String(originId),
      slot: Number(originSlot || 0),
      type: typeof rawType === 'string' ? rawType : undefined
    })
  }

  const nodesById = new Map<string, UiNode>()
  for (const n of wf.nodes || []) {
    nodesById.set(String(n.id), n)
  }

  for (const node of wf.nodes || []) {
    if (isNonExecutable(node.type)) continue
    // mode 2 = muted / 4 = bypassed in ComfyUI
    if (node.mode === 2 || node.mode === 4) continue

    const nodeId = String(node.id)
    const linkedNames = new Set<string>()
    const inputs: Record<string, unknown> = {}

    for (const input of node.inputs || []) {
      if (input.link != null && links.has(Number(input.link))) {
        const origin = links.get(Number(input.link))!
        const resolved = resolveLinkOrigin(
          origin.id,
          origin.slot,
          nodesById,
          links,
          new Set(),
          origin.type
        )
        if (resolved) {
          if (resolved.kind === 'link') {
            setInputValue(inputs, input.name, [resolved.nodeId, resolved.slot])
          } else {
            setInputValue(inputs, input.name, resolved.value)
          }
          linkedNames.add(input.name)
        }
      }
    }

    const mapped = mapWidgets(node, linkedNames)
    for (const [name, value] of Object.entries(mapped)) {
      setInputValue(inputs, name, value)
    }

    prompt[nodeId] = {
      class_type: node.type,
      inputs
    }
  }

  return prompt
}

export function toApiPrompt(raw: unknown): ApiPrompt {
  const subErr = subgraphWorkflowError(raw)
  if (subErr) throw new Error(subErr)
  if (isApiPrompt(raw)) return raw
  if (isUiWorkflow(raw)) {
    if ((raw.nodes || []).length === 0) {
      throw new Error('UI workflow is empty: nodes[] must contain at least one node')
    }
    const api = uiWorkflowToApiPrompt(raw)
    if (!Object.keys(api).length) throw new Error('UI workflow has no executable nodes')
    return api
  }
  if (raw && typeof raw === 'object') {
    const wrapper = raw as { prompt?: unknown; workflow?: unknown }
    if (wrapper.prompt) return toApiPrompt(wrapper.prompt)
    if (wrapper.workflow) return toApiPrompt(wrapper.workflow)
  }
  throw new Error('Unrecognized workflow format (expect API prompt or UI nodes[] graph)')
}

export function applySeedToPrompt(prompt: ApiPrompt, seed: number): ApiPrompt {
  for (const node of Object.values(prompt)) {
    if (!node.inputs) continue
    if (typeof node.inputs.seed === 'number') node.inputs.seed = seed
    if (typeof node.inputs.noise_seed === 'number') node.inputs.noise_seed = seed
  }
  return prompt
}

/** Per-iteration seed variation for batch jobs. */
export function applySeedForIteration(
  prompt: ApiPrompt,
  baseSeed: number,
  iteration: number
): ApiPrompt {
  return applySeedToPrompt(prompt, (baseSeed + iteration) % 2 ** 32)
}

export interface PromptParamOverrides {
  width?: number
  height?: number
  steps?: number
  cfg?: number
}

const WIDTH_KEYS = new Set(['width'])
const HEIGHT_KEYS = new Set(['height'])
const STEPS_KEYS = new Set(['steps'])
const CFG_KEYS = new Set(['cfg'])

/**
 * Node types whose width/height/steps/cfg inputs are generation parameters.
 * Restricting overrides to this whitelist prevents the matrix from clobbering
 * same-named numeric inputs on non-generation nodes (e.g. ConditioningSetArea
 * width/height, LatentComposite x/y, ImageScale width/height).
 */
const PARAM_OVERRIDE_TYPES = new Set([
  // Samplers that own seed/steps/cfg
  'KSampler',
  'KSamplerAdvanced',
  'KSamplerX0Inpaint',
  'KSamplerTiled',
  'SamplerCustom',
  'SamplerCustomAdvanced',
  'SamplerEuler',
  'SamplerEulerAncestral',
  'SamplerEulerAncestralCFGpp',
  'SamplerEulerCFGpp',
  'SamplerDPMPP_2M',
  'SamplerDPMPP_2M_SDE',
  'SamplerDPMPP_2S_Ancestral',
  'SamplerDPMPP_SDE',
  'SamplerLCM',
  'SamplerUniPC',
  'SamplerLMS',
  'SamplerDDIM',
  'SamplerDDPM',
  // Flux / SD3 pipelines carry `steps` on the scheduler node, not the sampler.
  'BasicScheduler',
  'KSamplerSelect',
  // Latent canvases (width / height)
  'EmptyLatentImage',
  'EmptySD3LatentImage',
  'EmptyLatentVideo',
  'EmptyHunyuanLatentVideo',
  'EmptyMochiLatentImage',
  'EmptyCogVideoXLatentVideo',
  'EmptyLTXVLatentVideo',
  // Size-critical upscale node (width/height inputs; LatentUpscaleBy uses
  // scale_by and is intentionally NOT listed).
  'LatentUpscale'
])

/**
 * Apply batch parameter matrix overrides onto an API prompt.
 * Only touches inputs whose current value is a number — never invents fields.
 */
export function applyParamOverrides(prompt: ApiPrompt, o: PromptParamOverrides): ApiPrompt {
  for (const node of Object.values(prompt)) {
    if (!node.inputs) continue
    if (!PARAM_OVERRIDE_TYPES.has(node.class_type)) continue
    for (const [k, v] of Object.entries(node.inputs)) {
      if (typeof v !== 'number') continue
      const lk = k.toLowerCase()
      if (o.width != null && WIDTH_KEYS.has(lk)) node.inputs[k] = o.width
      else if (o.height != null && HEIGHT_KEYS.has(lk)) node.inputs[k] = o.height
      else if (o.steps != null && STEPS_KEYS.has(lk)) node.inputs[k] = o.steps
      else if (o.cfg != null && CFG_KEYS.has(lk)) node.inputs[k] = o.cfg
    }
  }
  return prompt
}

/** Full batch prompt transform: seed per iteration + optional size/step/cfg matrix. */
export function buildIterationPrompt(
  raw: unknown,
  opts: {
    iteration: number
    seedMode: 'random' | 'increment' | 'fixed'
    baseSeed?: number
    width?: number
    height?: number
    steps?: number
    cfg?: number
  }
): { prompt: ApiPrompt; seed: number } {
  let seed: number
  if (opts.seedMode === 'fixed') {
    seed = (opts.baseSeed ?? 0) % 2 ** 32
  } else if (opts.seedMode === 'increment') {
    seed = ((opts.baseSeed ?? Date.now()) + opts.iteration) % 2 ** 32
  } else {
    // random — Date.now mixed with iteration so parallel jobs diverge
    seed = (Date.now() + opts.iteration * 9973) % 2 ** 32
  }
  let prompt = toApiPrompt(raw)
  // Deep copy so repeated iterations (or two jobs sharing a graph) never
  // mutate the caller's node inputs in place.
  prompt = JSON.parse(JSON.stringify(prompt)) as ApiPrompt
  prompt = applySeedToPrompt(prompt, seed)
  prompt = applyParamOverrides(prompt, {
    width: opts.width,
    height: opts.height,
    steps: opts.steps,
    cfg: opts.cfg
  })
  return { prompt, seed }
}
