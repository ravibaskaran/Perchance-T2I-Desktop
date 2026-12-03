# UI redesign implementation plan

**Later independent audit:** See [the 2026-12-03 audit](ui-redesign-audit-2026-12-03.md) for subsequent fixes, current checks and open findings. Counts and verification statements below describe the earlier implementation session, not the later audit.

**Status: implemented.** Slices 0 to 7 are shipped; the remaining open items are native and live verification, listed in the acceptance matrix and in [Verification status](#verification-status). Use [DESIGN.md](../DESIGN.md) for the visual contract and [architecture](ui-redesign-architecture.md) for boundaries. Preserve the existing dirty working tree and avoid unrelated changes.

For the complete copy-ready orchestrator task, see [OpenCode implementation handoff](opencode-ui-redesign-handoff.md). FreeLLM text calls must reuse the existing app credential and base URL, not add another key.

## Sequenced work

| Slice | Scope and likely files | Result | Status |
| --- | --- | --- | --- |
| 0. Baseline and provider discovery | Inspect current tests, navigation and settings; hosted FreeLLM's published text API contract. | Provider controls mapped; live FreeLLM text listing and one completion checked once with the existing key, no secret logged. | Done |
| 1. Shell and tokens | `App.vue`, `navigationStore.ts`, `AppNav.vue`, `themeStore.ts`. | One shell, four workspaces kept mounted with `v-show`, light/dark/system `--app-*` tokens, bounded inner scrolling. | Done |
| 2. Create and stage | `ControlPanel.vue`, `ImagePreview.vue`, `HistoryPanel.vue`, `PromptList.vue`. | Recomposed Create with a sticky Generate dock at `1024x720`; stage fit/zoom/pan/reset unchanged. | Done |
| 3. Scratchpad | `ScratchpadWorkspace.vue`, `ScratchpadPanel.vue`, `scratchpadStore.ts`. | Dedicated workspace over the same persisted fields; merge order, snapshots and restore provenance unchanged. | Done |
| 4. Library | `BrowseImagesView.vue`, inspection/cache utilities. | Grid, filters, loupe, selection, favourites, bulk and restore preserved; filter and inspector overlays at narrow width. | Done |
| 5. Settings | `SettingsWorkspace.vue`, `ModelManager.vue`, provider stores. | Existing providers, endpoints, profiles, bridge and credential operations reachable behind progressive disclosure. | Done |
| 6. Prompt improvement | `ImprovePromptHost.vue`, `PromptReviewPanel.vue`, `src/utils/promptImprovement.ts`, `promptProfiles.ts`, `imageTarget.ts`, `src-tauri/src/prompt_improve.rs`. | Explicit FreeLLM-only text request with target-aware or labelled generic profile; review, accept/keep, stale and late-response handling; image provider untouched. | Done |
| 7. Integration | Regression tests and documentation. | Required automated gates pass and documentation distinguishes shipped behaviour. Native and live checks remain open. | Done (automated scope) |

Slices 2 to 5 depended on slice 1, and slice 6 followed slice 0; all are now shipped. Slice 0's gate was met by one authenticated listing and one completion, which is enough to unblock the slice but not to claim broad service reliability. Slice 7 is done for the automated scope only: the native review, live provider matrix and portability run are still open, so the redesign is implemented but not fully verified on target hardware.

## Delivery tasks (procedure followed)

1. **Preflight:** inventory git state, tracked modifications, untracked artifacts and running processes without changing or terminating them. Confirm the requested OpenCode models and `builder`/`qa-reviewer` availability. Capture baseline screenshots and run safe baseline checks. Confirm release assets and whether existing outputs would be overwritten before building.
2. **Audit the current product:** map existing provider controls and settings to their target locations, inventory Library operations, review current scratchpad merge and restore tests, and identify current viewport/keyboard issues. Preserve all capabilities and avoid unrelated refactors.
3. **Verify text service using the existing credential:** use the existing Rust `FREELLM_SPEC`/`resolve_token` authentication and normalized base URL, never print the credential. Verify authorized model listing and a minimal controlled non-sensitive completion; record only status, compatible response shape and text-model identity. If the credential cannot access text, report the blocker and use existing settings to resolve it. Do not add a text credential or silently change legacy plaintext fallback behavior.
4. **Create the shell and surfaces:** introduce consistent navigation and theme tokens, then recompose Create, Scratchpad, Library and Settings. Keep all actions, prompt tools, provider settings, image previews, metadata and restore behavior. Each slice includes focused UI and accessibility tests.
5. **Implement model-aware improvement:** resolve the true effective image target for each backend, map evidence-backed exact/family profiles or explicit generic fallback, and build a bounded prompt-improvement request to the verified FreeLLM text API. Keep the FreeLLM text selection distinct. Implement preview, editable suggestion, explicit accept/keep, timeout/cancel/error, privacy disclosure, request identity and stale checks on draft/target/profile change. Do not generate images during improvement.
6. **Regression and integration:** test each target mapping and request body with fake credentials, all review-state races, legacy persistence and PNG metadata; run the required gates below. Run a native UI review at the required viewport sizes and themes, including keyboard, zoom/pan, inner scrolling, restart persistence and failure states. Use live provider checks only when authorized, and report unavailable GPU/provider testing without substitution.
7. **Portable release:** after gates, produce only a portable Windows folder and optional ZIP using a documented transferable CPU baseline, not host `native`. Retain existing releases. Check bundled Real-ESRGAN resources and Colab bridge, WebView2 and Python prerequisites, error messages and README; exclude secrets, models, images, state and development environments. Test from a separate path containing spaces and verify generation/upscaling on a representative target when available. Do not claim cross-machine support without a test.
8. **Review, cleanup and sync:** review diff and tests; list exact temporary files created by this work and ask approval before any deletion. Preserve prior artifacts and running work. Update README to match verified behavior. Commit only reviewed work units and push only to the intended fork after verifying remote/branch and divergence. Report exact commit, checks, remaining uncommitted files and whether local and remote commit tips match.

## Required automated checks

Run from the project root in the project-prescribed order, using the machine's absolute `npx` and `npm` paths:

1. `npx vue-tsc --noEmit`
2. `npx vue-tsc --noEmit -p tsconfig.app.json`
3. `npm test`
4. `npm run build`
5. If Rust changes, `cargo test --manifest-path src-tauri/Cargo.toml`.

Add focused tests for workspace navigation, existing provider settings, context toggle/placement and snapshots, image reuse, and the full improvement state machine. For improvement, mock success, empty/malformed response, timeout, cancellation, changed draft, late response, repeated requests and credential-safe errors. Assert accepting or rejecting does not generate an image or modify image provider/model, negative prompt or scratchpad. Test old persisted state and cache fixtures, unknown metadata and failure paths. Tests use fake credentials and do not invoke live services.

## Manual acceptance matrix

| Area | Verify | Status |
| --- | --- | --- |
| Window | 1280 × 860 and 1024 × 720, light/dark/system; representative Windows scaling and enlarged text; no shell scrollbars or unreachable actions. | Implemented. Automatically tested: workspace mounting, token/theme wiring, viewport rules. Needs native verification: real DPI scaling, enlarged text and actual geometry. |
| Create | Empty/loading/error/success, each provider's controls, previous outputs, fit/zoom/pan/reset, saving/upscaling and real versus indeterminate progress. | Implemented; stage markup and provider wiring automatically tested. Needs live verification: each of the four providers. |
| Scratchpad | Restart persistence, separate positive/negative toggles, both placements, translation/style and final preview, restore without duplicated context. | Implemented; merge, toggles, placements, snapshot and restore automatically tested. Needs native verification: persistence in the packaged app after a real restart. |
| Library | Empty/filter/no results/missing image; keyboard, favourites, loupe, multi-select, bulk actions, metadata and restore on old and new records. | Implemented; filters, restore and bulk actions automatically tested. Needs native verification: real screen reader and large-library performance. |
| Settings | All provider connections and endpoint/profile CRUD reachable, unknown/checking/error states accurate, secrets never displayed, preferences preserved across restart. | Implemented; section rendering automatically tested. Needs live verification: each provider connection, accurate unknown/checking/error states. |
| Improvement | First-use disclosure, review/edit/use/keep, failure/cancel/stale response, no silent generation or model change; live service check only with consent. | Implemented; state machine, payload privacy, stale and late-response cases automatically tested. Live: one model listing and one completion verified once. Open: HTTP-level cancellation. |
| Accessibility | Tab order, visible focus, names, error/status announcements, contrast, reduced motion, accessible panel/dialog dismissal and focus return. | Implemented in markup; ARIA roles, labels and focus order asserted in tests. Needs native verification: a real screen-reader run. |

Record exact environment, screenshots and outcomes. A browser-only check cannot prove native Tauri, GPU, provider, Credential Manager or scaling behaviour. Do not claim them tested without evidence. Performance checks should compare representative startup and library interaction against baseline; do not promise a speedup without measurement.

## Verification status

**Automated, passed on the author's machine:** `npx vue-tsc --noEmit`, `npx vue-tsc --noEmit -p tsconfig.app.json`, `npm test`, `npm run build` and `cargo test --manifest-path src-tauri/Cargo.toml`. Final: 18 Vitest spec files / 185 tests and 44 Rust tests. These gates do not verify live providers or native geometry.

**Live, verified once:** `GET /v1/models` returned HTTP 200 with 1254 entries and `auto` present, and `POST /v1/chat/completions` returned HTTP 200 with text model `Qwen3.8-Flash-Next`, one choice, non-empty content and a `usage` object. Performed with the already configured Credential Manager key. No key or request body was logged.

**Not verified:** real Windows DPI scaling and enlarged text, live generation on all four image providers, Real-ESRGAN GPU upscaling, portable operation on another machine, real screen-reader behaviour, HTTP-level cancellation of an in-flight improvement request, and a second live check of the exact `stream:false` + `max_tokens:512` payload.

## Release verification

Appended 2026-12-03 for the portable folder `release-portable-ui-redesign-2026-12-03/`.

**Authoritative gates**, run from `E:\tmp\perchance-t2i-desktop-fork` with absolute tool paths in the required order:

| Gate | Command | Exit | Result |
| --- | --- | --- | --- |
| 1 | `C:\Program Files\nodejs\npx.cmd vue-tsc --noEmit` | 0 | clean |
| 2 | `C:\Program Files\nodejs\npx.cmd vue-tsc --noEmit -p tsconfig.app.json` | 0 | clean |
| 3 | `C:\Program Files\nodejs\npm.cmd test` | 0 | 18 spec files, 185 tests |
| 4 | `C:\Program Files\nodejs\npm.cmd run build` | 0 | `dist/` regenerated, 94 files |
| 5 | `C:\Users\Ravi Baskaran\.cargo\bin\cargo.exe test --manifest-path src-tauri/Cargo.toml` | 0 | 44 passed, 0 failed |

Two earlier `npm test` runs in this session did not count as passes: one failed with Vitest worker-startup contention while a second pool was running, and one hit two jsdom 5s timeout flakes under machine load. Both were rerun in isolation and passed. Only the table above is the sign-off record.

**Independent QA.** `qa-reviewer` audited the prompt-improvement slice and later the full diff. The first pass produced 20 findings, all fixed in a follow-up: real catalog ids containing `/` and `@`, invalidation of completed suggestions, MOSS Space host verification, required FreeLLM base URL and text model, Rust text-model and whole-body bounds, 403 handling, bidi and fence sanitization, profile source and date metadata, and behavioural no-store-mutation tests. The final whole-diff pass found no blocker and three actionable user-visible fixes (dark-mode hint contrast, the scratchpad header's accessible name, and a misleading green delete hover), all applied. `impeccable detect --json` over 15 changed UI files returned one `overused-font` warning on a pre-existing `src/style.css` line; after replacing the font stack with a Windows-first system stack, a verification run on `style.css` returned exit 0 with zero findings.

**Portable build.** `cargo build --release --features custom-protocol` with `RUSTFLAGS=-C target-cpu=x86-64-v3` and a separate `CARGO_TARGET_DIR`, exit 0 in 3m17s. No MSI/NSIS installer and no ZIP. Folder `release-portable-ui-redesign-2026-12-03/` is 76,279,878 bytes and contains the app, Real-ESRGAN exe plus five model pairs and DLLs, the Colab bridge source and helpers, the launcher and its own README. It contains no credentials, user data, generated images, virtual environment, `.env` or OAuth state. Existing `release-portable/`, `release-portable.zip` and `src-tauri/target/release/perchance-t2i.exe` were left untouched and hash-distinct.

**Native WebView2 checks.** Driven through the real `tauri.localhost` page over CDP (`Edg/158.0.4370.45`, protocol 1.3), launched both from a separate path containing spaces (`C:\Users\Ravi Baskaran\AppData\Local\Temp\opencode\Perchance Portable Test\...`) and from the primary folder. At 1280x860 and at a 1024x720 window (webview client 1010x683) the document reported `scrollHeight === clientHeight` and `scrollWidth === clientWidth`, so there is no shell overflow. Only bounded inner panes scrolled (`.control-panel-content` 626/663, `.prompt-list-content` 144/176; the preview stage is `overflow:hidden`). Generate was visible and unclipped at both sizes (`bottom 652/860` and `515/683`). All four workspaces stayed mounted across navigation. Light, dark and system themes switched correctly with `aria-pressed`, and natively computed WCAG contrast from the CSSOM was >=5.19:1 in light and >=6.24:1 in dark on `--app-bg`, `--app-panel` and `--app-card`. Existing data was visible (15 Library image tiles, 7 persisted store keys). Focus, labelled controls, aria-live/status regions, the Improve disclosure and the text-model input were present; the review panel stayed closed and no live Improve call was made. A theme round-trip briefly wrote a malformed `theme` value; the original `{"preference":"system"}` was recovered from the WebView2 LevelDB and the app's persistence plugin had already restored it, so no lasting user-data change remains.

**Not verified:** real Windows DPI scaling and enlarged system text, live image generation on the four providers, Real-ESRGAN GPU upscaling, a second live check of the exact `stream:false` + `max_tokens:512` payload, HTTP-level cancellation of an in-flight improvement request, real screen-reader behaviour, and operation on a different computer. The launcher's WebView2 check passes on this machine, but its Python search roots do not include this machine's `C:\Program Files\Python315\python.exe`, so it offered its documented Continue choice instead of starting the app. The Colab bridge setup and Google OAuth were not run.

## Release boundary

The 2026-12-03 release is a portable folder with no MSI/NSIS installer and no ZIP, built into a new sibling folder so existing artifacts were retained. Do not delete files, change shared systems or push without approval. Existing security findings and unrelated plans remain unchanged.
