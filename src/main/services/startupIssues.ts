/**
 * Custom-node startup-failure parsing (0.1.16).
 *
 * Reads the verbatim instance log and reports which node packs failed to
 * import, with a human-readable reason and any missing import names found in
 * the same traceback. Deliberately dependency-free (only `stripAnsi`) so it is
 * trivially unit-testable and usable from the main process.
 *
 * 0.2.3: distinguish a pack that failed to import from a pack that loaded but
 * had individual optional nodes disabled. ComfyUI logs the latter as
 * `... could not be imported`, `... nodes not available`, or
 * `Error loading <Node>: No module named 'x'`; treating those as pack
 * failures produced permanent `error` issues for optional accelerators such
 * as triton/onnx. The `Import times for custom nodes` block is the ground
 * truth: a pack listed there loaded successfully, so a missing module found
 * in its warnings is optional by definition.
 *
 * 0.2.7 (WP4): ComfyUI 0.39+/0.50 prefixes log lines with `[LEVEL]` (often
 * wrapped in ANSI colour codes), e.g. `[INFO]    0.3 seconds: ...` and
 * `[INFO] Import times for custom nodes:`. Parse those lines too, keep
 * scanning the import-times block past failed rows (one failure must not hide
 * later loaded packs), retain missing module names from
 * `Cannot import ...: No module named 'x'` lines, and never downgrade a real
 * pack failure to "optional" solely because of a vague hint.
 */
import { stripAnsi } from '@shared/logLine'
import type { InstanceStartupIssue, InstanceStartupIssues } from '@shared/types'

