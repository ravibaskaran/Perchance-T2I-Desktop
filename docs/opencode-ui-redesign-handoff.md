# OpenCode implementation handoff

**Historical handoff template, superseded. Do not paste or run as current instructions.** The UI redesign and portable-release work described here has since been documented as implemented in [`docs/ui-redesign-plan.md`](ui-redesign-plan.md). This file is retained as a record of the original handoff; it is not current authorization to build, clean up, or push changes.

## Copy-ready prompt

```text
You are the orchestrator for Perchance T2I Desktop in E:\tmp\perchance-t2i-desktop-fork, Windows 11.

GOAL
Implement the documented UI redesign and optional model-aware prompt improvement. Validate the actual Windows app, then create a portable release, update documentation, safely clean up only approved temporary files, and sync the reviewed work with my GitHub fork.

MODELS AND DELEGATION
- Use Ollama Cloud GLM 5.4 for the orchestrator and Ollama Cloud DeepSeek 4.1 Flash 1017 for implementation and independent QA subagents. First enumerate OpenCode's actual model IDs and confirm availability and agent configuration. Do not invent IDs or silently substitute different models. If either exact requested model or necessary agent delegation is unavailable, report what is available and ask me before proceeding.
- Delegate scoped coding/tests to builder and final independent audit, regression verification and portable-release review to qa-reviewer where available. Coordinate file ownership, integration and independent reviews. Do not let agents overwrite each other's work or existing changes. If the named agents are unavailable, ask before substituting.
- Work in reviewable slices and use the project's gentle-ai SDD phases if installed. Report meaningful milestones and any blocker. Do not implement anything outside scope.

READ FIRST
- AGENTS.md and any closer applicable project instructions.
- PRODUCT.md, DESIGN.md, docs/ui-redesign-architecture.md, docs/ui-redesign-plan.md, docs/scratchpad-design.md, README.md, and the four renders under docs/ui-redesign-reference/.
- Current implementation, tests, provider capabilities, persistence, image cache, metadata and Rust command boundaries. Treat examples in renders as illustrative, not live model/status claims.
- Load the impeccable skill for the UI and follow its applicable rules. Do not install or update any skill without approval.

PREFLIGHT AND SAFETY
- Inventory branch, remote, working-tree changes, untracked files, release outputs and relevant app/bridge/build processes. Do not print tokens, environment variables containing secrets, credential file content, private prompts or images. Do not stop user processes. Preserve every pre-existing tracked/untracked change and artifact. If it is unclear whether existing changes may be incorporated, ask me instead of reverting, deleting, stashing or committing them.
- Use absolute paths for git, node, npx and other Windows commands specified by project rules. Do not change configuration or instruction files without showing their complete proposed content and receiving confirmation. Do not add dependencies without explaining the tradeoff and obtaining approval.
- Capture baseline UI and run safe baseline checks. Note whether commands overwrite existing build outputs and obtain approval when needed. Existing `dist` and `release-portable` are not disposable.

FUNCTIONAL CONTRACT
- Build Create, Library, Scratchpad and Settings around the supplied design, maintaining one consistent, accessible interface in light/dark/system themes. Respect 1280x860 and 1024x720 constraints: no shell scrollbars, only bounded inner panes; controls remain reachable at representative Windows scaling and larger text.
- Preserve all four existing image providers, provider and custom endpoint configuration, image history/cache, favourites, bulk actions, loupe, reference images, styles, metadata and optional stripping, upscaling, existing settings, and credentials. Keep fit-to-container, wheel zoom, drag pan and double-click reset. Preserve actual progress only; use indeterminate feedback when no real progress exists.
- Scratchpad continues to merge automatically when enabled, with independent positive/negative toggles, positive prepend/append, existing normalization, translation, style order and snapshot/restore provenance. Do not implement the mockup's Send to Create semantics in a way that duplicates context. Do not invent a snippet store unless separately approved.
- FreeLLM improves the positive draft only; the independently selected image provider/model creates the image. Reuse the existing FreeLLM base URL and existing FreeLLM credential through the Rust FREELLM_SPEC/resolve_token flow. Never ask for a second key, persist it elsewhere, send it to the frontend, or log it. The existing legacy plaintext file fallback conflicts with the project credential policy; do not expand it or silently remove/migrate credentials. Report it and ask before changing legacy credential behavior.
- The hosted FreeLLM OpenAPI specification at https://freellm.caliverse.com/v1/openapi.json advertises bearer-authenticated POST /v1/chat/completions and GET /v1/models. This was not authenticated or inference-tested. As part of this task, you may use the already configured key in-app for one controlled, non-sensitive text-model listing and prompt-improvement verification; never reveal the key or dump request/response bodies into logs. Ask me if an interactive credential or approval is needed. Record status, model, response shape and result without secrets or private text. If authentication or inference fails, keep this feature blocked/unavailable and report why, never fake success.
- For every improvement, resolve the actual effective image provider/model for the active backend, independently of the FreeLLM text-model choice. Construct a versioned, evidence-backed exact-model or model-family profile and send safe target context with the positive draft and bounded instructions. Use explicitly labelled generic guidance for unknown/custom/automatic targets. Do not infer support for weighting, LoRA triggers, negative prompts or token limits. Never send endpoint URLs, credentials, scratchpad, negative prompt, images or history in the payload. State before first use what is sent and to which host.
- Show original and editable suggestion, image target and profile. Accept changes only the positive draft; Keep original, cancellation, errors and closing preserve the draft. Never start image generation or switch image provider. Invalidate in-flight/completed suggestions when draft, effective image target or profile changes; ignore late responses. Sanitize errors and treat model output and user-controlled names as untrusted text.

IMPLEMENTATION AND VERIFICATION
- Follow the sequenced work and acceptance matrix in docs/ui-redesign-plan.md. Assign explicit tasks, dependencies, owners, acceptance checks and evidence. Preserve UI state and existing data across navigation, restarts and updates; use additive changes with migration tests only if necessary.
- Add tests for all provider target-resolution paths, verified versus unknown profiles, exact safe payload, no accidental secret/private-context inclusion, FreeLLM errors and malformed/empty results, cancellation, out-of-order responses, stale model/draft/profile, unchanged provider and scratchpad, restore and PNG metadata, accessibility and viewport behavior. Use fake credentials for automated tests.
- Run the required checks in this order: npx vue-tsc --noEmit; npx vue-tsc --noEmit -p tsconfig.app.json; npm test; npm run build. If Rust changed, also cargo test --manifest-path src-tauri/Cargo.toml. Invoke npx/npm/git by absolute path. Report the actual command and exit status, and do not call a failing or skipped gate passed.
- Inspect the running native Tauri app, not only screenshots or a browser: Create, Settings, Scratchpad, Library, light/dark/system, specified window sizes, keyboard and focus, long content, error/empty/loading, image stage gestures, existing data, and model-aware review flows. Check real image generation and upscaling on a representative target if available and permitted. If any live provider, GPU, scaling, or portable-machine check cannot be performed, explicitly mark it unverified; do not claim the app works end-to-end.
- Have qa-reviewer independently review changes, tests, security boundaries, UI behavior and regressions. Fix actionable findings and rerun affected gates. Review full diff and protect pre-existing work.

PORTABLE BUILD, CLEANUP AND GIT
- After successful gates, create a portable Windows folder under release-portable/ or another clearly named non-overwriting path, optionally a ZIP. Do not create MSI or NSIS installers. Use a documented compatible CPU baseline for transferable output, not target-cpu=native. Include the app, minimum verified runtime resources including Real-ESRGAN and Colab bridge, prerequisite checks and a clear README. Exclude tokens, user data, images, model downloads, virtual environments and OAuth state.
- Do not overwrite, restore or delete existing release artifacts or other user files without explicit approval. Test the portable folder from a separate path containing spaces; verify WebView2/Python/bridge prerequisites and report whether actual image generation and GPU upscaling were tested. Do not claim cross-machine support without a representative test.
- Inventory exact temporary files created by this task. Ask me for approval before deleting even generated files; do not terminate unrelated processes. Keep pre-existing artifacts and tracked changes untouched.
- Update README and design/architecture docs to distinguish implemented behavior, tested scope and outstanding limitations. Review the full diff and tests before committing. Commit coherent reviewed work units only, with corresponding tests and docs. I authorize pushing those reviewed commits to my configured GitHub fork to synchronize its intended branch, after verifying the remote, branch, fetch state and divergence. Do not force-push, rebase, reset, rewrite history or push to upstream. If divergence, branch ambiguity, secrets or unrelated changes make that unsafe, stop and ask. Do not commit unrelated pre-existing work without my explicit approval.
- Report commits and push result, final local/remote commit comparison, remaining uncommitted files, completed tests and manual checks, portable artifact paths, skipped checks, known security issues and actionable next steps. Distinguish Git commit synchronization from a clean working tree.
```

