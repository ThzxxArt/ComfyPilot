import { execFile } from 'child_process'
import { promisify } from 'util'
import { join, isAbsolute, normalize, resolve, dirname, basename, sep } from 'path'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync
} from 'fs'
import {
  isPathInside,
  isWinReservedName,
  normalizePathEverySegment,
  normalizePathSegment
} from './security'

const execFileAsync = promisify(execFile)
const EXEC = { timeout: 60000, windowsHide: true, maxBuffer: 20 * 1024 * 1024 } as const

export const MAX_ZIP_ENTRIES = 50_000
export const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024

async function listZipEntriesRaw(zipPath: string): Promise<string[]> {
  if (process.platform === 'win32') {
    const ps = [
      "$ErrorActionPreference='Stop'",
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `$z=[System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}')`,
      '$z.Entries | ForEach-Object { $_.FullName }',
      '$z.Dispose()'
    ].join(';')
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', ps], EXEC)
    return stdout.split(/\r?\n/).filter((s) => s.length > 0)
  }
  try {
    const { stdout } = await execFileAsync('unzip', ['-Z1', zipPath], EXEC)
    return stdout.split(/\r?\n/).filter((s) => s.length > 0)
  } catch {
    const { stdout } = await execFileAsync('zipinfo', ['-1', zipPath], EXEC)
    return stdout.split(/\r?\n/).filter((s) => s.length > 0)
  }
}

/** List zip entry names without extracting. */
export async function listZipEntries(zipPath: string): Promise<string[]> {
  const raw = await listZipEntriesRaw(zipPath)
  return raw.map((s) => s.trim()).filter(Boolean)
}

/** Returns null if safe, otherwise the offending entry. */
export function findZipSlipEntry(entries: string[]): string | null {
  for (const entry of entries) {
    if (!entry) continue
    // eslint-disable-next-line no-control-regex -- NUL/control characters must be rejected
    if (/[\x00-\x1f\x7f]/.test(entry)) return entry
    // Leading/trailing whitespace is ambiguous across unzip tools/Windows,
    // so reject it instead of silently extracting a different name.
    if (entry !== entry.trim()) return entry
    if (isAbsolute(entry)) return entry
    if (/^[a-zA-Z]:/.test(entry)) return entry
    // Raw parent hops including `.. ` / `..` / `../`
    if (/(^|[\\/])\.\.[\\/]*/.test(entry)) return entry

    // Per-segment Win32 checks: reserved device names, trailing dot/space, empties
    const segments = entry.split(/[\\/]/)
    while (segments.length && segments[segments.length - 1] === '') segments.pop()
    for (const seg of segments) {
      if (seg === '.') continue
      if (seg === '') return entry
      if (normalizePathSegment(seg) !== seg) return entry
      if (isWinReservedName(seg)) return entry
    }

    // After per-segment normalize any remaining `..` is a hop
    const normalized = normalizePathEverySegment(entry)
    if (normalized.split(/[\\/]+/).some((s) => s === '..')) return entry
  }
  return null
}

/**
 * Best-effort ZIP32 central-directory probe for entry count + declared total
 * uncompressed size. Used only as a conservative bomb guard; unparseable
 * archives (ZIP64, mocks, non-zip test fixtures) fall back to the external
 * listing checks rather than failing open on the path checks.
 */
interface ZipCentralStats {
  entries: number
  totalBytes: number
  symlinkEntry?: string
  specialEntry?: string
}

