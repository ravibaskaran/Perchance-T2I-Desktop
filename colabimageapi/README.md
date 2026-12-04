# Multi-Model Colab Bridge (`colabimageapi`)

A single-thread local FastAPI bridge (`pepper0_colab_api.py`, default port `2504`) plus an additive model registry (`colab_registry.py`) and ComfyUI MOSS adapter (`moss_colab_adapter.py`).

## Registered Colab Models (`REGISTRY_SCHEMA_VERSION = 1`)

1. **`colab-pepper0-janku` (JANKU v5 + Pepper0 Illustrious v1.1)**:
   - Engine: Hugging Face Diffusers (`torch.float16`, `EulerAncestralDiscreteScheduler`, `enable_model_cpu_offload()`, `enable_vae_slicing()`).
   - Defaults: `1024x1024`, `30` steps, `CFG 5.0`, `lora_strength 0.7`, `auto_trigger: true` (`pepper0, `), optional reference images: `0`.
   - LoRA: `pepper0_illustrious_v11.safetensors` downloaded via `CIVITAI_API_TOKEN` only when missing on the VM.

2. **`colab-moss-image` (MOSS-Image SFT/Base + ComfyUI Edit)**:
   - Engine: ComfyUI on Colab (`/content/ComfyUI --listen 127.0.0.1 --port 8188 --lowvram`), driven over in-VM loopback HTTP (`POST /prompt`, `GET /history/{id}`, `GET /view`, `POST /interrupt`).
   - Variants: `sft` (`moss_image_sft.safetensors`, default `30` steps / `CFG 4.0`) and `base` (`moss_image_base.safetensors`).
   - Supported controls: sampler (`euler`, `dpmpp_2m`, `dpmpp_2m_sde`, `uni_pc`), scheduler (`simple`, `normal`, `karras`, `beta`), `enable_slg` toggle, and L2-safe single-segment `.safetensors` LoRA selection (`None`, `moss_image_edit_lora_rank_64_bf16.safetensors`, or validated VM `.safetensors` filename).
   - Optional reference image: `0..1` image for Cell 4 Edit workflows.

## Colab Terms & Free-Tier Compliance (Path B1)

- Google's [Colab FAQ](https://research.google.com/colaboratory/faq.html#resource-limits) prohibits bypassing the notebook UI or running headless automation on free managed runtimes without compute units.
- Pre-flight eligibility checks (`GET /api/colab/eligibility`) return **HTTP 403** (`ColabPolicyBlockedError`) when Free Tier lacks compute units. On Free Tier, use **Notebook Handoff & PNG Import** in the desktop UI with manual browser Colab sessions.
- Bridge model switching (`POST /api/switch`) uses an ownership marker (`/content/.perchance_owner.json`) and returns **HTTP 409** instead of terminating or overwriting a user-owned runtime.

## Caching Policy & Measurements

- **Lazy by default, eager preload fallback**: server startup and switching avoid mandatory full-weight downloads until generation (or explicit `--preload-weights` / `POST /api/bootstrap?preload=true` / retry fallback).
- **VM ephemeral NVMe caching**: `ensure_cached_asset()` writes `.part` files atomically with `>= 15 GiB` free-disk guard, minimum-byte check, optional SHA-256 verification, cleanup of corrupt/partial artifacts, and warm reuse on subsequent runs.
- **Measured local NVMe timing** (16 MiB dummy safetensors fixture via `.venv` `ensure_cached_asset()` / `inspect_asset_cache()` on Windows host, offline): `32.50 ms` miss atomic write + hash, `16.38 ms` warm SHA-256 verification reuse. Live Google Colab Hugging Face/Civitai cold vs warm multi-gigabyte T4 download/swap timings depend on VM network throughput and were **not** benchmarked on a live GPU VM in this change.
- Weights inside Colab `/content/` remain ephemeral and disappear when the VM disconnects or resets.

## HTTP Endpoints (`http://127.0.0.1:2504`)

- `GET /health`: Real bridge health, `active_model_id`, `switch_state`, `cache_state`, `session_ownership`, `active_job_id`, `eligibility`, and sanitized `last_error`.
- `GET /api/models`: Validated capability descriptors for registered models.
- `GET /api/colab/eligibility`: Account/tier pre-flight eligibility status (`headless_permitted`, `execution_mode`).
- `POST /api/switch`: Serialized, ownership-aware switch between `colab-pepper0-janku` and `colab-moss-image` (`403` on Free Tier without compute units, `409` on busy or user-owned conflict).
- `POST /api/generate` & `POST /v1/images/generations`: Preserved JANKU generation endpoints (also accepts registered model ID routing).
- `POST /api/v2/generate`: Unified model-aware generation endpoint (JANKU or MOSS SFT/Base/Edit).
- `POST /api/cancel` & `GET /api/jobs/current`: Active job cancellation (ComfyUI `/interrupt` for MOSS, queued/in-flight cancellation for Diffusers).
- `POST /api/cache/prune` & `POST /api/bootstrap`: Cache cleanup and manual bootstrap/preload trigger.

## Tests

```powershell
& "colabimageapi\.venv\Scripts\python.exe" -m unittest discover -s colabimageapi -p "test_*.py" -v
```
