# Repository Audit and Stabilization Plan

> **Historical plan, superseded.** This records an earlier audit and its dual-release validation scope. It is retained as a project record, not current release guidance. The current release policy is portable-folder only; do not use the historical dual-target task below as authorization to build MSI or NSIS installers.

## Objective

Audit the Vue 3 / TypeScript / Vite frontend, Tauri 2 / Rust backend, and Python bridge for confirmed bugs, security risks, and release blockers. Fix only verified issues with focused regression coverage, validate both frontend and Windows desktop release paths, and leave the repository on `master` synchronized with `origin/master`. Per the user's direction, defer npm advisory/dependency triage for now and proceed with build cleanup and local/GitHub sync; this does not mean the security audit passed or advisories were fixed.

## Guardrails

- Begin from a clean `master`; verify the branch and working tree before any changes. Fetch and fast-forward from `origin/master` only. Do not switch branches, rebase, reset, or overwrite user work.
- Preserve project invariants in `AGENTS.md`, especially Windows Credential Manager-only secrets, provider contracts, the manual Colab notebook handoff, and app data compatibility.
- Make no speculative refactors or dependency changes. Add no dependencies without explaining the need and obtaining approval.
- Do not print, log, persist, or commit secrets. Use test fixtures and redacted diagnostics.
- Keep every finding evidence-based. A suspicion is not a confirmed defect until reproduced or traced to a concrete unsafe path.
- Do not push, publish, or change shared GitHub state without explicit user approval. Prepare a reviewed commit only if asked; otherwise report the local result.
- Cleanup is limited to artifacts created by this audit. Inventory and verify each exact target before removal. Never recursively remove existing outputs, caches, binaries, or user data.

## Work Plan

| ID | Task and goal | depends_on | Owned files | Acceptance and commands |
|---|---|---|---|---|
| T1 | Establish baseline and sync: confirm `master`, clean tree, remote, and current commit; fast-forward to `origin/master` without changing branches. | - | None | `git status --short --branch`, `git branch --show-current`, `git fetch origin`, `git pull --ff-only origin master`. Accept only if clean and branch remains `master`; stop for user resolution if local divergence or changes exist. |
| T2 | Record audit baseline and available scripts; identify release workflows, tests, configuration boundaries, and untracked/generated files. | T1 | `PLAN.md` (this plan only) | Inspect `AGENTS.md`, `package.json`, `src-tauri/Cargo.toml`, workflow/config files, test layout, and `git status`. Confirm scripts rather than assuming them. |
| T3 | Static/type and lint scan: inspect typing, static analysis, formatting/lint findings, documentation/configuration, and secret handling. Record unavailable tools instead of assuming them. | `depends_on: []` | None | Inspect scripts and available toolchains. Report evidence with file/line. No edits during scan. |
| T4 | Functional-logic scan: trace frontend/provider state and request/response flows, async races, persistence, Rust command behavior, and Python bridge contracts/concurrency. | `depends_on: []` | None | Identify concrete functional defects and minimal reproductions. Do not call live providers. No edits during scan. |
| T5 | UI/rendering scan: inspect Vue component behavior, accessibility, loading/error/empty states, responsive/layout behavior, and visual regressions using the app and available tests. | `depends_on: []` | None | Record reproducible UI defects with component/file references and screenshots or test evidence where practical. No edits during scan. |
| T6 | Existing tests/build scan: run the repository's existing test and build commands before fixes; inspect coverage gaps and release workflows/configuration. | `depends_on: []` | None | Capture exact commands, statuses, and baseline failures. Mark unsupported gates unavailable, never as successful. No edits during scan. |
| T7 | Triage findings from all four scans; create and maintain the required bug inventory in `BUGS.md`, and update this plan with confirmed scope and status. Reproduce and rank issues; reject duplicates and unsupported concerns. | T3, T4, T5, T6 | `BUGS.md`, `PLAN.md` | Each retained issue has evidence, impact, reproduction/proof, root-cause hypothesis, severity, owner, and status. User approval is required before scope-expanding or compatibility-breaking changes. |
| T8 | Implement the smallest safe fixes for approved confirmed issues, adding regression tests per fix. Keep independent fixes isolated and preserve existing behavior/contracts. | T7 | Only files directly implicated by approved findings and their tests | Each fix maps to an inventory ID; regression test fails before and passes after where practical; inspect `git diff --check` and full diff. |
| T9 | Run bounded regression waves using the exact order below. Repeat only under the bounded retry policy; do not advance while a confirmed defect remains unresolved. | T8 | None | Record every command and result. Unsupported gates are marked unavailable, never passed by assumption. |
| T10 | Validate the portable Windows release path, with isolated temporary/build destinations and no credential-bearing environment output. | T9 | None | Inspect actual release workflows/scripts first. MSI and NSIS bundling is disabled in `src-tauri/tauri.conf.json`; only the portable folder release is supported. Execute the documented portable build only when prerequisites are available; record exact commands, artifacts, and results. Verify outputs and metadata without launching provider requests. |
| T11 | Final review and safe cleanup: inspect diff/status, ensure only intended source/tests and plan/bug inventory are changed, remove only audit-created temporary artifacts after verifying exact paths, and confirm both release outputs. | T10 | None | `git diff --check`, `git diff --stat`, `git status --short --branch`; rerun affected tests if cleanup or final edits changed inputs. Do not delete existing build outputs or user data. |
| T12 | Report verified findings, fixes, test/build/security outcomes, limitations, and next actions. Leave branch on `master`; synchronize only via permitted fast-forward. | T11 | None | State exact evidence and commands. No GitHub push or other publication unless the user explicitly approves it. |
| T15 | Fix B1 cancellation state mutation with a focused deferred-callback regression test; ensure stale async callbacks cannot update state after the run is cancelled. | `depends_on: [T7]` | `src/stores/generatorStore.ts` and its regression spec | Test cancellation during an awaited callback, then resolve it and assert no post-cancel mutation. Run focused test before the full suite. |
| T16 | Fix B2 seed-zero handling consistently across frontend and Python bridge, with regression tests proving numeric zero is preserved. | `depends_on: [T7]` | `src/stores/generatorStore.ts`, `colabimageapi/pepper0_colab_api.py`, corresponding frontend/Python test files | Cover zero, positive seed, and missing seed distinctly. Do not change random/default seed semantics. Retired 2026-12-04: the Colab bridge was removed with the desktop-controlled Colab path, so this bridge task no longer applies and no bridge fix is claimed. |
| T17 | Fix B3 compatible API support for `n` and `url` request fields, with mocked contract tests. | `depends_on: [T7]` | `colabimageapi/pepper0_colab_api.py` and corresponding Python API test file | Verify accepted inputs and correct backend behavior without making live provider calls. Preserve other API compatibility. Retired 2026-12-04: the Colab bridge was removed with the desktop-controlled Colab path, so this bridge task no longer applies and no bridge fix is claimed. |
| T18 | Fix B4-B6 accessibility defects: accessible names for controls, keyboard-operable browse cards, and measured text contrast. Add focused UI/accessibility checks. | `depends_on: [T7]` | `src/components/ControlPanel.vue`, `src/components/BrowseImagesView.vue`, `src/App.vue`, `src/style.css`, corresponding UI specs | Verify accessible names, keyboard activation, and contrast after the changes. Keep visual behavior consistent aside from necessary contrast correction. |
| T19 | Fix confirmed B7 Rust reader error handling with a bounded injected-`BufRead` regression test for persistent and transient errors; prevent repeated polling and lost progress. | `depends_on: [T7]` | `src-tauri/src/lib.rs` and Rust regression test | Test persistent `Err` termination/error propagation and transient `Err` preservation of previously parsed progress. Record test status in `BUGS.md`; do not leave the confirmed defect unresolved before advancing. |

