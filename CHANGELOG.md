# Changelog

## 0.2.7 — 2026-12-27

> ComfyUI 0.50 alignment plus data-boundary hardening.
> **No data migration:** `schemaVersion` remains 2; 0.2.6 data loads as-is.

### Added

- ComfyUI 0.50 launch profile fields: `--max-concurrent-workflows N` (integer >=
  1, 0.48+) and the optional second `--cache-ram` inactive threshold; the
  static catalog now carries per-flag `since` versions.
- Comfy Kitchen (INT8 attention) in the instance-detail Attention card: package
  status, `--use-ck-attention` launch switch, and an in-venv self-test that
  verifies `comfy_kitchen.int8_attention_is_available()` and runs a small INT8
  attention kernel. Spark attention is documented as a workflow node (Model
  Sparse Attention), not a launch flag.
- `InstanceCapabilities.bootId` from `/api/features.server_boot_id` (0.47+);
  a changed boot id invalidates cached `/api/object_info` node definitions and
  last-online version facts.
- 3D Gaussian splat output classification (`.spz`, `.splat`, `.ksplat`) and
  `.pt2`/`.sft` model extensions (with `.pt2`/`.sft` accepted by download
  policy).
- Manager 4.7 install/upgrade pin (matching ComfyUI 0.50's
  `manager_requirements.txt`), plus correct pre-4.4 version warnings.
- New regression tests for every security/behaviour change, including malicious
  backup manifests, zip staging canaries, corrupt `.part` resumes, signal exits,
  multi-instance updater metadata, and symlinked capabilities.

### Changed

- All ComfyUI REST clients use the `/api` prefix (v0.50 deprecates unprefixed
  routes); `/ws` and static pages remain unprefixed. Monitor WS feature
  negotiation also advertises `supports_progress_text_metadata`.
- Launch-argument validation/warnings understand `--flag=value` forms, integer
  rules (`--max-concurrent-workflows`, `--cache-lru`, etc.), and per-flag
  version gates.
- Update metadata (journal, archive TOFU pins, provenance marker) is isolated
  per instance instead of sharing the parent directory; stable update flows no
  longer leave git detached HEAD breaking a later nightly check/update.
- Rollback restores the pre-update provenance marker (version/channel/date),
  and journal rollback restores the pre-update node snapshot when available.
- Instance detail Attention toggles synchronize the profile draft, and stale
  async responses are ignored across instance switches; terminal update/repair
  events clear `updating`/`repairing` flags and stale batch/log events are
  filtered by batch/run id.
- Documentation and i18n updated for ComfyUI 0.50 / Manager 4.7; missing doctor
  check/suggestion keys were added and English security copy now matches the
  “ComfyPilot install policy” semantics.

### Fixed

- `pythonMigration` no longer deletes the original venv when archiving the old
  venv fails; abort/rollback only cleans the newly-created venv. Env marker
  rewrites preserve existing ComfyUI provenance fields, and a busy env lock no
  longer leaves repair permanently stuck.
- Backup restore hardens `pythonPath` (rejecting bare commands, pseudo
  interpreter paths and control characters), validates restored model records
  against trusted local model roots + extensions, drops backup-supplied API
  keys, and no longer trusts backup-provided `modelScanRoots` as model roots.
- Model delete/move/batch-rename revalidate DB paths against trusted model
  roots and refuse symlink escapes; `assertSafeDestDir` resolves the nearest
  existing ancestor.
- `safeUnzip` extracts to a fresh staging directory, validates before moving
  into the destination, never deletes pre-existing caller files on failure,
  caps entry count/size, and rejects POSIX symlink/special-file entries from
  the central directory on every platform. Windows extraction calls the .NET
  `ZipFile.ExtractToDirectory` API with `ErrorActionPreference=Stop` so a
  cmdlet failure cannot silently succeed with an empty staging directory.
  `zipWrite` fixes name collisions/control names, partial writes and temp
  naming.
- Model downloads: HTTP 416 promotes a `.part` only with a matching SHA-256 or
  known total size; truncated/windowed 206 responses restart cleanly; recursive
  retries keep the live AbortController; write-stream errors are handled;
  unknown-length completions no longer claim length verification.
- Updater: torch reinstall no longer has `pipIndex` override the selected torch
  index; `UpdateAbortedNoTreeChange` only skips rollback when the tree is truly
  unchanged; zip nightly checks handle semantic-version provenance; stable git
  updates can switch back to nightly; archive temp files/pins are cleaned
  atomically.
