/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * High-intensity unit tests for InstanceService:
 * pure escaping helpers, config persistence, launch preview/script export,
 * discovery scoring, version cache, env probe, diagnostics, port helpers,
 * and the full start/waitReady/stop/restart/forceKill lifecycle including
 * generation fencing and the ready-probe extend window.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { join, dirname } from 'path'
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import type { ComfyInstanceConfig, LaunchOptions } from '@shared/types'

// ---------------------------------------------------------------------------
// hoisted mutable state shared with module mocks
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => {
  type Cb = (...args: unknown[]) => void

  function miniEmitter(): {
    on: (ev: string, cb: Cb) => unknown
    once: (ev: string, cb: Cb) => unknown
    emit: (ev: string, ...args: unknown[]) => boolean
    listeners: (ev: string) => Cb[]
  } {
    const map = new Map<string, Cb[]>()
    const api = {
      on(ev: string, cb: Cb) {
        if (!map.has(ev)) map.set(ev, [])
        map.get(ev)!.push(cb)
        return api
      },
      once(ev: string, cb: Cb) {
        const wrapped: Cb = (...args) => {
          const arr = map.get(ev) || []
          const i = arr.indexOf(wrapped)
          if (i >= 0) arr.splice(i, 1)
          cb(...args)
        }
        return api.on(ev, wrapped)
      },
      emit(ev: string, ...args: unknown[]) {
        const arr = map.get(ev) || []
        for (const cb of [...arr]) cb(...args)
        return arr.length > 0
      },
      listeners(ev: string) {
        return map.get(ev) || []
      }
    }
    return api
  }

  const state = {
    homeDir: '',
    userData: '',
    logs: '',
    instances: [] as Array<Record<string, unknown>>,
    settings: {
      theme: 'light',
      locale: 'zh-CN',
      modelScanRoots: [] as string[],
      proxy: {
        enabled: false,
        protocol: 'http',
        host: '',
        port: 7890,
        username: '',
        password: '',
        bypass: ''
      }
    } as Record<string, unknown>,
    upsertCalls: [] as Array<Record<string, unknown>>,
    deleteCalls: [] as string[],
    portsInUse: new Set<number>(),
    portErrors: new Map<number, string>(),
    fetchImpl: null as null | ((url: string) => Promise<unknown>),
    execHandler: null as
      | null
      | ((
          cmd: string,
          args: string[],
          opts: unknown
        ) => {
          stdout?: string
          stderr?: string
          error?: Error
          hang?: boolean
        }),
    findInRuntimes: null as string | null,
    findInRuntimesThrow: null as Error | null,
    lastChild: null as null | Record<string, unknown>,
    spawnCount: 0,
    /** Captured argv/opts of the most recent spawn (0.1.9 spawn-contract tests). */
    lastSpawn: null as null | { cmd: string; args: string[]; opts: unknown },
    spawnFail: null as Error | null,
    /**
     * 0.1.17 (WP3): real children emit 'exit' after a successful kill and
     * stop() now awaits that. Set true to model a process that ignores the
     * polite signal (SIGTERM→SIGKILL escalation tests).
     */
    childIgnoresKill: false,
    /** Delay before a killed child emits 'exit' (models taskkill racing reaping). */
    exitDelayMs: 0,
    spawnExitImmediate: null as null | { code: number | null; signal: string | null },
    saveDialogResult: { canceled: true, filePath: undefined } as {
      canceled: boolean
      filePath?: string
    },
    // direct process.kill spy storage (forceKill pid fallback)
    processKillCalls: [] as Array<string | number>
  }

  type Child = {
    stdout: ReturnType<typeof miniEmitter>
    stderr: ReturnType<typeof miniEmitter>
    pid: number
    exitCode: number | null
    signalCode: string | null
    killed: boolean
    killSignals: string[]
    kill: (signal?: string) => boolean
    on: (ev: string, cb: Cb) => unknown
    once: (ev: string, cb: Cb) => unknown
    emit: (ev: string, ...args: unknown[]) => boolean
  }

  function makeChild(): Child {
    const em = miniEmitter()
    let nextPid = 4000 + state.spawnCount
    const child: Child = {
      stdout: miniEmitter(),
      stderr: miniEmitter(),
      pid: nextPid,
      exitCode: null,
      signalCode: null,
      killed: false,
      killSignals: [],
      kill(signal?: string) {
        child.killSignals.push(signal || 'SIGTERM')
        child.killed = true
        // A real process emits 'exit' shortly after a successful kill; stop()
        // awaits it (0.1.17 WP3). `childIgnoresKill` models a stuck process.
        if (!state.childIgnoresKill) {
          const fire = (): void => {
            if (child.exitCode === null) {
              child.exitCode = 0
              child.signalCode = signal || 'SIGTERM'
              em.emit('exit', 0, signal || 'SIGTERM')
            }
          }
          // A delayed 'exit' models taskkill returning before libuv reaps the
          // child — the window where the old race reported exited:false.
          const delay = Number(state.exitDelayMs || 0)
          if (delay > 0) setTimeout(fire, delay)
          else queueMicrotask(fire)
        }
        return true
      },
      on: em.on,
      once: em.once,
      emit: em.emit
    }
    return child
  }

  function fetchDefault(url: string): Promise<unknown> {
    if (state.fetchImpl) return state.fetchImpl(url)
    return Promise.resolve({ ok: false, json: async () => ({}) })
  }

  return { state, miniEmitter, makeChild, fetchDefault }
})

// ---------------------------------------------------------------------------
// module mocks
// ---------------------------------------------------------------------------
vi.mock('os', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  const patched = {
    ...actual,
    homedir: () => h.state.homeDir
  }
  return { ...patched, default: patched }
})

vi.mock('net', () => {
  const createServer = (): unknown => {
    const em = h.miniEmitter()
    const server = {
      once: em.once,
      on: em.on,
      listen(port: number) {
        queueMicrotask(() => {
          const custom = h.state.portErrors.get(port)
          if (custom) {
            em.emit('error', Object.assign(new Error(custom), { code: 'EACCES' }))
          } else if (h.state.portsInUse.has(port)) {
            em.emit(
              'error',
              Object.assign(new Error(`EADDRINUSE: ${port}`), { code: 'EADDRINUSE' })
            )
          } else {
            em.emit('listening')
          }
        })
        return server
      },
      close(cb?: () => void) {
        queueMicrotask(() => cb?.())
        return server
      }
    }
    return server
  }
  return { createServer, default: { createServer } }
})

vi.mock('child_process', () => {
  type ExecCb = (err: Error | null, stdout: string, stderr: string) => void
  const execFile = (cmd: string, args: string[], opts: unknown, cb?: ExecCb): unknown => {
    const callback = typeof opts === 'function' ? (opts as unknown as ExecCb) : cb
    const optsArg = typeof opts === 'function' ? undefined : opts
    const finish = (err: Error | null, out: string, errOut: string): void => {
      queueMicrotask(() => {
        if (typeof callback === 'function') callback(err, out, errOut)
      })
    }
    const handler = h.state.execHandler
    if (handler) {
      let result: ReturnType<typeof handler>
      try {
        result = handler(cmd, args as string[], optsArg)
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)), '', '')
        return { pid: 1, exitCode: null, kill: () => undefined }
      }
      if (result.hang) return { pid: 1, exitCode: null, kill: () => undefined }
      if (result.error) finish(result.error, result.stdout || '', result.stderr || '')
      else finish(null, result.stdout || '', result.stderr || '')
    } else {
      // 0.2.5: launch refuses an interpreter whose version cannot be parsed.
      // The default fake interpreter is the supported runtime.
      finish(null, args.includes('--version') ? 'Python 3.13.18' : '', '')
    }
    return { pid: 1, exitCode: null, kill: () => undefined }
  }
  Object.defineProperty(execFile, Symbol.for('nodejs.util.promisify.custom'), {
    value: (cmd: string, args: string[], opts?: unknown) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFile(cmd, args, opts, (err, stdout, stderr) => {
          if (err) reject(err)
          else resolve({ stdout, stderr })
        })
      })
  })

  const spawn = (_cmd: string, _args: string[], _opts: unknown): unknown => {
    h.state.spawnCount += 1
    h.state.lastSpawn = { cmd: _cmd, args: [..._args], opts: _opts }
    if (h.state.spawnFail) throw h.state.spawnFail
    const child = h.makeChild()
    h.state.lastChild = child as unknown as Record<string, unknown>
    if (h.state.spawnExitImmediate) {
      const spec = h.state.spawnExitImmediate
      setTimeout(() => child.emit('exit', spec.code, spec.signal), 0)
    }
    return child
  }

  return { execFile, spawn }
})

vi.mock('electron', () => ({
  app: { getPath: () => h.state.userData },
  dialog: {
    showSaveDialog: async () => h.state.saveDialogResult
  }
}))

vi.mock('../../src/main/services/db', () => ({
  loadSettings: () => h.state.settings,
  loadInstanceConfigs: () => h.state.instances as unknown[],
  upsertInstanceConfig: (c: Record<string, unknown>) => {
    h.state.upsertCalls.push({ ...c })
    const idx = h.state.instances.findIndex((x) => x.id === c.id)
    if (idx >= 0) h.state.instances[idx] = { ...c }
    else h.state.instances.push({ ...c })
  },
  deleteInstanceConfig: (id: string) => {
    h.state.deleteCalls.push(id)
    const idx = h.state.instances.findIndex((x) => x.id === id)
    if (idx >= 0) {
      h.state.instances.splice(idx, 1)
      return true
    }
    return false
  },
  logsDir: () => h.state.logs,
  userDataDir: () => h.state.userData
}))

vi.mock('../../src/main/services/proxy', () => ({
  proxyEnv: vi.fn(() => ({ HTTP_PROXY: 'http://proxy.test:7890' }))
}))

vi.mock('../../src/main/services/bootstrap', () => ({
  findInRuntimes: () => {
    if (h.state.findInRuntimesThrow) throw h.state.findInRuntimesThrow
    return h.state.findInRuntimes
  }
}))

// ---------------------------------------------------------------------------
// imports under test (after mocks)
// ---------------------------------------------------------------------------
import {
  InstanceService,
  quoteCommandLineArg,
  escapeForBat,
  escapeForSh,
  resolveRuntimesPythonSync
} from '../../src/main/services/instance'
import { capabilityService } from '../../src/main/services/capabilities'

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const ROOT = join(tmpdir(), 'cp-instance-svc')

/**
 * 0.1.18 (CI): stop()/killAllNow() take a `taskkill` branch on win32, so the
 * POSIX signal expectations are only meaningful with a forced platform — the
 * same trick processTree.test.ts uses. Returns a restore function.
 */
function forcePlatform(value: NodeJS.Platform): () => void {
  const real = process.platform
  Object.defineProperty(process, 'platform', { value, configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: real, configurable: true })
}
const HOME = join(ROOT, 'home')
const USER = join(ROOT, 'user')
const LOGS = join(ROOT, 'logs')
const COMFY = join(ROOT, 'comfy')

function resetDirs(): void {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  mkdirSync(USER, { recursive: true })
  mkdirSync(LOGS, { recursive: true })
  mkdirSync(COMFY, { recursive: true })
  // 0.2.5 WP10: launch requires a ComfyUI fingerprint before spawning.
  writeFileSync(join(COMFY, 'main.py'), 'print(1)\n')
  mkdirSync(join(COMFY, 'comfy'), { recursive: true })
  writeFileSync(join(COMFY, 'comfy', 'cli_args.py'), "parser.add_argument('--listen')\n")
}

function cfg(over: Partial<ComfyInstanceConfig> = {}): ComfyInstanceConfig {
  return {
    id: 'inst-1',
    name: 'Alpha',
    path: COMFY,
    pythonPath: '',
    venvPath: '',
    port: 8188,
    listen: '127.0.0.1',
    extraArgs: [],
    argTemplateId: 'default',
    enabled: true,
    notes: '',
    autoStart: false,
    frontendVersion: '',
    pinned: false,
    ...over
  }
}

function register(...list: Array<ComfyInstanceConfig | Record<string, unknown>>): void {
  h.state.instances.length = 0
  for (const c of list) h.state.instances.push({ ...(c as Record<string, unknown>) })
}

function isApiStatsUrl(url: string): boolean {
  return String(url).endsWith('/api/system_stats')
}

function okStats(url: string): Promise<unknown> {
  if (isApiStatsUrl(url)) {
    return Promise.resolve({ ok: true, json: async () => ({ system: { os: 'x' } }) })
  }
  return Promise.resolve({ ok: false, json: async () => ({}) })
}

function failFetch(url: string): Promise<unknown> {
  if (isApiStatsUrl(url)) {
    return Promise.reject(new Error('ECONNREFUSED'))
  }
  return Promise.resolve({ ok: false, json: async () => ({}) })
}

function childOf(svc: InstanceService, id: string): ReturnType<typeof h.makeChild> {
  const rt = (
    svc as unknown as {
      runtimes: Map<string, { process?: ReturnType<typeof h.makeChild> }>
    }
  ).runtimes.get(id)
  return rt!.process!
}

function pokeRuntime(svc: InstanceService, id: string, patch: Record<string, unknown>): void {
  const rt = (
    svc as unknown as {
      runtimes: Map<string, Record<string, unknown>>
    }
  ).runtimes.get(id)
  Object.assign(rt!, patch)
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf-8')
}

let svc: InstanceService

beforeEach(() => {
  resetDirs()
  h.state.homeDir = HOME
  h.state.userData = USER
  h.state.logs = LOGS
  h.state.instances = []
  h.state.upsertCalls = []
  h.state.deleteCalls = []
  h.state.portsInUse = new Set()
  h.state.portErrors = new Map()
  h.state.fetchImpl = okStats
  h.state.execHandler = null
  h.state.findInRuntimes = null
  h.state.findInRuntimesThrow = null
  h.state.lastChild = null
  h.state.spawnCount = 0
  h.state.lastSpawn = null
  h.state.spawnFail = null
  h.state.childIgnoresKill = false
  h.state.spawnExitImmediate = null
  h.state.saveDialogResult = { canceled: true, filePath: undefined }
  h.state.processKillCalls = []
  h.state.settings = {
    theme: 'light',
    locale: 'zh-CN',
    modelScanRoots: [],
    proxy: {
      enabled: false,
      protocol: 'http',
      host: '',
      port: 7890,
      username: '',
      password: '',
      bypass: ''
    }
  }
  process.env.COMFYUI_PATH = ''
  process.env.USERPROFILE = HOME
  process.env.LOCALAPPDATA = join(HOME, 'AppData', 'Local')
  globalThis.fetch = vi.fn((input: unknown) =>
    h.fetchDefault(String(input))
  ) as unknown as typeof fetch
  svc = new InstanceService()
})

