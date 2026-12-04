# Architecture: MOSS on Colab from Windows

Status: **implemented, not yet verified on a live Google account**. The provider, UI and automated tests exist in this repository, but no real Google sign-in, T4 allocation, kernel run, MOSS download, generation or deletion has been performed at the time of writing. Do not present any part of that path as a live-tested fact. The manual Colab notebook workflow, the manual JANKU workflow and the separate HF Space provider remain operational and unchanged. User setup steps are in [Colab API setup](colab-api-setup.md).

## Evidence and decision gates

- User reports the one-cell notebook produced a 1024×1024 MOSS SFT image manually. T4 standard was eligible and an API test created that runtime, created a Jupyter kernel and deleted the test runtime (200 then GET 404). Jupyter WebSocket GPU probe timed out. No API-driven image has been produced. That remains true at the time of writing.
- Google publishes an official headless API, but its [FAQ](https://research.google.com/colaboratory/faq.html#resource-limits) restricts remote control and notebook-UI bypass on certain free managed runtimes. Applicability to this exact API-driven inference workload remains unresolved. The implementation does not resolve or evade that question: it uses the official API with no tunnel, browser automation, proxy or altered request. Obtain clarification before a live desktop-driven inference test or a release claim. The architecture is conditional, not a claim of permitted use.
- `AGENTS.md` now permits an official-API adapter for a standard T4 runtime that the app created and can prove it owns, and still forbids the retired third-party bridge. This design is that new official-API adapter, not a restoration of the old bridge.

## Architecture

```text
Create + Settings (Vue/Pinia)
  | typed Tauri commands; no tokens in JS
Rust Colab adapter: OAuth / runtime / kernel / worker / image validation
  | Google OAuth (system browser, loopback PKCE); refresh token in Credential Manager
  | HTTPS Colab runtime API + authenticated Jupyter protocol
App-owned free Colab T4 VM, ephemeral filesystem
  | trusted, versioned MOSS bootstrap and worker; ComfyUI on VM loopback
  | validated typed request → image bytes + actual metadata
  v
Existing generation cache / snapshots / Library
```

The implementation adds `colab` as a distinct provider with model `colab-api-moss-image`, labelled **Colab API (MOSS, app-owned T4)**, keeping manual `colab-moss-image` and HF Space `moss` IDs and settings distinct. A fresh install keeps the existing default provider and model, and no existing user is migrated. Current touchpoints are `src/components/ColabRuntimePanel.vue`, `src/stores/colabApiStore.ts`, `src/stores/generatorStore.ts` (`generateColabApi` and generation persistence), `src/components/SettingsWorkspace.vue` (Google account group), `src/App.vue` (close prompt), `src-tauri/src/google_oauth.rs`, `src-tauri/src/colab_api.rs`, `src-tauri/src/colab_kernel.rs`, `src-tauri/src/colab_worker/moss_worker.py` and command registration in `src-tauri/src/lib.rs`. JANKU, other providers, scratchpad merge order, prompt improvement and old Library metadata are unchanged.

## Google sign-in

1. Settings offers **Connect Google**. Rust runs OAuth 2.0 authorization code flow with PKCE, random state and a temporary loopback listener on a random port, then opens the user's default browser. It requests only `https://www.googleapis.com/auth/colaboratory` (manage Colab runtimes) and `https://www.googleapis.com/auth/userinfo.email` (account email). The callback accepts a code only for an exact state match, and the actual account email is shown. No Drive access is requested. [Google desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app).
2. The user picks a Desktop app OAuth client JSON file. The app stores the client ID and an optional quota project value, and never stores the client secret. Desktop client IDs are public-client configuration, not a security boundary. The downloaded JSON stays local and must not be committed, bundled or logged. A consent screen in "Testing" state may limit sign-ins to test users and may ask for sign-in again periodically; Google's rules apply and the current limit was not verified.
3. Store the refresh token in a distinct Windows Credential Manager entry keyed by account email; never use the app's legacy plaintext fallback for this credential. Keep access and runtime-proxy tokens in backend memory and refresh silently where possible. If refresh is revoked, expires, or Google returns no usable refresh token, show **Reconnect Google**. No claim that sign-in is permanently one-time. Offline access and rotation have not been verified with a real account.
4. Logout removes only this adapter's credential after confirmation, never deletes other Colab CLI credentials or runtimes, and does not call Google's revoke endpoint. Never embed passwords, auth codes or tokens in logs, frontend state, portable packages or screenshots.

## Runtime ownership and lifecycle

`signed_out → idle → waiting_for_t4 → runtime_starting → moss_setup → model_loading → ready → generating → ready → stopping → stopped`. `recovery_required` and `error` are recovery states, and `cleanup_pending` is a flag on the snapshot, not a separate state. Serialize start, generation and stop. T4 startup has a **provisional 10-minute UI window**, separate from download/loading time. Use one persisted UUID request ID and one runtime ID per logical start, reused verbatim on every retry; do not replace an ambiguous pending allocation with a new request. Capture safe reason codes (quota, capacity, auth, existing runtime), not secrets or prompts. A 10-minute timeout means **startup not confirmed**, not proof of unavailability: the app stays in `waiting_for_t4`, says startup has not completed, and lets the user keep waiting or Stop. Never claim cancel/delete until a follow-up status check verifies it.

Persist a small non-secret ownership journal before create, including install ID, request ID, runtime ID and lifecycle phase. Recovery checks the exact owned ID and operation after restart, including late arrivals. Do not rely solely on a remote marker, process name or port. Never list, stop, reuse or terminate the user's manual or unrelated runtimes; on collision or ownership ambiguity require user choice. On explicit Stop delete only the verified app-owned runtime and verify GET 404; retain `cleanup_pending` on ambiguous responses and surface actionable recovery. A manual Colab session can exhaust a free account's allocation limit: show a safe reason mapped from Google's response when one is supplied, otherwise a generic refusal message, and ask the user to decide.

## MOSS worker and requests

The implementation ships a trusted, versioned worker (`moss_worker.py`) and a pinned ComfyUI commit rather than executing arbitrary user-supplied Python. The worker pins model files by size and SHA-256 where available, uses low-VRAM ComfyUI settings, is loaded once per kernel, and is reached only through the authenticated kernel. Model downloads live only on the runtime's own disk and are lost when the runtime is deleted or recycled; a new runtime is a cold start. No public listener, tunnel or arbitrary remote command. Where ComfyUI is used it binds to loopback on the runtime and is reached through the authenticated kernel.

The request is versioned and allowlisted with fields for model variant `sft` or `base`, prompt, negative prompt, width/height, seed, steps, CFG, sampler, scheduler and SLG. Both the Rust boundary and the worker validate length, numeric bounds, dimensions and allowlists. Treat the prompt as serialized data, never interpolate it into code or shell. **This release is text-to-image only; LoRA selection and image edit are not implemented in the `colab` provider.** Model readiness requires the worker's real ComfyUI handshake, not a kernel or VM alone. Use actual provider progress only; otherwise show an indeterminate indicator. WebSocket timeout, kernel message framing/headers, file transfer and worker survival across a kernel restart have been covered only by mock tests, not on a real runtime.

The adapter returns image bytes with size and MIME/signature verification and output metadata: actual seed (unknown if not reported), effective settings, model/version and the provider snapshot label; distinguish requested from verified actual values. Preserve PNG and existing cache/snapshot/Library conventions with an explicit compatible adapter; do not assume external import provenance implies server-confirmed values. Use stable job IDs, one job at a time and atomic output insertion. Never log images or prompts. Respect existing download/strip metadata behavior and prompt-improvement privacy disclosure.

## Cache, UI and recovery

Reuse downloaded assets and loaded weights only while the same live runtime and verified worker are usable. A reset, deletion or replacement is a cold start. Persistent Drive or object-storage caching is out of scope and not implemented. Never report cache hits without checking actual artifacts.

Create shows account, selected model, connection state, Start, Generate and Stop, with progressive disclosure for sampler, scheduler, seed and SLG. Settings holds the Google account group: Connect, Reconnect, Pick client configuration file and Disconnect. Keep provider/model-specific drafts and parameters, accessible names/focus, no shell scrolling at 1280×860 or 1024×720; no fake connected state. Stop asks for confirmation, deletes the app-owned runtime and reports stopped only after a follow-up check. Closing the app while it owns a runtime asks whether to stop it. Preserve existing manual notebook and separate HF Space controls.

## Security, rollout and acceptance

Use least-privilege typed IPC; validate Google runtime host and redirects, short-lived token origin and allowed Jupyter paths, do not forward OAuth or runtime tokens to other origins, cap downloads and redact errors. Do not introduce a localhost web service accessible to other apps by default. The adapter adds `sha2`, `rand`, `uuid` and `tokio-tungstenite` to Rust; no frontend dependency was added. Migration is additive and rollback leaves previous settings, images, credentials and manual providers intact. Releases use one verified portable folder with no credentials/model files bundled.

Acceptance requires: real sign-in and refresh/reconnect, correct account and project; standard T4 create/recovery/ownership/delete; successful benign GPU command; MOSS setup and two generations without reloading when possible; image retrieval and accurate provenance; error and race tests; manual/HF/JANKU regressions; explicit policy clearance; and independent target machine validation before portability claims. At the time of writing only automated tests with mock servers and jsdom have run. No real Google sign-in, real T4 allocation, kernel command execution, MOSS download or loading, image generation or retrieval, runtime deletion, close prompt with a live runtime, DPI scaling or second-machine test has been performed.