/** Pull the custom-node pack folder out of any path mentioning `custom_nodes`. */
export function packFromCustomNodesPath(text: string): string | null {
  // 0.2.0: allow spaces in pack names. The old `[^\\/\s"']+` truncated
  // `custom_nodes/My Pack/...` to `My`, so the UI linked to a non-existent pack.
  const m = String(text || '').match(/custom_nodes[\\/]([^\\/"'\r\n]+)/i)
  return m ? m[1].trim() : null
}

/** Modules that are platform/accelerator optional and never block a pack. */
const OPTIONAL_MODULES = new Set(['torch_npu', 'OpenGL_accelerate', 'torch_npu.utils'])

/**
 * Node-level degradation phrases. They mean one node (or one accelerator) is
 * unavailable, not that the pack failed to import. Anchored loosely because
 * every pack words it differently.
 *
 * 0.2.7: removed the overly broad `Error loading <Node>:` rule here. That
 * phrase can be a pack-level fatal error; we only treat hints as optional when
 * the pack is independently proven loaded (import-times cross-check).
 */
const OPTIONAL_NODE_HINT =
  /(could not be imported|could not load|will be unavailable|nodes? not available|package is not installed|optional (?:node|dependency|feature)\b)/i

/** One `0.1 seconds: <path>` row inside the import-times block. */
const IMPORT_TIME_ROW =
  /^(\d+(?:\.\d+)?)\s*seconds(?:\s*\((IMPORT FAILED|PRESTARTUP FAILED)\))?:\s*(.+?)\s*$/i

/** ComfyUI 0.39+ log lines carry a bracketed level prefix after ANSI stripping. */
const LEVEL_PREFIX = /^\[(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|CRITICAL|FATAL)\]\s*/i
const NO_MODULE_RE = /No module named\s+['"]([^'"]+)['"]/

function normalizeLogLine(raw: string): string {
  let text = stripAnsi(raw).trim()
  // Strip a leading `[INFO]` / `[WARNING]` / ... prefix (possibly repeated).
  while (LEVEL_PREFIX.test(text)) text = text.replace(LEVEL_PREFIX, '').trim()
  return text
}

/**
 * Packs that finished importing, from ComfyUI's own `Import times for custom
 * nodes` block. Prestartup entries are deliberately excluded: a prestartup
 * script can fail without preventing the pack from importing later.
 */
function collectLoadedPacks(messages: string[]): Set<string> {
  const loaded = new Set<string>()
  let inImportTimes = false
  for (const raw of messages) {
    const text = normalizeLogLine(raw)
    if (!text) continue
    if (/^Import times for custom nodes:/i.test(text)) {
      inImportTimes = true
      continue
    }
    if (/^Prestartup times for custom nodes:/i.test(text)) {
      inImportTimes = false
      continue
    }
    if (!inImportTimes) continue
    const m = text.match(IMPORT_TIME_ROW)
    if (!m) {
      // The block is over. A non-time line after it (e.g. the next boot
      // section) must not be read as another loaded pack.
      inImportTimes = false
      continue
    }
    // A failed row stays inside the block: 0.50 logs can print a failure
    // between successful rows, and stopping here would hide every later load.
    if (m[2]) continue
    const pack = packFromCustomNodesPath(m[3])
    if (pack) loaded.add(pack)
  }
  return loaded
}

interface CannotImportLine {
  target: string
  reason: string
}

/** Parse the `Cannot import <path/module> ...: <reason>` variants. */
function parseCannotImport(text: string): CannotImportLine | null {
  const withModule = text.match(/^Cannot import\s+(.+?)\s+module for custom nodes:?\s*(.*)$/i)
  if (withModule) return { target: withModule[1], reason: withModule[2].trim() }
  const withShortModule = text.match(/^Cannot import\s+(.+?)\s+module:?\s*(.*)$/i)
  if (withShortModule) return { target: withShortModule[1], reason: withShortModule[2].trim() }
  const plain = text.match(/^Cannot import\s+(.+):\s*(.*)$/i)
  if (plain) return { target: plain[1], reason: plain[2].trim() }
  return null
}

/** Parse recent instance-log lines for custom-node import failures. */
export function parseStartupIssues(
  instanceId: string,
  messages: string[],
  scannedAt = Date.now()
): InstanceStartupIssues {
  const loadedPacks = collectLoadedPacks(messages)
  const order: string[] = []
  const byPack = new Map<string, InstanceStartupIssue>()
  let lastPack: string | null = null
  /**
   * A bare `No module named` is only a failure when a traceback/IMPORT FAILED
   * line opened a failure context *for the current pack*. Manager probes print
   * the same words for optional accelerators on platforms that do not have
   * them, and a previous pack's traceback must not leak into the next pack.
   */
  let failureContext = false

  const ensure = (pack: string, summary?: string): InstanceStartupIssue => {
    let rec = byPack.get(pack)
    if (!rec) {
      rec = { pack, summary: summary || 'Import failed', missingModules: [] }
      byPack.set(pack, rec)
      order.push(pack)
    } else if (summary) {
      rec.summary = summary
    }
    return rec
  }

  const markOptional = (rec: InstanceStartupIssue, module: string): void => {
    rec.optionalModules = [...new Set([...(rec.optionalModules || []), module])]
  }

  /**
   * Optional classification is intentionally strict: known platform-optional
   * accelerators always qualify, while wording hints only qualify when the
   * pack is proven loaded by the import-times block. A failed pack's only
   * missing module must never disappear as "optional".
   */
  const isOptionalModule = (module: string, pack: string, line: string): boolean => {
    if (OPTIONAL_MODULES.has(module)) return true
    return OPTIONAL_NODE_HINT.test(line) && loadedPacks.has(pack)
  }

  const addMissingModule = (rec: InstanceStartupIssue, module: string): void => {
    if (!rec.missingModules.includes(module)) rec.missingModules.push(module)
  }

  for (const raw of messages) {
    const text = normalizeLogLine(raw)
    if (!text) continue

    // A new Import-times/prestartup section is a fresh attribution boundary.
    if (/^(Import|Prestartup) times for custom nodes:/i.test(text)) {
      lastPack = null
      failureContext = false
      continue
    }

    // "Trying to load custom node <path>" opens a fresh pack context. Resetting
    // failureContext here is what stops pack A's traceback from being credited
    // to the optional warning that pack B prints next.
    const trying = text.match(/Trying to load custom node\s+(.+)$/i)
    if (trying) {
      lastPack = packFromCustomNodesPath(trying[1]) || lastPack
      failureContext = false
      continue
    }

    // Any traceback file path mentioning a custom-node pack anchors attribution.
    const pathPack = packFromCustomNodesPath(text)
    if (pathPack) {
      lastPack = pathPack
      // A custom_nodes path in a line that also looks like a traceback/file
      // reference is enough to attribute following errors.
      if (/traceback|file\s+"/i.test(text) || /\.py["':,]/i.test(text)) failureContext = true
    }

    const failed = text.match(/\((IMPORT|PRESTARTUP) FAILED\):\s*(.+?)\s*$/i)
    if (failed) {
      const pack: string = packFromCustomNodesPath(failed[2]) || lastPack || 'unknown'
      // No summary here — keep a richer reason if a `Cannot import …` line
      // already supplied one (the IMPORT FAILED line often comes after it).
      ensure(pack)
      lastPack = pack
      failureContext = true
      continue
    }

    const cannot = parseCannotImport(text)
    if (cannot) {
      const pack: string = packFromCustomNodesPath(cannot.target) || lastPack || 'unknown'
      const reason = cannot.reason || 'Import failed'
      const rec = ensure(pack, reason)
      lastPack = pack
      failureContext = true
      // `Cannot import ...: No module named 'x'` must keep the module name so
      // the UI can offer a dependency install action.
      const missingFromReason = cannot.reason.match(NO_MODULE_RE)
      if (missingFromReason) {
        const module = missingFromReason[1]
        if (isOptionalModule(module, pack, text)) markOptional(rec, module)
        else addMissingModule(rec, module)
      }
      continue
    }

    if (/Nodes have been temporarily disabled due to the error/i.test(text)) {
      ensure(lastPack || 'unknown', 'Dependency install or init failed at runtime')
      failureContext = true
      continue
    }

    const missing = text.match(NO_MODULE_RE)
    if (missing && lastPack) {
      const module = missing[1]
      // `OPTIONAL_MODULES` covers accelerators that cannot exist on this
      // platform even when the pack itself failed for another reason.
      // Other hints require the pack to be independently known loaded.
      if (isOptionalModule(module, lastPack, text)) {
        // No summary: if the pack also has a real failure, the existing
        // "Missing dependency" summary must win over this optional note.
        markOptional(ensure(lastPack), module)
      } else if (failureContext) {
        const rec = ensure(lastPack, 'Missing dependency')
        addMissingModule(rec, module)
      }
    }
  }

  // Final cross-check: ComfyUI's import-times block wins over traceback
  // heuristics. A listed pack is loaded, so a missing module attributed to it
  // can only be an optional feature.
  for (const issue of byPack.values()) {
    if (!loadedPacks.has(issue.pack) || !issue.missingModules.length) continue
    for (const module of issue.missingModules) markOptional(issue, module)
    issue.missingModules = []
    if (issue.summary === 'Missing dependency') issue.summary = 'Optional feature unavailable'
  }

  const issues = order
    .map((p) => byPack.get(p) as InstanceStartupIssue)
    // 0.2.0: a pack whose only missing imports are platform/accelerator
    // optional (`torch_npu` on non-Ascend, `OpenGL_accelerate`) is healthy.
    // Drop it instead of showing "节点加载失败" forever.
    .filter((issue) => !(issue.missingModules.length === 0 && issue.optionalModules?.length))
  return { instanceId, hasIssues: issues.length > 0, issues, scannedAt }
}