- App self-update trust checks are fail-closed (missing/invalid files arrays,
  non-HTTPS or untrusted hosts are rejected, including manual-check fallback).
- Path capabilities reject existing/dangling symlink write targets and
  symlinked parents; instance-scoped grants require a matching instance id.
- IPC: `instance.patch` cannot change path fields or validate with a spoofed
  path; `env.probe` validates venv/interpreter approval; imported settings
  cannot set an unapproved aria2 path; proxy passwords reject control chars.
- Process liveness now treats signal-killed children (`signalCode` set,
  `exitCode: null`) as exited across lifecycle/health/selfcheck/process-tree,
  and early start failures settle `waitReady` waiters.
- Attention self-test distinguishes installed-but-failing imports, includes
  Comfy Kitchen, and sanitizes fallback errors; env probe no longer truncates
  package lists at 200/300 entries.
- `pipVersion` marker evaluation fixes `python_version` (`3.13`, not `3.13.18`)
  and `and`/`or` precedence.
- Startup issues parser handles prefixed/ANSI Import-times lines, continues
  past failed packs, preserves `Cannot import ...: No module named 'x'`, and
  filters only genuinely optional modules.
- Workflow conversion preserves PrimitiveNode values, supports object
  `widgets_values`, distinguishes muted vs bypass, rejects empty `nodes:[]`
  and unsupported subgraph definitions explicitly; workflow remove is confined
  to library/instance workflow roots, rename handles case-only renames, export
  README strips local source paths, and PNG graph selection is consistent.
- Node-pack install gate: Registry/Manager sources can no longer smuggle an
  arbitrary repository/url from the renderer; status lookups fail closed where
  policy requires. Install failures clean up unregistered directories and
  uninstall reports failure instead of deleting the DB row silently.