## Corrections to the preserved prompt

The prompt above is kept verbatim as a historical record. A few lines in it do not match what actually happened, so read them with these corrections.

- **Line 14 names "Ollama Cloud GLM 5.4" for the orchestrator.** No such model ID exists in the OpenCode catalog; the closest were `glm-5.2`, `glm-5.3` and `glm-5.3-flash`. The implementation and QA subagents actually ran on `ollama-cloud/deepseek-v4.1-flash:1017`, and the orchestrator session ran on `ollama-cloud/hy4`. The correct reading of line 14 is: pin the implementation and QA subagents to `ollama-cloud/deepseek-v4.1-flash:1017`, enumerate real IDs first, and never substitute silently.
- **Line 46 allows "optionally distributed as a ZIP".** That option was not used for the folder-only 2026-12-03 release. Current policy allows an optional ZIP but no MSI or NSIS installer.
- **Lines 46 and 47 require packaging and checking the Colab bridge, Python and Google sign-in.** The desktop-controlled bridge was retired on 2026-12-04. The current portable folder contains the app, the launcher's WebView2 check and Real-ESRGAN, and Colab notebooks are run manually in the browser.

Everything else in the prompt is a record of the original handoff, not current authorization. Current state lives in [ui-redesign-plan.md](ui-redesign-plan.md) and `README.md`.
