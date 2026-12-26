/**
 * Instance capabilities (0.1.10) — runtime-probed facts about a RUNNING
 * ComfyUI instance, plus the capability flags (jobsApi / workflowMetadata)
 * reported to callers.
 *
 * Design rules:
 * - FACTS ONLY: every field is set from an actual server response; nothing is
 *   guessed from the app version.
 * - Flags prefer probes over version tables; the only version-based flag is
 *   `workflowMetadata` (confirmed present in 0.39.0, the version this was
 *   developed against — we do NOT claim a minimum for older builds).
 * - Probes are bounded (2.5s), cached (30s) and never throw.
 */
import type { ComfyInstanceConfig, InstanceCapabilities } from '@shared/types'
import { versionAtLeast } from '@shared/launchArgs'
import { resolveEffectiveInstance } from '@shared/instanceLayout'
import { loadInstanceConfigs } from './db'
import { resolveReadTarget } from './target'
import { LruCache } from './lru'

export { versionAtLeast }

const PROBE_TIMEOUT_MS = 2500
const CACHE_TTL_MS = 30_000
/** /object_info is a large payload — give it room, cache it longer. */
const OBJECT_INFO_TIMEOUT_MS = 20_000
const OBJECT_INFO_TTL_MS = 180_000

/**
 * `custom_nodes.ComfyUI-KJNodes` / `custom_nodes.ComfyUI-KJNodes.nodes.x`
 * (ComfyUI server.py injects RELATIVE_PYTHON_MODULE) → `ComfyUI-KJNodes`.
 */
export function packageFolderFromPythonModule(mod: string): string | undefined {
  const m = String(mod || '').match(/(?:^|\.)custom_nodes[./]([^.]+)/)
  return m ? m[1] : undefined
}

/**
 * Version confirmed to accept `workflow_metadata` (verified in ComfyUI 0.39.0
 * source: server.py validates it and merges it into every prompt-scoped
 * event). NOT a claim about earlier builds — when the version is unknown the
 * metadata is simply omitted and the prompt_links sidecar remains the source
 * of truth.
 */
export const WORKFLOW_METADATA_SINCE = '0.39.0'

function instanceBaseUrl(config: ComfyInstanceConfig): string {
  // 0.2.5 WP1: the final argv decides port/listen; `config.port` can be
  // overridden by template/profile/extraArgs.
  return resolveEffectiveInstance(config).url
}

export { instanceBaseUrl }

async function fetchJson(
  url: string,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    const data = (await res.json()) as unknown
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

/** Parse /system_stats into facts (all optional; never throws). */
export function parseSystemStats(stats: Record<string, unknown> | null): {
  version?: string
  requiredFrontendVersion?: string
  installedTemplatesVersion?: string
  requiredTemplatesVersion?: string
  pythonVersion?: string
  pytorchVersion?: string
  embeddedPython?: boolean
  deployEnvironment?: string
  argv: string[]
  packages: Array<{ name: string; installed: string; required: string }>
} {
  const system = (stats?.system || {}) as Record<string, unknown>
  const packagesRaw = Array.isArray(system.comfy_package_versions)
    ? (system.comfy_package_versions as Array<Record<string, unknown>>)
    : []
  return {
    version: asString(system.comfyui_version),
    requiredFrontendVersion: asString(system.required_frontend_version),
    installedTemplatesVersion: asString(system.installed_templates_version),
    requiredTemplatesVersion: asString(system.required_templates_version),
    pythonVersion: asString(system.python_version),
    pytorchVersion: asString(system.pytorch_version),
    embeddedPython:
      typeof system.embedded_python === 'boolean' ? system.embedded_python : undefined,
    deployEnvironment: asString(system.deploy_environment),
    argv: Array.isArray(system.argv) ? (system.argv as unknown[]).map(String) : [],
    packages: packagesRaw
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({
        name: String(p.name || ''),
        installed: String(p.installed || ''),
        required: String(p.required || '')
      }))
      .filter((p) => p.name)
  }
}

