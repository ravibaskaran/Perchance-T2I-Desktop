# Implementation plan: MOSS Colab desktop integration

Status: **implemented, not yet verified on a live Google account**. Companion: [architecture](moss-colab-desktop-architecture.md). Automated tests use mock servers and jsdom only. Text-to-image only (SFT or Base); LoRA and image edit are not in this release. The manual notebook workflow remains available. Do not start live free-runtime inference until policy applicability is clarified.

## Phase 0: decisions and prerequisites

1. First-release scope is recorded as text-to-image only with the SFT or Base variant; LoRA and edit are excluded. OAuth client ownership, consent-screen publishing and quota project remain user decisions. Close/stop behavior is implemented as a close prompt when the app owns a runtime.
2. `AGENTS.md` now permits an official-API adapter for an app-owned standard T4 and still forbids the retired third-party bridge. The worker pins ComfyUI and model files; new Rust dependencies are `sha2`, `rand`, `uuid` and `tokio-tungstenite`, with no frontend dependency.
3. The manual single-cell notebook and existing app settings/data are preserved. Automated frontend and Rust tests exist for the new provider.

**Exit:** scope, instruction changes and implementation approach are recorded. Live policy clearance, OAuth setup on a real account and real-runtime verification remain open.

## Phase 1: authentication and owned runtime lifecycle

- Rust OAuth PKCE loopback flow, account identification from the ID token email, refresh, Credential Manager-only storage, client JSON selection and sign-out are implemented. Automated tests cover denial, state mismatch, expiration, scope checks and no-secret error text. Existing Colab CLI login is untouched.
- The API adapter validates typed input, requests a standard T4 with `SHAPE_STANDARD`, records a non-secret ownership journal and serializes actions. One UUID request ID and one runtime ID are used per logical start and reused on retries. The app never lists or adopts an account runtime.
- Mock-server and jsdom tests cover the lifecycle, ownership checks, retries, timeout classification, cancellation and UI states. Unknown outcomes are kept separate from a confirmed stop.
- Approved live test: request standard T4, recover a timeout using the original request, execute a benign GPU check, delete the verified app-owned runtime, verify 404. **Not run.**

**Exit:** automated lifecycle tests exist. Real authenticated lifecycle and kernel execution are unverified, and no model readiness is implied.

## Phase 2: reviewed MOSS worker

- The worker is a trusted, versioned `moss_worker.py`; it pins the ComfyUI commit and model file sizes and SHA-256 values, validates typed prompt, size, seed, sampler and scheduler inputs, and returns validated outputs. It uses low-VRAM ComfyUI settings and preserves the style/scratchpad effective prompt without logging prompts.
- First image, actual seed and bytes, then a second image within the same runtime are **not verified**. Cold and warm starts, VRAM and memory use, download failures, OOM, runtime reset, stale worker version, partial output and unsupported parameters have not been tested on a real runtime.
- LoRA and edit are out of scope for this release and were not added. The manual notebook remains unchanged.

**Exit:** not met. No real T4 proof of concept, image download or live metadata check has been run; cleanup on a live runtime is unverified.

## Phase 3: desktop, data and regressions

- The distinct `colab` provider and its settings are implemented, with the Google account group in Settings. The UI displays allocation, setup, loading, readiness, failures and a confirmed stop; the 10-minute allocation window is separate from download/model loading. State is recovered after restart and per-model drafts are retained.
- Results use the existing cache and Library with explicit provider and requested-versus-actual metadata. PNG bytes, snapshot compatibility, old images, scratchpad merge order, FreeLLM prompt improvement, JANKU, manual Colab and HF Space flows remain intact.
- Automated tests cover provider switching, fresh defaults, runtime states, Stop confirmation, the close prompt, settings binding, requested-versus-actual metadata, an unknown reported seed and cancellation. Fixtures use no real credentials or sensitive prompts. Real keyboard, screen-reader and minimum-window checks are not part of the automated suite.

**Exit:** automated provider tests exist. A consented real end-to-end test from the Windows app has not been run.

## Phase 4: release, documentation and rollback

- README, architecture, this plan and `docs/colab-api-setup.md` are updated from the implemented behavior. They document free-tier capacity, policy, scope and manual fallback without claiming live support.
- Required checks in AGENTS.md are the two Vue type checks, `npm test`, `npm run build` and `cargo test` for Rust changes. Results are recorded in the release verification section of `docs/ui-redesign-plan.md`. Native Windows DPI/accessibility and live GPU tests must be reported separately.
- No portable build has been verified for this change. Use one verified portable folder, smoke-test from a path with spaces, and do not package credentials, OAuth state, model downloads or user data. No MSI/NSIS. Do not remove user data or the original `node_modules`; ask for unclear cleanup targets. Commit/reconcile Git only with appropriate user approval.
- Rollback leaves OAuth credentials, manual settings, Library images and user sessions intact. The refresh credential is a separate Windows Credential Manager entry; sign-out removes only that entry. Reconnect remains available.

**Exit:** documentation and automated tests only. Real end-to-end verification, DPI or second-machine checks and a portable build check remain open.
