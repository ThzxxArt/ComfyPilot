/**
 * ComfyUI in-place updater (0.1.4).
 *
 * Updates an ALREADY-REGISTERED instance's ComfyUI source tree and (optionally)
 * its Python dependencies. User data is preserved by design:
 *   custom_nodes/ models/ user/ input/ output/ extra_model_paths.yaml
 *   .comfypilot-env.json
 *
 * Source strategies:
 *   git  — git fetch + pull --ff-only (keeps history; rollback = reset --hard)
 *   zip  — download GitHub archive and overlay files that the archive contains
 *          (never deletes user-preserved dirs; stale core files listed in the
 *          archive manifest are replaced, files absent from the archive are left)
 *
 * Every destructive step is preceded by a backup under
 *   <parent-of-comfyDir>/.cp-backups/<timestamp>/
 * (deliberately OUTSIDE the git working tree — a backup dir inside comfyDir
 * makes `git status` dirty and blocks rollback) and a failed run rolls back
 * from that backup. Rollback failures are reported loudly (never swallowed).
 */
import { EventEmitter } from 'events'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  cpSync,
  createWriteStream
} from 'fs'
import { join, resolve, dirname, sep, basename } from 'path'
import { execFile, execFileSync, type ChildProcess } from 'child_process'
import { randomUUID, createHash } from 'crypto'
import type {
  ComfyUpdateInfo,
  ComfyUpdateOptions,
  ComfyInstanceConfig,
  InstallStepByteProgress,
  InstallStepStatus,
  UpdateProgress,
  UpdateJournal,
  UpdateStep,
  UpdateStepId
} from '@shared/types'
import { loadInstanceConfigs, loadSettings } from './db'
import { normalizePathEverySegment, hasParentHop, isSafeExternalUrl } from './security'
import { comfyChildEnv } from './childEnv'
import { readComfyVersion } from './comfyVersion'
import { killProcessTree } from './processTree'
import { resolveTorchIndex, officialTorchIndex, applyGithubMirror } from './installer'
import { versionAtLeast } from '@shared/launchArgs'
import { resolveGitBinary } from './nodePack'
import { bootstrapService } from './bootstrap'
import { resolveEffectiveInstance } from '@shared/instanceLayout'
import { mergeEnvMarker, readEnvMarker, writeFileAtomic } from './envMarker'

const EXEC_OPTS = {
  timeout: 30 * 60 * 1000,
  windowsHide: true,
  maxBuffer: 20 * 1024 * 1024
} as const

/**
 * Directories / files that MUST survive a source update.
 * Anything not in this list is "core" and may be replaced by the new tree.
 */
export const PRESERVE_ENTRIES = new Set([
  'custom_nodes',
  'models',
  'user',
  'input',
  'output',
  'extra_model_paths.yaml',
  '.comfypilot-env.json',
  '.git', // only relevant for git installs; zip overlay skips it anyway
  '.cp-backup', // prefix handled separately
  'venv',
  '.venv',
  'python_embeded',
  'python_embedded'
])

/** Number of files an overlay will copy — powers a real (not fake) progress bar. */
function countTreeEntries(root: string, topLevel: boolean): number {
  let n = 0
  const walk = (dir: string, top: boolean): void => {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (top && PRESERVE_ENTRIES.has(name)) continue
      const abs = join(dir, name)
      try {
        if (statSync(abs).isDirectory()) walk(abs, false)
        else n++
      } catch {
        /* unreadable → not counted, copy phase will report the error */
      }
    }
  }
  walk(root, topLevel)
  return n
}

function nowStep(
  id: UpdateStepId,
  title: string,
  status: UpdateStep['status'] = 'pending'
): UpdateStep {
  return { id, title, status, detail: '', log: [] }
}

function defaultSteps(): UpdateStep[] {
  return [
    nowStep('preflight', 'Preflight'),
    nowStep('stop', 'Stop instance'),
    nowStep('backup', 'Back up core files'),
    nowStep('fetch', 'Fetch ComfyUI update'),
    nowStep('requirements', 'Reinstall requirements'),
    nowStep('torch', 'Reinstall torch (optional)'),
    nowStep('verify', 'Verify'),
    nowStep('rollback', 'Rollback'),
    nowStep('done', 'Done')
  ]
}

/**
 * Thrown when the update aborted BEFORE rewriting the tree (e.g. git pull
 * failed because of local changes). Rollback must NOT run — `reset --hard`
 * would destroy the user's uncommitted edits.
 */
class UpdateAbortedNoTreeChange extends Error {}

/**
 * Thrown when the SOURCE update succeeded but a dependency step failed.
 * Rollback must NOT run — the new source + new requirements.txt is the state
 * the user wants; dropping it would lose a good update. The user retries deps
 * via `repairEnv` (or pip manually).
 */
class UpdateDepsFailedAfterSourceOk extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpdateDepsFailedAfterSourceOk'
  }
}

function pipArgs(base: string[]): string[] {
  const args = [...base]
  // Never append the general pip mirror on top of an explicit `--index-url`
  // (torch channel installs): pip's last `-i` wins, which silently replaced
  // the requested PyTorch CUDA/CPU channel with the generic package mirror.
  if (
    args.includes('--index-url') ||
    args.includes('-i') ||
    args.some((a) => a.startsWith('--index-url='))
  ) {
    return args
  }
  const pipIndex = String(loadSettings().pipIndex || '').trim()
  if (pipIndex) {
    try {
      args.push('-i', pipIndex, '--trusted-host', new URL(pipIndex).hostname)
    } catch {
      /* ignore malformed mirror */
    }
  }
  return args
}

/** Resolve the source kind for an instance install directory. */
export function detectComfySource(comfyDir: string): 'git' | 'zip' | 'unknown' {
  if (existsSync(join(comfyDir, '.git'))) return 'git'
  if (existsSync(join(comfyDir, 'main.py'))) return 'zip'
  return 'unknown'
}

/**
 * Best-effort local version string:
 *  - git: `git describe --tags --always` → falls back to short sha
 *  - zip: .comfypilot-env.json.comfyCommit / comfyFetchedAt
 *  - else: pyproject version / 'detected'
 */
export function probeComfyVersion(comfyDir: string): string {
  const source = detectComfySource(comfyDir)
  if (source === 'git') {
    try {
      const gitBin = resolveGitBinary()
      const out = execFileSync(gitBin, ['-C', comfyDir, 'describe', '--tags', '--always'], {
        encoding: 'utf-8',
        timeout: 5000,
        windowsHide: true
      })
      return out.trim() || 'git'
    } catch {
      /* fall through */
    }
  }
  try {
    const candidates = [
      join(comfyDir, '.comfypilot-env.json'),
      instanceEnvMarkerFile(comfyDir),
      legacyEnvMarkerFile(comfyDir)
    ]
    for (const f of candidates) {
      if (!existsSync(f)) continue
      const data = JSON.parse(readFileSync(f, 'utf-8')) as {
        comfyCommit?: string
        comfyFetchedAt?: number
        comfyVersion?: string
      }
      if (data.comfyVersion) return data.comfyVersion
      if (data.comfyCommit) return data.comfyCommit.slice(0, 12)
      if (data.comfyFetchedAt) return new Date(data.comfyFetchedAt).toISOString().slice(0, 10)
    }
  } catch {
    /* ignore */
  }
  try {
    const pyproject = join(comfyDir, 'pyproject.toml')
    if (existsSync(pyproject)) {
      const text = readFileSync(pyproject, 'utf-8')
      const m = text.match(/^\s*version\s*=\s*["']([^"']+)["']/m)
      if (m) return m[1]
    }
    if (existsSync(join(comfyDir, 'requirements.txt'))) return 'detected'
  } catch {
    /* ignore */
  }
  return 'unknown'
}

/**
 * Per-instance metadata paths (P0-5). Two sibling installs can share a parent
 * directory; journal/pins/provenance files must never be shared between them.
 * The key is derived deterministically from the install directory basename, so
 * `readJournal(instanceId)` / `probeComfyVersion(comfyDir)` can locate the
 * instance-scoped file without an extra id argument.
 */
function sanitizeMetaKey(comfyDir: string): string {
  const base = basename(
    String(comfyDir || '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
  )
  return base.replace(/[^A-Za-z0-9._-]+/g, '_') || 'instance'
}

function legacyEnvMarkerFile(comfyDir: string): string {
  return join(dirname(comfyDir), '.comfypilot-env.json')
}

function instanceEnvMarkerFile(comfyDir: string): string {
  return join(dirname(comfyDir), `.comfypilot-env.${sanitizeMetaKey(comfyDir)}.json`)
}

/** Read marker metadata, instance marker taking precedence over legacy ones. */
function readInstallMeta(comfyDir: string): Record<string, unknown> {
  const merged: Record<string, unknown> = {}
  const files = [
    legacyEnvMarkerFile(comfyDir),
    join(comfyDir, '.comfypilot-env.json'),
    instanceEnvMarkerFile(comfyDir)
  ]
  for (const f of files) Object.assign(merged, readEnvMarker(f))
  return merged
}

/** Persist provenance next to the install so future probes can report a version. */
function stampInstallMeta(
  comfyDir: string,
  patch: {
    comfyCommit?: string
    comfyFetchedAt?: number
    comfyVersion?: string
    comfySource?: string
    comfyChannel?: 'stable' | 'nightly'
    comfyGitBranch?: string
  }
): void {
  try {
    mergeEnvMarker(instanceEnvMarkerFile(comfyDir), patch)
  } catch {
    /* best-effort */
  }
}

/** Legacy 0.2.4 instances have no updateChannel → keep tracking master. */
function optsChannel(config: ComfyInstanceConfig): 'stable' | 'nightly' {
  return config.updateChannel === 'stable' ? 'stable' : 'nightly'
}

/**
 * 0.2.5 WP5: a stable tag is immutable, so its archive bytes must not change
 * between downloads. GitHub does not publish a checksum for auto-generated
 * source archives, so the first verified download is a TOFU pin and later
 * downloads of the same tag must match it. Nightly (`master`) changes by
 * design and is intentionally not pinned.
 */
function legacyArchivePinsFile(comfyDir: string): string {
  return join(dirname(comfyDir), '.comfypilot-archive-pins.json')
}

function archivePinsFile(comfyDir: string): string {
  return join(dirname(comfyDir), `.comfypilot-archive-pins.${sanitizeMetaKey(comfyDir)}.json`)
}

function parseArchivePinsFile(file: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [tag, sha] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof sha === 'string' && /^[a-f0-9]{8,128}$/i.test(sha)) out[tag] = sha
    }
    return out
  } catch {
    return {}
  }
}

function readArchivePins(comfyDir: string): Record<string, string> {
  // Legacy shared pins are still honored for backward compatibility, but new
  // pins are written only to the instance-scoped file.
  const legacy = parseArchivePinsFile(legacyArchivePinsFile(comfyDir))
  const own = parseArchivePinsFile(archivePinsFile(comfyDir))
  return { ...legacy, ...own }
}

function writeArchivePins(comfyDir: string, pins: Record<string, string>): void {
  writeFileAtomic(archivePinsFile(comfyDir), JSON.stringify(pins, null, 2))
}

