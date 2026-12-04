# AGENTS.md: Perchance T2I Desktop

Repo: `E:\tmp\perchance-t2i-desktop-fork` (`v2.0.2`, Windows 11). Direct user instructions override this file.

## Stack & Backends

- **Shell**: Tauri v2 + Rust (`src-tauri/src/`: `lib.rs`, `colab.rs`, `pollinations.rs`, `freellm.rs`, `moss.rs`, `secrets.rs`, `png_meta.rs`).
- **Frontend**: Vue 3 + TypeScript + Pinia + PrimeVue 4 (`src/`).
- **Secrets**: Provider tokens (`hf`, `pollinations`, `freellm`, `civitai`) live only in Windows Credential Manager via `keyring`. Never persist tokens in `localStorage`, configs, snapshots, portable packages, or logs.
- **Providers** (`provider`: `proxy` | `pollinations` | `freellm` | `moss`):
  - `proxy`: Built-in worker, custom HTTP endpoints, and the multi-model Colab registry (`colabimageapi/colab_registry.py`, `moss_colab_adapter.py`, `pepper0_colab_api.py` `:2504`: `colab-pepper0-janku` + `colab-moss-image`). Run models on Colab only, never locally. Serialize Colab operations via `runWithColabLock`, enforce ownership/busy guards (`409`) and Free-Tier Notebook Handoff compliance (`403` pre-flight, Path B1), default to lazy NVMe caching with eager preload fallback, and allow L2-safe `.safetensors` LoRA filenames only.
  - `pollinations`: Authenticated image client.
  - `freellm`: Image generation and media sync.
  - `moss`: Gradio image generation profiles.
- Never expose secrets, prompts, or generated image contents through a progress endpoint. Report real progress only; use an indeterminate indicator when the provider does not expose it.

## UI & Data Invariants

- **Viewport**: Zero shell scrollbars at `1280x860` (`1024x720` min); only inner panes scroll.
- **Image stage**: Preserve fit-to-container, wheel zoom, drag pan, and double-click reset.
- **Theme**: Use `--app-*` CSS variables through `themeStore.ts`.
- **Scratchpad**: Preserve `draft -> scratchpad -> style -> payload` merge order.
- **Metadata**: Preserve PNG metadata and optional strip-on-export.
- Preserve existing user preferences, images, endpoints and credentials across updates.

## Workflow & Verification

- Delegate code/tests to `builder`; delegate audits and final checks to `qa-reviewer` when those agents are available.
- Required verification order before concluding:
  ```powershell
  npx vue-tsc --noEmit
  npx vue-tsc --noEmit -p tsconfig.app.json
  npm test
  npm run build
  ```
- Also run `cargo test --manifest-path src-tauri/Cargo.toml` if Rust code changed.
- Report tests or live GPU/provider checks that could not be run.

## Portable Windows Release

- After significant code changes, always build and smoke-test an updated portable folder under `release-portable/` (optionally distributed as a ZIP), then clean up temporary build folders/caches and sync local with GitHub (`origin/master`). Do not build MSI or NSIS setup installers.
- Include the application and the minimum verified runtime resources needed by its features, including Real-ESRGAN resources and the Colab bridge.
- Do not package credentials, model downloads, generated images, user data, development virtual environments, or machine-specific OAuth state.
- Preserve WebView2 and Python/bridge prerequisite checks. Provide actionable errors and a README covering dependencies, setup, Google sign-in, and credential setup.
- Test the portable folder from a separate path containing spaces. Verify image generation and upscaling on a representative target when available. Do not claim another machine is supported without testing.
- Use CPU settings appropriate to the target: `target-cpu=native` is for the build machine; use a documented compatible baseline for a transferable release.
- Retain existing release artifacts unless the user explicitly approves their deletion.

## Cleanup & Git Sync

- After significant code changes, delete task-created temporary build/test/cache folders (without removing user files or existing releases), commit reviewed changes, and sync `master` with `origin/master`. Ask first before deleting unclear/user paths or rewriting history.
- Do not remove or restore user files without approval. Identify exact generated cleanup targets and preserve tracked changes.
- Check for stray app, bridge and build processes without terminating user work.
- Review the diff and tests before committing and pushing to GitHub.
