import { EventEmitter } from 'events'
import { createHash } from 'crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  createWriteStream,
  createReadStream,
  openSync,
  readSync,
  closeSync,
  renameSync,
  symlinkSync,
  mkdirSync,
  readFileSync
} from 'fs'
import { join, extname, basename, dirname, parse, resolve } from 'path'
import { homedir } from 'os'
import { load } from 'js-yaml'
import type {
  DownloadTask,
  DuplicateGroup,
  ModelCategory,
  ModelReconcileFolder,
  ModelReconcileResult,
  ModelRecord,
  ModelScanProgress,
  StorageStats
} from '@shared/types'
import {
  listModels,
  deleteModel as dbDeleteModel,
  loadSettings,
  loadInstanceConfigs as loadInstanceConfigsSafe,
  upsertModel,
  upsertModels,
  updateModel,
  upsertDownloadTask,
  replaceDownloadTasks,
  listDownloadTasks
} from './db'
import { resolveEffectiveInstance } from '@shared/instanceLayout'
import { resolveReadTarget } from './target'
import {
  resolveInsideAnyRoot,
  assertSafeRelativeFilename,
  isSafeExternalUrl,
  isPathInside
} from './security'
import { normalizeForCompare } from './security'
import { pathCapabilities } from './pathCapability'
import { LruCache } from './lru'

const MODEL_EXT = new Set([
  '.safetensors',
  '.ckpt',
  '.pt',
  '.pt2',
  '.pth',
  '.sft',
  '.bin',
  '.gguf',
  '.onnx'
])

/** RFC 6266 filename, including `filename*=UTF-8''…`. */
export function filenameFromContentDisposition(header?: string | null): string | undefined {
  const raw = String(header || '')
  if (!raw) return undefined
  const star = raw.match(/filename\*\s*=\s*([^;]+)/i)
  if (star) {
    let value = star[1].trim().replace(/^["']|["']$/g, '')
    const parts = value.split("''")
    if (parts.length === 2) {
      try {
        value = decodeURIComponent(parts[1])
      } catch {
        value = parts[1]
      }
    }
    if (value) return basename(value)
  }
  const plain = raw.match(/filename\s*=\s*("([^"]*)"|([^;]+))/i)
  const value = (plain?.[2] || plain?.[3] || '').trim()
  return value ? basename(value) : undefined
}

interface CivitaiDownloadInfo {
  fileName?: string
  metadata?: Record<string, unknown>
}

/**
 * Resolve a real filename for Civitai's extensionless download endpoint.
 * Order: Content-Disposition → API files[].name → safe .safetensors fallback.
 */
async function resolveCivitaiDownloadInfo(
  downloadUrl: string,
  versionId: string
): Promise<CivitaiDownloadInfo> {
  const settings = loadSettings()
  const base = settings.civitaiEndpoint || 'https://civitai.com'
  let fileName: string | undefined
  let metadata: Record<string, unknown> | undefined
  try {
    const { proxyFetch } = await import('./proxy')
    const head = await proxyFetch(downloadUrl, {
      method: 'HEAD',
      timeoutMs: 8000,
      redirect: 'follow'
    } as never)
    if (head.ok) fileName = filenameFromContentDisposition(head.headers.get('content-disposition'))
  } catch {
    /* HEAD may be blocked by gated models — the API is the next source */
  }
  try {
    const { proxyFetch } = await import('./proxy')
    const res = await proxyFetch(`${base}/api/v1/model-versions/${versionId}`, {
      timeoutMs: 12000
    })
    if (res.ok) {
      const body = (await res.json()) as Record<string, unknown>
      const files = Array.isArray(body.files) ? (body.files as Array<Record<string, unknown>>) : []
      const primary = files.find((f) => f.primary === true) || files[0]
      const apiName = primary?.name ? basename(String(primary.name)) : undefined
      if (!fileName && apiName) fileName = apiName
      const model = (body.model || {}) as Record<string, unknown>
      const images = Array.isArray(body.images)
        ? (body.images as Array<Record<string, unknown>>)
        : []
      metadata = {
        versionId,
        modelId: model.id,
        modelName: model.name,
        versionName: body.name,
        baseModel: body.baseModel,
        trainedWords: Array.isArray(body.trainedWords) ? body.trainedWords : [],
        previewUrl: images[0]?.url,
        downloadUrl
      }
    }
  } catch {
    /* offline/private API — fall back to a safe extension */
  }
  if (!fileName) fileName = `civitai-model-${versionId}.safetensors`
  return { fileName, metadata }
}

/**
 * Directory → category. Mirrors ComfyUI's `folder_paths.py` registered types;
 * the legacy `clip` / `unet` folders map onto their canonical successors so a
 * rescan never produces duplicate alias categories.
 */
const CATEGORY_BY_DIR: Record<string, ModelCategory> = {
  checkpoints: 'checkpoints',
  diffusion_models: 'diffusion_models',
  unet: 'diffusion_models',
  loras: 'loras',
  vae: 'vae',
  clip: 'text_encoders',
  text_encoders: 'text_encoders',
  controlnet: 'controlnet',
  upscale_models: 'upscale_models',
  embeddings: 'embeddings',
  clip_vision: 'clip_vision',
  style_models: 'style_models',
  diffusers: 'diffusers',
  vae_approx: 'vae_approx',
  gligen: 'gligen',
  latent_upscale_models: 'latent_upscale_models',
  photomaker: 'photomaker',
  classifiers: 'classifiers',
  model_patches: 'model_patches',
  audio_encoders: 'audio_encoders',
  hypernetworks: 'hypernetworks',
  background_removal: 'background_removal',
  frame_interpolation: 'frame_interpolation',
  geometry_estimation: 'geometry_estimation',
  optical_flow: 'optical_flow',
  detection: 'detection'
}

export function categorize(path: string, hint?: ModelCategory): ModelCategory {
  // An explicit hint (scan-root basename or extra_model_paths key) beats any
  // path heuristics — it is the ground truth of what folder this is (0.1.11).
  if (hint) return hint
  const norm = path.replace(/\\/g, '/').toLowerCase()
  for (const [key, cat] of Object.entries(CATEGORY_BY_DIR)) {
    if (norm.includes(`/${key}/`)) return cat
  }
  return 'other'
}

/** Category implied by a scan root's basename (e.g. `D:/models/loras` → loras). */
export function categoryHintForRoot(root: string): ModelCategory | undefined {
  const base =
    String(root || '')
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop()
      ?.toLowerCase() || ''
  return CATEGORY_BY_DIR[base]
}

async function fetchJsonSafe(url: string, timeoutMs = 4000): Promise<unknown> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return (await res.json()) as unknown
  } catch {
    return null
  }
}

function inferArchitecture(name: string): string | undefined {
  const n = name.toLowerCase()
  if (n.includes('sdxl') || n.includes('xl-base')) return 'SDXL'
  if (n.includes('sd3') || n.includes('sd-3')) return 'SD3'
  if (n.includes('flux')) return 'Flux'
  if (n.includes('wan')) return 'Wan'
  if (n.includes('hunyuan') || n.includes('hyvideo')) return 'Hunyuan'
  if (n.includes('qwen')) return 'Qwen'
  if (n.includes('ltx')) return 'LTX'
  if (n.includes('sd15') || n.includes('sd-1') || n.includes('v1-5')) return 'SD1.5'
  return undefined
}

function detectSourceFromPath(path: string): ModelRecord['source'] {
  const p = path.toLowerCase()
  if (p.includes('civitai')) return 'civitai'
  if (p.includes('huggingface') || p.includes('hf_')) return 'huggingface'
  return 'local'
}

/**
 * extra_model_paths.yaml keys that map to a root folder. Mirrors ComfyUI's
 * registered folder types plus the upstream example's extra keys (27 keys,
 * including legacy `clip`/`unet` aliases and the non-model `custom_nodes` /
 * `datasets` entries — the latter only matter for display, not model scans).
 */
const EXTRA_PATH_KEYS = new Set([
  'checkpoints',
  'configs',
  'loras',
  'vae',
  'text_encoders',
  'diffusion_models',
  // Legacy folder names still accepted by ComfyUI (folder_paths.map_legacy).
  'clip',
  'unet',
  'clip_vision',
  'style_models',
  'embeddings',
  'diffusers',
  'vae_approx',
  'controlnet',
  'gligen',
  'upscale_models',
  'latent_upscale_models',
  'hypernetworks',
  'photomaker',
  'classifiers',
  'model_patches',
  'audio_encoders',
  'background_removal',
  'frame_interpolation',
  'geometry_estimation',
  'optical_flow',
  'detection',
  'custom_nodes',
  'datasets'
])

