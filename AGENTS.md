# AGENTS.md: Perchance T2I Desktop

Repo: `E:\tmp\perchance-t2i-desktop-fork` (`v2.0.2`, Windows 11). Direct user instructions override this file.

## Stack & Backends

- **Shell**: Tauri v2 + Rust (`src-tauri/src/`: `lib.rs`, `colab.rs`, `pollinations.rs`, `freellm.rs`, `moss.rs`, `secrets.rs`, `png_meta.rs`).
- **Frontend**: Vue 3 + TypeScript + Pinia + PrimeVue 4 (`src/`).
- **Secrets**: Provider tokens (`hf`, `pollinations`, `freellm`, `civitai`) live only in Windows Credential Manager via `keyring`. Never persist tokens in `localStorage`, configs, snapshots, or logs.
- **Providers** (`provider`: `proxy` | `pollinations` | `freellm` | `moss`):
  - `proxy`: Built-in `zimage` / `flux` worker, custom HTTP endpoints, and the single Diffusers Colab bridge in `colabimageapi/pepper0_colab_api.py` (`:2504`, `JANKU v5 + Pepper0 Illustrious v1.1`). Serialize Colab calls via `runWithColabLock` (single shared GPU).
  - `pollinations`: Authenticated `gen.pollinations.ai` client.
  - `freellm`: `/v1/images/generations` + `/api/media` sync (no negative-prompt support).
  - `moss`: Gradio ZeroGPU (`/gradio_api/info` + `/gradio_api/call/generate` SSE) for MOSS 9-arg and `gradio_generic` profiles.

## UI & Data Invariants

- **Viewport**: Zero shell scrollbars at `1280x860` (`1024x720` min); only inner panes scroll.
- **Image stage**: Preserve `ResizeObserver` fit-to-container, wheel zoom, drag pan, and double-click reset in `ImagePreview.vue` and `BrowseImagesView.vue`.
- **Theme**: Use `--app-*` CSS variables via `themeStore.ts` (dark/light/system); never hardcode palette colors.
- **Scratchpad**: `scratchpadStore.ts` + `ScratchpadPanel.vue` persist cross-session. Merge order: `draft -> scratchpad -> style -> payload`. Never bake scratchpad text into restore paths.
- **Metadata**: Preserve lossless PNG `tEXt` / `iTXt` (`MOSS_*`, `Perchance_*`) and optional strip-on-export in `SavedPromptDock.vue` / `png_meta.rs`.

## Workflow & Verification

- Delegate code/tests to `builder`; delegate audits and final checks to `qa-reviewer`.
- Required verification order before concluding:
  ```powershell
  npx vue-tsc --noEmit
  npx vue-tsc --noEmit -p tsconfig.app.json
  npm test
  npm run build
  ```
- Also run `cargo test --manifest-path src-tauri/Cargo.toml` if Rust code changed.

## Dual-Target Windows Release Build

Run both steps in exact order after any desktop or frontend change (keeps `dist/` intact until Step 2 finishes):

1. **Portable installers (`x86-64-v3`)**:
   ```powershell
   $env:RUSTFLAGS = "-C target-cpu=x86-64-v3"; npm run tauri build; Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
   ```
   Outputs: `src-tauri\target\release\bundle\{msi\perchance-t2i_2.0.2_x64_en-US.msi, nsis\perchance-t2i_2.0.2_x64-setup.exe}`.

2. **Host-tuned standalone exe (`native`)**:
   ```powershell
   $env:RUSTFLAGS = "-C target-cpu=native"; cargo build --release --features custom-protocol --manifest-path src-tauri/Cargo.toml; Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
   ```
   (`--features custom-protocol` embeds `../dist` instead of falling back to `devUrl`. Never run `npm run tauri build` after Step 2.)

## Cleanup & Git Sync

1. Revert build side-effect: `git -c safe.directory=E:/tmp/perchance-t2i-desktop-fork checkout -- tsconfig.app.tsbuildinfo`
2. Delete temp artifacts (keep `src-tauri/target/release`): `.atl`, `.serena`, `.playwright-mcp`, `dist`, `$env:LOCALAPPDATA\Temp\opencode`.
3. Ensure no stray processes: `Get-Process perchance-t2i, vite, cargo, rustc -ErrorAction SilentlyContinue`
4. Commit with conventional commit message and push to `origin/master`.
