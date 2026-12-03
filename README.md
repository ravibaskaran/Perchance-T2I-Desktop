# Perchance T2I Desktop

[![Tauri Build](https://github.com/manh9011/Perchance-T2I-Desktop/actions/workflows/tauri-build.yml/badge.svg)](https://github.com/manh9011/Perchance-T2I-Desktop/actions)
![License](https://img.shields.io/github/license/manh9011/Perchance-T2I-Desktop)
![Version](https://img.shields.io/badge/version-2.0.2-blue.svg)
![Rust](https://img.shields.io/badge/rust-v1.77.2+-orange.svg)
![Vue](https://img.shields.io/badge/vue-v3.5+-green.svg)

Multi-backend desktop AI image studio for Windows, forked from [manh9011/Perchance-T2I-Desktop](https://github.com/manh9011/Perchance-T2I-Desktop). Built with **Tauri v2**, **Rust**, **Vue 3**, **TypeScript**, **Pinia**, and **PrimeVue 4**. The fork adds four interchangeable generation backends, a persistent prompt scratchpad, portable PNG prompt metadata, a dedicated Browse Images workspace, and a host-CPU optimized Windows 11 release pipeline.

### Proposed UI redesign

The new design is **planned, not yet implemented**: [visual design and reference renders](DESIGN.md), [proposed architecture](docs/ui-redesign-architecture.md), and [implementation and verification plan](docs/ui-redesign-plan.md). Optional FreeLLM prompt improvement is separate from, and tailored to, the selected image-generation model. The hosted text API's published contract was checked; an authenticated end-to-end test remains outstanding.

![Main UI](https://github.com/manh9011/Perchance-T2I-Desktop/blob/master/assets/main_ui.PNG?raw=true)

## ✨ Supported Providers (4 Backends)

The active backend is chosen in **Manage Providers** (`ModelManager.vue`) and stored in `generatorStore.config.provider`. Custom HTTP endpoints are managed in the **Local Colab & Endpoints** section of that dialog.

### 1. Community Proxy & Local Colab (`proxy`)

- Built-in `zimage` and `flux` models through the bundled Cloudflare worker proxy (no key required), plus any **custom HTTP/JSON endpoint** with `{prompt}`, `{negative}`, `{seed}`, `{width}`, `{height}`, `{cfg}` style placeholders.
- **Integrated headless Colab bridge (`colabimageapi/`)**: launches `pepper0_colab_api.py` on port **2504** headlessly via `google-colab-cli`, running `JANKU v5` + `Pepper0 Illustrious v1.1` LoRA (`1024x1024`, `30` steps, `CFG 5.0`, LoRA `0.7`, auto-prepended `pepper0` trigger) on a free Colab T4 VM with ephemeral `/content/pepper0_runtime` storage.
- Uses lazy weight loading by default with automatic eager preload fallback (`--preload-weights`), serializes requests via `runWithColabLock`, auto-reallocates expired Colab sessions, and passes `CIVITAI_API_TOKEN` ephemerally from **Windows Credential Manager** (documented in [`docs/pepper0-colab-plan.md`](docs/pepper0-colab-plan.md)).

### 2. Pollinations Direct (`pollinations`)

- Direct authenticated generation against `gen.pollinations.ai`.
- Bundled model IDs: `flux`, `black-forest-labs/flux.2-klein-4b`, and `tongyi-mai/z-image-turbo`, plus any custom model ID.
- `safe=false` unfiltered toggle, logo suppression, and optional prompt enhancement.
- API key is stored in **Windows Credential Manager**, never in `localStorage` or exported config.

### 3. FreeLLMAPI (`freellm`)

- Self-hosted or cloud **FreeLLMAPI router** integration (`POST /v1/images/generations`).
- Model catalog sync through dashboard login (`/api/media`) or manual JSON/ID import.
- Bearer key stored in **Windows Credential Manager**.
- FreeLLMAPI has no negative-prompt channel, so the UI dims the negative field for this backend.

### 4. HF Spaces / Gradio ZeroGPU (`moss`)

- Multi-profile **Gradio 6 SSE client** (`/gradio_api/call/generate` + event stream, cancellable).
- **MOSS-Image-SFT** 9-argument profile with `Draft (3-step)`, `Fast (6-step)`, and `Quality CFG` modes, plus a client-side **ZeroGPU quota ledger** and pre-flight reservation guard.
- **Generic Gradio Spaces** (`gradio_generic`) with `/gradio_api/info` auto-probe, so private Flux / SDXL ZeroGPU Spaces work through the same tab. Template: [`docs/HF_FLUX_SPACE_TEMPLATE.md`](docs/HF_FLUX_SPACE_TEMPLATE.md).
- Hugging Face token stored in **Windows Credential Manager**.

## 🧰 Key Workspace & Craft Features

- **Sample Images Folder (Image-to-Image / Reference Edits)**: point the app at a folder of reference images and attach them to a generation. Strictly enabled for verified **Pollinations Direct `/v1/images/edits`** models such as **`FLUX.2 Klein 4B`**, with **Rotate (1/img)** and **Pack up to `max_reference_images`** feed modes. Reference bytes go to the backend and never into saved snapshots.
- **Persistent Cross-Session Prompt Scratchpad**: collapsible two-column Positive / Negative context tray (`ScratchpadPanel.vue` + `scratchpadStore.ts`) that survives session resets and app restarts. Independent enable toggles, Prepend/Append placement, parallel Vietnamese (`vi -> en`) auto-translation, a dual-highlighted Final Prompt / Negative preview (`.highlight` + `.highlight-scratchpad`), and isolated snapshot provenance so `Use as draft` and `Restore all settings` never duplicate scratchpad tokens.
- **Saved Prompt Dock & Portable PNG Metadata**: non-destructive `SavedPromptDock.vue` inspector with `Copy`, `Use as draft`, `Restore all settings`, and inspection of external PNG/WebP files plus sidecars. Lossless PNG `tEXt` / `iTXt` embedding for `MOSS_*` and `Perchance_*` keys, with optional metadata stripping on export.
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
| Secrets | `keyring` crate (Windows Credential Manager) |
| Tests | Vitest 5 + jsdom + `@vue/test-utils` |

## 🚀 Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) 18+
- [Rust](https://www.rust-lang.org/tools/install) stable, `1.77.2` or newer
- [WebView2](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (Windows)
- Windows 11 to reproduce the host-optimized build below

### Install and run

```bash
npm install
npm run dev          # Vite only, http://localhost:1420
npm run tauri dev    # desktop app (Rust + Vite)
```

### Tests and type checks

```bash
npm test                                     # Vitest: 11 spec files, 85 tests
npx vue-tsc --noEmit -p tsconfig.app.json    # frontend type check
```

## 📦 Production Build (Windows 11)

The release is built in two passes: portable `x86-64-v3` installers first, then a host-native standalone executable. Run both from the repository root, in this order.

### Step 1: distributable MSI & NSIS installers (`x86-64-v3`)

```powershell
$env:RUSTFLAGS = "-C target-cpu=x86-64-v3"
npm run tauri build
Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
```

`x86-64-v3` enables AVX2, BMI1/BMI2, FMA, and LZCNT, so the installers run on all modern Windows 11 x86_64 CPUs (Intel Haswell 4th gen and newer, AMD Zen 1 through Zen 5), not only this host:

- `src-tauri\target\release\bundle\msi\perchance-t2i_2.0.2_x64_en-US.msi`
- `src-tauri\target\release\bundle\nsis\perchance-t2i_2.0.2_x64-setup.exe`
- `src-tauri\target\release\perchance-t2i.exe` (still `x86-64-v3` at this point)

### Step 2: host-specific standalone executable (`native` / `znver5`)

Immediately after step 1, rebuild only the unbundled executable for this machine:

```powershell
$env:RUSTFLAGS = "-C target-cpu=native"
cargo build --release --features custom-protocol --manifest-path src-tauri/Cargo.toml
Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
```

`--features custom-protocol` is mandatory because `tauri build` enables `tauri/custom-protocol` automatically, whereas a bare `cargo build --release` without it omits the embedded `../dist` frontend bundle and falls back to `devUrl` (`http://localhost:1420`), so `dist/` must stay in place until step 2 finishes.

On this host (AMD Ryzen AI 7 350 with Radeon 860M) that targets `znver5` with AVX-512. It overwrites `src-tauri\target\release\perchance-t2i.exe` only; the MSI and NSIS files from step 1 remain the portable `x86-64-v3` build. Do not run `npm run tauri build` after step 2, or the installers will be rebuilt for the host CPU.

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
