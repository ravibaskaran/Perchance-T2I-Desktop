# Architecture Review: Perchance-T2I-Desktop

**Scope:** Read-only assessment of `ravibaskaran/Perchance-T2I-Desktop` (forked from `manh9011/Perchance-T2I-Desktop`, commit `HEAD` on `master`) cloned at `E:\tmp\perchance-t2i-desktop-fork`. Zero feature edits were made.

## 1. High-Level Architecture

```mermaid
flowchart LR
  subgraph Frontend["Vue 3 + PrimeVue 4 + Pinia (src/)"]
    UI["App.vue (2-col shell)"]
    CP["ControlPanel.vue"]
    PL["PromptList.vue"]
    IP["ImagePreview.vue"]
    HP["HistoryPanel.vue"]
    SP["StylePicker.vue / StyleManager.vue"]
    MM["ModelManager.vue"]
    GS["generatorStore.ts"]
    MS["modelsStore.ts"]
    SS["stylesStore.ts"]
    PP["persistencePlugin.ts -> localStorage"]
    IC["imageCache.ts -> Cache API"]
    API["textToImageApi.ts"]
  end

  subgraph Desktop["Tauri 2 Rust Backend (src-tauri/src/lib.rs)"]
    CMD_HTTP["custom_http_request (reqwest)"]
    CMD_FS["read_local_file_base64"]
    CMD_ESR["run_realesrgan / get_realesrgan_gpus"]
    PLUGINS["shell, fs, http, dialog plugins"]
  end

  subgraph External["External Endpoints & Local Binaries"]
    W_T2I["https://t2i.manh9011.workers.dev/"]
    W_T2T["https://t2t.manh9011.workers.dev/"]
    TRANS["translate.googleapis.com"]
    FLAGS["flagcdn.com"]
    CUSTOM["Custom HTTP / Colab / OpenAI-compatible"]
    ESR_BIN["realesrgan.exe + models (Windows)"]
  end

  UI --> CP & PL & IP & HP
  CP --> SP & MM & GS & MS
  GS --> PP & IC & API
  MS --> PP
  SS --> PP
  API -->|"Built-in models (fetch)"| W_T2I
  API -->|"Custom models (Tauri)"| CMD_HTTP
  API -->|"Custom models (Web)"| CUSTOM
  CMD_HTTP --> CUSTOM
  CP -->|"Random prompt"| W_T2T
  GS -->|"language == vi"| TRANS
  CP & PL --> FLAGS
  IP -->|"Web upscale"| WEBSR["public/websr.js (WebGPU)"]
  IP -->|"Desktop upscale"| CMD_ESR --> ESR_BIN
```

## 2. Verified Findings by Area

### Startup, Tauri/Rust and Vue Boundaries, State Management
- **Entry points**: `index.html` enables dark mode (`class="p-dark"`), loads `/websr.js` and `/src/main.ts`. `src/main.ts` creates the Vue 3 app, attaches Pinia with `localStoragePlugin`, configures PrimeVue `Aura` theme, and mounts `#app`.
- **UI shell**: `src/App.vue` renders a two-column layout: left sidebar (`ControlPanel.vue` + `PromptList.vue`) and main area (`ImagePreview.vue` + `HistoryPanel.vue`). On mount, `App.vue` calls `store.loadHistoryImages()`.
- **State and persistence**: `src/utils/persistencePlugin.ts` persists the entire state of three Pinia stores (`generator`, `models`, `styles`) into `localStorage` on every mutation. `PromptGroup.images[].path` holds transient `blob:` Object URLs cleared and rehydrated from Cache Storage at startup (`src/stores/generatorStore.ts`).
- **Tauri/Rust boundary**: `src-tauri/src/main.rs` calls `perchance_t2i::run()` in `src-tauri/src/lib.rs`. Rust registers `tauri_plugin_shell`, `tauri_plugin_fs`, `tauri_plugin_http`, and `tauri_plugin_dialog` (capabilities in `src-tauri/capabilities/default.json`) plus four commands:
  - `custom_http_request`: executes arbitrary HTTP requests via `reqwest` (1800s timeout) to bypass WebView CORS for custom endpoints.
  - `read_local_file_base64`: reads local paths (`file://` or raw path) for endpoints returning `local_path`.
  - `run_realesrgan` and `get_realesrgan_gpus`: Windows-only RealESRGAN subprocess wrapper emitting `realesrgan-progress` events.

### Generation UI, Request Construction, Provider Endpoint and Response Flow
- **Important finding on "Perchance"**: Checked-out source does **not** connect to `perchance.org`.
  - Built-in models (`flux`, `zimage`, `turbo` in `src/constants/models.ts`, which even include a `pollenPerImage` cost field) send HTTP `GET` requests from `generateWithBuiltInModel()` (`src/utils/textToImageApi.ts`) to `https://t2i.manh9011.workers.dev/` with query parameters `guidance_scale`, `negative_prompt`, `prompt`, `quality=high`, `width`, `height`, `seed`, and `model`.
  - `README.md` credits Perchance as the "Idea", Pollinations (`Z-Image Turbo`), and Cloudflare AI (`SDXL` and `Flux Schnell`) behind a Cloudflare API gateway. Whether `manh9011.workers.dev` is free, rate-limited, or matches official Perchance output cannot be verified from this repository because worker backend source is absent.
