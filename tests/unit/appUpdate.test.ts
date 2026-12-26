/**
 * App self-update service (0.1.11 base paths, unified 0.1.13):
 * - dev builds report unsupported; packaged builds surface
 *   available / not-available / error honestly (and never an older
 *   server version as available);
 * - the autoUpdater EVENT stream drives one status (checking → available →
 *   downloading(progress) → downloaded), with in-app notices;
 * - installAppUpdate refuses before a download and calls
 *   quitAndInstall(false, true) once downloaded;
 * - initAppUpdate schedules a delayed startup check with ONE retry.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { APP_VERSION } from '@shared/constants'

/* eslint-disable @typescript-eslint/no-explicit-any */

const h = vi.hoisted(() => ({
  packaged: false,
  latest: '9.9.9',
  fail: false,
  emitOnCheck: true,
  overrideInfo: undefined as unknown,
  listeners: new Map<string, Array<(...a: unknown[]) => void>>(),
  quitCalls: [] as Array<[boolean?, boolean?]>,
  checkCalls: 0
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return h.packaged
    }
  }
}))

vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    on: (ev: string, cb: (...a: unknown[]) => void) => {
      const arr = h.listeners.get(ev) || []
      arr.push(cb)
      h.listeners.set(ev, arr)
    },
    checkForUpdates: async () => {
      h.checkCalls += 1
      if (h.fail) throw new Error('net down')
      const files = [
        {
          url: 'https://github.com/ThzxxArt/ComfyPilot/releases/download/v9.9.9/ComfyPilot.exe'
        }
      ]
      const info = h.overrideInfo !== undefined ? h.overrideInfo : { version: h.latest, files }
      if (h.emitOnCheck) {
        emit('checking-for-update')
        if (h.latest === APP_VERSION) emit('update-not-available')
        else emit('update-available', info)
      }
      return { updateInfo: info }
    },
    quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => {
      h.quitCalls.push([isSilent, isForceRunAfter])
    }
  }
}))

const TRUSTED_FILES = [
  {
    url: 'https://github.com/ThzxxArt/ComfyPilot/releases/download/v9.9.9/ComfyPilot.exe'
  }
]

function trustedFiles(version = '9.9.9'): Array<{ url: string }> {
  return [
    {
      url: `https://github.com/ThzxxArt/ComfyPilot/releases/download/v${version}/ComfyPilot.exe`
    }
  ]
}

function emit(ev: string, ...args: unknown[]): void {
  for (const cb of h.listeners.get(ev) || []) cb(...args)
}

function reset(): void {
  vi.resetModules()
  h.packaged = false
  h.latest = '9.9.9'
  h.fail = false
  h.emitOnCheck = true
  h.overrideInfo = undefined
  h.listeners.clear()
  h.quitCalls = []
  h.checkCalls = 0
}

describe('checkAppUpdate (0.1.11 base paths)', () => {
  beforeEach(reset)

  it('reports unsupported and streams checking → terminal in dev builds', async () => {
    const mod = await import('../../src/main/services/appUpdate')
    const seen: Array<{ status: string }> = []
    mod.setAppUpdateBroadcast((s) => seen.push(s))
    const r = await mod.checkAppUpdate()
    expect(r.status).toBe('unsupported')
    expect(r.currentVersion).toBeTruthy()
    expect(seen.map((s) => s.status)).toEqual(['checking', 'unsupported'])
    expect(mod.getLastAppUpdateStatus().status).toBe('unsupported')
  })

  it('reports available when the updater offers a newer version', async () => {
    h.packaged = true
    h.latest = '9.9.9'
    const mod = await import('../../src/main/services/appUpdate')
    const r = await mod.checkAppUpdate()
    expect(r.status).toBe('available')
    expect(r.availableVersion).toBe('9.9.9')
  })

  it('reports not-available when the offered version equals the current one', async () => {
    h.packaged = true
    h.latest = APP_VERSION
    const mod = await import('../../src/main/services/appUpdate')
    const r = await mod.checkAppUpdate()
    expect(r.status).toBe('not-available')
  })

  it('reports error (never throws) when the updater check fails', async () => {
    h.packaged = true
    h.fail = true
    const mod = await import('../../src/main/services/appUpdate')
    const r = await mod.checkAppUpdate()
    expect(r.status).toBe('error')
    expect(r.error).toContain('net down')
  })

  it('never reports an OLDER server version as available (0.1.11, event path too)', async () => {
    h.packaged = true
    h.latest = '0.0.1'
    const mod = await import('../../src/main/services/appUpdate')
    const r = await mod.checkAppUpdate()
    expect(r.status).toBe('not-available')
  })
})

