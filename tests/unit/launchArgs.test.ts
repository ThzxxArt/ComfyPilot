/**
 * Shared launch-argument renderer + argparse-conflict validator (0.1.9).
 */
import { describe, expect, it } from 'vitest'
import {
  launchArgWarningKey,
  renderLaunchProfile,
  validateLaunchArgs,
  warnLaunchArgs
} from '../../src/shared/launchArgs'

describe('renderLaunchProfile', () => {
  it('renders every group in canonical order', () => {
    const args = renderLaunchProfile({
      vram: 'lowvram',
      reserveVram: 1.5,
      vramHeadroom: 0.5,
      cache: 'lru',
      cacheLru: 8,
      previewMethod: 'taesd',
      previewSize: 768,
      attention: 'pytorch',
      disableXformers: true,
      attentionUpcast: 'disable',
      unetPrecision: 'fp8_e4m3fn',
      vaePrecision: 'bf16',
      textEncoderPrecision: 'fp16',
      asyncOffload: 'on',
      fastDisk: true,
      disablePinnedMemory: true,
      mmapTorchFiles: true,
      disableCudaGraphs: true,
      disableSmartMemory: true,
      corsHeader: '*',
      maxUploadSize: 200,
      multiUser: true,
      offline: true,
      disableAutoLaunch: true,
      verbose: true
    })
    expect(args).toEqual([
      '--lowvram',
      '--reserve-vram',
      '1.5',
      '--vram-headroom',
      '0.5',
      '--cache-lru',
      '8',
      '--preview-method',
      'taesd',
      '--preview-size',
      '768',
      '--use-pytorch-cross-attention',
      '--disable-xformers',
      '--dont-upcast-attention',
      '--fp8_e4m3fn-unet',
      '--bf16-vae',
      '--fp16-text-enc',
      '--async-offload',
      '--fast-disk',
      '--disable-pinned-memory',
      '--mmap-torch-files',
      '--disable-cuda-graphs',
      '--disable-smart-memory',
      '--enable-cors-header',
      '--max-upload-size',
      '200',
      '--multi-user',
      '--offline',
      '--disable-auto-launch',
      '--verbose'
    ])
  })

  it('returns [] for undefined or default-only profiles', () => {
    expect(renderLaunchProfile(undefined)).toEqual([])
    expect(
      renderLaunchProfile({
        vram: 'default',
        attention: 'default',
        cache: 'default',
        previewMethod: 'none'
      })
    ).toEqual([])
  })

  it('emits the origin form of --enable-cors-header with a value', () => {
    expect(renderLaunchProfile({ corsHeader: 'http://example.test' })).toEqual([
      '--enable-cors-header',
      'http://example.test'
    ])
  })
})