- **Custom model pipeline**: `generateWithCustomModel()` (`src/utils/textToImageApi.ts`) substitutes placeholders (`{prompt}`, `{positive_prompt}`, `{negative}`, `{negative_prompt}`, `{cfg}`, `{guidance_scale}`, arithmetic expressions like `{cfg*2}`, `{seed}`, `{ratio}`, `{aspect_ratio}`, `{width}`, `{height}`, `{size}`) into URL, headers, and payload. In Tauri desktop mode, it routes via `invoke('custom_http_request')`; in web mode, via `fetch()`.
- **Response and error handling**: Supports binary `image/*` responses or JSON extraction (`imageField` plus fallbacks `b64_json`, `data[0].b64_json`, `data[0].url`, `url`, `image`, `local_path`, `data[0].local_path`). On failure (unless `throwOnError: true`), `generateImage()` returns an error SVG (`buildErrorSvgBlob`) instead of failing silently, though `generatorStore.ts` marks it completed unless an exception is thrown.

### Prompt Templates, Style Presets, Model Selection and Parameter Handling
- **Styles**: `src/constants/artStyles.ts` defines 68 built-in styles (`prompt(config)` and `negative(config)` functions); some (`Professional Photo`, `1920s Photo`, `3D Pokemon`, `Painted Pokemon`) use randomized `choose(...)` fragments at call time. `src/stores/stylesStore.ts` adds user-created styles using `{prompt}` and `{negative}` templates.
- **Models**: `src/stores/modelsStore.ts` combines built-in models with `CustomModel` entries and seeds 3 Colab presets (`colab-zimage-turbo`, `colab-qwen-image-2-1`, `colab-minimax-h3-image`) plus presets for OpenAI Images and direct image URLs.
- **Parameters and translation**: `GeneratorConfig` (`src/stores/generatorStore.ts`) tracks `prompt`, `negative`, `artStyle`, `model`, `guidanceScale`, `width`, `height`, `count`, `seed`, `useSeed`, and `language`. Although `ControlPanel.vue` lists 12 languages, `generatorStore.ts` only translates when `config.language === 'vi'`, while `PromptList.vue` renders `us` vs `vn` flags only. Note also `ControlPanel.vue` `previewPrompt` only resolves built-in `artStyles` and omits custom styles from `stylesStore`.

### Image Storage/Cache, History, Gallery, Preview, Export and Metadata
- **Storage**: Images are stored as Blobs in browser Cache Storage (`caches.open('image-history-v1')` at `/images/${id}` via `src/utils/imageCache.ts`), indexed by `promptGroups` in `localStorage`. Custom style thumbnails also reuse this cache under `style-thumb-<slug>`.
- **History and gallery**: `PromptList.vue` groups generations by exact `getConfigHash` (`prompt`, `negative`, `artStyle`, `model`, `guidanceScale`, `width`, `height`, `language`), supports search and date/alpha/likes sorting. `HistoryPanel.vue` shows images in the selected group with date/seed/likes sort, bulk selection/delete, and heart-like counters.
- **Preview and upscale**: `ImagePreview.vue` supports mouse wheel zoom and drag pan, displays likes, dimensions, and seed overlays, and launches `UpscaleDialog.vue` (WebSR/WebGPU in browser) or `UpscaleDialogV2.vue` (RealESRGAN in Tauri).
- **Export and metadata**: `src/utils/saveImage.ts` saves via Tauri `plugin-dialog` + `plugin-fs` (or `<a download>` on web). **No PNG text chunks (`tEXt`/`iTXt`), EXIF, or JSON sidecars are written or read anywhere in the frontend or Rust backend.** Browser-side WebSR upscaling via `canvas.toDataURL('image/png')` also strips any upstream image metadata.

### Existing Tests, Build Configuration and Major Dependencies
- **Tests**: None present (`0` frontend test runner scripts in `package.json`, `0` Rust unit/integration/doc tests in `src-tauri/src/`).
- **Build configuration**:
  - Frontend: Vite 6 (`vite.config.ts`), TypeScript ~5.6.2 (`tsconfig.app.json` strict mode), Vue 3.5.13, Pinia 2.3.0, PrimeVue 4.2.5, `@primevue/themes` 4.2.5 (npm reports `@primevue/themes@4.5.4` deprecated in favor of `@primeuix/themes`).
  - Desktop: Tauri 2 (`src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`), `base64`, `serde`, `serde_json`, `tauri-plugin-{shell,fs,http,dialog}`, plus bundled Windows `realesrgan.exe`, `vcomp140*.dll`, and 7 RealESRGAN model pairs.
  - CI: `.github/workflows/tauri-build.yml` builds Windows, Ubuntu 22.04, and macOS Universal targets on push to `master`.