describe('self-update stream & install (0.1.13)', () => {
  beforeEach(reset)

  it('streams download-progress and downloaded, with in-app notices', async () => {
    h.packaged = true
    const mod = await import('../../src/main/services/appUpdate')
    const seen: any[] = []
    const notices: any[] = []
    mod.setAppUpdateBroadcast((s: any) => seen.push(s))
    mod.setAppUpdateNotify((n: any) => notices.push(n))
    await mod.checkAppUpdate()

    emit('download-progress', {
      percent: 42.4,
      bytesPerSecond: 1024 * 1024,
      transferred: 4 * 1024 * 1024,
      total: 10 * 1024 * 1024
    })
    emit('update-downloaded', { version: '9.9.9', files: trustedFiles() })

    // The manual path broadcasts `checking` and the updater's own
    // checking-for-update event confirms it — collapse adjacent dupes but
    // keep the order contract.
    const statuses = seen.map((s) => s.status).filter((s, i, arr) => s !== arr[i - 1])
    expect(statuses).toEqual(['checking', 'available', 'downloading', 'downloaded'])
    const progressFrame = seen.find((s) => s.status === 'downloading')
    expect(progressFrame?.progress?.percent).toBe(42)
    expect(progressFrame?.progress?.total).toBe(10 * 1024 * 1024)
    const final = mod.getLastAppUpdateStatus()
    expect(final.status).toBe('downloaded')
    expect(final.availableVersion).toBe('9.9.9')
    // An in-app notice for BOTH milestones — the missing user hint of the
    // old silent background check.
    expect(notices.map((n) => n.titleKey)).toEqual([
      'notify.appUpdateAvailable',
      'notify.appUpdateDownloaded'
    ])
  })

  it('installAppUpdate refuses before a download and calls quitAndInstall after', async () => {
    h.packaged = true
    const mod = await import('../../src/main/services/appUpdate')
    const early = await mod.installAppUpdate()
    expect(early.ok).toBe(false)
    expect(String(early.error)).toContain('No downloaded update')

    await mod.checkAppUpdate()
    emit('update-downloaded', { version: '9.9.9', files: trustedFiles() })
    const r = await mod.installAppUpdate()
    expect(r.ok).toBe(true)
    // Show the NSIS installer UI, relaunch after install.
    expect(h.quitCalls).toEqual([[false, true]])
  })

  it('initAppUpdate schedules a delayed startup check with one retry', async () => {
    vi.useFakeTimers()
    try {
      h.packaged = true
      h.fail = true
      const mod = await import('../../src/main/services/appUpdate')
      await mod.initAppUpdate({ enableAutoCheckUpdates: true })
      expect(h.checkCalls).toBe(0)
      await vi.advanceTimersByTimeAsync(4000)
      expect(h.checkCalls).toBe(1)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(h.checkCalls).toBe(2)
      // No third attempt — the second failure lands as an honest error.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(h.checkCalls).toBe(2)
      expect(mod.getLastAppUpdateStatus().status).toBe('error')
    } finally {
      vi.useRealTimers()
    }
  })

  it('initAppUpdate respects the disabled setting (no check scheduled)', async () => {
    vi.useFakeTimers()
    try {
      h.packaged = true
      const mod = await import('../../src/main/services/appUpdate')
      await mod.initAppUpdate({ enableAutoCheckUpdates: false })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(h.checkCalls).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('initAppUpdate does nothing in dev builds', async () => {
    vi.useFakeTimers()
    try {
      h.packaged = false
      const mod = await import('../../src/main/services/appUpdate')
      await mod.initAppUpdate({ enableAutoCheckUpdates: true })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(h.checkCalls).toBe(0)
      expect(h.listeners.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back to the check RESULT when the updater emits no events', async () => {
    h.packaged = true
    h.emitOnCheck = false
    h.latest = '9.9.9'
    const mod = await import('../../src/main/services/appUpdate')
    const r = await mod.checkAppUpdate()
    expect(r.status).toBe('available')
    expect(r.availableVersion).toBe('9.9.9')

    h.latest = APP_VERSION
    const r2 = await mod.checkAppUpdate()
    expect(r2.status).toBe('not-available')
  })

  it('tolerates an update-available event without a version but with trusted files', async () => {
    h.packaged = true
    const mod = await import('../../src/main/services/appUpdate')
    await mod.checkAppUpdate() // establishes availableVersion 9.9.9
    emit('update-available', { files: trustedFiles() })
    const s = mod.getLastAppUpdateStatus()
    expect(s.status).toBe('available')
    expect(s.availableVersion).toBe('9.9.9')
  })

  it('rejects update-available metadata missing files (fail-closed)', async () => {
    h.packaged = true
    const mod = await import('../../src/main/services/appUpdate')
    await mod.checkAppUpdate()
    for (const info of [
      {},
      { version: '9.9.9' },
      { version: '9.9.9', files: 'not-an-array' },
      { version: '9.9.9', files: [] },
      { version: '9.9.9', files: [{}] },
      { version: '9.9.9', files: [{ url: '' }] },
      { version: '9.9.9', files: [{ url: 'ComfyPilot.exe' }] },
      { version: '9.9.9', files: [{ url: '/ThzxxArt/ComfyPilot/x.exe' }] },
      { version: '9.9.9', files: [{ url: 'http://github.com/ThzxxArt/ComfyPilot/x.exe' }] },
      {
        version: '9.9.9',
        files: [{ url: 'https://github.com.evil.test/ThzxxArt/ComfyPilot/x.exe' }]
      },
      {
        version: '9.9.9',
        files: [{ url: 'https://github.com/OtherOrg/ComfyPilot/x.exe' }]
      },
      { version: '9.9.9', files: [{ url: null }] },
      {
        version: '9.9.9',
        files: [TRUSTED_FILES[0], { url: 'https://evil.example/x.exe' }]
      }
    ]) {
      emit('update-available', info)
      const s = mod.getLastAppUpdateStatus()
      expect(s.status, JSON.stringify(info)).toBe('error')
      expect(s.error).toMatch(/publisher/i)
    }
  })

  it('trust-validates the manual check fallback result before reporting available', async () => {
    h.packaged = true
    h.emitOnCheck = false
    for (const info of [
      { version: '9.9.9' },
      { version: '9.9.9', files: [] },
      { version: '9.9.9', files: [{ url: 'https://evil.example/ComfyPilot-9.9.9.exe' }] },
      { version: '9.9.9', files: [{ url: 'http://github.com/ThzxxArt/ComfyPilot/x.exe' }] }
    ]) {
      vi.resetModules()
      h.overrideInfo = info
      const mod = await import('../../src/main/services/appUpdate')
      const r = await mod.checkAppUpdate()
      expect(r.status, JSON.stringify(info)).toBe('error')
      expect(r.error).toMatch(/publisher/i)
    }

    vi.resetModules()
    h.overrideInfo = { version: '9.9.9', files: trustedFiles() }
    const mod = await import('../../src/main/services/appUpdate')
    const r = await mod.checkAppUpdate()
    expect(r.status).toBe('available')
    expect(r.availableVersion).toBe('9.9.9')
  })

  it('rejects an update published outside the ComfyPilot GitHub repository', async () => {
    h.packaged = true
    const mod = await import('../../src/main/services/appUpdate')
    await mod.checkAppUpdate()
    emit('update-available', {
      version: '9.9.9',
      files: [{ url: 'https://evil.example/ComfyPilot-9.9.9.exe' }]
    })
    const s = mod.getLastAppUpdateStatus()
    expect(s.status).toBe('error')
    expect(s.error).toMatch(/publisher/i)
  })

  it('rejects an untrusted downloaded update and never auto-installs on quit', async () => {
    h.packaged = true
    const mod = await import('../../src/main/services/appUpdate')
    const updater = (await import('electron-updater')).autoUpdater as {
      autoInstallOnAppQuit?: boolean
    }
    updater.autoInstallOnAppQuit = true
    await mod.initAppUpdate({ enableAutoCheckUpdates: false })
    expect(updater.autoInstallOnAppQuit).toBe(false)
    emit('update-downloaded', {
      version: '9.9.9',
      files: [{ url: 'http://github.com/ThzxxArt/ComfyPilot/releases/download/v9/9.9.9.exe' }]
    })
    const s = mod.getLastAppUpdateStatus()
    expect(s.status).toBe('error')
    expect(s.error).toMatch(/untrusted publisher/i)
  })

  it('accepts a GitHub-hosted ComfyPilot release file', async () => {
    h.packaged = true
    const mod = await import('../../src/main/services/appUpdate')
    await mod.checkAppUpdate()
    emit('update-available', {
      version: '9.9.9',
      files: [
        {
          url: 'https://github.com/ThzxxArt/ComfyPilot/releases/download/v9.9.9/ComfyPilot.exe'
        }
      ]
    })
    expect(mod.getLastAppUpdateStatus().status).toBe('available')
  })
})
