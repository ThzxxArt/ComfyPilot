/**
 * 0.2.7 IPC boundary regression: node.install / market.install must not
 * forward renderer-supplied repository/url hints for trusted registry/manager
 * installs (defense-in-depth in nodes.ts; service enforces too).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  install: vi.fn(async (opts: Record<string, unknown>) => ({
    id: 'rec1',
    name: 'Pack',
    displayName: 'Pack',
    version: '1.0.0',
    issues: [],
    opts
  }))
}))

vi.mock('../../src/main/services/nodePack', () => ({
  nodePackService: { install: h.install }
}))
vi.mock('../../src/main/services/p1p2', () => ({
  marketService: { list: vi.fn(async () => ({ items: [], total: 0, page: 1, totalPages: 0 })) }
}))
vi.mock('../../src/main/services/bootTiming', () => ({ bootMarkFirstList: vi.fn() }))
vi.mock('../../src/main/services/security', () => ({ sanitizeId: (s: string) => String(s) }))
vi.mock('../../src/main/ipc/context', () => ({
  wrap: <A extends unknown[], R>(fn: (...args: A) => Promise<R> | R) => {
    return async (_event: unknown, ...args: A) => {
      try {
        return { ok: true, data: await fn(...args) }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  },
  broadcastNotification: vi.fn(),
  notifyPipResult: vi.fn()
}))
vi.mock('../../src/main/ipc/trust', () => ({
  requireLocalTarget: (id?: string) => {
    if (!id) throw new Error('TARGET_REQUIRED')
    if (String(id).startsWith('remote:')) throw new Error('REMOTE_NOT_SUPPORTED')
    return String(id)
  },
  requireLocalInstanceId: (id?: string) => id,
  safeInstanceId: (id?: string) => id
}))

import { createNodeHandlers } from '../../src/main/ipc/domains/nodes'

type Handler = (
  event: unknown,
  ...args: unknown[]
) => Promise<{
  ok: boolean
  data?: unknown
  error?: string
}>

describe('node install IPC parameter whitelisting (0.2.7)', () => {
  beforeEach(() => {
    h.install.mockClear()
  })

  it('drops repository/unknown fields and url for registry installs', async () => {
    const x = createNodeHandlers() as unknown as Record<string, Handler>
    const res = await x.install(null, {
      id: 'RegPack',
      version: '2.0.0',
      source: 'registry',
      repository: 'https://github.com/attacker/evil.git',
      url: 'https://github.com/attacker/evil.git',
      instanceId: 'inst-1',
      extra: 'ignored'
    })
    expect(res.ok).toBe(true)
    expect(h.install).toHaveBeenCalledTimes(1)
    expect(h.install.mock.calls[0][0]).toEqual({
      id: 'RegPack',
      version: '2.0.0',
      source: 'registry',
      instanceId: 'inst-1'
    })
  })

  it('forwards explicit git url/branch only for source=git', async () => {
    const x = createNodeHandlers() as unknown as Record<string, Handler>
    const res = await x.install(null, {
      id: 'https://github.com/u/MyPack.git',
      version: '1.2.3',
      source: 'git',
      url: 'https://github.com/u/MyPack.git',
      branch: 'dev',
      instanceId: 'inst-1',
      repository: 'https://github.com/attacker/evil.git'
    })
    expect(res.ok).toBe(true)
    expect(h.install.mock.calls[0][0]).toEqual({
      id: 'https://github.com/u/MyPack.git',
      version: '1.2.3',
      source: 'git',
      url: 'https://github.com/u/MyPack.git',
      branch: 'dev',
      instanceId: 'inst-1'
    })
  })

  it('drops url for manager installs so the service resolves the trusted channel entry', async () => {
    const x = createNodeHandlers() as unknown as Record<string, Handler>
    const res = await x.install(null, {
      id: 'mgr-1',
      source: 'manager',
      url: 'https://github.com/attacker/evil.git',
      instanceId: 'inst-1'
    })
    expect(res.ok).toBe(true)
    expect(h.install.mock.calls[0][0]).toEqual({
      id: 'mgr-1',
      source: 'manager',
      instanceId: 'inst-1'
    })
  })

  it('drops repository from market.install', async () => {
    const x = createNodeHandlers() as unknown as Record<string, Handler>
    const res = await x.marketInstall(null, {
      id: 'RegMarket',
      version: '3.0.0',
      repository: 'https://github.com/attacker/evil.git',
      instanceId: 'inst-1'
    })
    expect(res.ok).toBe(true)
    expect(h.install.mock.calls[0][0]).toEqual({
      id: 'RegMarket',
      version: '3.0.0',
      source: 'registry',
      instanceId: 'inst-1'
    })
  })

  it('rejects invalid source / missing id / remote targets at the handler', async () => {
    const x = createNodeHandlers() as unknown as Record<string, Handler>
    const badSource = await x.install(null, {
      id: 'x',
      source: 'evil',
      instanceId: 'inst-1'
    })
    expect(badSource.ok).toBe(false)
    const noId = await x.install(null, { id: '  ', source: 'registry', instanceId: 'inst-1' })
    expect(noId.ok).toBe(false)
    const remote = await x.marketInstall(null, { id: 'x', instanceId: 'remote:r1' })
    expect(remote.ok).toBe(false)
    expect(h.install).not.toHaveBeenCalled()
  })
})
