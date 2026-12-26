import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MAX_ZIP_ENTRIES, MAX_ZIP_UNCOMPRESSED_BYTES } from '../../src/main/services/zipSafe'

const { fakeExecFile, listState, centralState } = vi.hoisted(() => {
  const listState = { stdout: 'ComfyUI/main.py\n' }
  const centralState: { buffer: Buffer; openFails: boolean; readFails: boolean } = {
    buffer: Buffer.alloc(0),
    openFails: false,
    readFails: false
  }
  type Cb = (err: Error | null, stdout: string, stderr: string) => void

  function fakeExecFile(
    cmd: string,
    args: string[],
    optsOrCb?: unknown,
    cbMaybe?: unknown
  ): unknown {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : cbMaybe) as Cb | undefined
    const isList =
      Array.isArray(args) &&
      (args.includes('-Z1') ||
        args.includes('-1') ||
        (cmd.includes('powershell') && args.some((a) => String(a).includes('ZipFile'))))
    const stdout = isList ? listState.stdout : ''
    if (cb) {
      cb(null, stdout, '')
      return { on: () => undefined, kill: () => undefined }
    }
    return Promise.resolve({ stdout, stderr: '' })
  }

  // Must match Node's execFile custom promisify shape {stdout,stderr}

  const util = require('util') as typeof import('util')
  ;(fakeExecFile as unknown as Record<symbol, unknown>)[util.promisify.custom] = async (
    _cmd: string,
    args: string[]
  ) => {
    const isList =
      Array.isArray(args) &&
      (args.includes('-Z1') ||
        args.includes('-1') ||
        args.some((a) => String(a).includes('ZipFile')))
    return { stdout: isList ? listState.stdout : '', stderr: '' }
  }

  return { fakeExecFile, listState, centralState }
})

vi.mock('child_process', () => ({ execFile: fakeExecFile }))

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs')
  return {
    ...actual,
    existsSync: () => true,
    readdirSync: () => ['main.py'],
    statSync: () => ({ isDirectory: () => false }),
    lstatSync: () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    mkdtempSync: (prefix: string) => `${prefix}stage`,
    mkdirSync: () => undefined,
    copyFileSync: () => undefined,
    renameSync: () => undefined,
    rmSync: () => undefined,
    openSync: () => {
      if (centralState.openFails) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return 7
    },
    fstatSync: () => ({ size: centralState.buffer.length }),
    readSync: (_fd: number, target: Buffer, offset: number, length: number, position: number) => {
      if (centralState.readFails) throw new Error('EIO: read failed')
      const slice = centralState.buffer.subarray(position, position + length)
      slice.copy(target, offset)
      return slice.length
    },
    closeSync: () => undefined
  }
})

import { findZipSlipEntry, assertZipSafe, safeUnzip } from '../../src/main/services/zipSafe'

function buildCentralZip(
  entries: Array<{ name: string; size?: number; externalAttrs?: number }>,
  opts?: {
    declaredEntries?: number
    cdOffset?: number
    cdSize?: number
    noEocd?: boolean
  }
): Buffer {
  if (opts?.noEocd) return Buffer.alloc(22)
  const centrals = entries.map((entry) => {
    const name = Buffer.from(entry.name, 'utf-8')
    const c = Buffer.alloc(46 + name.length)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt32LE(entry.size ?? 1, 24)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE((entry.externalAttrs ?? 0) >>> 0, 38)
    name.copy(c, 46)
    return c
  })
  const central = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  const count = opts?.declaredEntries ?? entries.length
  eocd.writeUInt16LE(count, 8)
  eocd.writeUInt16LE(count, 10)
  eocd.writeUInt32LE(opts?.cdSize ?? central.length, 12)
  eocd.writeUInt32LE(opts?.cdOffset ?? 0, 16)
  return Buffer.concat([central, eocd])
}

