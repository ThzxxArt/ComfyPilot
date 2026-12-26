import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  writeFileSync,
  readFileSync,
  statSync,
  rmSync,
  renameSync,
  copyFileSync,
  readdirSync,
  writeSync
} from 'fs'
import { join, basename, dirname, extname, relative, isAbsolute } from 'path'
import { randomUUID } from 'crypto'
import { resolveEffectiveInstance } from '@shared/instanceLayout'
import type {
  AppSettings,
  BackupManifest,
  BackupRestorePreview,
  BackupRestoreResult,
  BackupRestoreSection
} from '@shared/types'
import {
  backupDir,
  deleteBackup,
  insertBackup,
  listBackups,
  loadInstanceConfigs,
  loadSettings,
  saveSettings,
  listRemotes,
  flushPendingWrites,
  listModels,
  listWorkflows,
  listNodePacks,
  listSnapshots,
  replaceList,
  userDataDir,
  workflowLibraryDir
} from './db'
import {
  sanitizeId,
  isPathInside,
  resolveInsideAnyRoot,
  assertSafeEndpointSetting,
  assertSafeSettingsPatch,
  assertSafeRelativeFilename,
  isSafeExternalUrl,
  isAllowedListenList,
  credentialOriginForUrl,
  proxyCredentialOrigin,
  normalizeForCompare
} from './security'
import { encryptSecret } from './secretStorage'

function resolveBackupDir(id: string): string {
  const safe = sanitizeId(id)
  const dir = join(backupDir(), safe)
  if (!isPathInside(dir, backupDir())) {
    throw new Error('Invalid backup id')
  }
  return dir
}

/** Sections a restore can apply selectively (0.1.18 WP7 preview/selection). */
const ALL_SECTIONS: BackupRestoreSection[] = [
  'settings',
  'instances',
  'nodePacks',
  'models',
  'workflows',
  'remotes',
  'snapshots'
]

interface PlanFile {
  id: string
  name: string
  /** Absolute destination computed from a trusted root — never the backup's raw path. */
  target: string
  remapped: boolean
  missing: boolean
  source?: string
}

interface RestorePlan {
  id: string
  name: string
  settings?: AppSettings
  lists: Partial<Record<BackupRestoreSection, unknown[]>>
  files: PlanFile[]
  invalidPaths: string[]
  warnings: string[]
  parseErrors: string[]
  settingsChanged: string[]
  counts: Record<string, number>
}

/**
 * Roots a restored path may resolve under.
 *
 * 0.1.18 (WP1): `backup.restore` used to trust `workflows[].path` verbatim —
 * `copyFileSync(attackerFile, wf.path)` with no containment check is an
 * arbitrary-file-write primitive triggered by importing someone's backup.
 */
function restoreRoots(): string[] {
  const roots: string[] = []
  try {
    roots.push(userDataDir(), workflowLibraryDir())
  } catch {
    /* ignore */
  }
  for (const c of loadInstanceConfigs()) {
    if (!c.path) continue
    roots.push(c.path, resolveEffectiveInstance(c).dirs.workflows)
  }
  for (const r of loadSettings().modelScanRoots || []) {
    if (r) roots.push(r)
  }
  return [...new Set(roots.filter(Boolean))]
}

/**
 * 0.1.18 (regression): workflow FILES may only be written into a workflow
 * directory — the library or `<instance>/user/default/workflows`. The old
 * "trusted root" list contained the whole instance directory, so a crafted
 * backup could overwrite `<ComfyUI>/main.py` (code execution on next launch).
 */
function workflowRestoreRoots(): string[] {
  const roots: string[] = []
  try {
    roots.push(workflowLibraryDir())
  } catch {
    /* ignore */
  }
  for (const c of loadInstanceConfigs()) {
    if (c.path) roots.push(resolveEffectiveInstance(c).dirs.workflows)
  }
  return [...new Set(roots.filter(Boolean))]
}

function safeSegments(rel: string): string[] | null {
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  if (!segments.length) return null
  const safe: string[] = []
  for (const segment of segments) {
    try {
      safe.push(assertSafeRelativeFilename(segment))
    } catch {
      return null
    }
  }
  return safe
}

/**
 * Map a backed-up workflow path into a WRITABLE workflow location.
 *  - inside a known workflow root → keep the relative structure;
 *  - otherwise (or on any unsafe segment) → library root, collision-suffixed.
 */
function workflowTargetFor(
  rawPath: string,
  wfId: string,
  roots: string[],
  libraryRoot: string
): { target: string; remapped: boolean } {
  const isWorkflowName = (p: string): boolean => /\.jsonc?$/i.test(p)
  for (const root of roots) {
    const rel = relative(root, rawPath)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
    const segments = safeSegments(rel)
    if (!segments) continue
    const target = join(root, ...segments)
    // A backup is untrusted input. Only workflow documents may be written into
    // a workflow directory — an `.exe`/`.py` here could later be pointed at by
    // a restored `pythonPath` (S4 RCE chain).
    if (!isWorkflowName(target)) continue
    if (!resolveInsideAnyRoot(target, [root])) continue
    return { target, remapped: false }
  }
  let name: string
  try {
    name = assertSafeRelativeFilename(basename(rawPath))
  } catch {
    name = `${sanitizeId(wfId)}.json`
  }
  if (!isWorkflowName(name)) name = `${sanitizeId(wfId)}.json`
  let target = join(libraryRoot, name)
  if (existsSync(target)) {
    const ext = (name.match(/\.jsonc?$/i) || ['.json'])[0]
    const stem = name.slice(0, -ext.length)
    target = join(libraryRoot, `${stem}-${sanitizeId(wfId).slice(0, 8)}${ext}`)
  }
  return { target, remapped: true }
}

function matchRoot(candidate: string, roots: string[]): string | null {
  for (const root of roots) {
    if (resolveInsideAnyRoot(candidate, [root])) return root
  }
  return null
}