/** /features payload shapes have changed over time — accept both wrappers. */
export function parseFeatures(features: Record<string, unknown> | null): Record<string, unknown> {
  if (!features) return {}
  const inner = features.flags
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    return inner as Record<string, unknown>
  }
  return features
}

export class CapabilityService {
  private cache = new LruCache<string, { at: number; caps: InstanceCapabilities }>(200)
  /**
   * /object_info node map (0.1.12 WP6): node_type → owning custom-node folder,
   * plus the full type set for workflow preflight. Large payload (~MBs), so a
   * longer TTL; invalidated on instance stop/remove like everything else.
   */
  private objectInfoCache = new LruCache<
    string,
    { at: number; types: Set<string>; moduleByType: Map<string, string> }
  >(50)
  /**
   * Last version observed while the instance was RUNNING (0.1.11.1).
   * Deliberately has NO TTL: a running instance's reported version is a stable
   * fact, and the UI must not flip between the install stamp (a git commit
   * sha) and the online version every 30 seconds as the probe cache expires.
   * Cleared by invalidate() when the process stops / is removed, so a stopped
   * instance falls back to the install stamp.
   */
  private versionCache = new LruCache<string, string>(200)

  /** Single-flight guard: two views probing at once share one request set. */
  private inFlight = new Map<string, Promise<InstanceCapabilities | null>>()

  /** Sync peek used by instance.toInfo (no probing on hot paths). */
  cachedForInstance(instanceId: string): InstanceCapabilities | undefined {
    const hit = this.cache.get(instanceId)
    if (!hit) return undefined
    if (Date.now() - hit.at > CACHE_TTL_MS) return undefined
    return hit.caps
  }

  /** Last known online version for an instance (running-instance lifetime). */
  knownVersionForInstance(instanceId: string): string | undefined {
    return this.versionCache.get(instanceId)
  }

  invalidate(instanceId?: string): void {
    if (!instanceId) {
      this.cache.clear()
      this.versionCache.clear()
      this.objectInfoCache.clear()
      this.inFlight.clear()
      return
    }
    // 0.2.0: key by instance id, not base URL. Two instances behind the same
    // URL (or a changed remote baseUrl) used to share stale capabilities.
    this.cache.delete(instanceId)
    this.versionCache.delete(instanceId)
    this.objectInfoCache.delete(instanceId)
    this.inFlight.delete(instanceId)
  }

  /**
   * Fetch (cache-aware) the instance's node map: all registered class types
   * plus `python_module` attribution. Returns null when /object_info is not
   * reachable — callers must treat null as "preflight unavailable", never as
   * "no nodes registered".
   */
  async nodeTypeMap(
    instanceId: string
  ): Promise<{ types: Set<string>; moduleByType: Map<string, string> } | null> {
    const cfg = loadInstanceConfigs().find((c) => c.id === instanceId)
    if (!cfg) return null
    const baseUrl = instanceBaseUrl(cfg)
    const hit = this.objectInfoCache.get(instanceId)
    if (hit && Date.now() - hit.at < OBJECT_INFO_TTL_MS) return hit
    const data = await fetchJson(`${baseUrl}/api/object_info`, OBJECT_INFO_TIMEOUT_MS)
    if (!data) return null
    const types = new Set<string>()
    const moduleByType = new Map<string, string>()
    for (const [type, def] of Object.entries(data)) {
      types.add(type)
      const mod = (def as { python_module?: unknown } | null)?.python_module
      if (typeof mod === 'string' && mod) {
        const folder = packageFolderFromPythonModule(mod)
        if (folder) moduleByType.set(type, folder)
      }
    }
    const map = { at: Date.now(), types, moduleByType }
    this.objectInfoCache.set(instanceId, map)
    return map
  }