## Regression Wave Order and Stop Rules

Run each wave in this exact order: **build → typecheck → lint → tests → security**. Repeat at most 5 waves total. A wave may be repeated up to 3 times only when a fix attempt has a concrete, documented next action; this repeat cap does not permit exceeding 5 total waves. Do not move to the next gate or wave while a confirmed issue remains unresolved. If a gate is unsupported or not configured, record it as **unavailable** with the reason and continue only if no confirmed issue is outstanding. Do not report unsupported checks as passing.

- Build: `npm run build`; also validate documented release builds in T10.
- Typecheck: `npx vue-tsc -b` (also included in the current build script, but record this gate separately).
- Lint: run the configured lint script/tool only if present. The current `package.json` has no lint script; mark unavailable unless another existing repository-configured lint command is found.
- Tests: `npm test -- --run`; include focused regression tests before the full suite.
- Security: perform bounded source/config review and any existing configured security check. The current `package.json` has no security script; mark a scanner gate unavailable unless one is configured elsewhere.

## Bug Inventory

Create `BUGS.md` during T7. Keep one row per distinct, evidence-backed issue and use exactly these inventory columns. The row below is a format example with placeholder values; it is not a tracked issue and must be replaced by real rows:

| ID | Category | Severity | File:Line | Description | Reproduction | Root cause hypothesis | Assigned Subagent | Status |
|---|---|---|---|---|---|---|---|
| B-001 | _example category_ | _example severity_ | _example file:line_ | _example description_ | _example reproduction_ | _example hypothesis_ | _example owner_ | _example status_ |

Severity: Critical (exploitable or data-loss blocker), High (major feature/security failure), Medium (bounded user-visible defect), Low (minor defect). Do not assign severity to unverified hypotheses.

## Current Audit Status

- B1-B7 fixes and focused regressions passed: cancellation 1 test, Python 13 tests, UI 11 tests, and Rust reader 2 tests.
- Regression wave: production build passed; root and app typechecks passed; frontend tests and Rust tests passed. The authoritative current counts and exact gate results are recorded in the Release verification section of [docs/ui-redesign-plan.md](docs/ui-redesign-plan.md); do not restate stale numbers here.
- Lint is unavailable because no lint configuration/script is present.
- Security gate: `npm audit` reported 13 vulnerabilities (4 moderate, 9 high); `npm audit --omit=dev` reported 5 high reports involving `vue/server-renderer`, `nanoid`, `postcss`, and `source-map-js`. These reports do not establish application exploitability. B8 remains deferred in `BUGS.md` at the user's direction. Security status is not passed, and no advisory remediation or dependency changes are implied.
- Proceed with the requested build cleanup and local/GitHub sync work without treating the deferred security gate as passed. Revisit B8 advisory/dependency triage separately; any `npm audit fix` or other dependency/lockfile/config changes still require explicit user approval.

## Completion Criteria

- All four scans are separately completed and jointly triaged.
- Every retained finding is either fixed with a regression test or explicitly listed as deferred with rationale and risk.
- Frontend tests/build, Rust checks, bounded security review, and the portable Windows release path have exact recorded results; unavailable checks are clearly marked.
- Diff contains no unrelated changes, secrets, or unsafe cleanup.
- Repository remains on `master`, and no remote push occurs without explicit approval.
