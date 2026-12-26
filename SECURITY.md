# Security Policy

## Supported versions

| Version         | Supported                                |
| --------------- | ---------------------------------------- |
| 0.2.7           | ✅                                       |
| 0.2.6           | ✅ (security fixes in 0.2.7 recommended) |
| 0.2.5 and older | ❌ (upgrade recommended)                 |

## Threat model

ComfyPilot treats the Electron **renderer as untrusted**. A compromised renderer, a malicious
workflow/backup, or a renderer bug must not be able to turn IPC into arbitrary code execution or
filesystem access.

Controls added in 0.2.5:

- **Path capabilities** issued by the main process (picker/discovery/installer) replace global
  path allow-lists. Grants carry a scope and expiry.
- **Instance launch closure**: new instance paths need the picker or discovery; interpreters must be
  a picked/system Python or a venv/embedded python-shaped path; launch profile directories,
  `listen`, `port` and path-valued `extraArgs` are validated; `main.py` + a ComfyUI fingerprint are
  required before spawn.
- **Downloads**: only model extensions, only known model roots/picked targets, `wx`/explicit
  overwrite semantics, optional SHA256, `.part` until verified.
- **Backups**: field whitelist, credential stripping, restore mutex, realpath workflow targets,
  scoped section validation.
- **Filesystem**: output delete/thumb and export-script roots use realpath + symlink refusal;
  shell-open blocks executable extensions and magic bytes.
- **IPC**: sender frame fail-closed, exact dev origin/path comparison (no userinfo/prefix tricks),
  zod object schemas for high-risk channels.
- **Secrets**: OS keychain when available; Linux `basic_text` is reported as plaintext, and
  settings/remote files are written `0600` on POSIX.
- **Updates**: ComfyUI archive downloads require HTTPS. Stable tag archives are SHA-256
  continuity-pinned after the first verified download (a changed archive for the same tag is refused);
  nightly/master archives follow a mutable branch and are not content-pinned. App updates require a
  trusted GitHub publisher and no longer auto-install on quit.

Controls hardened in 0.2.7:

- **Backup restore is untrusted input**: restored `pythonPath` must be an anchored
  interpreter-shaped path (bare commands and pseudo paths are cleared), backup
  model records are validated against trusted local model roots and extensions,
  backup-provided `modelScanRoots` cannot whitelist themselves, and API keys are
  never imported from a backup.
- **Model operations**: delete/move/batch-rename revalidate the record path
  against trusted model roots, allowed extensions, realpath containment and
  symlink refusal; `assertSafeDestDir` resolves the nearest existing ancestor.
- **Zip extraction**: `safeUnzip` extracts into a fresh staging directory and
  validates before moving into the destination; failures remove only staging,
  never pre-existing caller files; entry-count limits and symlink checks apply.
- **Downloads**: HTTP 416 only promotes a `.part` with a matching SHA-256 or
  known total size; truncated/windowed 206 responses restart cleanly; recursive
  retries keep the current AbortController; write-stream errors are handled.
- **Update chain**: per-instance update journal/pins/provenance, pre-update
  metadata restored on rollback, stable↔nightly git reattachment, torch index
  not overridden by the package mirror, and fail-closed electron-updater trust
  checks (including manual fallback results).
- **Environment migration**: failed archiving of an old venv never deletes the
  original; environment markers are merged atomically instead of rewriting away
  ComfyUI provenance fields.
- **Path capabilities & IPC**: write capabilities reject existing/dangling
  symlinks and symlinked parents; instance-scoped grants require a matching
  instance id; `env.probe` validates venv/interpreter approval; `instance.patch`
  cannot change path fields or use a spoofed path for validation; imported
  settings cannot grant an unapproved aria2 executable.
- **Node pack install gate**: Registry/Manager installs cannot smuggle an
  arbitrary repository/url through renderer-supplied source fields.
- **ComfyUI 0.50**: REST calls use the `/api` prefix (deprecated unprefixed
  routes are avoided); `/features.server_boot_id` invalidates cached node
  definitions after a server restart.

## Reporting a vulnerability

Please open a private security advisory on GitHub
(<https://github.com/ThzxxArt/ComfyPilot/security/advisories/new>) instead of a public issue.
Include the version, platform, reproduction steps, and impact. You can expect an initial response
within 7 days.

## Out of scope

- A malicious local user with the same OS account (they can already run `taskkill`, edit files, or
  launch arbitrary programs).
- Unsigned installer SmartScreen warnings.
- TLS instances with self-signed certificates: 0.2.5 warns that probes do not support them.
