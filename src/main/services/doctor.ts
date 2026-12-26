import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { randomUUID } from 'crypto'
import net from 'net'
import { EventEmitter } from 'events'
import type { DoctorCheck, DoctorReport, DoctorSeverity } from '@shared/types'
import { loadInstanceConfigs, loadSettings } from './db'
import { LAUNCH_TEMPLATES, REGISTRY_API } from '@shared/constants'
import { isManagerEnabledInArgv, resolveEffectiveInstance } from '@shared/instanceLayout'
import { parseExtraModelPaths } from './model'
import { resolveInstancePythonPath } from './instance'

const execFileAsync = promisify(execFile)

async function safeExec(
  cmd: string,
  args: string[],
  cwd?: string,
  timeoutMs = 10000
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024
    })
    return stdout.trim()
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(true))
    server.once('listening', () => server.close(() => resolve(false)))
    server.listen(port, '0.0.0.0')
  })
}

/** True when a ComfyUI API answers on 127.0.0.1:port (i.e. it is our own app, not a conflict). */
async function isComfyListening(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/system_stats`, {
      signal: AbortSignal.timeout(1500)
    })
    if (!res.ok) return false
    const data = (await res.json()) as { system?: unknown; devices?: unknown }
    return Boolean(data && typeof data === 'object' && ('system' in data || 'devices' in data))
  } catch {
    return false
  }
}

export class DoctorService extends EventEmitter {
  async run(instanceId: string, opts?: { signal?: AbortSignal }): Promise<DoctorReport> {
    const started = Date.now()
    const configs = loadInstanceConfigs()
    // Explicit id must resolve — never silently fall back to configs[0].
    const config = configs.find((c) => c.id === instanceId)
    if (!config) {
      throw new Error(`Instance not found: ${instanceId}`)
    }
    const settings = loadSettings()
    const checks: DoctorCheck[] = []
    // Honest progress (0.1.15): the conditional check set (disk-*, cn-count,
    // requirements…) makes a fixed total a lie — report the checked COUNT with
    // the current phase title; the UI renders an indeterminate bar.
    // 0.1.18 (WP6): progress boundaries double as cancellation checkpoints —
    // every probe between two emits has its own short timeout, so cancel lands
    // within a few seconds instead of after the whole 12-check run.
    const emitProgress = (done: number, title: string): void => {
      if (opts?.signal?.aborted) {
        const err = new Error('aborted')
        err.name = 'AbortError'
        throw err
      }
      this.emit('progress', { done, title, ts: Date.now() })
    }
    emitProgress(0, 'Starting health check…')

    // 1. install path
    const installPath = config?.path || ''
    const hasMain = installPath ? existsSync(join(installPath, 'main.py')) : false
    checks.push({
      id: 'install-path',
      group: 'Environment',
      title: 'ComfyUI installation path',
      severity: installPath && hasMain ? 'pass' : installPath ? 'fail' : 'warn',
      detail: installPath
        ? hasMain
          ? `Found main.py at ${installPath}`
          : `Path exists but main.py missing: ${installPath}`
        : 'No instance path configured',
      suggestion: hasMain ? undefined : 'Set the ComfyUI root folder in Instance settings.',
      fixable: false
    })

    // 2. Python — same resolver as instance launch / node pip (venv → explicit
    // pythonPath → embedded incl. AKI sibling python/ → managed runtime).
    const python = config ? resolveInstancePythonPath(config) : 'python'
    const pyOut = await safeExec(python, ['--version'])
    const pyMatch = pyOut.match(/python\s+3\.(\d+)/i)
    const pyMinor = pyMatch ? Number(pyMatch[1]) : null
    // 0.2.5 keeps Python 3.13 as the validated default. 3.12 is the official
    // fallback but this app's migration is one-way; 3.14 works with PyTorch but
    // has custom-node compatibility risk. Neither is a silent pass.
    const pySeverity: DoctorSeverity = pyMinor === 13 ? 'pass' : 'fail'
    checks.push({
      id: 'python',
      group: 'Environment',
      title: 'Python interpreter',
      severity: pySeverity,
      detail: pyOut || 'Python not found',
      suggestion:
        pySeverity === 'pass'
          ? undefined
          : pyMinor === 12
            ? 'Python 3.12 is the official fallback, but this instance is not validated. Run “Migrate Python” on the instance detail page.'
            : pyMinor === 14
              ? 'Python 3.14 has PyTorch wheels but many custom nodes are not compatible yet. 3.13 is the validated default; use the bundled 3.13 runtime.'
              : 'Python 3.13 is the validated runtime. Install/migrate the instance environment.',
      // A 3.12 venv is migratable; other versions need an explicit runtime change.
      fixable: pyMinor === 12 && Boolean(config?.venvPath),
      fixId: pyMinor === 12 && config?.venvPath ? 'migrate-python-313' : undefined
    })

    // 2a. venv marker: the actual interpreter must be 3.13.x, not just the
    // configured path. This catches a config copied from another machine.
    if (config?.venvPath) {
      const cfgFile = join(config.venvPath, 'pyvenv.cfg')
      let venvVersion = ''
      let venvHome = ''
      try {
        if (existsSync(cfgFile)) {
          const text = readFileSync(cfgFile, 'utf-8')
          // uv writes `version_info = 3.13.18`; CPython's venv writes
          // `version = 3.13.18`. The old regex only accepted the latter and
          // mislabeled every uv-created venv as broken.
          venvVersion =
            (text.match(/^\s*version(?:_info)?\s*=\s*(\d+\.\d+(?:\.\d+)?)/im) || [])[1]?.trim() ||
            ''
          venvHome = (text.match(/^\s*home\s*=\s*(.+)$/im) || [])[1]?.trim() || ''
        }
      } catch {
        /* unreadable cfg is reported below */
      }
      checks.push({
        id: 'venv',
        group: 'Environment',
        title: 'Virtual environment',
        severity: venvVersion.startsWith('3.13') ? 'pass' : 'fail',
        detail: venvVersion
          ? `pyvenv.cfg version=${venvVersion}`
          : `pyvenv.cfg missing at ${cfgFile}`,
        suggestion: venvVersion.startsWith('3.13')
          ? undefined
          : 'The venv is not Python 3.13 — run the migration wizard.',
        fixable: !venvVersion.startsWith('3.13'),
        fixId: venvVersion.startsWith('3.13') ? undefined : 'migrate-python-313'
      })
      // 0.2.3: a venv whose base interpreter lives in uv's *global* store
      // breaks if the user uninstalls/cleans uv. New installs pin
      // UV_PYTHON_INSTALL_DIR to ComfyPilot's runtimes tree; surface legacy
      // ones so a repair can move them.
      if (/[\\/]uv[\\/]python[\\/]/i.test(venvHome)) {
        checks.push({
          id: 'venv-base',
          group: 'Environment',
          title: 'Venv base interpreter',
          severity: 'warn',
          detail: `uv global store: ${venvHome}`,
          suggestion:
            'This venv depends on uv’s global Python store. Run “Repair environment” with “recreate venv” to move it under ComfyPilot-managed runtimes.',
          fixable: false
        })
      }
    }

    // 2b. pip availability (0.1.12 WP4) — uv-created venvs ship without pip
    // ("No module named pip"), which silently breaks manual installs, the
    // dependency audit and the fix features. Probed, never guessed.
    const pipOut = await safeExec(python, ['-m', 'pip', '--version'])
    const pipMatch = pipOut.match(/\bpip\s+([0-9][^\s]*)/i)
    checks.push({
      id: 'pip',
      group: 'Environment',
      title: 'pip availability',
      severity: pipMatch ? 'pass' : 'fail',
      detail: pipMatch ? `pip ${pipMatch[1]}` : pipOut.slice(0, 160) || 'python -m pip failed',
      suggestion: pipMatch
        ? undefined
        : 'In this environment "python -m pip" fails (uv venvs ship without pip). One-click fix seeds pip via ensurepip.',
      fixable: !pipMatch,
      fixId: pipMatch ? undefined : 'ensure-pip'
    })

    // 3. Torch / CUDA
    emitProgress(checks.length, 'Probing torch / CUDA…')
    const torchOut = await safeExec(
      python,
      [
        '-c',
        'import torch; print(torch.__version__, torch.version.cuda, torch.cuda.is_available())'
      ],
      undefined,
      60000
    )
    // Validate the printed version / cuda / is_available triple explicitly —
    // CPU-only torch must not be reported as a CUDA success.
    const torchLine = torchOut.trim().split(/\r?\n/).filter(Boolean).pop() || ''
    const tripleMatch = torchLine.match(/^(\S+)\s+(\S+)\s+(True|False)\s*$/i)
    const importFailed = /Error|Traceback|No module/i.test(torchOut) || !tripleMatch
    // Missing/broken torch is a hard failure (ComfyUI cannot import); CPU-only
    // torch remains a warning so a CPU deployment is not falsely blocked.
    let torchSeverity: DoctorSeverity = importFailed ? 'fail' : 'warn'
    let torchDetail = torchOut || 'torch not importable'
    let torchSuggestion: string | undefined =
      'Install a torch build matching your GPU driver (cu130+ recommended for NVIDIA 20+).'
    if (!importFailed && tripleMatch) {
      const torchVersion = tripleMatch[1]
      const cudaVersion = tripleMatch[2].toLowerCase() === 'none' ? null : tripleMatch[2]
      const cudaAvailable = tripleMatch[3].toLowerCase() === 'true'
      torchDetail = `torch ${torchVersion}, cuda ${cudaVersion ?? 'none'}, available ${String(cudaAvailable)}`
      const numeric = torchVersion.split('+')[0].match(/^(\d+)\.(\d+)/)
      const torchMajor = numeric ? Number(numeric[1]) : 0
      const torchMinor = numeric ? Number(numeric[2]) : 0
      if (torchMajor < 2 || (torchMajor === 2 && torchMinor < 7)) {
        torchSeverity = 'fail'
        torchSuggestion = `torch ${torchVersion} is below ComfyUI's minimum 2.7 — install cu126/cu130.`
      } else if (cudaVersion && cudaAvailable) {
        torchSeverity = 'pass'
        torchSuggestion = undefined
      } else if (!cudaVersion) {
        torchSuggestion =
          'CPU-only torch build — run “Repair env” to reinstall the CUDA channel (ROCm/XPU/MPS on the matching platform).'
      } else {
        torchSuggestion = `CUDA ${cudaVersion} build but torch.cuda.is_available() is False — check the NVIDIA driver.`
      }
    }
    checks.push({
      id: 'torch',
      group: 'Runtime',
      title: 'PyTorch & CUDA',
      severity: torchSeverity,
      detail: torchDetail,
      suggestion: torchSuggestion,
      fixable: false
    })

    // 3b. managed runtime integrity: 0.2.0 must have a 3.13 runtime available
    // for installs/migrations, and legacy 3.12 must be archived, not resolved.
    try {
      const { bootstrapService } = await import('./bootstrap')
      const status = await bootstrapService.status()
      const py = status.components.find((c) => c.kind === 'python')
      // installed=true alone is not enough: 0.2.x supports exactly 3.13.x.
      // A system Python 3.14 on PATH used to pass this check silently.
      const pyVersion = String(py?.version || '')
      const supported = Boolean(py?.installed) && /(?:^|\s)3\.13(?:\.|$)/.test(pyVersion)
      // uv can provide a supported 3.13 runtime even when the portable runtime
      // directory is empty. Check it before warning so a healthy uv-managed
      // installation is not reported as missing.
      let uvRuntimePath = ''
      let uvRuntimeVersion = ''
      if (!supported) {
        const uv = status.components.find((c) => c.kind === 'uv' && c.installed)
        if (uv?.path) {
          const found = (
            await safeExec(uv.path, ['python', 'find', '3.13'], undefined, 8000)
          ).trim()
          if (found && existsSync(found)) {
            const version = await safeExec(found, ['--version'], undefined, 8000)
            if (/(?:^|\s)3\.13(?:\.|$)/.test(version)) {
              uvRuntimePath = found
              uvRuntimeVersion = version
            }
          }
        }
      }
      const runtimeOk = supported || Boolean(uvRuntimePath)
      checks.push({
        id: 'runtime-integrity',
        group: 'Runtime',
        title: 'Managed Python runtime',
        severity: runtimeOk ? 'pass' : 'warn',
        detail: supported
          ? `${py?.path} (${pyVersion})`
          : uvRuntimePath
            ? `${uvRuntimePath} (${uvRuntimeVersion}, uv-managed)`
            : pyVersion
              ? `${py?.path || 'Python on PATH'} reports ${pyVersion} — only 3.13.x is supported`
              : status.legacyPython
                ? `legacy ${status.legacyPython} is archived; no 3.13 runtime installed`
                : 'No managed Python 3.13 runtime installed',
        suggestion: runtimeOk
          ? undefined
          : 'Run the installer or download the Python 3.13.18 runtime in Settings.',
        fixable: false
      })
    } catch {
      /* bootstrap probe is advisory */
    }

    // 4. models dir — effective (`--base-directory` / `--models-directory`).
    const effectiveDirs = config ? resolveEffectiveInstance(config).dirs : undefined
    const modelRoot = effectiveDirs?.models || (installPath ? join(installPath, 'models') : '')
    const hasModels = modelRoot && existsSync(modelRoot)
    checks.push({
      id: 'models-dir',
      group: 'Storage',
      title: 'Models directory',
      severity: hasModels ? 'pass' : 'warn',
      detail: hasModels ? `Found ${modelRoot}` : 'models directory not found',
      suggestion: hasModels
        ? undefined
        : 'Create models/ under the ComfyUI root or configure extra_model_paths.yaml.',
      fixable: !hasModels && Boolean(installPath),
      fixId: 'create-models-dir'
    })

    // 5. custom_nodes — effective (`--base-directory`).
    const customNodes =
      effectiveDirs?.customNodes || (installPath ? join(installPath, 'custom_nodes') : '')
    const hasCN = customNodes && existsSync(customNodes)
    checks.push({
      id: 'custom-nodes',
      group: 'Extensions',
      title: 'custom_nodes directory',
      severity: hasCN ? 'pass' : 'warn',
      detail: hasCN ? `Found ${customNodes}` : 'custom_nodes missing',
      fixable: !hasCN && Boolean(installPath),
      fixId: 'create-custom-nodes'
    })

    // 5a. Impact Pack writes `impact-pack.ini` from install.py. Git-based
    // installs that skipped that script log a KeyError('default') traceback on
    // every boot, then silently fall back to hardcoded defaults. Detect it so
    // the config can be regenerated deliberately instead of leaving a
    // permanent ERROR in the startup log.
    if (hasCN) {
      const impactDir = join(customNodes, 'ComfyUI-Impact-Pack')
      if (existsSync(impactDir)) {
        const ini = join(impactDir, 'impact-pack.ini')
        let valid = false
        try {
          valid = existsSync(ini) && /^\s*\[default\]/im.test(readFileSync(ini, 'utf-8'))
        } catch {
          valid = false
        }
        if (!valid) {
          checks.push({
            id: 'impact-pack-config',
            group: 'Extensions',
            title: 'ComfyUI-Impact-Pack config',
            severity: 'warn',
            detail: existsSync(ini)
              ? 'impact-pack.ini has no [default] section'
              : 'impact-pack.ini is missing (install.py was not run)',
            suggestion:
              'Regenerate impact-pack.ini with the pack’s documented defaults. Until then the pack logs a KeyError traceback on every boot and uses hardcoded defaults.',
            fixable: true,
            fixId: 'repair-impact-pack-config'
          })
        }
      }
    }

    // 6. extra_model_paths.yaml validity
    const emp = installPath ? join(installPath, 'extra_model_paths.yaml') : ''
    const hasEmp = emp && existsSync(emp)
    let empPaths: string[] = []
    if (hasEmp) {
      empPaths = parseExtraModelPaths(emp, true)
      const broken = empPaths.filter((p) => !existsSync(p))
      checks.push({
        id: 'extra-paths',
        group: 'Storage',
        title: 'extra_model_paths.yaml',
        severity: broken.length ? 'warn' : 'pass',
        detail: broken.length
          ? `Broken paths (${broken.length}): ${broken.slice(0, 3).join(', ')}${broken.length > 3 ? '…' : ''}`
          : `OK, ${empPaths.length} extra roots`,
        suggestion: broken.length
          ? 'Remove or fix missing paths in extra_model_paths.yaml.'
          : undefined,
        fixable: false
      })
    } else {
      checks.push({
        id: 'extra-paths',
        group: 'Storage',
        title: 'extra_model_paths.yaml',
        severity: 'info',
        detail: 'Not present (optional)',
        suggestion: 'Add shared model paths if you use A1111/Forge folders.',
        fixable: Boolean(installPath),
        fixId: 'write-extra-model-paths'
      })
    }

    // 7. port — the final argv decides; `config.port` can be overridden by a
    // template/profile/extra arg (0.2.5 WP1).
    const effective = config ? resolveEffectiveInstance(config) : undefined
    const port = effective?.port || 8188
    const portBusy = await isPortInUse(port)
    let portSeverity: DoctorSeverity = 'pass'
    let portDetail = `${effective?.listen || config?.listen || '127.0.0.1'}:${port}`
    let portSuggestion: string | undefined
    if (portBusy) {
      const ownComfy = await isComfyListening(port)
      if (ownComfy) {
        portSeverity = 'info'
        portDetail += ' — ComfyUI already running on this port'
      } else {
        portSeverity = 'warn'
        portDetail += ' (currently in use)'
        portSuggestion = 'Port is in use — stop the conflicting process or choose another port.'
      }
    }
    checks.push({
      id: 'port',
      group: 'Network',
      title: 'Listen address / port',
      severity: portSeverity,
      detail: portDetail,
      suggestion: portSuggestion,
      fixable: false
    })

    // 8. custom_nodes import smoke (dir count + entry sanity)
    if (hasCN && customNodes) {
      try {
        const { readdirSync } = await import('fs')
        // Only directories are packs. A plain `example_node.py.example` file
        // at the root used to be counted as a broken pack forever, and
        // __pycache__ is interpreter output, not a pack.
        const nonPackDirs = new Set(['__pycache__'])
        const packs = readdirSync(customNodes).filter((n) => {
          if (n.startsWith('.') || nonPackDirs.has(n.toLowerCase())) return false
          try {
            return statSync(join(customNodes, n)).isDirectory()
          } catch {
            return false
          }
        })
        const broken: string[] = []
        for (const name of packs) {
          const dir = join(customNodes, name)
          const hasEntry =
            existsSync(join(dir, '__init__.py')) ||
            existsSync(join(dir, 'pyproject.toml')) ||
            existsSync(join(dir, 'requirements.txt'))
          if (!hasEntry) broken.push(name)
        }
        checks.push({
          id: 'cn-count',
          group: 'Extensions',
          title: 'Custom node packs',
          severity: broken.length ? 'warn' : 'pass',
          detail: broken.length
            ? `${packs.length} packs, ${broken.length} missing entry: ${broken.slice(0, 3).join(', ')}`
            : `${packs.length} packs found`,
          suggestion: broken.length
            ? 'Remove or repair packs without __init__.py/pyproject.toml.'
            : undefined,
          fixable: false
        })
      } catch {
        /* ignore */
      }
    }

    // 8b. disk space for models / output
    if (installPath) {
      try {
        const { statfsSync } = await import('fs')
        const modelsDir = effectiveDirs?.models || join(installPath, 'models')
        const outputDir = effectiveDirs?.output || join(installPath, 'output')
        for (const [label, dir] of [
          ['models', modelsDir],
          ['output', outputDir]
        ] as const) {
          if (!existsSync(dir)) continue
          const st = statfsSync(dir)
          const free = Number(st.bsize) * Number(st.bavail)
          const total = Number(st.bsize) * Number(st.blocks)
          const freeGb = (free / 1024 ** 3).toFixed(1)
          const low = free < 5 * 1024 ** 3
          checks.push({
            id: `disk-${label}`,
            group: 'Storage',
            title: `Disk free (${label})`,
            severity: low ? 'warn' : 'pass',
            detail: `${freeGb} GB free of ${(total / 1024 ** 3).toFixed(1)} GB`,
            suggestion: low
              ? 'Low disk space — free up space before large model downloads.'
              : undefined,
            fixable: false
          })
        }
      } catch {
        /* statfs may be unavailable */
      }
    }

    // 9. disk space
    const downloadDir = join(homedir(), 'Downloads', 'ComfyPilot')
    if (existsSync(downloadDir)) {
      try {
        statSync(downloadDir)
        checks.push({
          id: 'download-dir',
          group: 'Storage',
          title: 'Download directory',
          severity: 'pass',
          detail: downloadDir,
          fixable: false
        })
      } catch {
        /* ignore */
      }
    }

    // 10. Manager / Registry connectivity
    emitProgress(checks.length, 'Checking network…')
    let registryOk = false
    try {
      const { proxyFetch } = await import('./proxy')
      const res = await proxyFetch(`${REGISTRY_API}/nodes?limit=1`, { timeoutMs: 8000 })
      registryOk = res.ok
    } catch {
      registryOk = false
    }
    checks.push({
      id: 'registry',
      group: 'Network',
      title: 'Comfy Registry connectivity',
      severity: registryOk ? 'pass' : settings.networkMode === 'offline' ? 'info' : 'warn',
      detail: registryOk
        ? `Reachable ${REGISTRY_API}`
        : settings.networkMode === 'offline'
          ? 'Offline mode — skip registry checks'
          : 'Cannot reach Comfy Registry',
      suggestion:
        registryOk || settings.networkMode === 'offline'
          ? undefined
          : 'Check proxy/firewall or set GitHub/HF endpoint in Settings.',
      fixable: false
    })

    // 11. Manager enabled flag
    const managerEnabled = config ? isManagerEnabledInArgv(config) : false
    checks.push({
      id: 'manager',
      group: 'Extensions',
      title: 'ComfyUI-Manager flag',
      severity: managerEnabled ? 'pass' : 'info',
      detail: managerEnabled ? '--enable-manager present' : 'Manager not forced on launch',
      suggestion: managerEnabled ? undefined : 'Enable Manager launch template if you use it.',
      fixable: false
    })

    // 11a. ComfyUI-Manager v4 facts (0.2.5 WP4): version/source/config path,
    // security + network mode, legacy backup and strategy mismatch.
    if (config) {
      try {
        const { getManagerInfo } = await import('./manager')
        const info = await getManagerInfo(config)
        const notes: string[] = []
        let severity: DoctorSeverity = 'pass'
        if (!info.installed) {
          severity = 'info'
          notes.push('Manager not installed at the instance level')
        } else {
          notes.push(`${info.source}${info.version ? ` ${info.version}` : ''}`)
          if (!info.configExists) {
            severity = 'warn'
            notes.push('config.ini missing — start ComfyUI once with Manager enabled')
          }
        }
        if (info.configPath) notes.push(info.configPath)
        if (info.securityLevel) notes.push(`security_level=${info.securityLevel}`)
        if (info.networkMode) notes.push(`network_mode=${info.networkMode}`)
        if (info.legacyBackup) {
          severity = severity === 'pass' ? 'warn' : severity
          notes.push(`legacy config also present: ${info.legacyBackup}`)
        }
        // ComfyPilot's install policy and Manager's security_level are two
        // different gates. A mismatch is legitimate, but it is the usual
        // reason "the app allowed it / Manager refused it".
        if (info.installed && info.securityLevel && settings.securityLevel !== info.securityLevel) {
          severity = severity === 'pass' ? 'warn' : severity
          notes.push(
            `ComfyPilot install policy is ${settings.securityLevel}, Manager is ${info.securityLevel}`
          )
        }
        checks.push({
          id: 'manager-v4',
          group: 'Extensions',
          title: 'ComfyUI-Manager v4.4',
          severity,
          detail: notes.join(' · '),
          suggestion:
            severity === 'warn'
              ? 'Open the instance Manager card to inspect/repair the v4 config; changes take effect on the next launch.'
              : undefined,
          fixable: false
        })
      } catch (err) {
        checks.push({
          id: 'manager-v4',
          group: 'Extensions',
          title: 'ComfyUI-Manager v4.4',
          severity: 'info',
          detail: `Manager facts unavailable: ${err instanceof Error ? err.message : String(err)}`,
          fixable: false
        })
      }
    }

    // 11b. ComfyUI metadata flag (0.1.14): --disable-metadata stops ComfyUI from
    // writing PNG metadata, which breaks ComfyPilot's workflow attribution
    // (content fingerprints) and parameter restore for NEW outputs. The flag is
    // not a structured profile field — it can arrive via free-text args or a
    // launch template.
    const templateArgs =
      LAUNCH_TEMPLATES.find((tpl) => tpl.id === config?.argTemplateId)?.args || []
    const metadataDisabled = [...(config?.extraArgs || []), ...templateArgs].includes(
      '--disable-metadata'
    )
    checks.push({
      id: 'metadata',
      group: 'Extensions',
      title: 'PNG metadata (workflow attribution)',
      severity: metadataDisabled ? 'warn' : 'pass',
      detail: metadataDisabled
        ? '--disable-metadata present — new outputs carry no workflow metadata'
        : 'Metadata writing enabled',
      suggestion: metadataDisabled
        ? 'Outputs produced while metadata is disabled cannot be attributed to a workflow (fingerprint matching and parameter restore lose their source). Remove the flag unless privacy requires it.'
        : undefined,
      fixable: false
    })

    // 12. requirements.txt exists
    if (installPath) {
      const req = join(installPath, 'requirements.txt')
      checks.push({
        id: 'requirements',
        group: 'Environment',
        title: 'requirements.txt',
        severity: existsSync(req) ? 'pass' : 'warn',
        detail: existsSync(req) ? req : 'requirements.txt missing',
        fixable: false
      })
    }

    const summary = {
      pass: checks.filter((c) => c.severity === 'pass').length,
      warn: checks.filter((c) => c.severity === 'warn').length,
      fail: checks.filter((c) => c.severity === 'fail').length,
      info: checks.filter((c) => c.severity === 'info').length
    }

    return {
      id: randomUUID(),
      instanceId: instanceId || 'default',
      createdAt: Date.now(),
      durationMs: Date.now() - started,
      checks,
      summary
    }
  }

  async fix(instanceId: string, fixId: string): Promise<{ ok: boolean; message: string }> {
    const configs = loadInstanceConfigs()
    // Explicit id must resolve — never silently fall back to configs[0].
    const config = configs.find((c) => c.id === instanceId)
    if (!config) return { ok: false, message: `Instance not found: ${instanceId}` }
    const installPath = config.path || ''
    if (!installPath) return { ok: false, message: 'No instance path' }
    const effectiveDirs = resolveEffectiveInstance(config).dirs

    switch (fixId) {
      case 'migrate-python-313': {
        try {
          const { instanceService } = await import('./instance')
          const info = instanceService.list().find((i) => i.id === instanceId)
          if (info && (info.status === 'running' || info.status === 'starting')) {
            await instanceService.stop(instanceId)
          }
          const { migrateInstancePython } = await import('./pythonMigration')
          const result = await migrateInstancePython(instanceId)
          return {
            ok: result.ok,
            message: result.ok
              ? `Migrated ${result.fromVersion} → ${result.toVersion} (${result.channel})`
              : 'Migration did not complete'
          }
        } catch (e) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) }
        }
      }
      case 'ensure-pip': {
        // 0.1.12 WP4 — seed pip into the instance interpreter via ensurepip.
        const python = resolveInstancePythonPath(config)
        try {
          const { ensurePip, throwingExec } = await import('./env')
          await ensurePip(python, (c, a, o) => throwingExec(c, a, o))
          return { ok: true, message: `pip is now available in ${python}` }
        } catch (e) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) }
        }
      }
      case 'create-models-dir': {
        const dir = effectiveDirs.models
        mkdirSync(dir, { recursive: true })
        for (const sub of [
          'checkpoints',
          'loras',
          'vae',
          'clip',
          'controlnet',
          'upscale_models',
          'embeddings',
          'unet',
          'diffusion_models'
        ]) {
          mkdirSync(join(dir, sub), { recursive: true })
        }
        return { ok: true, message: `Created models tree at ${dir}` }
      }
      case 'create-custom-nodes': {
        const dir = effectiveDirs.customNodes
        mkdirSync(dir, { recursive: true })
        return { ok: true, message: `Created ${dir}` }
      }
      case 'repair-impact-pack-config': {
        const packDir = join(effectiveDirs.customNodes, 'ComfyUI-Impact-Pack')
        if (!existsSync(packDir)) {
          return { ok: false, message: 'ComfyUI-Impact-Pack is not installed' }
        }
        const wildcards = join(packDir, 'custom_wildcards')
        mkdirSync(wildcards, { recursive: true })
        // Mirrors ComfyUI-Impact-Pack's own install.py/write_config defaults.
        writeFileSync(
          join(packDir, 'impact-pack.ini'),
          [
            '[default]',
            'sam_editor_cpu = False',
            'sam_editor_model = sam_vit_b_01ec64.pth',
            `custom_wildcards = ${wildcards}`,
            'disable_gpu_opencv = True',
            'gpu_gaussian_blur = False',
            'wildcard_cache_limit_mb = 50',
            ''
          ].join('\n')
        )
        return {
          ok: true,
          message: `Regenerated ${join(packDir, 'impact-pack.ini')} with the pack's default settings`
        }
      }
      case 'unpin-torch': {
        // Real fix: rewrite requirements.txt to relax exact torch pins
        try {
          const { readdirSync } = await import('fs')
          const customNodes = effectiveDirs.customNodes
          if (!existsSync(customNodes)) return { ok: false, message: 'custom_nodes missing' }
          let fixed = 0
          for (const name of readdirSync(customNodes)) {
            const req = join(customNodes, name, 'requirements.txt')
            if (!existsSync(req)) continue
            const text = readFileSync(req, 'utf-8')
            const next = text.replace(/torch\s*==\s*[^\s;]+/gi, 'torch>=2.0')
            if (next !== text) {
              writeFileSync(req, next)
              fixed += 1
            }
          }
          return {
            ok: true,
            message: fixed
              ? `Relaxed torch pins in ${fixed} requirements.txt`
              : 'No exact torch pins found'
          }
        } catch (e) {
          return { ok: false, message: e instanceof Error ? e.message : String(e) }
        }
      }
      case 'write-extra-model-paths': {
        const file = join(installPath, 'extra_model_paths.yaml')
        if (!existsSync(file)) {
          // Full key template (0.1.10): mirrors the canonical folder list in
          // ComfyUI's folder_paths.py, with block scalars for multi-path keys.
          const base = installPath.replace(/\\/g, '/')
          writeFileSync(
            file,
            [
              '# ComfyPilot generated — extra_model_paths.yaml',
              '# Values must be strings; multiple paths = one per line (block scalar).',
              '# Relative paths resolve against this file; base_path prefixes them.',
              'comfyui:',
              `  base_path: ${base}`,
              '  is_default: true',
              '  checkpoints: models/checkpoints',
              '  loras: models/loras',
              '  vae: models/vae',
              '  text_encoders: |',
              '    models/text_encoders',
              '    models/clip',
              '  diffusion_models: |',
              '    models/diffusion_models',
              '    models/unet',
              '  controlnet: |',
              '    models/controlnet',
              '    models/t2i_adapter',
              '  clip_vision: models/clip_vision',
              '  style_models: models/style_models',
              '  embeddings: models/embeddings',
              '  upscale_models: models/upscale_models',
              '  latent_upscale_models: models/latent_upscale_models',
              '  gligen: models/gligen',
              '  photomaker: models/photomaker',
              '  model_patches: models/model_patches',
              '  audio_encoders: models/audio_encoders',
              '  hypernetworks: models/hypernetworks',
              '  background_removal: models/background_removal',
              '  frame_interpolation: models/frame_interpolation',
              '  geometry_estimation: models/geometry_estimation',
              '  optical_flow: models/optical_flow',
              '  detection: models/detection',
              ''
            ].join('\n')
          )
          return { ok: true, message: `Wrote ${file}` }
        }
        return { ok: true, message: 'extra_model_paths.yaml already exists' }
      }
      default:
        return { ok: false, message: `Unknown fix: ${fixId}` }
    }
  }
}

export const doctorService = new DoctorService()

export type { DoctorSeverity }
