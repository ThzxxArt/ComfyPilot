/**
 * WP4 workflow hardening: empty-graph rejection, subgraph rejection,
 * remove() containment/realpath + propagated unlink errors, case-only rename,
 * path-free export README, and unified PNG workflow/prompt selection.
 */
import { describe, expect, it, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import {
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  mkdtempSync
} from 'fs'
import { basename, dirname, join } from 'path'
import { tmpdir } from 'os'
import { inflateRawSync } from 'zlib'
import { seedTestInstance } from '../helpers/testInstance'

const ROOT = join(tmpdir(), `cp-workflow-hardening-${process.pid}-${Date.now()}`)

vi.mock('electron', async () => ({
  app: { getPath: () => ROOT },
  shell: {
    showItemInFolder: () => undefined,
    openExternal: async () => undefined,
    openPath: async () => ''
  }
}))

function readZipEntryText(buf: Buffer, entryName: string): string | null {
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8)
    const compSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const name = buf.toString('utf-8', offset + 30, offset + 30 + nameLen)
    const dataStart = offset + 30 + nameLen + extraLen
    const comp = buf.subarray(dataStart, dataStart + compSize)
    if (name === entryName) {
      const raw = method === 8 ? inflateRawSync(comp) : comp
      return raw.toString('utf-8')
    }
    offset = dataStart + compSize
  }
  return null
}

function writePng(path: string, metaPairs: Array<[string, string]>): void {
  const chunks: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4, 'ascii')
  ihdr.writeUInt32BE(1, 8)
  ihdr.writeUInt32BE(1, 12)
  chunks.push(ihdr)
  for (const [k, v] of metaPairs) {
    const text = Buffer.from(`${k}\0${v}`, 'utf-8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(text.length, 0)
    chunks.push(len, Buffer.from('tEXt', 'ascii'), text, Buffer.alloc(4))
  }
  const iend = Buffer.alloc(12)
  iend.write('IEND', 4, 'ascii')
  chunks.push(iend)
  writeFileSync(path, Buffer.concat(chunks))
}

const validUi = (name = 'flow'): Record<string, unknown> => ({
  name,
  nodes: [{ id: 1, type: 'KSampler', widgets_values: [42, 'fixed', 20, 7.5] }],
  links: []
})