describe('validateLaunchArgs', () => {
  it('accepts a clean argv', () => {
    expect(
      validateLaunchArgs(['--port', '8188', '--lowvram', '--preview-method', 'taesd'])
    ).toEqual([])
  })

  it('detects every mutually exclusive group', () => {
    const cases: Array<[string[], string]> = [
      [['--highvram', '--lowvram'], 'vram-conflict'],
      [['--cache-none', '--high-ram'], 'cache-conflict'],
      [['--cache-lru', '4', '--cache-none'], 'cache-conflict'],
      [['--cache-ram', '--cache-none'], 'cache-conflict'],
      [['--use-sage-attention', '--use-flash-attention'], 'attention-conflict'],
      [['--fp16-unet', '--bf16-unet'], 'unet-conflict'],
      [['--fp16-vae', '--fp32-vae'], 'vae-conflict'],
      [['--fp16-text-enc', '--fp32-text-enc'], 'text-enc-conflict'],
      [['--force-fp32', '--force-fp16'], 'fp-conflict'],
      [['--force-upcast-attention', '--dont-upcast-attention'], 'upcast-conflict'],
      [['--cuda-malloc', '--disable-cuda-malloc'], 'cuda-malloc-conflict']
    ]
    for (const [args, code] of cases) {
      expect(validateLaunchArgs(args).map((e) => e.code)).toContain(code)
    }
  })

  it('flags invalid or missing numeric values with the flag name', () => {
    const errors = validateLaunchArgs(['--reserve-vram', 'abc', '--preview-size', '0', '--port'])
    const flags = errors.filter((e) => e.code === 'invalid-number').map((e) => e.flag)
    expect(flags).toContain('--reserve-vram')
    expect(flags).toContain('--preview-size')
    expect(flags).toContain('--port')
  })

  it('validates EVERY occurrence of a numeric flag (late duplicate/bare flags)', () => {
    // A valid first --port must not mask a broken second one from extraArgs.
    expect(
      validateLaunchArgs(['--port', '8188', '--port', 'abc']).filter(
        (e) => e.code === 'invalid-number' && e.flag === '--port'
      )
    ).toHaveLength(1)
    expect(
      validateLaunchArgs(['--port', '8188', '--port']).filter(
        (e) => e.code === 'invalid-number' && e.flag === '--port'
      )
    ).toHaveLength(1)
  })

  it('validates --cuda-device form and --cache-ram value count', () => {
    expect(validateLaunchArgs(['--cuda-device', 'x']).map((e) => e.flag)).toContain('--cuda-device')
    expect(validateLaunchArgs(['--cuda-device', '0,1']).map((e) => e.flag)).not.toContain(
      '--cuda-device'
    )
    expect(validateLaunchArgs(['--cache-ram', '1', '2', '3']).map((e) => e.flag)).toContain(
      '--cache-ram'
    )
    expect(validateLaunchArgs(['--cache-ram', '1', '2']).map((e) => e.flag)).not.toContain(
      '--cache-ram'
    )
  })
})

