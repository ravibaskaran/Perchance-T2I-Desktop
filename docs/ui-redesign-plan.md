# UI redesign implementation plan

**Status: proposed, no application changes implemented.** Implement in small reviewable slices. Use [DESIGN.md](../DESIGN.md) for the visual contract and [architecture](ui-redesign-architecture.md) for boundaries. Preserve the existing dirty working tree and avoid unrelated changes.

For the complete copy-ready orchestrator task, see [OpenCode implementation handoff](opencode-ui-redesign-handoff.md). FreeLLM text calls must reuse the existing app credential and base URL, not add another key.

## Sequenced work

| Slice | Scope and likely files | Exit criterion |
| --- | --- | --- |
| 0. Baseline and provider discovery | Inspect current tests, navigation and settings; hosted FreeLLM's published text API contract has been inspected, but authenticated text-model listing and controlled completion remain untested. | Map existing controls; verify text key/model access and completion with permission and record evidence, or keep the improvement slice blocked. No secrets logged. |
| 1. Shell and tokens | `App.vue`, `style.css`, `themeStore.ts`; shared controls. | Consistent nav, light/dark/system, safe minimum viewport, keyboard and focus states; no functionality lost. |
| 2. Create and stage | `ControlPanel.vue`, `ImagePreview.vue`, `HistoryPanel.vue`, `PromptList.vue`. | Image-first layout; all generation options and stage interactions preserved; honest status and no shell scroll. |
| 3. Scratchpad | `ScratchpadPanel.vue`, `scratchpadStore.ts`, prompt resolver tests. | Dedicated view uses the existing persisted context and toggles. Generate and restore flows preserve merge/metadata without duplication. |
| 4. Library | `BrowseImagesView.vue`, existing inspection/cache utilities. | Refreshed grid/inspector retains all search, filters, loupe, selection, favourites, bulk and restore actions. |
| 5. Settings | `ModelManager.vue`, provider stores and settings sections. | Every existing provider, endpoint, profile, bridge and credential operation remains reachable; advanced detail is disclosed rather than removed. |
| 6. Prompt improvement | New focused UI/controller and Rust adapter, using the hosted service contract and per-image-model prompt profiles; extend tests. | Explicit FreeLLM-only text request and review, with correct target-aware or labelled generic profile; image provider untouched; race, privacy and failures covered. Block this slice until authenticated service behaviour is verified. |
| 7. Integration | Regression tests, accessibility and actual Windows desktop review. | Required gates pass, manual matrix recorded, documentation updated to distinguish shipped behaviour. |

Slices 2–5 depend on slice 1. Slice 6 depends on slice 0 and may follow the independent visual slices. Slice 7 depends on all slices in the agreed release scope. If slice 6 is blocked, call the redesign partial, not fully implementation-ready.

## Detailed delivery tasks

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

| Area | Verify |
| --- | --- |
| Window | 1280 × 860 and 1024 × 720, light/dark/system; representative Windows scaling and enlarged text; no shell scrollbars or unreachable actions. |
| Create | Empty/loading/error/success, each provider's controls, previous outputs, fit/zoom/pan/reset, saving/upscaling and real versus indeterminate progress. |
| Scratchpad | Restart persistence, separate positive/negative toggles, both placements, translation/style and final preview, restore without duplicated context. |
| Library | Empty/filter/no results/missing image; keyboard, favourites, loupe, multi-select, bulk actions, metadata and restore on old and new records. |
| Settings | All provider connections and endpoint/profile CRUD reachable, unknown/checking/error states accurate, secrets never displayed, preferences preserved across restart. |
| Improvement | First-use disclosure, review/edit/use/keep, failure/cancel/stale response, no silent generation or model change; live service check only with consent. |
| Accessibility | Tab order, visible focus, names, error/status announcements, contrast, reduced motion, accessible panel/dialog dismissal and focus return. |

Record exact environment, screenshots and outcomes. A browser-only check cannot prove native Tauri, GPU, provider, Credential Manager or scaling behaviour. Do not claim them tested without evidence. Performance checks should compare representative startup and library interaction against baseline; do not promise a speedup without measurement.

## Release boundary

No MSI/NSIS release is requested by this plan. Follow the current portable-folder rules if release work is separately requested. Do not delete files, change shared systems or push without approval. Existing security findings and unrelated plans remain unchanged.