const INSTANCE_KEYS = new Set([
  'id',
  'name',
  'path',
  'pythonPath',
  'venvPath',
  'port',
  'listen',
  'extraArgs',
  'argTemplateId',
  'enabled',
  'notes',
  'autoStart',
  'frontendVersion',
  'pinned',
  'launchProfile',
  'pythonVersion',
  'migrationState',
  'migrationError',
  'updateChannel',
  'comfyChannel'
])

const PROFILE_DIRECTORY_KEYS = new Set([
  'baseDirectory',
  'userDirectory',
  'modelsDirectory',
  'outputDirectory',
  'inputDirectory',
  'tempDirectory',
  'previewsDirectory'
])

const PROFILE_KEYS = new Set([
  'vram',
  'reserveVram',
  'vramHeadroom',
  'cache',
  'cacheLru',
  'previewMethod',
  'previewSize',
  'attention',
  'disableXformers',
  'attentionUpcast',
  'unetPrecision',
  'vaePrecision',
  'textEncoderPrecision',
  'asyncOffload',
  'fastDisk',
  'disablePinnedMemory',
  'mmapTorchFiles',
  'disableCudaGraphs',
  'disableSmartMemory',
  'corsHeader',
  'maxUploadSize',
  'multiUser',
  'offline',
  'disableAutoLaunch',
  'verbose',
  'baseDirectory',
  'userDirectory',
  'modelsDirectory',
  'defaultDevice',
  'tritonBackend',
  'disableNvmlPressure',
  'assets',
  'assetHashing',
  'outputDirectory',
  'inputDirectory',
  'tempDirectory',
  'previewsDirectory',
  'cacheRam',
  'cacheRamInactive',
  'maxConcurrentWorkflows',
  'cudaDevice',
  'disableDynamicVram',
  'disableFastDisk',
  'disableComfyCompiler',
  'forceNonBlocking'
])

const PATH_ARG_FLAGS = new Set([
  '--extra-model-paths-config',
  '--base-directory',
  '--user-directory',
  '--models-directory',
  '--output-directory',
  '--input-directory',
  '--temp-directory',
  '--previews-directory',
  '--front-end-root',
  '--database-url',
  '--tls-keyfile',
  '--tls-certfile'
])

function pathIsUnderRoots(value: string, roots: string[], instancePath: string): boolean {
  if (/[\0\r\n]/.test(value)) return false
  if (value.split(/[\\/]+/).includes('..')) return false
  const abs = /^[a-zA-Z]:[\\/]|^\//.test(value) ? value : join(instancePath, value)
  return Boolean(resolveInsideAnyRoot(abs, [instancePath, ...roots]))
}

// 0.2.7 WP3: a restored model record may only reference a real model file
// under roots THIS machine already trusts (current settings / instances /
// userData). A backup-supplied `modelScanRoots` is data, never a trust anchor.
const RESTORED_MODEL_EXTS = new Set([
  '.safetensors',
  '.ckpt',
  '.pt',
  '.pth',
  '.pt2',
  '.bin',
  '.gguf',
  '.onnx',
  '.sft'
])

function trustedModelRoots(): string[] {
  const roots: string[] = []
  try {
    roots.push(userDataDir())
  } catch {
    /* ignore */
  }
  for (const c of loadInstanceConfigs()) {
    if (!c.path) continue
    try {
      roots.push(resolveEffectiveInstance(c).dirs.models)
    } catch {
      roots.push(join(c.path, 'models'))
    }
  }
  try {
    for (const r of loadSettings().modelScanRoots || []) {
      if (typeof r === 'string' && r) roots.push(r)
    }
  } catch {
    /* ignore */
  }
  return [...new Set(roots.filter(Boolean))]
}

// eslint-disable-next-line no-control-regex -- reject control characters in restored interpreter paths
const RESTORED_PATH_CONTROL = /[\x00-\x1f\x7f]/
const RESTORED_PYTHON_NAME = /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/

/**
 * 0.2.7 WP3: restored `pythonPath` must be an absolute, interpreter-shaped
 * path. Bare command names (`cmd`, `powershell`, `python`, `evil`) go through
 * PATH and are never trusted; system locations must be anchored to real
 * system prefixes (an attacker-shaped `/tmp/.../python/python.exe` is not).
 */
