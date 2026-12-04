# Pepper0 Colab Replacement Plan (`JANKU v5` + `Pepper0 Illustrious v1.1`)

> **Status: retired on 2026-12-04.** Desktop-controlled Colab execution was removed from the app. [Google's Colab FAQ](https://research.google.com/colaboratory/faq.html#resource-limits) disallows remote control and bypassing the notebook UI on managed runtimes running free of charge without a positive compute-unit balance. The bridge, the Colab Tauri commands, the Civitai token controls and the related Settings surfaces were retired. This document is kept as a historical record: its instructions are not current and do not authorize rebuilding the bridge.

**Historical design and implementation record.** Phases 1 to 3 are recorded as implemented and verified at the time this document was written. The plan below is not a current task list. Its dual-target installer instruction in Section 4 is superseded by the portable-folder-only release policy.
Source Notebook: `pepper0-prod.ipynb` ([gist `6767992f1ff9212c8993abd62e3becd9`](https://gist.github.com/ravibaskaran/6767992f1ff9212c8993abd62e3becd9))
Scope: Single repository `E:\tmp\perchance-t2i-desktop-fork` (`ravibaskaran/Perchance-T2I-Desktop`)

## 1. Objective & Locked Decisions

Consolidate the Colab API bridge directly inside `E:\tmp\perchance-t2i-desktop-fork\colabimageapi\` on GitHub, remove all three legacy GGUF `sd-cli` generators (`zimage`, `qwen`, `minimax-h3`) from both the local bridge and desktop app, and wire your verified **`pepper0-prod`** Diffusers generator while preserving user history, IndexedDB images, Scratchpad, Browse Images, themes, and custom HTTP endpoints.

Locked decisions:
1. **Repository consolidation**: Move the Colab bridge into `colabimageapi/` inside `Perchance-T2I-Desktop` (`.venv/`, `__pycache__/`, and `outputs/*.png` gitignored; no 124 MB `sd-cli` C++ binary or legacy GGUF scripts).
2. **Windows UI parameters**: Keep `CFG` (`5.0`), `Steps` (`30`), and `LoRA Strength` (`0.7`) configurable from Windows, default to `1024x1024`, and auto-prepend `pepper0` when missing (toggleable, default ON; extra quality tags and negatives stay in Scratchpad / preset).
3. **Weight loading**: **Lazy by default** on startup, with **eager preloading as automatic and manual fallback** (`--preload-weights` / `POST /api/bootstrap?preload=true`) plus HTTP transport fallback if `hf-xet` fails.
4. **Why `CIVITAI_API_TOKEN` is passed to the bridge process**: The headless CLI does not implement the Colab browser UI's `google.colab.userdata` secret RPC. The app resolves the token using its credential helper (Windows Credential Manager first, then a plaintext JSON fallback under app-local data, then environment variables) and passes it ephemerally to `pepper0_colab_api.py` via child environment so the Colab runtime can download and SHA-256-verify the LoRA into temporary `/content/pepper0_runtime` storage before clearing the token from memory.

## 2. Verified `pepper0-prod` Spec

* **Checkpoint**: `John6666/janku-v5-nsfw-trained-noobai-rou-wei-illustrious-xl-v50-sdxl` (`torch.float16`, `use_safetensors=True`, `HF_XET_HIGH_PERFORMANCE=1`).
* **LoRA**: `pepper0_illustrious_v11.safetensors` from `https://civitai.com/api/download/models/1565694?fileId=1465505` (SHA-256 `291bca5dcdd688fa1a894458ca450013783cca65f59f25110bb46de62a12c49f`).
* **Dependencies**: `pip uninstall -y torchao`, then `diffusers>=0.31,<1`, `transformers>=4.44,<5`, `accelerate>=1,<2`, `safetensors`, `huggingface_hub`, `hf-xet`, `peft`, `requests`.
* **Inference Pipeline**: `DiffusionPipeline`, `EulerAncestralDiscreteScheduler`, `set_adapters("pepper0", adapter_weights=lora_strength)`, `enable_model_cpu_offload()`, `enable_vae_slicing()`, `vae.disable_tiling()`, optional `xformers`, CPU `torch.Generator` (~68s per `1024x1024` image on Colab T4).

## 3. Three-Phase Execution Plan

### Phase 1: Single Diffusers Bridge (`colabimageapi/`)
1. Add `colabimageapi/pepper0_colab_api.py` (port `2504`, `workers=1`, `threading.Lock`) with OAuth2/Windows shim, `_poll_job_receipt()`, automatic VM reallocation on `Session '...' not found`, lazy default + eager fallback (`--preload-weights`), and `hf-xet` HTTP fallback.
2. Drop `sd-cli` upload code and remove all 3 legacy scripts (`zimage_colab_api.py`, `qwen_colab_api.py`, `minimax_h3_colab_api.py`, old `.bat`/`.sh`/tests, `stable-diffusion.cpp/`).
3. Add `run_pepper0_colab_api.bat/.sh`, `test_generate_pepper0.bat/.sh`, `setup_venv.bat/.sh`, `logout.bat/.sh`, `requirements.txt`, and `colabimageapi/README.md`; gitignore `.venv/`, `__pycache__/`, and generated PNG outputs.

### Phase 2: Tauri Backend, Secrets & Data-Preserving Migration
1. **`src-tauri/src/secrets.rs`**: Add `CIVITAI_SPEC` (`perchance-t2i-desktop.civitai` / `CIVITAI_API_TOKEN`) + `civitai_token_status`, `civitai_set_token`, `civitai_clear_token`.
2. **`src-tauri/src/colab.rs`**: Map `run_pepper0_colab_api.bat` -> `("pepper0_colab_api.py", 2504)`, remove `:2505`/`:2506` legacy launchers, auto-resolve `<repo>/colabimageapi` (with manual override), inject `CIVITAI_API_TOKEN` only into child env, and support `preload_weights`.
3. **`src/stores/modelsStore.ts` & `generatorStore.ts`**: Replace `COLAB_PRESET_IDS` with `['colab-pepper0-janku']` (`:2504`), auto-migrate only the 3 retired Colab IDs while preserving custom REST models, `promptGroups`, IndexedDB images, Scratchpad, and themes, keep legacy display names in `getModelName()`, and remove the `:2506` MiniMax sample-folder exception in `src/utils/textToImageApi.ts`.

### Phase 3: Desktop UI & Settings Refactor
1. **`src/components/ModelManager.vue`**: Replace the 3-server table and `Start All (3 Models)` with a single **JANKU v5 + Pepper0 (`:2504`)** control card (**Start**, **Stop**, **Check Health**, **Preload Weights Fallback**), repo path auto-detection, **Civitai API Token** configuration, and updated **Restore ColabImageAPI Models** button.
2. **`src/components/ControlPanel.vue` & `ImagePreview.vue`**: Single-server **Start / Stop / Check** strip, compact `CFG` (`5.0`), `Steps` (`30`), `LoRA Strength` (`0.7`), and `Auto pepper0 trigger` controls within zero-scrollbar bounds (`1280x860`), `1024x1024` default, and updated `:2504` error hint.

## 4. Verification, Build & GitHub Sync

* Python `py_compile` + mock unit tests for `pepper0_colab_api.py`.
* Frontend & Rust gates: `npx vue-tsc --noEmit`, `npx vue-tsc --noEmit -p tsconfig.app.json`, `npm test`, `npm run build`, `cargo test --manifest-path src-tauri/Cargo.toml`.
* Dual-target Windows 11 build (`x86-64-v3` installers first, `native` exe second), artifact cleanup, and single-repo sync to `ravibaskaran/Perchance-T2I-Desktop`.
