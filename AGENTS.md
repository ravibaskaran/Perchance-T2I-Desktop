# AGENTS.md: Perchance T2I Desktop

Repo: `E:\tmp\perchance-t2i-desktop-fork` (`v2.0.2`, Windows 11). Direct user instructions override this file.

## Stack & Backends

- **Shell**: Tauri v2 + Rust (`src-tauri/src/`: `lib.rs`, `colab_api.rs`, `pollinations.rs`, `freellm.rs`, `moss.rs`, `prompt_improve.rs`, `secrets.rs`, `png_meta.rs`).
- **Frontend**: Vue 3 + TypeScript + Pinia + PrimeVue 4 (`src/`).
- **Secrets**: Provider tokens (`hf`, `pollinations`, `freellm`) are looked up in this order: Windows Credential Manager via `keyring`, then a legacy plaintext JSON file in the app's local data folder, then environment variables. Saving a token uses Credential Manager when it works and otherwise writes the plaintext file. This fallback is existing behavior: do not expand it, and change it only with explicit user approval. Never write tokens to `localStorage`, snapshots, portable packages, or logs.
- **Google sign-in**: Google OAuth refresh credentials are stored only in a distinct Windows Credential Manager entry and never use the legacy plaintext fallback. Access tokens and Colab runtime proxy tokens stay in the Rust backend. Signing out removes only this app's stored credential and never calls Google's revoke endpoint.
- **Providers** (`provider`: `proxy` | `pollinations` | `freellm` | `moss` | `colab`):
  - `proxy`: Built-in worker, custom HTTP endpoints, and manual Colab notebook handoffs (`colab-moss-image` by default, plus `colab-pepper0-janku`). The app prepares copyable notebook form values and imports the resulting image. Allow only L2-safe `.safetensors` LoRA filenames in handoff values.
  - `pollinations`: Authenticated image client.
  - `freellm`: Image generation and media sync.
  - `moss`: Gradio image generation profiles.
  - `colab`: Official Google Colab API. The app may start, use and delete only a standard T4 runtime that this app created and can prove it owns. Never stop, attach to or delete a runtime the user created. Never use tunnels, browser automation, proxies or altered requests to evade Google restrictions. The retired third-party CLI bridge must not be reintroduced. Do not run a live desktop-driven generation test without explicit user approval for that test.
- Never expose secrets, prompts, or generated image contents through a progress endpoint. Report real progress only; use an indeterminate indicator when the provider does not expose it.
- A Colab handoff must not imply that Colab started, a model loaded, or an image was generated. JANKU notebook instructions stay labelled unverified until their form fields are checked against the notebook.
- Imported images: keep metadata read from the file, values the user confirms, and unknown values separate. Never label a value entered in the app as server-provided.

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

- Maintain **exactly one portable build folder** under `release-portable/`. Do not keep dated historical builds or duplicate ZIP builds in the repository.
- Build a replacement separately and verify it before removing or replacing the current portable build. If the replacement fails verification, keep the current build.
- After the replacement passes verification, remove the superseded portable build folder so only the new build remains.
- Do not build MSI or NSIS setup installers.
- Include the application and the minimum verified runtime resources needed by its features, including Real-ESRGAN resources.
- Do not package credentials, model downloads, generated images, user data, development virtual environments, or machine-specific OAuth state.
- Preserve the WebView2 prerequisite check. Provide actionable errors and a README covering dependencies and credential setup.
- Test the portable folder from a separate path containing spaces. Verify image generation and upscaling on a representative target when available. Do not claim another machine is supported without testing.
- Use CPU settings appropriate to the target: `target-cpu=native` is for the build machine; use a documented compatible baseline for a transferable release.

## Cleanup & Git Sync

- After significant code changes, remove task-created temporary build/test/cache artifacts only after identifying their exact paths and checking that they contain no user data or links to user data.
- Never traverse or delete the target of a junction or symlink during cleanup. Preserve the original repository `node_modules/`, user files, tracked changes, and the current verified portable build until its replacement is verified.
- Remove superseded portable build folders only according to the single-build rule above.
- Check for stray app and build processes without terminating user work.
- Review the diff and tests before committing and pushing to GitHub. Ask before rewriting history or force-pushing.