function inspectZipCentralDirectory(zipPath: string): ZipCentralStats | null {
  let fd: number | undefined
  try {
    fd = openSync(zipPath, 'r')
    const fileSize = fstatSync(fd).size
    if (fileSize < 22) return null
    const tailLen = Math.min(fileSize, 22 + 0xffff)
    const tail = Buffer.alloc(tailLen)
    readSync(fd, tail, 0, tailLen, fileSize - tailLen)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return null
    const entries = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null
    if (cdOffset + cdSize > fileSize || cdSize > 64 * 1024 * 1024) return null
    const cd = Buffer.alloc(cdSize)
    if (cdSize > 0) readSync(fd, cd, 0, cdSize, cdOffset)
    let pos = 0
    let count = 0
    let totalBytes = 0
    let symlinkEntry: string | undefined
    let specialEntry: string | undefined
    while (pos + 46 <= cd.length && cd.readUInt32LE(pos) === 0x02014b50) {
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const commentLen = cd.readUInt16LE(pos + 32)
      const uncompressed = cd.readUInt32LE(pos + 24)
      if (uncompressed === 0xffffffff) return null
      // Reject POSIX symlink / device entries up front: unzip honours the
      // Unix mode bits, while PowerShell/Expand-Archive silently writes them
      // as plain files. Rejecting regardless of platform keeps behaviour
      // identical and blocks symlink escapes before extraction.
      const unixType = (cd.readUInt32LE(pos + 38) >>> 16) & 0xf000
      if (unixType !== 0 && unixType !== 0x8000 && unixType !== 0x4000) {
        const name = cd.subarray(pos + 46, Math.min(cd.length, pos + 46 + nameLen)).toString('utf8')
        if (unixType === 0xa000) symlinkEntry ??= name
        else specialEntry ??= name
      }
      totalBytes += uncompressed
      count += 1
      if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        return {
          entries: Math.max(entries, count),
          totalBytes,
          symlinkEntry,
          specialEntry
        }
      }
      pos += 46 + nameLen + extraLen + commentLen
    }
    return {
      entries: Math.max(entries, count),
      totalBytes,
      symlinkEntry,
      specialEntry
    }
  } catch {
    return null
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

export async function assertZipSafe(zipPath: string): Promise<void> {
  const entries = await listZipEntriesRaw(zipPath)
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`Zip-slip blocked (too many entries: ${entries.length})`)
  }
  const bad = findZipSlipEntry(entries)
  if (bad) {
    throw new Error(`Zip-slip blocked (entry: ${bad.slice(0, 120)})`)
  }
  const stats = inspectZipCentralDirectory(zipPath)
  if (stats) {
    if (stats.symlinkEntry !== undefined) {
      throw new Error(`Zip-slip blocked (symlink entry: ${stats.symlinkEntry.slice(0, 120)})`)
    }
    if (stats.specialEntry !== undefined) {
      throw new Error(
        `Zip-slip blocked (unsupported special entry: ${stats.specialEntry.slice(0, 120)})`
      )
    }
    if (stats.entries > MAX_ZIP_ENTRIES) {
      throw new Error(`Zip-slip blocked (too many entries: ${stats.entries})`)
    }
    if (stats.totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('Zip-slip blocked (uncompressed size too large)')
    }
  }
}

function isMissingPathError(e: unknown): boolean {
  const err = e as NodeJS.ErrnoException | undefined
  return (
    err?.code === 'ENOENT' ||
    err?.code === 'ENOTDIR' ||
    /ENOENT|ENOTDIR/.test(String(err?.message || ''))
  )
}

function lstatOrNull(target: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(target)
  } catch (e) {
    if (isMissingPathError(e)) return null
    throw e
  }
}

interface StagedMergeItem {
  src: string
  dst: string
  dir: boolean
  mode: number
}

/**
 * Merge a validated staging tree into an existing destination without
 * following symlinks or deleting unrelated pre-existing files. All conflicts
 * are checked before any write so a rejected merge leaves destDir untouched.
 */