- Dependencies: bumped `ws` to 8.23.4, `vue-i18n` to 11.6.0 and `vite` to 8.4.6
  for published high/critical advisories; the production high-severity npm
  audit check passes (the remaining semver moderate advisory is in
  electron-updater's pinned `~7.7.3` range).

## 0.2.6 — 2026-11-22

> Attention accelerators become a first-class, testable feature.
> **No data migration:** `schemaVersion` remains 2; 0.2.5 data loads as-is.

### Added

- Instance-detail **Attention acceleration** card: SageAttention and xFormers
  status, installed version, compatibility, install/upgrade, self-test and
  launch-profile switches in one place.
- Fixed-script attention self-test (`instance.attentionSelfTest`) runs in the
  instance venv, reports Python/torch/CUDA/GPU architecture, imports both
  optional packages and runs a small CUDA attention kernel. A non-zero exit
  still returns parsed output; failures are never silently marked as usable.
- SageAttention launch switch writes `--use-sage-attention`; xFormers switch
  writes/removes `--disable-xformers`. Both prompt for an instance restart.
- `xformers` curated pip recipe (Windows/Linux, torch >= 2.10).

### Changed

- SageAttention recipe upgraded from the post4 wheel to
  `2.2.0+cu130torch2.10.0andhigher.post6` (SHA-256 pinned), matching the
  current torch 2.10+ / cu130 runtime and the KJNodes 2.2 API requirement.
- Issue Center maps an outdated execution dependency to an actionable issue
  and uses “install/fix dependency” instead of “install missing module”.

### Fixed

- KJNodes `sageattention is not new enough version or could not determine CUDA
architecture` is now classified as an **outdated dependency**, not a missing
  module. The failure card offers the upgrade recipe instead of a plain
  `pip install sageattention` (which still resolves to 1.0.6 on PyPI).
- The old error text no longer sends users down the “missing module” path when
  SageAttention is installed but too old.

## 0.2.5 — 2026-11-20

> Runtime truth, stuck-instance rescue, and upstream alignment.
> **No data migration:** `schemaVersion` remains 2 and 0.2.4 data loads as-is.

### Added

- Evidence-based instance health (`healthy / busy / suspect / unresponsive / crashed / stopped`),
  health badges, `logs/health.log`, `instanceHealth` events and diagnostics evidence.
- Lock-screen rescue commands: `--rescue`, `--safe-rescue`, `--stop`, `--start`, `--status`,
  plus a generated rescue `.bat`.
- Safe mode: a one-run `--disable-all-custom-nodes` flag with a banner and exit action.
- Optional automatic recovery (off by default, managed local instances only, attempts capped).
- Effective launch resolution from the final argv: last `--port` / `--listen` / directory flags win,
  including comma-separated listen lists and Windows paths.
- ComfyUI-Manager 4.4 facts: `user/__manager/config.ini`, pip/git detection, security/network mode,
  snapshots, legacy backup, atomic backed-up writes.
- Stable/nightly update channels; stable uses GitHub release tag archives; updates verify by a real
  `--quick-test-for-ci --cpu` startup self-check and roll back the source on failure.
- Node version rollback v1: exact git checkout, best-effort registry reinstall, local-pack warnings.
- CUDA 13 (`cu130`) default, `cu126` compatibility, ROCm 7.2 (Linux), ROCm 10.0 (Windows), XPU/MPS/CPU.
- `PathCapability` grants, model download extension/target policy, ComfyUI fingerprint before spawn,
  backup field whitelist and restore mutex, symlink-root refusal, realpath output containment.
- Civitai filename resolution (Content-Disposition → API files → safe extension) and metadata;
  `.part` downloads; queue-aware batch deadlines; scoped backup restore; ghost output pruning.
- Doctor now reports Manager version/source, real `config.ini`, security/network mode, legacy
  backup and ComfyPilot-vs-Manager policy mismatches; the instance card offers an explicit,
  confirmed pip install of Manager 4.4.2 that reuses the mirror/proxy pipeline.
- The last selected local target is persisted (`activeInstance`), so a restart no longer redirects
  destructive work to the first registered instance.

### Changed

- New instances default to `stable`; existing master-tracking instances stay `nightly` with a prompt.
- `ComfyPilot install policy` is no longer labelled as Manager's `security_level`.
- Python wording: 3.13 remains the validated default, 3.12 is the official fallback, 3.14 has
  custom-node compatibility risk but no longer claims “no torch wheels”.
- Release gate now builds, runs Linux xvfb E2E, starts the packaged `--dir` Windows app, and checks
  the real `app.asar`. Windows CI also enforces coverage.

### Fixed

- Installer run isolation, abortable/checksum-pinned ComfyUI zip, venv archive-before-recreate,
  truthful Python version reporting, env lock coverage, spawn-after-stop orphans, owned adoption.
- Reinstalling over an existing 3.12/3.14/broken venv archives it first instead of failing at the
  version check or overwriting the old environment.
- Port-conflict save no longer drops `pythonVersion` / `migrationState` / `migrationError`
  (`instance.patch` / `instance.setPort`), and a whole-record save preserves fields the caller
  did not know about.
- Manager v4 list schema (`{custom_nodes:[...]}`), v4-first merge, ETag/cache/offline fallback.
- TaskCenter reports an interrupted batch as `interrupted`, not `done`; a failed list read renders
  an error with retry instead of an empty state (Instances/Batch/IssueCenter).
- A migration-state IPC read failure is a dismissible warning, not a shell-wide migration block.
- Node version rollback creates a `pre-restore-*` snapshot before changing any pack.
- Hard-coded `config.port` and `<instance>/models|custom_nodes|user` assumptions across asset paths.
- IPC sender-frame fail-closed, dev URL exact origin, high-risk zod object schemas.
- Interpreter/venv approval rejects parent-directory hops instead of matching a
  venv-looking suffix after `..`.
- JSONC now tolerates a UTF-8 BOM (Windows editors) instead of renaming valid data `.bad-*`, and the
  v2 envelope version is authoritative even when a legacy object carries `schemaVersion`.
- Backup restore contains `pythonPath` to interpreter-shaped paths inside the restored instance (or
  a system Python), and rejects hostname `listen` / free-text `--listen` overrides.
- Backup workflow restore only writes `.json`/`.jsonc` documents; an executable dropped via
  `workflow-files` can no longer be referenced by a restored `pythonPath`.
- Batch deadlines follow `/queue`: unrelated history entries no longer cause a 50-second false
  timeout, and a transient queue-probe failure is "unknown", not proof of loss.
- Adopted external instances report `healthy` from the live server instead of a grey `stopped`.
- Node updates refuse a git pack with tracked local changes before any `pull`/`reset --hard`.
- Explicit pip actions (`installSpec` / specs / recipes / requirements) now honor `networkMode=offline`
  and `allowPipInstall`, closing the bypass around the node-pack gate.
- Stable-tag ComfyUI archives are SHA-256 continuity-pinned after the first verified update; a
  changed archive for the same tag is refused. Nightly stays on the mutable master archive.