describe('zipSafe with mocked exec', () => {
  beforeEach(() => {
    listState.stdout = 'ComfyUI/main.py\n'
    centralState.buffer = Buffer.alloc(0)
    centralState.openFails = false
    centralState.readFails = false
  })

  it('assertZipSafe rejects bad entries', async () => {
    listState.stdout = '../evil.py\n'
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/Zip-slip/i)
  })

  it('assertZipSafe passes clean archive', async () => {
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
  })

  it('assertZipSafe rejects leading/trailing whitespace entry names', async () => {
    listState.stdout = ' ok.txt\n'
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/Zip-slip/i)
    listState.stdout = 'ok.txt \n'
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/Zip-slip/i)
  })

  it('assertZipSafe rejects absurd entry counts', async () => {
    listState.stdout = Array.from({ length: 50001 }, (_, i) => `f${i}.txt`).join('\n')
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/too many entries/i)
  })

  it('assertZipSafe rejects central-directory entry count beyond the limit', async () => {
    listState.stdout = 'ok.txt\n'
    centralState.buffer = buildCentralZip([{ name: 'ok.txt' }], {
      declaredEntries: MAX_ZIP_ENTRIES + 1
    })
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/too many entries/i)
  })

  it('assertZipSafe reads central-directory size limits and rejects oversized totals', async () => {
    listState.stdout = 'big.bin\n'
    centralState.buffer = buildCentralZip(
      [{ name: 'big.bin', size: MAX_ZIP_UNCOMPRESSED_BYTES + 1 }],
      { declaredEntries: 1 }
    )
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/uncompressed size too large/i)
  })

  it('assertZipSafe tolerates tiny, empty, missing-EOCD, ZIP64 and out-of-range central directories', async () => {
    listState.stdout = 'ok.txt\n'
    // tiny (<22 bytes)
    centralState.buffer = Buffer.alloc(10)
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    // no EOCD signature
    centralState.buffer = buildCentralZip([], { noEocd: true })
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    // empty central directory
    centralState.buffer = buildCentralZip([])
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    // ZIP64 sentinels
    centralState.buffer = buildCentralZip([{ name: 'ok.txt' }], { declaredEntries: 0xffff })
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    centralState.buffer = buildCentralZip([{ name: 'ok.txt' }], { cdSize: 0xffffffff })
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    centralState.buffer = buildCentralZip([{ name: 'ok.txt' }], { cdOffset: 0xffffffff })
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    // central directory beyond file bounds
    centralState.buffer = buildCentralZip([{ name: 'ok.txt' }], {
      cdOffset: 1000,
      cdSize: 1000
    })
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    // ZIP64 uncompressed-size sentinel inside a central entry
    const entry = Buffer.alloc(46 + 6)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt32LE(0xffffffff, 24)
    entry.writeUInt16LE(6, 28)
    Buffer.from('ok.txt').copy(entry, 46)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(entry.length, 12)
    eocd.writeUInt32LE(0, 16)
    centralState.buffer = Buffer.concat([entry, eocd])
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
  })

  it('assertZipSafe tolerates unreadable central-directory probes', async () => {
    listState.stdout = 'ok.txt\n'
    centralState.openFails = true
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
    centralState.openFails = false
    centralState.buffer = buildCentralZip([{ name: 'ok.txt' }])
    centralState.readFails = true
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
  })

  it('rejects Unix symlink and special-file entries from the central directory', async () => {
    listState.stdout = 'link\nfifo\nok.txt\ndir/\n'
    centralState.buffer = buildCentralZip([
      { name: 'link', externalAttrs: (0o120777 << 16) >>> 0 },
      { name: 'fifo', externalAttrs: (0o010644 << 16) >>> 0 }
    ])
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/symlink entry: link/i)

    centralState.buffer = buildCentralZip([{ name: 'fifo', externalAttrs: (0o010644 << 16) >>> 0 }])
    await expect(assertZipSafe('x.zip')).rejects.toThrow(/unsupported special entry: fifo/i)

    centralState.buffer = buildCentralZip([
      { name: 'ok.txt', externalAttrs: (0o100644 << 16) >>> 0 },
      { name: 'dir/', externalAttrs: (0o040755 << 16) >>> 0 }
    ])
    await expect(assertZipSafe('x.zip')).resolves.toBeUndefined()
  })

  it('safeUnzip extracts when entries are safe', async () => {
    await expect(safeUnzip('x.zip', '/tmp/dest-zip')).resolves.toBeUndefined()
  })

  it('findZipSlipEntry pure cases', () => {
    expect(findZipSlipEntry(['ok.txt'])).toBeNull()
    expect(findZipSlipEntry(['../x'])).toBeTruthy()
  })
})
