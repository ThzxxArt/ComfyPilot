/**
 * Shared read-modify-write helpers for `.comfypilot-env.json`.
 *
 * The marker is written by several subsystems (installer, migration, env
 * repair, updater): an environment writer knows `venvPath`/`pythonVersion`,
 * while the updater stamps provenance such as `comfyVersion`/`comfyChannel`.
 * Rewriting the whole file from one subsystem used to drop every field the
 * other subsystems owned. All writes now merge into the existing record and
 * replace the file atomically (temp file + rename) so a crash mid-write never
 * leaves a truncated JSON marker (which would silently disable launch/audit
 * consistency checks).
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'

export type EnvMarker = Record<string, unknown>

/** Parse an env marker, returning `{}` when missing, corrupt or not an object. */
export function readEnvMarker(file: string): EnvMarker {
  try {
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return { ...(parsed as EnvMarker) }
  } catch {
    return {}
  }
}

/** Write text atomically: write a sibling temp file, then rename over target. */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  try {
    writeFileSync(tmp, content, 'utf-8')
    renameSync(tmp, file)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* best-effort cleanup */
    }
    throw err
  }
}

/**
 * Merge `patch` into the marker at `file`, preserving every unknown/existing
 * field. A key set to `undefined` is removed (JSON cannot represent undefined;
 * the updater uses this to clear a stale `comfyCommit` on zip installs).
 */
export function mergeEnvMarker(file: string, patch: EnvMarker): EnvMarker {
  const current = readEnvMarker(file)
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete current[key]
    else current[key] = value
  }
  writeFileAtomic(file, JSON.stringify(current, null, 2))
  return current
}