- **Windows dev-mode hazard observed**: Running cold `npm run tauri dev` fails because `vite.config.ts` does not ignore `src-tauri/target/**`, causing Vite's `FSWatcher` to throw `EBUSY` on `src-tauri/target/debug/deps/perchance_t2i.exe` while Cargo links it.

### External Services and Data Transmission
1. `https://t2i.manh9011.workers.dev/`: receives built-in model prompts, negative prompts, seed, dimensions, and guidance scale.
2. `https://t2t.manh9011.workers.dev/`: receives random-prompt topic queries from `ControlPanel.vue` (`generateRandomPrompt`).
3. `https://translate.googleapis.com/translate_a/single`: receives `prompt` and `negative` when `language === 'vi'`.
4. `https://flagcdn.com/`: fetches language flag PNGs in `ControlPanel.vue` and `PromptList.vue`.
5. User-configured `CustomModel` URLs (pre-seeded Colab localhost ports `2504`-`2506`, or any configured URL): receives prompts and parameters via `fetch` or Rust `custom_http_request`.

## 3. MOSS Studio Overlap and Porting Extension Points

Compared against MOSS Studio (`E:\tmp\moss-win`, read-only inspection):
- **Overlap**: Both apps provide prompt/negative inputs, seed lock/random, dimensions, batch count, generation history/gallery, zoom/pan preview, and local file saving. Perchance-T2I-Desktop already adds 68 style presets, a custom style manager, multi-model custom HTTP templates, and RealESRGAN/WebSR upscaling.
- **MOSS features absent here**: MOSS's 9-key PNG `tEXt`/`iTXt` (and WEBP + `.txt` sidecar) prompt archive, read-only saved-prompt inspector with non-destructive `Copy` / `Use as draft` / `Restore all settings` modals, explicit `steps` and `mode` coupling, 90s ZeroGPU pre-flight guard, client quota ledger, and authenticated Hugging Face Gradio 6 SSE client.

### Extension Points for Planned Features
1. **Saved-prompt inspector**:
   - **Data capture**: Extend `PromptGroup` / `GeneratedImage` in `src/stores/generatorStore.ts` to store the *resolved* expanded prompt, translated English prompt (if translated), effective `steps` / `cfgMultiplier`, and provider metadata at generation time (needed because `artStyles.ts` contains `choose(...)` randomness and `localStorage` only stores raw inputs today).
   - **PNG/sidecar parity (optional)**: Add a Rust Tauri command (using `png` / `crc32fast`, similar to MOSS `src/metadata.rs`) or pure-TS PNG chunk reader/writer invoked by `saveImageWithDialog()` (`src/utils/saveImage.ts`) and an inspector load path so exported PNGs retain portable recipes.
   - **UI**: Mount a collapsible inspector drawer/panel inside `ImagePreview.vue` (below or beside the stage overlays, reacting to `store.selectedImage`) and/or a detail modal trigger in `PromptList.vue`, keeping `Copy`, `Use as draft`, and `Restore all settings` separated from `generate()`.
2. **Separate Hugging Face provider**:
   - **Data and auth**: Add a `provider: 'perchance' | 'huggingface' | 'custom'` discriminator in `src/stores/modelsStore.ts` (or a dedicated `hfStore`), storing HF tokens outside shareable model configs (and avoiding plaintext leakage in `CustomModel.headers`, ideally via OS credential storage or an explicit masked config store, plus optional `HF_TOKEN` env lookup in Rust).
   - **Execution**: Add a `generateWithHuggingFace()` branch in `generateImage()` (`src/utils/textToImageApi.ts`), using `custom_http_request` (or a new Rust SSE/streaming command for Gradio `/gradio_api/call/...` Spaces, or standard HF Inference API `POST` + 503 loading retry).
   - **UI**: Add a third tab in `src/components/ModelManager.vue` for HF token, Space/model ID, and steps/mode settings; expose enabled HF models via `modelsStore.availableModels` so `ControlPanel.vue` picks them up automatically; update `StylePicker.vue` custom-thumbnail fallback so HF models do not break style thumbnail generation.

## 4. Open Questions
1. **Target HF backend shape**: Should the Hugging Face provider target Gradio 6 ZeroGPU Spaces (like MOSS's `/gradio_api/call/generate` SSE flow), Hugging Face Inference Providers / Router (`router.huggingface.co`), or both?
2. **Storage model for saved-prompt inspector**: Should prompt inspection read only internal app history (`PromptGroup` in `localStorage`), or also write/read embedded PNG `tEXt`/`iTXt` chunks on exported files (matching MOSS's 9 keys) and external files opened from disk?
3. **Vite dev watcher fix**: Confirm whether to add `server: { watch: { ignored: ['**/src-tauri/target/**'] } }` to `vite.config.ts` in the first implementation PR so `npm run tauri dev` works reliably on Windows.
4. **Upstream `src-tauri/Cargo.toml` LF/CRLF**: Decide whether to normalize `.gitattributes` or `core.autocrlf` in the fork so Windows builds and editors do not surface spurious line-ending status changes.
