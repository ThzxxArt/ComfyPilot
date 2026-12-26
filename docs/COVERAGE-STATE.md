# 0.2.7 Coverage State

## Status

Coverage and repository gates for the 0.2.7 working tree are complete; v0.2.7
has been released from this tree.

Latest full `npm run test:coverage` result (2026-12-27):

- Statements: **91.19%** (26084 / 28604)
- Branches: **85.20%** (17741 / 20821)
- Functions: **88.32%** (5138 / 5817)
- Lines: **92.57%** (23059 / 24908)

- Test run: **210 files / 2727 cases passed**.
- Global thresholds: all four metrics are >= 85%.
- Per-file ratchet: OK — 187 files compared; 6 new source/test-covered files
  accepted at the >= 30% lines new-file floor.
- `npm run test:behavior`: 97.3% (target >= 90%).
- `typecheck`, `typecheck:test`, `lint:check`, `format:check`, version, i18n,
  hardcoded-Chinese, CSP and test-polarity checks pass.
- Production build, `check-asar`, and the Electron smoke E2E pass.
- No `istanbul ignore`, no excluded `.vue` files, no threshold/baseline
  reductions, no `coverage:accept`, no skipped/deleted tests.

## 0.2.7 feature and hardening state

- **Upstream alignment:** launch profile supports `--max-concurrent-workflows`,
  two-value `--cache-ram`, `--flag=value` validation/warnings and per-flag
  `since`; all ComfyUI REST clients use `/api`; `/features.server_boot_id`
  invalidates cached node definitions; Manager install pin is 4.7; 3D splat
  formats and `.pt2`/`.sft` model extensions are classified.
- **Attention card:** Comfy Kitchen (INT8 attention) status/toggle/self-test;
  self-test distinguishes installed-but-failing imports; env probe no longer
  truncates package lists.
- **Environment/update safety:** archive failure never deletes the original
  venv; env marker merge-write preserves provenance; updater metadata is
  per-instance, stable→nightly git switching works, rollback restores env
  metadata and node versions, torch index is not overridden by pipIndex;
  app-update trust checks are fail-closed.
- **Boundary hardening:** backup restore validates pythonPath/model roots and
  strips backup credentials; model remove/move/rename re-validate paths;
  `safeUnzip` stages and never deletes caller contents on failure; download
  416/206 integrity handling and recursive controller fixes; PathCapability
  symlink/instance-scope fixes; IPC env.probe / instance.patch / settings import
  validation; node-pack install policy fail-closed.
- **Instance/workflow truth:** signal-exit liveness; startup log parser 0.50
  variants; PrimitiveNode/object widgets/muted-bypass/subgraph rejection;
  workflow library containment and metadata fixes; signal/manager/update UI
  state consistency.
- **UI:** attention switches sync profileDraft; stale async results discarded;
  terminal progress clears updating/repairing; stale batch/log events filtered.
- **Docs/i18n:** README, CHANGELOG, SECURITY, TESTING, PLAN-0.2.7 updated;
  Manager 4.7 / Comfy Kitchen / doctor dynamic keys in both locales.

## Verification reached locally

- Local WSL unit/integration suite, coverage+ratchet, behavior ratio, lint,
  format, typecheck x2, i18n/hardcoded/CSP/polarity gates.
- Windows packaging via WSL→Windows electron-builder; packaged
  `--e2e-smoke`, real `app.asar` check, latest.yml/version consistency,
  SHA256SUMS.
- Direct Windows venv run of the fixed attention self-test: SageAttention
  post6 and Comfy Kitchen 0.2.45 INT8 attention pass on RTX 4070 Ti SUPER;
  xformers is not installed there.

## Remaining external verification (UNVERIFIED)

These are release-environment checks, not repository gates. They were **not
executed** in this workspace and must not be reported as passing:

- Full UI walkthrough of the Attention acceleration card on a real Windows
  desktop (Comfy Kitchen row/toggle/self-test, install progress, restart
  prompts, profile draft sync).
- xFormers install and GPU self-test on Windows.
- App-level `instance.attentionSelfTest` against a live running ComfyUI
  instance (the fixed script itself was run directly in the venv).
- `--max-concurrent-workflows` multi-concurrency end-to-end in a real ComfyUI
  0.50 instance / monitor / batch view.
- Update chain stable↔nightly switching, crash journal recovery and node
  version rollback on real git/zip instances.
- Backup restore / malicious backup rejection / zip boundary / 416/206
  download acceptance on a real Windows desktop.
- Windows NSIS install/uninstall, tray, launch-on-boot, lock-screen behavior.
- Code signing and SmartScreen reputation.
- macOS / Linux packages and real-device validation.

## Notes for future work

- New files were accepted by the ratchet's new-file floor; future changes
  should raise their floors rather than lowering existing ones.
- Keep the fixed self-test script free of renderer input and verify new
  attention backends with import + kernel checks.
- `docs/PLAN-0.2.7.md` records the full scope and explicitly excludes
  subgraph expansion, full slow-path Windows UI E2E and signed builds.