export class ComfyUpdaterService extends EventEmitter {
  private progress: UpdateProgress | null = null
  /**
   * 0.1.17 (WP4): cancellation is per-run. The old boolean stayed true forever,
   * so every later update (and every rollback helper that consulted it) was
   * treated as cancelled.
   */
  private runEpoch = 0
  private cancelledEpoch = -1
  private running = false
  private children = new Set<ChildProcess>()
  /** In-flight archive fetches, aborted by cancel() (0.1.17 WP4). */
  private fetches = new Set<AbortController>()
  private runRejects = new Set<(err: Error) => void>()
  /** Resolves when the in-flight runUpdate settles (done/failed/cancelled). */
  private currentRun: Promise<void> | null = null
  /** Stable-archive SHA recorded during fetch; removed if the update fails. */
  private pendingArchivePin: { tag: string; sha: string; existed: boolean } | null = null

  private get isCancelled(): boolean {
    return this.cancelledEpoch === this.runEpoch
  }

  /** Drop the TOFU pin written for a stable archive that failed verification. */
  private clearUnverifiedArchivePin(comfyDir: string): void {
    const pending = this.pendingArchivePin
    this.pendingArchivePin = null
    if (!pending || pending.existed) return
    try {
      const pins = readArchivePins(comfyDir)
      if (pins[pending.tag] === pending.sha) {
        delete pins[pending.tag]
        writeArchivePins(comfyDir, pins)
      }
    } catch {
      /* best-effort */
    }
  }

  getStatus(): UpdateProgress | null {
    return this.progress
  }

  /**
   * Wait until the current run settles. Used by the IPC layer so
   * `await ipc('instance.updateComfy')` means "update finished", while
   * `start()` itself stays fire-and-forget (events stream interim progress).
   */
  async waitUntilSettled(): Promise<UpdateProgress | null> {
    if (this.currentRun) {
      try {
        await this.currentRun
      } catch {
        /* runUpdate never rejects — it records failures on progress */
      }
    }
    return this.getStatus()
  }

  cancel(): boolean {
    const hadActiveRun = this.running || this.progress?.status === 'running'
    this.cancelledEpoch = this.runEpoch
    // Terminal state first: waiting for the run to unwind could leave `running`
    // persisted when no await is pending (0.1.17 WP4, same pattern as WP1).
    if (this.progress && this.progress.status === 'running') {
      this.progress.status = 'cancelled'
      this.progress.error = 'Update cancelled'
      const active = this.progress.steps.find((s) => s.status === 'running')
      if (active) {
        active.status = 'cancelled'
        active.detail = 'Update cancelled'
      }
      this.emitProgress('Update cancelled')
    }
    const kills: Array<Promise<void>> = []
    for (const child of this.children) kills.push(this.killTree(child))
    // An in-flight archive download is not a child process — abort it too.
    for (const ac of this.fetches) {
      try {
        ac.abort()
      } catch {
        /* ignore */
      }
    }
    // Reject only after the process tree is gone — a cancelled update must not
    // keep writing into the install directory.
    void Promise.allSettled(kills).then(() => {
      this.children.clear()
      for (const rej of [...this.runRejects]) {
        try {
          rej(new Error('Update cancelled'))
        } catch {
          /* ignore */
        }
      }
      this.runRejects.clear()
    })
    return hadActiveRun || Boolean(this.progress)
  }

  /**
   * HEAD + porcelain status, for "did WE change the tree?" decisions.
   *
   * 0.1.17 (review fix): read-only git probes must bypass the cancel gate.
   * `this.run()` refuses to start after a cancel, so a cancelled git update got
   * `null` here, `treeChanged` fell back to false, and the rollback was skipped
   * as "not needed" — leaving a half-updated tree. `runRaw` has no gate.
   */
  private async snapshotGitTree(
    comfyDir: string
  ): Promise<{ head: string; status: string } | null> {
    try {
      const gitBin = resolveGitBinary()
      const head = (
        await this.runRaw(gitBin, ['-C', comfyDir, 'rev-parse', 'HEAD'], { timeout: 5000 })
      ).trim()
      const status = await this.runRaw(gitBin, ['-C', comfyDir, 'status', '--porcelain'], {
        timeout: 10000
      })
      return { head, status: status.trim() }
    } catch {
      return null
    }
  }

  private killTree(child: ChildProcess): Promise<void> {
    // 0.1.17 (WP1-5): shared tree-kill. POSIX keeps the graceful
    // SIGTERM → SIGKILL escalation this service always had.
    return killProcessTree(child, { graceMs: 3000 })
  }

