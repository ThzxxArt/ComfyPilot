/**
 * Main-process path capabilities (0.2.5 WP10).
 *
 * The old security model kept three global Sets of "approved" roots that any
 * caller could add to, and `settings.set({ modelScanRoots: ['/'] })` therefore
 * became a renderer-controlled global read/write grant. Capabilities are
 * issued by a trusted main-process action (OS picker, discovery, validated
 * instance/installer path), carry an explicit scope and expire.
 */
import { randomUUID } from 'crypto'
import { lstatSync, realpathSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { isPathInside, normalizeForCompare, resolveInsideAnyRoot } from './security'

export type PathCapabilityScope = 'read' | 'write' | 'exec'
export type PathCapabilitySource = 'picker' | 'discovery' | 'instance' | 'installer' | 'system'

export interface PathCapability {
  id: string
  root: string
  scope: PathCapabilityScope
  source: PathCapabilitySource
  expiresAt: number
  /** Optional instance scope: an instance-bound grant cannot authorise another. */
  instanceId?: string
}

const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function isSymlinkRoot(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Resolve symlinks in every existing prefix of a path and append any missing
 * tail lexically. Returns null on a dangling/inaccessible symlink ancestor so
 * write containment can fail closed.
 */
function resolvePathWithMissing(p: string): string | null {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    /* target (or an ancestor) does not exist */
  }
  const tail: string[] = []
  let cur = abs
  for (;;) {
    const parent = dirname(cur)
    if (parent === cur) return null
    tail.unshift(basename(cur))
    cur = parent
    let exists = false
    try {
      lstatSync(cur)
      exists = true
    } catch {
      exists = false
    }
    if (!exists) continue
    try {
      const real = realpathSync(cur)
      return tail.length ? join(real, ...tail) : real
    } catch {
      return null
    }
  }
}

export class PathCapabilityStore {
  private readonly caps = new Map<string, PathCapability>()

  issue(
    root: string,
    scope: PathCapabilityScope,
    source: PathCapabilitySource,
    opts?: { ttlMs?: number; instanceId?: string }
  ): PathCapability {
    if (!root || root.includes('\0')) throw new Error('Invalid capability path')
    const capability: PathCapability = {
      id: randomUUID(),
      root: normalizeForCompare(root),
      scope,
      source,
      expiresAt: Date.now() + Math.max(1, opts?.ttlMs ?? DEFAULT_TTL_MS),
      instanceId: opts?.instanceId
    }
    this.caps.set(capability.id, capability)
    return capability
  }

  issueAll(
    root: string,
    source: PathCapabilitySource,
    opts?: { ttlMs?: number; instanceId?: string }
  ): PathCapability[] {
    return (['read', 'write', 'exec'] as const).map((scope) =>
      this.issue(root, scope, source, opts)
    )
  }

  revoke(id: string): boolean {
    return this.caps.delete(id)
  }

  revokeAll(): void {
    this.caps.clear()
  }

  list(scope?: PathCapabilityScope): PathCapability[] {
    this.prune()
    return [...this.caps.values()].filter((c) => (scope ? c.scope === scope : true))
  }

  /** Roots currently valid for a scope (used by legacy read-only allow-lists). */
  rootsFor(scope: PathCapabilityScope, opts?: { instanceId?: string }): string[] {
    return [
      ...new Set(
        this.list(scope)
          .filter(
            (c) =>
              !c.instanceId || (opts?.instanceId !== undefined && c.instanceId === opts.instanceId)
          )
          .map((c) => c.root)
      )
    ]
  }

  private matchesCap(
    target: string,
    scope: PathCapabilityScope,
    opts?: { instanceId?: string },
    resolveRoot: (root: string) => string | null = realpathOrSelf
  ): boolean {
    for (const cap of this.caps.values()) {
      if (cap.scope !== scope) continue
      // An instance-scoped capability is only valid when the caller names the
      // same instance. Omitting opts.instanceId must not turn it global.
      if (cap.instanceId && cap.instanceId !== opts?.instanceId) continue
      const root = resolveRoot(cap.root)
      if (!root) continue
      if (target === root || isPathInside(target, root)) return true
    }
    return false
  }

  /**
   * True when `candidate` resolves inside a live capability for this scope.
   * Existing paths are resolved (symlinks) before containment.
   *
   * Writes are stricter: an existing target that is itself a symlink is
   * rejected even if its target happens to be inside a cap, and a not-yet-
   * created target is only accepted when its NEAREST existing ancestor's real
   * path is inside a write cap. Walking further up after a symlinked ancestor
   * resolves outside would let the lexical parent bypass the boundary.
   */
  covers(candidate: string, scope: PathCapabilityScope, opts?: { instanceId?: string }): boolean {
    if (!candidate || candidate.includes('\0')) return false
    this.prune()
    if (scope === 'write') return this.coversWrite(candidate, opts)
    const target = realpathOrSelf(candidate)
    return this.matchesCap(target, scope, opts)
  }

  private coversWrite(candidate: string, opts?: { instanceId?: string }): boolean {
    const abs = resolve(candidate)
    try {
      const st = lstatSync(abs)
      // Existing write targets must not themselves be symlinks, even if the
      // link target happens to resolve inside the approved root.
      if (st.isSymbolicLink()) return false
      let real: string
      try {
        real = realpathSync(abs)
      } catch {
        return false
      }
      return this.matchesCap(real, 'write', opts, resolvePathWithMissing)
    } catch {
      /* target does not exist yet */
    }
    // Not created yet: resolve the nearest existing ancestor's real path, then
    // append the missing tail. A failing containment check here must not walk
    // further up — that fallback would bypass a symlinked parent pointing out.
    const target = resolvePathWithMissing(abs)
    if (!target) return false
    return this.matchesCap(target, 'write', opts, resolvePathWithMissing)
  }

  /** Reject a symlinked root (output/thumb/export-script containment). */
  static assertNotSymlinkRoot(root: string): void {
    if (isSymlinkRoot(root)) throw new Error(`Refusing symlinked root: ${root}`)
  }

  /** Lexical containment for a path that must be created under a real root. */
  static resolveUnder(candidate: string, root: string): string | null {
    if (!candidate || !root) return null
    const realRoot = realpathOrSelf(root)
    const lexical = resolveInsideAnyRoot(candidate, [realRoot])
    if (!lexical) return null
    return lexical
  }

  private prune(): void {
    const now = Date.now()
    for (const [id, cap] of this.caps) if (cap.expiresAt <= now) this.caps.delete(id)
  }
}

export const pathCapabilities = new PathCapabilityStore()