describe('warnLaunchArgs', () => {
  it('stays silent for known stable flags', () => {
    expect(
      warnLaunchArgs(['--port', '8188', '--listen', '127.0.0.1', '--lowvram', '--cache-none'])
    ).toEqual([])
  })

  it('warns (never blocks) on unrecognized flags', () => {
    const warnings = warnLaunchArgs(['--totally-unknown-flag'])
    expect(warnings).toEqual([
      { code: 'unknown-flag', flag: '--totally-unknown-flag', level: 'warning' }
    ])
  })

  it('flags recent-version flags as informational', () => {
    const warnings = warnLaunchArgs(['--fast-disk', '--vram-headroom', '--lowvram'])
    expect(warnings.map((w) => w.flag)).toEqual(['--fast-disk', '--vram-headroom'])
    expect(warnings.every((w) => w.level === 'info')).toBe(true)
  })

  it('deduplicates repeated flags and ignores positional values', () => {
    const warnings = warnLaunchArgs(['--fast-disk', '--fast-disk', 'main.py', '8188'])
    expect(warnings).toHaveLength(1)
  })

  it('warns on duplicate --listen (last one wins)', () => {
    const warnings = warnLaunchArgs(['--listen', '127.0.0.1', '--listen', '0.0.0.0'])
    expect(warnings).toEqual([{ code: 'duplicate-listen', flag: '--listen', level: 'warning' }])
  })

  it('maps every warning code to an i18n key', () => {
    expect(launchArgWarningKey('unknown-flag')).toBe('launchArgs.warnUnknownFlag')
    expect(launchArgWarningKey('recent-flag')).toBe('launchArgs.warnRecentFlag')
    expect(launchArgWarningKey('duplicate-listen')).toBe('launchArgs.warnDuplicateListen')
  })

  // ---------- 0.1.10 additions ----------

  it('renders base directories + device + runtime toggles in canonical order', () => {
    const args = renderLaunchProfile({
      disableNvmlPressure: true,
      tritonBackend: 'off',
      baseDirectory: 'D:/shared/ComfyUI',
      modelsDirectory: 'D:/models',
      userDirectory: 'D:/user-a',
      defaultDevice: 1,
      assets: true,
      assetHashing: true
    })
    expect(args).toEqual([
      '--disable-nvml-pressure',
      '--disable-triton-backend',
      '--base-directory',
      'D:/shared/ComfyUI',
      '--models-directory',
      'D:/models',
      '--user-directory',
      'D:/user-a',
      '--default-device',
      '1',
      '--enable-assets',
      '--enable-asset-hashing'
    ])
    expect(renderLaunchProfile({ assets: false, tritonBackend: 'on' })).toEqual([
      '--enable-triton-backend',
      '--disable-assets'
    ])
  })

  it('validates --default-device numeric range', () => {
    expect(validateLaunchArgs(['--default-device', '2'])).toEqual([])
    expect(validateLaunchArgs(['--default-device', '99'])).toEqual([
      { code: 'invalid-number', flag: '--default-device' }
    ])
    expect(validateLaunchArgs(['--default-device'])).toEqual([
      { code: 'invalid-number', flag: '--default-device' }
    ])
  })

  it('tightens recent-flag warnings when the running version is known', () => {
    // Confirmed build (0.39.0, where every recent entry was verified): silent.
    expect(warnLaunchArgs(['--fast-disk', '--enable-assets'], { version: '0.39.0' })).toEqual([])
    expect(warnLaunchArgs(['--use-ck-attention'], { version: '0.40.1' })).toEqual([])
    // Older known build: explicit warning (may still work — not silently trusted).
    const older = warnLaunchArgs(['--fast-disk'], { version: '0.30.0' })
    expect(older).toEqual([{ code: 'recent-flag', flag: '--fast-disk', level: 'warning' }])
    // Unknown version: informational, exactly as before.
    const unknown = warnLaunchArgs(['--fast-disk'])
    expect(unknown).toEqual([{ code: 'recent-flag', flag: '--fast-disk', level: 'info' }])
    // Unknown/typo flags warn regardless of version.
    expect(warnLaunchArgs(['--nope'], { version: '0.39.0' })).toEqual([
      { code: 'unknown-flag', flag: '--nope', level: 'warning' }
    ])
  })

  it('silences flags declared by the installed cli_args.py on a cold start', () => {
    const supportedFlags = ['--fast-disk', '--enable-assets', '--brand-new-flag']
    // No version at all (cold start): the build's own argparse table is proof.
    expect(warnLaunchArgs(['--fast-disk', '--enable-assets'], { supportedFlags })).toEqual([])
    // A flag the static catalogue has never heard of is also supported when
    // the installed build declares it.
    expect(warnLaunchArgs(['--brand-new-flag'], { supportedFlags })).toEqual([])
    // The on-disk declaration wins over an old version string: the build that
    // will actually parse the argv is authoritative.
    expect(warnLaunchArgs(['--fast-disk'], { version: '0.30.0', supportedFlags })).toEqual([])
    // A flag absent from both sources still warns.
    expect(warnLaunchArgs(['--nope'], { supportedFlags })).toEqual([
      { code: 'unknown-flag', flag: '--nope', level: 'warning' }
    ])
  })

  it('exposes the confirmed-version constant used for warning tightening', async () => {
    const mod = await import('../../src/shared/launchArgs')
    expect(mod.RECENT_FLAGS_SINCE).toBe('0.39.0')
    expect(mod.versionAtLeast('0.39.0', mod.RECENT_FLAGS_SINCE)).toBe(true)
    expect(mod.versionAtLeast('0.38.2', mod.RECENT_FLAGS_SINCE)).toBe(false)
  })

  // ---------- 0.1.14 additions ----------

  it('renders storage directories (output/input/temp/previews) in canonical order', () => {
    const args = renderLaunchProfile({
      baseDirectory: 'D:/shared/ComfyUI',
      modelsDirectory: 'D:/models',
      userDirectory: 'D:/user-a',
      outputDirectory: 'E:/out',
      inputDirectory: 'E:/in',
      tempDirectory: 'E:/tmp',
      previewsDirectory: 'E:/previews'
    })
    expect(args).toEqual([
      '--base-directory',
      'D:/shared/ComfyUI',
      '--models-directory',
      'D:/models',
      '--user-directory',
      'D:/user-a',
      '--output-directory',
      'E:/out',
      '--input-directory',
      'E:/in',
      '--temp-directory',
      'E:/tmp',
      '--previews-directory',
      'E:/previews'
    ])
  })

  it('omits empty/undefined storage directories', () => {
    expect(
      renderLaunchProfile({ outputDirectory: '', inputDirectory: undefined, tempDirectory: '' })
    ).toEqual([])
  })

  it('knows --previews-directory as a recent catalog flag (0.40+ silent)', () => {
    expect(warnLaunchArgs(['--previews-directory', 'E:/p'])).toEqual([
      { code: 'recent-flag', flag: '--previews-directory', level: 'info' }
    ])
    expect(warnLaunchArgs(['--previews-directory', 'E:/p'], { version: '0.40.0' })).toEqual([])
    expect(warnLaunchArgs(['--previews-directory', 'E:/p'], { version: '0.30.0' })).toEqual([
      { code: 'recent-flag', flag: '--previews-directory', level: 'warning' }
    ])
  })

  it('recommends a VRAM-aware profile only when it helps', async () => {
    const { recommendLaunchProfile } = await import('../../src/shared/launchArgs')
    const GB = 1024 ** 3
    expect(recommendLaunchProfile(undefined)).toBeUndefined()
    expect(recommendLaunchProfile([])).toBeUndefined()
    expect(recommendLaunchProfile([{ vramTotal: 0 }])).toBeUndefined()
    expect(recommendLaunchProfile([{ vramTotal: 24 * GB }])).toBeUndefined()
    expect(recommendLaunchProfile([{ vramTotal: 10 * GB }])).toEqual({
      reserveVram: 0.8,
      fastDisk: true
    })
    expect(recommendLaunchProfile([{ vramTotal: 6 * GB }])).toEqual({
      reserveVram: 1,
      fastDisk: true,
      cache: 'lru',
      cacheLru: 6
    })
    expect(recommendLaunchProfile([{ vramTotal: 4 * GB }])).toEqual({
      reserveVram: 2,
      fastDisk: true,
      cache: 'none'
    })
    // Multi-GPU: the largest card decides (10GB wins over 6GB → 8GB+ tier).
    expect(recommendLaunchProfile([{ vramTotal: 6 * GB }, { vramTotal: 10 * GB }])).toEqual({
      reserveVram: 0.8,
      fastDisk: true
    })
    // A single ample card beats a small sibling → no recommendation.
    expect(recommendLaunchProfile([{ vramTotal: 24 * GB }, { vramTotal: 8 * GB }])).toBeUndefined()
    // The recommendation must render to a valid argv.
    const args = renderLaunchProfile(recommendLaunchProfile([{ vramTotal: 4 * GB }]))
    expect(args).toEqual(['--reserve-vram', '2', '--cache-none', '--fast-disk'])
    expect(validateLaunchArgs(args)).toEqual([])
  })
})