  private async run(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; timeout?: number }
  ): Promise<string> {
    this.assertNotCancelled()
    return new Promise((resolveP, reject) => {
      const onReject = (err: Error): void => {
        this.runRejects.delete(onReject)
        reject(err)
      }
      this.runRejects.add(onReject)
      const child = execFile(
        cmd,
        args,
        {
          cwd: opts?.cwd,
          timeout: opts?.timeout ?? EXEC_OPTS.timeout,
          windowsHide: true,
          maxBuffer: EXEC_OPTS.maxBuffer,
          env: comfyChildEnv(loadSettings())
        },
        (err, stdout, stderr) => {
          this.children.delete(child)
          this.runRejects.delete(onReject)
          if (this.isCancelled) {
            reject(new Error('Update cancelled'))
            return
          }
          if (err) {
            reject(new Error(stderr || stdout || err.message))
            return
          }
          resolveP(stdout)
        }
      )
      this.children.add(child)
    })
  }

  private emitProgress(message = ''): void {
    if (!this.progress) return
    const total = this.progress.steps.length
    const done = this.progress.steps.filter(
      (s) => s.status === 'done' || s.status === 'skipped'
    ).length
    this.progress.percent = Math.round((done / total) * 100)
    this.progress.message = message
    this.emit('progress', { ...this.progress })
  }

  private setBytes(bytes?: InstallStepByteProgress): void {
    if (!this.progress) return
    this.progress.bytes = bytes
    this.emitProgress(bytes?.label || '')
  }

  /**
   * 0.1.18 (WP3/F7): per-step monotonic work progress (`done/total` files or
   * entries) for operations whose cost is not measured in bytes. A real 0 is
   * valid — the UI no longer guesses "indeterminate" from a falsy percent.
   */
  private setWork(id: UpdateStepId, done: number, total: number, label?: string): void {
    if (!this.progress) return
    const step = this.progress.steps.find((s) => s.id === id)
    if (!step) return
    step.workDone = done
    step.workTotal = total
    if (label) step.detail = label
    this.progress.step = id
    this.emitProgress(label || '')
  }

  private clearWork(id: UpdateStepId): void {
    const step = this.progress?.steps.find((s) => s.id === id)
    if (!step) return
    step.workDone = undefined
    step.workTotal = undefined
  }

  private setStep(
    id: UpdateStepId,
    status: InstallStepStatus,
    detail?: string,
    logLine?: string,
    detailKey?: string,
    detailParams?: Record<string, string | number>
  ): void {
    if (!this.progress) return
    const step = this.progress.steps.find((s) => s.id === id)
    if (!step) return
    step.status = status
    if (detail != null) step.detail = detail
    if (detailKey) step.detailKey = detailKey
    if (detailParams) step.detailParams = detailParams
    if (logLine) {
      step.log.push(logLine)
      if (step.log.length > 400) step.log.splice(0, step.log.length - 400)
    }
    this.progress.step = id
    this.emitProgress(detail || '')
  }

  private log(id: UpdateStepId, line: string): void {
    if (!this.progress) return
    const step = this.progress.steps.find((s) => s.id === id)
    if (step) {
      step.log.push(line)
      if (step.log.length > 400) step.log.splice(0, step.log.length - 400)
    }
    this.emitProgress(line)
  }

  private assertNotCancelled(): void {
    // 0.1.17 (review fix): the epoch latch stays set after a cancelled run, so
    // direct helper calls (fetchAndOverlayZip from tests/tooling) used to throw
    // forever. Only a LIVE run is cancellable.
    if (this.running && this.isCancelled) throw new Error('Update cancelled')
  }

  /**
   * Run a command WITHOUT the cancel gate. Used exclusively by rollback —
   * a cancelled update must still be able to restore the previous state.
   */
  private async runRaw(
    cmd: string,
    args: string[],
    opts?: { cwd?: string; timeout?: number }
  ): Promise<string> {
    return new Promise((resolveP, reject) => {
      execFile(
        cmd,
        args,
        {
          cwd: opts?.cwd,
          timeout: opts?.timeout ?? EXEC_OPTS.timeout,
          windowsHide: true,
          maxBuffer: EXEC_OPTS.maxBuffer,
          env: comfyChildEnv(loadSettings())
        },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(stderr || stdout || err.message))
            return
          }
          resolveP(stdout)
        }
      )
    })
  }

  private requireInstance(instanceId: string): ComfyInstanceConfig {
    const config = loadInstanceConfigs().find((c) => c.id === instanceId)
    if (!config) throw new Error(`Instance not found: ${instanceId}`)
    if (!config.path || hasParentHop(config.path)) throw new Error('Invalid instance path')
    return config
  }

  // ---------- update journal (0.1.17 WP4) ----------

  private journalFile(comfyDir: string): string {
    return join(dirname(comfyDir), `.cp-update-journal.${sanitizeMetaKey(comfyDir)}.json`)
  }

  private legacyJournalFile(comfyDir: string): string {
    return join(dirname(comfyDir), '.cp-update-journal.json')
  }

  private writeJournal(j: UpdateJournal): void {
    try {
      writeFileAtomic(this.journalFile(j.comfyDir), JSON.stringify(j, null, 2))
    } catch {
      /* journal is best-effort evidence, never a gate */
    }
  }

  private clearJournal(comfyDir: string, instanceId?: string): void {
    const targets = [this.journalFile(comfyDir)]
    const legacy = this.legacyJournalFile(comfyDir)
    if (existsSync(legacy)) {
      try {
        const parsed = JSON.parse(readFileSync(legacy, 'utf-8')) as Partial<UpdateJournal>
        const sameInstance = instanceId
          ? parsed.instanceId === instanceId
          : Boolean(parsed.instanceId) &&
            resolve(normalizePathEverySegment(String(parsed.comfyDir || ''))) ===
              resolve(normalizePathEverySegment(comfyDir))
        // Two sibling installs can share a parent: only remove the legacy file
        // when it demonstrably belongs to this instance/install.
        if (sameInstance) targets.push(legacy)
      } catch {
        /* malformed legacy file — leave it alone */
      }
    }
    for (const f of targets) {
      try {
        rmSync(f, { force: true })
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 0.2.1: 0.2.0 could write a `verify-failed` journal after a false-positive
   * venv check. When the git backup still points at the current HEAD, the
   * update never changed the source; there is nothing to roll back and the
   * banner would be a permanent dead end.
   */
  private journalBackupMatchesHead(j: UpdateJournal): boolean {
    if (j.backupKind !== 'git') return false
    try {
      const manifest = JSON.parse(readFileSync(join(j.backupPath, 'manifest.json'), 'utf-8')) as {
        sha?: string
      }
      const sha = String(manifest.sha || '').trim()
      if (!sha) return false
      const head = String(
        execFileSync(resolveGitBinary(), ['-C', j.comfyDir, 'rev-parse', 'HEAD'], {
          encoding: 'utf-8',
          timeout: 5000,
          windowsHide: true
        })
      ).trim()
      return head === sha
    } catch {
      return false
    }
  }

  /** An unfinished update recorded on disk (app died mid-update), if any. */
  readJournal(instanceId: string): UpdateJournal | null {
    let config: ComfyInstanceConfig
    try {
      config = this.requireInstance(instanceId)
    } catch {
      return null
    }
    const comfyDir = resolve(normalizePathEverySegment(config.path))
    const primary = this.journalFile(comfyDir)
    const legacy = this.legacyJournalFile(comfyDir)
    // Prefer the instance-scoped journal. Legacy shared-parent journal is only
    // read as a fallback and must still match this instance and install dir.
    const file = existsSync(primary) ? primary : existsSync(legacy) ? legacy : null
    if (!file) return null
    try {
      const j = JSON.parse(readFileSync(file, 'utf-8')) as UpdateJournal
      if (!j || !j.backupPath) return null
      // The journal lives next to the ComfyUI dir; two installs can share a
      // parent. Never offer instance B a rollback that belongs to A.
      if (j.instanceId !== instanceId) return null
      if (resolve(normalizePathEverySegment(String(j.comfyDir || ''))) !== comfyDir) return null
      if (j.status === 'verify-failed' && this.journalBackupMatchesHead(j)) {
        this.clearJournal(comfyDir, instanceId)
        return null
      }
      return j
    } catch {
      return null
    }
  }

  /**
   * Roll back using the journal left by an interrupted update. Refuses when the
   * backup directory is gone (nothing to restore) instead of pretending.
   */
  async rollbackFromJournal(instanceId: string): Promise<boolean> {
    if (this.running) throw new Error('An update is running — wait for it to finish')
    const j = this.readJournal(instanceId)
    if (!j) throw new Error('No unfinished update to roll back')
    if (!existsSync(j.backupPath)) throw new Error(`Backup is missing: ${j.backupPath}`)
    // A live instance would fight the restore.
    const { instanceService } = await import('./instance')
    const info = instanceService.list().find((i) => i.id === instanceId)
    if (info && (info.status === 'running' || info.status === 'starting')) {
      const stopped = await instanceService.stop(instanceId)
      if (stopped.adopted || stopped.exited === false) {
        throw new Error('Instance is still running — stop it before rolling back')
      }
    }
    const ok = await this.performRollback(j.comfyDir, j.backupPath, j.backupKind)
    if (ok) {
      // Restore node versions recorded before the interrupted update too
      // (best-effort: source rollback already succeeded).
      if (j.nodeSnapshotId) {
        try {
          const { nodePackService } = await import('./nodePack')
          await nodePackService.restoreNodeVersions(j.nodeSnapshotId, instanceId)
        } catch {
          /* best-effort — journal still clears because the tree was restored */
        }
      }
      this.clearJournal(j.comfyDir, instanceId)
    }
    return ok
  }

  /** Current branch name, or 'HEAD' when detached; '' when git is unavailable. */
  private async gitAbbrevBranch(gitBin: string, comfyDir: string): Promise<string> {
    try {
      return (
        await this.runRaw(gitBin, ['-C', comfyDir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
          timeout: 5000
        })
      ).trim()
    } catch {
      return ''
    }
  }

  private async gitRefExists(gitBin: string, comfyDir: string, ref: string): Promise<boolean> {
    try {
      const out = (
        await this.runRaw(gitBin, ['-C', comfyDir, 'rev-parse', '--verify', '--quiet', ref], {
          timeout: 5000
        })
      ).trim()
      return Boolean(out)
    } catch {
      return false
    }
  }

  private async gitHasUpstream(
    gitBin: string,
    comfyDir: string,
    branch?: string
  ): Promise<string | null> {
    const spec = branch ? `${branch}@{u}` : '@{u}'
    try {
      const out = (
        await this.runRaw(
          gitBin,
          ['-C', comfyDir, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', spec],
          { timeout: 5000 }
        )
      ).trim()
      return out || null
    } catch {
      return null
    }
  }

  /** Discover the remote's default/only branch (origin/HEAD → master/main → single). */
  private async discoverRemoteBranch(gitBin: string, comfyDir: string): Promise<string | null> {
    try {
      const sym = (
        await this.runRaw(
          gitBin,
          ['-C', comfyDir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
          { timeout: 5000 }
        )
      ).trim()
      const m = sym.match(/^[^/]+\/(.+)$/)
      if (m && m[1] && m[1] !== 'HEAD') return m[1]
    } catch {
      /* no origin/HEAD → try conventional names */
    }
    for (const candidate of ['master', 'main']) {
      if (await this.gitRefExists(gitBin, comfyDir, `refs/remotes/origin/${candidate}`)) {
        return candidate
      }
    }
    try {
      const out = (
        await this.runRaw(
          gitBin,
          ['-C', comfyDir, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'],
          { timeout: 5000 }
        )
      ).trim()
      const branches = new Set<string>()
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.endsWith('/HEAD')) continue
        const slash = trimmed.indexOf('/')
        if (slash > 0) {
          const b = trimmed.slice(slash + 1)
          if (b) branches.add(b)
        }
      }
      if (branches.size === 1) return [...branches][0]
    } catch {
      /* unable to enumerate remotes */
    }
    return null
  }

  /**
   * Reattach a detached HEAD (left behind by a stable tag checkout) to a real
   * tracking branch before a nightly `pull --ff-only`. Returns the branch used,
   * or undefined when branch state could not be probed (let git report).
   */
  private async ensureNightlyBranch(gitBin: string, comfyDir: string): Promise<string | undefined> {
    const current = await this.gitAbbrevBranch(gitBin, comfyDir)
    // Empty output only happens with partial test doubles / broken repos — let
    // `git pull --ff-only` surface the real error instead of guessing.
    if (!current) return undefined
    if (current !== 'HEAD') {
      if (await this.gitHasUpstream(gitBin, comfyDir)) return current
      if (await this.gitRefExists(gitBin, comfyDir, `refs/remotes/origin/${current}`)) {
        await this.run(
          gitBin,
          ['-C', comfyDir, 'branch', '--set-upstream-to', `origin/${current}`, current],
          { timeout: 15000 }
        )
        return current
      }
      throw new Error(
        `Cannot update nightly: current git branch "${current}" has no upstream tracking branch in ${comfyDir}. ` +
          `Set one (git branch --set-upstream-to=origin/${current}) and retry.`
      )
    }
    const meta = readInstallMeta(comfyDir)
    const saved = typeof meta.comfyGitBranch === 'string' ? String(meta.comfyGitBranch).trim() : ''
    let target = saved
    if (!target) target = (await this.discoverRemoteBranch(gitBin, comfyDir)) || ''
    if (!target) {
      throw new Error(
        `Cannot update nightly: git HEAD is detached in ${comfyDir} and no tracking or default branch could be found. ` +
          `Check out a branch with an upstream (for example "git checkout master") and retry.`
      )
    }
    const hasLocal = await this.gitRefExists(gitBin, comfyDir, `refs/heads/${target}`)
    const hasRemote = await this.gitRefExists(gitBin, comfyDir, `refs/remotes/origin/${target}`)
    if (hasLocal) {
      await this.run(gitBin, ['-C', comfyDir, 'checkout', target], { timeout: 120000 })
      if (!(await this.gitHasUpstream(gitBin, comfyDir))) {
        if (hasRemote) {
          await this.run(
            gitBin,
            ['-C', comfyDir, 'branch', '--set-upstream-to', `origin/${target}`, target],
            { timeout: 15000 }
          )
        } else {
          throw new Error(
            `Cannot update nightly: branch "${target}" has no upstream tracking branch in ${comfyDir}.`
          )
        }
      }
      return target
    }
    if (hasRemote) {
      await this.run(
        gitBin,
        ['-C', comfyDir, 'checkout', '-b', target, '--track', `origin/${target}`],
        { timeout: 120000 }
      )
      return target
    }
    throw new Error(
      `Cannot update nightly: branch "${target}" does not exist locally or on origin in ${comfyDir}. Refusing to guess a branch.`
    )
  }

  /** Upstream ref for a nightly `check()`; detached HEAD uses the saved/default branch. */
  private async resolveNightlyUpstreamRef(
    gitBin: string,
    comfyDir: string
  ): Promise<string | null> {
    const current = await this.gitAbbrevBranch(gitBin, comfyDir)
    if (!current) return '@{u}'
    if (current !== 'HEAD') {
      if (await this.gitHasUpstream(gitBin, comfyDir)) return '@{u}'
      if (await this.gitRefExists(gitBin, comfyDir, `refs/remotes/origin/${current}`)) {
        return `origin/${current}`
      }
      return '@{u}'
    }
    const meta = readInstallMeta(comfyDir)
    const saved = typeof meta.comfyGitBranch === 'string' ? String(meta.comfyGitBranch).trim() : ''
    let target = saved
    if (!target) target = (await this.discoverRemoteBranch(gitBin, comfyDir)) || ''
    if (!target) return null
    const localUpstream = await this.gitHasUpstream(gitBin, comfyDir, target)
    if (localUpstream) return localUpstream
    if (await this.gitRefExists(gitBin, comfyDir, `refs/remotes/origin/${target}`)) {
      return `origin/${target}`
    }
    if (await this.gitRefExists(gitBin, comfyDir, `refs/heads/${target}`)) {
      return target
    }
    return null
  }

  /**
   * Latest official GitHub release tag (0.1.14) — INFORMATIONAL only. ComfyUI
   * ships weekly tagged releases while zip installs track master; this tells
   * the user which release the current master is ahead of. Never throws and
   * never gates the update decision.
   */
  private async fetchLatestRelease(): Promise<
    { tag: string; publishedAt?: string; body?: string; htmlUrl?: string } | undefined
  > {
    try {
      const url = applyGithubMirror(
        'https://api.github.com/repos/Comfy-Org/ComfyUI/releases/latest'
      )
      const { session } = await import('electron')
      const res = await session.defaultSession.fetch(url, {
        headers: { 'User-Agent': 'ComfyPilot/0.1', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15000)
      })
      if (!res.ok) return undefined
      const data = (await res.json()) as {
        tag_name?: string
        published_at?: string
        body?: string
        html_url?: string
        prerelease?: boolean
      }
      if (!data.tag_name || data.prerelease) return undefined
      return {
        tag: data.tag_name,
        publishedAt: data.published_at,
        body: data.body,
        htmlUrl: data.html_url
      }
    } catch {
      return undefined
    }
  }

  /** Compare local vs remote and tell the UI whether an update is worthwhile. */
  async check(instanceId: string): Promise<ComfyUpdateInfo> {
    const config = this.requireInstance(instanceId)
    const comfyDir = resolve(normalizePathEverySegment(config.path))
    const source = detectComfySource(comfyDir)
    const current = probeComfyVersion(comfyDir)
    const checkedAt = Date.now()
    // 0.1.14: attach the latest official release (informational) to every
    // outcome; failure just omits the field.
    const latestRelease = await this.fetchLatestRelease()
    const channel = optsChannel(config)

    // 0.2.5 WP5: stable means the latest non-prerelease GitHub tag, not master.
    if (channel === 'stable') {
      const tag = latestRelease?.tag
      if (!tag) {
        return {
          instanceId,
          current,
          source,
          updatable: false,
          unknown: true,
          channel,
          latestRelease,
          checkedAt,
          error: 'Could not determine the latest stable ComfyUI release'
        }
      }
      const tagVersion = tag.replace(/^v/, '')
      const currentVersion = current.replace(/^v/, '')
      const updatable = /^\d+\.\d+/.test(currentVersion)
        ? tagVersion !== currentVersion && versionAtLeast(tagVersion, currentVersion)
        : true
      return {
        instanceId,
        current,
        latest: tag,
        source,
        updatable,
        channel,
        latestCommit: tag,
        latestRelease,
        releaseUrl: latestRelease?.htmlUrl,
        releaseNotes: latestRelease?.body,
        checkedAt
      }
    }

    if (source === 'git') {
      try {
        const gitBin = resolveGitBinary()
        // remote URL for informational purposes / mirror rewrite is NOT applied
        // to fetch (the local remote is already configured at clone time).
        await this.run(gitBin, ['-C', comfyDir, 'fetch', '--quiet', '--tags'], { timeout: 60000 })
        const upstream = await this.resolveNightlyUpstreamRef(gitBin, comfyDir)
        if (!upstream) {
          throw new Error(
            `Git HEAD is detached in ${comfyDir} and no tracking or default branch could be found — cannot check for nightly updates`
          )
        }
        const behindOut = await this.run(
          gitBin,
          ['-C', comfyDir, 'rev-list', '--count', `HEAD..${upstream}`],
          {
            timeout: 10000
          }
        )
        const behind = Number(behindOut.trim()) || 0
        let latestCommit = ''
        let latest = ''
        try {
          latestCommit = (
            await this.run(gitBin, ['-C', comfyDir, 'rev-parse', '--short', upstream], {
              timeout: 5000
            })
          ).trim()
          latest = (
            await this.run(gitBin, ['-C', comfyDir, 'describe', '--tags', '--always', upstream], {
              timeout: 5000
            })
          ).trim()
        } catch {
          latest = latestCommit || current
        }
        return {
          instanceId,
          current,
          latest: latest || undefined,
          source: 'git',
          updatable: behind > 0,
          behindCount: behind,
          latestCommit: latestCommit || undefined,
          latestRelease,
          channel,
          checkedAt
        }
      } catch (e) {
        return {
          instanceId,
          current,
          source: 'git',
          updatable: false,
          latestRelease,
          channel,
          checkedAt,
          error: e instanceof Error ? e.message : String(e)
        }
      }
    }

    if (source === 'zip') {
      // Compare against GitHub master archive commit via the API (lightweight).
      try {
        const url = applyGithubMirror(
          'https://api.github.com/repos/Comfy-Org/ComfyUI/commits/master'
        )
        const { session } = await import('electron')
        const res = await session.defaultSession.fetch(url, {
          headers: { 'User-Agent': 'ComfyPilot/0.1', Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(15000)
        })
        if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
        const data = (await res.json()) as {
          sha?: string
          commit?: { committer?: { date?: string } }
        }
        const latestCommit = (data.sha || '').slice(0, 12)
        const latestDate = data.commit?.committer?.date
        // Prefer commit/date when known — `current` may be a semantic version
        // even though the install stamp records the underlying commit/date.
        const meta = readInstallMeta(comfyDir)
        const metaCommit = typeof meta.comfyCommit === 'string' ? meta.comfyCommit.trim() : ''
        const metaFetchedAt = typeof meta.comfyFetchedAt === 'number' ? meta.comfyFetchedAt : 0
        let localCommit = /^[a-f0-9]{7,}$/i.test(current) ? current : metaCommit
        if (!localCommit) localCommit = ''
        let localDate = /^\d{4}-\d{2}-\d{2}/.test(current) ? current.slice(0, 10) : ''
        if (!localDate && metaFetchedAt > 0) {
          try {
            localDate = new Date(metaFetchedAt).toISOString().slice(0, 10)
          } catch {
            localDate = ''
          }
        }
        const currentVersion = current.replace(/^v/, '')
        const latestTag = latestRelease?.tag?.replace(/^v/, '')
        let updatable: boolean
        let unknown = false
        let error: string | undefined
        if (latestCommit && localCommit) {
          updatable = !latestCommit.startsWith(localCommit) && !localCommit.startsWith(latestCommit)
        } else if (latestDate && /^\d{4}-\d{2}-\d{2}/.test(localDate)) {
          updatable = localDate < latestDate.slice(0, 10)
        } else if (/^\d+\.\d+(?:\.\d+)?$/.test(currentVersion) && latestTag) {
          // Semantic-versioned zip install without commit/date provenance:
          // compare against the latest official release tag (same rule as
          // stable) instead of blindly claiming an update is available.
          updatable = latestTag !== currentVersion && versionAtLeast(latestTag, currentVersion)
        } else {
          // No commit/date and no comparable release tag — report unknown
          // rather than an always-true update offer.
          updatable = false
          unknown = true
          error = `Could not determine whether a newer ComfyUI build is available for version "${current}"`
        }
        return {
          instanceId,
          current,
          latest: latestCommit || latestDate || latestTag || undefined,
          source: 'zip',
          updatable,
          ...(unknown ? { unknown: true } : {}),
          ...(error ? { error } : {}),
          latestCommit: latestCommit || undefined,
          latestRelease,
          channel,
          checkedAt
        }
      } catch (e) {
        // 0.1.17 (WP10): offline is not "updatable". Reporting true here made
        // the UI offer an update it could not verify; report `unknown` instead.
        return {
          instanceId,
          current,
          source: 'zip',
          updatable: false,
          unknown: true,
          latestRelease,
          channel,
          checkedAt,
          error: e instanceof Error ? e.message : String(e)
        }
      }
    }

    return {
      instanceId,
      current,
      source: 'unknown',
      updatable: false,
      latestRelease,
      channel,
      checkedAt,
      error: 'Not a recognizable ComfyUI install (missing main.py)'
    }
  }

  async start(instanceId: string, opts?: ComfyUpdateOptions): Promise<UpdateProgress> {
    if (this.running) throw new Error('Update already running')
    const config = this.requireInstance(instanceId)
    this.running = true
    // Fresh epoch: a previous cancel must not poison this run.
    this.runEpoch += 1
    this.cancelledEpoch = -1
    const runId = randomUUID()
    this.progress = {
      runId,
      instanceId,
      step: 'preflight',
      status: 'running',
      steps: defaultSteps(),
      message: 'Update started',
      percent: 0
    }
    this.emitProgress('Update started')
    this.currentRun = this.runUpdate(config, opts || {}).finally(() => {
      this.running = false
    })
    return { ...this.progress }
  }

  private async runUpdate(config: ComfyInstanceConfig, opts: ComfyUpdateOptions): Promise<void> {
    const comfyDir = resolve(normalizePathEverySegment(config.path))
    const channel = opts.channel || optsChannel(config)
    this.pendingArchivePin = null
    let stableTag: string | undefined
    let backupPath: string | undefined
    let backupKind: 'git' | 'files' | null = null
    /** True once we actually rewrote the tree — only then is a rollback meaningful. */
    let treeModified = false
    /** 0.1.17 (WP4-3): pre-fetch tree state + whether a zip overlay was attempted. */
    let gitBefore: { head: string; status: string } | null = null
    let overlayAttempted = false
    /** True once fetch/overlay completed and provenance was stamped. */
    let sourceApplied = false
    /** True once the fetch step started (even if it failed mid-way). */
    let fetchAttempted = false
    let nodeSnapshotId: string | undefined
    try {
      // 0.2.5 WP5: resolve the stable tag before touching the tree, but inside
      // the run's try so the failure is recorded as `failed` (not an unhandled
      // rejection from start()).
      stableTag = channel === 'stable' ? (await this.fetchLatestRelease())?.tag : undefined
      if (channel === 'stable' && !stableTag) {
        throw new Error('Stable update requested, but no official release tag is available')
      }
      // 0. preflight
      this.setStep('preflight', 'running', 'Checking install…', undefined, 'update.msgPreflightRun')
      if (!existsSync(join(comfyDir, 'main.py'))) {
        throw new Error(`Not a ComfyUI install: missing main.py under ${comfyDir}`)
      }
      const source = detectComfySource(comfyDir)
      if (source === 'unknown') throw new Error('Cannot determine ComfyUI source kind')
      // 0.2.0: one interpreter resolver for update/pip/launch. The old
      // `venvPath || sibling .venv` missed an instance-local .venv and
      // embedded Python entirely.
      const { resolveInstancePythonPath } = await import('./instance')
      const vpy = resolveInstancePythonPath(config)
      if (!existsSync(vpy)) {
        this.log('preflight', `Warning: python missing at ${vpy} — dependency steps will fail`)
      }
      this.log('preflight', `source=${source} dir=${comfyDir}`)
      this.setStep('preflight', 'done', `Source: ${source}`, undefined, 'update.msgPreflightDone', {
        source
      })
      // 0.2.5 WP5: record node versions before the source changes so a bad
      // update can be diagnosed/rolled back per node.
      try {
        const { nodePackService } = await import('./nodePack')
        nodeSnapshotId = nodePackService.createSnapshot(
          `pre-update-${new Date().toISOString().replace(/[:.]/g, '-')}`,
          config.id
        ).id
        this.log('preflight', `node snapshot ${nodeSnapshotId}`)
      } catch (e) {
        this.log('preflight', `node snapshot failed (non-fatal): ${String(e)}`)
      }
      this.assertNotCancelled()

      // 1. stop instance if running
      this.setStep('stop', 'running', 'Stopping instance…', undefined, 'update.msgStopRun')
      try {
        const { instanceService } = await import('./instance')
        const info = instanceService.list().find((i) => i.id === config.id)
        // 0.2.5 WP1: the update preflight must probe the port the final argv
        // actually uses, otherwise `--port 9999` lets an external ComfyUI keep
        // the real port while the check looks at 8188.
        const port = resolveEffectiveInstance(config).port
        // 0.2.0: an external ComfyUI can hold the port without appearing in
        // our in-memory status. Refuse to overwrite its files.
        if (!info || (info.status !== 'running' && info.status !== 'starting')) {
          const pre = await instanceService.checkPort(port)
          if (!pre.available) {
            throw new Error(
              'A ComfyUI is already running on this instance port but was not started by ComfyPilot — stop it before updating'
            )
          }
        }
        if (info && (info.status === 'running' || info.status === 'starting')) {
          const stopInfo = await instanceService.stop(config.id)
          // 0.1.17 (WP4): never overwrite files under a live external process.
          // The old code logged "Proceeding without stop" and overlaid source
          // while the server kept running.
          if (stopInfo.adopted) {
            throw new Error(
              'Instance is an external (adopted) ComfyUI — stop it yourself before updating'
            )
          }
          if (stopInfo.exited === false) {
            throw new Error(
              'Instance process did not exit within the grace window — refusing to modify its files'
            )
          }
          // wait for port to free (same pattern as instance.restart)
          for (let i = 0; i < 20; i++) {
            const check = await instanceService.checkPort(port)
            if (check.available) break
            await new Promise((r) => setTimeout(r, 150))
          }
          this.log('stop', 'Instance stopped')
        } else {
          this.log('stop', 'Instance not running — nothing to stop')
        }
        this.setStep('stop', 'done', 'Instance stopped')
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        this.log('stop', `Stop failed: ${msg}`)
        this.setStep('stop', 'failed', msg)
        throw new Error(`Cannot update while the instance is running: ${msg}`)
      }
      this.assertNotCancelled()

      // 2. backup — keep it OUTSIDE the comfyDir git tree so it never shows up
      // as an "uncommitted local change" and blocks rollback.
      this.setStep('backup', 'running', 'Backing up core files…', undefined, 'update.msgBackupRun')
      const source2 = detectComfySource(comfyDir)
      const backupsRoot = join(dirname(comfyDir), '.cp-backups')
      mkdirSync(backupsRoot, { recursive: true })
      backupPath = join(backupsRoot, `${Date.now()}`)
      // Two installs (or two rapid runs) can collide in the same millisecond;
      // never share/reuse a backup directory.
      if (existsSync(backupPath)) {
        backupPath = join(backupsRoot, `${Date.now()}-${randomUUID().slice(0, 8)}`)
      }
      mkdirSync(backupPath, { recursive: true })
      if (source2 === 'git') {
        // git is self-versioned: record the current sha so rollback can reset.
        const gitBin = resolveGitBinary()
        const sha = (
          await this.run(gitBin, ['-C', comfyDir, 'rev-parse', 'HEAD'], { timeout: 5000 })
        ).trim()
        writeFileSync(join(backupPath, 'HEAD'), sha)
        // Also snapshot user-preserved dirs' *listings* only (not the data) for audit.
        writeFileSync(
          join(backupPath, 'manifest.json'),
          JSON.stringify({ kind: 'git', sha, comfyDir, createdAt: Date.now() }, null, 2)
        )
        backupKind = 'git'
        this.log('backup', `git HEAD ${sha} recorded`)
      } else {
        // zip: copy core tree (everything except PRESERVE_ENTRIES and backups).
        const copied = await this.copyCoreTree(comfyDir, backupPath, (done, total) =>
          this.setWork('backup', done, total, `Backing up ${done}/${total}`)
        )
        this.clearWork('backup')
        // 0.1.17 (WP4): inventory of what the backup actually contains, so a
        // rollback can delete files the update ADDED (symmetric restore).
        const inventory = readdirSync(comfyDir).filter((n) => !n.startsWith('.cp-'))
        writeFileSync(join(backupPath, 'inventory.json'), JSON.stringify(inventory, null, 2))
        writeFileSync(
          join(backupPath, 'manifest.json'),
          JSON.stringify({ kind: 'files', copied, comfyDir, createdAt: Date.now() }, null, 2)
        )
        backupKind = 'files'
        this.log('backup', `copied ${copied} core entries to ${backupPath}`)
      }
      // Save the pre-update instance env marker so rollback (in-run or from a
      // journal after a crash) restores version/channel/date provenance instead
      // of leaving the marker claiming the failed update's version.
      try {
        const markerFile = instanceEnvMarkerFile(comfyDir)
        const existed = existsSync(markerFile)
        const content = existed ? readFileSync(markerFile, 'utf-8') : null
        writeFileSync(
          join(backupPath, 'env-marker.json'),
          JSON.stringify({ exists: existed, content }, null, 2)
        )
      } catch {
        /* marker snapshot is best-effort; rollback still restores source */
      }
      if (this.progress) this.progress.backupPath = backupPath
      this.setStep('backup', 'done', backupPath, undefined, 'update.msgBackup', {
        path: backupPath
      })
      // Journal: proves a backup exists even if the app dies mid-update (WP4).
      this.writeJournal({
        instanceId: config.id,
        comfyDir,
        backupPath,
        backupKind,
        startedAt: Date.now(),
        nodeSnapshotId
      })
      this.assertNotCancelled()

      // 0.1.17 (WP4-3): record the ACTUAL tree state before touching it, so a
      // failure can be judged by diff instead of the optimistic `treeModified`
      // flag (a pull that rewrote files and then failed left `treeModified`
      // false and skipped the rollback).
      gitBefore = source2 === 'git' ? await this.snapshotGitTree(comfyDir) : null

      // 3. fetch
      fetchAttempted = true
      if (source2 === 'git') {
        this.setStep('fetch', 'running', 'Pulling latest source…', undefined, 'update.msgFetchGit')
        const gitBin = resolveGitBinary()
        let stableBranchToRestore = ''
        try {
          if (channel === 'stable') {
            // Remember the branch we are leaving (or a previously saved one
            // when already detached) so switching back to nightly can reattach.
            const currentBranch = await this.gitAbbrevBranch(gitBin, comfyDir)
            if (currentBranch && currentBranch !== 'HEAD') {
              stableBranchToRestore = currentBranch
            } else {
              const meta = readInstallMeta(comfyDir)
              if (typeof meta.comfyGitBranch === 'string') {
                stableBranchToRestore = String(meta.comfyGitBranch).trim()
              }
            }
            await this.run(gitBin, ['-C', comfyDir, 'fetch', '--tags', '--quiet'], {
              timeout: 120000
            })
            const dirty = (
              await this.runRaw(gitBin, ['-C', comfyDir, 'status', '--porcelain'], {
                timeout: 10000
              })
            ).trim()
            if (dirty) {
              throw new UpdateAbortedNoTreeChange(
                `Stable checkout refused: the git tree has local changes in ${comfyDir}. Commit/stash them first.`
              )
            }
            await this.run(gitBin, ['-C', comfyDir, 'checkout', '--detach', stableTag!], {
              timeout: 120000
            })
          } else {
            const branch = await this.ensureNightlyBranch(gitBin, comfyDir)
            if (branch) this.log('fetch', `on branch ${branch}`)
            await this.run(gitBin, ['-C', comfyDir, 'pull', '--ff-only'], { timeout: 300000 })
          }
        } catch (e) {
          if (e instanceof UpdateAbortedNoTreeChange) throw e
          const msg = e instanceof Error ? e.message : String(e)
          this.log(
            'fetch',
            `${channel === 'stable' ? 'stable checkout' : 'pull --ff-only'} failed: ${msg}`
          )
          // Git may have rewritten files before failing (or the snapshot may
          // be unavailable); the catch handler compares real tree snapshots
          // before deciding whether rollback is safe.
          const hint = msg.startsWith('Cannot update nightly')
            ? 'No source files were changed.'
            : `Commit/stash local changes in ${comfyDir} and retry. Your local files were left untouched.`
          throw new UpdateAbortedNoTreeChange(
            `git ${channel === 'stable' ? `checkout ${stableTag}` : 'pull --ff-only'} failed: ${msg}. ${hint}`
          )
        }
        treeModified = true
        const sha = (
          await this.run(gitBin, ['-C', comfyDir, 'rev-parse', '--short', 'HEAD'], {
            timeout: 5000
          })
        ).trim()
        stampInstallMeta(comfyDir, {
          comfyCommit: sha,
          // Semantic version from the updated tree, so the instance card and
          // the launch-flag gate never fall back to a bare commit sha.
          comfyVersion: readComfyVersion(comfyDir),
          comfyFetchedAt: Date.now(),
          comfySource: 'git',
          comfyChannel: channel,
          ...(channel === 'stable' && stableBranchToRestore
            ? { comfyGitBranch: stableBranchToRestore }
            : {})
        })
        sourceApplied = true
        this.log('fetch', `updated to ${sha}`)
        this.setStep('fetch', 'done', `HEAD ${sha}`, undefined, 'update.msgFetchGitDone', { sha })
      } else {
        this.setStep('fetch', 'running', 'Downloading archive…', undefined, 'update.msgFetchZip')
        overlayAttempted = true
        await this.fetchAndOverlayZip(comfyDir, stableTag)
        treeModified = true
        stampInstallMeta(comfyDir, {
          comfyFetchedAt: Date.now(),
          comfyCommit: undefined,
          comfyVersion: readComfyVersion(comfyDir),
          comfySource: 'zip',
          comfyChannel: channel
        })
        sourceApplied = true
        this.setStep('fetch', 'done', 'Archive overlaid', undefined, 'update.msgFetchZipDone')
      }
      this.assertNotCancelled()

      // 4. requirements
      if (opts.updateDeps === false) {
        this.setStep('requirements', 'skipped', 'Skipped by user')
        this.setStep('torch', 'skipped', 'Skipped by user')
      } else {
        this.setStep(
          'requirements',
          'running',
          'Installing requirements…',
          undefined,
          'update.msgReqRun'
        )
        const vpy2 = resolveInstancePythonPath(config)
        const reqFile = join(comfyDir, 'requirements.txt')
        if (!existsSync(reqFile)) {
          this.setStep(
            'requirements',
            'skipped',
            'No requirements.txt',
            undefined,
            'update.msgReqSkip'
          )
        } else if (!existsSync(vpy2)) {
          throw new Error(`Cannot install requirements — venv python missing at ${vpy2}`)
        } else {
          // Requirements may reference packages missing from the configured
          // mirror (e.g. comfyui-workflow-templates-media-assets-*). Always
          // expose official PyPI as an extra index so a mirror gap is not fatal.
          const OFFICIAL_PYPI = 'https://pypi.org/simple'
          const pipIndex = String(loadSettings().pipIndex || '').trim()
          const bootstrap = await bootstrapService.ensure({
            kinds: ['uv'],
            downloadIfMissing: false
          })
          const uvComp = bootstrap.components.find((c) => c.kind === 'uv' && c.installed)
          // 0.2.1: requirements.txt contains torch/torchvision/torchaudio.
          // Installing it from PyPI replaced a working CUDA build with CPU
          // torch. Torch is channel-managed; skip it here and keep the build.
          const { filterTorchRequirements } = await import('./env')
          const filteredReq = filterTorchRequirements(reqFile)
          if (filteredReq.removed.length) {
            this.log(
              'requirements',
              `Skipping torch packages from requirements (channel-managed): ${filteredReq.removed.join(', ')}`
            )
          }
          const installReq = async (): Promise<void> => {
            if (uvComp?.path) {
              const uvArgs = ['pip', 'install', '--python', vpy2, '-r', filteredReq.file]
              if (pipIndex) {
                uvArgs.push('--index-url', pipIndex)
                if (pipIndex !== OFFICIAL_PYPI) uvArgs.push('--extra-index-url', OFFICIAL_PYPI)
              }
              await this.run(uvComp.path, uvArgs, { timeout: EXEC_OPTS.timeout })
            } else {
              // uv-created venvs have no pip — seed it first.
              const { ensurePip } = await import('./env')
              await ensurePip(vpy2, (c, a, o) => this.run(c, a, o))
              const args = ['-m', 'pip', 'install', '-r', filteredReq.file]
              if (pipIndex) {
                args.push('-i', pipIndex)
                try {
                  args.push('--trusted-host', new URL(pipIndex).hostname)
                } catch {
                  /* skip */
                }
                if (pipIndex !== OFFICIAL_PYPI) args.push('--extra-index-url', OFFICIAL_PYPI)
              }
              await this.run(vpy2, args, { timeout: EXEC_OPTS.timeout })
            }
          }
          try {
            await installReq()
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            // Retry once against official PyPI only — the mirror is the usual
            // reason a package "was not found in the package registry".
            if (pipIndex && pipIndex !== OFFICIAL_PYPI) {
              this.log(
                'requirements',
                `index ${pipIndex} failed (${msg.slice(0, 160)}) — retrying official PyPI`
              )
              try {
                if (uvComp?.path) {
                  await this.run(
                    uvComp.path,
                    [
                      'pip',
                      'install',
                      '--python',
                      vpy2,
                      '-r',
                      filteredReq.file,
                      '--index-url',
                      OFFICIAL_PYPI
                    ],
                    { timeout: EXEC_OPTS.timeout }
                  )
                } else {
                  await this.run(
                    vpy2,
                    [
                      '-m',
                      'pip',
                      'install',
                      '-r',
                      filteredReq.file,
                      '-i',
                      OFFICIAL_PYPI,
                      '--trusted-host',
                      'pypi.org'
                    ],
                    { timeout: EXEC_OPTS.timeout }
                  )
                }
              } catch (err2) {
                const msg2 = err2 instanceof Error ? err2.message : String(err2)
                // Source is already updated — do NOT roll it back. Deps are
                // retried via repairEnv / pip manually.
                throw new UpdateDepsFailedAfterSourceOk(
                  `Source updated, but requirements install failed: ${msg2.slice(0, 400)}. ` +
                    `Use "Repair env" (or pip install -r ${reqFile}) to retry.`
                )
              }
            } else {
              throw new UpdateDepsFailedAfterSourceOk(
                `Source updated, but requirements install failed: ${msg.slice(0, 400)}. ` +
                  `Use "Repair env" (or pip install -r ${reqFile}) to retry.`
              )
            }
          } finally {
            filteredReq.cleanup()
          }
          this.setStep(
            'requirements',
            'done',
            'requirements installed',
            undefined,
            'update.msgReqDone'
          )
        }
        this.assertNotCancelled()

        // 5. optional torch
        if (opts.torchChannel) {
          this.setStep('torch', 'running', opts.torchChannel, undefined, 'update.msgTorchRun')
          const vpy3 = resolveInstancePythonPath(config)
          const index = resolveTorchIndex(opts.torchChannel)
          const official = officialTorchIndex(opts.torchChannel)
          const installTorchWith = async (idx: string): Promise<void> => {
            // uv first (0.1.13): uv-created venvs need no seeded pip at all,
            // matching the installer/env rule. Falls back to ensurepip +
            // `python -m pip` exactly as before.
            const { ensurePip } = await import('./env')
            const { bootstrapService } = await import('./bootstrap')
            let uvPath: string | undefined
            try {
              const boot = await bootstrapService.ensure({
                kinds: ['uv'],
                downloadIfMissing: false
              })
              uvPath = boot.components.find((c) => c.kind === 'uv' && c.installed)?.path
            } catch {
              uvPath = undefined
            }
            if (uvPath) {
              await this.run(
                uvPath,
                [
                  'pip',
                  'install',
                  '--python',
                  vpy3,
                  '--upgrade',
                  '--reinstall',
                  'torch',
                  'torchvision',
                  'torchaudio',
                  '--index-url',
                  idx
                ],
                {
                  timeout: EXEC_OPTS.timeout
                }
              )
              return
            }
            await ensurePip(vpy3, (c, a, o) => this.run(c, a, o))
            await this.run(
              vpy3,
              pipArgs([
                '-m',
                'pip',
                'install',
                '--upgrade',
                '--force-reinstall',
                'torch',
                'torchvision',
                'torchaudio',
                '--index-url',
                idx
              ]),
              {
                timeout: EXEC_OPTS.timeout
              }
            )
          }
          try {
            await installTorchWith(index)
          } catch (err) {
            if (index === official) throw err
            this.log('torch', `index ${index} failed — retrying official`)
            await installTorchWith(official)
          }
          this.setStep('torch', 'done', opts.torchChannel, undefined, 'update.msgTorchDone')
        } else {
          this.setStep('torch', 'skipped', 'No torch channel requested')
        }
      }
      this.assertNotCancelled()

      // 6. verify — REAL launch, not a static Doctor report (0.2.5 WP5).
      this.setStep(
        'verify',
        'running',
        'Running real startup self-check…',
        undefined,
        'update.msgVerifyRun'
      )
      let verifyFailed = false
      try {
        const { instanceService } = await import('./instance')
        const check = await instanceService.runStartupSelfCheck(config.id)
        if (!check.ok) {
          verifyFailed = true
          this.log(
            'verify',
            `startup self-check failed (exit ${check.exitCode}): ${check.output.slice(-600)}`
          )
          this.setStep(
            'verify',
            'failed',
            `Startup self-check failed (exit ${check.exitCode})`,
            undefined,
            'update.msgVerifyFail'
          )
          throw new Error(
            `Update verification failed: ComfyUI did not start (exit ${check.exitCode}). The source was rolled back.`
          )
        }
        this.log('verify', 'startup self-check passed')
        this.setStep('verify', 'done', 'Startup self-check passed', undefined, 'update.msgVerifyOk')
        // The pin is now proven by a real launch; keep it for future tags.
        this.pendingArchivePin = null
      } catch (e) {
        if (!existsSync(join(comfyDir, 'main.py'))) throw e
        // A missing self-check runner is not proof of success either.
        verifyFailed = true
        this.setStep(
          'verify',
          'failed',
          `Startup self-check unavailable: ${e instanceof Error ? e.message : String(e)}`
        )
        throw e
      }

      // A cancel that landed during the health check must still win over the
      // success path (the old code overwrote it with status 'done').
      this.assertNotCancelled()
      // 7. done — cleanup backup only when everything succeeded.
      // Clear the journal FIRST: it used to survive until after an awaited
      // relaunch, so a crash in that window pointed at a deleted backup.
      if (!verifyFailed) this.clearJournal(comfyDir, config.id)
      this.setStep('rollback', 'skipped', 'Not needed')
      if (backupPath && backupKind === 'files' && !verifyFailed) {
        // 0.1.17 (review fix): a failed health check means the update is NOT
        // proven — keep the backup so the user can still roll back. Dropping it
        // here removed the only recovery point at exactly the wrong moment.
        try {
          rmSync(backupPath, { recursive: true, force: true })
        } catch {
          /* keep if cleanup fails */
        }
      }
      if (this.isCancelled) {
        // 0.1.18 (review): a cancel landing after the source was replaced must
        // not throw into the rollback path — that would undo a verified update.
        // Finish as done and say so in the log.
        this.log('done', 'Cancel arrived after the source update completed — finishing as done')
      } else if (opts.open && opts.open !== 'none') {
        try {
          const { instanceService } = await import('./instance')
          const info = await instanceService.launch(config.id, { open: opts.open })
          this.log('done', `relaunched at ${info.url || ''}`)
        } catch (e) {
          this.log('done', `relaunch failed: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      const doneMessage = verifyFailed
        ? 'Update complete — health check reported failures'
        : 'Update complete'
      this.setStep('done', 'done', doneMessage, undefined, 'update.msgDone')
      if (this.progress) {
        this.progress.status = 'done'
        this.progress.percent = 100
        this.progress.message = doneMessage
        this.progress.bytes = undefined
      }
      this.emitProgress(doneMessage)
      // 0.1.18 (WP3): a failed health check is not proof of a good update —
      // keep the journal so the rollback entry survives alongside the backup.
      if (verifyFailed && backupPath) {
        this.writeJournal({
          instanceId: config.id,
          comfyDir,
          backupPath,
          backupKind: backupKind || 'files',
          startedAt: Date.now(),
          status: 'verify-failed',
          nodeSnapshotId
        })
      }
      // Post-update node compatibility check — a source update can break
      // custom_nodes. Surface a summary notification (non-blocking).
      void this.postUpdateNodeCheck(config.id).catch(() => undefined)
    } catch (err) {
      // A stable archive whose source overlay never completed did not earn a
      // continuity pin. Once the source overlay succeeded, the tag bytes are
      // already proven/canonical — a later requirements/verify failure must
      // not open a new TOFU window for the next retry.
      if (sourceApplied) this.pendingArchivePin = null
      else this.clearUnverifiedArchivePin(comfyDir)
      const message = err instanceof Error ? err.message : String(err)
      // 0.1.18 (WP2): machine-readable cause for the renderer (localized hint).
      const errorCode = (err as { code?: string })?.code
      const cancelled = this.isCancelled || /cancelled/i.test(message)
      const depsFailed = err instanceof UpdateDepsFailedAfterSourceOk

      // 0.1.17 (WP4-3): decide by the real diff. A git tree counts as changed
      // when HEAD or the working status differs from the pre-fetch snapshot;
      // a zip tree counts as changed once the overlay was attempted. An
      // UpdateAbortedNoTreeChange label is not trusted over the real diff, and
      // when a snapshot is unavailable we must not assume "no change".
      let treeChanged = treeModified
      if (gitBefore) {
        const after = await this.snapshotGitTree(comfyDir).catch(() => null)
        treeChanged = after
          ? after.head !== gitBefore.head || after.status !== gitBefore.status
          : true
      } else if (overlayAttempted) {
        treeChanged = true
      } else if (fetchAttempted) {
        // Git fetch/checkout was attempted and the pre-fetch snapshot was
        // unavailable → assume the tree may have changed; performRollback's
        // dirty-tracked guard still protects user edits.
        treeChanged = true
      }
      if (depsFailed || !treeChanged) {
        // Nothing of ours to undo (pull failed before touching the tree), OR
        // the source update itself succeeded and only deps failed — rolling
        // the source back would throw away a good update.
        this.setStep(
          'rollback',
          'skipped',
          depsFailed
            ? 'Not needed — source update succeeded, only deps failed'
            : 'Not needed — source tree was not modified',
          undefined,
          'update.msgRollbackSkip'
        )
        if (this.progress) {
          // 0.1.17 (WP4): a user cancel stays `cancelled`, not `failed`.
          this.progress.status = cancelled ? 'cancelled' : 'failed'
          this.progress.error = cancelled
            ? 'Update cancelled'
            : depsFailed
              ? `${message} — source kept, run Repair env to fix dependencies`
              : message
          this.progress.message = this.progress.error
          this.progress.bytes = undefined
          const running = this.progress.steps.find((s) => s.status === 'running')
          if (running) {
            running.status = 'failed'
            running.detail = this.progress.error
            running.log.push('✗ ' + this.progress.error)
          }
          if (depsFailed) {
            this.log('done', 'Source kept — run Repair env to finish dependency install')
          }
        }
        // 0.1.18 (regression): an untouched tree must not leave a rollback
        // banner/backup behind — the journal was written before the fetch.
        if (!depsFailed && !treeChanged) {
          this.clearJournal(comfyDir, config.id)
          if (backupPath) {
            try {
              rmSync(backupPath, { recursive: true, force: true })
            } catch {
              /* keep if cleanup fails */
            }
          }
        }
        this.emitProgress(message)
        return
      }

      // rollback
      this.setStep('rollback', 'running', 'Rolling back…', undefined, 'update.msgRollback')
      let rollbackOk = false
      try {
        if (backupPath && backupKind && existsSync(backupPath)) {
          rollbackOk = await this.performRollback(comfyDir, backupPath, backupKind)
        } else {
          this.log('rollback', 'No backup available — nothing to roll back')
          rollbackOk = true
        }
      } catch (rbErr) {
        const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr)
        this.log('rollback', `rollback failed: ${rbMsg}`)
        if (this.progress) {
          this.progress.status = cancelled ? 'cancelled' : 'failed'
          this.progress.error = `${cancelled ? 'Update cancelled' : message}; rollback FAILED (${rbMsg}) — backup at ${backupPath || 'n/a'}`
          this.progress.errorCode = cancelled ? 'CANCELLED' : 'ROLLBACK_FAILED'
        }
        this.setStep('rollback', 'failed', rbMsg, undefined, 'update.msgRollbackFail', {
          path: backupPath || 'n/a'
        })
        this.emitProgress(this.progress?.error || message)
        return
      }
      if (rollbackOk) {
        this.setStep(
          'rollback',
          'done',
          'Rolled back to previous version',
          undefined,
          'update.msgRollback'
        )
        // 0.2.5 WP5: source rollback does not undo node updates. Restore the
        // versions recorded in the pre-update snapshot (git exact, registry
        // best-effort, local warned), and report partial failures honestly.
        if (nodeSnapshotId) {
          try {
            const { nodePackService } = await import('./nodePack')
            const nodeRollback = await nodePackService.restoreNodeVersions(
              nodeSnapshotId,
              config.id
            )
            this.log(
              'rollback',
              `node versions: restored ${nodeRollback.restored.length}, skipped ${nodeRollback.skipped.length}, failed ${nodeRollback.failed.length}`
            )
            for (const w of nodeRollback.warnings) this.log('rollback', `node warning: ${w}`)
            for (const f of nodeRollback.failed) {
              this.log('rollback', `node rollback failed: ${f.name}: ${f.error}`)
            }
          } catch (e) {
            this.log('rollback', `node version rollback failed: ${String(e)}`)
          }
        }
        // Back on the previous tree — nothing left to recover.
        this.clearJournal(comfyDir, config.id)
      } else {
        this.setStep(
          'rollback',
          'failed',
          'Rollback incomplete',
          undefined,
          'update.msgRollbackFail'
        )
      }
      if (this.progress) {
        this.progress.status = cancelled ? 'cancelled' : 'failed'
        this.progress.error = cancelled ? 'Update cancelled' : message
        this.progress.errorCode = cancelled ? 'CANCELLED' : errorCode
        this.progress.message = this.progress.error
        this.progress.bytes = undefined
        const running = this.progress.steps.find((s) => s.status === 'running')
        if (running) {
          running.status = 'failed'
          running.detail = this.progress.error
          running.log.push('✗ ' + this.progress.error)
        }
      }
      this.emitProgress(message)
    } finally {
      this.children.clear()
    }
  }

  /**
   * Copy every non-preserved core entry from src into dest (recursive).
   * 0.1.17 (WP4): a failed copy now aborts the update instead of being skipped.
   * A backup missing one locked file is exactly what makes a later rollback
   * "succeed" while leaving a half-updated tree behind.
   */
  private async copyCoreTree(
    src: string,
    dest: string,
    onProgress?: (done: number, total: number) => void
  ): Promise<number> {
    const entries = readdirSync(src).filter(
      (name) => !PRESERVE_ENTRIES.has(name) && !name.startsWith('.cp-backup-') && name !== '.git'
    )
    // Count files (not top-level entries) so the progress bar moves smoothly;
    // the return value stays "top-level entries copied" for existing callers.
    const total = onProgress
      ? entries.reduce((n, name) => n + countTreeEntries(join(src, name), false), 0)
      : 0
    let done = 0
    const copyEntry = async (from: string, to: string, name: string): Promise<void> => {
      try {
        const st = statSync(from)
        if (st.isDirectory()) {
          if (!existsSync(to)) mkdirSync(to, { recursive: true })
          for (const child of readdirSync(from)) {
            await copyEntry(join(from, child), join(to, child), `${name}/${child}`)
          }
        } else {
          copyFileSync(from, to)
          done++
          if (onProgress && (done % 25 === 0 || done === total)) onProgress(done, total)
          // 0.1.18 (WP3/F7): yield so the renderer/IPC never freezes behind a
          // multi-thousand-file backup, and cancel can be observed mid-copy.
          if (done % 50 === 0) await new Promise<void>((r) => setImmediate(r))
        }
      } catch (e) {
        throw new Error(
          `Backup failed at ${name}: ${e instanceof Error ? e.message : String(e)} — nothing was modified`
        )
      }
    }
    for (const name of entries) {
      this.assertNotCancelled()
      await copyEntry(join(src, name), join(dest, name), name)
    }
    if (onProgress) onProgress(total, total)
    return entries.length
  }

  /**
   * Stream the response body to disk so a multi-hundred-MB archive never
   * lands in one Buffer. Falls back to buffering when the fetch
   * implementation exposes no readable body.
   */
  private async streamBodyToFile(
    res: Response,
    dest: string,
    onChunk?: (chunk: Buffer) => void
  ): Promise<number> {
    const reader = res.body?.getReader()
    if (!reader) {
      const buf = Buffer.from(await res.arrayBuffer())
      onChunk?.(buf)
      writeFileSync(dest, buf)
      return buf.byteLength
    }
    const file = createWriteStream(dest)
    // 0.1.17 (WP4): a stream error used to surface as an unhandled 'error'
    // event on the write stream (crash) and leave a partial file behind.
    let writeError: Error | null = null
    file.on('error', (e) => {
      writeError = e
    })
    let received = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        this.assertNotCancelled()
        if (value) {
          const chunk = Buffer.from(value)
          onChunk?.(chunk)
          await new Promise<void>((resolve, reject) => {
            file.write(chunk, (err) => (err ? reject(err) : resolve()))
          })
          if (writeError) throw writeError
          received += chunk.byteLength
        }
      }
    } catch (e) {
      try {
        file.destroy()
      } catch {
        /* ignore */
      }
      try {
        rmSync(dest, { force: true })
      } catch {
        /* ignore */
      }
      throw e
    } finally {
      // 0.1.18 (regression): end(cb) on a DESTROYED writable never fires its
      // callback, so the old unconditional await hung every failed/cancelled
      // archive download forever (update stuck "running" until restart).
      if (!file.destroyed) {
        await new Promise<void>((resolve) => {
          const done = (): void => resolve()
          file.once('error', done)
          try {
            file.end(done)
          } catch {
            done()
          }
        })
      }
    }
    return received
  }

  /**
   * Overlay a fresh GitHub archive onto comfyDir WITHOUT touching preserved
   * user dirs. Files present in the archive replace their local counterparts;
   * files absent from the archive are left alone (we never delete unknown user
   * files — same safety stance as the installer debris guard).
   */
  private async fetchAndOverlayZip(comfyDir: string, stableTag?: string): Promise<void> {
    // 0.2.5 WP5: stable downloads the tag archive, nightly keeps master.
    const sourceUrl = stableTag
      ? `https://github.com/Comfy-Org/ComfyUI/archive/refs/tags/${encodeURIComponent(stableTag)}.zip`
      : 'https://github.com/Comfy-Org/ComfyUI/archive/refs/heads/master.zip'
    const url = applyGithubMirror(sourceUrl)
    if (!isSafeExternalUrl(url)) throw new Error('Blocked ComfyUI archive URL')
    const { session } = await import('electron')
    const tmpZip = join(dirname(comfyDir), `._comfyui_update_${Date.now()}.zip`)
    let staging: string | undefined
    // Single cleanup boundary: a cancel/failure after download but before the
    // extraction block used to leak the downloaded archive next to the install.
    try {
      const ac = new AbortController()
      this.fetches.add(ac)
      const hash = createHash('sha256')
      let res: Response
      let received = 0
      try {
        res = await session.defaultSession.fetch(url, {
          headers: { 'User-Agent': 'ComfyPilot/0.1' },
          // Abortable: cancel() must interrupt a 500 MB download immediately.
          signal: AbortSignal.any([ac.signal, AbortSignal.timeout(10 * 60 * 1000)])
        })
        if (!res.ok) throw new Error(`ComfyUI archive download failed: HTTP ${res.status}`)
        const total = Number(res.headers.get('content-length') || 0)
        // 0.1.17 (review fix): the controller used to leave `fetches` right after
        // the headers arrived, so cancel() could no longer abort the body — a
        // 500 MB download kept running to completion after the user cancelled.
        received = await this.streamBodyToFile(res, tmpZip, (chunk) => hash.update(chunk))
        this.setBytes({
          receivedBytes: received,
          totalBytes: total || received,
          speedBps: 0,
          label: 'ComfyUI archive'
        })
      } finally {
        this.fetches.delete(ac)
      }
      this.assertNotCancelled()
      const archiveSha = hash.digest('hex')
      if (stableTag) {
        // Tags are immutable: a different archive for the same tag means the
        // mirror/network substituted content. First download is TOFU.
        const pinned = readArchivePins(comfyDir)[stableTag]
        if (pinned && pinned.toLowerCase() !== String(archiveSha).toLowerCase()) {
          throw new Error(
            `Stable ComfyUI archive for ${stableTag} changed since its first verified download — refusing a possible mirror substitution`
          )
        }
        this.pendingArchivePin = { tag: stableTag, sha: archiveSha, existed: Boolean(pinned) }
      } else {
        this.log('fetch', 'Nightly archive follows master — no immutable-tag hash pin')
      }

      // Extract to a staging dir first, then overlay.
      staging = join(dirname(comfyDir), `._comfyui_staging_${Date.now()}`)
      mkdirSync(staging, { recursive: true })
      const { safeUnzip } = await import('./zipSafe')
      await safeUnzip(tmpZip, staging)
      this.assertNotCancelled()
      // flatten ComfyUI-master/
      let root = staging
      if (!existsSync(join(staging, 'main.py'))) {
        const entries = readdirSync(staging).filter((n) => !n.startsWith('.'))
        if (entries.length === 1) {
          const nested = join(staging, entries[0])
          if (statSync(nested).isDirectory() && existsSync(join(nested, 'main.py'))) {
            root = nested
          }
        }
      }
      if (!existsSync(join(root, 'main.py'))) throw new Error('Staged archive missing main.py')
      this.assertNotCancelled()
      // 0.1.18 (WP3 / L6): remember exactly which core files this archive
      // ships. Files that the PREVIOUS archive shipped but this one does not
      // (upstream renamed/deleted them) are removed — otherwise zip installs
      // accumulate dead modules forever and can shadow the new code.
      const nextFiles = this.listArchiveFiles(root)
      const previousFiles = this.readArchiveManifest(comfyDir)
      const overlaid = await this.overlayTree(
        root,
        comfyDir,
        true,
        () => this.running && this.isCancelled,
        (done, total) => this.setWork('fetch', done, total, `Overlaying ${done}/${total}`)
      )
      const pruned = this.pruneRemovedArchiveFiles(comfyDir, previousFiles, nextFiles)
      this.writeArchiveManifest(comfyDir, nextFiles)
      if (stableTag && this.pendingArchivePin && !this.pendingArchivePin.existed) {
        try {
          const pins = readArchivePins(comfyDir)
          pins[stableTag] = archiveSha
          writeArchivePins(comfyDir, pins)
          this.log('fetch', `TOFU-pinned ${stableTag} archive sha256 ${archiveSha.slice(0, 12)}…`)
        } catch (e) {
          this.log(
            'fetch',
            `Could not record the archive hash pin (update still verified): ${e instanceof Error ? e.message : String(e)}`
          )
        }
      }
      this.clearWork('fetch')
      this.log(
        'fetch',
        `overlaid ${overlaid} entries${pruned ? `, removed ${pruned} stale files` : ''}`
      )
    } finally {
      try {
        rmSync(tmpZip, { force: true })
      } catch {
        /* ignore */
      }
      if (staging) {
        try {
          rmSync(staging, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      this.setBytes(undefined)
    }
  }

  /**
   * Copy src → dest. PRESERVE_ENTRIES are skipped **only at the top level**
   * (`topLevel=true`) so nested core packages like `comfy/ldm/models/` are
   * still updated — those share a name with user-data dirs but are source code.
   */
  private async overlayTree(
    src: string,
    dest: string,
    topLevel = true,
    shouldStop?: () => boolean,
    onProgress?: (done: number, total: number) => void
  ): Promise<number> {
    // Count first so progress has a real denominator; both walks are cheap
    // (stat-free dirent reads) compared with the copy they drive.
    const total = onProgress ? countTreeEntries(src, topLevel) : 0
    let copied = 0
    let visited = 0
    const tick = (n: number): void => {
      visited += n
      if (onProgress && (visited % 25 === 0 || visited === total)) onProgress(visited, total)
    }
    const walk = async (from: string, to: string, top: boolean): Promise<void> => {
      for (const name of readdirSync(from)) {
        // 0.1.17 (review fix): cancel during a 3000-file overlay must stop the
        // copy, not finish it and then roll back. Only the update run passes the
        // predicate — direct callers (tests, tooling) are not tied to a run.
        if (shouldStop?.()) throw new Error('Update cancelled')
        if (top && PRESERVE_ENTRIES.has(name)) continue
        const srcPath = join(from, name)
        const dstPath = join(to, name)
        try {
          const st = statSync(srcPath)
          if (st.isDirectory()) {
            // Recursively overlay directory contents; create if missing.
            if (!existsSync(dstPath)) mkdirSync(dstPath, { recursive: true })
            await walk(srcPath, dstPath, false)
          } else {
            copyFileSync(srcPath, dstPath)
            copied++
            tick(1)
          }
          // 0.1.18 (WP3/F7): yield to the event loop every 50 files so IPC
          // stays responsive and cancel is observed mid-tree, not after.
          if (copied % 50 === 0) await new Promise<void>((r) => setImmediate(r))
        } catch (e) {
          // 0.1.17 (WP4): a partially overlaid tree must fail loudly — the caller
          // still has the backup and will roll back.
          throw new Error(
            `Overlay failed at ${name}: ${e instanceof Error ? e.message : String(e)}`
          )
        }
      }
    }
    await walk(src, dest, topLevel)
    if (onProgress) onProgress(total, total)
    return copied
  }

  /**
   * Relative POSIX paths of every file in a staged archive, skipping the
   * preserved user dirs at the top level. Used as the "what upstream ships"
   * manifest for the next update.
   */
  private listArchiveFiles(root: string): string[] {
    const out: string[] = []
    const walk = (dir: string, prefix: string): void => {
      let names: string[] = []
      try {
        names = readdirSync(dir)
      } catch {
        return
      }
      for (const name of names) {
        if (prefix === '' && PRESERVE_ENTRIES.has(name)) continue
        if (name === '.git') continue
        const abs = join(dir, name)
        const rel = prefix ? `${prefix}/${name}` : name
        try {
          const st = statSync(abs)
          if (st.isDirectory()) walk(abs, rel)
          else out.push(rel)
        } catch {
          /* unreadable entry → not part of the manifest */
        }
      }
    }
    walk(root, '')
    out.sort()
    return out
  }

  private archiveManifestPath(comfyDir: string): string {
    return join(comfyDir, '.comfypilot-archive.json')
  }

  private readArchiveManifest(comfyDir: string): string[] {
    try {
      const file = this.archiveManifestPath(comfyDir)
      if (!existsSync(file)) return []
      const raw = JSON.parse(readFileSync(file, 'utf-8')) as unknown
      if (!Array.isArray(raw)) return []
      return raw.filter(
        (p): p is string =>
          typeof p === 'string' &&
          p.length > 0 &&
          !p.startsWith('/') &&
          !p.startsWith('\\') &&
          !p.includes('..') &&
          !p.includes('\0')
      )
    } catch {
      return []
    }
  }

  private writeArchiveManifest(comfyDir: string, files: string[]): void {
    try {
      writeFileSync(this.archiveManifestPath(comfyDir), JSON.stringify(files), 'utf-8')
    } catch (e) {
      // The manifest only improves the NEXT update; never fail an applied
      // update because the bookkeeping file could not be written.
      this.log('fetch', `archive manifest write failed: ${e instanceof Error ? e.message : e}`)
    }
  }

  /**
   * Delete core files that the previous archive shipped and the new one does
   * not. Only manifest-listed paths are ever touched, and only inside the
   * install dir; empty parent dirs are pruned bottom-up.
   */
  private pruneRemovedArchiveFiles(comfyDir: string, previous: string[], next: string[]): number {
    if (!previous.length) return 0
    const keep = new Set(next)
    const root = resolve(comfyDir)
    const dirs = new Set<string>()
    let removed = 0
    for (const rel of previous) {
      if (keep.has(rel)) continue
      const abs = resolve(root, rel)
      if (!abs.startsWith(root + sep)) continue
      const top = rel.split('/')[0]
      if (PRESERVE_ENTRIES.has(top) || top === '.git') continue
      try {
        if (!existsSync(abs)) continue
        rmSync(abs, { force: true })
        removed++
        let dir = dirname(abs)
        while (dir.startsWith(root + sep) && dir !== root) {
          dirs.add(dir)
          dir = dirname(dir)
        }
      } catch (e) {
        this.log(
          'fetch',
          `stale file cleanup failed at ${rel}: ${e instanceof Error ? e.message : e}`
        )
      }
    }
    // Deepest-first so a directory emptied by this pass disappears.
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      try {
        if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir)
      } catch {
        /* non-empty or busy → keep it */
      }
    }
    return removed
  }

  /** Restore the instance env marker saved next to a backup (if present). */
  private restoreEnvMarkerFromBackup(comfyDir: string, backupPath: string): void {
    const snapshot = join(backupPath, 'env-marker.json')
    if (!existsSync(snapshot)) return
    try {
      const parsed = JSON.parse(readFileSync(snapshot, 'utf-8')) as {
        exists?: boolean
        content?: string | null
      }
      const markerFile = instanceEnvMarkerFile(comfyDir)
      if (parsed.exists && typeof parsed.content === 'string') {
        writeFileAtomic(markerFile, parsed.content)
      } else if (!parsed.exists) {
        rmSync(markerFile, { force: true })
      }
    } catch (e) {
      this.log(
        'rollback',
        `env marker restore skipped: ${e instanceof Error ? e.message : String(e)}`
      )
    }
  }

  /**
   * Rollback. Never goes through `this.run()` — a cancelled update must still
   * be able to restore the previous state (otherwise cancel leaves a half-
   * updated tree with no way back).
   */
  private async performRollback(
    comfyDir: string,
    backupPath: string,
    kind: 'git' | 'files'
  ): Promise<boolean> {
    if (kind === 'git') {
      const shaFile = join(backupPath, 'HEAD')
      if (!existsSync(shaFile)) throw new Error('Backup HEAD missing')
      const sha = readFileSync(shaFile, 'utf-8').trim()
      const gitBin = resolveGitBinary()
      // Refuse `reset --hard` when TRACKED files differ from HEAD — those are
      // usually the user's local edits (the very reason a pull fails).
      // Untracked files (cache, our own artifacts) must NOT block rollback.
      const status = await this.runRaw(gitBin, ['-C', comfyDir, 'status', '--porcelain', '-uno'], {
        timeout: 15000
      }).catch(() => '')
      if (status.trim()) {
        this.log(
          'rollback',
          'Working tree has uncommitted changes to tracked files — refusing git reset --hard to avoid destroying local edits. ' +
            `Manual recovery: git -C ${comfyDir} reset --hard ${sha}`
        )
        throw new Error(
          `Rollback refused: uncommitted local changes in ${comfyDir}. ` +
            `Your edits were NOT destroyed. To force: git -C ${comfyDir} reset --hard ${sha}`
        )
      }
      await this.runRaw(gitBin, ['-C', comfyDir, 'reset', '--hard', sha], { timeout: 60000 })
      this.log('rollback', `git reset --hard ${sha}`)
      this.restoreEnvMarkerFromBackup(comfyDir, backupPath)
      return true
    }
    // files: restore every entry from backup over the install (preserved dirs untouched
    // because they were never copied into the backup).
    const manifestFile = join(backupPath, 'manifest.json')
    if (!existsSync(manifestFile)) throw new Error('Backup manifest missing')
    // 0.1.17 (WP4): symmetric restore — delete core files the update ADDED and
    // the backup does not contain, otherwise "rolled back" still has new code.
    const inventoryFile = join(backupPath, 'inventory.json')
    if (existsSync(inventoryFile)) {
      let inventory: string[] = []
      try {
        inventory = JSON.parse(readFileSync(inventoryFile, 'utf-8')) as string[]
      } catch {
        inventory = readdirSync(backupPath).filter(
          (n) => n !== 'manifest.json' && n !== 'inventory.json' && n !== 'env-marker.json'
        )
      }
      const kept = new Set(inventory)
      let removed = 0
      for (const name of readdirSync(comfyDir)) {
        if (PRESERVE_ENTRIES.has(name) || name === '.git' || name.startsWith('.cp-')) continue
        if (kept.has(name)) continue
        try {
          rmSync(join(comfyDir, name), { recursive: true, force: true })
          removed++
        } catch (e) {
          throw new Error(`rollback cleanup ${name}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      if (removed) this.log('rollback', `removed ${removed} entries added by the update`)
    }
    for (const name of readdirSync(backupPath)) {
      if (name === 'manifest.json' || name === 'inventory.json' || name === 'env-marker.json') {
        continue
      }
      const from = join(backupPath, name)
      const to = join(comfyDir, name)
      try {
        const st = statSync(from)
        if (st.isDirectory()) {
          rmSync(to, { recursive: true, force: true })
          cpSync(from, to, { recursive: true })
        } else {
          copyFileSync(from, to)
        }
      } catch (e) {
        throw new Error(`restore ${name}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    this.log('rollback', 'core files restored from backup')
    this.restoreEnvMarkerFromBackup(comfyDir, backupPath)
    return true
  }

  /** Post-update node compatibility check — surfaces issues as a notification. */
  private async postUpdateNodeCheck(instanceId: string): Promise<void> {
    try {
      const { nodePackService } = await import('./nodePack')
      const packs = nodePackService.list(instanceId)
      if (!packs.length) return
      let errorCount = 0
      let warnCount = 0
      for (const p of packs) {
        try {
          const issues = await nodePackService.checkIssues(p.name, instanceId)
          for (const i of issues) {
            if (i.severity === 'error') errorCount++
            else if (i.severity === 'warning') warnCount++
          }
        } catch {
          /* per-pack check is best-effort */
        }
      }
      if (errorCount > 0 || warnCount > 0) {
        const { broadcastNotification } = await import('../ipc/handlers')
        broadcastNotification({
          type: errorCount > 0 ? 'warning' : 'info',
          title: 'Node compatibility after update',
          titleKey: 'notify.postUpdateNodeCheck',
          message: `${errorCount} error(s), ${warnCount} warning(s) across ${packs.length} node pack(s)`,
          duration: 8000
        })
      }
    } catch {
      /* non-fatal */
    }
  }
}

export const comfyUpdaterService = new ComfyUpdaterService()