function restoredPythonPathAllowed(pythonPath: string, instancePath: string): boolean {
  if (!pythonPath || RESTORED_PATH_CONTROL.test(pythonPath)) return false
  if (!/^(?:[a-zA-Z]:[\\/]|\/(?!\/))/.test(pythonPath)) return false
  const cleaned = pythonPath.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (cleaned.startsWith('//') || cleaned.endsWith('/')) return false
  const segments = cleaned.split('/')
  if (segments.some((s) => s === '.' || s === '..')) return false
  const lower = cleaned.toLowerCase()
  const base = lower.slice(lower.lastIndexOf('/') + 1)
  if (!RESTORED_PYTHON_NAME.test(base)) return false

  const shapeUnder = (root: string): boolean => {
    const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const rel = lower.startsWith(`${normalizedRoot}/`) ? lower.slice(normalizedRoot.length + 1) : ''
    if (!rel) return false
    return (
      /^(?:python|python_embeded|python_embedded)\/(?:python\.exe|bin\/python(?:3(?:\.\d+)?)?|scripts\/python(?:\.exe)?)$/.test(
        rel
      ) || /^\.?venv[^/]*\/(?:bin\/python(?:3(?:\.\d+)?)?|scripts\/python(?:\.exe)?)$/.test(rel)
    )
  }
  if (resolveInsideAnyRoot(pythonPath, [instancePath]) && shapeUnder(instancePath)) return true
  const parent = dirname(instancePath)
  if (parent !== instancePath && resolveInsideAnyRoot(pythonPath, [parent]) && shapeUnder(parent)) {
    return true
  }

  // Anchored system-install prefixes only. A path merely containing
  // `/program files/` or `/opt/` further down cannot pass these patterns.
  if (
    /^\/(?:usr\/)?bin\/python(?:3(?:\.\d+)?)?$/.test(lower) ||
    /^\/usr\/local\/bin\/python(?:3(?:\.\d+)?)?$/.test(lower) ||
    /^\/opt\/(?:[^/]+\/)*(?:bin\/)?python(?:3(?:\.\d+)?)?$/.test(lower) ||
    /^(?:\/home\/[^/]+|\/users\/[^/]+|\/root)\/(?:anaconda[^/]*|miniconda[^/]*|miniforge[^/]*|mambaforge[^/]*)(?:\/envs\/[^/]+)?\/(?:bin\/)?python(?:3(?:\.\d+)?)?$/.test(
      lower
    ) ||
    /^\/usr\/local\/(?:anaconda[^/]*|miniconda[^/]*|miniforge[^/]*|mambaforge[^/]*)(?:\/envs\/[^/]+)?\/bin\/python(?:3(?:\.\d+)?)?$/.test(
      lower
    ) ||
    /^\/library\/frameworks\/python\.framework\/versions\/[^/]+\/(?:bin\/python(?:3(?:\.\d+)?)?|resources\/python\.app\/contents\/macos\/python(?:3(?:\.\d+)?)?)$/.test(
      lower
    ) ||
    /^[a-z]:\/windows\/system32\/python(?:3(?:\.\d+)?)?\.exe$/.test(lower) ||
    /^[a-z]:\/program files(?: \(x86\))?\/(?:(?:python|comfyui|conda|anaconda|miniconda)[^/]*\/)*(?:python(?:3(?:\.\d+)?)?\.exe)$/.test(
      lower
    ) ||
    /^[a-z]:\/users\/[^/]+\/appdata\/local\/(?:programs\/python\/(?:python[^/]*\/)?|(?:anaconda|miniconda|miniforge|mambaforge)[^/]*(?:\/envs\/[^/]+)?\/)python(?:3(?:\.\d+)?)?\.exe$/.test(
      lower
    ) ||
    /^[a-z]:\/users\/[^/]+\/(?:anaconda|miniconda|miniforge|mambaforge)[^/]*(?:\/envs\/[^/]+)?\/python(?:3(?:\.\d+)?)?\.exe$/.test(
      lower
    ) ||
    /^[a-z]:\/programdata\/(?:anaconda|miniconda|miniforge|mambaforge)[^/]*(?:\/envs\/[^/]+)?\/python(?:3(?:\.\d+)?)?\.exe$/.test(
      lower
    )
  ) {
    return true
  }
  return false
}

/**
 * 0.2.5 WP10 / S4: a backup is untrusted input. Keep only known instance
 * fields, reject executable paths, strip launch-profile injections and refuse
 * extraArgs that point outside the instance/picked roots.
 */
function sanitizeRestoredInstance(
  raw: Record<string, unknown>,
  roots: string[],
  warnings: string[]
): Record<string, unknown> | null {
  const label = String(raw.name || raw.id || '?')
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) if (INSTANCE_KEYS.has(key)) out[key] = value
  const path = String(out.path || '')
  const profile = out.launchProfile
  if (profile && typeof profile === 'object' && !Array.isArray(profile)) {
    const cleaned: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(profile as Record<string, unknown>)) {
      if (!PROFILE_KEYS.has(key)) {
        warnings.push(`instance ${label}: launchProfile.${key} is not a known field — ignored`)
        continue
      }
      if (PROFILE_DIRECTORY_KEYS.has(key)) {
        if (typeof value !== 'string' || !pathIsUnderRoots(value, roots, path)) {
          warnings.push(`instance ${label}: launchProfile.${key} rejected — cleared`)
          continue
        }
      }
      if (typeof value === 'string' && /[\0\r\n]/.test(value)) {
        warnings.push(
          `instance ${label}: launchProfile.${key} contains control characters — cleared`
        )
        continue
      }
      cleaned[key] = value
    }
    out.launchProfile = cleaned
  } else if (profile !== undefined) {
    delete out.launchProfile
  }
  const pythonPath = String(out.pythonPath || '')
  if (pythonPath) {
    if (!restoredPythonPathAllowed(pythonPath, String(path || ''))) {
      out.pythonPath = ''
      warnings.push(`instance ${label}: pythonPath rejected — cleared`)
    }
  }
  const venvPath = String(out.venvPath || '')
  if (venvPath) {
    const beside = resolveInsideAnyRoot(venvPath, [path, dirname(path)])
    if (!beside || !/venv/i.test(basename(venvPath))) {
      out.venvPath = ''
      warnings.push(`instance ${label}: venvPath rejected — cleared`)
    }
  }
  const extra = out.extraArgs
  if (Array.isArray(extra)) {
    const cleaned: string[] = []
    for (let i = 0; i < extra.length; i++) {
      const token = String(extra[i] ?? '')
      if (/[\0\r\n]/.test(token)) {
        warnings.push(`instance ${label}: extraArgs control character dropped`)
        continue
      }
      const eq = token.indexOf('=')
      const flag = eq > 2 ? token.slice(0, eq) : token
      const inline = eq > 2 ? token.slice(eq + 1) : undefined
      // 0.2.5 WP10 / S3: free-text --listen overrides the stored address.
      // A backup must not be able to aim probes at an arbitrary hostname.
      if (flag === '--listen') {
        const next = inline === undefined ? extra[i + 1] : undefined
        const separate = next !== undefined && !String(next).startsWith('--')
        const value = inline ?? (separate ? String(next) : '')
        if (value && !isAllowedListenList(value)) {
          warnings.push(`instance ${label}: extraArgs --listen rejected`)
          if (separate) i += 1
          continue
        }
        cleaned.push(token)
        continue
      }
      if (PATH_ARG_FLAGS.has(flag)) {
        const next = inline === undefined ? extra[i + 1] : undefined
        const separate = next !== undefined && !String(next).startsWith('--')
        const value = inline ?? (separate ? String(next) : undefined)
        if (value && !pathIsUnderRoots(value, roots, path)) {
          warnings.push(`instance ${label}: extraArgs ${flag} rejected`)
          // Drop the separate value token too; leaving it behind turns it into
          // a stray positional argument that ComfyUI would reject.
          if (separate) i += 1
          continue
        }
      }
      cleaned.push(token)
    }
    out.extraArgs = cleaned
  } else if (extra !== undefined) {
    out.extraArgs = []
  }
  if (
    out.updateChannel !== undefined &&
    !['stable', 'nightly'].includes(String(out.updateChannel))
  ) {
    delete out.updateChannel
  }
  return out
}