  /** Sync attribution peek from the (possibly warm) object_info cache. */
  pythonModuleForTypeCached(instanceId: string, nodeType: string): string | undefined {
    const cfg = loadInstanceConfigs().find((c) => c.id === instanceId)
    if (!cfg) return undefined
    const hit = this.objectInfoCache.get(instanceId)
    return hit?.moduleByType.get(nodeType)
  }

  /**
   * Probe a running instance. Returns null when the instance cannot be
   * resolved; returns a capabilities object with online:false when the server
   * does not answer (honest, cacheable state).
   */
  async probe(instanceId?: string): Promise<InstanceCapabilities | null> {
    // 0.1.18 (WP2): single read-target policy (see services/target.ts).
    const cfg = resolveReadTarget(instanceId)
    if (!cfg) return null
    const cached = this.cachedForInstance(cfg.id)
    if (cached) return cached
    const existing = this.inFlight.get(cfg.id)
    if (existing) return existing
    const run = this.probeInner(cfg.id).finally(() => {
      if (this.inFlight.get(cfg.id) === run) this.inFlight.delete(cfg.id)
    })
    this.inFlight.set(cfg.id, run)
    return run
  }

  private async probeInner(instanceId: string): Promise<InstanceCapabilities | null> {
    const cfg = loadInstanceConfigs().find((c) => c.id === instanceId)
    if (!cfg) return null
    const baseUrl = instanceBaseUrl(cfg)

    const [stats, featuresRaw, jobsProbe, assetsProbe] = await Promise.all([
      fetchJson(`${baseUrl}/api/system_stats`),
      fetchJson(`${baseUrl}/api/features`),
      fetchJson(`${baseUrl}/api/jobs?limit=1`),
      fetchJson(`${baseUrl}/api/assets?limit=1`)
    ])

    const parsed = parseSystemStats(stats)
    const features = parseFeatures(featuresRaw)
    const bootId = asString(features.server_boot_id)
    const online = stats !== null && ('system' in stats || 'devices' in stats)
    // A different server_boot_id proves ComfyUI restarted under the same URL:
    // cached node definitions and the last online version are stale.
    const previous = this.cache.get(cfg.id)?.caps
    if (previous?.bootId && bootId && previous.bootId !== bootId) {
      this.objectInfoCache.delete(cfg.id)
      this.versionCache.delete(cfg.id)
    }
    const caps: InstanceCapabilities = {
      instanceId: cfg.id,
      baseUrl,
      online,
      version: parsed.version,
      requiredFrontendVersion: parsed.requiredFrontendVersion,
      installedTemplatesVersion: parsed.installedTemplatesVersion,
      requiredTemplatesVersion: parsed.requiredTemplatesVersion,
      pythonVersion: parsed.pythonVersion,
      pytorchVersion: parsed.pytorchVersion,
      embeddedPython: parsed.embeddedPython,
      deployEnvironment: parsed.deployEnvironment,
      argv: parsed.argv,
      packages: parsed.packages,
      features,
      bootId,
      // jobsApi is PROBED, never version-guessed (0.1.10).
      jobsApi: Boolean(jobsProbe && Array.isArray(jobsProbe.jobs)),
      // assetsApi is PROBED via a live request (0.1.14): the route answers
      // {assets:[...]} when the assets system runs, and 503 SERVICE_DISABLED /
      // 404 (older builds) otherwise — both fail fetchJson to null.
      assetsApi: Boolean(assetsProbe && Array.isArray(assetsProbe.assets)),
      // workflow_metadata gate: confirmed on the development build (0.39.0).
      workflowMetadata: versionAtLeast(parsed.version, WORKFLOW_METADATA_SINCE),
      error: online ? undefined : 'Instance is not answering on ' + baseUrl,
      probedAt: Date.now()
    }
    this.cache.set(cfg.id, { at: Date.now(), caps })
    // Remember the online version for the instance's RUNNING lifetime.
    if (caps.online && caps.version) this.versionCache.set(cfg.id, caps.version)
    return caps
  }
}

export const capabilityService = new CapabilityService()