afterEach(() => {
  try {
    svc.killAllNow()
  } catch {
    /* ignore */
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ===========================================================================
// pure helpers
// ===========================================================================
describe('quoteCommandLineArg', () => {
  it('passes through tokens without special characters', () => {
    expect(quoteCommandLineArg('python')).toBe('python')
    expect(quoteCommandLineArg('--port')).toBe('--port')
    expect(quoteCommandLineArg('C:\\ComfyUI\\main.py')).toBe('C:\\ComfyUI\\main.py')
  })

  it('quotes tokens containing whitespace', () => {
    expect(quoteCommandLineArg('C:\\Program Files\\python.exe')).toBe(
      '"C:\\Program Files\\python.exe"'
    )
  })

  it('escapes embedded double quotes inside the wrapped form', () => {
    expect(quoteCommandLineArg('say "hi"')).toBe('"say \\"hi\\""')
  })

  it('quotes cmd metacharacters', () => {
    expect(quoteCommandLineArg('a&b')).toBe('"a&b"')
    expect(quoteCommandLineArg('100%')).toBe('"100%"')
  })
})

describe('escapeForBat', () => {
  it('doubles percent signs', () => {
    expect(escapeForBat('50%')).toBe('"50%%"')
  })

  it('doubles double quotes (cmd style, not backslash)', () => {
    expect(escapeForBat('a"b')).toBe('"a""b"')
  })

  it('caret-escapes metacharacters', () => {
    expect(escapeForBat('a&b|c<d>e^f!g')).toBe('"a^&b^|c^<d^>e^^f^!g"')
  })

  it('wraps plain values in quotes too', () => {
    expect(escapeForBat('plain')).toBe('"plain"')
  })
})

describe('escapeForSh', () => {
  it('wraps in single quotes', () => {
    expect(escapeForSh('hello')).toBe("'hello'")
  })

  it('escapes embedded single quotes using backslash-quote', () => {
    expect(escapeForSh("it's")).toBe("'it'\\''s'")
  })
})

describe('resolveRuntimesPythonSync', () => {
  it('returns the portable python when present', () => {
    h.state.findInRuntimes = 'C:/runtimes/python.exe'
    expect(resolveRuntimesPythonSync()).toBe('C:/runtimes/python.exe')
  })

  it('returns null when bootstrap has nothing', () => {
    h.state.findInRuntimes = null
    expect(resolveRuntimesPythonSync()).toBeNull()
  })

  it('returns null when bootstrap throws', () => {
    h.state.findInRuntimesThrow = new Error('runtimes exploded')
    expect(resolveRuntimesPythonSync()).toBeNull()
  })
})

// ===========================================================================
// list / save / remove
// ===========================================================================
describe('list()', () => {
  it('sorts pinned first, then running, then by name', () => {
    register(
      cfg({ id: 'a', name: 'aaa', pinned: false }),
      cfg({ id: 'b', name: 'bbb', pinned: false }),
      cfg({ id: 'p', name: 'zzz', pinned: true }),
      cfg({ id: 'c', name: 'ccc', pinned: false })
    )
    // make 'b' running by adopting
    h.state.fetchImpl = okStats
    h.state.portsInUse.add(8188)
    // only one instance shares port 8188 — adopt sets that runtime to running
    const ids = svc.list().map((i) => i.id)
    // pinned first
    expect(ids[0]).toBe('p')
  })

  it('normalizes legacy fields omitted from old JSONC records', () => {
    register({
      id: 'old',
      name: 'Old',
      path: COMFY,
      port: 8199,
      listen: '127.0.0.1'
      // pinned / autoStart / extraArgs intentionally missing
    } as unknown as Record<string, unknown>)
    const [info] = svc.list()
    expect(info.pinned).toBe(false)
    expect(info.autoStart).toBe(false)
    expect(info.extraArgs).toEqual([])
    expect(info.managerEnabled).toBe(false)
    expect(info.port).toBe(8199)
    expect(info.url).toBe('http://127.0.0.1:8199')
  })

  it('maps 0.0.0.0 listen to loopback URL and flags manager', () => {
    register(cfg({ id: 'm', name: 'Mgr', listen: '0.0.0.0', extraArgs: ['--enable-manager'] }))
    const [info] = svc.list()
    expect(info.url).toBe('http://127.0.0.1:8188')
    expect(info.managerEnabled).toBe(true)
  })

  it('keeps running entries ahead of stopped siblings', async () => {
    register(cfg({ id: 'run', name: 'zz-run' }), cfg({ id: 'stop', name: 'aa-stop' }))
    // adopt 'run' so its status becomes running
    h.state.fetchImpl = okStats
    h.state.portsInUse.add(8188)
    await svc.start('run', { adoptExternal: true })
    const infos = svc.list()
    expect(infos[0].id).toBe('run')
    expect(infos[0].status).toBe('running')
  })
})

describe('save()', () => {
  it('assigns a uuid when id is empty', () => {
    const info = svc.save(cfg({ id: '' }))
    expect(info.id).toMatch(/^[0-9a-f-]{36}$/i)
    expect(h.state.upsertCalls).toHaveLength(1)
    expect(h.state.upsertCalls[0].id).toBe(info.id)
  })

  it('persists only configuration fields (strips runtime junk)', () => {
    const dirty = {
      ...cfg({ id: 'keep' }),
      status: 'running',
      pid: 999,
      url: 'http://x',
      startedAt: 1,
      uptimeMs: 2,
      lastError: 'nope',
      version: '1.2.3',
      managerEnabled: true
    }
    const info = svc.save(dirty as unknown as ComfyInstanceConfig)
    const persisted = h.state.upsertCalls[0]
    expect(persisted).not.toHaveProperty('status')
    expect(persisted).not.toHaveProperty('pid')
    expect(persisted).not.toHaveProperty('url')
    expect(persisted).not.toHaveProperty('uptimeMs')
    expect(persisted).not.toHaveProperty('lastError')
    expect(persisted).not.toHaveProperty('version')
    expect(persisted.id).toBe('keep')
    expect(info.id).toBe('keep')
  })

  it('fills defaults for missing optional fields', () => {
    const bare = {
      id: 'bare',
      name: 'Bare',
      path: COMFY
    } as unknown as ComfyInstanceConfig
    const info = svc.save(bare)
    expect(info.pythonPath).toBe('')
    expect(info.venvPath).toBe('')
    expect(info.port).toBe(8188)
    expect(info.listen).toBe('127.0.0.1')
    expect(info.extraArgs).toEqual([])
    expect(info.argTemplateId).toBe('default')
    expect(info.enabled).toBe(true)
    expect(info.notes).toBe('')
    expect(info.frontendVersion).toBe('')
    expect(info.pinned).toBe(false)
    expect(info.autoStart).toBe(false)
  })

  it('coerces non-array extraArgs to empty array on save', () => {
    const bad = {
      ...cfg({ id: 'bad' }),
      extraArgs: '--cpu --highvram'
    } as unknown as ComfyInstanceConfig
    const info = svc.save(bad)
    expect(info.extraArgs).toEqual([])
  })
})

describe('remove()', () => {
  it('kills a live process, bumps generation and deletes the DB row', async () => {
    register(cfg({ id: 'gone' }))
    h.state.fetchImpl = okStats
    h.state.portsInUse.add(8188)
    // adopt gives us a runtime without a child; force a child in place
    void svc.list()
    const child = h.makeChild()
    pokeRuntime(svc, 'gone', {
      process: child,
      pid: child.pid,
      managed: true,
      generation: 1,
      status: 'running'
    })
    const removed = await svc.remove('gone')
    expect(removed).toBe(true)
    expect(h.state.deleteCalls).toContain('gone')
  })

  it('still deletes when no runtime exists', async () => {
    register(cfg({ id: 'nope' }))
    expect(await svc.remove('nope')).toBe(true)
    expect(h.state.deleteCalls).toContain('nope')
    expect(await svc.remove('nope')).toBe(false)
  })
})

// ===========================================================================
// previewLaunch / resolvePython / buildArgs
// ===========================================================================
describe('previewLaunch()', () => {
  it('throws for unknown instance', () => {
    register()
    expect(() => svc.previewLaunch('missing')).toThrow(/not found/)
  })

  it('prefers venv Scripts/python.exe on Windows layout', () => {
    const venv = join(ROOT, 'venv-win')
    write(join(venv, 'Scripts', 'python.exe'), 'exe')
    register(cfg({ id: 'v1', venvPath: venv, pythonPath: 'should-not-win' }))
    const preview = svc.previewLaunch('v1')
    expect(preview.python).toBe(join(venv, 'Scripts', 'python.exe'))
  })

  it('falls back to venv bin/python on unix layout', () => {
    const venv = join(ROOT, 'venv-unix')
    write(join(venv, 'bin', 'python'), 'exe')
    register(cfg({ id: 'v2', venvPath: venv, pythonPath: 'should-not-win' }))
    expect(svc.previewLaunch('v2').python).toBe(join(venv, 'bin', 'python'))
  })

  it('falls through empty venv to pythonPath', () => {
    const venv = join(ROOT, 'venv-empty')
    mkdirSync(venv, { recursive: true })
    register(cfg({ id: 'v3', venvPath: venv, pythonPath: 'D:/py/python.exe' }))
    expect(svc.previewLaunch('v3').python).toBe('D:/py/python.exe')
  })

  it('uses pythonPath when no venv is configured', () => {
    register(cfg({ id: 'v4', pythonPath: 'C:/custom/python.exe' }))
    expect(svc.previewLaunch('v4').python).toBe('C:/custom/python.exe')
  })

  it('prefers portable python_embeded next to the install', () => {
    write(join(COMFY, 'python_embeded', 'python.exe'), 'exe')
    register(cfg({ id: 'v5' })) // no venvPath / pythonPath — embed wins
    expect(svc.previewLaunch('v5').python).toBe(join(COMFY, 'python_embeded', 'python.exe'))
  })

  it('pythonPath still wins over embeds (documented priority)', () => {
    write(join(COMFY, 'python_embeded', 'python.exe'), 'exe')
    register(cfg({ id: 'v5b', pythonPath: 'explicit-python' }))
    expect(svc.previewLaunch('v5b').python).toBe('explicit-python')
  })

  it('accepts the python_embedded spelling too', () => {
    write(join(COMFY, 'python_embedded', 'python.exe'), 'exe')
    register(cfg({ id: 'v6' }))
    expect(svc.previewLaunch('v6').python).toBe(join(COMFY, 'python_embedded', 'python.exe'))
  })

  it('falls back to ComfyPilot runtimes python', () => {
    h.state.findInRuntimes = join(USER, 'runtimes', 'python', 'python.exe')
    register(cfg({ id: 'v7' }))
    expect(svc.previewLaunch('v7').python).toBe(join(USER, 'runtimes', 'python', 'python.exe'))
  })

  it('last-resorts to bare python', () => {
    register(cfg({ id: 'v8' }))
    expect(svc.previewLaunch('v8').python).toBe('python')
  })

  it('merges template args and extraArgs into the command line', () => {
    register(
      cfg({
        id: 'args',
        argTemplateId: 'preview-taesd',
        extraArgs: ['--highvram']
      })
    )
    const preview = svc.previewLaunch('args')
    expect(preview.args[0]).toBe(join(COMFY, 'main.py'))
    expect(preview.args).toContain('--preview-method')
    expect(preview.args).toContain('taesd')
    expect(preview.args).toContain('--highvram')
    expect(preview.args).toContain('--port')
    expect(preview.args).toContain('8188')
    expect(preview.commandLine).toContain('--preview-method')
    expect(preview.cwd).toBe(COMFY)
  })

  it('splits legacy string extraArgs on whitespace', () => {
    register({
      ...cfg({ id: 'legacy' }),
      extraArgs: '--cpu  --lowvram'
    } as unknown as Record<string, unknown>)
    const preview = svc.previewLaunch('legacy')
    expect(preview.args).toContain('--cpu')
    expect(preview.args).toContain('--lowvram')
  })

  it('uses default port/listen fallbacks when they are zero/empty', () => {
    register(cfg({ id: 'dflt', port: 0, listen: '' }))
    const preview = svc.previewLaunch('dflt')
    expect(preview.args).toContain('8188')
    expect(preview.args).toContain('127.0.0.1')
  })

  it('renders structured launchProfile and dedupes the lan template --listen', () => {
    register(
      cfg({
        id: 'profile',
        argTemplateId: 'lan',
        launchProfile: {
          previewMethod: 'taesd',
          previewSize: 768,
          disableAutoLaunch: true,
          reserveVram: 1.5
        }
      })
    )
    const preview = svc.previewLaunch('profile')
    // lan template brings --listen 0.0.0.0; the config listen must not duplicate it.
    expect(preview.args.filter((a) => a === '--listen')).toHaveLength(1)
    expect(preview.args).toContain('0.0.0.0')
    expect(preview.args).toContain('--preview-method')
    expect(preview.args).toContain('--preview-size')
    expect(preview.args).toContain('--reserve-vram')
    expect(preview.args).toContain('--disable-auto-launch')
    expect(preview.validationErrors).toEqual([])
  })

  it('surfaces validation errors for conflicting free-text args', () => {
    register(cfg({ id: 'conflict', extraArgs: ['--highvram', '--lowvram'] }))
    const preview = svc.previewLaunch('conflict')
    expect(preview.validationErrors?.map((e) => e.code)).toContain('vram-conflict')
  })
})

// ===========================================================================
// launch argument validation gate (0.1.9)
// ===========================================================================
describe('launch arg validation gate', () => {
  it('refuses to start with mutually exclusive flags before spawning', async () => {
    register(cfg({ id: 'badargs', extraArgs: ['--cache-none', '--high-ram'] }))
    await expect(svc.start('badargs')).rejects.toMatchObject({ code: 'LAUNCH_ARGS_INVALID' })
    // The whole point of the gate: nothing was ever spawned.
    expect(h.state.spawnCount).toBe(0)
  })

  it('refuses invalid args before persisting a relocated port', async () => {
    register(cfg({ id: 'badrelo', port: 8188, extraArgs: ['--highvram', '--lowvram'] }))
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = failFetch
    await expect(
      svc.start('badrelo', { relocatePort: true } as LaunchOptions)
    ).rejects.toMatchObject({ code: 'LAUNCH_ARGS_INVALID' })
    // No half-applied side effects: port stays 8188, nothing spawned.
    expect(h.state.upsertCalls.some((c) => c.id === 'badrelo' && c.port !== 8188)).toBe(false)
    expect(h.state.spawnCount).toBe(0)
  })

  it('refuses a Python 3.12 interpreter with migration-required and never spawns (WP8)', async () => {
    register(cfg({ id: 'py312', venvPath: '', pythonPath: 'C:/py312/python.exe' }))
    h.state.fetchImpl = failFetch
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.12.10' }
      return { stdout: '' }
    }
    await expect(svc.start('py312')).rejects.toMatchObject({
      code: 'PYTHON_MIGRATION_REQUIRED'
    })
    expect(h.state.spawnCount).toBe(0)
    const persisted = h.state.upsertCalls.filter((c) => c.id === 'py312').pop()
    expect(persisted?.migrationState).toBe('required')
    expect(String(persisted?.migrationError || '')).toMatch(/Unsupported Python 3\.12/)
    const info = svc.list().find((i) => i.id === 'py312')
    expect(info?.status).toBe('migration-required')
  })

  it('normalizes launchProfile on save (strips defaults, keeps explicit false)', () => {
    const info = svc.save(
      cfg({
        id: 'norm',
        launchProfile: {
          vram: 'default',
          cache: 'default',
          fastDisk: false,
          previewMethod: 'taesd',
          offline: true
        }
      })
    )
    // `false` is a real decision for toggles (e.g. disableAutoLaunch opt-out).
    expect(info.launchProfile).toEqual({ fastDisk: false, previewMethod: 'taesd', offline: true })
  })
})

// ===========================================================================
// spawn argv contract (0.1.9) — the mocked spawn now captures cmd/args/opts
// ===========================================================================
describe('spawn argv contract', () => {
  it('spawns the rendered argv in template → profile → extra-model-paths → free-text order', async () => {
    write(join(COMFY, 'extra_model_paths.yaml'), 'comfyui:\n  base_path: .\n')
    register(
      cfg({
        id: 'spawnargs',
        argTemplateId: 'preview-taesd',
        extraArgs: ['--cpu'],
        launchProfile: { disableAutoLaunch: true, cache: 'none' }
      })
    )
    h.state.fetchImpl = okStats
    await svc.start('spawnargs')
    const sp = h.state.lastSpawn
    expect(sp).toBeTruthy()
    expect(sp!.cmd).toBe(svc.previewLaunch('spawnargs').python)
    expect(sp!.args[0]).toBe(join(COMFY, 'main.py'))
    expect(sp!.args.slice(1, 4)).toEqual(['--port', '8188', '--listen'])
    const line = sp!.args.join(' ')
    expect(line).toContain('--preview-method taesd')
    expect(line.indexOf('--preview-method')).toBeLessThan(line.indexOf('--disable-auto-launch'))
    expect(line.indexOf('--cache-none')).toBeLessThan(line.indexOf('--extra-model-paths-config'))
    expect(line.indexOf('--extra-model-paths-config')).toBeLessThan(line.indexOf('--cpu'))
    expect(sp!.args).toContain(join(COMFY, 'extra_model_paths.yaml'))
    expect((sp!.opts as { cwd?: string }).cwd).toBe(COMFY)
  })

  it('does not duplicate --extra-model-paths-config when free text provides it', () => {
    write(join(COMFY, 'extra_model_paths.yaml'), 'x')
    register(cfg({ id: 'spawnargs2', extraArgs: ['--extra-model-paths-config', 'custom.yaml'] }))
    const preview = svc.previewLaunch('spawnargs2')
    expect(preview.args.filter((a) => a === '--extra-model-paths-config')).toHaveLength(1)
  })

  it('appends --disable-auto-launch by default and skips it when declared', () => {
    register(cfg({ id: 'auto1' }))
    const preview = svc.previewLaunch('auto1')
    expect(preview.args.filter((a) => a === '--disable-auto-launch')).toHaveLength(1)

    register(cfg({ id: 'auto2', extraArgs: ['--auto-launch'] }))
    const declared = svc.previewLaunch('auto2')
    expect(declared.args).not.toContain('--disable-auto-launch')

    register(cfg({ id: 'auto3', launchProfile: { disableAutoLaunch: true } }))
    const viaProfile = svc.previewLaunch('auto3')
    expect(viaProfile.args.filter((a) => a === '--disable-auto-launch')).toHaveLength(1)

    // Explicit opt-out: the profile toggle set to false must actually change
    // behaviour (no default --disable-auto-launch).
    register(cfg({ id: 'auto4', launchProfile: { disableAutoLaunch: false } }))
    const optedOut = svc.previewLaunch('auto4')
    expect(optedOut.args).not.toContain('--disable-auto-launch')
    expect(optedOut.validationErrors).toEqual([])
  })

  it('logs advisories but still starts when free text has an unknown flag', async () => {
    register(cfg({ id: 'spawnwarn', extraArgs: ['--totally-unknown-flag'] }))
    h.state.fetchImpl = okStats
    await svc.start('spawnwarn')
    const logs = svc.getLogs('spawnwarn').map((l) => l.message)
    expect(logs.some((m) => m.includes('--totally-unknown-flag'))).toBe(true)
    expect(h.state.spawnCount).toBeGreaterThanOrEqual(1)
  })

  it('does not warn about recent flags the installed cli_args.py declares', async () => {
    write(
      join(COMFY, 'comfy', 'cli_args.py'),
      "parser.add_argument('--fast-disk')\n" +
        "parser.add_argument('--enable-assets')\n" +
        "parser.add_argument('--enable-asset-hashing')\n"
    )
    register(
      cfg({
        id: 'spawnrecent',
        launchProfile: { fastDisk: true, assets: true, assetHashing: true }
      })
    )
    h.state.fetchImpl = okStats
    await svc.start('spawnrecent')
    const logs = svc.getLogs('spawnrecent')
    expect(logs.some((l) => l.message.includes('requires a recent ComfyUI build'))).toBe(false)
    expect(h.state.spawnCount).toBeGreaterThanOrEqual(1)
  })

  it('still warns for a recent flag on a build that does not declare it', async () => {
    write(join(COMFY, 'comfy', 'cli_args.py'), "parser.add_argument('--listen')\n")
    write(join(COMFY, 'comfyui_version.py'), '__version__ = "0.30.0"\n')
    register(cfg({ id: 'spawnold', launchProfile: { fastDisk: true } }))
    h.state.fetchImpl = okStats
    await svc.start('spawnold')
    const logs = svc.getLogs('spawnold')
    const warning = logs.find((l) => l.message.includes('--fast-disk requires a recent'))
    expect(warning?.level).toBe('warn')
  })

  it('writes unknown-version advisories at info level, not warn', async () => {
    write(join(COMFY, 'main.py'), 'print(1)\n')
    write(join(COMFY, 'comfy', 'cli_args.py'), "parser.add_argument('--listen')\n")
    register(cfg({ id: 'spawninfo', launchProfile: { fastDisk: true } }))
    h.state.fetchImpl = okStats
    await svc.start('spawninfo')
    const logs = svc.getLogs('spawninfo')
    const advisory = logs.find((l) => l.message.includes('--fast-disk requires a recent'))
    expect(advisory?.level).toBe('info')
  })

  it('warns when a path-valued flag points nowhere (still starts)', async () => {
    register(cfg({ id: 'badpath', extraArgs: ['--output-directory', 'no-such-dir-xyz'] }))
    h.state.fetchImpl = okStats
    await svc.start('badpath')
    const logs = svc.getLogs('badpath').map((l) => l.message)
    expect(logs.some((m) => m.includes('--output-directory path does not exist'))).toBe(true)
    expect(h.state.spawnCount).toBeGreaterThanOrEqual(1)
  })

  it('warns for a missing --previews-directory path too (0.1.14)', async () => {
    register(cfg({ id: 'badpreviews', extraArgs: ['--previews-directory', 'no-such-prev-xyz'] }))
    h.state.fetchImpl = okStats
    await svc.start('badpreviews')
    const logs = svc.getLogs('badpreviews').map((l) => l.message)
    expect(logs.some((m) => m.includes('--previews-directory path does not exist'))).toBe(true)
    expect(h.state.spawnCount).toBeGreaterThanOrEqual(1)
  })
})

// ===========================================================================
// exportLaunchScript
// ===========================================================================
describe('exportLaunchScript()', () => {
  it('picks the platform default script kind for both OS families', async () => {
    register(cfg({ id: 'def-win', name: 'Win' }))
    const winDir = join(ROOT, 'export-default-win')
    mkdirSync(winDir, { recursive: true })
    const restoreWin = forcePlatform('win32')
    try {
      const win = await svc.exportLaunchScript('def-win', { dir: winDir })
      expect(win.path.endsWith('.bat')).toBe(true)
    } finally {
      restoreWin()
    }
    register(cfg({ id: 'def-unix', name: 'Unix' }))
    const unixDir = join(ROOT, 'export-default-unix')
    mkdirSync(unixDir, { recursive: true })
    const restoreUnix = forcePlatform('linux')
    try {
      const unix = await svc.exportLaunchScript('def-unix', { dir: unixDir })
      expect(unix.path.endsWith('.sh')).toBe(true)
    } finally {
      restoreUnix()
    }
  })

  it('writes a .bat with cmd-safe escaping (opts.dir skips dialog)', async () => {
    const dir = join(ROOT, 'export-bat')
    mkdirSync(dir, { recursive: true })
    const instPath = join(ROOT, 'path with space', 'Comfy & UI')
    mkdirSync(instPath, { recursive: true })
    register(cfg({ id: 'bat', name: 'My Instance!', path: instPath }))
    const { path: out } = await svc.exportLaunchScript('bat', { dir, kind: 'bat' })
    expect(out.endsWith('.bat')).toBe(true)
    expect(existsSync(out)).toBe(true)
    const body = readFileSync(out, 'utf-8')
    expect(body.startsWith('@echo off')).toBe(true)
    expect(body).toContain('REM Generated by ComfyPilot')
    // percent signs doubled, ampersand caret-escaped, wrapped in quotes
    expect(body).toContain('cd /d "')
    expect(body).toMatch(/Comfy \^& UI/)
    // filename sanitizer replaced "!" and spaces
    expect(out).toContain('launch-My_Instance')
  })

  it('rejects when the save dialog is cancelled', async () => {
    register(cfg({ id: 'cancel-export', name: 'Cancel' }))
    h.state.saveDialogResult = { canceled: true, filePath: undefined }
    await expect(svc.exportLaunchScript('cancel-export', { kind: 'bat' })).rejects.toThrow(
      /cancelled/i
    )
  })

  it('refuses a symlinked export directory', async () => {
    const real = join(ROOT, 'export-real')
    const link = join(ROOT, 'export-link')
    mkdirSync(real, { recursive: true })
    try {
      symlinkSync(real, link)
    } catch {
      return // symlink creation not permitted on this runner
    }
    register(cfg({ id: 'sym', name: 'Sym' }))
    await expect(svc.exportLaunchScript('sym', { dir: link, kind: 'bat' })).rejects.toThrow(
      /symlink/i
    )
  })

  it('writes a .sh with single-quote escaping', async () => {
    const dir = join(ROOT, 'export-sh')
    register(cfg({ id: 'sh', name: "it's", path: COMFY, extraArgs: ['--prompt', "it's"] }))
    const { path: out } = await svc.exportLaunchScript('sh', { dir, kind: 'sh' })
    const body = readFileSync(out, 'utf-8')
    expect(body.startsWith('#!/usr/bin/env bash')).toBe(true)
    expect(body).toContain("it'\\''s")
    expect(body).toContain('cd ')
  })

  it('uses the save dialog when no dir is provided', async () => {
    register(cfg({ id: 'dlg', name: 'Dlg' }))
    const target = join(ROOT, 'from-dialog.bat')
    h.state.saveDialogResult = { canceled: false, filePath: target }
    const { path: out } = await svc.exportLaunchScript('dlg', { kind: 'bat' })
    expect(out).toBe(target)
    expect(existsSync(target)).toBe(true)
  })

  it('throws when the dialog is cancelled', async () => {
    register(cfg({ id: 'cancel', name: 'C' }))
    h.state.saveDialogResult = { canceled: true, filePath: undefined }
    await expect(svc.exportLaunchScript('cancel')).rejects.toThrow(/Cancelled/)
  })
})

// ===========================================================================
// discover
// ===========================================================================
describe('discover()', () => {
  it('scores main.py / requirements.txt / venv and demotes registered paths', () => {
    // allow-listed root via settings
    const scan = join(HOME, 'scan')
    const full = join(scan, 'full')
    const reqOnly = join(scan, 'reqonly')
    const venved = join(scan, 'venved')
    const registered = join(scan, 'registered')
    write(join(full, 'main.py'), 'print(1)')
    write(join(full, 'requirements.txt'), 'torch')
    write(join(full, 'venv', 'pyvenv.cfg'), 'home = x')
    write(join(reqOnly, 'requirements.txt'), 'torch')
    write(join(venved, 'main.py'), 'print(1)')
    write(join(venved, '.venv', 'pyvenv.cfg'), 'home = x')
    write(join(registered, 'main.py'), 'print(1)')
    h.state.settings.modelScanRoots = [scan]
    register(cfg({ id: 'r', path: registered }))

    const found = svc.discover()
    const byPath = new Map(found.map((c) => [c.path, c]))
    expect(byPath.get(full)?.score).toBe(100) // 50 + 20 + 30
    expect(byPath.get(full)?.reason).toBe('Found main.py')
    expect(byPath.get(reqOnly)?.score).toBe(20)
    expect(byPath.get(reqOnly)?.reason).toBe('Found requirements.txt')
    expect(byPath.get(venved)?.score).toBe(80) // 50 + 30
    expect(byPath.get(registered)?.score).toBe(-50) // 50 - 100
    expect(byPath.get(registered)?.registered).toBe(true)
    expect(byPath.get(registered)?.reason).toBe('Already registered')
    // sorted by score desc
    expect(found[0].path).toBe(full)
  })

  it('rejects a renderer root outside the allow-list', () => {
    const scan = join(HOME, 'scan')
    const inside = join(scan, 'ok')
    const outside = join(ROOT, 'elsewhere', 'sneaky')
    write(join(inside, 'main.py'), 'print(1)')
    write(join(outside, 'main.py'), 'print(1)')
    h.state.settings.modelScanRoots = [scan]
    const found = svc.discover(outside)
    expect(found.every((c) => !c.path.startsWith(outside))).toBe(true)
  })

  it('accepts a root nested under an allow-listed tree and scores the root itself', () => {
    const scan = join(HOME, 'scan')
    const nested = join(scan, 'nested', 'deep')
    write(join(nested, 'main.py'), 'print(1)')
    write(join(nested, 'requirements.txt'), 'x')
    h.state.settings.modelScanRoots = [scan]
    const found = svc.discover(nested)
    const hit = found.find((c) => c.path === nested)
    expect(hit).toBeTruthy()
    expect(hit!.score).toBe(70)
  })

  it('ignores directories without main.py or requirements.txt', () => {
    const scan = join(HOME, 'scan')
    mkdirSync(join(scan, 'not-comfy'), { recursive: true })
    write(join(scan, 'not-comfy', 'readme.md'), 'hi')
    h.state.settings.modelScanRoots = [scan]
    const found = svc.discover()
    expect(found.every((c) => !c.path.endsWith('not-comfy'))).toBe(true)
  })
})

// ===========================================================================
// probeVersion (through toInfo) + invalidateVersionCache
// ===========================================================================
describe('version probe + cache', () => {
  it('prefers comfyVersion from .comfypilot-env.json', () => {
    write(join(COMFY, '.comfypilot-env.json'), JSON.stringify({ comfyVersion: '0.3.1' }))
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('0.3.1')
  })

  it('falls back to short commit sha', () => {
    write(join(COMFY, '.comfypilot-env.json'), JSON.stringify({ comfyCommit: 'abcdef0123456789' }))
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('abcdef012345')
  })

  it('falls back to fetch date', () => {
    write(
      join(COMFY, '.comfypilot-env.json'),
      JSON.stringify({ comfyFetchedAt: Date.UTC(2024, 4, 6) })
    )
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('2024-05-06')
  })

  it('reads the stamp from the parent directory', () => {
    const install = join(ROOT, 'parent-install', 'ComfyUI')
    mkdirSync(install, { recursive: true })
    write(
      join(ROOT, 'parent-install', '.comfypilot-env.json'),
      JSON.stringify({ comfyVersion: 'parent-stamp' })
    )
    register(cfg({ id: 'ver', path: install }))
    expect(svc.list()[0].version).toBe('parent-stamp')
  })

  it('falls back to pyproject version= line', () => {
    write(join(COMFY, 'pyproject.toml'), '[project]\nname = "x"\nversion = "0.0.9"\n')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('0.0.9')
  })

  it('prefers comfyui_version.py over a bare commit stamp', () => {
    write(join(COMFY, 'comfyui_version.py'), '__version__ = "0.43.0"\n')
    write(join(COMFY, '.comfypilot-env.json'), JSON.stringify({ comfyCommit: 'ab08f7b2' }))
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('0.43.0')
  })

  it('keeps an explicit comfyVersion stamp above the build file', () => {
    write(join(COMFY, 'comfyui_version.py'), '__version__ = "0.43.0"\n')
    write(join(COMFY, '.comfypilot-env.json'), JSON.stringify({ comfyVersion: '0.44.1' }))
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('0.44.1')
  })

  it('ignores a corrupt stamp and falls through to the build version', () => {
    write(join(COMFY, '.comfypilot-env.json'), '{bad json')
    write(join(COMFY, 'comfyui_version.py'), '__version__ = "0.42.0"\n')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('0.42.0')
  })

  it('ignores a malformed comfyui_version.py and still uses pyproject', () => {
    write(join(COMFY, 'comfyui_version.py'), 'not python at all\n')
    write(join(COMFY, 'pyproject.toml'), '[project]\nversion = "0.41.2"\n')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('0.41.2')
  })

  it('does not match version= that is not at line start', () => {
    write(join(COMFY, 'pyproject.toml'), 'name = "version = \\"1.0.0\\""\n')
    write(join(COMFY, 'main.py'), 'print(1)')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('detected')
  })

  it('reports detected when main.py exists', () => {
    write(join(COMFY, 'main.py'), 'print(1)')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('detected')
  })

  it('reports detected when only requirements.txt exists', () => {
    write(join(COMFY, 'requirements.txt'), 'torch')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('detected')
  })

  it('returns undefined when nothing identifies the install', () => {
    // 0.2.5: resetDirs() now seeds a valid ComfyUI fingerprint, so use a
    // genuinely empty directory for the "no marker" case.
    const empty = join(ROOT, 'empty-install')
    mkdirSync(empty, { recursive: true })
    register(cfg({ id: 'ver', path: empty }))
    expect(svc.list()[0].version).toBeUndefined()
  })

  it('serves cached version until invalidateVersionCache is called', () => {
    write(join(COMFY, 'main.py'), 'print(1)')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('detected')
    // mutate the install — cached value must win
    write(join(COMFY, '.comfypilot-env.json'), JSON.stringify({ comfyVersion: 'fresh' }))
    expect(svc.list()[0].version).toBe('detected')
    svc.invalidateVersionCache(COMFY)
    expect(svc.list()[0].version).toBe('fresh')
  })

  it('invalidateVersionCache() with no args clears everything', () => {
    write(join(COMFY, 'main.py'), 'print(1)')
    register(cfg({ id: 'ver' }))
    expect(svc.list()[0].version).toBe('detected')
    write(join(COMFY, '.comfypilot-env.json'), JSON.stringify({ comfyVersion: 'fresh' }))
    svc.invalidateVersionCache()
    expect(svc.list()[0].version).toBe('fresh')
  })
})

// ===========================================================================
// getCapabilities
// ===========================================================================
describe('getCapabilities()', () => {
  it('rejects an unknown instance and probes a registered one', async () => {
    register(cfg({ id: 'caps' }))
    h.state.fetchImpl = failFetch
    await expect(svc.getCapabilities('missing-id')).rejects.toThrow('Instance not found')
    const caps = await svc.getCapabilities('caps')
    expect(caps?.instanceId).toBe('caps')
    expect(caps?.online).toBe(false)
  })
})

// ===========================================================================
// probeEnv
// ===========================================================================
describe('probeEnv()', () => {
  it('collects python version, torch JSON and pip list', async () => {
    register(cfg({ id: 'env', venvPath: '', pythonPath: 'C:/py/python.exe' }))
    let torchScript = ''
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.12.1' }
      if (args[0] === '-c') {
        torchScript = String(args[1])
        return {
          stdout: JSON.stringify({
            torch: '2.3.0',
            cuda: '12.1',
            mps: true,
            npu: false
          })
        }
      }
      if (args[0] === '-m') {
        // pip --version (0.1.12 pip probe) vs pip list --format=json
        if (args[1] === 'pip' && args[2] === '--version') {
          return { stdout: 'pip 24.0 from C:/py/Lib/site-packages/pip (python 3.12)' }
        }
        return {
          stdout: JSON.stringify([
            { name: 'torch', version: '2.3.0' },
            { name: 'numpy', version: '1.26' }
          ])
        }
      }
      return { stdout: '' }
    }
    const probe = await svc.probeEnv('env')
    expect(probe.ok).toBe(true)
    expect(probe.pythonVersion).toBe('Python 3.12.1')
    expect(probe.pythonPath).toBe('C:/py/python.exe')
    expect(probe.torchVersion).toBe('2.3.0')
    expect(probe.cudaVersion).toBe('12.1')
    expect(probe.mpsAvailable).toBe(true)
    expect(probe.npuAvailable).toBe(false)
    expect(probe.pip).toEqual({ present: true, version: '24.0' })
    expect(probe.packages.length).toBeGreaterThanOrEqual(2)
    expect(probe.errors).toEqual([])
    // Regression (0.1.12): the torch probe script was ';'-joined, producing
    // `{;"torch"` — a permanent Python SyntaxError (see the reported bug).
    expect(torchScript).not.toMatch(/\{;|,;|;;|;\}/)
    expect(torchScript.split('\n').length).toBeGreaterThan(5)
    expect(torchScript).toContain('import torch, json')
  })

  it('reports missing pip as an environment error (0.1.12)', async () => {
    register(cfg({ id: 'env', venvPath: '', pythonPath: 'C:/py/python.exe' }))
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.12.1' }
      if (args[0] === '-c') {
        return { stdout: JSON.stringify({ torch: '2.3.0', cuda: null, mps: false, npu: false }) }
      }
      if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') {
        throw new Error('No module named pip')
      }
      if (args[0] === '-m') {
        throw new Error('No module named pip')
      }
      return { stdout: '' }
    }
    const probe = await svc.probeEnv('env')
    expect(probe.ok).toBe(false)
    expect(probe.pip).toEqual({ present: false })
    expect(probe.errors.some((e) => e.includes('pip is not available'))).toBe(true)
  })

  it('reports partial failure but still returns', async () => {
    register(cfg({ id: 'env', pythonPath: 'C:/py/python.exe' }))
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.11.0' }
      if (args[0] === '-c') throw new Error('no torch')
      return { error: new Error('pip missing') }
    }
    const probe = await svc.probeEnv('env')
    expect(probe.pythonVersion).toBe('Python 3.11.0')
    expect(probe.errors.length).toBeGreaterThan(0)
    expect(probe.errors.some((e) => e.startsWith('torch:'))).toBe(true)
    expect(probe.ok).toBe(false)
  })

  it('falls back to sys.version when --version is empty', async () => {
    register(cfg({ id: 'env', pythonPath: 'C:/py/python.exe' }))
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: '' }
      if (args[0] === '-c' && String(args[1]).includes('sys.version')) {
        return { stdout: '3.10.0 (tags/v3.10.0:0f11a82, Oct 2023)' }
      }
      return { error: new Error('nope') }
    }
    const probe = await svc.probeEnv('env')
    expect(probe.pythonVersion).toContain('3.10.0')
  })

  it('records python failure and leaves ok=false', async () => {
    register(cfg({ id: 'env', pythonPath: 'C:/py/python.exe' }))
    h.state.execHandler = () => ({ error: new Error('ENOENT python') })
    const probe = await svc.probeEnv('env')
    expect(probe.ok).toBe(false)
    expect(probe.pythonVersion).toBe('')
    expect(probe.errors.length).toBeGreaterThan(0)
  })

  it('returns the complete package list even above 200 packages', async () => {
    register(cfg({ id: 'many', pythonPath: 'C:/py/python.exe' }))
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.13.18' }
      if (args[0] === '-c') {
        return { stdout: JSON.stringify({ torch: '2.14.1+cu130', cuda: '13.0' }) }
      }
      if (args[0] === '-m' && args[1] === 'pip' && args[2] === '--version') {
        return { stdout: 'pip 25.0' }
      }
      if (args[0] === '-m') {
        return {
          stdout: JSON.stringify(
            Array.from({ length: 240 }, (_, i) => ({ name: `pkg-${i}`, version: '1.0' }))
          )
        }
      }
      return { stdout: '' }
    }
    const probe = await svc.probeEnv('many')
    expect(probe.packages).toHaveLength(241) // 240 listed + torch
    expect(probe.packages.some((p) => p.name === 'pkg-239')).toBe(true)
  })

  it('uses bare python when the instance id is unknown', async () => {
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.9' }
      return { error: new Error('skip') }
    }
    const probe = await svc.probeEnv('ghost')
    expect(probe.pythonPath).toBe('python')
  })
})