/** Keys that are NOT model roots — never fed into the model scanner. */
const NON_MODEL_PATH_KEYS = new Set(['custom_nodes', 'datasets'])

/**
 * Parse extra_model_paths.yaml and return all configured roots (including missing).
 * When `filePath` is not given, auto-discovers the yaml in every configured
 * instance's ComfyUI root (`<instance>/extra_model_paths.yaml`).
 * `modelOnly` skips custom_nodes/datasets — use it for scan roots so node-pack
 * internals (.pt/.pth shipped by extension packs) never pollute the library.
 */
export function parseExtraModelPaths(
  filePath?: string,
  includeMissing = true,
  opts?: { modelOnly?: boolean }
): string[] {
  return parseExtraModelPathsDetailed(filePath, includeMissing, opts).map((r) => r.path)
}

export interface ExtraModelPathRoot {
  path: string
  /** Category implied by the yaml key (checkpoints/loras/…) — scan hint (0.1.11). */
  categoryHint?: ModelCategory
}

/** Detailed form of parseExtraModelPaths — keeps the yaml-key category hint. */
export function parseExtraModelPathsDetailed(
  filePath?: string,
  includeMissing = true,
  opts?: { modelOnly?: boolean }
): ExtraModelPathRoot[] {
  const candidates: string[] = []
  if (filePath) {
    candidates.push(filePath)
  } else {
    // Auto-discover: every instance may ship its own extra_model_paths.yaml
    try {
      for (const inst of loadInstanceConfigsSafe()) {
        if (!inst.path) continue
        const yaml = join(inst.path, 'extra_model_paths.yaml')
        if (existsSync(yaml)) candidates.push(yaml)
      }
    } catch {
      /* db not ready — fall through */
    }
  }
  const roots: ExtraModelPathRoot[] = []
  for (const file of candidates) {
    if (!file || !existsSync(file)) continue
    try {
      const doc = load(readFileSyncSafe(file)) as Record<string, Record<string, unknown>> | null
      if (!doc) continue
      for (const section of Object.values(doc)) {
        if (!section || typeof section !== 'object') continue
        const validBase =
          typeof section.base_path === 'string' && section.base_path.trim()
            ? section.base_path.trim()
            : null
        const sectionBase = validBase || dirname(file)
        for (const [key, val] of Object.entries(section)) {
          if (key === 'base_path') {
            // Only a valid explicit base_path is a root; a malformed value must
            // not silently add the yaml's own directory to the scan.
            if (validBase) roots.push({ path: validBase })
            continue
          }
          if (!EXTRA_PATH_KEYS.has(key) || typeof val !== 'string') continue
          if (opts?.modelOnly && NON_MODEL_PATH_KEYS.has(key)) continue
          const hint = CATEGORY_BY_DIR[key.toLowerCase()]
          // Values may be YAML block scalars (`key: |`) — one path per line.
          for (const raw of val.split(/\r?\n/)) {
            const trimmed = raw.trim()
            if (!trimmed) continue
            const full = trimmed.match(/^[a-zA-Z]:[\\/]|^\//) ? trimmed : join(sectionBase, trimmed)
            if (includeMissing || existsSync(full)) roots.push({ path: full, categoryHint: hint })
          }
        }
      }
    } catch {
      /* ignore malformed yaml */
    }
  }
  // De-duplicate by normalized path, keeping the first (most specific) hint.
  const seen = new Set<string>()
  const out: ExtraModelPathRoot[] = []
  for (const r of roots) {
    const key = r.path.replace(/\\/g, '/')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}

function readFileSyncSafe(file: string): string {
  return readFileSync(file, 'utf-8')
}

/**
 * (path,size,mtime) → parsed header. Model scans re-walk the same checkpoints
 * constantly; unchanged files must not re-read their JSON header.
 */
const safetensorsMetaCache = new LruCache<
  string,
  { size: number; mtimeMs: number; meta: Record<string, unknown> | null }
>(4000)

/** Read safetensors header (first 8 bytes LE u64 + JSON). */
export function readSafetensorsMeta(filePath: string): Record<string, unknown> | null {
  let fd: number | null = null
  try {
    const st = statSync(filePath)
    const hit = safetensorsMetaCache.get(filePath)
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.meta
    fd = openSync(filePath, 'r')
    const headerLenBuf = Buffer.alloc(8)
    readSync(fd, headerLenBuf, 0, 8, 0)
    const headerLen = Number(headerLenBuf.readBigUInt64LE(0))
    if (headerLen <= 0 || headerLen > 100 * 1024 * 1024) {
      safetensorsMetaCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, meta: null })
      return null
    }
    const jsonBuf = Buffer.alloc(Math.min(headerLen, 8 * 1024 * 1024))
    readSync(fd, jsonBuf, 0, jsonBuf.length, 8)
    closeSync(fd)
    fd = null
    const json = JSON.parse(jsonBuf.toString('utf-8').replace(/\0+$/, ''))
    const meta = json.__metadata__ || {}
    const parsed = {
      tensors: Object.keys(json).filter((k) => k !== '__metadata__').length,
      ...meta
    }
    safetensorsMetaCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, meta: parsed })
    return parsed
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