/** Exported for focused tests; callers must use safeUnzip. */
export function mergeStagedTree(staging: string, destDir: string): void {
  const items: StagedMergeItem[] = []

  const inspectDestination = (relParts: string[], wantDir: boolean): void => {
    let current = destDir
    for (let i = 0; i < relParts.length; i++) {
      current = join(current, relParts[i])
      const st = lstatOrNull(current)
      if (!st) return
      if (st.isSymbolicLink()) {
        throw new Error(`Zip-slip blocked (destination symlink: ${current.slice(0, 120)})`)
      }
      // Ancestor directories are validated when `collect` visits their own
      // staging entry; only the entry itself needs a type check here.
      if (i !== relParts.length - 1) continue
      if (wantDir) {
        if (!st.isDirectory()) {
          throw new Error(`Zip-slip blocked (destination conflict: ${current.slice(0, 120)})`)
        }
      } else {
        if (st.isDirectory()) {
          throw new Error(`Zip-slip blocked (destination conflict: ${current.slice(0, 120)})`)
        }
        if (!st.isFile()) {
          throw new Error(`Zip-slip blocked (destination special file: ${current.slice(0, 120)})`)
        }
      }
    }
  }

  const collect = (srcDir: string, relParts: string[]): void => {
    for (const name of readdirSync(srcDir)) {
      const src = join(srcDir, name)
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(src)
      } catch (e) {
        if (isMissingPathError(e)) continue
        throw e
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Zip-slip blocked (symlink: ${src.slice(0, 120)})`)
      }
      const rel = [...relParts, name]
      const dst = join(destDir, ...rel)
      if (st.isDirectory()) {
        inspectDestination(rel, true)
        items.push({ src, dst, dir: true, mode: st.mode })
        collect(src, rel)
      } else if (st.isFile()) {
        inspectDestination(rel, false)
        items.push({ src, dst, dir: false, mode: st.mode })
      } else {
        throw new Error(`Zip-slip blocked (unsupported entry: ${rel.join('/').slice(0, 120)})`)
      }
    }
  }

  collect(staging, [])
  for (const item of items) {
    if (item.dir) {
      mkdirSync(item.dst, { recursive: true, mode: item.mode })
    } else {
      mkdirSync(dirname(item.dst), { recursive: true })
      const existing = lstatOrNull(item.dst)
      if (existing && existing.isSymbolicLink()) {
        throw new Error(`Zip-slip blocked (destination symlink: ${item.dst.slice(0, 120)})`)
      }
      copyFileSync(item.src, item.dst)
    }
  }
}

/** Returns true when staging was renamed onto a fresh destination. */
function commitStagedTree(staging: string, destDir: string): boolean {
  const destStat = lstatOrNull(destDir)
  if (!destStat) {
    renameSync(staging, destDir)
    return true
  }
  if (destStat.isSymbolicLink()) {
    throw new Error(`Zip-slip blocked (destination symlink: ${destDir.slice(0, 120)})`)
  }
  if (!destStat.isDirectory()) {
    throw new Error(`Zip-slip blocked (destination is not a directory)`)
  }
  mergeStagedTree(staging, destDir)
  return false
}

/**
 * Extract into a unique sibling staging directory, validate the extracted
 * tree, then atomically move/merge into destDir. Failure cleanup only ever
 * removes staging — pre-existing destDir contents are never deleted.
 */
export async function safeUnzip(zipPath: string, destDir: string): Promise<void> {
  await assertZipSafe(zipPath)

  const dest = resolve(destDir)
  const parent = dirname(dest)
  mkdirSync(parent, { recursive: true })
  const staging = mkdtempSync(join(parent, `.${basename(dest)}.unzip-`))
  try {
    if (process.platform === 'win32') {
      // Extract with the .NET ZipFile API directly. The Expand-Archive cmdlet
      // wraps this anyway but can surface failures as non-terminating errors
      // (exit code 0, empty staging); ErrorActionPreference=Stop plus the
      // 2-arg overload (staging is always fresh/empty) avoids both that and
      // PowerShell 5.1's 3-arg overload binding `$true` to Encoding.
      const ps = [
        "$ErrorActionPreference='Stop'",
        'Add-Type -AssemblyName System.IO.Compression.FileSystem',
        `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${staging.replace(/'/g, "''")}')`
      ].join(';')
      await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], EXEC)
    } else {
      await execFileAsync('unzip', ['-o', zipPath, '-d', staging], EXEC)
    }

    assertExtractedInside(staging)
    const renamed = commitStagedTree(staging, dest)
    if (!renamed) {
      try {
        rmSync(staging, { recursive: true, force: true })
      } catch {
        /* staging cleanup is best effort */
      }
    }
  } catch (err) {
    try {
      rmSync(staging, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    throw err
  }
}

/**
 * Post-extract containment walk (defense in depth).
 *
 * 0.1.17 (WP8): exported so the tarball path in bootstrap gets the same check
 * instead of owning a second, drifting copy. Throws after removing the tree:
 * a half-extracted runtime must not survive.
 */
export function assertExtractedInside(destDir: string): void {
  const stack = [destDir]
  const visited = new Set<string>()
  const markReal = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  visited.add(markReal(destDir))
  while (stack.length) {
    const dir = stack.pop()!
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (!isPathInside(full, destDir)) {
        try {
          rmSync(destDir, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
        throw new Error(`Zip-slip blocked (escaped: ${full.slice(0, 120)})`)
      }
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      // Symlinks can escape the tree or form directory loops — treat as unsafe
      if (st.isSymbolicLink()) {
        try {
          rmSync(destDir, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
        throw new Error(`Zip-slip blocked (symlink: ${full.slice(0, 120)})`)
      }
      if (st.isDirectory()) {
        const key = markReal(full)
        if (visited.has(key)) continue
        visited.add(key)
        stack.push(full)
      }
    }
  }
}

export function joinInside(root: string, ...parts: string[]): string {
  const target = normalize(resolve(root, ...parts.map((p) => normalizePathEverySegment(p))))
  if (!isPathInside(target, root)) throw new Error('Path escapes root')
  return target
}

export { existsSync, sep }
