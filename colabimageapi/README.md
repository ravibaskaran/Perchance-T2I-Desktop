# Pepper0 Diffusers Colab API Bridge

A single-thread local FastAPI bridge (`pepper0_colab_api.py`, default port `2504`) that provisions and drives a Google Colab T4 GPU runtime via `google-colab-cli` to run **JANKU v5 + Pepper0 Illustrious v1.1** using Hugging Face Diffusers.

## Model & Pipeline Specification

- **Base Checkpoint**: `John6666/janku-v5-nsfw-trained-noobai-rou-wei-illustrious-xl-v50-sdxl` (`torch.float16`, `use_safetensors=True`)
- **LoRA**: `pepper0_illustrious_v11.safetensors` (SHA-256 verified on Colab VM inside `/content/pepper0_runtime/loras/`)
- **Scheduler & Memory**: `EulerAncestralDiscreteScheduler`, `enable_model_cpu_offload()`, `enable_vae_slicing()`, `vae.disable_tiling()`, optional `xformers`
- **Defaults**: `1024x1024`, `30` steps, `CFG 5.0`, `lora_strength 0.7`, `auto_trigger: true` (prepends `pepper0, ` when absent)
- **Weight Loading**: Lazy by default (fast startup so `/health` becomes `ready` quickly); supports eager preload via `--preload-weights`, `POST /api/bootstrap?preload=true`, and automatic eager retry if first lazy load hits a recoverable runtime error
- **Download Resilience**: Enables `HF_XET_HIGH_PERFORMANCE=1` by default and automatically falls back to standard HTTP (`HF_XET_HIGH_PERFORMANCE=0`, `HF_HUB_DISABLE_XET=1`) if Xet transport fails

## Directory Layout

```text
colabimageapi/
├── pepper0_colab_api.py         # Single-thread FastAPI + Colab bridge (port 2504)
├── requirements.txt             # Local bridge Python dependencies (>= 3.12)
├── setup_venv.bat / .sh         # Virtual environment setup (.venv)
├── run_pepper0_colab_api.bat/.sh# One-click server launcher
├── test_generate_pepper0.bat/.sh# Sample curl test request
├── logout.bat / .sh             # Clear cached google-colab-cli OAuth token
└── outputs/                     # Downloaded PNG outputs (images gitignored)
```

## Quick Start

1. **Set up the virtual environment** (Python `>= 3.12` required by `google-colab-cli`):
   - Windows: run `setup_venv.bat`
   - Linux / macOS: `chmod +x *.sh && ./setup_venv.sh`
2. **Provide `CIVITAI_API_TOKEN`** (needed when downloading `pepper0_illustrious_v11.safetensors` onto a fresh Colab VM):
   - Set `CIVITAI_API_TOKEN` in your environment before starting `run_pepper0_colab_api` (or configure it in the Perchance T2I Desktop app, which stores it in Windows Credential Manager and passes it only to the child process environment).
   - The bridge never accepts `CIVITAI_API_TOKEN` over HTTP, never writes it to disk, passes it ephemerally via stdin only if the LoRA is missing on the VM, and clears it immediately after SHA-256 verification (with fallback to `google.colab.userdata.get('CIVITAI_API_TOKEN')`).
3. **Launch the bridge**:
   - Windows: `run_pepper0_colab_api.bat`
   - Linux / macOS: `./run_pepper0_colab_api.sh`
   - Optional flags: `--session pepper0-prod`, `--gpu T4`, `--preload-weights`, `--keep-session`, `--port 2504`
4. **Test generation**:
   - Windows: `test_generate_pepper0.bat`
   - Linux / macOS: `./test_generate_pepper0.sh`

## HTTP Endpoints (`http://127.0.0.1:2504`)

- `GET /health`: Returns `status` (`ready`, `initializing`, or `waiting_for_gpu`), `backend` (`diffusers`), `model`, `pipeline_loaded`, `preload_weights`, `session_name`, `gpu_type`, `platform`, `use_wsl`, `single_thread_locked`, `last_error`, and `notice`.
- `POST /api/bootstrap?force_new=false&preload=false`: Reconnects or re-initializes the Colab session, optionally forcing a fresh VM or eager weight preload.
- `POST /api/generate`: Generates an image (`positive_prompt`/`prompt`, `negative_prompt`, `aspect_ratio`, `width`, `height`, `seed`, `steps`, `cfg`, `lora_strength`, `auto_trigger`, `response_format`).
- `POST /v1/images/generations`: OpenAI-compatible image generation endpoint.