describe('0.2.7 ComfyUI 0.50 launch-arg alignment', () => {
  it('renders every remaining profile enum branch and version comparison edge', async () => {
    expect(
      renderLaunchProfile({
        cache: 'classic',
        attentionUpcast: 'force',
        asyncOffload: 'off',
        attention: 'nope' as never,
        unetPrecision: 'nope' as never,
        vaePrecision: 'nope' as never,
        textEncoderPrecision: 'nope' as never
      })
    ).toEqual(['--cache-classic', '--force-upcast-attention', '--disable-async-offload'])
    expect(renderLaunchProfile({ cache: 'high-ram', cacheLru: 0 })).toEqual(['--high-ram'])
    expect(renderLaunchProfile({ cache: 'lru' })).toEqual(['--cache-lru', '4'])
    const { versionAtLeast } = await import('../../src/shared/launchArgs')
    expect(versionAtLeast('1.0', '1.0.0')).toBe(true)
    expect(versionAtLeast('1.0.0', '1.0')).toBe(true)
    expect(launchArgWarningKey('something-else')).toBe('launchArgs.warnRecentFlag')
    expect(launchArgWarningKey('deprecated-flag')).toBe('launchArgs.warnDeprecatedFlag')
  })

  it('renders two cache-ram thresholds and max-concurrent-workflows', () => {
    expect(
      renderLaunchProfile({
        cacheRam: 10,
        cacheRamInactive: 64,
        maxConcurrentWorkflows: 2
      })
    ).toEqual(['--cache-ram', '10', '64', '--max-concurrent-workflows', '2'])
    // Inactive threshold without the first value is not emitted (order matters upstream).
    expect(renderLaunchProfile({ cacheRamInactive: 64 })).toEqual([])
    // Invalid/zero concurrency is not silently rendered as 0.
    expect(renderLaunchProfile({ maxConcurrentWorkflows: 0 })).toEqual([])
    expect(renderLaunchProfile({ maxConcurrentWorkflows: 3.9 })).toEqual([
      '--max-concurrent-workflows',
      '3'
    ])
  })

  it('validates =value forms, integer bounds and cache-ram forms', () => {
    expect(validateLaunchArgs(['--max-concurrent-workflows=2'])).toEqual([])
    expect(validateLaunchArgs(['--max-concurrent-workflows', '0']).map((e) => e.code)).toEqual([
      'invalid-number'
    ])
    expect(validateLaunchArgs(['--max-concurrent-workflows=1.5']).map((e) => e.flag)).toEqual([
      '--max-concurrent-workflows'
    ])
    expect(validateLaunchArgs(['--max-concurrent-workflows=abc']).map((e) => e.flag)).toEqual([
      '--max-concurrent-workflows'
    ])
    expect(validateLaunchArgs(['--port=9999', '--preview-size=256'])).toEqual([])
    expect(validateLaunchArgs(['--port=not-a-port']).map((e) => e.flag)).toEqual(['--port'])
    expect(validateLaunchArgs(['--cache-ram=4', '8'])).toEqual([])
    expect(validateLaunchArgs(['--cache-ram=4', '8', '16']).map((e) => e.flag)).toEqual([
      '--cache-ram'
    ])
    expect(validateLaunchArgs(['--cache-ram=-1']).map((e) => e.flag)).toEqual(['--cache-ram'])
    expect(validateLaunchArgs(['--cache-ram=']).map((e) => e.flag)).toEqual(['--cache-ram'])
    expect(validateLaunchArgs(['--cuda-device=0,1'])).toEqual([])
    expect(validateLaunchArgs(['--cuda-device=bad']).map((e) => e.flag)).toEqual(['--cuda-device'])
  })

  it('detects conflicts written in --flag=value form', () => {
    const codes = validateLaunchArgs([
      '--cache-ram=8',
      '--cache-none',
      '--use-sage-attention',
      '--use-ck-attention=1'
    ]).map((e) => e.code)
    expect(codes).toContain('cache-conflict')
    expect(codes).toContain('attention-conflict')
  })

  it('warns per-flag since version and understands --flag=value', () => {
    const unknown = warnLaunchArgs(['--nope=1'])
    expect(unknown).toEqual([{ code: 'unknown-flag', flag: '--nope', level: 'warning' }])
    expect(warnLaunchArgs(['--max-concurrent-workflows', '2'], { version: '0.47.0' })).toEqual([
      { code: 'recent-flag', flag: '--max-concurrent-workflows', level: 'warning' }
    ])
    expect(warnLaunchArgs(['--max-concurrent-workflows=2'], { version: '0.48.0' })).toEqual([])
    expect(warnLaunchArgs(['--max-concurrent-workflows=2'])).toEqual([
      { code: 'recent-flag', flag: '--max-concurrent-workflows', level: 'info' }
    ])
    expect(warnLaunchArgs(['--fast-disk=1', '--fast-disk=0'], { version: '0.39.0' })).toEqual([])
    expect(warnLaunchArgs(['--supported=1'], { supportedFlags: ['--supported'] })).toEqual([])
  })
})