// ===========================================================================
// attentionSelfTest
// ===========================================================================
describe('attentionSelfTest()', () => {
  it('runs the fixed self-test through the instance interpreter', async () => {
    register(cfg({ id: 'attn', pythonPath: 'C:/py/python.exe' }))
    let script = ''
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '-c') {
        script = String(args[1])
        return {
          stdout: JSON.stringify({
            ok: true,
            pythonVersion: '3.13.18',
            torchVersion: '2.14.1+cu130',
            cudaVersion: '13.0',
            cudaAvailable: true,
            sageattention: { installed: true, version: '2.2.0', ok: true },
            xformers: { installed: false, version: '', ok: false, error: 'missing' },
            comfyKitchen: { installed: true, version: '0.2.45', ok: true }
          })
        }
      }
      return { stdout: '' }
    }
    const out = await svc.attentionSelfTest('attn')
    expect(out.ok).toBe(true)
    expect(out.sageattention.version).toBe('2.2.0')
    expect(out.comfyKitchen).toMatchObject({ installed: true, ok: true, version: '0.2.45' })
    expect(out.xformers.installed).toBe(false)
    expect(script).toContain('from sageattention import sageattn')
    expect(script).toContain('from xformers.ops import memory_efficient_attention')
    expect(script).toContain('int8_attention_is_available')
  })

  it('returns a failed result for an unknown instance', async () => {
    const out = await svc.attentionSelfTest('missing-attn')
    expect(out.ok).toBe(false)
    expect(out.error).toContain('Instance not found')
  })
})

