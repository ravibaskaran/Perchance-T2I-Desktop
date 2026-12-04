# Perchance T2I Desktop

[![Windows checks](https://github.com/ravibaskaran/Perchance-T2I-Desktop/actions/workflows/tauri-build.yml/badge.svg)](https://github.com/ravibaskaran/Perchance-T2I-Desktop/actions/workflows/tauri-build.yml)
![License](https://img.shields.io/github/license/manh9011/Perchance-T2I-Desktop)
![Version](https://img.shields.io/badge/version-2.0.2-blue.svg)
![Rust](https://img.shields.io/badge/rust-v1.77.2+-orange.svg)
![Vue](https://img.shields.io/badge/vue-v3.5+-green.svg)

Multi-backend desktop AI image studio for Windows, forked from [manh9011/Perchance-T2I-Desktop](https://github.com/manh9011/Perchance-T2I-Desktop). Built with **Tauri v2**, **Rust**, **Vue 3**, **TypeScript**, **Pinia**, and **PrimeVue 4**. The fork adds five generation providers, a persistent prompt scratchpad, portable PNG prompt metadata, a dedicated Browse Images workspace, and a portable Windows 11 release folder.

### UI redesign (implemented)

The redesign is **implemented**: one navigation shell with four workspaces (Create, Library, Scratchpad, Settings), all kept mounted with `v-show` so drafts and in-flight UI state survive navigation. Light, dark and system themes use the existing `--app-*` tokens. Layout keeps bounded inner scrolling, a sticky Generate action dock at the `1024x720` minimum, and Library filter/inspector overlays at narrow width. See [visual design](DESIGN.md), [architecture](docs/ui-redesign-architecture.md) and [implementation plan](docs/ui-redesign-plan.md).

The four earlier image providers remain, and the Colab API provider is added. Provider and custom endpoint configuration, history/cache, favourites, bulk actions, loupe, reference images, styles, metadata with optional strip on export, and upscaling are preserved. The image stage keeps fit-to-container, wheel zoom, drag pan, double-click reset and its `ResizeObserver` scaling.

**Create declutter.** Create opens with a compact top bar holding a read-only `Scratchpad on (Pos+Neg)` / `Scratchpad off (Off)` chip and a `Saved prompt` toggle. The chip reflects `scratchpadStore.hasAnyActive` and `activeSummaryLabel`; its `Edit` action opens the Scratchpad workspace and it never toggles or edits scratchpad content. The saved-prompt inspector appears when an image or group is selected or from the toggle, the session prompt list appears when the current session has prompt groups, and the history panel appears when a group is selected. All three use `v-show`, so they stay mounted: the history panel hosts the app's only confirm dialog and one toast host. The left sidebar collapses its second grid row while the prompt list is hidden. Negative prompt, Style and Advanced settings are closed-by-default disclosures with the same controls and test ids. The empty stage shows a short placeholder and an `Open library` link, with no fabricated counts or status.

Optional **model-aware prompt improvement** ships in Create: an **Improve prompt** button, an **AI info** control, and an editable review pane showing the original text, the suggestion, the image target and the profile used. The FreeLLM text model (default `auto`) is set in **Settings > Generation** and persisted in `freellmStore.improvementTextModel`; it never affects image-model selection. The first Improve click sends nothing: it opens a bounded inline disclosure naming the configured host (`freellmStore.endpointHost`), the `Authorization` header that carries the saved FreeLLM key, and the transmitted fields (a fixed system instruction, the positive draft, a safe model-family label plus profile guidance, and the model/stream/max_tokens controls). `Continue and improve` then sends one request, and AI info stays available afterward. Accepting a suggestion replaces only the positive draft. It never generates an image or switches the image provider. The reference PNGs in `docs/ui-redesign-reference/` are illustrative mockups, not screenshots or claims about live state.

The app selects guidance using the effective image target, but most profiles describe a verified provider adapter rather than unique behavior of every underlying model. Unknown or automatically routed targets use a labelled generic fallback. Do not assume a suggestion is optimized for an opaque model or guaranteed to improve results.

### Documentation status

| Document | Status as of 2026-12-04 |
| --- | --- |
| [Product](PRODUCT.md), [Design](DESIGN.md), [UI architecture](docs/ui-redesign-architecture.md), [scratchpad design](docs/scratchpad-design.md) | Current product and behavior reference, subject to the limitations in the audit. |
| [Independent UI audit](docs/ui-redesign-audit-2026-12-03.md), [bug inventory](BUGS.md) | Findings and their verification status. |
| [UI implementation plan](docs/ui-redesign-plan.md) | Implementation record; later audit results are linked from it. |
| [Colab API setup](docs/colab-api-setup.md), [Colab architecture](docs/moss-colab-desktop-architecture.md), [Colab implementation plan](docs/moss-colab-desktop-implementation-plan.md) | Implemented, not yet verified on a live Google account; automated tests only. |
| [Architecture review](ARCHITECTURE-REVIEW.md), [stabilization plan](PLAN.md), [Colab plan](docs/pepper0-colab-plan.md), [OpenCode handoff](docs/opencode-ui-redesign-handoff.md) | Historical records, not current release instructions. |
| [Space template](docs/HF_FLUX_SPACE_TEMPLATE.md), [Anime4K note](public/weights/anime4k/README.md) | Feature-specific references; actual provider availability and policy may change. |
| [Project instructions](AGENTS.md) | Rules, not editable as part of documentation drift without their own approval. The known credential fallback conflicts with the stated policy and remains open. |

![Main UI](https://github.com/manh9011/Perchance-T2I-Desktop/blob/master/assets/main_ui.PNG?raw=true)

## ✨ Supported Providers (5 Backends)

The active backend is chosen in **Manage Providers** (`ModelManager.vue`) and stored in `generatorStore.config.provider`. Custom HTTP endpoints and the manual Colab notebook rows are managed in the **Endpoints & Colab Notebooks** section of that dialog. The Colab API provider has its own **Google account** group in Settings.

### 1. Community Proxy, Colab Notebooks and Custom Endpoints (`proxy`)

- Built-in `zimage` and `flux` models through the bundled Cloudflare worker proxy (no key required), plus any **custom HTTP/JSON endpoint** with `{prompt}`, `{negative}`, `{seed}`, `{width}`, `{height}`, `{cfg}` style placeholders. Endpoints users already created are unchanged.
- **Colab notebooks (manual).** The retired third-party Python bridge is not supported and will not return. The bridge, model registry, MOSS adapter under `colabimageapi`, its five Tauri commands, the Civitai token controls, the execution-mode selector, paid compute-unit and eligibility messages, the repository folder, shared-session and preload toggles, the old Start, Stop and Check Health buttons, the registry health table, logs and bridge diagnostics remain removed. A Civitai key already saved in Windows Credential Manager is not deleted or changed; the app no longer has a control for it. Three bridge-only endpoint templates (Pepper0, OpenAI images and Direct Image Stream) were removed because they hard-coded the retired local server. Separately, the app now offers the official-API provider in section 5. That provider controls only a standard T4 runtime it created and can prove it owns, with no tunnel, browser automation, proxy or altered request. [Google's Colab FAQ](https://research.google.com/colaboratory/faq.html#resource-limits) (checked 2026-12-04) still describes resource limits for managed runtimes running free of charge; its applicability to this workload remains a policy question, and the provider is not claimed to be policy-cleared.
- **Supported workflow.** Choose **MOSS-Image** or **JANKU** in the app, enter the prompt and settings, prepare the notebook values, open the notebook link, paste each value into the notebook form field with the same name, run the cell manually, download the image, then import it into the app. Preparing values only copies text. It never means Colab started, a model loaded or an image was generated.
- **MOSS default.** The default Colab notebook entry is MOSS-Image; a fresh install still starts on the non-Colab built-in model and is never switched to a Colab notebook entry or the Colab API provider. The three legacy model ids (`colab-zimage-turbo`, `colab-qwen-image-2-1`, `colab-minimax-h3-image`) resolve to MOSS-Image. An existing explicit JANKU selection is preserved, a saved selection that is not a Colab notebook model (a built-in model, a custom endpoint or another provider) is never switched to Colab, and historical prompt groups are not rewritten.
- **MOSS notebook contract** (user notebook revision `7041db27`). The text-to-image cell "3. MOSS-Image Text-to-Image Generation" takes `MODEL_CHOICE` ("SFT (instruction-tuned)" or "Base (raw)"), `PROMPT`, `NEGATIVE_PROMPT`, `WIDTH`/`HEIGHT` (512 to 2048, steps of 16), `LORA_FILENAME` (`None`, `auto` or an L2-safe `.safetensors` filename), `LORA_STRENGTH` (0 to 2), `STEPS` (slider 10 to 50), `CFG` (a number field with no range limit), `SAMPLER_NAME` (`er_sde`, `euler`, `euler_ancestral`, `dpmpp_2m`, `dpmpp_sde`, `dpmpp_2m_sde`, `uni_pc`, `res_multistep`, `lcm`), `SCHEDULER` (`simple`, `normal`, `karras`, `exponential`, `sgm_uniform`, `ddim_uniform`, `beta`), `SEED` (0 means random), `ENABLE_SLG` and `AUTO_DOWNLOAD`. The edit cell "4. MOSS-Image Edit" takes `UPLOAD_SOURCE_IMAGE`, `MODEL_CHOICE`, `EDIT_INSTRUCTION`, `NEGATIVE_PROMPT`, `LORA_FILENAME`, `LORA_STRENGTH`, `STEPS`, `CFG` (the notebook recommends 4.0), `SEED` (0 means random) and `AUTO_DOWNLOAD`; it has no size, sampler, scheduler or SLG field. The notebook form fields are single-line, so a prompt with line breaks gets a single-line copy variant. The app warns instead of silently changing a setting the notebook does not support. Because the MOSS notebook cells assign their own values, the app offers each field with its own Copy button rather than one paste-in Python block. The real seed is only printed in the notebook, so the app cannot know it unless the user types it or the file carries it.
- **JANKU (unverified).** JANKU remains selectable as a manual notebook workflow with its own CFG, steps, LoRA strength and auto `pepper0` trigger settings. Its field names were not checked against the JANKU notebook in this task, and the UI labels it Unverified. The JANKU flow is not claimed to work end to end.
- **Imported image metadata.** PNG files are checked for embedded metadata: the app's own `Perchance_*`/`MOSS_*` keys, or a ComfyUI workflow `prompt` chunk carrying the KSampler seed, steps, CFG, sampler and scheduler. Values read from the file are labelled as read from the file. Without embedded values, the user may confirm the prepared notebook values, which are then labelled user-confirmed. Otherwise values are labelled unknown. A seed entered in the app is never labelled server-provided. JPEG and WebP carry no metadata this app can read, so they import with unknown values unless the user confirms the handoff; their original bytes are kept. Old images and snapshots stay readable. Whether a real notebook output carries a ComfyUI `prompt` chunk has not been verified with a live file.
- **Runtime cache.** The notebook stores downloaded models under `/content/ComfyUI` on the Colab runtime, not on Google Drive. The files are reused while the same runtime keeps running. A reset, "Disconnect and delete runtime", or Colab recycling the runtime removes them, and they are downloaded again on the next run. This is read from the notebook source and the Colab FAQ; timings and persistence were not measured. The retired local bridge cache does not apply. The Colab API provider uses the same ephemeral-runtime behavior: its downloads live only on its own runtime and are not cached across runtimes.
- The separate **MOSS Hugging Face Spaces** provider (`moss`), Pollinations, FreeLLM (image and prompt improvement), the built-in proxy worker, custom HTTP endpoints, Real-ESRGAN upscaling, PNG metadata and strip-on-export, Library, the scratchpad merge order (`draft -> scratchpad -> style -> payload`), translation, and the draft and per-model settings are unchanged. The MOSS Hugging Face Spaces provider does not use a Colab notebook.

### 2. Pollinations Direct (`pollinations`)

- Direct authenticated generation against `gen.pollinations.ai`.
- Bundled model IDs: `flux`, `black-forest-labs/flux.2-klein-4b`, and `tongyi-mai/z-image-turbo`, plus any custom model ID.
- `safe=false` unfiltered toggle, logo suppression, and optional prompt enhancement.
- API key storage prefers **Windows Credential Manager**. If keyring access fails, the app can write a plaintext JSON fallback under app-local data; environment variables are also supported. Keys are not stored in `localStorage` or exported config.

### 3. FreeLLMAPI (`freellm`)

- Self-hosted or cloud **FreeLLMAPI router** integration (`POST /v1/images/generations`).
- Model catalog sync through dashboard login (`/api/media`) or manual JSON/ID import.
- Bearer key storage prefers **Windows Credential Manager**. If keyring access fails, the app can write a plaintext JSON fallback under app-local data; environment variables are also supported.
- FreeLLMAPI has no negative-prompt channel, so the UI dims the negative field for this backend.

### 4. HF Spaces / Gradio ZeroGPU (`moss`)

- Multi-profile **Gradio 6 SSE client** (`/gradio_api/call/generate` + event stream, cancellable).
- **MOSS-Image-SFT** 9-argument profile with `Draft (3-step)`, `Fast (6-step)`, and `Quality CFG` modes, plus a client-side **ZeroGPU quota ledger** and pre-flight reservation guard.
- **Generic Gradio Spaces** (`gradio_generic`) with `/gradio_api/info` auto-probe, so private Flux / SDXL ZeroGPU Spaces work through the same tab. Template: [`docs/HF_FLUX_SPACE_TEMPLATE.md`](docs/HF_FLUX_SPACE_TEMPLATE.md).
- Hugging Face token storage prefers **Windows Credential Manager**. If keyring access fails, the app can write a plaintext JSON fallback under app-local data; environment variables are also supported.

### 5. Colab API, app-owned T4 (`colab`)

- A distinct provider, **Colab API (MOSS, app-owned T4)**, uses Google's official Colab API. It runs MOSS-Image text-to-image with the **SFT** or **Base** variant. LoRA selection and image edit are not part of this release.
- Sign in under **Settings > Google account** with a local Google OAuth Desktop app client JSON. The system browser completes an authorization-code flow with PKCE, a random state value and a temporary loopback listener. The refresh credential is stored only in a separate Windows Credential Manager entry, never in a file. See [Colab API setup](docs/colab-api-setup.md).
- The app requests a standard T4, never a high-memory runtime. It controls only a runtime it created and recorded in its local ownership journal, and never stops, attaches to or deletes a runtime created in Colab by the user. The manual notebook, manual JANKU and HF Spaces providers are unchanged.
- The UI shows a provisional 10-minute allocation window, measured separately from download and model loading, with real elapsed time and real download bytes. Setup and the first model load can take much longer than 10 minutes. Downloads live on the runtime's disk and are lost when it is deleted or recycled, so a new runtime is a cold start.
- **Stop** asks for confirmation, deletes the app-owned runtime and reports stopped only after a follow-up status check. An unclear result is shown as cleanup pending with the runtime ID. Closing the app while it owns a runtime asks whether to stop it.
- Implemented, **not verified on a live Google account**. Automated tests use mock servers and jsdom. Real sign-in, T4 allocation, kernel execution, MOSS download and loading, generation, retrieval, deletion, the close prompt with a live runtime, DPI scaling and another machine have not been tested.

## 🧰 Key Workspace & Craft Features

- **Sample Images Folder (Image-to-Image / Reference Edits)**: point the app at a folder of reference images and attach them to a generation. Enabled for verified **Pollinations Direct `/v1/images/edits`** models such as **`FLUX.2 Klein 4B`**, and for **`Colab MOSS-Image` (`colab-moss-image`, 1 reference image for the notebook's `4. MOSS-Image Edit` cell)**, with **Rotate (1/img)** and **Pack up to `max_reference_images`** feed modes (explicitly disabled on JANKU). Reference bytes go to the backend for Pollinations; for MOSS-Image the selected file is uploaded manually through `UPLOAD_SOURCE_IMAGE` in the notebook. Reference bytes never enter saved snapshots.
- **Persistent Cross-Session Prompt Scratchpad**: context persists across sessions and app restarts in `scratchpadStore.ts`. Create shows only a compact read-only summary chip (an accurate Pos+Neg / Pos / Neg / Off state) whose `Edit` action opens the dedicated `ScratchpadWorkspace.vue`; all editing happens there through `ScratchpadPanel.vue`. Independent enable toggles, Prepend/Append placement, parallel Vietnamese (`vi -> en`) auto-translation, a dual-highlighted Final Prompt / Negative preview (`.highlight` + `.highlight-scratchpad`), and isolated snapshot provenance so `Use as draft` and `Restore all settings` never duplicate scratchpad tokens are unchanged.
- **On-Demand Saved Prompt Dock & Portable PNG Metadata**: `SavedPromptDock.vue` appears when an image or prompt group is selected, or from the Create top-bar `Saved prompt` toggle. It provides `Copy`, `Use as draft`, `Restore all settings`, and inspection of external PNG/WebP files plus sidecars. Lossless PNG `tEXt` / `iTXt` embedding for `MOSS_*` and `Perchance_*` keys, with optional metadata stripping on export, is unchanged.
- **Browse Images Workspace & Session Isolation**: startup runs `startFreshCreateSession()` so Create stays uncluttered while history is preserved. The dedicated 3-pane `BrowseImagesView.vue` library offers faceted filters (Session Scope, Provider, Model, Aspect Ratio, Search), a responsive masonry grid, a full-screen Loupe viewer with filmstrip, bulk favorite/delete/clear-prior-sessions actions, and one-click settings restore.
- **Dark / Light / System Theme & Zero-Scrollbar Auto-Scaled Viewport**: semantic `--app-*` surface palette (`themeStore.ts`), `1280x860` default window with a `1024x720` minimum, no horizontal or vertical shell scrollbars, and a `ResizeObserver`-backed auto-scaled image stage (`ImagePreview.vue`) that fits portrait, square, and landscape images at a 100% baseline with wheel zoom, drag pan, and double-click reset.
- **Hardware Upscaling**: desktop **RealESRGAN** (`realesrgan.exe` with Vulkan GPU selection) and browser **WebSR** (WebGPU), both launched from the preview dialog.

Styles, custom styles, prompt history, favorites, and translation behave as before; the fork keeps `No Style`, the 68 built-in styles, and the style manager.

## 🛠️ Tech Stack

| Layer | Choice |
| --- | --- |
| Desktop shell | Tauri v2 (Rust) |
| Frontend | Vue 3.5 Composition API + TypeScript ~5.6 |
| State | Pinia 2 (localStorage persistence plugin) |
| UI | PrimeVue 4 + `@primevue/themes` Aura, PrimeIcons |
| Styling | Vanilla CSS with `--app-*` design tokens |
| Images | Cache Storage (`image-history-v1`), PNG chunk metadata |
| Secrets | `keyring` (Windows Credential Manager), with app-local JSON fallback and environment-variable support |
| Tests | Vitest 5 + jsdom + `@vue/test-utils` |

## 🚀 Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) 18+
- [Rust](https://www.rust-lang.org/tools/install) stable, `1.77.2` or newer
- [WebView2](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (Windows)
- Windows 11 to reproduce the portable release below

### Install and run

```bash
npm install
npm run dev          # Vite only, http://localhost:1420
npm run tauri dev    # desktop app (Rust + Vite)
```

### Tests and type checks

```bash
npm test                                     # Vitest suite; counts change, see the release verification record
npx vue-tsc --noEmit                         # project type check
npx vue-tsc --noEmit -p tsconfig.app.json    # frontend type check
```

The authoritative gate results are recorded in the release verification section of [docs/ui-redesign-plan.md](docs/ui-redesign-plan.md). Test counts are deliberately omitted because they change; run the suite for the current number.

## 📦 Portable Windows Release

The portable Windows release is a folder, not an installer. The current verified build is `release-portable/perchance-2026-12-05-colab-api/`; its exact executable hash, size and the checks that were run are recorded in the release verification section of [docs/ui-redesign-plan.md](docs/ui-redesign-plan.md). The Colab API provider is included in that build but has not been verified against a live Google account. The release uses the x86-64-v3 CPU baseline and must not contain credentials, OAuth state, model downloads or user data. A new build must not include the retired Colab bridge. All dated historical builds were removed on 2026-12-05 so that one verified build remains; an empty, access-denied leftover folder (`perchance-2026-12-04-manual-colab-audited`) could not be deleted without changing its permissions and is reported in the release verification section.

### Build the executable

In a disposable or separately approved staging copy, run `npm run build` first. It empties and rewrites that copy's `dist/` and may update its TypeScript build-info files. Do not run it over existing user-owned outputs without approval. The embedded frontend is read from the staging copy's `../dist`:

```powershell
$env:RUSTFLAGS = "-C target-cpu=x86-64-v3"
$env:CARGO_TARGET_DIR = "$env:TEMP\perchance-portable-target"
cargo build --release --features custom-protocol --manifest-path src-tauri/Cargo.toml
Remove-Item Env:RUSTFLAGS, Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
```

Use a fresh `CARGO_TARGET_DIR` so an existing `src-tauri\target\release\perchance-t2i.exe` is never overwritten. The repository's default Tauri bundling is disabled; the CI workflow performs checks only and does not publish installers.

`x86-64-v3` requires AVX2, BMI1/BMI2, FMA and LZCNT. Many Intel Haswell-era and AMD Zen-era CPUs support this baseline, but compatibility on a particular other machine has not been tested. Do **not** use `target-cpu=native`: it encodes this build machine's CPU features and can fault elsewhere. `--features custom-protocol` is mandatory, because a bare `cargo build --release` omits the embedded `../dist` bundle and falls back to `devUrl` (`http://localhost:1420`).

Output: `$env:CARGO_TARGET_DIR\release\perchance-t2i.exe`. Copy that file into the new portable folder.

### Assemble the folder

Assemble a new, clearly named folder such as `release-portable-v2\`, or a sibling of it, without overwriting an existing release. Carry these items from the current `release-portable\` folder (the reference layout) and from the fresh build:

- `perchance-t2i.exe`
- `realesrgan\` (the upscaler executable, `models\` weights and its bundled runtime DLLs)
- `portable-launcher.ps1` from `scripts/portable-launcher.ps1` (not the legacy root-level copy)
- the portable `README.md`
- optionally the whole folder as a ZIP (the 2026-12-03 release was folder-only, no ZIP)

Excluded (never package these): credentials or tokens, user data such as `localStorage` and the image history cache, generated images, downloaded model caches, virtual environments, `.env` files and machine-specific OAuth state. The retired `colabimageapi` folder is not needed and must not be added to a new portable folder; the preserved 2026-12-03 folder still contains it as a historical artifact.

### Prerequisites the folder checks or documents

- Microsoft Edge WebView2 Runtime. A Windows prerequisite, not bundled.
- No Python, virtual environment or `colabimageapi` folder is required. Google sign-in is optional and is used only by the Colab API provider. Manual Colab notebooks are opened and run in the user's browser.

### Test the folder

Copy the folder to a separate path that **contains spaces** (for example `D:\My Apps\perchance-portable`) and launch `portable-launcher.ps1`. No clean-machine or second-PC run has been performed, so cross-machine operation is unverified. See the `README.md` shipped inside the assembled folder for its own notes.

### Release profile

`src-tauri/Cargo.toml` already ships an optimized release profile:

```toml
[profile.release]
opt-level = 3
lto = "thin"          # cross-crate inlining without fat LTO's full-graph cost
codegen-units = 1
panic = "abort"       # no catch_unwind recovery path in the app
strip = "symbols"     # MSVC debug info otherwise bloats the exe
```

## ✅ Tested scope and outstanding limitations

| Claim | Evidence status |
| --- | --- |
| Automated gates: `npx vue-tsc --noEmit`, `npx vue-tsc --noEmit -p tsconfig.app.json`, `npm test`, `npm run build`, `cargo test --manifest-path src-tauri/Cargo.toml` | Gate results for the recorded release were passed on this machine; exit codes are in the Release verification section of the plan. Test counts are deliberately omitted because they change. This documentation pass did not re-run the gates. |
| Colab API provider | Covered by focused Vitest and Rust mock-server tests (provider defaults, runtime states, ownership, retries, settings, metadata, generation and cancellation). No live Google account, runtime or image check has been made. |
| Live FreeLLM text: `GET /v1/models` HTTP 200 (1254 entries, `auto` present) and `POST /v1/chat/completions` HTTP 200 (text model `Qwen3.8-Flash-Next`, one choice, non-empty content, `usage` present) | Verified **once**, with the already configured Credential Manager key. No key or body was logged. |
| Exact `stream:false` + `max_tokens:512` request payload | Covered by Rust mock-server tests. The exact runtime combination was **not** re-verified with a second live call. |
| Native WebView2 geometry and themes | Checked over CDP on the real `tauri.localhost` page at 1280x860 and a 1024x720 window: zero document overflow, Generate visible and unclipped, all four workspaces mounted, light/dark/system switching and computed WCAG contrast >=5.19:1 light and >=6.24:1 dark. Not a DPI, screen-reader or live-provider test. |

Natively checked, with limits: real WebView2 geometry at 1280x860 and 1024x720 (zero document overflow, Generate visible and unclipped), all four workspaces mounted, light/dark/system switching and computed WCAG contrast. This is not a DPI, screen-reader or live-provider test. The full record is in the release verification section of [docs/ui-redesign-plan.md](docs/ui-redesign-plan.md).

Not verified and not claimed:

- Real Windows DPI scaling, high scaling factors and enlarged system text.
- Live image generation on each of the five providers.
- Real Colab API sign-in and token refresh, T4 allocation, kernel command execution, MOSS download and loading, image generation and retrieval, runtime deletion, and the close prompt with a live runtime.
- A live manual MOSS-Image or JANKU notebook run, real notebook output metadata, cache timings and persistence, and the JANKU notebook field names.
- Real-ESRGAN GPU upscaling, on this or any other machine.
- Portable operation on a different computer (no clean-machine test).
- Real screen-reader behaviour. ARIA roles, labels and focus order are asserted in tests, which is not a screen-reader run.
- HTTP-level cancellation of an in-flight improvement request. Late responses are ignored and the UI invalidates them, but the request is not aborted mid-flight.
- A second live check of the exact `stream:false` + `max_tokens:512` payload.

## 🔐 Known security issues

Reported to the user, who chose to leave the legacy credential behaviour unchanged for this task. Listed for transparency; nothing here is a recommendation to change it now.

- **Credential fallback order and writes.** `src-tauri/src/secrets.rs` resolves a token from Windows Credential Manager, then a legacy plaintext JSON fallback file, then environment variables (`resolve_token`, lines 104 to 130). `set_token()` (lines 148 to 172) actively writes that plaintext file when the keyring write fails, so it is a live write path, not only a legacy read path. This conflicts with the Credential Manager-only rule stated elsewhere in this repository.
- **Filesystem capability.** `src-tauri/capabilities/default.json` grants `fs:write-all`.
- **WebView CSP.** `src-tauri/tauri.conf.json` sets `"csp": null`, so no Content-Security-Policy is applied.
- **Arbitrary custom host.** The `custom_http_request` command accepts arbitrary hosts, which is what makes user-supplied endpoints work.

## 📸 Screenshots (upstream)

![Main UI](https://github.com/manh9011/Perchance-T2I-Desktop/blob/master/assets/main_ui.PNG?raw=true)
![Style Manager UI](https://github.com/manh9011/Perchance-T2I-Desktop/blob/master/assets/stylemgr_ui.png?raw=true)
![Upscale UI](https://github.com/manh9011/Perchance-T2I-Desktop/blob/master/assets/upscale_ui.png?raw=true)
![Prompt UI](https://github.com/manh9011/Perchance-T2I-Desktop/blob/master/assets/prompt_ui.png?raw=true)

## 📄 License

This project is licensed under the [MIT License](LICENSE).

---

## Credit

- Idea by [Perchance](https://perchance.org/ai-text-to-image-generator)
- Model Z-Image Turbo by [Pollination](https://pollinations.ai)
- Model SXDL & Flux Schnell by [Cloudflare AI](https://www.cloudflare.com)
- Static Web Hosting [Vercel](https://vercel.com)
- Api Gateway [Cloudflare](https://www.cloudflare.com)
- MOSS Image and ZeroGPU client patterns by MOSS Studio

Developed with ❤️ by [manh9011](https://github.com/manh9011).
