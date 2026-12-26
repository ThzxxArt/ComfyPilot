import { afterEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { crc32 } from 'zlib'
import { execFileSync } from 'child_process'
import {
  MAX_ZIP_UNCOMPRESSED_BYTES,
  assertZipSafe,
  mergeStagedTree,
  safeUnzip
} from '../../src/main/services/zipSafe'

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cp-zipsafe-'))
  roots.push(root)
  return root
}

function buildZip(
  entries: Array<{ name: string; content: string; mode?: number; declaredSize?: number }>
): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf-8')
    const data = Buffer.from(entry.content, 'utf-8')
    const crc = crc32(data) >>> 0
    const size = entry.declaredSize ?? data.length
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    name.copy(local, 30)
    locals.push(local, data)

    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centrals.push(central)
    offset += local.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

function writeZip(path: string, entries: Parameters<typeof buildZip>[0]): string {
  writeFileSync(path, buildZip(entries))
  return path
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

describe('safeUnzip staging (0.2.7 WP3)', () => {
  it('extracts into a new destination and atomically moves it into place', async () => {
    const root = tempRoot()
    const zip = writeZip(join(root, 'ok.zip'), [
      { name: 'a.txt', content: 'alpha' },
      { name: 'sub/b.txt', content: 'beta' }
    ])
    const dest = join(root, 'dest')
    await safeUnzip(zip, dest)
    expect(readFileSync(join(dest, 'a.txt'), 'utf-8')).toBe('alpha')
    expect(readFileSync(join(dest, 'sub', 'b.txt'), 'utf-8')).toBe('beta')
    expect(readdirSync(root).filter((n) => n.includes('.unzip-'))).toEqual([])
  })

  it('merges into an existing destination while preserving unrelated canary files', async () => {
    const root = tempRoot()
    const zip = writeZip(join(root, 'merge.zip'), [
      { name: 'a.txt', content: 'new' },
      { name: 'sub/b.txt', content: 'beta' }
    ])
    const dest = join(root, 'dest')
    mkdirSync(join(dest, 'sub'), { recursive: true })
    writeFileSync(join(dest, 'canary.txt'), 'keep-me')
    writeFileSync(join(dest, 'a.txt'), 'old')
    writeFileSync(join(dest, 'sub', 'old.txt'), 'old-sub')
    await safeUnzip(zip, dest)
    expect(readFileSync(join(dest, 'canary.txt'), 'utf-8')).toBe('keep-me')
    expect(readFileSync(join(dest, 'sub', 'old.txt'), 'utf-8')).toBe('old-sub')
    expect(readFileSync(join(dest, 'a.txt'), 'utf-8')).toBe('new')
    expect(readFileSync(join(dest, 'sub', 'b.txt'), 'utf-8')).toBe('beta')
    expect(readdirSync(root).filter((n) => n.includes('.unzip-'))).toEqual([])
  })

  it('keeps pre-existing destDir contents intact when post-extract validation fails', async () => {
    const root = tempRoot()
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret')
    const zip = writeZip(join(root, 'symlink.zip'), [
      { name: 'link', content: outside, mode: 0o120777 },
      { name: 'ok.txt', content: 'new' }
    ])
    const dest = join(root, 'dest')
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(dest, 'canary.txt'), 'must-survive')

    await expect(safeUnzip(zip, dest)).rejects.toThrow(/symlink/i)
    expect(readFileSync(join(dest, 'canary.txt'), 'utf-8')).toBe('must-survive')
    expect(existsSync(join(dest, 'ok.txt'))).toBe(false)
    expect(readdirSync(root).filter((n) => n.includes('.unzip-'))).toEqual([])
  })

  it('rejects a zip-slip archive without touching an existing destination', async () => {
    const root = tempRoot()
    const zip = writeZip(join(root, 'slip.zip'), [{ name: '../evil.txt', content: 'bad' }])
    const dest = join(root, 'dest')
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(dest, 'canary.txt'), 'must-survive')
    await expect(safeUnzip(zip, dest)).rejects.toThrow(/Zip-slip/i)
    expect(readFileSync(join(dest, 'canary.txt'), 'utf-8')).toBe('must-survive')
    expect(readdirSync(root).filter((n) => n.includes('.unzip-'))).toEqual([])
  })

  it('refuses to overwrite or follow a symlink inside an existing destination', async () => {
    const root = tempRoot()
    const outside = join(root, 'target.txt')
    writeFileSync(outside, 'unchanged')
    const zip = writeZip(join(root, 'conflict.zip'), [{ name: 'a.txt', content: 'pwn' }])
    const dest = join(root, 'dest')
    mkdirSync(dest, { recursive: true })
    try {
      symlinkSync(outside, join(dest, 'a.txt'))
    } catch {
      return // platform without symlink permission
    }
    await expect(safeUnzip(zip, dest)).rejects.toThrow(/symlink/i)
    expect(readFileSync(outside, 'utf-8')).toBe('unchanged')
    expect(readFileSync(join(dest, 'a.txt'), 'utf-8')).toBe('unchanged')
    expect(readdirSync(root).filter((n) => n.includes('.unzip-'))).toEqual([])
  })

  it('rejects archives whose declared uncompressed size is beyond the limit', async () => {
    const root = tempRoot()
    const zip = writeZip(join(root, 'bomb.zip'), [
      { name: 'small.txt', content: 'x', declaredSize: MAX_ZIP_UNCOMPRESSED_BYTES + 1 }
    ])
    await expect(assertZipSafe(zip)).rejects.toThrow(/uncompressed size too large/i)
  })

  it('rejects a destination that is a regular file or symlink', async () => {
    const root = tempRoot()
    const zip = writeZip(join(root, 'ok.zip'), [{ name: 'a.txt', content: 'x' }])
    const fileDest = join(root, 'file-dest')
    writeFileSync(fileDest, 'not a directory')
    await expect(safeUnzip(zip, fileDest)).rejects.toThrow(/not a directory/i)

    const realDir = join(root, 'real-dir')
    mkdirSync(realDir)
    const linkDest = join(root, 'link-dest')
    try {
      symlinkSync(realDir, linkDest)
    } catch {
      return
    }
    await expect(safeUnzip(zip, linkDest)).rejects.toThrow(/destination symlink/i)
    expect(existsSync(join(realDir, 'a.txt'))).toBe(false)
  })

  it('rejects destination type conflicts before writing anything', async () => {
    const root = tempRoot()
    const zip = writeZip(join(root, 'conflict.zip'), [
      { name: 'sub/', content: '', mode: 0o040755 },
      { name: 'sub/a.txt', content: 'x' },
      { name: 'other/b.txt', content: 'y' }
    ])
    const dest = join(root, 'dest')
    mkdirSync(join(dest, 'other'), { recursive: true })
    writeFileSync(join(dest, 'sub'), 'file blocks directory')
    writeFileSync(join(dest, 'other', 'b.txt'), 'old')
    // File-vs-directory conflict in either direction.
    await expect(safeUnzip(zip, dest)).rejects.toThrow(/destination conflict/i)
    expect(readFileSync(join(dest, 'other', 'b.txt'), 'utf-8')).toBe('old')

    const dest2 = join(root, 'dest2')
    mkdirSync(join(dest2, 'sub', 'a.txt'), { recursive: true })
    writeFileSync(join(dest2, 'keep.txt'), 'keep')
    const zip2 = writeZip(join(root, 'conflict2.zip'), [{ name: 'sub', content: 'file-vs-dir' }])
    await expect(safeUnzip(zip2, dest2)).rejects.toThrow(/destination conflict/i)
    expect(readFileSync(join(dest2, 'keep.txt'), 'utf-8')).toBe('keep')
    expect(existsSync(join(dest2, 'sub', 'a.txt'))).toBe(true)

    // An ancestor that exists as a file blocks a nested archive path.
    const dest3 = join(root, 'dest3')
    mkdirSync(dest3, { recursive: true })
    writeFileSync(join(dest3, 'other'), 'not-a-dir')
    await expect(
      safeUnzip(writeZip(join(root, 'nested.zip'), [{ name: 'other/b.txt', content: 'y' }]), dest3)
    ).rejects.toThrow(/destination conflict/i)
    expect(readFileSync(join(dest3, 'other'), 'utf-8')).toBe('not-a-dir')
  })

  it('rejects a staging-tree symlink before copying anything into the destination', () => {
    if (process.platform === 'win32') return
    const root = tempRoot()
    const staging = join(root, 'staging')
    const dest = join(root, 'dest')
    mkdirSync(staging, { recursive: true })
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(dest, 'canary.txt'), 'keep')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret')
    try {
      symlinkSync(outside, join(staging, 'link.txt'))
    } catch {
      return // platform without symlink permission
    }
    expect(() => mergeStagedTree(staging, dest)).toThrow(/symlink/i)
    expect(readFileSync(join(dest, 'canary.txt'), 'utf-8')).toBe('keep')
    expect(existsSync(join(dest, 'link.txt'))).toBe(false)
  })

  it('rejects a special-file conflict at the destination', async () => {
    if (process.platform === 'win32') return
    const root = tempRoot()
    const dest = join(root, 'dest')
    mkdirSync(dest, { recursive: true })
    const fifo = join(dest, 'a.txt')
    try {
      execFileSync('mkfifo', [fifo])
    } catch {
      return
    }
    const zip = writeZip(join(root, 'fifo.zip'), [{ name: 'a.txt', content: 'x' }])
    await expect(safeUnzip(zip, dest)).rejects.toThrow(/destination special file/i)
  })
})