// ===========================================================================
// exportDiagnostics / copyDiagnostics
// ===========================================================================
describe('exportDiagnostics()', () => {
  it('writes instance.json, console.log, env.json and optional extras', async () => {
    write(join(COMFY, 'extra_model_paths.yaml'), 'paths:\n  x: y\n')
    mkdirSync(join(COMFY, 'custom_nodes'), { recursive: true })
    write(join(COMFY, 'custom_nodes', 'a.py'), 'x')
    register(cfg({ id: 'diag', venvPath: join(ROOT, 'v') }))
    h.state.execHandler = (_cmd, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.12' }
      if (args[0] === '-c') {
        return { stdout: JSON.stringify({ torch: '2.0', cuda: null, mps: false, npu: false }) }
      }
      return { stdout: JSON.stringify([]) }
    }
    const pkg = await svc.exportDiagnostics('diag')
    expect(pkg.contents).toEqual(
      expect.arrayContaining([
        'instance.json',
        'console.log',
        'env.json',
        'extra_model_paths.yaml',
        'custom_nodes.txt'
      ])
    )
    expect(existsSync(join(pkg.path, 'instance.json'))).toBe(true)
    expect(existsSync(join(pkg.path, 'custom_nodes.txt'))).toBe(true)
    expect(readFileSync(join(pkg.path, 'custom_nodes.txt'), 'utf-8')).toContain('a.py')
    expect(pkg.size).toBeGreaterThanOrEqual(0)
    expect(pkg.createdAt).toBeGreaterThan(0)
  })

  it('falls back to the on-disk log file when no runtime logs exist', async () => {
    write(join(LOGS, 'diag.log'), '[2024-01-01T00:00:00.000Z] INFO hello\nnot-a-match\n')
    register(cfg({ id: 'diag' }))
    h.state.execHandler = () => ({ error: new Error('no python') })
    const pkg = await svc.exportDiagnostics('diag')
    const consoleLog = readFileSync(join(pkg.path, 'console.log'), 'utf-8')
    expect(consoleLog).toContain('hello')
  })

  it('copyDiagnostics returns the package directory', async () => {
    register(cfg({ id: 'diag' }))
    h.state.execHandler = () => ({ error: new Error('no python') })
    const p = await svc.copyDiagnostics('diag')
    expect(existsSync(p)).toBe(true)
  })
})

// ===========================================================================
// checkPort / suggestPort
// ===========================================================================
describe('checkPort / suggestPort', () => {
  it('reports available when the port binds', async () => {
    const r = await svc.checkPort(18188)
    expect(r).toEqual({ port: 18188, available: true })
  })

  it('reports in-use for EADDRINUSE', async () => {
    h.state.portsInUse.add(18189)
    const r = await svc.checkPort(18189)
    expect(r.available).toBe(false)
    expect(r.owner).toBe('port in use')
  })

  it('surfaces the raw message for non-EADDRINUSE errors', async () => {
    h.state.portErrors.set(18190, 'permission denied')
    const r = await svc.checkPort(18190)
    expect(r.available).toBe(false)
    expect(r.owner).toBe('permission denied')
  })

  it('suggestPort returns the first free default port', async () => {
    h.state.portsInUse.add(8188)
    expect(await svc.suggestPort()).toBe(8189)
  })

  it('suggestPort falls back to a random high port when all defaults are busy', async () => {
    for (const p of [8188, 8189, 8190, 8191, 8192, 8288, 8388]) h.state.portsInUse.add(p)
    const p = await svc.suggestPort()
    expect(p).toBeGreaterThanOrEqual(9000)
    expect(p).toBeLessThan(9500)
  })
})

