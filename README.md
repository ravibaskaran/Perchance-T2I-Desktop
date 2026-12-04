# Perchance T2I Desktop

[![Windows checks](https://github.com/ravibaskaran/Perchance-T2I-Desktop/actions/workflows/tauri-build.yml/badge.svg)](https://github.com/ravibaskaran/Perchance-T2I-Desktop/actions/workflows/tauri-build.yml)
![License](https://img.shields.io/github/license/manh9011/Perchance-T2I-Desktop)
![Version](https://img.shields.io/badge/version-2.0.2-blue.svg)
![Rust](https://img.shields.io/badge/rust-v1.77.2+-orange.svg)
![Vue](https://img.shields.io/badge/vue-v3.5+-green.svg)

Multi-backend desktop AI image studio for Windows, forked from [manh9011/Perchance-T2I-Desktop](https://github.com/manh9011/Perchance-T2I-Desktop). Built with **Tauri v2**, **Rust**, **Vue 3**, **TypeScript**, **Pinia**, and **PrimeVue 4**. The fork adds four interchangeable generation backends, a persistent prompt scratchpad, portable PNG prompt metadata, a dedicated Browse Images workspace, and a portable Windows 11 release folder.

### UI redesign (implemented)

The redesign is **implemented**: one navigation shell with four workspaces (Create, Library, Scratchpad, Settings), all kept mounted with `v-show` so drafts and in-flight UI state survive navigation. Light, dark and system themes use the existing `--app-*` tokens. Layout keeps bounded inner scrolling, a sticky Generate action dock at the `1024x720` minimum, and Library filter/inspector overlays at narrow width. See [visual design](DESIGN.md), [architecture](docs/ui-redesign-architecture.md) and [implementation plan](docs/ui-redesign-plan.md).

All four image providers, provider and custom endpoint configuration, history/cache, favourites, bulk actions, loupe, reference images, styles, metadata with optional strip on export, and upscaling are preserved. The image stage keeps fit-to-container, wheel zoom, drag pan, double-click reset and its `ResizeObserver` scaling.

**Create declutter.** Create opens with a compact top bar holding a read-only `Scratchpad on (Pos+Neg)` / `Scratchpad off (Off)` chip and a `Saved prompt` toggle. The chip reflects `scratchpadStore.hasAnyActive` and `activeSummaryLabel`; its `Edit` action opens the Scratchpad workspace and it never toggles or edits scratchpad content. The saved-prompt inspector appears when an image or group is selected or from the toggle, the session prompt list appears when the current session has prompt groups, and the history panel appears when a group is selected. All three use `v-show`, so they stay mounted: the history panel hosts the app's only confirm dialog and one toast host. The left sidebar collapses its second grid row while the prompt list is hidden. Negative prompt, Style and Advanced settings are closed-by-default disclosures with the same controls and test ids. The empty stage shows a short placeholder and an `Open library` link, with no fabricated counts or status.

Optional **model-aware prompt improvement** ships in Create: an **Improve prompt** button, an **AI info** control, and an editable review pane showing the original text, the suggestion, the image target and the profile used. The FreeLLM text model (default `auto`) is set in **Settings > Generation** and persisted in `freellmStore.improvementTextModel`; it never affects image-model selection. The first Improve click sends nothing: it opens a bounded inline disclosure naming the configured host (`freellmStore.endpointHost`), the `Authorization` header that carries the saved FreeLLM key, and the transmitted fields (a fixed system instruction, the positive draft, a safe model-family label plus profile guidance, and the model/stream/max_tokens controls). `Continue and improve` then sends one request, and AI info stays available afterward. Accepting a suggestion replaces only the positive draft. It never generates an image or switches the image provider. The reference PNGs in `docs/ui-redesign-reference/` are illustrative mockups, not screenshots or claims about live state.

The app selects guidance using the effective image target, but most profiles describe a verified provider adapter rather than unique behavior of every underlying model. Unknown or automatically routed targets use a labelled generic fallback. Do not assume a suggestion is optimized for an opaque model or guaranteed to improve results.

### Documentation status

| Document | Status as of 2026-12-03 |
| --- | --- |
| [Product](PRODUCT.md), [Design](DESIGN.md), [UI architecture](docs/ui-redesign-architecture.md), [scratchpad design](docs/scratchpad-design.md) | Current product and behavior reference, subject to the limitations in the audit. |
| [Independent UI audit](docs/ui-redesign-audit-2026-12-03.md), [bug inventory](BUGS.md) | Findings and their verification status. |
| [UI implementation plan](docs/ui-redesign-plan.md) | Implementation record; later audit results are linked from it. |
| [Architecture review](ARCHITECTURE-REVIEW.md), [stabilization plan](PLAN.md), [Colab plan](docs/pepper0-colab-plan.md), [OpenCode handoff](docs/opencode-ui-redesign-handoff.md) | Historical records, not current release instructions. |
| [Colab bridge guide](colabimageapi/README.md), [Space template](docs/HF_FLUX_SPACE_TEMPLATE.md), [Anime4K note](public/weights/anime4k/README.md) | Feature-specific references; actual provider availability and policy may change. |
| [Project instructions](AGENTS.md), [bridge requirements](colabimageapi/requirements.txt) | Rules and dependency input, not editable as part of documentation drift without their own approval. The known credential fallback conflicts with the stated policy and remains open. |

![Main UI](https://github.com/manh9011/Perchance-T2I-Desktop/blob/master/assets/main_ui.PNG?raw=true)

## ✨ Supported Providers (4 Backends)

The active backend is chosen in **Manage Providers** (`ModelManager.vue`) and stored in `generatorStore.config.provider`. Custom HTTP endpoints are managed in the **Local Colab & Endpoints** section of that dialog.

### 1. Community Proxy & Local Colab (`proxy`)

- Built-in `zimage` and `flux` models through the bundled Cloudflare worker proxy (no key required), plus any **custom HTTP/JSON endpoint** with `{prompt}`, `{negative}`, `{seed}`, `{width}`, `{height}`, `{cfg}` style placeholders.
- **Integrated multi-model Colab registry & Free-Tier Notebook Handoff (`colabimageapi/`)**: registers **`colab-pepper0-janku`** (`JANKU v5` + `Pepper0 Illustrious v1.1`, `1024x1024`, `30` steps, `CFG 5.0`, LoRA `0.7`, auto `pepper0` trigger) and **`colab-moss-image`** (ComfyUI `SFT`/`Base`, `euler`/`dpmpp_2m`/`dpmpp_2m_sde`/`uni_pc`, `simple`/`normal`/`karras`/`beta`, SLG toggle, L2-validated `.safetensors` LoRA, 1-image Cell 4 Edit).
- **Colab policy compliance (Path B1):** [Google's Colab FAQ](https://research.google.com/colaboratory/faq.html#resource-limits) restricts remote control and notebook-UI bypass on free managed runtimes without compute units. On Colab Free Tier, the desktop app defaults to **Notebook Handoff & PNG Import** (copying validated cell parameters for your browser notebook and importing generated PNGs into Library with preserved metadata), while the local `:2504` bridge enforces pre-flight eligibility (`403` on Free Tier) and session-ownership protection (`409` instead of terminating user-owned VMs).
- Uses lazy NVMe caching by default with eager preload fallback (`--preload-weights` / `Preload Weights`), serializes requests via `runWithColabLock`, supports `POST /api/switch` and `POST /api/cancel`, and passes `CIVITAI_API_TOKEN` ephemerally for JANKU (`src-tauri/src/secrets.rs`). Ephemeral VM storage (`/content/`) resets when a Colab runtime disconnects.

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

## 🧰 Key Workspace & Craft Features

- **Sample Images Folder (Image-to-Image / Reference Edits)**: point the app at a folder of reference images and attach them to a generation. Enabled for verified **Pollinations Direct `/v1/images/edits`** models such as **`FLUX.2 Klein 4B`**, and for **`Colab MOSS-Image` (`colab-moss-image`, 1 reference image for Cell 4 Edit)**, with **Rotate (1/img)** and **Pack up to `max_reference_images`** feed modes (explicitly disabled on JANKU). Reference bytes go to the backend (or filename hints to Notebook Handoff) and never into saved snapshots.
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

The release is a **portable folder**, not an installer. MSI and NSIS bundling is disabled by default and no installer was built for this task. The declutter build is in `release-portable/perchance-2026-12-03-declutter-1602/` (23 files, 76,283,064 bytes; exe 23,372,800 bytes; SHA256 `3667CFC5F8712F82BA86E449DCE8D3319FBF0A6BE9D8F47CA238436746414C9F`; x86-64-v3 baseline). The folder name is a task label; the executable was rebuilt 2026-12-04 00:45 UTC after the independent QA fixes so that it embeds the final frontend. Its startup was smoke-tested from a path containing spaces at 1280x860 and 1024x720 in light, dark and system themes over CDP; generation, GPU upscaling and operation on another machine were not verified. The earlier `release-portable/perchance-latest-2026-12-03-1715/` (76,281,002 bytes) is preserved. Existing `dist/` and `release-portable/` artifacts are retained, not disposable: do not delete or overwrite them without explicit approval.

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
- `colabimageapi\` (bridge source, requirements and setup helpers such as `setup_venv.bat`)
- `portable-launcher.ps1` from `scripts/portable-launcher.ps1` (not the legacy root-level copy)
- the portable `README.md`
- optionally the whole folder as a ZIP (the 2026-12-03 release was folder-only, no ZIP)

Excluded (never package these): credentials or tokens, user data such as `localStorage` and the image history cache, generated images, downloaded model caches, virtual environments, `.env` files and machine-specific OAuth state.

### Prerequisites the folder checks or documents

- Microsoft Edge WebView2 Runtime. A Windows prerequisite, not bundled.
- Python 3.12 or later, only for the optional Colab bridge.
- Bridge setup run on the target machine through `colabimageapi\setup_venv.bat`, never a copied `.venv`.
- Google sign-in through the Colab CLI's normal OAuth flow when prompted.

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
| Automated gates: `npx vue-tsc --noEmit`, `npx vue-tsc --noEmit -p tsconfig.app.json`, `npm test`, `npm run build`, `cargo test --manifest-path src-tauri/Cargo.toml` | Passed on this machine in an isolated staging copy on 2026-12-03. Exit codes are recorded in the Release verification section of the plan; test counts are deliberately omitted there because they change. |
| Live FreeLLM text: `GET /v1/models` HTTP 200 (1254 entries, `auto` present) and `POST /v1/chat/completions` HTTP 200 (text model `Qwen3.8-Flash-Next`, one choice, non-empty content, `usage` present) | Verified **once**, with the already configured Credential Manager key. No key or body was logged. |
| Exact `stream:false` + `max_tokens:512` request payload | Covered by Rust mock-server tests. The exact runtime combination was **not** re-verified with a second live call. |
| Native WebView2 geometry and themes | Checked over CDP on the real `tauri.localhost` page at 1280x860 and a 1024x720 window: zero document overflow, Generate visible and unclipped, all four workspaces mounted, light/dark/system switching and computed WCAG contrast >=5.19:1 light and >=6.24:1 dark. Not a DPI, screen-reader or live-provider test. |

Natively checked, with limits: real WebView2 geometry at 1280x860 and 1024x720 (zero document overflow, Generate visible and unclipped), all four workspaces mounted, light/dark/system switching and computed WCAG contrast. This is not a DPI, screen-reader or live-provider test. The full record is in the release verification section of [docs/ui-redesign-plan.md](docs/ui-redesign-plan.md).

Not verified and not claimed:

- Real Windows DPI scaling, high scaling factors and enlarged system text.
- Live image generation on each of the four providers, including live Google Colab T4 multi-gigabyte JANKU/MOSS cold/warm weight downloads and GPU swap timings.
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
