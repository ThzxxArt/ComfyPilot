import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const state = vi.hoisted(() => ({
  writeCalls: 0,
  tmpPaths: [] as string[]
}))

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs')
  return {
    ...actual,
    openSync: (p: unknown, ...rest: unknown[]) => {
      if (String(p).includes('.zip.tmp-')) state.tmpPaths.push(String(p))
      return (actual.openSync as (...args: unknown[]) => number)(p, ...rest)
    },
    writeSync: (fd: number, buf: Buffer, offset?: number, length?: number, ...rest: unknown[]) => {
      state.writeCalls += 1
      const off = offset ?? 0
      const requested = length ?? buf.length - off
      // Simulate a short/partial write to exercise the writeSync loop.
      return (actual.writeSync as (...args: unknown[]) => number)(
        fd,
        buf,
        off,
        Math.min(requested, 7),
        ...rest
      )
    }
  }
})

describe('zipWrite atomic temp file (0.2.7)', () => {
  it('loops over partial writes and uses a random temp suffix', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cp-zipwrite-atomic-'))
    try {
      const { writeZip } = await import('../../src/main/services/zipWrite')
      const out1 = join(root, 'one.zip')
      const out2 = join(root, 'two.zip')
      writeZip(out1, [{ name: 'a.txt', content: 'A'.repeat(200) }])
      writeZip(out2, [{ name: 'b.txt', content: 'B'.repeat(50) }])
      expect(state.writeCalls).toBeGreaterThan(2)
      expect(state.tmpPaths).toHaveLength(2)
      for (const p of state.tmpPaths) {
        expect(p).toMatch(/\.zip\.tmp-\d+-\d+-[0-9a-f]{12}$/)
      }
      expect(state.tmpPaths[0]).not.toBe(state.tmpPaths[1])
      expect(readFileSync(out1).readUInt32LE(0)).toBe(0x04034b50)
      expect(readFileSync(out2).readUInt32LE(0)).toBe(0x04034b50)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