// ===========================================================================
// start()
// ===========================================================================
describe('start()', () => {
  it('rejects concurrent starts for the same id', async () => {
    register(cfg({ id: 'race' }))
    h.state.fetchImpl = failFetch // keep it not-ready so start blocks ~200ms
    const first = svc.start('race')
    await expect(svc.start('race')).rejects.toThrow(/already in progress/)
    await first
  })

  it('refuses to adopt an unowned ComfyUI without explicit consent (0.1.18 L5)', async () => {
    register(cfg({ id: 'adopt' }))
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = okStats
    await expect(svc.start('adopt')).rejects.toMatchObject({ code: 'ADOPT_CONFIRM_REQUIRED' })
    expect(h.state.spawnCount).toBe(0)
    expect(svc.list()[0].status).toBe('error')
  })

  it('adopts an already-running ComfyUI when the user confirms', async () => {
    register(cfg({ id: 'adopt' }))
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = okStats
    const info = await svc.start('adopt', { adoptExternal: true })
    expect(info.status).toBe('running')
    // managed is an internal runtime flag, never serialised into the info DTO
    expect(info).not.toHaveProperty('managed')
    expect(h.state.spawnCount).toBe(0)
    const logs = svc.getLogs('adopt').map((l) => l.message)
    expect(logs.some((m) => m.includes('Adopted already-running'))).toBe(true)
  })

  it('relocates to a free port when requested and persists the change', async () => {
    register(cfg({ id: 'move', port: 8188 }))
    h.state.portsInUse.add(8188) // configured port busy
    h.state.fetchImpl = failFetch // not ComfyUI on the busy port
    const info = await svc.start('move', { relocatePort: true } as LaunchOptions)
    expect(info.port).toBe(8189)
    expect(h.state.upsertCalls.some((c) => c.id === 'move' && c.port === 8189)).toBe(true)
    expect(h.state.spawnCount).toBe(1)
  })

  it('throws PORT_IN_USE with a suggestion when relocate is not requested', async () => {
    register(cfg({ id: 'busy', port: 8188 }))
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = failFetch
    const err = (await svc.start('busy').catch((e) => e)) as Error & {
      code?: string
      suggestedPort?: number
    }
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe('PORT_IN_USE')
    expect(err.suggestedPort).toBe(8189)
    const [info] = svc.list()
    expect(info.status).toBe('error')
    expect(info.lastError).toMatch(/already in use/)
  })

  it('spawns and becomes ready when /api/system_stats returns system keys', async () => {
    register(cfg({ id: 'ok' }))
    h.state.fetchImpl = okStats
    const info = await svc.start('ok')
    expect(info.status).toBe('running')
    expect(info.pid).toBeGreaterThan(0)
    expect(h.state.spawnCount).toBe(1)
    const child = childOf(svc, 'ok')
    expect(child).toBeTruthy()
    // ready log was emitted
    expect(svc.getLogs('ok').some((l) => l.message.includes('ComfyUI ready'))).toBe(true)
  })

  it('probes /api/system_stats and never the deprecated unprefixed route', async () => {
    register(cfg({ id: 'api-prefix' }))
    const spy = vi.spyOn(capabilityService, 'probe').mockResolvedValue(null)
    const seen: string[] = []
    h.state.fetchImpl = (url) => {
      seen.push(String(url))
      return okStats(url)
    }
    try {
      const info = await svc.start('api-prefix')
      expect(info.status).toBe('running')
      expect(seen).toEqual(['http://127.0.0.1:8188/api/system_stats'])
    } finally {
      spy.mockRestore()
    }
  })

  it('adopts on a busy port only when /api/system_stats answers', async () => {
    register(cfg({ id: 'api-adopt' }))
    h.state.portsInUse.add(8188)
    const seen: string[] = []
    h.state.fetchImpl = (url) => {
      seen.push(String(url))
      return okStats(url)
    }
    const info = await svc.start('api-adopt', { adoptExternal: true })
    expect(info.status).toBe('running')
    expect(seen).toEqual(['http://127.0.0.1:8188/api/system_stats'])
  })

  it('accepts /api/system_stats that only has devices', async () => {
    register(cfg({ id: 'dev' }))
    h.state.fetchImpl = (url) =>
      isApiStatsUrl(String(url))
        ? Promise.resolve({ ok: true, json: async () => ({ devices: [] }) })
        : Promise.resolve({ ok: false, json: async () => ({}) })
    const info = await svc.start('dev')
    expect(info.status).toBe('running')
  })

  it('ignores /api/system_stats JSON without system/devices keys', async () => {
    register(cfg({ id: 'junk' }))
    h.state.fetchImpl = (url) =>
      isApiStatsUrl(String(url))
        ? Promise.resolve({ ok: true, json: async () => ({ hello: 1 }) })
        : Promise.resolve({ ok: false, json: async () => ({}) })
    const info = await svc.start('junk')
    // not ready yet — still starting after the 200ms fast-fail window
    expect(info.status).toBe('starting')
  })

  it('ignores /api/system_stats JSON parse failures', async () => {
    register(cfg({ id: 'badjson' }))
    h.state.fetchImpl = (url) =>
      isApiStatsUrl(String(url))
        ? Promise.resolve({
            ok: true,
            json: async () => {
              throw new Error('bad json')
            }
          })
        : Promise.resolve({ ok: false, json: async () => ({}) })
    const info = await svc.start('badjson')
    expect(info.status).toBe('starting')
  })

  it('fails fast when the process exits within the first 200ms', async () => {
    register(cfg({ id: 'crash' }))
    h.state.spawnExitImmediate = { code: 1, signal: null }
    h.state.fetchImpl = failFetch
    await expect(svc.start('crash')).rejects.toThrow(/Exited with code 1/)
  })

  it('treats exit code 0 as stopped without throwing', async () => {
    register(cfg({ id: 'clean' }))
    h.state.spawnExitImmediate = { code: 0, signal: null }
    h.state.fetchImpl = failFetch
    const info = await svc.start('clean')
    expect(info.status).toBe('stopped')
  })

  it('surfaces spawn exceptions as error status', async () => {
    register(cfg({ id: 'spawnfail' }))
    h.state.spawnFail = new Error('spawn ENOENT')
    await expect(svc.start('spawnfail')).rejects.toThrow(/spawn ENOENT/)
    expect(svc.list()[0].status).toBe('error')
    expect(svc.list()[0].lastError).toBe('spawn ENOENT')
  })

  it('settles waitReady waiters and records error when start rejects early', async () => {
    register(cfg({ id: 'early-fail', extraArgs: ['--cache-none', '--high-ram'] }))
    const startP = svc.start('early-fail')
    const startAssertion = expect(startP).rejects.toMatchObject({ code: 'LAUNCH_ARGS_INVALID' })
    const waitP = svc.waitReady('early-fail', 2500)
    await startAssertion
    const waited = await waitP
    expect(waited.ready).toBe(false)
    expect(waited.error).toBeTruthy()
    expect(waited.error).not.toMatch(/did not become ready/)
    const info = svc.list().find((i) => i.id === 'early-fail')!
    expect(info.status).toBe('error')
    expect(info.lastError).toBe(waited.error)
  })

  it('classifies stdout/stderr lines by severity', async () => {
    register(cfg({ id: 'logs' }))
    h.state.fetchImpl = failFetch
    await svc.start('logs')
    const child = childOf(svc, 'logs')
    child.stdout.emit(
      'data',
      Buffer.from('Traceback (most recent call last):\nWARN careful\nplain info\n')
    )
    child.stderr.emit('data', Buffer.from('error happened\nsoft warning\n'))
    const levels = svc.getLogs('logs', 200).map((l) => l.level)
    expect(levels).toContain('error')
    expect(levels).toContain('warn')
    expect(levels).toContain('info')
  })

  it('records child process errors and clears the probe', async () => {
    register(cfg({ id: 'cerr' }))
    h.state.fetchImpl = failFetch
    await svc.start('cerr')
    const child = childOf(svc, 'cerr')
    child.emit('error', new Error('aborted'))
    const info = svc.list()[0]
    expect(info.status).toBe('error')
    expect(info.lastError).toBe('aborted')
  })

  it('returns immediately when already running and ready', async () => {
    register(cfg({ id: 're' }))
    h.state.fetchImpl = okStats
    await svc.start('re')
    expect(h.state.spawnCount).toBe(1)
    const info = await svc.start('re')
    expect(info.status).toBe('running')
    expect(h.state.spawnCount).toBe(1) // no second spawn
  })

  it('waits for an existing non-ready process instead of double-spawning', async () => {
    register(cfg({ id: 'wait-in-start' }))
    h.state.fetchImpl = failFetch
    await svc.start('wait-in-start')
    expect(h.state.spawnCount).toBe(1)
    // now make the probe succeed and call start again
    h.state.fetchImpl = okStats
    const info = await svc.start('wait-in-start')
    expect(info.status).toBe('running')
    expect(h.state.spawnCount).toBe(1)
  })

  it('does not treat a signal-killed existing child (exitCode null) as alive', async () => {
    register(cfg({ id: 'sig-stale' }))
    h.state.fetchImpl = failFetch
    await svc.start('sig-stale')
    const oldChild = childOf(svc, 'sig-stale')
    oldChild.exitCode = null
    oldChild.signalCode = 'SIGKILL'
    h.state.fetchImpl = okStats
    const info = await svc.start('sig-stale')
    expect(info.status).toBe('running')
    expect(h.state.spawnCount).toBe(2)
    expect(childOf(svc, 'sig-stale')).not.toBe(oldChild)
  })

  it('ignores a stale child exit after a newer generation is live', async () => {
    register(cfg({ id: 'gen' }))
    h.state.fetchImpl = okStats
    await svc.start('gen')
    const oldChild = childOf(svc, 'gen')
    await svc.stop('gen')
    await svc.start('gen')
    const newChild = childOf(svc, 'gen')
    expect(newChild).not.toBe(oldChild)
    // stale exit must not clobber the new process state
    oldChild.emit('exit', 1, null)
    const info = svc.list()[0]
    expect(info.status).toBe('running')
    expect(info.pid).toBe(newChild.pid)
  })

  it('startAll refuses to auto-adopt an unowned ComfyUI on a busy port', async () => {
    register(
      cfg({ id: 'a1', enabled: true }),
      cfg({ id: 'a2', enabled: true, port: 8188 }),
      cfg({ id: 'a3', enabled: false })
    )
    // second instance on same port after first adopted/started → busy conflict
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = okStats
    // Both enabled instances share a port that is served by an unowned
    // ComfyUI. Auto-start must NOT adopt it on the user's behalf.
    const out = await svc.startAll()
    expect(out.length).toBe(2)
    expect(out.every((i) => i.status === 'error')).toBe(true)
  })

  it('startAll logs errors from failing instances', async () => {
    register(cfg({ id: 'f1' }))
    h.state.spawnFail = new Error('nope')
    const out = await svc.startAll()
    expect(out).toHaveLength(1)
    expect(out[0].status).toBe('error')
  })
})