/** realpathSync that degrades to null for a broken/inaccessible link. */
function realpathSafe(p: string): string | null {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

/**
 * Resolve a path to its real location, tolerating a not-yet-created tail.
 * Existing paths (including symlinks) are resolved with realpathSync; a
 * missing path resolves its nearest existing ancestor and re-appends the
 * remaining segments. Broken symlinks return null (fail closed).
 */
function resolveRealPathLoose(p: string): string | null {
  if (!p || p.includes('\0')) return null
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    /* may be missing or a broken symlink */
  }
  try {
    lstatSync(abs)
    // Something exists at the path but realpath failed: broken symlink.
    return null
  } catch {
    /* truly missing — walk up to the nearest existing ancestor */
  }
  let current = dirname(abs)
  const tail = [basename(abs)]
  for (let i = 0; i < 64; i++) {
    try {
      const real = realpathSync(current)
      return join(real, ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return null
      tail.push(basename(current))
      current = parent
    }
  }
  return null
}

/**
 * Roots a model record may legitimately live under. Never trust a record's
 * own `pathRoot` (it can be forged by a hand-edited/restored DB).
 */
export function trustedModelRoots(): string[] {
  const settings = loadSettings()
  let extra: string[] = []
  try {
    extra = parseExtraModelPaths(undefined, false, { modelOnly: true })
  } catch {
    /* malformed yaml / db not ready */
  }
  const instanceModels = loadInstanceConfigsSafe()
    .map((c) => (c.path ? resolveEffectiveInstance(c).dirs.models : ''))
    .filter(Boolean) as string[]
  return [
    // App-owned default download folder.
    join(homedir(), 'Downloads', 'ComfyPilot'),
    ...((settings.modelScanRoots || []) as string[]),
    ...instanceModels,
    ...extra,
    ...pathCapabilities.rootsFor('write')
  ].filter(Boolean) as string[]
}

/** Resolve target (or nearest existing ancestor) and require it under a real root. */
function realpathInsideRoots(target: string, roots: string[]): string | null {
  const realTarget = resolveRealPathLoose(target)
  if (!realTarget) return null
  for (const root of roots) {
    if (!root) continue
    const realRoot = resolveRealPathLoose(root)
    if (!realRoot) continue
    if (realTarget === realRoot || isPathInside(realTarget, realRoot)) return realTarget
  }
  return null
}

/**
 * Gate for destructive model file operations (remove/move/batchRename).
 * Requires a model extension and real-path containment inside trusted model
 * roots, rejecting symlinks that escape (or broken links).
 */
export function assertTrustedModelPath(filePath: string): string {
  const raw = String(filePath || '')
  if (!raw || raw.includes('\0')) throw new Error(`Blocked model path: ${raw}`)
  if (!MODEL_EXT.has(extname(raw).toLowerCase())) {
    throw new Error(`Blocked non-model file operation: ${raw}`)
  }
  const roots = trustedModelRoots()
  if (!resolveInsideAnyRoot(raw, roots)) {
    throw new Error(`Blocked model path outside trusted model roots: ${raw}`)
  }
  const real = realpathInsideRoots(raw, roots)
  if (!real) {
    throw new Error(`Blocked symlinked model path outside trusted model roots: ${raw}`)
  }
  return real
}

export class ModelService extends EventEmitter {
  private downloads = new Map<string, DownloadTask>()
  private abortControllers = new Map<string, AbortController>()
  /** Max concurrent downloads — protects disk/network; excess wait in 'queued'. */
  private static MAX_CONCURRENT = 3
  private runningCount = 0
  /** Survives Map deletion so a cancelled-while-queued task cannot start later. */
  private cancelledIds = new Set<string>()

  /**
   * 0.1.18 (WP7): the waiting queue is priority-ordered (higher first, FIFO
   * within the same priority) instead of a blind FIFO resolver array.
   */
  private pendingStarts: Array<{
    priority: number
    seq: number
    taskId: string
    resolve: () => void
  }> = []
  private pendingSeq = 0

  private async acquireSlot(priority = 0, taskId = ''): Promise<void> {
    if (this.runningCount < ModelService.MAX_CONCURRENT) {
      this.runningCount += 1
      return
    }
    // The slot is TRANSFERRED by releaseSlot when it resolves us — do not
    // increment here, or a second waiter could also start.
    await new Promise<void>((resolve) =>
      this.pendingStarts.push({ priority, seq: this.pendingSeq++, taskId, resolve })
    )
  }

  private releaseSlot(): void {
    if (this.pendingStarts.length) {
      let best = 0
      for (let i = 1; i < this.pendingStarts.length; i++) {
        const a = this.pendingStarts[i]
        const b = this.pendingStarts[best]
        if (a.priority > b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i
      }
      const [next] = this.pendingStarts.splice(best, 1)
      next.resolve()
      return
    }
    this.runningCount = Math.max(0, this.runningCount - 1)
  }

  /** Re-queue paused tasks after app restart (partial files are kept for Range resume). */
  resumeInterruptedOnBoot(): number {
    const persisted = listDownloadTasks()
    let n = 0
    for (const t of persisted) {
      if (t.status === 'paused' || (t.status === 'running' && !this.downloads.has(t.id))) {
        t.status = 'paused'
        this.downloads.set(t.id, t)
        n += 1
      }
    }
    return n
  }

  /** Allowed roots for user-supplied destDir (move/symlink/download). */
  private allowedDestRoots(): string[] {
    return trustedModelRoots()
  }

  private assertSafeDestDir(destDir: string): string {
    const roots = this.allowedDestRoots()
    const safe = resolveInsideAnyRoot(destDir, roots)
    if (!safe) throw new Error(`Blocked destination outside allowed model roots: ${destDir}`)
    const resolvedSafe = resolve(safe)
    const matchedRoot = roots
      .filter(Boolean)
      .map((r) => resolve(r))
      .find((r) => resolvedSafe === r || isPathInside(resolvedSafe, r))
    if (!matchedRoot) throw new Error(`Blocked destination outside allowed model roots: ${destDir}`)
    // Reject any symlink component below the trusted root — including an
    // existing destination symlink or a symlinked parent of a not-yet-created
    // child directory. The root itself may be a symlink (user-configured).
    let current = resolvedSafe
    while (current !== matchedRoot) {
      try {
        if (lstatSync(current).isSymbolicLink()) {
          throw new Error(`Blocked symlinked model destination: ${destDir}`)
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Blocked symlinked')) throw err
        /* component does not exist yet — keep walking up */
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    // Resolve the nearest existing ancestor's real path and require it inside
    // a real allowed root (catches symlinked parents escaping the root).
    if (!realpathInsideRoots(safe, roots)) {
      throw new Error(`Blocked symlinked model destination: ${destDir}`)
    }
    return safe
  }

  list(): ModelRecord[] {
    return listModels()
  }

  storageStats(): StorageStats[] {
    const map = new Map<string, StorageStats>()
    let total = { category: 'total' as const, count: 0, bytes: 0 }
    for (const m of listModels()) {
      const s = map.get(m.category) || { category: m.category, count: 0, bytes: 0 }
      s.count += 1
      s.bytes += m.size
      map.set(m.category, s)
      total.count += 1
      total.bytes += m.size
    }
    return [...map.values(), total]
  }

  private walk(dir: string, out: string[], depth = 0, rootReal?: string | null): void {
    if (depth > 10 || out.length > 50000) return
    const realRoot = rootReal ?? realpathSafe(dir)
    let entries: string[] = []
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (name.startsWith('.')) continue
      const full = join(dir, name)
      try {
        const link = lstatSync(full).isSymbolicLink()
        const st = statSync(full)
        if (st.isDirectory()) {
          // Following a directory link that escapes the scan root would index
          // files outside it (and a later delete could reach them). Links that
          // stay inside the configured root are legitimate (e.g. a shared
          // `checkpoints` folder) and are followed.
          if (link) {
            const real = realpathSafe(full)
            if (!realRoot || !real || !isPathInside(real, realRoot)) continue
          }
          this.walk(full, out, depth + 1, realRoot)
        } else if (MODEL_EXT.has(extname(name).toLowerCase())) {
          // File symlinks are a common "models live on another drive" setup;
          // unlinking the record removes the link, not the target.
          out.push(full)
        }
      } catch {
        /* skip */
      }
    }
  }

  /** 0.2.5 WP9: single-flight + 2s debounce for expensive hash scans. */
  private hashScans = new Map<string, Promise<ModelRecord[]>>()
  private lastHashScan = new Map<string, { at: number; result: ModelRecord[] }>()

  async scan(opts?: { roots?: string[]; hash?: boolean }): Promise<ModelRecord[]> {
    if (!opts?.hash) return this.scanCore(opts)
    const key = [...(opts.roots || [])].sort().join('|')
    const last = this.lastHashScan.get(key)
    if (last && Date.now() - last.at < 2000) return last.result
    const inflight = this.hashScans.get(key)
    if (inflight) return inflight
    const p = this.scanCore(opts)
      .then((result) => {
        this.lastHashScan.set(key, { at: Date.now(), result })
        return result
      })
      .finally(() => this.hashScans.delete(key))
    this.hashScans.set(key, p)
    return p
  }

  private async scanCore(opts?: { roots?: string[]; hash?: boolean }): Promise<ModelRecord[]> {
    const settings = loadSettings()
    // When the caller passes explicit roots, honour ONLY those — do not silently
    // widen the scan to every instance's models/ dir (that defeats scoping).
    // Every root carries an optional category hint derived from its basename or
    // extra_model_paths.yaml key (0.1.11).
    let allRoots: Array<{ root: string; hint?: ModelCategory }>
    if (opts?.roots?.length) {
      allRoots = [...new Set(opts.roots.filter(Boolean))].map((root) => ({
        root,
        hint: categoryHintForRoot(root)
      }))
    } else {
      const extraRoots = parseExtraModelPathsDetailed(undefined, false, {
        modelOnly: true
      }).filter((r) => existsSync(r.path))
      const roots: Array<{ root: string; hint?: ModelCategory }> = []
      for (const r of settings.modelScanRoots.filter(Boolean)) {
        roots.push({ root: r, hint: categoryHintForRoot(r) })
      }
      for (const r of extraRoots) roots.push({ root: r.path, hint: r.categoryHint })
      // Default behaviour: settings roots + the EFFECTIVE models dir of every instance.
      for (const c of loadInstanceConfigsSafe()) {
        if (c.path) roots.push({ root: resolveEffectiveInstance(c).dirs.models })
      }
      const seen = new Set<string>()
      allRoots = []
      for (const r of roots) {
        if (seen.has(r.root)) continue
        seen.add(r.root)
        allRoots.push(r)
      }
    }

    const files: string[] = []
    /** Category hint per file, resolved from its scan root (0.1.11). */
    const rootHintByFile = new Map<string, ModelCategory>()
    for (const { root, hint } of allRoots) {
      if (!existsSync(root)) continue
      const bucket: string[] = []
      this.walk(root, bucket)
      for (const f of bucket) rootHintByFile.set(f, hint ?? categorize(f))
      files.push(...bucket)
    }

    // Read the index ONCE and stage updates, then flush in a single
    // read-modify-write. The old per-file `upsertModel` rewrote the entire
    // models.jsonc once per discovered file — O(N²) on a real library (0.1.16).
    const existingByPath = new Map(listModels().map((m) => [m.path, m]))
    const updates: ModelRecord[] = []

    let scanned = 0
    for (const file of files) {
      scanned += 1
      // 0.1.18 (WP4): let timers/IPC run between files. A 705 GB library used
      // to block the main process for the whole synchronous walk.
      if (scanned % 25 === 0) await new Promise((resolve) => setImmediate(resolve))
      this.emit('progress', {
        scanned,
        total: files.length,
        currentPath: file,
        phase: 'walk'
      } satisfies ModelScanProgress)

      try {
        const st = statSync(file)
        const id = createHash('sha1').update(file).digest('hex').slice(0, 16)
        const category = rootHintByFile.get(file) ?? categorize(file)
        const existing = existingByPath.get(file)
        // 0.2.0: an in-place replacement (same path, new bytes) must not keep
        // the old SHA-256. The old code reused any stored hash forever.
        const unchanged =
          Boolean(existing) &&
          existing!.size === st.size &&
          Math.abs(Number(existing!.modifiedAt || 0) - st.mtimeMs) < 1
        let hash = unchanged ? existing?.hashSha256 : undefined
        if (opts?.hash && !hash) {
          this.emit('progress', {
            scanned,
            total: files.length,
            currentPath: file,
            phase: 'hash'
          } satisfies ModelScanProgress)
          hash = await sha256File(file)
        }

        let metadata = existing?.metadata || {}
        let architecture = existing?.architecture
        let baseModel = existing?.baseModel
        let trainedWords = existing?.trainedWords || []
        if (extname(file).toLowerCase() === '.safetensors') {
          this.emit('progress', {
            scanned,
            total: files.length,
            currentPath: file,
            phase: 'meta'
          } satisfies ModelScanProgress)
          const meta = readSafetensorsMeta(file)
          if (meta) {
            metadata = { ...metadata, ...meta }
            const ss =
              meta.ss_base_model ||
              (meta.modelspec as Record<string, unknown> | undefined)?.architecture
            if (typeof ss === 'string') {
              baseModel = ss
              architecture = architecture || inferArchitecture(ss)
            }
            if (typeof meta.ss_tag_frequency === 'string') {
              try {
                trainedWords = Object.keys(JSON.parse(meta.ss_tag_frequency)).slice(0, 20)
              } catch {
                /* ignore */
              }
            }
          }
        }

        architecture = architecture || inferArchitecture(basename(file))
        const rec: ModelRecord = {
          id: existing?.id || id,
          name: parse(file).name,
          fileName: basename(file),
          category,
          path: file,
          size: st.size,
          hashSha256: hash,
          modifiedAt: st.mtimeMs,
          architecture,
          source: existing?.source || detectSourceFromPath(file),
          thumbnail: existing?.thumbnail,
          tags: existing?.tags || [],
          metadata,
          baseModel,
          trainedWords,
          duplicateOf: existing?.duplicateOf,
          // 0.1.18: containment, not a lexical prefix — `D:/models/lora` used
          // to swallow `D:/models/lora-old`.
          pathRoot: allRoots.find((r) => isPathInside(file, r.root))?.root || dirname(file)
        }
        updates.push(rec)
      } catch {
        /* skip unreadable */
      }
    }
    upsertModels(updates)

    // 0.1.18 (WP3 / L11): prune rows whose file vanished or moved outside the
    // scanned roots. The index used to grow forever, polluting storage stats
    // and duplicate detection with ghost entries.
    const seen = new Set(files)
    // Only roots that are actually reachable may prove a row is gone: an
    // offline network share / unmounted drive must not delete its index rows.
    const scopedRoots = allRoots.map((r) => r.root).filter((root) => existsSync(root))
    const ghosts = listModels().filter((m) => {
      if (seen.has(m.path)) return false
      if (!scopedRoots.some((root) => isPathInside(m.path, root))) return false
      return !existsSync(m.path)
    })
    for (const ghost of ghosts) dbDeleteModel(ghost.id)

    // mark duplicates
    if (opts?.hash !== false) {
      this.markDuplicates()
    }

    this.emit('progress', {
      scanned: files.length,
      total: files.length,
      currentPath: '',
      phase: 'done'
    } satisfies ModelScanProgress)

    return this.list()
  }

  private markDuplicates(): void {
    const byHash = new Map<string, ModelRecord[]>()
    for (const m of listModels()) {
      if (!m.hashSha256) continue
      const arr = byHash.get(m.hashSha256) || []
      arr.push(m)
      byHash.set(m.hashSha256, arr)
    }
    for (const arr of byHash.values()) {
      if (arr.length < 2) {
        for (const m of arr) {
          if (m.duplicateOf) updateModel(m.id, { duplicateOf: '' })
        }
        continue
      }
      const primary = arr[0]
      for (let i = 1; i < arr.length; i++) {
        updateModel(arr[i].id, { duplicateOf: primary.path })
      }
    }
  }

  findDuplicates(): DuplicateGroup[] {
    const byHash = new Map<string, { files: string[]; size: number }>()
    for (const m of listModels()) {
      if (!m.hashSha256) continue
      const entry = byHash.get(m.hashSha256) || { files: [], size: m.size }
      entry.files.push(m.path)
      entry.size = m.size
      byHash.set(m.hashSha256, entry)
    }
    return [...byHash.entries()]
      .filter(([, v]) => v.files.length > 1)
      .map(([hash, v]) => ({ hash, size: v.size, files: v.files }))
  }

  async remove(id: string, deleteFile: boolean): Promise<boolean> {
    const models = listModels()
    const rec = models.find((m) => m.id === id)
    if (!rec) return false
    if (deleteFile) {
      // 0.2.7: never trust a DB/backup record's path for a destructive unlink.
      assertTrustedModelPath(rec.path)
      if (existsSync(rec.path)) unlinkSync(rec.path)
    }
    return dbDeleteModel(id)
  }

  async move(id: string, destDir: string): Promise<ModelRecord> {
    const rec = listModels().find((m) => m.id === id)
    if (!rec) throw new Error('Model not found')
    // 0.2.7: validate the source record before renaming/copying it.
    assertTrustedModelPath(rec.path)
    const safeDest = this.assertSafeDestDir(destDir)
    mkdirSync(safeDest, { recursive: true })
    // 0.2.5 WP10: never trust a DB `fileName` for a write target.
    const destPath = join(safeDest, assertSafeRelativeFilename(rec.fileName))
    if (existsSync(destPath) && destPath !== rec.path) {
      throw new Error(`Target already exists: ${destPath}`)
    }
    if (destPath === rec.path) return rec
    try {
      renameSync(rec.path, destPath)
    } catch (err) {
      // Cross-device: copy + unlink
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EXDEV') {
        const { copyFileSync, unlinkSync: ul } = await import('fs')
        copyFileSync(rec.path, destPath)
        ul(rec.path)
      } else {
        throw err
      }
    }
    dbDeleteModel(id)
    const next: ModelRecord = {
      ...rec,
      id: createHash('sha1').update(destPath).digest('hex').slice(0, 16),
      path: destPath,
      pathRoot: safeDest
    }
    upsertModel(next)
    return next
  }

  async symlink(id: string, destDir: string): Promise<ModelRecord> {
    const rec = listModels().find((m) => m.id === id)
    if (!rec) throw new Error('Model not found')
    const safeDest = this.assertSafeDestDir(destDir)
    mkdirSync(safeDest, { recursive: true })
    const destPath = join(safeDest, assertSafeRelativeFilename(rec.fileName))
    if (existsSync(destPath)) throw new Error(`Target already exists: ${destPath}`)
    symlinkSync(rec.path, destPath, 'file')
    const next: ModelRecord = {
      ...rec,
      id: createHash('sha1').update(destPath).digest('hex').slice(0, 16),
      path: destPath,
      pathRoot: safeDest,
      source: 'imported'
    }
    upsertModel(next)
    return next
  }

  async rename(id: string, newName: string): Promise<ModelRecord> {
    const rec = listModels().find((m) => m.id === id)
    if (!rec) throw new Error('Model not found')
    updateModel(id, { name: newName })
    return { ...rec, name: newName }
  }

  async tag(id: string, tags: string[]): Promise<ModelRecord> {
    const rec = listModels().find((m) => m.id === id)
    if (!rec) throw new Error('Model not found')
    updateModel(id, { tags })
    return { ...rec, tags }
  }

  listDownloads(): DownloadTask[] {
    return this.downloads.size ? [...this.downloads.values()] : listDownloadTasks()
  }

  /**
   * Drop finished (done/error/cancelled) tasks from the active list and the
   * persisted store so the download banner does not grow forever.
   * Returns how many tasks were removed.
   */
  clearFinishedDownloads(): number {
    const FINISHED = new Set(['done', 'error', 'cancelled'])
    let removed = 0
    for (const [id, t] of [...this.downloads]) {
      if (FINISHED.has(t.status)) {
        this.downloads.delete(id)
        removed += 1
      }
    }
    const persisted = listDownloadTasks()
    const keep = persisted.filter((t) => !FINISHED.has(t.status))
    if (keep.length !== persisted.length) {
      removed = Math.max(removed, persisted.length - keep.length)
      this.persistDownloadTasks(keep)
    }
    return removed
  }

  /** Replace the persisted downloads list (debounced in db.ts, 0.1.16). */
  private persistDownloadTasks(tasks: DownloadTask[]): void {
    replaceDownloadTasks(tasks)
  }

  /** Push a global toast for terminal download states (done / final error). */
  private notifyDownloadResult(task: DownloadTask): void {
    if (task.status !== 'done' && task.status !== 'error') return
    const ok = task.status === 'done'
    this.emit('notify', {
      type: ok ? 'success' : 'error',
      title: ok ? 'Download complete' : 'Download failed',
      titleKey: ok ? 'notify.downloadDone' : 'notify.downloadFailed',
      message: ok ? task.fileName : `${task.fileName}: ${task.error || 'unknown error'}`,
      params: { name: task.fileName }
    })
    // Auto-index: a finished download should appear in the model library
    // without requiring a manual scan.
    if (ok && task.destPath && existsSync(task.destPath)) {
      // 0.2.5 WP9: hash ONLY the new file's root, not the whole library, and
      // persist Civitai metadata/trigger words on the indexed row.
      const root = dirname(task.destPath)
      void this.scan({ hash: true, roots: [root] })
        .then(() => {
          const rec = listModels().find(
            (m) => normalizeForCompare(m.path) === normalizeForCompare(task.destPath)
          )
          if (!rec || !task.metadata) return
          const civitai = task.metadata.civitai as
            { trainedWords?: unknown; previewUrl?: unknown } | undefined
          const trainedWords = Array.isArray(civitai?.trainedWords)
            ? (civitai!.trainedWords as unknown[]).map(String)
            : rec.civitaiTrainedWords
          upsertModel({
            ...rec,
            metadata: { ...rec.metadata, ...task.metadata },
            civitaiTrainedWords: trainedWords,
            source: 'civitai'
          })
        })
        .catch(() => undefined)
    }
  }

  private detectDownloadSource(url: string): DownloadTask['source'] {
    if (url.includes('civitai.com')) return 'civitai'
    if (url.includes('huggingface.co') || url.includes('hf.co')) return 'huggingface'
    return 'direct'
  }

  async download(opts: {
    url: string
    destDir?: string
    fileName?: string
    expectedSha256?: string
    /** Explicit overwrite confirmation; without it an existing target is refused. */
    overwrite?: boolean
  }): Promise<DownloadTask> {
    // Protocol allowlist — blocks file:// ftp:// magnet: etc (aria2 supports those)
    if (!isSafeExternalUrl(opts.url)) {
      throw new Error(`Blocked download URL scheme: ${opts.url.slice(0, 40)}`)
    }
    const settings = loadSettings()
    const defaultDir = join(homedir(), 'Downloads', 'ComfyPilot')
    // Explicit destDir must be inside the allowlist — never silently relocate.
    // A missing destDir still falls back to the configured default.
    const destDir = opts.destDir ? this.assertSafeDestDir(opts.destDir) : defaultDir
    mkdirSync(destDir, { recursive: true })
    let url = opts.url

    // Optional HuggingFace endpoint mirror (Settings → hfEndpoint)
    if (settings.hfEndpoint) {
      try {
        const u = new URL(url)
        if (
          u.hostname === 'huggingface.co' ||
          u.hostname === 'hf.co' ||
          u.hostname === 'cdn-lfs.huggingface.co'
        ) {
          const mirror = settings.hfEndpoint.replace(/\/+$/, '')
          url = mirror + u.pathname + u.search
        }
      } catch {
        /* keep original url */
      }
    }

    // Civitai download API redirect helper
    if (url.includes('civitai.com') && !url.includes('/api/download')) {
      const idMatch = url.match(/models\/(\d+)/)
      const verMatch = url.match(/modelVersionId=(\d+)/)
      if (idMatch) {
        const ver = verMatch?.[1]
        url = `https://civitai.com/api/download/models/${ver || idMatch[1]}`
      }
    }

    let rawName = opts.fileName || basename(new URL(url).pathname) || `download-${Date.now()}`
    let civitaiMetadata: Record<string, unknown> | undefined
    // 0.2.5 WP9: Civitai's download endpoint has no filename in its path.
    // Content-Disposition → API files[].name → safe extension fallback.
    if (/civitai\.com\/api\/download\/models\/\d+/i.test(url)) {
      const versionId = url.match(/\/api\/download\/models\/(\d+)/)?.[1]
      if (versionId) {
        const info = await resolveCivitaiDownloadInfo(url, versionId)
        if (!opts.fileName && info.fileName) rawName = info.fileName
        civitaiMetadata = info.metadata
      }
    }
    const fileName = assertSafeRelativeFilename(rawName)
    // 0.2.5 WP10 / S1+S2: a model download may only create model files.
    // Executables/scripts (`.py`, `.exe`, `.bat`, `.sh`, `.desktop`, `.bashrc`)
    // and extensionless payloads are refused.
    const modelExt = extname(fileName).toLowerCase()
    if (!MODEL_EXT.has(modelExt)) {
      throw new Error(`Blocked non-model download extension: ${modelExt || '(none)'}`)
    }
    const destPath = join(destDir, fileName)
    const id = createHash('sha1')
      .update(url + destPath)
      .digest('hex')
      .slice(0, 12)
    // A fresh download() re-enables a previously cancelled id.
    this.cancelledIds.delete(id)
    const existing = this.downloads.get(id)
    if (existing && (existing.status === 'running' || existing.status === 'queued')) {
      throw new Error('Download already in progress')
    }
    const task: DownloadTask = {
      id,
      url,
      destPath,
      fileName,
      totalBytes: 0,
      receivedBytes: 0,
      status: 'queued',
      startedAt: Date.now(),
      source: this.detectDownloadSource(url),
      expectedSha256: opts.expectedSha256 ? String(opts.expectedSha256).toLowerCase() : undefined,
      metadata: civitaiMetadata ? { civitai: civitaiMetadata } : undefined
    }
    this.downloads.set(id, task)
    upsertDownloadTask(task)
    this.emit('download', { ...task })
    void this.scheduleDownload(task).catch((err) => {
      task.status = 'error'
      task.error = err instanceof Error ? err.message : String(err)
      task.finishedAt = Date.now()
      upsertDownloadTask(task)
      this.emit('download', { ...task })
      this.notifyDownloadResult(task)
    })
    return task
  }

  /**
   * SHA256 gate shared by native + aria2 paths.
   * Returns false and marks the task failed when verification does not pass.
   * On mismatch the corrupt file is deleted so retries cannot resume over it.
   */
  private async verifyDownload(task: DownloadTask, filePath = task.destPath): Promise<boolean> {
    const fail = (error: string): boolean => {
      task.status = 'error'
      task.error = error
      task.verified = 'failed'
      task.finishedAt = Date.now()
      try {
        unlinkSync(filePath)
      } catch {
        /* ignore */
      }
      return false
    }
    if (!existsSync(filePath)) return fail('Download file missing after transfer')
    const actualSize = statSync(filePath).size
    if (task.expectedSha256) {
      const actual = await sha256File(filePath)
      task.actualSha256 = actual
      if (actual.toLowerCase() !== String(task.expectedSha256).toLowerCase()) {
        return fail('SHA256 mismatch — file corrupted or tampered')
      }
      task.verified = 'sha256'
      return true
    }
    // Enforce a known total size before accepting an unhashed file.
    if (task.totalBytes > 0 && actualSize !== task.totalBytes) {
      return fail(`Download size mismatch: expected ${task.totalBytes} bytes, got ${actualSize}`)
    }
    // Companion checksum — ONLY trust bare-hash or `hash  filename` bodies from
    // hosts that publish them. An HTML error page containing some hex is NOT a checksum.
    try {
      const { session } = await import('electron')
      const sidecar = await session.defaultSession.fetch(`${task.url}.sha256`, {
        signal: AbortSignal.timeout(6000)
      })
      if (sidecar.ok) {
        const text = (await sidecar.text()).trim()
        // Strict: entire body must be `hash` or `hash  filename` (optional whitespace).
        const strict = text.match(/^([a-f0-9]{64})(?:\s+\S+)?$/i)
        if (strict) {
          const actual = await sha256File(filePath)
          task.actualSha256 = actual
          if (actual.toLowerCase() !== strict[1].toLowerCase()) {
            // Sidecar hash does not match the downloaded bytes — verification
            // FAILED. The partial is deleted so a retry cannot append to it.
            task.verified = 'failed'
            task.error = 'Companion .sha256 mismatch — partial removed'
            task.status = 'error'
            task.finishedAt = Date.now()
            try {
              unlinkSync(filePath)
            } catch {
              /* ignore */
            }
            return false
          }
          task.verified = 'sha256'
          return true
        }
      }
    } catch {
      /* no usable sidecar */
    }
    // Only claim length verification when a known total size was enforced.
    // DownloadTask.verified has no 'none' member; undefined means unverified.
    task.verified = task.totalBytes > 0 ? 'length' : undefined
    return true
  }

  /** Concurrency gate + bounded retry around runDownload. */
  private async scheduleDownload(task: DownloadTask, resume = false): Promise<void> {
    const stopped = (): boolean => task.status === 'paused' || task.status === 'cancelled'
    // A task paused/cancelled while queued must never start later.
    if (stopped()) return
    // Disk pre-check: refuse when free space is clearly too small for the file.
    if (task.totalBytes > 0 || task.source !== 'direct') {
      try {
        const { statfsSync } = await import('fs')
        const probe = existsSync(task.destPath) ? task.destPath : dirname(task.destPath)
        const st = statfsSync(probe)
        const free = Number(st.bsize) * Number(st.bavail)
        const need = task.totalBytes > 0 ? task.totalBytes * 1.05 : 2 * 1024 ** 3
        if (free < need) {
          throw new Error(
            `Insufficient disk space: ${Math.round(free / 1024 ** 3)}GB free, need ~${Math.round(need / 1024 ** 3)}GB`
          )
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Insufficient')) throw err
        /* statfs unavailable — proceed */
      }
    }
    await this.acquireSlot(Number(task.priority) || 0, task.id)
    if (stopped()) {
      // We may have been paused while waiting; hand the slot to the next task.
      this.releaseSlot()
      return
    }
    try {
      // Root-cause reliability: transient network failures should not force a
      // manual re-download. 3 attempts, exponential backoff, resume-aware.
      const maxAttempts = 3
      let lastErr: unknown
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await this.runDownload(task, resume || attempt > 1)
          if (task.status === 'done' || stopped()) {
            this.notifyDownloadResult(task)
            return
          }
          lastErr = new Error(task.error || 'download did not complete')
        } catch (err) {
          lastErr = err
          const msg = err instanceof Error ? err.message : String(err)
          if (
            /Insufficient disk|Blocked download|already exists|already in progress|already using/i.test(
              msg
            )
          ) {
            task.status = 'error'
            task.error = msg
            task.finishedAt = Date.now()
            upsertDownloadTask(task)
            this.emit('download', { ...task })
            // Deterministic failure — do NOT notify here; the outer
            // scheduleDownload().catch handler owns the single toast.
            throw err
          }
          if (stopped()) return
        }
        if (attempt < maxAttempts) {
          const backoff = 1000 * 2 ** (attempt - 1)
          task.status = 'queued'
          task.error = `retry ${attempt}/${maxAttempts - 1} after error`
          upsertDownloadTask(task)
          this.emit('download', { ...task })
          await new Promise((r) => setTimeout(r, backoff))
        }
      }
      if (task.status !== 'done' && !stopped()) {
        task.status = 'error'
        task.error = lastErr instanceof Error ? lastErr.message : String(lastErr)
        task.finishedAt = Date.now()
        upsertDownloadTask(task)
        this.emit('download', { ...task })
        this.notifyDownloadResult(task)
      }
    } finally {
      this.releaseSlot()
    }
  }

  private async runDownload(task: DownloadTask, resume = false, retryDepth = 0): Promise<void> {
    if (this.cancelledIds.has(task.id)) {
      throw new Error('Download cancelled')
    }
    if (task.status === 'paused' || task.status === 'cancelled') return
    if (this.abortControllers.has(task.id)) {
      throw new Error('Download already in progress')
    }
    // 0.1.18 (WP1): one active task per destination. Two tasks appending to the
    // same `.part` interleave bytes and still satisfy the length gate, so the
    // damage is a valid-looking but corrupt model file.
    const sameDest = [...this.downloads.values()].find(
      (t) =>
        t.id !== task.id &&
        t.destPath === task.destPath &&
        (t.status === 'running' || t.status === 'queued' || t.status === 'paused')
    )
    if (sameDest) {
      throw new Error(`Another download is already using ${task.fileName}`)
    }
    if (!resume && existsSync(task.destPath)) {
      throw new Error(`Target already exists: ${task.fileName}`)
    }
    // 0.2.5 WP9: write a `.part` sibling; only a verified transfer is renamed
    // to the final model path. A cancel can never leave a corrupt "model".
    const partPath = `${task.destPath}.part`
    // 0.2.4 left interrupted downloads at the FINAL path. Adopt that file as
    // the partial on an explicit resume instead of refusing or appending to a
    // finished model silently.
    if (resume && !existsSync(partPath) && existsSync(task.destPath)) {
      try {
        renameSync(task.destPath, partPath)
      } catch {
        /* if rename fails, the resume below starts from zero */
      }
    }
    const controller = new AbortController()
    this.abortControllers.set(task.id, controller)
    const releaseController = (): void => {
      // Only remove OUR controller: a recursive clean retry installs a new one.
      if (this.abortControllers.get(task.id) === controller) {
        this.abortControllers.delete(task.id)
      }
    }
    const isCancelled = (): boolean =>
      controller.signal.aborted || this.downloads.get(task.id)?.status === 'cancelled'
    const isCancelledStatus = (): boolean => task.status === 'cancelled'
    // Fresh attempt: clear stale terminal state from a previous failure/retry.
    task.error = undefined
    task.finishedAt = undefined
    task.verified = undefined
    task.actualSha256 = undefined
    task.speedBps = 0
    // Optional aria2 path (PLAN)
    const settings = loadSettings()
    if (settings.useAria2 && (settings.aria2Path || 'aria2c')) {
      try {
        const { aria2Service } = await import('./media')
        if (aria2Service.available()) {
          task.status = 'running'
          this.emit('download', { ...task })
          // aria2 -c continues partial downloads
          const res = await aria2Service.download(task.url, partPath, {
            resume,
            signal: controller.signal
          })
          if (isCancelled()) return
          task.status = res.ok ? 'done' : 'error'
          task.error = res.ok ? undefined : res.log.slice(0, 300)
          task.finishedAt = Date.now()
          if (res.ok && existsSync(partPath)) {
            task.receivedBytes = statSync(partPath).size
            task.totalBytes = task.receivedBytes
            if (resume) task.resumedFrom = Math.max(0, task.receivedBytes)
            // aria2 path must go through the SAME integrity gate as native.
            const verified = await this.verifyDownload(task, partPath)
            if (!verified) {
              upsertDownloadTask(task)
              this.emit('download', { ...task })
              return
            }
            if (isCancelled()) {
              if (isCancelledStatus()) {
                try {
                  if (existsSync(partPath)) unlinkSync(partPath)
                } catch {
                  /* ignore */
                }
              }
              return
            }
            renameSync(partPath, task.destPath)
            task.status = 'done'
            task.error = undefined
            task.finishedAt = Date.now()
            task.speedBps = 0
          }
          upsertDownloadTask(task)
          this.emit('download', { ...task })
          return
        }
      } catch {
        if (isCancelled()) return
        /* fall back to native */
      }
    }
    try {
      task.status = 'running'
      this.emit('download', { ...task })

      // Route through Electron session so the app proxy is honoured
      // (Node fetch ignores HTTP_PROXY; never mutate process.env).
      const { shouldBypass, buildBypassList } = await import('./proxy')
      const { session } = await import('electron')
      const psettings = loadSettings().proxy
      const useSessionProxy =
        psettings.enabled && !shouldBypass(task.url, buildBypassList(psettings))

      const headers: Record<string, string> = {}
      let startByte = 0
      if (resume && existsSync(partPath)) {
        startByte = statSync(partPath).size
        if (startByte > 0) {
          headers.Range = `bytes=${startByte}-`
          // 0.1.18 (WP1): ask the server to ignore the range when the file it
          // now serves differs from the one the partial bytes came from.
          const validator = task.etag || task.lastModified
          if (validator) headers['If-Range'] = validator
        }
      }

      const res = useSessionProxy
        ? ((await session.defaultSession.fetch(task.url, {
            method: 'GET',
            headers,
            signal: controller.signal
          } as never)) as unknown as Response)
        : await (
            await import('./proxy')
          ).proxyFetch(task.url, {
            headers,
            timeoutMs: 30 * 60 * 1000,
            signal: controller.signal
          })

      const retryClean = async (reason: string): Promise<void> => {
        try {
          await res.body?.cancel()
        } catch {
          /* ignore */
        }
        try {
          if (existsSync(partPath)) unlinkSync(partPath)
        } catch {
          /* ignore */
        }
        task.resumedFrom = undefined
        task.etag = undefined
        task.lastModified = undefined
        task.totalBytes = 0
        task.receivedBytes = 0
        task.verified = undefined
        task.error = undefined
        task.finishedAt = undefined
        task.actualSha256 = undefined
        releaseController()
        if (retryDepth >= 1) throw new Error(reason)
        return await this.runDownload(task, false, retryDepth + 1)
      }

      // 416 Range Not Satisfiable → file already fully downloaded — MUST verify.
      if (resume && res.status === 416 && existsSync(partPath)) {
        try {
          await res.body?.cancel()
        } catch {
          /* ignore */
        }
        const rangeHeader = res.headers.get('content-range') || ''
        const totalMatch =
          rangeHeader.match(/bytes\s+\*\/(\d+)/i) || rangeHeader.match(/bytes\s+\d+-\d+\/(\d+)/i)
        const headerTotal = totalMatch ? Number(totalMatch[1]) : 0
        const changedSource =
          headerTotal > 0 && task.totalBytes > 0 && headerTotal !== task.totalBytes
        const knownTotal = headerTotal > 0 ? headerTotal : task.totalBytes > 0 ? task.totalBytes : 0
        if (knownTotal > 0) task.totalBytes = knownTotal
        let proof = false
        if (task.expectedSha256) {
          proof = await this.verifyDownload(task, partPath)
        } else if (knownTotal > 0 && !changedSource) {
          let partSize = -1
          try {
            partSize = statSync(partPath).size
          } catch {
            partSize = -1
          }
          if (partSize === knownTotal) {
            task.verified = 'length'
            proof = true
          }
        }
        if (!proof) {
          console.warn(`[model] 416 resume rejected for ${task.fileName}: no valid size/hash proof`)
          return await retryClean('HTTP 416: partial could not be verified')
        }
        if (isCancelled()) {
          if (isCancelledStatus()) {
            try {
              if (existsSync(partPath)) unlinkSync(partPath)
            } catch {
              /* ignore */
            }
          }
          return
        }
        renameSync(partPath, task.destPath)
        task.status = 'done'
        task.error = undefined
        task.receivedBytes = statSync(task.destPath).size
        task.totalBytes = task.receivedBytes
        task.finishedAt = Date.now()
        task.speedBps = 0
        upsertDownloadTask(task)
        this.emit('download', { ...task })
        return
      }
      const isPartial = res.status === 206
      if (!res.ok && !isPartial) throw new Error(`HTTP ${res.status}`)

      // 0.1.18 (WP1) / 0.2.7: a 206 is only meaningful when it starts exactly
      // where the local partial ends AND covers the rest of the file to EOF.
      // Windowed/truncated or malformed ranges are rejected and retried clean.
      let rangeTotal = 0
      if (isPartial) {
        const range = res.headers.get('content-range') || ''
        const m = range.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
        const rangeStart = m ? Number(m[1]) : -1
        const rangeEnd = m ? Number(m[2]) : -1
        rangeTotal = m && m[3] !== '*' ? Number(m[3]) : 0
        const clHeader = res.headers.get('content-length')
        const cl = clHeader != null && clHeader !== '' ? Number(clHeader) : NaN
        const changedSource =
          rangeTotal > 0 && task.totalBytes > 0 && rangeTotal !== task.totalBytes
        const malformed = !m || rangeStart !== startByte || rangeEnd < rangeStart
        const windowed =
          rangeTotal > 0
            ? rangeEnd + 1 !== rangeTotal
            : !(Number.isFinite(cl) && cl > 0 && cl === rangeEnd - rangeStart + 1)
        const lengthMismatch = Number.isFinite(cl) && (cl < 0 || cl !== rangeEnd - rangeStart + 1)
        if (malformed || changedSource || windowed || lengthMismatch) {
          console.warn(
            `[model] resume rejected for ${task.fileName}: range=${range || 'missing'} expectedStart=${startByte}`
          )
          return await retryClean('Invalid partial response')
        }
      }

      // If server ignored Range and returned 200, we must NOT append — rewrite from 0.
      const appendMode = resume && startByte > 0 && isPartial
      if (resume && startByte > 0 && !isPartial) {
        startByte = 0
      }
      // Remember validators so a later resume can send If-Range.
      const etag = res.headers.get('etag')
      const lastModified = res.headers.get('last-modified')
      if (etag) task.etag = etag
      if (lastModified) task.lastModified = lastModified

      const contentLength = Number(res.headers.get('content-length') || 0)
      task.totalBytes = isPartial
        ? rangeTotal > 0
          ? rangeTotal
          : startByte + contentLength
        : contentLength || task.totalBytes
      task.receivedBytes = appendMode ? startByte : 0
      task.resumedFrom = appendMode ? startByte : undefined

      const mode = appendMode ? 'a' : 'w'
      const file = createWriteStream(partPath, { flags: mode as 'w' | 'a' })
      let streamError: Error | null = null
      let rejectStreamError: ((err: Error) => void) | null = null
      const streamErrorPromise = new Promise<never>((_resolve, reject) => {
        rejectStreamError = reject
      })
      streamErrorPromise.catch(() => undefined)
      file.on('error', (err) => {
        streamError = err
        rejectStreamError?.(err)
      })
      let streamClosed = false
      const closeStream = (): Promise<void> =>
        new Promise((resolve) => {
          if (streamClosed) return resolve()
          streamClosed = true
          let settled = false
          const done = (): void => {
            if (!settled) {
              settled = true
              resolve()
            }
          }
          try {
            if (streamError || file.destroyed) {
              try {
                file.destroy()
              } catch {
                /* ignore */
              }
              done()
              return
            }
            file.once('error', done)
            file.once('close', done)
            file.end(done)
          } catch {
            try {
              file.destroy()
            } catch {
              /* ignore */
            }
            done()
          }
        })

      const reader = res.body?.getReader()
      if (!reader) {
        await closeStream()
        throw new Error('No response body')
      }
      let lastTick = Date.now()
      let windowBytes = 0

      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), streamErrorPromise])
          if (done) break
          // Honour stream backpressure — never queue chunks faster than disk drains.
          await Promise.race([
            new Promise<void>((resolve, reject) => {
              file.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()))
            }),
            streamErrorPromise
          ])
          task.receivedBytes += value.byteLength
          windowBytes += value.byteLength
          const now = Date.now()
          if (now - lastTick > 500) {
            task.speedBps = (windowBytes / (now - lastTick)) * 1000
            windowBytes = 0
            lastTick = now
            upsertDownloadTask(task)
            this.emit('download', { ...task })
          }
        }
      } finally {
        try {
          reader.cancel().catch(() => undefined)
        } catch {
          /* ignore */
        }
        await closeStream()
      }

      if (isCancelled()) {
        if (isCancelledStatus()) {
          try {
            if (existsSync(partPath)) unlinkSync(partPath)
          } catch {
            /* ignore */
          }
        }
        return
      }
      // Integrity: Content-Length must match received bytes; optional SHA256.
      const finalSize = existsSync(partPath) ? statSync(partPath).size : task.receivedBytes
      if (task.totalBytes > 0 && finalSize !== task.totalBytes) {
        task.status = 'error'
        task.error = `Download incomplete: ${finalSize} of ${task.totalBytes} bytes`
        task.verified = 'failed'
        task.finishedAt = Date.now()
        // Remove the bad partial so a retry cannot resume over corrupt bytes.
        try {
          unlinkSync(partPath)
        } catch {
          /* ignore */
        }
        upsertDownloadTask(task)
        this.emit('download', { ...task })
        return
      }
      task.receivedBytes = finalSize
      const verified = await this.verifyDownload(task, partPath)
      if (!verified) {
        upsertDownloadTask(task)
        this.emit('download', { ...task })
        return
      }
      if (isCancelled()) {
        if (isCancelledStatus()) {
          try {
            if (existsSync(partPath)) unlinkSync(partPath)
          } catch {
            /* ignore */
          }
        }
        return
      }
      // Only a verified transfer becomes a model file.
      renameSync(partPath, task.destPath)
      task.status = 'done'
      task.error = undefined
      task.finishedAt = Date.now()
      task.speedBps = 0
      upsertDownloadTask(task)
    } catch (err) {
      const current = this.downloads.get(task.id)?.status ?? task.status
      if (current === 'cancelled') {
        // 0.2.5 WP9: cancel removes the half-written `.part`.
        try {
          if (existsSync(partPath)) unlinkSync(partPath)
        } catch {
          /* ignore */
        }
      }
      if (current !== 'cancelled') {
        if (controller.signal.aborted) {
          task.status = 'paused'
        } else {
          task.status = 'error'
          task.error = err instanceof Error ? err.message : String(err)
          task.verified = undefined
        }
        task.finishedAt = Date.now()
        upsertDownloadTask(task)
      }
    } finally {
      releaseController()
    }
    this.emit('download', { ...task })
  }

  pauseDownload(id: string): DownloadTask {
    const task = this.downloads.get(id) || listDownloadTasks().find((t) => t.id === id)
    if (!task) throw new Error('Download not found')
    this.abortControllers.get(id)?.abort()
    // 0.2.5 WP9: a paused task must not keep its place in the start queue.
    this.pendingStarts = this.pendingStarts.filter((w) => w.taskId !== id)
    task.status = 'paused'
    this.downloads.set(id, task)
    upsertDownloadTask(task)
    this.emit('download', { ...task })
    return task
  }

  async resumeDownload(id: string): Promise<DownloadTask> {
    const task = this.downloads.get(id) || listDownloadTasks().find((t) => t.id === id)
    if (!task) throw new Error('Download not found')
    if (this.abortControllers.has(id)) {
      throw new Error('Download already in progress')
    }
    task.status = 'queued'
    this.downloads.set(task.id, task)
    this.emit('download', { ...task })
    await this.scheduleDownload(task, true)
    return task
  }

  /** Move a waiting download to the front of the queue (0.1.18 / WP7). */
  prioritizeDownload(id: string): DownloadTask {
    const task = this.downloads.get(id) || listDownloadTasks().find((t) => t.id === id)
    if (!task) throw new Error('Download not found')
    // A task that already holds a slot cannot be reordered (it is running).
    // One that is parked in the waiter queue is promoted in place; the next
    // releaseSlot() then hands it the freed slot before later arrivals.
    const waiter = this.pendingStarts.find((w) => w.taskId === id)
    if (waiter) {
      waiter.priority = Math.max(...this.pendingStarts.map((w) => w.priority)) + 1
      waiter.seq = 0
    }
    task.priority = waiter ? waiter.priority : 0
    this.downloads.set(id, task)
    upsertDownloadTask(task)
    this.emit('download', { ...task })
    return task
  }

  cancelDownload(id: string): boolean {
    const task = this.downloads.get(id)
    // Persist cancel intent even if the task is still waiting for a concurrency slot.
    this.cancelledIds.add(id)
    if (task) {
      task.status = 'cancelled'
      task.error = 'cancelled'
    }
    this.abortControllers.get(id)?.abort()
    if (task) {
      upsertDownloadTask(task)
      this.emit('download', { ...task })
    }
    this.downloads.delete(id)
    this.abortControllers.delete(id)
    return true
  }

  async fetchCivitaiMeta(modelIdOrUrl: string): Promise<Record<string, unknown> | null> {
    try {
      const settings = loadSettings()
      const base = settings.civitaiEndpoint || 'https://civitai.com'
      let id = modelIdOrUrl
      const m = modelIdOrUrl.match(/models\/(\d+)/)
      if (m) id = m[1]
      const { proxyFetch } = await import('./proxy')
      const res = await proxyFetch(`${base}/api/v1/models/${id}`, { timeoutMs: 15000 })
      if (!res.ok) return null
      return (await res.json()) as Record<string, unknown>
    } catch {
      return null
    }
  }

  /**
   * Reconcile the LOCAL model index against what a RUNNING instance actually
   * sees (0.1.10). Prefers /experiment/models (folder paths + extensions);
   * falls back to /models + /models/<folder> when the experiment routes are
   * unavailable. Legacy `clip` / `unet` folder names are mapped to their
   * canonical categories before comparison.
   */
  async reconcile(instanceId?: string): Promise<ModelReconcileResult> {
    const inst = resolveReadTarget(instanceId)
    if (!inst) {
      return {
        ok: false,
        source: 'none',
        // An explicit id that does not resolve gets the accurate reason
        // instead of the generic "no instance configured" (0.1.13).
        error: instanceId ? `Instance not found: ${instanceId}` : 'No instance configured',
        folders: [],
        uncoveredRoots: []
      }
    }
    const base = resolveEffectiveInstance(inst).url

    type FolderInfo = { folders: string[]; extensions: string[]; names: string[] }
    const perFolder = new Map<string, FolderInfo>()
    let source: ModelReconcileResult['source'] = 'none'

    const exp = await fetchJsonSafe(`${base}/api/experiment/models`, 6000)
    if (Array.isArray(exp)) {
      source = 'experiment'
      const entries = (exp as unknown[]).filter(
        (e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object'
      )
      await Promise.all(
        entries.map(async (entry) => {
          const name = String(entry.name || '')
          if (!name) return
          const folders = Array.isArray(entry.folders)
            ? (entry.folders as unknown[]).map(String)
            : []
          const extensions = Array.isArray(entry.extensions)
            ? (entry.extensions as unknown[]).map((x) => String(x).toLowerCase())
            : []
          const list = await fetchJsonSafe(
            `${base}/api/experiment/models/${encodeURIComponent(name)}`
          )
          const names = Array.isArray(list)
            ? (list as Array<Record<string, unknown> | string>)
                .map((x) =>
                  typeof x === 'string' ? x : String((x as Record<string, unknown>)?.name || '')
                )
                .filter(Boolean)
            : []
          perFolder.set(name, { folders, extensions, names })
        })
      )
    } else {
      const legacy = await fetchJsonSafe(`${base}/api/models`, 6000)
      if (Array.isArray(legacy)) {
        source = 'legacy'
        await Promise.all(
          (legacy as unknown[])
            .map(String)
            .filter(Boolean)
            .map(async (name) => {
              const list = await fetchJsonSafe(`${base}/api/models/${encodeURIComponent(name)}`)
              const names = Array.isArray(list) ? (list as unknown[]).map(String) : []
              perFolder.set(name, { folders: [], extensions: [], names })
            })
        )
      }
    }
    if (source === 'none') {
      return {
        ok: false,
        source,
        error: 'Model listing endpoints are unavailable on this instance',
        folders: [],
        uncoveredRoots: []
      }
    }

    // Local index: canonical category → fileNames.
    const localModels = listModels()
    const localByCategory = new Map<string, string[]>()
    for (const m of localModels) {
      const arr = localByCategory.get(m.category) || []
      arr.push(m.fileName)
      localByCategory.set(m.category, arr)
    }
    const settings = loadSettings()
    const knownRoots = new Set(
      [
        ...settings.modelScanRoots,
        // extra_model_paths.yaml roots are already visible to the scanner —
        // reporting them as "uncovered" would be a false alarm.
        ...parseExtraModelPaths(undefined, false, { modelOnly: true }),
        ...loadInstanceConfigsSafe().map((c) =>
          c.path ? resolveEffectiveInstance(c).dirs.models : ''
        )
      ]
        .filter(Boolean)
        .map((r) => normalizeForCompare(String(r)))
    )

    const folders: ModelReconcileFolder[] = []
    const uncovered = new Set<string>()
    for (const [rawName, info] of [...perFolder.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      const canonical =
        (CATEGORY_BY_DIR[rawName.toLowerCase()] as ModelCategory | undefined) || rawName
      const localNames = localByCategory.get(canonical as ModelCategory) || []
      const instanceSet = new Set(info.names)
      // 0.2.0: compare within the SAME category. A global filename set made
      // `SD15/model` hide a missing `SDXL/model` when both had the same name.
      const localNameSet = new Set(localNames.map((n) => n.toLowerCase()))
      const missingLocally = info.names
        .filter((n) => !localNameSet.has(n.toLowerCase()))
        .sort()
        .slice(0, 200)
      const extraLocally: string[] = []
      const formatHidden: string[] = []
      for (const fileName of localNames) {
        if (instanceSet.has(fileName)) continue
        const ext = extname(fileName).toLowerCase()
        if (info.extensions.length && !info.extensions.includes(ext)) formatHidden.push(fileName)
        else extraLocally.push(fileName)
      }
      for (const folderPath of info.folders) {
        if (!knownRoots.has(normalizeForCompare(folderPath))) uncovered.add(folderPath)
      }
      folders.push({
        folder: canonical,
        instanceFolders: info.folders,
        extensions: info.extensions,
        missingLocally,
        extraLocally: extraLocally.sort().slice(0, 200),
        formatHidden: formatHidden.sort().slice(0, 200)
      })
    }

    return { ok: true, source, folders, uncoveredRoots: [...uncovered].sort() }
  }
}

export const modelService = new ModelService()
