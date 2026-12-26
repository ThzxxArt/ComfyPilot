/**
 * modelService.scan behaviour (0.1.16): the scan used to call `upsertModel` per
 * discovered file — one full read-modify-write of models.jsonc each time
 * (O(N²)). It now reads the index once and writes all records in one batch.
 * This exercises the real scan on a temp models tree.
 */
import { describe, it, expect, vi, afterAll } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const h = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => h.dir, isPackaged: false }
}))

const root = mkdtempSync(join(tmpdir(), 'cp-modelscan-'))
h.dir = root
const modelsDir = join(root, 'checkpoints')
mkdirSync(modelsDir, { recursive: true })
// safetensors with a zero-length header is enough to exercise the record path.
writeFileSync(join(modelsDir, 'sd15.safetensors'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]))
writeFileSync(join(modelsDir, 'notes.txt'), 'not a model')

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('modelService.scan (0.1.16 batch write)', () => {
  it('indexes model files under an explicit root and persists them', async () => {
    const { modelService } = await import('../../src/main/services/model')
    const list = await modelService.scan({ roots: [modelsDir], hash: false })
    expect(list.some((m) => m.fileName === 'sd15.safetensors')).toBe(true)
    // Non-model extensions are not indexed.
    expect(list.some((m) => m.fileName === 'notes.txt')).toBe(false)
    // Persisted through the single batch write.
    const { listModels } = await import('../../src/main/services/db')
    const rec = listModels().find((m) => m.fileName === 'sd15.safetensors')
    expect(rec).toBeTruthy()
    expect(rec?.category).toBe('checkpoints')
  })

  it('indexes 0.50-era model extensions (.pt2, .sft)', async () => {
    writeFileSync(join(modelsDir, 'compiled.pt2'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]))
    writeFileSync(join(modelsDir, 'adapter.sft'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]))
    const { modelService } = await import('../../src/main/services/model')
    const list = await modelService.scan({ roots: [modelsDir], hash: false })
    expect(list.some((m) => m.fileName === 'compiled.pt2')).toBe(true)
    expect(list.some((m) => m.fileName === 'adapter.sft')).toBe(true)
  })

  it('follows a symlinked directory that stays inside the scan root', async () => {
    const inside = join(modelsDir, 'inside-models')
    mkdirSync(inside, { recursive: true })
    writeFileSync(join(inside, 'kept.safetensors'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]))
    try {
      symlinkSync(inside, join(modelsDir, 'linked-inside'), 'dir')
    } catch {
      return // platform without symlink permission (Windows without developer mode)
    }
    const { modelService } = await import('../../src/main/services/model')
    const list = await modelService.scan({ roots: [modelsDir], hash: false })
    expect(list.some((m) => m.fileName === 'kept.safetensors')).toBe(true)
  })

  it('does not descend into a symlinked directory outside the scan root', async () => {
    const outside = join(root, 'outside-models')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.safetensors'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]))
    try {
      symlinkSync(outside, join(modelsDir, 'linked-models'), 'dir')
    } catch {
      return // platform without symlink permission (Windows without developer mode)
    }
    const { modelService } = await import('../../src/main/services/model')
    const list = await modelService.scan({ roots: [modelsDir], hash: false })
    expect(list.some((m) => m.fileName === 'sd15.safetensors')).toBe(true)
    expect(list.some((m) => m.fileName === 'secret.safetensors')).toBe(false)
  })
})