/** Keys a restored settings object would actually change. */
function changedSettingKeys(next: AppSettings, current: AppSettings): string[] {
  const keys = new Set([...Object.keys(next), ...Object.keys(current)]) as Set<keyof AppSettings>
  const changed: string[] = []
  for (const key of keys) {
    if (key === 'proxy') continue
    if (JSON.stringify(next[key]) !== JSON.stringify(current[key])) changed.push(String(key))
  }
  const np = next.proxy || ({} as AppSettings['proxy'])
  const cp = current.proxy || ({} as AppSettings['proxy'])
  for (const key of new Set([...Object.keys(np), ...Object.keys(cp)]) as Set<
    keyof AppSettings['proxy']
  >) {
    if (key === 'password') continue
    if (JSON.stringify(np[key]) !== JSON.stringify(cp[key])) changed.push(`proxy.${String(key)}`)
  }
  return changed.sort()
}

/**
 * Copy every workflow entity file referenced by the manifest into
 * `<backup>/workflow-files/<id>/<basename>`. Missing files are recorded
 * but do not abort the backup (the metadata list is still saved).
 */
function snapshotWorkflowFiles(dir: string): { copied: number; missing: number } {
  const wfDir = join(dir, 'workflow-files')
  mkdirSync(wfDir, { recursive: true })
  let copied = 0
  let missing = 0
  for (const wf of listWorkflows()) {
    if (!wf.path || !existsSync(wf.path)) {
      missing += 1
      continue
    }
    const safeId = sanitizeId(wf.id)
    const targetDir = join(wfDir, safeId)
    mkdirSync(targetDir, { recursive: true })
    try {
      copyFileSync(wf.path, join(targetDir, basename(wf.path)))
      copied += 1
    } catch {
      missing += 1
    }
  }
  return { copied, missing }
}

/**
 * Restore workflow entity files from `<backup>/workflow-files/<id>/<file>`.
 * Writes into a staging directory first, then swaps — a crash mid-restore
 * never leaves a half-written file at the final path.
 *
 * 0.1.18 (WP1): the destination always comes from `plan.files` (already
 * re-rooted under a trusted directory); the raw `wf.path` from the backup is
 * never used as a write target.
 */