// ===========================================================================
// waitReady()
// ===========================================================================
describe('waitReady()', () => {
  it('throws when the instance id is unknown', async () => {
    register()
    await expect(svc.waitReady('ghost')).rejects.toThrow(/not found/)
  })

  it('returns immediately when already ready', async () => {
    register(cfg({ id: 'ready' }))
    h.state.fetchImpl = okStats
    await svc.start('ready')
    const r = await svc.waitReady('ready')
    expect(r.ready).toBe(true)
    expect(r.elapsedMs).toBe(0)
  })

  it('returns the error state without hanging', async () => {
    register(cfg({ id: 'err' }))
    h.state.spawnExitImmediate = { code: 3, signal: null }
    h.state.fetchImpl = failFetch
    await svc.start('err').catch(() => undefined)
    // runtime is in error after the fast-fail
    const r = await svc.waitReady('err')
    expect(r.ready).toBe(false)
    expect(r.error).toBeTruthy()
  })

  it('reports not-running when a config exists but no runtime is live', async () => {
    register(cfg({ id: 'cold' }))
    const r = await svc.waitReady('cold')
    expect(r.ready).toBe(false)
    expect(r.error).toBe('Instance is not running')
  })

  it('resolves with a timeout error when readiness never arrives', async () => {
    register(cfg({ id: 'slow' }))
    h.state.fetchImpl = failFetch
    await svc.start('slow')
    const r = await svc.waitReady('slow', 80)
    expect(r.ready).toBe(false)
    expect(r.error).toMatch(/did not become ready within/)
    expect(r.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('settles multiple waiters independently of each other', async () => {
    register(cfg({ id: 'multi' }))
    h.state.fetchImpl = failFetch
    await svc.start('multi')
    const a = svc.waitReady('multi', 50)
    const b = svc.waitReady('multi', 5000)
    // short waiter times out first
    const ra = await a
    expect(ra.ready).toBe(false)
    expect(ra.error).toMatch(/did not become ready/)
    // long waiter is still pending until stop settles it
    h.state.fetchImpl = okStats
    await svc.stop('multi')
    const rb = await b
    expect(rb.ready).toBe(false)
  })

  it('launch() throws when the instance never becomes ready', async () => {
    register(cfg({ id: 'noready' }))
    h.state.fetchImpl = failFetch
    const p = svc.launch('noready')
    // after start() returns (200ms), launch parks in waitReady — then the
    // process dies with a non-zero code and the waiter is settled with error.
    setTimeout(() => {
      childOf(svc, 'noready').emit('exit', 1, null)
    }, 250)
    await expect(p).rejects.toThrow(/Exited with code 1/)
  }, 3000)

  it('launch() returns the info once ready', async () => {
    register(cfg({ id: 'go' }))
    h.state.fetchImpl = okStats
    const info = await svc.launch('go')
    expect(info.status).toBe('running')
  })

  it('launch() returns early when start already produced a ready instance', async () => {
    register(cfg({ id: 'instant' }))
    h.state.fetchImpl = okStats
    // start() path: adopt
    h.state.portsInUse.add(8188)
    const info = await svc.launch('instant', { adoptExternal: true })
    expect(info.status).toBe('running')
    expect(h.state.spawnCount).toBe(0)
  })
})

// ===========================================================================
// stop / restart / forceKill / killAllNow
// ===========================================================================
describe('stop()', () => {
  it('graceful mode asks SIGTERM first and escalates to SIGKILL if still alive', async () => {
    const restore = forcePlatform('linux')
    try {
      vi.useFakeTimers()
      h.state.settings.stopMode = 'graceful'
      register(cfg({ id: 'stop' }))
      h.state.fetchImpl = okStats
      // Process that ignores the polite signal — the escalation path.
      h.state.childIgnoresKill = true
      const startP = svc.start('stop')
      await vi.advanceTimersByTimeAsync(250)
      await startP
      const child = childOf(svc, 'stop')
      const stopP = svc.stop('stop')
      await vi.advanceTimersByTimeAsync(0)
      expect(child.killSignals).toContain('SIGTERM')
      // 0.1.17 (WP3): stop() now WAITS for the exit instead of returning early.
      expect(child.exitCode).toBeNull()
      await vi.advanceTimersByTimeAsync(4600)
      const info = await stopP
      expect(child.killSignals).toContain('SIGKILL')
      expect(info.exited).toBe(false)
    } finally {
      restore()
    }
  })

  it('graceful stop resolves as soon as the child exits after SIGTERM', async () => {
    const restore = forcePlatform('linux')
    try {
      vi.useFakeTimers()
      h.state.settings.stopMode = 'graceful'
      register(cfg({ id: 'stop-grace-exit' }))
      h.state.fetchImpl = okStats
      const startP = svc.start('stop-grace-exit')
      await vi.advanceTimersByTimeAsync(250)
      await startP
      const child = childOf(svc, 'stop-grace-exit')
      const stopP = svc.stop('stop-grace-exit')
      await vi.advanceTimersByTimeAsync(20)
      const info = await stopP
      expect(child.killSignals).toContain('SIGTERM')
      expect(child.killSignals).not.toContain('SIGKILL')
      expect(info.exited).toBe(true)
    } finally {
      restore()
    }
  })

  it('fast mode (default) kills the tree immediately — no 3 s grace', async () => {
    vi.useFakeTimers()
    h.state.settings.stopMode = 'fast'
    register(cfg({ id: 'stop-fast' }))
    h.state.fetchImpl = okStats
    h.state.childIgnoresKill = true
    const startP = svc.start('stop-fast')
    await vi.advanceTimersByTimeAsync(250)
    await startP
    const child = childOf(svc, 'stop-fast')
    const stopP = svc.stop('stop-fast')
    await vi.advanceTimersByTimeAsync(0)
    // 0.1.18 (WP3): default is a real tree kill, not a 3 s wait that a console
    // Python process would ignore anyway.
    expect(child.killSignals).toContain('SIGKILL')
    await vi.advanceTimersByTimeAsync(1800)
    const info = await stopP
    expect(info.exited).toBe(false)
  })

  it('does not SIGKILL when the child already exited', async () => {
    vi.useFakeTimers()
    register(cfg({ id: 'dead' }))
    h.state.fetchImpl = okStats
    const startP = svc.start('dead')
    await vi.advanceTimersByTimeAsync(250)
    await startP
    const child = childOf(svc, 'dead')
    // Already gone before stop() runs.
    child.exitCode = 0
    const stopP = svc.stop('dead')
    await vi.advanceTimersByTimeAsync(0)
    const info = await stopP
    await vi.advanceTimersByTimeAsync(4600)
    expect(child.killSignals).not.toContain('SIGKILL')
    expect(info.exited).toBe(true)
  })

  it.each(['SIGTERM', 'SIGKILL'])(
    'treats a %s-killed child (exitCode null) as exited without waiting',
    async (sig) => {
      vi.useFakeTimers()
      try {
        const id = `stop-signal-${sig}`
        register(cfg({ id }))
        h.state.fetchImpl = okStats
        const startP = svc.start(id)
        await vi.advanceTimersByTimeAsync(250)
        await startP
        const child = childOf(svc, id)
        h.state.childIgnoresKill = true
        // Signal death on POSIX/Windows: exitCode stays null, signalCode set.
        child.exitCode = null
        child.signalCode = sig
        const stopP = svc.stop(id)
        await vi.advanceTimersByTimeAsync(0)
        const info = await stopP
        expect(info.exited).toBe(true)
        expect(info.status).toBe('stopped')
        expect(child.killSignals).toEqual([])
      } finally {
        h.state.childIgnoresKill = false
        vi.useRealTimers()
      }
    }
  )

  it('warns instead of killing when stopping an adopted external process', async () => {
    register(cfg({ id: 'ext' }))
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = okStats
    await svc.start('ext', { adoptExternal: true })
    const info = await svc.stop('ext')
    expect(info.status).toBe('stopped')
    // P1-7: the process was only adopted, so it did NOT exit.
    expect(info.adopted).toBe(true)
    expect(info.exited).toBe(false)
    const messages = svc.getLogs('ext').map((l) => l.message)
    expect(messages.some((m) => m.includes('adopted external'))).toBe(true)
  })

  it('throws for unknown ids', async () => {
    await expect(svc.stop('ghost')).rejects.toThrow(/not found/)
  })

  it('stopAll stops every live managed process', async () => {
    register(cfg({ id: 's1' }), cfg({ id: 's2', port: 8189 }))
    h.state.fetchImpl = okStats
    await svc.start('s1')
    await svc.start('s2')
    const out = await svc.stopAll()
    expect(out).toHaveLength(2)
    expect(out.every((i) => i.status === 'stopped')).toBe(true)
  })
})

describe('restart()', () => {
  it('stops, waits for the port to free, then launches again', async () => {
    register(cfg({ id: 're' }))
    h.state.fetchImpl = okStats
    await svc.start('re')
    // after stop the port stays "busy" for two polls, then frees
    let polls = 0
    const realCheck = svc.checkPort.bind(svc)
    const spy = vi.spyOn(svc, 'checkPort').mockImplementation(async (port: number) => {
      polls += 1
      if (polls <= 2) return { port, available: false }
      return realCheck(port)
    })
    const info = await svc.restart('re')
    expect(info.status).toBe('running')
    expect(polls).toBeGreaterThan(2)
    spy.mockRestore()
  })
})

describe('forceKill()', () => {
  it('SIGKILLs a managed child', async () => {
    register(cfg({ id: 'fk' }))
    h.state.fetchImpl = okStats
    await svc.start('fk')
    const child = childOf(svc, 'fk')
    await svc.forceKill('fk')
    expect(child.killSignals).toContain('SIGKILL')
    expect(svc.list()[0].status).toBe('stopped')
  })

  it('reports a timed-out force-kill instead of claiming the process stopped', async () => {
    register(cfg({ id: 'fk-stuck' }))
    h.state.fetchImpl = okStats
    h.state.childIgnoresKill = true
    await svc.start('fk-stuck')
    const info = await svc.forceKill('fk-stuck')
    expect(info.exited).toBe(false)
    expect(svc.list()[0].status).toBe('error')
  })

  it.each(['SIGKILL', 'SIGTERM'])(
    'treats a %s-killed child (exitCode null) as exited',
    async (sig) => {
      const id = `fk-signal-${sig}`
      register(cfg({ id }))
      h.state.fetchImpl = okStats
      await svc.start(id)
      const child = childOf(svc, id)
      h.state.childIgnoresKill = true
      // Simulate the real signal-exit shape: exitCode null, signalCode set.
      child.exitCode = null
      child.signalCode = sig
      const info = await svc.forceKill(id)
      expect(info.exited).toBe(true)
      expect(info.status).toBe('stopped')
      expect(svc.list()[0].status).toBe('stopped')
      expect(child.exitCode).toBeNull()
      h.state.childIgnoresKill = false
    }
  )

  it('kills an owned PID from the ledger when the child handle is gone', async () => {
    const instance = cfg({ id: 'ledger-kill' })
    register(instance)
    const rt = svc.ensureRuntime(instance)
    rt.pid = process.pid
    rt.managed = true
    rt.process = undefined
    rt.status = 'running'
    h.state.execHandler = () => ({ stdout: '' })
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((_pid, sig) => {
      if (sig === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
      return true
    })
    try {
      const res = await svc.forceKill('ledger-kill')
      expect(res.exited).toBe(true)
    } finally {
      killSpy.mockRestore()
    }
  })

  it('falls back to the OS kill path when the child handle is gone', async () => {
    register(cfg({ id: 'fk-pid' }))
    h.state.fetchImpl = okStats
    await svc.start('fk-pid')
    const child = childOf(svc, 'fk-pid')
    pokeRuntime(svc, 'fk-pid', { process: undefined, pid: child.pid, managed: true })
    if (process.platform === 'win32') {
      // Windows uses taskkill /T /F so grandchildren (ComfyUI) die too. The
      // mocked child pid is not a real OS process, so the kill loop may
      // short-circuit; assert the command was issued when it runs.
      const calls: string[] = []
      h.state.execHandler = (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`)
        return { stdout: '' }
      }
      const info = await svc.forceKill('fk-pid')
      expect(typeof info.exited).toBe('boolean')
      if (calls.length) {
        expect(
          calls.some(
            (c) => /taskkill/i.test(c) && c.includes('/PID') && c.includes(String(child.pid))
          )
        ).toBe(true)
      }
    } else {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
      await svc.forceKill('fk-pid')
      expect(killSpy).toHaveBeenCalledWith(child.pid, 'SIGKILL')
      killSpy.mockRestore()
    }
  })

  it('refuses to kill an adopted external process', async () => {
    register(cfg({ id: 'ext' }))
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = okStats
    await svc.start('ext', { adoptExternal: true })
    await svc.forceKill('ext')
    const messages = svc.getLogs('ext').map((l) => l.message)
    expect(messages.some((m) => m.includes('refusing to kill'))).toBe(true)
  })

  it('throws for unknown ids', async () => {
    await expect(svc.forceKill('ghost')).rejects.toThrow(/not found/)
  })
})

describe('killAllNow()', () => {
  it('synchronously kills every live child', () => {
    const restore = forcePlatform('linux')
    try {
      register(cfg({ id: 'k1' }), cfg({ id: 'k2', port: 8189 }))
      // materialize runtime entries, then attach live children
      svc.list()
      const c1 = h.makeChild()
      const c2 = h.makeChild()
      pokeRuntime(svc, 'k1', { process: c1, pid: c1.pid, managed: true, status: 'running' })
      pokeRuntime(svc, 'k2', { process: c2, pid: c2.pid, managed: true, status: 'running' })
      svc.killAllNow()
      expect(c1.killSignals.length).toBeGreaterThan(0)
      expect(c2.killSignals.length).toBeGreaterThan(0)
    } finally {
      restore()
    }
  })
})

// ===========================================================================
// logs ring buffer
// ===========================================================================
describe('getLogs / clearLogs', () => {
  it('caps the in-memory log ring at 5000 lines but preserves file-backed history', async () => {
    register(cfg({ id: 'cap' }))
    h.state.fetchImpl = failFetch
    await svc.start('cap')
    const child = childOf(svc, 'cap')
    for (let i = 0; i < 5001; i++) {
      child.stdout.emit('data', Buffer.from(`line ${i}\n`))
    }
    // getLogs merges logs/<id>.log with the in-memory ring, so history is not lost.
    const logs = svc.getLogs('cap', 10000)
    // 5001 emitted lines + the 0.2.0 boot-session marker.
    expect(logs.length).toBe(5002)
    expect(logs.some((l) => l.message.includes('line 0'))).toBe(true)
    expect(logs[logs.length - 1].message).toContain('line 5000')
    // The in-memory ring itself still drops the oldest line.
    const rt = svc as unknown as { runtimes: Map<string, { logs: Array<{ message: string }> }> }
    const ring = rt.runtimes.get('cap')?.logs || []
    expect(ring.length).toBeLessThanOrEqual(5000)
    expect(ring[0].message).toContain('line 1')
  })

  it('getLogs honours the limit and unknown ids return empty', async () => {
    register(cfg({ id: 'cap' }))
    h.state.fetchImpl = failFetch
    await svc.start('cap')
    const child = childOf(svc, 'cap')
    child.stdout.emit('data', Buffer.from('a\nb\nc\n'))
    expect(svc.getLogs('cap', 2)).toHaveLength(2)
    expect(svc.getLogs('ghost')).toEqual([])
  })

  it('clearLogs wipes the buffer and reports status', async () => {
    register(cfg({ id: 'clr' }))
    h.state.fetchImpl = failFetch
    await svc.start('clr')
    const child = childOf(svc, 'clr')
    child.stdout.emit('data', Buffer.from('hello\n'))
    expect(svc.getLogs('clr').length).toBeGreaterThan(0)
    expect(svc.clearLogs('clr')).toBe(true)
    expect(svc.getLogs('clr')).toEqual([])
    expect(svc.clearLogs('ghost')).toBe(false)
  })

  it('round-trips a bare-CR progress line without duplicating it', async () => {
    register(cfg({ id: 'cr' }))
    h.state.fetchImpl = failFetch
    await svc.start('cr')
    const child = childOf(svc, 'cr')
    child.stdout.emit('data', Buffer.from('progress 10%\rEfficiency Nodes:\n'))
    const logs = svc.getLogs('cr').filter((l) => l.message.includes('Efficiency Nodes'))
    expect(logs).toHaveLength(1)
    expect(logs[0].message).toBe('Efficiency Nodes:')
    expect(logs[0].message).not.toContain('\r')
  })

  it('parses a legacy log line containing a bare CR with the original timestamp', async () => {
    register(cfg({ id: 'crlegacy' }))
    const ts = Date.UTC(2026, 10, 3, 11, 59, 19, 932)
    mkdirSync(h.state.logs, { recursive: true })
    writeFileSync(
      join(h.state.logs, 'crlegacy.log'),
      `[${new Date(ts).toISOString()}] INFO \rEfficiency Nodes:\n`
    )
    const logs = svc.getLogs('crlegacy')
    expect(logs).toHaveLength(1)
    expect(logs[0].ts).toBe(ts)
    expect(logs[0].message).toBe('Efficiency Nodes:')
  })

  it('clearLogs also removes the rotated generation (0.1.17 WP10)', async () => {
    register(cfg({ id: 'rot' }))
    h.state.fetchImpl = failFetch
    await svc.start('rot')
    const child = childOf(svc, 'rot')
    child.stdout.emit('data', Buffer.from('fresh\n'))
    mkdirSync(h.state.logs, { recursive: true })
    writeFileSync(
      join(h.state.logs, 'rot.log.1'),
      `[${new Date().toISOString()}] INFO old history\n`
    )
    // readLogFile reads `.log.1` FIRST — clearing only `.log` left history behind.
    expect(svc.getLogs('rot').some((l) => l.message.includes('old history'))).toBe(true)
    expect(svc.clearLogs('rot')).toBe(true)
    expect(existsSync(join(h.state.logs, 'rot.log.1'))).toBe(false)
    expect(svc.getLogs('rot')).toEqual([])
  })
})

// ===========================================================================
// ready probe deadline + extend window (fake timers)
// ===========================================================================
describe('ready probe timeout', () => {
  it('extends once while the process is alive, then errors', async () => {
    vi.useFakeTimers()
    register(cfg({ id: 'hang' }))
    h.state.fetchImpl = failFetch
    const startP = svc.start('hang')
    await vi.advanceTimersByTimeAsync(250)
    await startP

    const waitP = svc.waitReady('hang', 400_000)
    // first deadline is READY_TIMEOUT_MS (180s)
    await vi.advanceTimersByTimeAsync(181_000)
    const interim = svc.getLogs('hang', 50).map((l) => l.message)
    expect(interim.some((m) => m.includes('extending'))).toBe(true)

    // second deadline is READY_EXTEND_MS (120s) after the extension
    await vi.advanceTimersByTimeAsync(121_000)
    const result = await waitP
    expect(result.ready).toBe(false)
    expect(result.error).toMatch(/did not answer/)
    const finalLogs = svc.getLogs('hang', 200).map((l) => l.message)
    expect(finalLogs.some((m) => m.includes('did not answer'))).toBe(true)
  })

  it('stops polling when the generation moves on', async () => {
    vi.useFakeTimers()
    register(cfg({ id: 'stale-probe' }))
    h.state.fetchImpl = failFetch
    const startP = svc.start('stale-probe')
    await vi.advanceTimersByTimeAsync(250)
    await startP
    // bump generation behind the probe's back
    pokeRuntime(svc, 'stale-probe', { generation: 99 })
    await vi.advanceTimersByTimeAsync(1000)
    // no error was recorded by the stale probe
    expect(svc.list()[0].status).toBe('starting')
  })

  it('stops polling when the process handle vanishes mid-wait', async () => {
    vi.useFakeTimers()
    register(cfg({ id: 'vanish' }))
    h.state.fetchImpl = failFetch
    const startP = svc.start('vanish')
    await vi.advanceTimersByTimeAsync(250)
    await startP
    pokeRuntime(svc, 'vanish', { process: undefined })
    await vi.advanceTimersByTimeAsync(1000)
    expect(svc.list()[0].status).toBe('starting')
  })
})

// ===========================================================================
// branch-fill cases
// ===========================================================================
describe('branch coverage extras', () => {
  it('toInfo falls back to default port/listen when they are empty', () => {
    register(cfg({ id: 'zero', port: 0, listen: '' }))
    const [info] = svc.list()
    expect(info.url).toBe('http://127.0.0.1:8188')
  })

  it('baseUrlOf maps IPv6 wildcards to loopback during adopt', async () => {
    register(cfg({ id: 'v6', listen: '::', port: 8188 }))
    h.state.portsInUse.add(8188)
    const seen: string[] = []
    h.state.fetchImpl = (url) => {
      seen.push(String(url))
      return okStats(url)
    }
    const info = await svc.start('v6', { adoptExternal: true })
    expect(info.status).toBe('running')
    // adopt/ready probes must hit loopback, not the raw "::" wildcard
    expect(seen.some((u) => u.startsWith('http://127.0.0.1:8188/'))).toBe(true)
  })

  it('also maps the bracketed IPv6 wildcard', async () => {
    register(cfg({ id: 'v6b', listen: '[::]', port: 8188 }))
    h.state.portsInUse.add(8188)
    const seen: string[] = []
    h.state.fetchImpl = (url) => {
      seen.push(String(url))
      return okStats(url)
    }
    const info = await svc.start('v6b', { adoptExternal: true })
    expect(info.status).toBe('running')
    expect(seen.some((u) => u.startsWith('http://127.0.0.1:8188/'))).toBe(true)
  })

  it('exportLaunchScript picks the platform default kind when omitted', async () => {
    register(cfg({ id: 'defkind', name: '' }))
    const dir = join(ROOT, 'export-default')
    const { path: out } = await svc.exportLaunchScript('defkind', { dir })
    // win32 → .bat in this environment
    expect(out.endsWith('.bat') || out.endsWith('.sh')).toBe(true)
    expect(out).toContain('launch-comfyui') // empty name falls back
  })

  it('list() comparator handles unpinned-vs-pinned both ways', () => {
    register(
      cfg({ id: 'u1', name: 'aaa', pinned: false }),
      cfg({ id: 'p1', name: 'mmm', pinned: true }),
      cfg({ id: 'u2', name: 'zzz', pinned: false }),
      cfg({ id: 'p2', name: 'bbb', pinned: true })
    )
    const ids = svc.list().map((i) => i.id)
    expect(ids).toEqual(['p2', 'p1', 'u1', 'u2'])
  })

  it('ensureRuntime refreshes config when the entry already exists', () => {
    register(cfg({ id: 'upd', name: 'First', notes: 'a' }))
    expect(svc.list()[0].name).toBe('First')
    h.state.instances[0] = { ...cfg({ id: 'upd', name: 'Second', notes: 'b' }) }
    expect(svc.list()[0].name).toBe('Second')
  })

  it('skips USERPROFILE/LOCALAPPDATA roots when those env vars are unset', () => {
    delete process.env.USERPROFILE
    delete process.env.LOCALAPPDATA
    delete process.env.COMFYUI_PATH
    const found = svc.discover()
    expect(Array.isArray(found)).toBe(true)
  })

  it('dedupes a path scored both as a root and as a child', () => {
    const scan = join(HOME, 'scan')
    write(join(scan, 'main.py'), 'print(1)')
    // scan is both a modelScanRoots entry AND a child of HOME
    h.state.settings.modelScanRoots = [scan]
    const found = svc.discover()
    const hits = found.filter((c) => c.path === scan)
    expect(hits.length).toBeLessThanOrEqual(1)
  })

  it('probeEnv records non-Error exceptions thrown by execFile', async () => {
    register(cfg({ id: 'str-err', pythonPath: 'x' }))
    h.state.execHandler = () => {
      throw 'plain string failure'
    }
    const probe = await svc.probeEnv('str-err')
    expect(probe.errors.some((e) => e.includes('plain string failure'))).toBe(true)
  })

  it('probeEnv tolerates empty torch JSON stdout', async () => {
    register(cfg({ id: 'empty-torch', pythonPath: 'x' }))
    h.state.execHandler = (_c, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.12' }
      if (args[0] === '-c') return { stdout: '\n' } // last line empty → '{}'
      return { stdout: '[]' }
    }
    const probe = await svc.probeEnv('empty-torch')
    expect(probe.pythonVersion).toBe('Python 3.12')
    expect(probe.packages.some((p) => p.name === 'torch')).toBe(true)
  })

  it('probeEnv handles torch JSON missing the torch key', async () => {
    register(cfg({ id: 'no-torch-ver', pythonPath: 'x' }))
    h.state.execHandler = (_c, args) => {
      if (args[0] === '--version') return { stdout: 'Python 3.12' }
      if (args[0] === '-c') return { stdout: JSON.stringify({ cuda: '11.8' }) }
      return { stdout: '[]' }
    }
    const probe = await svc.probeEnv('no-torch-ver')
    expect(probe.cudaVersion).toBe('11.8')
    expect(probe.packages.find((p) => p.name === 'torch')?.version).toBe('')
  })

  it('copyDiagnostics returns the exported package path', async () => {
    register(cfg({ id: 'copy-diag' }))
    const path = await svc.copyDiagnostics('copy-diag')
    expect(path).toContain('copy-diag')
    expect(existsSync(path)).toBe(true)
  })

  it('exportDiagnostics uses in-memory logs once a runtime exists', async () => {
    register(cfg({ id: 'live-diag' }))
    h.state.fetchImpl = failFetch
    await svc.start('live-diag')
    const child = childOf(svc, 'live-diag')
    child.stdout.emit('data', Buffer.from('from-memory\n'))
    h.state.execHandler = () => ({ error: new Error('skip') })
    const pkg = await svc.exportDiagnostics('live-diag')
    const text = readFileSync(join(pkg.path, 'console.log'), 'utf-8')
    expect(text).toContain('from-memory')
  })

  it('buildArgs treats a falsy string extraArgs as empty', () => {
    register({
      ...cfg({ id: 'empty-extra' }),
      extraArgs: ''
    } as unknown as Record<string, unknown>)
    const preview = svc.previewLaunch('empty-extra')
    expect(preview.args).toEqual([
      join(COMFY, 'main.py'),
      '--port',
      '8188',
      '--listen',
      '127.0.0.1',
      // 0.1.9 default: ComfyPilot owns window opening.
      '--disable-auto-launch'
    ])
  })
})

// ===========================================================================
// Startup self-check (0.1.10)
// ===========================================================================
describe('runStartupSelfCheck (0.1.10)', () => {
  it('streams output VERBATIM so the node load report parses it', async () => {
    register(cfg({ id: 'selfcheck' }))
    write(join(COMFY, 'main.py'), 'print(1)')
    h.state.execHandler = (_cmd, args) => {
      if (args.includes('--quick-test-for-ci')) {
        return {
          stdout:
            [
              'Prestartup times for custom nodes:',
              '    0.1 seconds (PRESTARTUP FAILED): C:/x/custom_nodes/PreBad',
              'Import times for custom nodes:',
              '    0.2 seconds: C:/x/custom_nodes/Good',
              '    3.0 seconds (IMPORT FAILED): C:/x/custom_nodes/Bad',
              'Cannot import C:/x/custom_nodes/Bad module for custom nodes: No module named "cv2"'
            ].join('\n') + '\n'
        }
      }
      return { stdout: '' }
    }
    const result = await svc.runStartupSelfCheck('selfcheck')
    expect(result.ok).toBe(true)

    // The whole point: the self-check output must be parseable by the SAME
    // parser used for real boot logs — otherwise the report comes back empty.
    const { parseNodeLoadReport } = await import('@shared/nodeLoadReport')
    const report = parseNodeLoadReport(svc.getLogs('selfcheck', 5000))
    expect(report?.available).toBe(true)
    expect(report?.entries).toHaveLength(3)
    expect(report!.entries.find((e) => e.folder === 'Good')?.ok).toBe(true)
    const bad = report!.entries.find((e) => e.folder === 'Bad')!
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('cv2')
  })

  it('runs concurrently while the process is alive, and still validates preconditions', async () => {
    register(cfg({ id: 'sc-busy' }))
    write(join(COMFY, 'main.py'), 'x')
    const rt = (
      svc as unknown as { ensureRuntime: (c: ComfyInstanceConfig) => { process?: unknown } }
    ).ensureRuntime(cfg({ id: 'sc-busy' }))
    rt.process = { exitCode: null }
    // 0.1.11: a running instance no longer blocks the check — it must run on
    // an ephemeral port instead of failing (or hijacking the instance's port).
    const seenArgs: string[][] = []
    h.state.execHandler = (_cmd, args) => {
      seenArgs.push([...args])
      if (args.includes('--quick-test-for-ci')) return { stdout: 'ok\n' }
      return { stdout: '' }
    }
    const result = await svc.runStartupSelfCheck('sc-busy')
    expect(result.ok).toBe(true)
    const checkCall = seenArgs.find((a) => a.includes('--quick-test-for-ci'))
    expect(checkCall).toBeTruthy()
    expect(checkCall).toContain('--port')
    // 0.2.5 WP0: the check must not share user/comfyui.db with the live instance.
    expect(checkCall).toContain('--user-directory')
    const userArg = checkCall![checkCall!.indexOf('--user-directory') + 1]
    expect(userArg).toContain('selfcheck')
    rt.process = undefined
    h.state.execHandler = null

    rmSync(join(COMFY, 'main.py'), { force: true })
    await expect(svc.runStartupSelfCheck('sc-busy')).rejects.toThrow(/main\.py not found/)
    await expect(svc.runStartupSelfCheck('missing')).rejects.toThrow(/Instance not found/)
  })

  it.each(['SIGKILL', 'SIGTERM'])(
    'does not treat a %s-killed child (exitCode null) as a running instance',
    async (sig) => {
      const id = `sc-signal-${sig}`
      register(cfg({ id }))
      write(join(COMFY, 'main.py'), 'x')
      const rt = svc.ensureRuntime(cfg({ id }))
      rt.process = { exitCode: null, signalCode: sig } as never
      const seenArgs: string[][] = []
      h.state.execHandler = (_cmd, args) => {
        seenArgs.push([...args])
        if (args.includes('--quick-test-for-ci')) return { stdout: 'ok\n' }
        return { stdout: '' }
      }
      const result = await svc.runStartupSelfCheck(id)
      expect(result.ok).toBe(true)
      const checkCall = seenArgs.find((a) => a.includes('--quick-test-for-ci'))!
      expect(checkCall).not.toContain('--port')
      const logs = svc.getLogs(id).map((l) => l.message)
      expect(logs.some((m) => m.includes('instance keeps running'))).toBe(false)
      expect(logs.some((m) => m.includes('Startup self-check:'))).toBe(true)
      rt.process = undefined
      h.state.execHandler = null
    }
  )
})

describe('startAll concurrency (0.1.11)', () => {
  it('waits for an instance that is already starting instead of reporting a failure', async () => {
    register(cfg({ id: 'sa-wait' }))
    const rt = (
      svc as unknown as {
        ensureRuntime: (c: ComfyInstanceConfig) => {
          process?: unknown
          ready: boolean
          status: string
        }
        startingIds: Set<string>
      }
    ).ensureRuntime(cfg({ id: 'sa-wait' }))
    // Mid-start: the start() guard would previously throw
    // "Instance start already in progress" and the batch summary reported a
    // bogus failure. Now startAll must WAIT for readiness instead.
    rt.process = { exitCode: null }
    rt.ready = true
    rt.status = 'running'
    const internals = svc as unknown as { startingIds: Set<string> }
    internals.startingIds.add('sa-wait')
    const results = await svc.startAll()
    expect(results).toHaveLength(1)
    expect(results[0].ok).toBe(true)
  })
})

describe('exportLogs (0.1.11)', () => {
  it('writes the full instance log to a file with level + timestamps', async () => {
    register(cfg({ id: 'exp-1' }))
    const rt = (
      svc as unknown as {
        ensureRuntime: (c: ComfyInstanceConfig) => unknown
        pushLog: (r: unknown, level: string, message: string) => void
      }
    ).ensureRuntime(cfg({ id: 'exp-1' }))
    const internals = svc as unknown as {
      pushLog: (r: unknown, level: string, message: string) => void
    }
    internals.pushLog(rt, 'info', 'hello export line')
    const result = await svc.exportLogs('exp-1')
    expect(result.path.endsWith('.log')).toBe(true)
    const content = readFileSync(result.path, 'utf-8')
    expect(content).toContain('hello export line')
    expect(content).toMatch(/\[.*\] INFO hello export line/)
  })
})

describe('instance log pipeline (0.1.16)', () => {
  it('classifies by in-line level, strips ANSI, and keeps arrival order across streams', async () => {
    register(cfg({ id: 'logs' }))
    h.state.fetchImpl = failFetch // stays 'starting'; we only care about log ingestion
    await svc.start('logs')
    const child = childOf(svc, 'logs')
    // Interleave the two streams in a known order.
    child.stdout.emit('data', Buffer.from('plain stdout line\n'))
    child.stderr.emit('data', Buffer.from('\u001b[32m[INFO]\u001b[0m stderr info line\n'))
    child.stdout.emit('data', Buffer.from('!!! Exception during processing !!!\n'))

    const lines = svc
      .getLogs('logs')
      .filter((l) => /plain stdout line|stderr info line|Exception during/.test(l.message))

    // Arrival order preserved (merged memory+file, no sorting games).
    expect(lines.map((l) => l.message)).toEqual([
      'plain stdout line',
      '[INFO] stderr info line',
      '!!! Exception during processing !!!'
    ])
    expect(lines[0].level).toBe('info')
    // Python logging writes INFO to STDERR — it must NOT be painted as a warning.
    expect(lines[1].level).toBe('info')
    expect(lines[2].level).toBe('error')
  })
})

// ===========================================================================
// 0.1.17 (WP3): lifecycle truth — no ghost spawns, awaited stops, crash
// classification, orphan ledger.
// ===========================================================================
describe('lifecycle truth (0.1.17 WP3)', () => {
  it('stop() during starting prevents the spawn entirely (0.2.5 regression)', async () => {
    register(cfg({ id: 'quickstop' }))
    h.state.fetchImpl = failFetch
    const startP = svc.start('quickstop')
    // User hits stop while the instance is still "starting". Attach the
    // rejection expectation first — the throw lands while stop() is awaited.
    const startAssertion = expect(startP).rejects.toThrow(/cancelled/i)
    const stopP = svc.stop('quickstop')
    await startAssertion
    const info = await stopP
    expect(info.status).toBe('stopped')
    // 0.2.5 WP0: the pre-spawn gate must stop the start BEFORE a child exists.
    // The old implementation spawned and then relied on a later cleanup.
    expect(h.state.lastChild).toBeNull()
    expect(h.state.spawnCount).toBe(0)
  })

  it('stopAll also stops instances that are still starting', async () => {
    register(cfg({ id: 'sa' }), cfg({ id: 'sb', port: 8189 }))
    h.state.fetchImpl = failFetch
    const startA = svc.start('sa')
    const startAssertion = expect(startA).rejects.toThrow(/cancelled/i)
    const results = await svc.stopAll()
    await startAssertion
    expect(results.map((r) => r.status)).toEqual(['stopped'])
    expect(results[0].ok).toBe(true)
  })

  it('fast stop waits for a delayed exit instead of reporting false (regression)', async () => {
    h.state.settings.stopMode = 'fast'
    h.state.exitDelayMs = 40
    register(cfg({ id: 'delayed-exit' }))
    h.state.fetchImpl = okStats
    await svc.start('delayed-exit')
    const info = await svc.stop('delayed-exit')
    expect(info.exited).toBe(true)
    h.state.exitDelayMs = 0
  })

  it('awaited stop reports exited=true when the process went away', async () => {
    register(cfg({ id: 'exitinfo' }))
    h.state.fetchImpl = okStats
    await svc.start('exitinfo')
    const info = await svc.stop('exitinfo')
    expect(info.exited).toBe(true)
  })

  it('concurrent stop() calls share one kill and agree on exited (review fix)', async () => {
    register(cfg({ id: 'cstop' }))
    h.state.fetchImpl = okStats
    await svc.start('cstop')
    const child = h.state.lastChild as unknown as ReturnType<typeof h.makeChild>
    const before = child.killSignals.length
    const [a, b] = await Promise.all([svc.stop('cstop'), svc.stop('cstop')])
    expect(child.killSignals.length - before).toBe(1)
    expect(a.exited).toBe(true)
    expect(b.exited).toBe(true)
    expect(a.status).toBe('stopped')
  })

  it('a process that ignores the kill stays owned and reports error (review fix)', async () => {
    vi.useFakeTimers()
    try {
      register(cfg({ id: 'stuck' }))
      h.state.fetchImpl = okStats
      const startP = svc.start('stuck')
      await vi.advanceTimersByTimeAsync(300)
      await startP
      h.state.childIgnoresKill = true
      const child = h.state.lastChild as unknown as ReturnType<typeof h.makeChild>
      const stopP = svc.stop('stuck')
      await vi.advanceTimersByTimeAsync(6000)
      const info = await stopP
      expect(info.exited).toBe(false)
      // The UI must not be told "stopped" while the process is alive.
      expect(info.status).toBe('error')
      // The handle is retained so a retry can still reach the process.
      const before = child.killSignals.length
      const retryP = svc.stop('stuck')
      await vi.advanceTimersByTimeAsync(6000)
      const retry = await retryP
      expect(retry.exited).toBe(false)
      expect(child.killSignals.length).toBeGreaterThan(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restart refuses to adopt the process it could not stop', async () => {
    vi.useFakeTimers()
    try {
      register(cfg({ id: 'radopt' }))
      h.state.fetchImpl = failFetch
      const startP = svc.start('radopt')
      await vi.advanceTimersByTimeAsync(250)
      await startP
      // The port never frees, but /system_stats would answer (adopt candidate).
      h.state.portsInUse.add(8188)
      h.state.fetchImpl = okStats
      const restartP = svc.restart('radopt')
      // Attach the rejection expectation BEFORE advancing: the throw happens
      // inside the timer window and would otherwise surface as unhandled.
      const assertion = expect(restartP).rejects.toThrow(/refusing to adopt/i)
      // 0.2.5: restart now waits up to 6s for the effective port plus the
      // 5s "port still held after stop" guard.
      await vi.advanceTimersByTimeAsync(20_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('classifies an unexpected exit (OOM) and emits a report', async () => {
    register(cfg({ id: 'crash' }))
    h.state.fetchImpl = okStats
    await svc.start('crash')
    const child = childOf(svc, 'crash')
    const events: Array<{ instanceId: string; report: { kind: string; hint: string } }> = []
    svc.on('exit', (e: unknown) => {
      events.push(e as (typeof events)[number])
    })
    child.stdout.emit('data', Buffer.from('torch.cuda.OutOfMemoryError: CUDA out of memory\n'))
    child.emit('exit', 1, null)
    expect(events).toHaveLength(1)
    expect(events[0].instanceId).toBe('crash')
    expect(events[0].report.kind).toBe('oom')
    expect(events[0].report.hint).toMatch(/memory/i)
  })

  it('does not call every crash a GPU driver problem just because CUDA is mentioned', async () => {
    register(cfg({ id: 'plaincuda' }))
    h.state.fetchImpl = okStats
    await svc.start('plaincuda')
    const child = childOf(svc, 'plaincuda')
    const events: Array<{ report: { kind: string } }> = []
    svc.on('exit', (e: unknown) => {
      events.push(e as (typeof events)[number])
    })
    // A normal startup banner mentions torch.cuda; the exit cause is unrelated.
    child.stdout.emit(
      'data',
      Buffer.from('Total VRAM 24564 MB, total RAM 32768 MB\ntorch.cuda.is_available() = True\n')
    )
    child.emit('exit', 1, null)
    expect(events[0].report.kind).toBe('unknown')
  })

  it('still classifies an explicit CUDA driver failure', async () => {
    register(cfg({ id: 'drv' }))
    h.state.fetchImpl = okStats
    await svc.start('drv')
    const child = childOf(svc, 'drv')
    const events: Array<{ report: { kind: string } }> = []
    svc.on('exit', (e: unknown) => {
      events.push(e as (typeof events)[number])
    })
    child.stderr.emit('data', Buffer.from('RuntimeError: CUDA driver initialization failed\n'))
    child.emit('exit', 1, null)
    expect(events[0].report.kind).toBe('driver')
  })

  it('classifies a dependency failure', async () => {
    register(cfg({ id: 'dep' }))
    h.state.fetchImpl = okStats
    await svc.start('dep')
    const child = childOf(svc, 'dep')
    const events: Array<{ report: { kind: string } }> = []
    svc.on('exit', (e: unknown) => {
      events.push(e as (typeof events)[number])
    })
    child.stderr.emit('data', Buffer.from("ModuleNotFoundError: No module named 'torch'\n"))
    child.emit('exit', 1, null)
    expect(events[0].report.kind).toBe('dependency')
  })

  it('does not emit a crash report for an intentional stop', async () => {
    register(cfg({ id: 'quiet' }))
    h.state.fetchImpl = okStats
    await svc.start('quiet')
    const child = childOf(svc, 'quiet')
    const events: unknown[] = []
    svc.on('exit', (e: unknown) => {
      events.push(e as (typeof events)[number])
    })
    await svc.stop('quiet')
    child.exitCode = 0
    child.emit('exit', 0, 'SIGTERM')
    expect(events).toHaveLength(0)
  })

  it('records spawned pids and forgets them on exit', async () => {
    register(cfg({ id: 'ledger' }))
    h.state.fetchImpl = okStats
    await svc.start('ledger')
    const child = childOf(svc, 'ledger')
    const file = join(LOGS, 'pids.json')
    let ledger = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, { pid: number }>
    expect(ledger.ledger?.pid).toBe(child.pid)
    child.exitCode = 0
    child.emit('exit', 0, null)
    ledger = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, { pid: number }>
    expect(ledger.ledger).toBeUndefined()
  })

  it('sweep reports an unverifiable orphan instead of killing it', async () => {
    mkdirSync(LOGS, { recursive: true })
    // The pid is alive (this very test process) but its command line cannot
    // prove it belongs to the recorded instance path.
    writeFileSync(
      join(LOGS, 'pids.json'),
      JSON.stringify({
        ghost: { pid: process.pid, path: '/definitely/not/this/process', startedAt: Date.now() }
      })
    )
    h.state.execHandler = () => ({ stdout: 'some other process' })
    const res = await svc.sweepStaleProcesses()
    expect(res.entries).toBe(1)
    expect(res.killed).toEqual([])
    expect(res.unverified).toHaveLength(1)
    // The entry is kept so a later sweep can retry it.
    const ledger = JSON.parse(readFileSync(join(LOGS, 'pids.json'), 'utf-8')) as Record<
      string,
      unknown
    >
    expect(Object.keys(ledger)).toEqual(['ghost'])
  })

  it('sweep drops entries whose pid is gone', async () => {
    mkdirSync(LOGS, { recursive: true })
    writeFileSync(
      join(LOGS, 'pids.json'),
      JSON.stringify({
        dead: { pid: 999_999_999, path: '/gone', startedAt: 1 }
      })
    )
    const res = await svc.sweepStaleProcesses()
    expect(res.entries).toBe(1)
    expect(res.killed).toEqual([])
    expect(res.unverified).toEqual([])
    const ledger = JSON.parse(readFileSync(join(LOGS, 'pids.json'), 'utf-8')) as Record<
      string,
      unknown
    >
    expect(Object.keys(ledger)).toEqual([])
  })
})

describe('python version parsing (0.2.5 WP0)', () => {
  it('accepts a version printed on stderr and rejects empty output', async () => {
    const { pythonVersionText } = await import('../../src/main/services/instance/python')
    h.state.execHandler = () => ({ stdout: '', stderr: 'Python 3.13.7' })
    expect(await pythonVersionText('python')).toContain('3.13.7')
    h.state.execHandler = () => ({ stdout: '', stderr: '' })
    expect(await pythonVersionText('python')).toBe('')
  })
})

describe('lifecycle root-cause fixes (0.2.5 WP0)', () => {
  it('waitReady returns immediately for a stopped instance with no process', async () => {
    register(cfg({ id: 'idle' }))
    const t0 = Date.now()
    const result = await svc.waitReady('idle', 60_000)
    expect(result.ready).toBe(false)
    expect(result.error).toMatch(/not running/i)
    expect(Date.now() - t0).toBeLessThan(500)
  })

  it('ENV_MISMATCH also rejects a different venvPath in the marker', async () => {
    register(cfg({ id: 'venv-mismatch', venvPath: join(ROOT, 'venv-a') }))
    writeFileSync(
      join(ROOT, '.comfypilot-env.json'),
      JSON.stringify({ pythonVersion: '3.13.7', venvPath: join(ROOT, 'venv-b') })
    )
    await expect(svc.start('venv-mismatch')).rejects.toMatchObject({ code: 'ENV_MISMATCH' })
    expect(svc.list().find((i) => i.id === 'venv-mismatch')?.status).toBe('error')
  })

  it('ENV_MISMATCH lands in error instead of leaving the UI on starting', async () => {
    register(cfg({ id: 'mismatch' }))
    writeFileSync(
      join(ROOT, '.comfypilot-env.json'),
      JSON.stringify({ pythonVersion: '3.12.9', venvPath: '' })
    )
    await expect(svc.start('mismatch')).rejects.toMatchObject({ code: 'ENV_MISMATCH' })
    const info = svc.list().find((i) => i.id === 'mismatch')!
    expect(info.status).toBe('error')
    expect(info.lastError).toMatch(/ENV_MISMATCH/)
  })

  it('an owned adopted process keeps managed=true so stop may kill it', async () => {
    const restorePlatform = forcePlatform('win32')
    try {
      register(cfg({ id: 'adopted-owned' }))
      h.state.portsInUse.add(8188)
      h.state.fetchImpl = okStats
      mkdirSync(LOGS, { recursive: true })
      writeFileSync(
        join(LOGS, 'pids.json'),
        JSON.stringify({
          'adopted-owned': { pid: process.pid, path: COMFY, startedAt: Date.now() }
        })
      )
      h.state.execHandler = () => ({
        stdout: `C:\\Python\\python.exe "${COMFY}/main.py" --port 8188`
      })
      const info = await svc.start('adopted-owned')
      expect(info.status).toBe('running')
      const rt = (svc as unknown as { runtimes: Map<string, { managed: boolean }> }).runtimes.get(
        'adopted-owned'
      )
      expect(rt?.managed).toBe(true)
      // Do not leave a "managed" handle pointing at this test process.
      ;(svc as unknown as { runtimes: Map<string, unknown> }).runtimes.delete('adopted-owned')
    } finally {
      restorePlatform()
    }
  })

  it('instance.patch changes only the port and preserves migration fields', () => {
    register(
      cfg({
        id: 'legacy312',
        port: 8188,
        pythonVersion: '3.12.9',
        migrationState: 'required',
        migrationError: 'needs 3.13'
      })
    )
    const patched = svc.patch('legacy312', { port: 9999 })
    expect(patched.port).toBe(9999)
    expect(patched.pythonVersion).toBe('3.12.9')
    expect(patched.migrationState).toBe('required')
    expect(patched.migrationError).toBe('needs 3.13')
    expect(() => svc.patch('missing', { port: 9000 })).toThrow(/not found/i)
  })

  it('whole-record save preserves absent migration fields but honors explicit clears', () => {
    register(
      cfg({
        id: 'legacy-save',
        port: 8188,
        pythonVersion: '3.12.9',
        migrationState: 'required',
        migrationError: 'needs 3.13'
      })
    )
    const stripped = cfg({ id: 'legacy-save', port: 9000 }) as unknown as Record<string, unknown>
    delete stripped.pythonVersion
    delete stripped.migrationState
    delete stripped.migrationError
    // Simulates an older renderer that never knew these keys existed.
    const saved = svc.save(stripped as never)
    expect(saved.port).toBe(9000)
    expect(saved.pythonVersion).toBe('3.12.9')
    expect(saved.migrationState).toBe('required')
    expect(saved.migrationError).toBe('needs 3.13')

    // An explicit `undefined` is a deliberate clear (repair/migration success).
    const cleared = svc.save(
      cfg({
        id: 'legacy-save',
        port: 9000,
        pythonVersion: '3.13.18',
        migrationState: 'none',
        migrationError: undefined
      })
    )
    expect(cleared.migrationState).toBe('none')
    expect(cleared.migrationError).toBeUndefined()
  })

  it('refuses to relocate a port that extraArgs explicitly override', async () => {
    register(cfg({ id: 'argv-port', extraArgs: ['--port', '9998'] }))
    h.state.portsInUse.add(9998)
    h.state.fetchImpl = failFetch
    await expect(svc.start('argv-port', { relocatePort: true })).rejects.toMatchObject({
      code: 'PORT_OVERRIDDEN'
    })
    expect(svc.list().find((i) => i.id === 'argv-port')?.port).toBe(8188)
  })

  it('Python 3.14 and unknown interpreter versions land in error, not starting', async () => {
    register(cfg({ id: 'py314' }))
    h.state.execHandler = (_cmd, args) =>
      args.includes('--version') ? { stdout: 'Python 3.14.0' } : { stdout: '' }
    await expect(svc.start('py314')).rejects.toMatchObject({ code: 'PYTHON_UNSUPPORTED' })
    const info = svc.list().find((i) => i.id === 'py314')!
    expect(info.status).toBe('error')
    expect(info.migrationState).toBe('failed')

    register(cfg({ id: 'pyunknown' }))
    h.state.execHandler = () => ({ stdout: 'not a python' })
    await expect(svc.start('pyunknown')).rejects.toMatchObject({ code: 'PYTHON_UNKNOWN' })
    expect(svc.list().find((i) => i.id === 'pyunknown')?.status).toBe('error')
  })

  it('warns about a path-valued launch flag that points nowhere', async () => {
    register(cfg({ id: 'badpath', extraArgs: ['--output-directory', '/definitely/not/here'] }))
    h.state.fetchImpl = failFetch
    await svc.start('badpath')
    expect(
      svc.getLogs('badpath').some((l) => /--output-directory path does not exist/.test(l.message))
    ).toBe(true)
    await svc.stop('badpath')
  })

  it('logs the TLS probe limitation instead of silently failing health later', async () => {
    register(cfg({ id: 'tls', extraArgs: ['--tls-keyfile', '/tmp/key.pem'] }))
    h.state.fetchImpl = failFetch
    await svc.start('tls')
    expect(svc.getLogs('tls').some((l) => /TLS launch flags detected/.test(l.message))).toBe(true)
    await svc.stop('tls')
  })

  it('killAllForQuit is bounded and safe when nothing is running', async () => {
    register(cfg({ id: 'quit' }))
    await expect(svc.killAllForQuit(20)).resolves.toBeUndefined()
  })

  it('forceKill on an adopted external instance reports adopted/exited:false', async () => {
    register(cfg({ id: 'external' }))
    h.state.portsInUse.add(8188)
    h.state.fetchImpl = okStats
    const info = await svc.start('external', { adoptExternal: true })
    expect(info.status).toBe('running')
    const killed = await svc.forceKill('external')
    expect(killed.adopted).toBe(true)
    expect(killed.exited).toBe(false)
  })

  it('adds --disable-all-custom-nodes exactly once for a safe-mode launch', async () => {
    register(cfg({ id: 'safe' }))
    h.state.fetchImpl = failFetch
    await svc.start('safe', { safeMode: true })
    const args = h.state.lastSpawn!.args
    expect(args.filter((a) => a === '--disable-all-custom-nodes')).toHaveLength(1)
    expect(svc.list().find((i) => i.id === 'safe')?.safeMode).toBe(true)
    await svc.stop('safe')
    await svc.start('safe')
    expect(h.state.lastSpawn!.args).not.toContain('--disable-all-custom-nodes')
    expect(svc.list().find((i) => i.id === 'safe')?.safeMode).toBe(false)
  })

  it('refuses to spawn a directory without a ComfyUI fingerprint', async () => {
    const empty = join(ROOT, 'not-comfy')
    mkdirSync(empty, { recursive: true })
    register(cfg({ id: 'not-comfy', path: empty }))
    await expect(svc.start('not-comfy')).rejects.toMatchObject({ code: 'INSTANCE_NOT_COMFYUI' })
    const info = svc.list().find((i) => i.id === 'not-comfy')!
    expect(info.status).toBe('error')
    expect(info.lastError).toMatch(/fingerprint/i)
    expect(h.state.spawnCount).toBe(0)
  })

  it('suggestPort skips every configured instance port', async () => {
    register(cfg({ id: 'p1', port: 8188 }), cfg({ id: 'p2', port: 8189 }))
    const port = await svc.suggestPort()
    expect(port).not.toBe(8188)
    expect(port).not.toBe(8189)
    expect(port).toBe(8190)
  })
})

// ===========================================================================
// Port suggestion edge branches (0.2.5 WP0)
// ===========================================================================
describe('port suggestion edge branches', () => {
  it('falls back to the sequential range when every random candidate is busy', async () => {
    const original = svc.checkPort.bind(svc)
    ;(svc as any).checkPort = async (p: number) => ({ port: p, available: p >= 8193 && p < 8223 })
    try {
      const port = await svc.suggestPort()
      expect(port).toBe(8193)
    } finally {
      ;(svc as any).checkPort = original
    }
  })

  it('throws when no probed port is free', async () => {
    const original = svc.checkPort.bind(svc)
    ;(svc as any).checkPort = async (p: number) => ({ port: p, available: false })
    try {
      await expect(svc.suggestPort()).rejects.toThrow(/No free port/)
      await expect(svc.pickEphemeralPort(8310)).rejects.toThrow(/No free port/)
    } finally {
      ;(svc as any).checkPort = original
    }
  })

  it('picks a random ephemeral port and skips claimed/avoided candidates', async () => {
    const original = svc.checkPort.bind(svc)
    ;(svc as any).checkPort = async (p: number) => ({ port: p, available: true })
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      expect(await svc.pickEphemeralPort(9999)).toBe(8310)
      register(cfg({ id: 'claimed-ephemeral', port: 8310 }))
      expect(await svc.pickEphemeralPort(9999)).toBe(8910)
      expect(await svc.pickEphemeralPort(8310)).toBe(8910)
    } finally {
      random.mockRestore()
      ;(svc as any).checkPort = original
    }
  })
})

describe('waitReady and sweep edge branches', () => {
  it('handles unknown ids, error runtimes, stopped runtimes and waiter timeouts', async () => {
    await expect(svc.waitReady('missing-id')).rejects.toThrow(/Instance not found/)
    const cfgObj = cfg({ id: 'wait-edge', path: COMFY, port: 18191 })
    register(cfgObj)
    const rt = svc.ensureRuntime(cfgObj)
    rt.status = 'error'
    rt.lastError = ''
    const errored = await svc.waitReady('wait-edge')
    expect(errored.ready).toBe(false)
    expect(errored.error).toMatch(/error state/)

    rt.status = 'stopped'
    rt.process = undefined
    rt.lastError = ''
    const stopped = await svc.waitReady('wait-edge')
    expect(stopped.ready).toBe(false)
    expect(stopped.error).toMatch(/not running/)

    rt.status = 'starting'
    rt.process = { pid: 1, exitCode: null, kill: () => undefined } as never
    const started = Date.now()
    const timeout = await svc.waitReady('wait-edge', 10)
    expect(timeout.ready).toBe(false)
    expect(timeout.error).toMatch(/did not become ready/)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(rt.readyWaiters).toHaveLength(0)

    rt.status = 'stopped'
    rt.process = { pid: 1, exitCode: null, signalCode: 'SIGKILL', kill: () => undefined } as never
    const stoppedSignal = await svc.waitReady('wait-edge', 60_000)
    expect(stoppedSignal.ready).toBe(false)
    expect(stoppedSignal.error).toMatch(/not running/)
  })

  it('kills a verified orphan on POSIX and uses taskkill on win32', async () => {
    const realPlatform = process.platform
    const kill =
      realPlatform === 'win32' ? null : vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      mkdirSync(LOGS, { recursive: true })
      writeFileSync(
        join(LOGS, 'pids.json'),
        JSON.stringify({
          orphan: { pid: process.pid, path: 'node', startedAt: Date.now() }
        })
      )
      h.state.execHandler = (cmd, args) =>
        args.some((a) => String(a).includes('Get-CimInstance'))
          ? { stdout: 'node ComfyUI' }
          : { stdout: '' }
      const res = await svc.sweepStaleProcesses()
      expect(res.killed.length).toBe(1)
      expect(res.unverified).toEqual([])
    } finally {
      kill?.mockRestore()
    }
  })
})
