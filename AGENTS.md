# AGENTS.md: Perchance T2I Desktop

Project instructions for agents working in `E:\tmp\perchance-t2i-desktop-fork`. Follow them unless a direct user instruction overrides a specific rule.

## 1. Project Overview & Tech Stack

- **Product**: Perchance T2I Desktop `v2.0.2`, a Windows 11 desktop AI image studio.
- **Desktop shell**: Tauri v2 + Rust in `src-tauri/` (`lib.rs`, `colab.rs`, `pollinations.rs`, `freellm.rs`, `moss.rs`, `secrets.rs`, `png_meta.rs`).
- **Frontend**: Vue 3 + TypeScript + Pinia + PrimeVue 4 in `src/`.
- **Secrets**: provider tokens live in Windows Credential Manager through the `keyring` crate. Never commit tokens, never persist them in `localStorage`, model configs, snapshots, or logs.
- **Multi-backend architecture** (`provider` discriminator: `proxy` | `pollinations` | `freellm` | `moss`):
  - **Community Proxy & Local Colab** (`proxy`): built-in `zimage` / `flux` worker proxy, custom HTTP/JSON endpoints, and the headless Colab launcher. The local bridges live in `E:\tmp\colabimageapi` and serve `zimage` on `2504`, `qwen` on `2505`, and `minimax-h3` on `2506`. Generation requests are serialized across all ports by `runWithColabLock` because the ports share one GPU.
  - **Pollinations Direct** (`pollinations`): authenticated generation via `gen.pollinations.ai` with Windows Credential Manager keys.
  - **FreeLLMAPI** (`freellm`): `/v1/images/generations` plus `/api/media` catalog sync, bearer key in Credential Manager. This backend has no negative-prompt channel.
  - **HF Spaces** (`moss`): Gradio 6 ZeroGPU client using `/gradio_api/info` probing and `/gradio_api/call/generate` SSE, with MOSS 9-arg and `gradio_generic` Space profiles.

### Core workspaces and craft rules

- **Viewport**: zero horizontal and vertical shell scrollbars at the `1280x860` default window size (`1024x720` minimum). Do not reintroduce shell-level scrollbars; inner panels scroll internally.
- **Image stage**: `ImagePreview.vue` and the `BrowseImagesView.vue` Loupe auto-scale through `ResizeObserver`. Keep portrait, square, and landscape images fitted at the 100% baseline with wheel zoom, drag pan, and double-click reset intact.
- **Theme**: dark / light / system is owned by `themeStore.ts`. Style with the semantic `--app-*` tokens (`--app-bg`, `--app-card`, `--app-border`, `--app-text`, `--app-text-muted`, `--app-accent*`). Do not hard-code colours or add a parallel palette.
- **Prompt scratchpad**: `scratchpadStore.ts` + `ScratchpadPanel.vue` persist positive and negative context across sessions. Merge order is draft -> scratchpad merge -> style template -> provider payload; never bake scratchpad text into restore paths.
- **Saved prompts**: `SavedPromptDock.vue` and the PNG `tEXt` / `iTXt` pipeline must stay lossless and non-destructive. Preserve `MOSS_*` and `Perchance_*` metadata on export, including the optional strip-on-export path.

## 2. Orchestration & Verification Gates

- Delegate implementation slices to the `builder` agent.
- Delegate verification, audits, and adversarial review to `qa-reviewer` (`ollama-cloud/deepseek-v4.1-flash:1017#max`).
- Before concluding any code change, all of the following gates must pass, in this order:

    ```powershell
    npx vue-tsc --noEmit
    npx vue-tsc --noEmit -p tsconfig.app.json
    npm test
    npm run build
    ```

`npm test` is the Vitest unit and component suite. `npm run build` runs `vue-tsc -b && vite build` and writes `tsconfig.app.tsbuildinfo`, which the cleanup rule below reverts.

## 3. Mandatory Post-Build Desktop Compilation Rule (Dual-Target Windows 11 Release)

After every feature build or code change that modifies desktop or frontend behavior, ALWAYS refresh the Windows 11 release outputs under `E:\tmp\perchance-t2i-desktop-fork\src-tauri\target\release` with both steps below, in this order.

### Step 1: Distributable MSI & NSIS installers for modern CPUs (`x86-64-v3`)

Build the Tauri bundles with `x86-64-v3` so they use AVX2, BMI1/BMI2, FMA, and LZCNT and run on all modern Windows 11 x86_64 CPUs (Intel Haswell 4th gen and newer, AMD Zen 1 through Zen 5), not only this host.

```powershell
$env:RUSTFLAGS = "-C target-cpu=x86-64-v3"
npm run tauri build
Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
```

Expected installers:

- `src-tauri\target\release\bundle\msi\perchance-t2i_2.0.2_x64_en-US.msi`
- `src-tauri\target\release\bundle\nsis\perchance-t2i_2.0.2_x64-setup.exe`

### Step 2: Host-specific standalone executable (`native` / `znver5`)

Immediately after bundling the `x86-64-v3` installers, recompile only the unbundled standalone executable with `native`. On this host (AMD Ryzen AI 7 350 with Radeon 860M) that targets `znver5` with AVX-512. This overwrites `src-tauri\target\release\perchance-t2i.exe` without touching the installers in `bundle\`.

```powershell
$env:RUSTFLAGS = "-C target-cpu=native"
cargo build --release --features custom-protocol --manifest-path src-tauri/Cargo.toml
Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
```

`--features custom-protocol` is mandatory because `tauri build` enables `tauri/custom-protocol` automatically, whereas a bare `cargo build --release` without it omits the embedded `../dist` frontend bundle and falls back to `devUrl` (`http://localhost:1420`), so `dist/` must stay in place until step 2 finishes.

Never run `npm run tauri build` after step 2. That would rebuild the MSI/NSIS installers for the host CPU and break portability. Re-run step 1 first if the bundles must be refreshed.

## 4. Mandatory Cleanup & GitHub Sync Rule

After every build or verification pass:

1. Revert tracked build side-effects:

    ```powershell
    git -c safe.directory=E:/tmp/perchance-t2i-desktop-fork checkout -- tsconfig.app.tsbuildinfo
    ```

2. Remove temporary directories and artefacts: `.atl`, `.serena`, `.playwright-mcp`, `dist`, and temporary logs or screenshots under `$env:LOCALAPPDATA\Temp\opencode`. Keep `src-tauri/target/release` intact so the freshly built exe and installers survive.

3. Verify no stray `perchance-t2i`, `vite`, `cargo`, or `rustc` processes remain:

    ```powershell
    Get-Process perchance-t2i, vite, cargo, rustc -ErrorAction SilentlyContinue
    ```

4. Commit verified changes with conventional commit messages and push to `origin/master` so local and GitHub stay in sync:

    ```powershell
    git -c safe.directory=E:/tmp/perchance-t2i-desktop-fork add -A
    git -c safe.directory=E:/tmp/perchance-t2i-desktop-fork commit -m "type(scope): summary"
    git -c safe.directory=E:/tmp/perchance-t2i-desktop-fork push origin master
    ```