function fsyncPath(target: string): void {
  let fd: number | undefined
  try {
    fd = openSync(target, 'r+')
    fsyncSync(fd)
  } catch {
    /* filesystems without fsync support */
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function restoreWorkflowFiles(files: PlanFile[]): { restored: number; failed: number } {
  let restored = 0
  let failed = 0
  for (const file of files) {
    if (!file.source || file.missing) continue
    const dest = file.target
    // Defence in depth: even if a plan was tampered with, never write a
    // non-workflow document into the library/instance workflow dirs.
    if (!/\.jsonc?$/i.test(dest)) {
      failed += 1
      continue
    }
    const staging = `${dest}.restore-tmp-${process.pid}`
    try {
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(file.source, staging)
      fsyncPath(staging)
      renameSync(staging, dest)
      fsyncPath(dirname(dest))
      restored += 1
    } catch {
      failed += 1
      try {
        if (existsSync(staging)) rmSync(staging, { force: true })
      } catch {
        /* ignore */
      }
    }
  }
  return { restored, failed }
}

// ---------- Crash-safe restore journal (0.2.0) ----------
interface RestoreJournal {
  backupId: string
  preRestoreId: string
  startedAt: number
}

function journalPath(): string {
  return join(userDataDir(), 'restore-journal.json')
}

function writeJournal(data: RestoreJournal): void {
  const target = journalPath()
  const tmp = `${target}.tmp-${process.pid}`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'w')
    writeSync(fd, JSON.stringify(data, null, 2), null, 'utf-8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, target)
    fsyncPath(dirname(target))
  } catch {
    try {
      if (fd !== undefined) closeSync(fd)
    } catch {
      /* ignore */
    }
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
  }
}

function readJournal(): RestoreJournal | null {
  try {
    if (!existsSync(journalPath())) return null
    const parsed = JSON.parse(readFileSync(journalPath(), 'utf-8')) as RestoreJournal
    return parsed && typeof parsed.preRestoreId === 'string' ? parsed : null
  } catch {
    return null
  }
}

function clearJournal(): void {
  try {
    rmSync(journalPath(), { force: true })
  } catch {
    /* ignore */
  }
}

/**
 * 0.1.18 (review round 2): a restore used to apply settings/lists/files one by
 * one with no rollback — a failure halfway left a half-restored profile whose
 * lists pointed at files that were never written. Capture the current state
 * first so a thrown error can be reverted in place.
 */
interface RestoreSnapshot {
  settings: AppSettings
  instances: unknown[]
  nodePacks: unknown[]
  models: unknown[]
  snapshots: unknown[]
  remotes: Array<Record<string, unknown>>
  workflows: unknown[]
  files: Array<{ target: string; data: Buffer | null }>
}

function captureRestoreSnapshot(files: PlanFile[]): RestoreSnapshot {
  const readIf = (target: string): Buffer | null => {
    try {
      return existsSync(target) ? readFileSync(target) : null
    } catch {
      return null
    }
  }
  return {
    settings: loadSettings(),
    instances: loadInstanceConfigs() as unknown[],
    nodePacks: listNodePacks() as unknown[],
    models: listModels() as unknown[],
    snapshots: listSnapshots() as unknown[],
    // `listRemotes()` returns decrypted keys; encrypt again before writing back
    // (see the restore path above — plaintext on disk is what WP8 removed).
    remotes: listRemotes().map((r) => ({ ...r })),
    workflows: listWorkflows() as unknown[],
    files: files
      .filter((f) => !f.missing)
      .map((f) => ({ target: f.target, data: readIf(f.target) }))
  }
}

function applyRestoreSnapshot(snap: RestoreSnapshot): void {
  saveSettings(snap.settings)
  replaceList('instances', snap.instances)
  replaceList('node_packs', snap.nodePacks)
  replaceList('models', snap.models)
  replaceList('node_snapshots', snap.snapshots)
  replaceList(
    'remote_instances',
    snap.remotes.map((r) => ({
      ...r,
      apiKey: r.apiKey ? encryptSecret(String(r.apiKey)) : ''
    }))
  )
  replaceList('workflows', snap.workflows)
  for (const f of snap.files) {
    try {
      if (f.data === null) {
        if (existsSync(f.target)) rmSync(f.target, { force: true })
      } else {
        mkdirSync(dirname(f.target), { recursive: true })
        writeFileSync(f.target, f.data)
      }
    } catch {
      /* best effort — the pre-restore backup remains the recovery path */
    }
  }
}

export class BackupService {
  /** Guards journal/pre-restore recursion during startup recovery. */
  private recovering = false
  /** 0.2.5 WP10: one restore mutex. */
  private restoring = false

  list(): BackupManifest[] {
    return listBackups()
  }

  create(opts: { name: string; notes?: string }): BackupManifest {
    const id = sanitizeId(randomUUID())
    const dir = join(backupDir(), id)
    mkdirSync(dir, { recursive: true })

    const settings = loadSettings()
    const instances = loadInstanceConfigs()
    const nodePacks = listNodePacks()
    const models = listModels()
    const workflows = listWorkflows()
    const remotes = listRemotes()
    const snapshots = listSnapshots()

    // 0.1.17 (WP8): a backup is a plain folder users copy around / upload for
    // support. Credentials must never leave the machine in it.
    const safeSettings: AppSettings = {
      ...settings,
      proxy: { ...settings.proxy, password: '' }
    }
    const safeRemotes = remotes.map((r) => ({ ...r, apiKey: '' }))

    const files: Record<string, unknown> = {
      'settings.json': safeSettings,
      'instances.json': instances,
      'node-packs.json': nodePacks,
      'model-manifest.json': models,
      'workflows.json': workflows,
      'remote-instances.json': safeRemotes,
      'node-snapshots.json': snapshots
    }
    for (const [name, value] of Object.entries(files)) {
      writeFileSync(join(dir, name), JSON.stringify(value, null, 2))
    }

    // Real workflow entity files — metadata alone leaves dangling paths on restore.
    const wfResult = snapshotWorkflowFiles(dir)

    const includes = {
      settings: true,
      instances: true,
      nodePacks: true,
      modelManifest: true,
      workflows: true,
      workflowFiles: wfResult.copied > 0,
      nodeSnapshots: true
    }

    let size = 0
    for (const f of Object.keys(files)) {
      try {
        size += statSync(join(dir, f)).size
      } catch {
        /* ignore */
      }
    }
    // Include workflow-files size
    try {
      const wfDir = join(dir, 'workflow-files')
      if (existsSync(wfDir)) {
        const walk = (d: string): number => {
          let s = 0
          for (const e of readdirSync(d, { withFileTypes: true })) {
            const p = join(d, e.name)
            if (e.isDirectory()) s += walk(p)
            else s += statSync(p).size
          }
          return s
        }
        size += walk(wfDir)
      }
    } catch {
      /* ignore */
    }

    const manifest: BackupManifest = {
      id,
      name: opts.name || `backup-${new Date().toISOString().slice(0, 10)}`,
      createdAt: Date.now(),
      path: dir,
      size,
      includes,
      notes:
        (opts.notes || '') +
        (wfResult.missing ? ` (${wfResult.missing} workflow files missing)` : '') +
        ' (credentials excluded — proxy password / remote API keys stay local)'
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    insertBackup(manifest)
    return manifest
  }

  /**
   * Parse + validate a backup without applying anything (0.1.18 WP1/WP7).
   * The UI shows this before a destructive restore, and `restore()` uses the
   * exact same plan so preview and apply can never disagree.
   */
  preview(id: string): BackupRestorePreview {
    const plan = this.buildPlan(id)
    const manifest = listBackups().find((b) => b.id === sanitizeId(id))
    return {
      id: sanitizeId(id),
      name: manifest?.name || plan.name,
      counts: plan.counts,
      settingsChanged: plan.settingsChanged,
      workflowFiles: plan.files.map((f) => ({
        id: f.id,
        name: f.name,
        target: f.target,
        remapped: f.remapped,
        missing: f.missing
      })),
      invalidPaths: plan.invalidPaths,
      warnings: [...plan.warnings, ...plan.parseErrors],
      canRestore: plan.invalidPaths.length === 0 && plan.parseErrors.length === 0
    }
  }

  restore(id: string, opts?: { sections?: BackupRestoreSection[] }): BackupRestoreResult {
    // 0.2.5 WP10: one restore at a time. Two concurrent restores used to
    // snapshot each other's half-applied state.
    if (this.restoring) throw new Error('A backup restore is already in progress')
    this.restoring = true
    try {
      return this.restoreInner(id, opts)
    } finally {
      this.restoring = false
    }
  }

  private restoreInner(
    id: string,
    opts?: { sections?: BackupRestoreSection[] }
  ): BackupRestoreResult {
    const plan = this.buildPlan(id)
    if (plan.parseErrors.length) {
      throw new Error(`Backup restore aborted, nothing applied — ${plan.parseErrors.join('; ')}`)
    }
    const sections = new Set<BackupRestoreSection>(
      (opts?.sections || ALL_SECTIONS).filter((s) => ALL_SECTIONS.includes(s))
    )
    // 0.2.5 WP9: validate only the sections being restored. A missing model
    // path on another machine must not block restoring settings/workflows.
    const sectionOf = (message: string): BackupRestoreSection =>
      message.startsWith('model ')
        ? 'models'
        : message.startsWith('instance ')
          ? 'instances'
          : message.startsWith('node pack') || message.startsWith('snapshot ')
            ? 'nodePacks'
            : 'settings'
    const scopedInvalid = plan.invalidPaths.filter((p) => sections.has(sectionOf(p)))
    if (scopedInvalid.length) {
      throw new Error(
        `Backup restore aborted, nothing applied — paths outside this machine's known roots: ${scopedInvalid.join('; ')}`
      )
    }

    // Settings first: it carries roots used by later operations.
    flushPendingWrites()
    const snapshot = captureRestoreSnapshot(plan.files)
    let preRestoreId = ''
    try {
      preRestoreId = this.create({
        name: `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`,
        notes: `Automatic snapshot before restoring ${sanitizeId(id)}`
      }).id
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(
        `Restore aborted, nothing applied — could not create the pre-restore backup (${msg})`
      )
    }
    // 0.2.0: a journal makes the pre-restore backup actionable after a crash.
    if (!this.recovering) {
      writeJournal({ backupId: sanitizeId(id), preRestoreId, startedAt: Date.now() })
    }

    try {
      if (sections.has('settings') && plan.settings) {
        const current = loadSettings()
        const currentProxy = current.proxy || ({} as AppSettings['proxy'])
        const incomingProxy =
          plan.settings.proxy && typeof plan.settings.proxy === 'object'
            ? plan.settings.proxy
            : currentProxy
        const nextSettings: AppSettings = { ...plan.settings }
        // 0.2.0: keep this machine's proxy password only when the restored
        // settings point at the SAME endpoint. Importing/restoring a profile
        // for another host must never reuse the old credential.
        const sameProxyOrigin =
          proxyCredentialOrigin(incomingProxy) === proxyCredentialOrigin(currentProxy)
        nextSettings.proxy = {
          ...incomingProxy,
          password:
            !incomingProxy.password && sameProxyOrigin ? String(currentProxy.password || '') : ''
        }
        saveSettings(nextSettings)
        // 0.2.0: settings are only half-applied until the OS-level proxy and
        // login item are updated. Restore must not leave the UI and Electron
        // disagreeing about the active proxy / autostart. Fire-and-forget keeps
        // restore synchronous for the existing callers/tests.
        void import('./proxy').then((m) => m.syncProxyFromSettings()).catch(() => undefined)
        void import('./desktop')
          .then((m) => m.setLaunchOnBoot(Boolean(nextSettings.launchOnBoot)))
          .catch(() => undefined)
        void import('./tray').then((m) => m.refreshTray()).catch(() => undefined)
      }

      const listFor = (section: BackupRestoreSection): unknown[] | undefined => plan.lists[section]

      if (sections.has('instances') && listFor('instances')) {
        replaceList('instances', listFor('instances') as unknown[])
      }
      if (sections.has('nodePacks') && listFor('nodePacks')) {
        replaceList('node_packs', listFor('nodePacks') as unknown[])
      }
      if (sections.has('models') && listFor('models')) {
        replaceList('models', listFor('models') as unknown[])
      }
      if (sections.has('snapshots') && listFor('snapshots')) {
        replaceList('node_snapshots', listFor('snapshots') as unknown[])
      }
      if (sections.has('remotes') && listFor('remotes')) {
        const local = new Map(listRemotes().map((r) => [r.id, r]))
        const items = (listFor('remotes') as Array<Record<string, unknown>>).map((r) => {
          // 0.2.7 WP3: never take a plaintext credential from the backup.
          // Reuse THIS machine's stored key only when both id and endpoint
          // origin match; otherwise restore the record without a key.
          const id = String(r.id || '')
          const baseUrl = String(r.baseUrl || '')
          const incomingOrigin = credentialOriginForUrl(baseUrl)
          const prev = local.get(id)
          const prevOrigin = prev
            ? prev.credentialOrigin || credentialOriginForUrl(prev.baseUrl)
            : ''
          const reusableKey =
            prev && !prev.apiKeyLocked && prevOrigin && incomingOrigin === prevOrigin
              ? String(prev.apiKey || '')
              : ''
          // Whitelist backup-imported fields; drop unknown/executable and
          // credential fields (apiKey, credentialOrigin, apiKeyLocked, ...).
          const out: Record<string, unknown> = { id, baseUrl }
          if (r.name !== undefined) out.name = String(r.name)
          if (r.label !== undefined) out.label = String(r.label)
          if (r.enabled !== undefined) out.enabled = Boolean(r.enabled)
          return {
            ...out,
            credentialOrigin: incomingOrigin,
            apiKey: reusableKey ? encryptSecret(reusableKey) : ''
          }
        })
        replaceList('remote_instances', items)
      }
      if (sections.has('workflows') && listFor('workflows')) {
        // Workflow records are re-pathed to the validated destinations.
        const byId = new Map(plan.files.map((f) => [f.id, f]))
        const items = (listFor('workflows') as Array<Record<string, unknown>>).map((wf) => {
          const planned = byId.get(String(wf.id))
          return planned ? { ...wf, path: planned.target } : wf
        })
        replaceList('workflows', items)
      }

      const wfResult = sections.has('workflows')
        ? restoreWorkflowFiles(plan.files.filter((f) => !f.missing))
        : { restored: 0, failed: 0 }

      if (wfResult.failed > 0) {
        throw new Error(`${wfResult.failed} workflow file(s) could not be written`)
      }
      flushPendingWrites()
      clearJournal()

      return {
        ok: true,
        restored: wfResult.restored,
        failed: 0,
        warnings: plan.warnings,
        preRestoreId
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      try {
        applyRestoreSnapshot(snapshot)
        flushPendingWrites()
        // A rollback is a restore too — OS proxy/login item/tray must agree
        // with the settings that were just put back (0.2.5 WP9).
        void import('./proxy').then((m) => m.syncProxyFromSettings()).catch(() => undefined)
        void import('./desktop')
          .then((m) => m.setLaunchOnBoot(Boolean(loadSettings().launchOnBoot)))
          .catch(() => undefined)
        void import('./tray').then((m) => m.refreshTray()).catch(() => undefined)
        clearJournal()
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr)
        throw new Error(
          `Restore failed (${msg}) and the automatic rollback also failed (${rbMsg}). Pre-restore backup ${preRestoreId} is intact.`
        )
      }
      throw new Error(
        `Restore failed and was rolled back: ${msg}. Pre-restore backup: ${preRestoreId}`
      )
    }
  }

  /**
   * 0.2.0: called once on startup. If a restore was interrupted mid-flight,
   * roll the profile back to the pre-restore backup instead of leaving a
   * half-applied mix. The journal is only cleared after a successful rollback.
   */
  recoverInterruptedRestore(): { recovered: boolean; preRestoreId?: string; error?: string } {
    const journal = readJournal()
    if (!journal) return { recovered: false }
    try {
      if (!existsSync(resolveBackupDir(journal.preRestoreId))) {
        return {
          recovered: false,
          preRestoreId: journal.preRestoreId,
          error: 'pre-restore backup is missing; journal kept for manual recovery'
        }
      }
      this.recovering = true
      try {
        this.restore(journal.preRestoreId)
      } finally {
        this.recovering = false
      }
      clearJournal()
      return { recovered: true, preRestoreId: journal.preRestoreId }
    } catch (e) {
      return {
        recovered: false,
        preRestoreId: journal.preRestoreId,
        error: e instanceof Error ? e.message : String(e)
      }
    }
  }

  private buildPlan(id: string): RestorePlan {
    const dir = resolveBackupDir(id)
    if (!existsSync(dir)) throw new Error('Backup not found')

    const parseErrors: string[] = []
    const warnings: string[] = []
    let settings: AppSettings | undefined
    const lists: Partial<Record<BackupRestoreSection, unknown[]>> = {}
    const counts: Record<string, number> = {}

    const parseFile = (name: string): unknown => {
      const file = join(dir, name)
      if (!existsSync(file)) return undefined
      try {
        return JSON.parse(readFileSync(file, 'utf-8'))
      } catch (e) {
        parseErrors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
        return undefined
      }
    }

    const settingsVal = parseFile('settings.json')
    if (settingsVal !== undefined) {
      if (settingsVal && typeof settingsVal === 'object' && !Array.isArray(settingsVal)) {
        settings = settingsVal as AppSettings
      } else {
        parseErrors.push('settings.json: expected object')
      }
    }
    if (settings) {
      // A backup may not flip the runtime-integrity escape hatch: that is
      // local security state, exactly like settings.importConfig treats it.
      for (const key of [
        'allowUnverifiedRuntime',
        'securityLevel',
        'allowGitUrlInstall',
        'allowPipInstall'
      ]) {
        if (key in (settings as unknown as Record<string, unknown>)) {
          delete (settings as unknown as Record<string, unknown>)[key]
          warnings.push(`settings.json: ${key} is local security state — ignored`)
        }
      }
      const endpointKeys = [
        'githubEndpoint',
        'hfEndpoint',
        'civitaiEndpoint',
        'pipIndex',
        'torchIndexMirror'
      ] as const
      for (const key of endpointKeys) {
        try {
          assertSafeEndpointSetting(key, (settings as unknown as Record<string, unknown>)[key])
        } catch (e) {
          parseErrors.push(`settings.json: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      try {
        assertSafeSettingsPatch(settings as unknown as Record<string, unknown>)
      } catch (e) {
        parseErrors.push(`settings.json: ${e instanceof Error ? e.message : String(e)}`)
      }
      // 0.2.5 WP10 / S2: a backup cannot grant a filesystem-wide scan root.
      const scanRoots = (settings as unknown as Record<string, unknown>).modelScanRoots
      if (Array.isArray(scanRoots)) {
        const kept = scanRoots.filter((r) => {
          if (typeof r !== 'string' || !r.trim()) return false
          const normalized = normalizeForCompare(r)
          if (normalized === '/' || /^[a-z]:\/?$/i.test(normalized)) return false
          try {
            return statSync(r).isDirectory()
          } catch {
            return false
          }
        })
        if (kept.length !== scanRoots.length) {
          warnings.push('settings.json: modelScanRoots entries outside this machine were dropped')
        }
        ;(settings as unknown as Record<string, unknown>).modelScanRoots = kept
      }
    }

    const listEntries: Array<[string, BackupRestoreSection]> = [
      ['instances.json', 'instances'],
      ['node-packs.json', 'nodePacks'],
      ['model-manifest.json', 'models'],
      ['workflows.json', 'workflows'],
      ['remote-instances.json', 'remotes'],
      ['node-snapshots.json', 'snapshots']
    ]
    for (const [file, key] of listEntries) {
      const val = parseFile(file)
      if (val === undefined) continue
      if (Array.isArray(val)) {
        lists[key] = val
        counts[key] = val.length
      } else {
        parseErrors.push(`${file}: expected array`)
      }
    }

    const roots = restoreRoots()
    // 0.2.7 WP3: NEVER append backup-supplied modelScanRoots to the trusted
    // root list. They are restored settings data only; they must not validate
    // restored instance / node-pack / model paths.
    const invalidPaths: string[] = []

    // Instance paths decide where the app runs commands and writes files. An
    // unknown root is refused rather than trusted (WP1).
    const keptInstances: Array<Record<string, unknown>> = []
    for (const inst of (lists.instances || []) as Array<Record<string, unknown>>) {
      const p = String(inst.path || '')
      if (!p) {
        // A path-less record cannot be launched; drop it instead of aborting the
        // whole restore (old hand-made backups may contain such rows).
        warnings.push(`instance ${String(inst.name || inst.id || '?')}: no path, skipped`)
        continue
      }
      if (!matchRoot(p, roots)) {
        invalidPaths.push(`instance ${String(inst.name || inst.id || '?')}: ${p}`)
        continue
      }
      // port/listen are interpolated into URLs later (`http://host:port`).
      if (inst.port !== undefined) {
        const port = Number(inst.port)
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          warnings.push(`instance ${String(inst.name || inst.id || '?')}: invalid port, skipped`)
          continue
        }
        inst.port = port
      }
      if (inst.listen !== undefined) {
        const listen = String(inst.listen || '')
        if (!listen || !isAllowedListenList(listen)) {
          warnings.push(
            `instance ${String(inst.name || inst.id || '?')}: invalid listen host, skipped`
          )
          continue
        }
      }
      const sanitized = sanitizeRestoredInstance(inst, roots, warnings)
      if (sanitized) keptInstances.push(sanitized)
    }
    if (lists.instances) lists.instances = keptInstances
    // Node-pack and snapshot paths are write/target paths too. Drop invalid
    // records instead of letting a backup point the updater at an arbitrary dir.
    if (lists.nodePacks) {
      const kept = (lists.nodePacks as Array<Record<string, unknown>>).filter((p) => {
        const packPath = String(p.path || '')
        if (!packPath) return true
        if (matchRoot(packPath, roots)) return true
        warnings.push(`node pack ${String(p.name || p.id || '?')}: path outside roots — skipped`)
        return false
      })
      lists.nodePacks = kept
    }
    if (lists.snapshots) {
      const kept = (lists.snapshots as Array<Record<string, unknown>>).map((snap) => {
        const packs = Array.isArray(snap.packs)
          ? (snap.packs as Array<Record<string, unknown>>)
          : []
        return {
          ...snap,
          packs: packs.filter((p) => {
            const packPath = String(p.path || '')
            if (!packPath || matchRoot(packPath, roots)) return true
            warnings.push(
              `snapshot ${String(snap.name || snap.id || '?')}: pack path outside roots — skipped`
            )
            return false
          })
        }
      })
      lists.snapshots = kept
    }
    // Remote records carry Bearer keys and internal URLs. Validate the URL and
    // never overwrite a key this machine cannot decrypt (keychain moved).
    if (lists.remotes) {
      const lockedIds = new Set(
        listRemotes()
          .filter((r) => r.apiKeyLocked)
          .map((r) => r.id)
      )
      const kept: Array<Record<string, unknown>> = []
      for (const r of lists.remotes as Array<Record<string, unknown>>) {
        const id = String(r.id || '')
        const baseUrl = String(r.baseUrl || '')
        if (!id || !baseUrl || !/^https?:\/\//i.test(baseUrl) || !isSafeExternalUrl(baseUrl)) {
          warnings.push(`remote ${id || '?'}: invalid base URL, skipped`)
          continue
        }
        if (lockedIds.has(id)) {
          warnings.push(`remote ${id}: API key is locked on this machine — kept local record`)
          continue
        }
        // Whitelist fields from untrusted backup records. Credentials
        // (apiKey / credentialOrigin / apiKeyLocked) are never imported.
        const clean: Record<string, unknown> = { id, baseUrl }
        if (r.name !== undefined) clean.name = String(r.name)
        if (r.label !== undefined) clean.label = String(r.label)
        if (r.enabled !== undefined) clean.enabled = Boolean(r.enabled)
        kept.push(clean)
      }
      lists.remotes = kept
    }
    // 0.2.7 WP3: model paths feed delete/move/download operations. Only accept
    // records inside roots this machine already trusts (current settings
    // roots, instance effective models dirs, userData) AND a model extension.
    // Invalid records are skipped with a warning, never trusted as delete
    // targets (and never treated as fatal for unrelated sections).
    if (lists.models) {
      const modelRoots = trustedModelRoots()
      const kept: Array<Record<string, unknown>> = []
      for (const m of lists.models as Array<Record<string, unknown>>) {
        const label = String(m.name || m.id || '?')
        const p = String(m.path || '')
        if (!p || /[\0\r\n]/.test(p)) {
          warnings.push(`model ${label}: invalid path — skipped`)
          continue
        }
        if (!matchRoot(p, modelRoots) || !RESTORED_MODEL_EXTS.has(extname(p).toLowerCase())) {
          warnings.push(
            `model ${label}: path outside this machine's trusted model roots or unsupported extension — skipped`
          )
          continue
        }
        kept.push(m)
      }
      lists.models = kept
    }

    // Workflow files: only workflow directories are writable (0.1.18
    // regression — the instance root itself must never be a restore target).
    const libraryRoot = workflowLibraryDir()
    const workflowRoots = workflowRestoreRoots()
    const files: PlanFile[] = []
    const seen = new Set<string>()
    for (const wf of (lists.workflows || []) as Array<Record<string, unknown>>) {
      const wfId = String(wf.id || '')
      if (!wfId || seen.has(wfId)) continue
      seen.add(wfId)
      const rawPath = String(wf.path || '')
      if (!rawPath) continue
      const { target, remapped } = workflowTargetFor(rawPath, wfId, workflowRoots, libraryRoot)
      const name = basename(target)
      if (remapped) {
        warnings.push(`workflow ${wfId}: path remapped to ${target}`)
      }
      const srcDir = join(dir, 'workflow-files', sanitizeId(wfId))
      let source: string | undefined
      let missing = false
      if (existsSync(srcDir)) {
        const entries = readdirSync(srcDir)
        if (entries.length) source = join(srcDir, entries[0])
      }
      if (!source) missing = true
      files.push({ id: wfId, name, target, remapped, missing, source })
      wf.path = target
    }
    counts.workflowFiles = files.filter((f) => !f.missing).length
    counts.workflows = (lists.workflows || []).length

    let settingsChanged: string[] = []
    if (settings) {
      try {
        settingsChanged = changedSettingKeys(settings, loadSettings())
      } catch {
        settingsChanged = []
      }
    }

    let name = ''
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')) as { name?: string }
      name = String(raw?.name || '')
    } catch {
      /* manifest is optional for hand-made backups */
    }

    return {
      id: sanitizeId(id),
      name,
      settings,
      lists,
      files,
      invalidPaths,
      warnings,
      parseErrors,
      settingsChanged,
      counts
    }
  }

  delete(id: string): boolean {
    const dir = resolveBackupDir(id)
    try {
      if (existsSync(dir) && isPathInside(dir, backupDir())) {
        rmSync(dir, { recursive: true, force: true })
      }
    } catch {
      /* ignore */
    }
    return deleteBackup(sanitizeId(id))
  }

  openFolder(id: string): string {
    return resolveBackupDir(id)
  }
}

export const backupService = new BackupService()