describe('workflow hardening (0.2.7 WP4)', () => {
  beforeAll(async () => {
    mkdirSync(ROOT, { recursive: true })
    await seedTestInstance({ id: 'test-inst', path: join(ROOT, 'inst') })
  })
  beforeEach(async () => {
    vi.resetModules()
    await seedTestInstance({ id: 'test-inst', path: join(ROOT, 'inst') })
  })
  afterAll(() => {
    vi.unstubAllGlobals()
    rmSync(ROOT, { recursive: true, force: true })
  })

  it('rejects empty UI graphs on import/build/queue while preserving API prompts', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const dir = join(ROOT, 'empty-import')
    mkdirSync(dir, { recursive: true })
    const empty = join(dir, 'empty.json')
    writeFileSync(empty, JSON.stringify({ nodes: [], links: [] }))
    const wfDir = workflowService.instanceWorkflowsDir('test-inst')
    const beforeFiles = readdirSync(wfDir).slice().sort()

    await expect(workflowService.importFile(empty)).rejects.toThrow(/empty/i)
    expect(readdirSync(wfDir).slice().sort()).toEqual(beforeFiles)
    await expect(workflowService.buildApiPrompt(empty)).rejects.toThrow(/empty/i)

    const wrapped = join(dir, 'wrapped.json')
    writeFileSync(wrapped, JSON.stringify({ workflow: { nodes: [] } }))
    await expect(workflowService.importFile(wrapped)).rejects.toThrow(/empty/i)

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      workflowService.queue({ workflowPath: empty, instanceId: 'test-inst' })
    ).rejects.toThrow(/empty/i)
    expect(fetchMock).not.toHaveBeenCalled()

    // Legitimate API prompts still import and convert normally.
    const api = join(dir, 'api.json')
    writeFileSync(api, JSON.stringify({ '1': { class_type: 'KSampler', inputs: { seed: 1 } } }))
    const rec = await workflowService.importFile(api)
    expect(rec.nodeCount).toBe(1)
    expect(await workflowService.buildApiPrompt(api)).toMatchObject({
      '1': { class_type: 'KSampler' }
    })
    vi.unstubAllGlobals()
  })

  it('remove refuses tampered paths outside workflow roots and keeps file + record', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const { upsertWorkflow, listWorkflows, deleteWorkflow } =
      await import('../../src/main/services/db')
    const outsideDir = mkdtempSync(join(tmpdir(), 'cp-wf-outside-'))
    const canaryLib = join(outsideDir, 'canary-lib.json')
    const canaryInst = join(outsideDir, 'canary-inst.json')
    writeFileSync(canaryLib, JSON.stringify(validUi()))
    writeFileSync(canaryInst, JSON.stringify(validUi()))
    const base = {
      format: 'json' as const,
      nodeCount: 1,
      tags: [],
      updatedAt: Date.now(),
      missingNodes: [],
      version: '1.0',
      params: {},
      missing: false
    }
    upsertWorkflow({
      ...base,
      id: 'evil-lib',
      name: 'canary-lib',
      path: canaryLib,
      origin: 'library'
    })
    upsertWorkflow({
      ...base,
      id: 'evil-inst',
      name: 'canary-inst',
      path: canaryInst,
      origin: 'instance'
    })

    await expect(workflowService.remove('evil-lib')).rejects.toThrow(/outside the workflow roots/i)
    expect(existsSync(canaryLib)).toBe(true)
    await expect(workflowService.remove('evil-inst')).rejects.toThrow(/outside the workflow roots/i)
    expect(existsSync(canaryInst)).toBe(true)
    expect(listWorkflows().some((w) => w.id === 'evil-lib')).toBe(true)
    expect(listWorkflows().some((w) => w.id === 'evil-inst')).toBe(true)

    deleteWorkflow('evil-lib')
    deleteWorkflow('evil-inst')
    unlinkSync(canaryLib)
    unlinkSync(canaryInst)
    rmSync(outsideDir, { recursive: true, force: true })
  })

  it('remove refuses a symlink inside the workflows root pointing outside', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const { upsertWorkflow, deleteWorkflow } = await import('../../src/main/services/db')
    const wfDir = workflowService.instanceWorkflowsDir('test-inst')
    mkdirSync(wfDir, { recursive: true })
    const outsideDir = mkdtempSync(join(tmpdir(), 'cp-wf-symlink-'))
    const canary = join(outsideDir, 'canary.json')
    writeFileSync(canary, JSON.stringify(validUi()))
    const link = join(wfDir, 'linked-canary.json')
    let linked = false
    try {
      symlinkSync(canary, link, 'file')
      linked = true
    } catch {
      linked = false
    }
    if (linked) {
      upsertWorkflow({
        id: 'evil-link',
        name: 'linked',
        path: link,
        format: 'json',
        nodeCount: 1,
        tags: [],
        updatedAt: Date.now(),
        missingNodes: [],
        version: '1.0',
        params: {},
        origin: 'instance'
      })
      await expect(workflowService.remove('evil-link')).rejects.toThrow(
        /outside the workflow roots/i
      )
      expect(existsSync(canary)).toBe(true)
      expect(existsSync(link)).toBe(true)
      deleteWorkflow('evil-link')
      unlinkSync(link)
    }
    expect(existsSync(canary)).toBe(true)
    rmSync(outsideDir, { recursive: true, force: true })
  })

  it('remove propagates unlink failures instead of silently dropping the record', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const { upsertWorkflow, listWorkflows, deleteWorkflow } =
      await import('../../src/main/services/db')
    const wfDir = workflowService.instanceWorkflowsDir('test-inst')
    mkdirSync(wfDir, { recursive: true })
    const blocked = join(wfDir, 'blocked-dir.json')
    mkdirSync(blocked, { recursive: true })
    upsertWorkflow({
      id: 'blocked-remove',
      name: 'blocked',
      path: blocked,
      format: 'json',
      nodeCount: 0,
      tags: [],
      updatedAt: Date.now(),
      missingNodes: [],
      version: '1.0',
      params: {},
      origin: 'instance'
    })
    await expect(workflowService.remove('blocked-remove')).rejects.toThrow(
      /Failed to delete workflow file/i
    )
    expect(existsSync(blocked)).toBe(true)
    expect(listWorkflows().some((w) => w.id === 'blocked-remove')).toBe(true)
    deleteWorkflow('blocked-remove')
    rmSync(blocked, { recursive: true, force: true })
  })

  it('renames case-only workflow names through a temp intermediate', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const dir = join(ROOT, 'case-src')
    mkdirSync(dir, { recursive: true })
    const src = join(dir, 'mixed-case.json')
    writeFileSync(src, JSON.stringify(validUi()))
    const rec = await workflowService.importFile(src)
    const renamed = await workflowService.rename(rec.id, 'MIXED-CASE')
    expect(renamed.id).toBe(rec.id)
    expect(basename(renamed.path)).toBe('MIXED-CASE.json')
    expect(existsSync(renamed.path)).toBe(true)
    const entries = readdirSync(dirname(renamed.path))
    expect(entries).toContain('MIXED-CASE.json')
    expect(entries.some((n) => n.includes('rename-tmp'))).toBe(false)
    if (process.platform === 'linux') expect(existsSync(rec.path)).toBe(false)
    const listed = workflowService.list()
    expect(listed.some((w) => w.id === renamed.id && w.path === renamed.path)).toBe(true)
  })

  it('export ZIP README omits local sourcePath/absolute paths', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const srcDir = join(ROOT, 'secret-source-dir')
    mkdirSync(srcDir, { recursive: true })
    const src = join(srcDir, 'export-secret.json')
    writeFileSync(src, JSON.stringify(validUi('export-secret')))
    const rec = await workflowService.importFile(src)
    expect(rec.sourcePath).toBe(src)
    const dest = join(ROOT, 'export-out')
    mkdirSync(dest, { recursive: true })
    const { path: zipPath } = await workflowService.exportZip(rec.id, dest)
    const buf = readFileSync(zipPath)
    const readme = readZipEntryText(buf, 'README.txt')
    expect(readme).not.toBeNull()
    expect(readme).toContain('ComfyPilot workflow export')
    expect(readme).toContain('Name: export-secret')
    expect(readme).not.toContain('Source:')
    expect(readme).not.toContain(src)
    expect(readme).not.toContain(srcDir)
  })

  it('PNG import prefers UI workflow while build/queue prefer valid API prompt', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const dir = join(ROOT, 'png-select')
    mkdirSync(dir, { recursive: true })
    const png = join(dir, 'both.png')
    const workflow = {
      nodes: [{ id: 1, type: 'WorkflowOnly', widgets_values: [11] }],
      links: []
    }
    const prompt = { '9': { class_type: 'PromptOnly', inputs: { seed: 2 } } }
    writePng(png, [
      ['workflow', JSON.stringify(workflow)],
      ['prompt', JSON.stringify(prompt)]
    ])

    const rec = await workflowService.importFile(png)
    const stored = JSON.parse(readFileSync(rec.path, 'utf-8')) as {
      nodes?: Array<{ type?: string }>
    }
    expect(stored.nodes?.[0]?.type).toBe('WorkflowOnly')

    const api = (await workflowService.buildApiPrompt(png)) as Record<
      string,
      { class_type: string }
    >
    expect(api['9']?.class_type).toBe('PromptOnly')
    expect(api['1']).toBeUndefined()

    // Prompt parses but is semantically unusable (empty UI graph) → fallback.
    const fallbackPng = join(dir, 'fallback.png')
    writePng(fallbackPng, [
      ['prompt', JSON.stringify({ nodes: [] })],
      [
        'workflow',
        JSON.stringify({
          nodes: [{ id: 1, type: 'WorkflowFallback', widgets_values: [3] }],
          links: []
        })
      ]
    ])
    expect((await workflowService.buildApiPrompt(fallbackPng))['1']).toMatchObject({
      class_type: 'WorkflowFallback'
    })

    // Import falls back to prompt when the workflow JSON is malformed.
    const importFallback = join(dir, 'import-fallback.png')
    writePng(importFallback, [
      ['workflow', '{broken'],
      ['prompt', JSON.stringify(prompt)]
    ])
    const rec2 = await workflowService.importFile(importFallback)
    const stored2 = JSON.parse(readFileSync(rec2.path, 'utf-8')) as Record<
      string,
      { class_type?: string }
    >
    expect(stored2['9']?.class_type).toBe('PromptOnly')

    const bodies: Array<{ prompt?: Record<string, { class_type?: string }> }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        bodies.push(
          JSON.parse(String(init?.body)) as { prompt?: Record<string, { class_type?: string }> }
        )
        return new Response(JSON.stringify({ prompt_id: 'png-select-pid' }), { status: 200 })
      })
    )
    const pid = await workflowService.queue({ workflowPath: png, instanceId: 'test-inst' })
    expect(pid).toBe('png-select-pid')
    const body = bodies.find((b) => b && typeof b === 'object' && b.prompt)
    expect(body?.prompt?.['9']?.class_type).toBe('PromptOnly')
    expect(body?.prompt?.['1']).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('rejects subgraph/definitions workflows on import, build and queue', async () => {
    const { workflowService } = await import('../../src/main/services/workflow')
    const dir = join(ROOT, 'subgraph')
    mkdirSync(dir, { recursive: true })
    const graph = {
      nodes: [
        { id: 1, type: 'KSampler', widgets_values: [1, 'fixed', 10, 7, 'euler', 'normal', 1] }
      ],
      links: [],
      definitions: { subgraphs: [{ id: 'sg-1', name: 'sg-1', nodes: [], links: [] }] }
    }
    const sub = join(dir, 'sg.json')
    writeFileSync(sub, JSON.stringify(graph))
    const wfDir = workflowService.instanceWorkflowsDir('test-inst')
    const beforeFiles = readdirSync(wfDir).slice().sort()
    await expect(workflowService.importFile(sub)).rejects.toThrow(/subgraph/i)
    expect(readdirSync(wfDir).slice().sort()).toEqual(beforeFiles)
    await expect(workflowService.buildApiPrompt(sub)).rejects.toThrow(/subgraph/i)

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      workflowService.queue({ workflowPath: sub, instanceId: 'test-inst' })
    ).rejects.toThrow(/subgraph/i)
    expect(fetchMock).not.toHaveBeenCalled()

    const png = join(dir, 'sg.png')
    writePng(png, [['workflow', JSON.stringify(graph)]])
    await expect(workflowService.buildApiPrompt(png)).rejects.toThrow(/subgraph/i)
    vi.unstubAllGlobals()
  })
})
