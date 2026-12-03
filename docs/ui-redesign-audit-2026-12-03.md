# UI redesign independent audit

**Status: in progress.** Findings are recorded only after checking the current checkout. A fix is not complete until its tests and relevant release checks are recorded. Existing user data and portable artifacts are not cleanup targets.

| ID | Priority | Finding and evidence | Status |
| --- | --- | --- | --- |
| A1 | High | `src-tauri/src/secrets.rs`: the existing token setter can write a plaintext fallback when the system keyring fails, conflicting with the project's Credential Manager-only persistence rule. Existing fallback files may contain user credentials. | Confirmed; user chose to leave behavior unchanged. Do not delete, expose or migrate credentials. |
| A2 | Medium | `src-tauri/tauri.conf.json`: `bundle.active` was true and `targets` was `all`, so default Tauri bundling could create installers despite the portable-only requirement. | Approved and disabled by default; final verification pending. An explicit override remains possible. |
| A3 | Medium | `docs/opencode-ui-redesign-handoff.md` said the redesign was not yet implemented, but the current checkout includes its implementation. | Corrected; preserved as historical. |
| A4 | Medium | Historical and current documentation makes conflicting claims about installer releases, architecture and credential storage. | Historical records labelled and current credential descriptions corrected; final review pending. |
| A5 | Medium | `src/components/ImprovePromptHost.vue`: the disclosure incorrectly said credentials were not sent, although the FreeLLM bearer key is transmitted in an HTTP authorization header. | Copy and regression assertions corrected; focused suite passed. |
| A6 | Medium | `src/utils/promptProfiles.ts`: most image targets use adapter-level guidance, not verified per-model syntax; FreeLLM guidance wrongly implied syntax-like prompt text could not reach a model. | Corrected and profile version incremented; focused suite passed. Specific model profiles require verified evidence. |
| A7 | High | `.github/workflows/tauri-build.yml`: the default-branch push workflow published draft releases and was inconsistent with portable-only policy. | Approved checks-only replacement applied; GitHub Actions execution not yet verified. |
| A8 | Medium | `src/components/ScratchpadPanel.vue`: clear actions in the embedded scratchpad had no confirmation even though the workspace says clearing asks for confirmation. | Fixed using existing confirmation flow; focused suite passed. |
| A9 | Medium | `src/components/SettingsWorkspace.vue`: after a credential refresh failure, prior successful credential statuses could remain visible as if current. | Fixed with per-provider unknown/failure states; focused suite passed. |
| A10 | High | Dependency advisory reports: on 2026-12-03, `npm audit` exited 1 with 13 findings (4 moderate, 9 high); `npm audit --omit=dev` exited 1 with 5 high findings. Advisory reports alone do not prove exploitability. | Confirmed advisory results; remediation requires a reviewed dependency/lockfile change and approval. |
| A11 | Medium | Existing portable launcher does not detect Python installed directly in `C:\Program Files\Python315`; its launcher list also omits newer Python versions. | Added `scripts/portable-launcher.ps1` and a non-destructive test; fake candidates and the real Python315 path were discovered. Existing release folders are retained. Full packaged-launcher check remains pending. |

## Verification and remaining work

- Baseline: both Vue type checks passed; frontend tests passed, 18 files and 185 tests. Post-change checks in an isolated staging copy: both Vue type checks, 18 frontend test files / 187 tests, production frontend build and 44 Rust tests passed. Release checks remain pending.
- Independent UI, prompt-improvement, documentation and portable-release reviews found the items above. A final independent source review reported no blockers.
- A new x86-64-v3 portable folder was built with embedded frontend assets at `release-portable/perchance-audit-2026-12-03/`. A copy of the executable remained running for 12 seconds from a separate path containing spaces, with an isolated WebView2 data folder; this is only a startup smoke test. The portable launcher candidate test passed, including discovery of this machine's Python315 path.
- Live image generation, GPU upscaling, actual DPI scaling, screen-reader use, Colab sign-in, cross-machine operation and GitHub Actions execution are not verified for this release.
- User authorized removing the two old MSI/NSIS installer files, but the deletion command was rejected by the execution policy. They remain present; no deletion was claimed.
- User also approved cleanup of the two isolated staging directories and the spaces-path test copy. The deletion command was rejected by the execution policy; all three directories and the staging junction remain present. The original `node_modules` target was not modified or removed.
- Track exact tests, manual checks, remaining limitations, portable artifacts and any approved cleanup before concluding.
