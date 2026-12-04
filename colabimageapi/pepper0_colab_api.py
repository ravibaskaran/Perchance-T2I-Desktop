#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Automated Google Colab GPU runner via `google-colab-cli`, running a Diffusers
pipeline (`JANKU v5` + `Pepper0 Illustrious v1.1` LoRA) inside `/content/pepper0_runtime`
and exposing a single-thread HTTP API on port 2504.

Key architectural highlights:
1. Pure Diffusers runtime on Colab T4 (`torch.float16`, CPU offload, VAE slicing,
   `EulerAncestralDiscreteScheduler`, optional `xformers`) with no local C++ binary uploads.
2. Lazy weight loading by default (`--preload-weights` or `POST /api/bootstrap?preload=true`
   or automatic lazy-load fallback for eager preloading).
3. Ephemeral `CIVITAI_API_TOKEN` handling: read from local environment, sent over stdin
   only when the LoRA is missing on the Colab VM, never written to disk or logs, and
   cleared immediately after SHA-256 verification (with `google.colab.userdata` fallback).
4. Robust job receipts (`/content/pepper0_runtime/outputs/job_<id>.json`), automatic VM
   reallocation on expired/missing sessions, and automatic HTTP fallback if `hf-xet` fails.
5. Dual endpoints: custom `/api/generate` and OpenAI-compatible `/v1/images/generations`.
"""

import argparse
import base64
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from colab_registry import (
    JANKU_MODEL_ID,
    MOSS_COLAB_MODEL_ID,
    REGISTRY_SCHEMA_VERSION,
    get_registered_model,
    list_registered_models,
    validate_v2_generate_request,
)
from moss_colab_adapter import (
    REMOTE_MOSS_BOOTSTRAP_CODE,
    build_moss_comfy_workflow,
)

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("pepper0_colab_api")

IS_WINDOWS = os.name == "nt"

MODEL_DISPLAY_NAME = "JANKU v5 + Pepper0 Illustrious v1.1"
DEFAULT_SESSION_NAME = "pepper0-prod"
DEFAULT_PORT = 2504
OWNER_MARKER_PATH = "/content/.perchance_owner.json"


class ColabPolicyBlockedError(RuntimeError):
    """Raised when headless Colab automation is blocked by Free Tier FAQ policy."""


class UserOwnedSessionConflictError(RuntimeError):
    """Raised when an existing session is user-owned and cannot be modified or stopped automatically."""


class ColabBusyError(RuntimeError):
    """Raised when a switch or generation request arrives while another GPU job holds the lock."""


def parse_colab_usage_eligibility(usage_output: Optional[str]) -> Dict[str, Any]:
    """
    Classify Google Colab account eligibility from `colab usage` output without
    guessing paid status on ambiguous text.
    """
    raw = _clean_cli_output(usage_output or "").strip()
    lower = raw.lower()
    if not raw:
        return {
            "tier": "unknown",
            "has_compute_units": None,
            "headless_permitted": False,
            "detail": "Colab usage check returned empty output; use manual browser notebook handoff unless Compute Units are confirmed.",
        }

    if "pro+" in lower or "pro_plus" in lower or "subscription_tier_pro_plus" in lower:
        tier = "pro_plus"
    elif re.search(r"\bpro\b", lower) or "subscription_tier_pro" in lower:
        tier = "pro"
    elif "free" in lower or "subscription_tier_free" in lower:
        tier = "free"
    else:
        tier = "unknown"

    unit_match = re.search(
        r"(?:compute[_\s-]*units?|balance|remaining)\s*[:=]?\s*(\d+(?:\.\d+)?)",
        lower,
    )
    has_units: Optional[bool] = None
    if unit_match:
        try:
            has_units = float(unit_match.group(1)) > 0.0
        except ValueError:
            has_units = None

    if tier in ("pro", "pro_plus") and (has_units is not False):
        return {
            "tier": tier,
            "has_compute_units": True if has_units is None else has_units,
            "headless_permitted": True,
            "detail": f"Colab tier '{tier}' eligible for headless bridge control.",
        }
    if has_units is True:
        return {
            "tier": tier,
            "has_compute_units": True,
            "headless_permitted": True,
            "detail": "Positive Colab compute unit balance detected.",
        }
    return {
        "tier": tier,
        "has_compute_units": False if has_units is False or tier == "free" else None,
        "headless_permitted": False,
        "detail": (
            "Colab Free Tier / zero compute units detected. Google Colab FAQ restricts bypassing the notebook UI "
            "without a positive compute-unit balance; use Free-Tier Notebook Handoff & Import instead."
        ),
    }


def _sanitize_secret(text: Optional[str]) -> str:
    """Redact CIVITAI_API_TOKEN and bearer/token literals from logs and error text."""
    if not text:
        return "" if text is None else text
    sanitized = text
    token = os.environ.get("CIVITAI_API_TOKEN", "").strip()
    if token:
        sanitized = sanitized.replace(token, "***REDACTED***")
    sanitized = re.sub(
        r"(Authorization\s*:\s*Bearer\s+)[^\s\"']+",
        r"\1***REDACTED***",
        sanitized,
        flags=re.IGNORECASE,
    )
    sanitized = re.sub(
        r"(civitai_token\s*=\s*['\"])[^'\"]+(['\"])",
        r"\1***REDACTED***\2",
        sanitized,
        flags=re.IGNORECASE,
    )
    sanitized = re.sub(
        r"(CIVITAI_API_TOKEN\s*=\s*['\"]?)[^\s\"']+",
        r"\1***REDACTED***",
        sanitized,
        flags=re.IGNORECASE,
    )
    return sanitized


_ANSI_ESCAPE_RE = re.compile(r"\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))")


def _clean_cli_output(text: Optional[str]) -> str:
    """Remove terminal control sequences before showing remote output in the UI."""
    return _ANSI_ESCAPE_RE.sub("", text or "").replace("\r", "")


# ---------------------------------------------------------------------------
# Compatibility wrapper to execute `colab` natively on Windows
# (Patches missing termios, tty, fcntl, and Unix signals in google-colab-cli PyPI package)
# ---------------------------------------------------------------------------
WINDOWS_COLAB_WRAPPER_CODE = r'''
import os
import sys
import types
import signal

if os.name == "nt":
    for mod_name in ("termios", "tty", "fcntl", "pty"):
        if mod_name not in sys.modules:
            mod = types.ModuleType(mod_name)
            mod.TCSADRAIN = 1
            mod.TCSANOW = 0
            mod.TCSAFLUSH = 2
            mod.ECHO = 8
            mod.ICANON = 2
            mod.LOCK_EX = 2
            mod.LOCK_SH = 1
            mod.LOCK_NB = 4
            mod.LOCK_UN = 8
            mod.tcgetattr = lambda fd: [0, 0, 0, 0, 0, 0, [0] * 32]
            mod.tcsetattr = lambda fd, when, attrs: None
            mod.setraw = lambda fd, when=0: None
            mod.setcbreak = lambda fd, when=0: None
            mod.flock = lambda fd, op: None
            mod.ioctl = lambda fd, req, arg=0, mutate_flag=True: 0
            sys.modules[mod_name] = mod

    for sig_name in ("SIGHUP", "SIGWINCH", "SIGALRM", "SIGQUIT", "SIGPIPE"):
        if not hasattr(signal, sig_name):
            setattr(signal, sig_name, signal.SIGTERM)

try:
    from colab_cli.cli import app as colab_app
except ImportError:
    try:
        from colab_cli.main import app as colab_app
    except ImportError:
        from colab_cli import cli as colab_app

if __name__ == "__main__":
    colab_app()
'''

# ---------------------------------------------------------------------------
# Standard SDXL Aspect Ratios (dimensions aligned to 8)
# ---------------------------------------------------------------------------
ASPECT_RATIOS: Dict[str, Tuple[int, int]] = {
    # 1:1 Square (default: 1024x1024)
    "1:1": (1024, 1024),
    "1024x1024 (1:1)": (1024, 1024),
    # 16:9 Widescreen
    "16:9": (1344, 768),
    "1344x768 (16:9)": (1344, 768),
    "1280x736 (16:9)": (1280, 736),
    # 9:16 Portrait / Vertical
    "9:16": (768, 1344),
    "768x1344 (9:16)": (768, 1344),
    "736x1280 (9:16)": (736, 1280),
    # 4:3 Standard
    "4:3": (1152, 896),
    "1152x896 (4:3)": (1152, 896),
    "1152x864 (4:3)": (1152, 864),
    # 3:4 Portrait
    "3:4": (896, 1152),
    "896x1152 (3:4)": (896, 1152),
    "864x1152 (3:4)": (864, 1152),
    # 3:2 Photography
    "3:2": (1216, 832),
    "1216x832 (3:2)": (1216, 832),
    "1248x832 (3:2)": (1248, 832),
    # 2:3 Portrait
    "2:3": (832, 1216),
    "832x1216 (2:3)": (832, 1216),
    "832x1248 (2:3)": (832, 1248),
}


# ---------------------------------------------------------------------------
# Remote bootstrap code & generate() function on Google Colab VM
# Matching pepper0-prod.ipynb (gist 6767992f1ff927c4782c48724aa9abde)
# ---------------------------------------------------------------------------
REMOTE_BOOTSTRAP_CODE = r'''
import hashlib
import importlib.metadata
import importlib.util
import os
import re
import subprocess
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path

runtime_dir = Path("/content/pepper0_runtime")
HF_HOME_DIR = runtime_dir / "huggingface"
LORAS_DIR = runtime_dir / "loras"
OUTPUT_DIR = runtime_dir / "outputs"

for _d in (runtime_dir, HF_HOME_DIR, LORAS_DIR, OUTPUT_DIR):
    _d.mkdir(parents=True, exist_ok=True)

os.environ["HF_HOME"] = "/content/pepper0_runtime/huggingface"
if os.environ.get("HF_HUB_DISABLE_XET") != "1":
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
os.environ.pop("HF_HUB_CACHE", None)

MODEL_ID = "John6666/janku-v5-nsfw-trained-noobai-rou-wei-illustrious-xl-v50-sdxl"
LORA_URL = "https://civitai.com/api/download/models/1565694?fileId=1465505"
LORA_SHA256 = "291bca5dcdd688fa1a894458ca450013783cca65f59f25110bb46de62a12c49f"
LORA_FILENAME = "pepper0_illustrious_v11.safetensors"
LORA_PATH = LORAS_DIR / LORA_FILENAME

# Step 1: Verify GPU runtime
import torch

if not torch.cuda.is_available():
    raise RuntimeError("Google Colab GPU runtime (T4/L4/A100) required.")
_gpu_name = torch.cuda.get_device_name(0)
_vram_gib = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
print(f"[Colab-Bootstrap] GPU: {_gpu_name} | VRAM: {_vram_gib:.1f} GiB", flush=True)

# Step 2: Remove incompatible torchao and install Diffusers stack if missing
subprocess.run(
    [sys.executable, "-m", "pip", "uninstall", "-y", "torchao"],
    check=False,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)


def _version_tuple(pkg_name: str):
    try:
        raw = importlib.metadata.version(pkg_name)
        parts = []
        for token in raw.split(".")[:3]:
            digits = re.match(r"^(\d+)", token)
            parts.append(int(digits.group(1)) if digits else 0)
        while len(parts) < 3:
            parts.append(0)
        return tuple(parts)
    except Exception:
        return None


_pkg_checks = [
    # Diffusers 0.42 imports resolve_revision from huggingface_hub 1.x.
    # Transformers 4.x forces huggingface_hub<1, so install a coherent 5.x/1.x stack.
    ("diffusers", "diffusers", "diffusers>=0.42.1,<1", (0, 42, 1), (1, 0, 0)),
    ("transformers", "transformers", "transformers>=5,<6", (5, 0, 0), (6, 0, 0)),
    ("accelerate", "accelerate", "accelerate>=1,<2", (1, 0, 0), (2, 0, 0)),
    ("safetensors", "safetensors", "safetensors", None, None),
    ("huggingface_hub", "huggingface_hub", "huggingface_hub>=1,<2", (1, 0, 0), (2, 0, 0)),
    ("hf_xet", "hf-xet", "hf-xet", None, None),
    ("peft", "peft", "peft", None, None),
    ("requests", "requests", "requests", None, None),
    ("PIL", "Pillow", "Pillow", None, None),
]

_runtime_import_modules = ("diffusers", "transformers", "huggingface_hub", "accelerate", "peft")
_preloaded_runtime_modules = [name for name in _runtime_import_modules if name in sys.modules]

_required_pkgs = []
for _mod_name, _dist_name, _pip_spec, _min_v, _max_v in _pkg_checks:
    if importlib.util.find_spec(_mod_name) is None:
        _required_pkgs.append(_pip_spec)
        continue
    if _min_v is not None and _max_v is not None:
        _ver = _version_tuple(_dist_name)
        if _ver is None or not (_min_v <= _ver < _max_v):
            _required_pkgs.append(_pip_spec)

if _required_pkgs:
    # Resolve the Diffusers/Transformers/Hub trio together even when an
    # unrelated missing package triggered pip. Otherwise pip can move a valid
    # member of the stack to a version incompatible with another member.
    _required_pkgs = list(dict.fromkeys([
        *_required_pkgs,
        "diffusers>=0.42.1,<1",
        "transformers>=5,<6",
        "huggingface_hub>=1,<2",
    ]))
    print(f"[Colab-Bootstrap] Installing dependencies: {', '.join(_required_pkgs)}...", flush=True)
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "-q", *_required_pkgs],
        check=True,
    )

# Validate the on-disk package graph in a fresh interpreter. The Colab kernel
# may retain old modules after pip changes packages, so importing in this
# process alone can falsely pass against stale sys.modules entries.
_import_probe_code = (
    "import importlib.metadata as m; "
    "from diffusers import DiffusionPipeline, EulerAncestralDiscreteScheduler; "
    "import peft; "
    "print('Diffusers import OK; ' + ', '.join("
    "f'{p}={m.version(p)}' for p in ('diffusers','transformers','huggingface_hub','accelerate','peft')))"
)
_probe_env = os.environ.copy()
_probe_env.pop("CIVITAI_API_TOKEN", None)
_import_probe = subprocess.run(
    [sys.executable, "-c", _import_probe_code],
    capture_output=True,
    text=True,
    timeout=240,
    env=_probe_env,
)
if _import_probe.returncode != 0:
    raise RuntimeError(
        "Diffusers core import failed in a fresh Python process after dependency checks. "
        "The Colab runtime is not ready; complete traceback follows.\n"
        + _import_probe.stdout
        + _import_probe.stderr
    )
print("[Colab-Bootstrap] " + _import_probe.stdout.strip(), flush=True)

if _required_pkgs and _preloaded_runtime_modules:
    raise RuntimeError(
        "Dependencies changed after these modules were already imported in the Colab kernel: "
        + ", ".join(_preloaded_runtime_modules)
        + ". The fresh-process import check passed, but this kernel may hold stale modules. "
        "Restart the Colab runtime, then retry bootstrap."
    )

# Also import the pipeline in the active kernel before advertising readiness.
try:
    from diffusers import DiffusionPipeline, EulerAncestralDiscreteScheduler
except Exception as exc:
    import traceback

    _import_traceback = traceback.format_exc()
    raise RuntimeError(
        "Diffusers core import failed after dependency checks. "
        "The Colab runtime is not ready; inspect the complete traceback below.\n"
        + _import_traceback
    ) from exc

if "PIPELINE_LOADED" not in globals() or globals().get("pipe") is None:
    PIPELINE_LOADED = False
    pipe = None
    _current_lora_weight = None


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def _download_and_verify_lora(civitai_token=None) -> Path:
    token = (civitai_token or os.environ.get("CIVITAI_API_TOKEN") or "").strip()
    civitai_token = None
    os.environ.pop("CIVITAI_API_TOKEN", None)

    try:
        if LORA_PATH.is_file():
            existing_sha = _sha256_file(LORA_PATH)
            if existing_sha == LORA_SHA256:
                print(f"[Colab-Bootstrap] LoRA verified on VM: {LORA_PATH.name}", flush=True)
                return LORA_PATH
            print("[Colab-Bootstrap] Existing LoRA SHA-256 mismatch; re-downloading...", flush=True)
            LORA_PATH.unlink(missing_ok=True)

        if not token:
            try:
                from google.colab import userdata

                token = (userdata.get("CIVITAI_API_TOKEN") or "").strip()
            except Exception:
                token = ""

        import requests

        headers = {"User-Agent": "Mozilla/5.0"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        token = ""

        tmp_path = LORA_PATH.with_suffix(".safetensors.part")
        tmp_path.unlink(missing_ok=True)
        print(f"[Colab-Bootstrap] Downloading Pepper0 LoRA to {LORA_PATH}...", flush=True)

        try:
            resp = requests.get(
                LORA_URL,
                headers=headers,
                stream=True,
                allow_redirects=True,
                timeout=180,
            )
        finally:
            headers.clear()

        if resp.status_code in (401, 403):
            resp.close()
            raise RuntimeError(
                f"Civitai download rejected with HTTP {resp.status_code}. "
                "Please provide a valid CIVITAI_API_TOKEN."
            )
        resp.raise_for_status()

        h = hashlib.sha256()
        with open(tmp_path, "wb") as out_f:
            for chunk in resp.iter_content(chunk_size=1048576):
                if chunk:
                    out_f.write(chunk)
                    h.update(chunk)
        resp.close()

        digest = h.hexdigest().lower()
        if digest != LORA_SHA256:
            tmp_path.unlink(missing_ok=True)
            raise RuntimeError(
                f"LoRA SHA-256 verification failed: expected {LORA_SHA256}, got {digest}"
            )

        tmp_path.replace(LORA_PATH)
        print(f"[Colab-Bootstrap] LoRA downloaded and SHA-256 verified: {LORA_PATH.name}", flush=True)
        return LORA_PATH
    finally:
        token = ""
        civitai_token = None
        os.environ.pop("CIVITAI_API_TOKEN", None)


def ensure_pipeline_loaded(civitai_token=None):
    global PIPELINE_LOADED, pipe, _current_lora_weight

    if globals().get("PIPELINE_LOADED") and globals().get("pipe") is not None:
        civitai_token = None
        os.environ.pop("CIVITAI_API_TOKEN", None)
        return globals()["pipe"]

    _download_and_verify_lora(civitai_token=civitai_token)
    civitai_token = None
    os.environ.pop("CIVITAI_API_TOKEN", None)

    from diffusers import DiffusionPipeline, EulerAncestralDiscreteScheduler

    print(f"[Colab-Bootstrap] Loading base checkpoint: {MODEL_ID}...", flush=True)
    try:
        loaded_pipe = DiffusionPipeline.from_pretrained(
            MODEL_ID,
            torch_dtype=torch.float16,
            use_safetensors=True,
        )
    except Exception as dl_exc:
        if os.environ.get("HF_HUB_DISABLE_XET") != "1":
            print(
                f"[Colab-Bootstrap] Xet transport error ({dl_exc}); disabling Xet and retrying standard HTTP download...",
                flush=True,
            )
            os.environ["HF_XET_HIGH_PERFORMANCE"] = "0"
            os.environ["HF_HUB_DISABLE_XET"] = "1"
            try:
                import huggingface_hub.constants

                huggingface_hub.constants.HF_HUB_DISABLE_XET = True
            except Exception:
                pass
            loaded_pipe = DiffusionPipeline.from_pretrained(
                MODEL_ID,
                torch_dtype=torch.float16,
                use_safetensors=True,
            )
        else:
            raise

    loaded_pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(
        loaded_pipe.scheduler.config
    )
    loaded_pipe.load_lora_weights(
        str(LORAS_DIR),
        weight_name=LORA_FILENAME,
        adapter_name="pepper0",
    )
    loaded_pipe.set_adapters("pepper0", adapter_weights=0.7)
    loaded_pipe.enable_model_cpu_offload()
    loaded_pipe.vae.enable_slicing()
    loaded_pipe.vae.disable_tiling()
    try:
        loaded_pipe.enable_xformers_memory_efficient_attention()
    except Exception as xformers_exc:
        print(f"[Colab-Bootstrap] Optional xformers skipped: {xformers_exc}", flush=True)

    pipe = loaded_pipe
    _current_lora_weight = 0.7
    PIPELINE_LOADED = True
    globals()["pipe"] = pipe
    globals()["_current_lora_weight"] = _current_lora_weight
    globals()["PIPELINE_LOADED"] = True
    print("[Colab-Bootstrap] Pipeline and Pepper0 LoRA loaded and ready.", flush=True)
    return pipe


if globals().get("PRELOAD_DEFAULT_WEIGHTS", False):
    print("[Colab-Bootstrap] Preloading JANKU v5 + Pepper0 Illustrious v1.1 weights...", flush=True)
    ensure_pipeline_loaded()
else:
    print("[Colab-Bootstrap] Lazy weight loading active (weights load on first generation).", flush=True)


def generate(input_payload: dict):
    global _current_lora_weight

    values = input_payload["input"]
    positive_prompt = (values.get("positive_prompt") or values.get("prompt") or "").strip()
    negative_prompt = values.get("negative_prompt", "") or ""
    width = int(values.get("width", 1024))
    height = int(values.get("height", 1024))
    steps = int(values.get("steps", 30))
    cfg = float(values.get("cfg", 5.0))
    seed = int(values.get("seed", -1))
    if seed == -1:
        seed = int.from_bytes(os.urandom(4), "big") or 1

    lora_strength = float(values.get("lora_strength", 0.7))
    auto_trigger = bool(values.get("auto_trigger", True))

    if auto_trigger and positive_prompt and not re.search(r"\bpepper0\b", positive_prompt, re.IGNORECASE):
        positive_prompt = f"pepper0, {positive_prompt}"

    active_pipe = ensure_pipeline_loaded()

    if _current_lora_weight is None or abs(float(_current_lora_weight) - lora_strength) > 1e-6:
        active_pipe.set_adapters("pepper0", adapter_weights=lora_strength)
        _current_lora_weight = lora_strength
        globals()["_current_lora_weight"] = _current_lora_weight

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    run_id = f"pepper0_{width}x{height}_s{steps}_seed{seed}_{stamp}_{uuid.uuid4().hex[:6]}"
    image_path = OUTPUT_DIR / f"{run_id}.png"

    print(
        f"[Pepper0-Colab] Generating {width}x{height}, {steps} steps, CFG {cfg}, LoRA {lora_strength}, seed={seed}",
        flush=True,
    )
    generator = torch.Generator(device="cpu").manual_seed(seed)
    t0 = time.monotonic()
    try:
        with torch.no_grad():
            result = active_pipe(
                prompt=positive_prompt,
                negative_prompt=negative_prompt,
                width=width,
                height=height,
                num_inference_steps=steps,
                guidance_scale=cfg,
                generator=generator,
            )
        image = result.images[0]
    except torch.cuda.OutOfMemoryError as oom_exc:
        torch.cuda.empty_cache()
        raise RuntimeError(
            f"CUDA Out of Memory during {width}x{height} generation ({steps} steps). "
            f"Reduce dimensions or steps and retry. Details: {oom_exc}"
        ) from oom_exc
    elapsed = time.monotonic() - t0

    image.save(str(image_path), format="PNG")
    print(f"[Pepper0-Colab] Completed in {elapsed:.2f}s! Output: {image_path}", flush=True)
    return str(image_path), seed, elapsed


def pepper0_unload():
    import gc
    global PIPELINE_LOADED, pipe, _current_lora_weight
    pipe = None
    PIPELINE_LOADED = False
    _current_lora_weight = None
    globals()["pipe"] = None
    globals()["PIPELINE_LOADED"] = False
    globals()["_current_lora_weight"] = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    print("[Pepper0-Colab] Unloaded Diffusers pipeline memory (NVMe disk cache preserved).", flush=True)


def pepper0_cache_status():
    lora_ok = bool(LORA_PATH.is_file() and _sha256_file(LORA_PATH) == LORA_SHA256)
    hf_hub_dir = HF_HOME_DIR / "hub"
    base_cached = hf_hub_dir.is_dir() and any(hf_hub_dir.glob("models--John6666--*"))
    return {
        "lora_verified": lora_ok,
        "base_cached": bool(base_cached),
        "all_cached": bool(lora_ok and base_cached),
    }


print("__PEPPER0_COLAB_READY__", flush=True)
'''


# ---------------------------------------------------------------------------
# Google Colab session runner via `google-colab-cli`
# ---------------------------------------------------------------------------
class ColabSingleThreadRunner:
    """
    Manages Google Colab sessions using `google-colab-cli`, runs the Diffusers
    `JANKU v5 + Pepper0 Illustrious v1.1` runtime in `/content/pepper0_runtime`,
    and serializes image generation via a single-thread mutex lock.
    """

    def __init__(
        self,
        session_name: str = DEFAULT_SESSION_NAME,
        gpu_type: str = "T4",
        high_mem: bool = False,
        notebook_path: Optional[str] = None,
        output_dir: str = "./outputs",
        keep_alive_on_exit: bool = False,
        use_wsl: bool = False,
        assign_retries: int = 3,
        assign_retry_delay: int = 20,
        preload_weights: bool = False,
        initial_model_id: str = JANKU_MODEL_ID,
        initial_variant: Optional[str] = None,
    ):
        descriptor = get_registered_model(initial_model_id)
        resolved_variant: Optional[str] = None
        if descriptor.id == MOSS_COLAB_MODEL_ID:
            candidate_variant = (initial_variant or "sft").strip().lower()
            if candidate_variant not in ("sft", "base"):
                raise ValueError(f"Unsupported MOSS variant '{initial_variant}'. Expected 'sft' or 'base'.")
            resolved_variant = candidate_variant

        self.session_name = session_name
        self.gpu_type = gpu_type
        self.high_mem = high_mem
        self.notebook_path = notebook_path
        self.output_dir = Path(output_dir).resolve()
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.keep_alive_on_exit = keep_alive_on_exit
        self.use_wsl = use_wsl
        self.assign_retries = assign_retries
        self.assign_retry_delay = assign_retry_delay
        self.preload_weights = preload_weights

        # Synchronization lock ensuring strict single-thread execution on Colab kernel
        self._lock = threading.Lock()
        self._is_ready = False
        self._pipeline_loaded = False
        self._last_error: Optional[str] = None
        self._cli_prefix: List[str] = ["colab"]
        self._win_shim_path: Optional[Path] = None

        # Multi-model registry, ownership, switch & cache state (v1)
        self.active_model_id: str = descriptor.id
        self.active_variant: Optional[str] = resolved_variant
        self.session_ownership: str = "unknown"  # "unknown" | "app_owned" | "user_owned"
        self.switch_state: str = "idle"
        self.active_job_stage: str = "idle"
        self._eligibility: Optional[Dict[str, Any]] = None
        self._bootstrapped_adapters: set = set()
        self._cache_state: Dict[str, str] = {
            JANKU_MODEL_ID: "miss",
            MOSS_COLAB_MODEL_ID: "miss",
        }
        self._switch_timings_ms: Dict[str, float] = {}

    @staticmethod
    def _win_to_wsl_path(win_path: str) -> str:
        """Convert Windows path (C:\\Users\\...) to WSL path (/mnt/c/Users/...)."""
        p = Path(win_path).resolve()
        drive = p.drive.rstrip(":").lower()
        rest = p.as_posix().split(":", 1)[-1].lstrip("/")
        return f"/mnt/{drive}/{rest}"

    def _activate_windows_shim(self, python_exe: Optional[Path] = None) -> List[str]:
        shim_file = Path(tempfile.gettempdir()) / "colab_windows_shim.py"
        shim_file.write_text(WINDOWS_COLAB_WRAPPER_CODE, encoding="utf-8")
        self._win_shim_path = shim_file
        py_bin = str(python_exe) if python_exe and python_exe.is_file() else sys.executable
        return [py_bin, str(shim_file)]

    def _prepare_cli_command(self) -> None:
        """
        Automatically detect the appropriate method to run `colab` on Linux/macOS/Windows.
        """
        if IS_WINDOWS and self.use_wsl:
            if shutil.which("wsl") is None:
                raise RuntimeError("You specified --use-wsl, but WSL is not installed on this system.")
            self._cli_prefix = ["wsl", "colab"]
            logger.info("Using WSL2 mode on Windows: 'wsl colab'")
            return

        bin_subdir = "Scripts" if IS_WINDOWS else "bin"
        colab_bin = "colab.exe" if IS_WINDOWS else "colab"
        py_bin = "python.exe" if IS_WINDOWS else "python"

        # 1. Highest priority: colab in local .venv of this project
        local_venv_dir = Path(__file__).resolve().parent / ".venv" / bin_subdir
        local_venv_colab = local_venv_dir / colab_bin
        if local_venv_colab.is_file():
            test_proc = subprocess.run(
                [str(local_venv_colab), "version"],
                text=True,
                capture_output=True,
            )
            if test_proc.returncode == 0:
                self._cli_prefix = [str(local_venv_colab)]
                logger.info("Using local .venv colab: %s", local_venv_colab)
                return
            if IS_WINDOWS and any(m in test_proc.stderr for m in ("termios", "tty", "fcntl")):
                logger.info(
                    "Detected missing Unix modules on Windows PyPI. "
                    "Activating automatic Windows Compatibility Shim (.venv)..."
                )
                self._cli_prefix = self._activate_windows_shim(local_venv_dir / py_bin)
                return

        # 2. Check colab in current active environment Scripts/bin
        venv_dir = Path(sys.prefix) / bin_subdir
        venv_colab = venv_dir / colab_bin
        if venv_colab.is_file():
            test_proc = subprocess.run(
                [str(venv_colab), "version"],
                text=True,
                capture_output=True,
            )
            if test_proc.returncode == 0:
                self._cli_prefix = [str(venv_colab)]
                logger.info("Using active environment colab: %s", venv_colab)
                return
            if IS_WINDOWS and any(m in test_proc.stderr for m in ("termios", "tty", "fcntl")):
                logger.info(
                    "Detected missing Unix modules on Windows PyPI. "
                    "Activating automatic Windows Compatibility Shim (sys.prefix)..."
                )
                self._cli_prefix = self._activate_windows_shim(venv_dir / py_bin)
                return

        if shutil.which("colab") is not None:
            if not IS_WINDOWS:
                self._cli_prefix = ["colab"]
                return

            test_proc = subprocess.run(
                ["colab", "version"],
                text=True,
                capture_output=True,
            )
            if test_proc.returncode == 0:
                self._cli_prefix = ["colab"]
                logger.info("Using system 'colab' command directly on Windows Native.")
                return

            if any(m in test_proc.stderr for m in ("termios", "tty", "fcntl")):
                logger.info(
                    "Detected missing Unix modules on Windows PyPI. "
                    "Activating automatic Windows Compatibility Shim..."
                )
                self._cli_prefix = self._activate_windows_shim()
                return

        raise RuntimeError(
            "Command 'colab' not found. Please verify your virtual environment or install google-colab-cli:\n"
            "  pip install google-colab-cli"
        )

    def _ensure_authenticated_interactive(self) -> None:
        """
        Verify Google Colab OAuth2 authentication.
        """
        cmd = self._cli_prefix + ["--auth", "oauth2", "sessions"]
        logger.info("Checking Google Colab CLI authentication (%s)...", " ".join(cmd))
        env = os.environ.copy()
        env["OAUTHLIB_RELAX_TOKEN_SCOPE"] = "1"
        proc = subprocess.run(cmd, env=env)
        if proc.returncode != 0:
            raise RuntimeError(
                f"Google Colab CLI authentication failed (exit code {proc.returncode}). "
                "Please run: colab --auth oauth2 sessions"
            )

    @staticmethod
    def _is_session_lost_error(err_text: str) -> bool:
        lower = err_text.lower()
        return ("session" in lower and "not found" in lower) or "no active sessions" in lower

    @staticmethod
    def _is_recoverable_lazy_load_error(err_text: str) -> bool:
        lower = err_text.lower()
        non_recoverable = (
            "cuda out of memory",
            "outofmemoryerror",
            "civitai download rejected",
            "http 401",
            "http 403",
            "civitai_api_token",
            "sha-256 verification failed",
            "toomanyassignmentserror",
            "412",
        )
        return not any(marker in lower for marker in non_recoverable)

    def _run_cli(
        self,
        args: list,
        input_text: Optional[str] = None,
        timeout: int = 1800,
        stream_output: bool = False,
    ) -> str:
        """
        Execute `colab ...` command and return complete stdout.
        Supports real-time console streaming if stream_output=True.
        Never logs `input_text` and redacts any secret tokens from output/errors.
        """
        cmd = self._cli_prefix + ["--auth", "oauth2"] + args
        logger.info("Executing CLI: %s", " ".join(cmd[:6]) + ("..." if len(cmd) > 6 else ""))

        env = os.environ.copy()
        env["OAUTHLIB_RELAX_TOKEN_SCOPE"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"

        if stream_output:
            collected_lines: List[str] = []
            with subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE if input_text is not None else None,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
            ) as proc:
                if input_text is not None and proc.stdin is not None:
                    try:
                        proc.stdin.write(input_text)
                        proc.stdin.close()
                    except Exception as exc:
                        logger.warning("Error writing stdin: %s", _sanitize_secret(str(exc)))

                assert proc.stdout is not None
                for raw_line in proc.stdout:
                    line = _sanitize_secret(_clean_cli_output(raw_line))
                    try:
                        sys.stdout.write(line)
                    except UnicodeEncodeError:
                        sys.stdout.write(
                            line.encode(sys.stdout.encoding or "utf-8", errors="backslashreplace").decode(
                                sys.stdout.encoding or "utf-8"
                            )
                        )
                    sys.stdout.flush()
                    collected_lines.append(line)

                proc.wait(timeout=timeout)
                full_out = _clean_cli_output("".join(collected_lines))
                if proc.returncode != 0:
                    err_msg = _sanitize_secret(
                        f"Command {' '.join(cmd[:4])}... failed (exit code {proc.returncode}):\n{full_out}"
                    )
                    if self._is_session_lost_error(err_msg):
                        self._is_ready = False
                        self._pipeline_loaded = False
                    raise RuntimeError(err_msg)
                return full_out

        proc = subprocess.run(
            cmd,
            input=input_text,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            timeout=timeout,
            env=env,
        )
        safe_stdout = _sanitize_secret(_clean_cli_output(proc.stdout))
        safe_stderr = _sanitize_secret(_clean_cli_output(proc.stderr))
        if proc.returncode != 0:
            err_msg = _sanitize_secret(
                f"Command {' '.join(cmd[:4])}... failed (exit code {proc.returncode}):\n"
                f"STDOUT: {safe_stdout}\nSTDERR: {safe_stderr}"
            )
            if self._is_session_lost_error(err_msg):
                self._is_ready = False
                self._pipeline_loaded = False
            raise RuntimeError(err_msg)
        return safe_stdout

    def _ensure_remote_pipeline_loaded(self) -> None:
        """
        Ensure `ensure_pipeline_loaded()` has finished on the Colab VM.
        Checks VM state first so `CIVITAI_API_TOKEN` is passed ephemerally via stdin
        only if the LoRA file is missing on the VM, and never persisted to disk.
        """
        check_code = (
            "import os, hashlib\n"
            "if 'ensure_pipeline_loaded' not in globals():\n"
            "    raise RuntimeError('__KERNEL_NEEDS_BOOTSTRAP__')\n"
            "loaded = bool(globals().get('PIPELINE_LOADED', False) and globals().get('pipe') is not None)\n"
            "lora_ok = False\n"
            "p = globals().get('LORA_PATH')\n"
            "expected = str(globals().get('LORA_SHA256', '')).lower()\n"
            "if p and os.path.isfile(str(p)):\n"
            "    h = hashlib.sha256()\n"
            "    with open(str(p), 'rb') as f:\n"
            "        for chunk in iter(lambda: f.read(1048576), b''):\n"
            "            h.update(chunk)\n"
            "    lora_ok = (h.hexdigest().lower() == expected)\n"
            "print(f'__PEPPER0_VM_STATE__:{int(loaded)}:{int(lora_ok)}', flush=True)\n"
        )
        state_out = self._run_cli(
            ["exec", "--timeout", "60", "-s", self.session_name],
            input_text=check_code,
            timeout=90,
        )
        match = re.search(r"__PEPPER0_VM_STATE__:(\d):(\d)", state_out)
        vm_loaded = bool(match and match.group(1) == "1")
        vm_lora_ok = bool(match and match.group(2) == "1")
        if vm_loaded:
            self._pipeline_loaded = True
            return

        token_literal = "None"
        if not vm_lora_ok:
            civitai_token = os.environ.get("CIVITAI_API_TOKEN", "").strip()
            if civitai_token:
                token_literal = repr(civitai_token)

        load_snippet = (
            "import os\n"
            f"_ephemeral_tok = {token_literal}\n"
            "try:\n"
            "    ensure_pipeline_loaded(civitai_token=_ephemeral_tok)\n"
            "finally:\n"
            "    _ephemeral_tok = None\n"
            "    os.environ.pop('CIVITAI_API_TOKEN', None)\n"
            "print('__PEPPER0_PIPELINE_LOADED__', flush=True)\n"
        )
        self._run_cli(
            ["exec", "--timeout", "1800", "-s", self.session_name],
            input_text=load_snippet,
            timeout=1860,
            stream_output=True,
        )
        self._pipeline_loaded = True

    def _run_bootstrap_script(self, preload_weights: Optional[bool] = None) -> None:
        """Push and execute REMOTE_BOOTSTRAP_CODE on Colab VM (without writing secrets to disk)."""
        effective_preload = self.preload_weights if preload_weights is None else bool(preload_weights)
        self._pipeline_loaded = False

        # Never write CIVITAI_API_TOKEN into the temporary bootstrap file.
        script_body = "PRELOAD_DEFAULT_WEIGHTS = False\n" + REMOTE_BOOTSTRAP_CODE
        with tempfile.NamedTemporaryFile("w", suffix="_bootstrap.py", delete=False, encoding="utf-8") as tmp:
            tmp.write(script_body)
            bootstrap_file = tmp.name

        try:
            boot_arg = (
                self._win_to_wsl_path(bootstrap_file)
                if (IS_WINDOWS and self.use_wsl)
                else bootstrap_file
            )
            out = self._run_cli(
                ["exec", "--timeout", "1800", "-s", self.session_name, "-f", boot_arg],
                timeout=3600,
                stream_output=True,
            )
            if "__PEPPER0_COLAB_READY__" not in out:
                raise RuntimeError(
                    "Colab bootstrap did not confirm readiness. "
                    "The remote runtime may have failed dependency or Diffusers import checks.\n"
                    + _sanitize_secret(_clean_cli_output(out))
                )
        finally:
            Path(bootstrap_file).unlink(missing_ok=True)

        if effective_preload:
            logger.info("Eager weight preload enabled; loading JANKU v5 + Pepper0 Illustrious v1.1...")
            self._ensure_remote_pipeline_loaded()

    def _run_moss_bootstrap_script(
        self,
        variant: str = "sft",
        preload_weights: Optional[bool] = None,
    ) -> None:
        """Push and execute REMOTE_MOSS_BOOTSTRAP_CODE on Colab VM."""
        effective_preload = self.preload_weights if preload_weights is None else bool(preload_weights)
        self._pipeline_loaded = False
        preload_literal = "True" if effective_preload else "False"
        script_body = (
            f"PRELOAD_DEFAULT_WEIGHTS = {preload_literal}\n"
            f"MOSS_PRELOAD_VARIANT = {repr(variant)}\n"
            + REMOTE_MOSS_BOOTSTRAP_CODE
        )
        with tempfile.NamedTemporaryFile("w", suffix="_moss_bootstrap.py", delete=False, encoding="utf-8") as tmp:
            tmp.write(script_body)
            bootstrap_file = tmp.name
        try:
            boot_arg = (
                self._win_to_wsl_path(bootstrap_file)
                if (IS_WINDOWS and self.use_wsl)
                else bootstrap_file
            )
            out = self._run_cli(
                ["exec", "--timeout", "1800", "-s", self.session_name, "-f", boot_arg],
                timeout=3600,
                stream_output=True,
            )
            if "__MOSS_COLAB_READY__" not in out:
                raise RuntimeError(
                    "MOSS Colab bootstrap did not confirm readiness.\n"
                    + _sanitize_secret(_clean_cli_output(out))
                )
        finally:
            Path(bootstrap_file).unlink(missing_ok=True)
        if effective_preload:
            self._pipeline_loaded = True
            self._cache_state[MOSS_COLAB_MODEL_ID] = "warm"

    def check_colab_eligibility(self, force_refresh: bool = False) -> Dict[str, Any]:
        """Inspect subscription tier via `colab usage` without bypassing Colab policies."""
        if self._eligibility is not None and not force_refresh:
            return dict(self._eligibility)
        try:
            self._prepare_cli_command()
            self._ensure_authenticated_interactive()
            usage_out = self._run_cli(["usage"], timeout=45)
            parsed = parse_colab_usage_eligibility(usage_out)
        except Exception as exc:
            parsed = {
                "tier": "unknown",
                "has_compute_units": None,
                "headless_permitted": False,
                "detail": _sanitize_secret(f"Could not verify Colab tier ({exc}); use browser notebook handoff."),
            }
        self._eligibility = parsed
        return dict(parsed)

    def _require_headless_eligibility(self) -> Dict[str, Any]:
        info = self.check_colab_eligibility()
        if not info.get("headless_permitted", False):
            raise ColabPolicyBlockedError(info.get("detail") or "Colab free-tier policy blocks headless automation.")
        return info

    def _inspect_remote_ownership(self) -> str:
        """
        Inspect `/content/.perchance_owner.json` on an active session to distinguish
        app-managed runtimes from user-owned browser sessions.
        """
        probe = (
            "import json, os\n"
            f"p = {repr(OWNER_MARKER_PATH)}\n"
            "if os.path.isfile(p):\n"
            "    print('__OWNER__:' + open(p, encoding='utf-8').read().strip(), flush=True)\n"
            "else:\n"
            "    print('__OWNER__:NONE', flush=True)\n"
        )
        out = self._run_cli(["exec", "--timeout", "45", "-s", self.session_name], input_text=probe, timeout=60)
        if "__OWNER__:{".lower() in out.lower():
            return "app_owned"
        return "user_owned"

    def _write_remote_ownership(self, model_id: str) -> None:
        payload = json.dumps(
            {
                "owner": "perchance-desktop",
                "session_name": self.session_name,
                "active_model_id": model_id,
                "schema_version": REGISTRY_SCHEMA_VERSION,
            }
        )
        code = (
            f"with open({repr(OWNER_MARKER_PATH)}, 'w', encoding='utf-8') as _f:\n"
            f"    _f.write({repr(payload)})\n"
            "print('__OWNER_SET__', flush=True)\n"
        )
        self._run_cli(["exec", "--timeout", "45", "-s", self.session_name], input_text=code, timeout=60)
        self.session_ownership = "app_owned"

    def _unload_active_adapter_memory(self) -> None:
        """Release active GPU/RAM tensors inside the VM while keeping NVMe disk caches intact."""
        self.switch_state = "unloading_active"
        if self.active_model_id == JANKU_MODEL_ID:
            snippet = "if 'pepper0_unload' in globals(): pepper0_unload()\nprint('__UNLOADED__', flush=True)\n"
        else:
            snippet = "if 'moss_unload' in globals(): moss_unload()\nprint('__UNLOADED__', flush=True)\n"
        try:
            self._run_cli(["exec", "--timeout", "60", "-s", self.session_name], input_text=snippet, timeout=90)
        except Exception as exc:
            logger.warning("Unload skipped or session offline during unload: %s", _sanitize_secret(str(exc)))
        self._pipeline_loaded = False

    def switch_model(
        self,
        target_model_id: str,
        variant: Optional[str] = None,
        preload: bool = False,
        allow_user_takeover: bool = False,
    ) -> Dict[str, Any]:
        """Serialized, ownership-aware switch between registered Colab adapters."""
        if not self._lock.acquire(blocking=False):
            raise ColabBusyError(f"Colab runner is busy ({self.switch_state}/{self.active_job_stage}). Try again after current operation.")
        t0 = time.monotonic()
        try:
            return self._switch_model_unlocked(
                target_model_id=target_model_id,
                variant=variant,
                preload=preload,
                allow_user_takeover=allow_user_takeover,
                started_at=t0,
            )
        finally:
            self._lock.release()

    def _switch_model_unlocked(
        self,
        target_model_id: str,
        variant: Optional[str],
        preload: bool,
        allow_user_takeover: bool,
        started_at: float,
    ) -> Dict[str, Any]:
        self.switch_state = "validating_target"
        descriptor = get_registered_model(target_model_id)
        target_variant = (variant or ("sft" if descriptor.id == MOSS_COLAB_MODEL_ID else None))

        self._require_headless_eligibility()
        self._prepare_cli_command()
        self._ensure_authenticated_interactive()

        sessions_out = self._run_cli(["sessions"], timeout=90)
        session_exists = self.session_name in sessions_out
        if session_exists:
            ownership = self._inspect_remote_ownership()
            self.session_ownership = ownership
            if ownership == "user_owned" and not allow_user_takeover:
                self.switch_state = "conflict_user_owned"
                raise UserOwnedSessionConflictError(
                    f"Colab session '{self.session_name}' is user-owned. Refusing to modify or unload it without explicit confirmation."
                )

        if self._is_ready and (self.active_model_id != descriptor.id or (target_variant and self.active_variant != target_variant)):
            if session_exists:
                self._unload_active_adapter_memory()

        self.switch_state = "ensuring_runtime"
        if not session_exists:
            self._run_cli(["new", "-s", self.session_name, "--gpu", self.gpu_type], timeout=300, stream_output=True)
            self._bootstrapped_adapters.clear()
            self._write_remote_ownership(descriptor.id)
        elif self.session_ownership != "app_owned":
            self._write_remote_ownership(descriptor.id)

        self.switch_state = "bootstrapping_adapter"
        if descriptor.id == JANKU_MODEL_ID:
            self._run_bootstrap_script(preload_weights=preload)
            self._bootstrapped_adapters.add(JANKU_MODEL_ID)
            if preload:
                self._cache_state[JANKU_MODEL_ID] = "warm"
        else:
            self._run_moss_bootstrap_script(variant=target_variant or "sft", preload_weights=preload)
            self._bootstrapped_adapters.add(MOSS_COLAB_MODEL_ID)

        self.active_model_id = descriptor.id
        self.active_variant = target_variant
        self._is_ready = True
        self._last_error = None
        self.switch_state = "ready"
        elapsed_ms = round((time.monotonic() - started_at) * 1000.0, 1)
        self._switch_timings_ms[f"{descriptor.id}:{target_variant or 'default'}"] = elapsed_ms
        return {
            "status": "ready",
            "active_model_id": self.active_model_id,
            "active_variant": self.active_variant,
            "session_ownership": self.session_ownership,
            "pipeline_loaded": self._pipeline_loaded,
            "cache_state": self._cache_state.get(descriptor.id, "miss"),
            "elapsed_ms": elapsed_ms,
        }

    def start_and_bootstrap(self, force_new: bool = False, preload_weights: Optional[bool] = None) -> None:
        """
        Public entry point to initialize or reconnect to Google Colab.
        """
        with self._lock:
            self._start_and_bootstrap_unlocked(force_new=force_new, preload_weights=preload_weights)

    def _start_and_bootstrap_unlocked(
        self,
        force_new: bool = False,
        preload_weights: Optional[bool] = None,
    ) -> None:
        """
        Internal implementation of start_and_bootstrap.
        Must be called while self._lock is held.
        """
        effective_preload = self.preload_weights if preload_weights is None else bool(preload_weights)
        if self._is_ready and not force_new:
            if effective_preload and not self._pipeline_loaded:
                self._ensure_remote_pipeline_loaded()
            return

        try:
            self._prepare_cli_command()
            self._ensure_authenticated_interactive()

            # 1. Check existing session or create new one
            self._require_headless_eligibility()
            sessions_out = self._run_cli(["sessions"], timeout=90)
            if sessions_out and self.session_name in sessions_out:
                ownership = self._inspect_remote_ownership()
                self.session_ownership = ownership
                if ownership == "user_owned" and force_new:
                    raise UserOwnedSessionConflictError(
                        f"Colab session '{self.session_name}' is user-owned; refusing to terminate it automatically."
                    )
            if force_new and self.session_name in sessions_out:
                logger.info("force_new requested, terminating app-owned stale session: %s", self.session_name)
                try:
                    self._run_cli(["delete", "-s", self.session_name], timeout=60)
                except Exception as del_err:
                    logger.warning("Could not delete stale session: %s", _sanitize_secret(str(del_err)))
                sessions_out = ""
                self._bootstrapped_adapters.clear()
                self.session_ownership = "none"

            if self.session_name not in sessions_out:
                logger.info(
                    "Initializing new Colab runtime (session=%s, gpu=%s)...",
                    self.session_name,
                    self.gpu_type,
                )
                new_cmd = ["new", "-s", self.session_name, "--gpu", self.gpu_type]
                if self.high_mem:
                    new_cmd.append("--high-mem")

                allocated = False
                last_err = None
                for attempt in range(1, self.assign_retries + 1):
                    try:
                        self._run_cli(new_cmd, timeout=300, stream_output=True)
                        allocated = True
                        break
                    except Exception as exc:
                        last_err = exc
                        err_str = str(exc)
                        if "Service Unavailable" in err_str or "503" in err_str:
                            logger.warning(
                                "[Colab 503] Colab %s GPU cluster is busy/unavailable (attempt %d/%d). Waiting %ds...",
                                self.gpu_type,
                                attempt,
                                self.assign_retries,
                                self.assign_retry_delay,
                            )
                            if attempt < self.assign_retries:
                                time.sleep(self.assign_retry_delay)
                        elif "412" in err_str or "TooManyAssignmentsError" in err_str:
                            logger.error(
                                "[Colab 412] Assignment limit reached or free GPU quota exhausted."
                            )
                            raise
                        else:
                            raise

                if not allocated and last_err:
                    raise last_err
            else:
                logger.info("Reusing existing Colab session: %s", self.session_name)

            # 2. If user specified custom notebook, execute it first
            if self.notebook_path:
                nb_path = Path(self.notebook_path).resolve()
                if not nb_path.exists():
                    raise FileNotFoundError(f"Notebook file not found: {nb_path}")
                nb_arg = self._win_to_wsl_path(str(nb_path)) if (IS_WINDOWS and self.use_wsl) else str(nb_path)
                logger.info("Executing Colab Notebook: %s", nb_arg)
                self._run_cli(
                    ["exec", "--timeout", "1800", "-s", self.session_name, "-f", nb_arg],
                    timeout=3600,
                    stream_output=True,
                )

            # 3. Record ownership & bootstrap selected Colab adapter on VM (lazy by default)
            self._write_remote_ownership(self.active_model_id)
            if self.active_model_id == MOSS_COLAB_MODEL_ID:
                logger.info("Bootstrapping Colab MOSS-Image (ComfyUI) on Colab VM...")
                self._run_moss_bootstrap_script(
                    variant=self.active_variant or "sft",
                    preload_weights=effective_preload,
                )
                self._bootstrapped_adapters.add(MOSS_COLAB_MODEL_ID)
            else:
                logger.info("Bootstrapping %s (Diffusers) on Colab VM...", MODEL_DISPLAY_NAME)
                self._run_bootstrap_script(preload_weights=effective_preload)
                self._bootstrapped_adapters.add(JANKU_MODEL_ID)

            self._last_error = None
            self._is_ready = True
            self.switch_state = "ready"
            logger.info("Colab session '%s' is ready to serve single-thread API requests!", self.session_name)
        except Exception as exc:
            self._is_ready = False
            self._pipeline_loaded = False
            self._last_error = _sanitize_secret(str(exc))
            raise

    def _poll_job_receipt(self, receipt_path: str, max_wait_sec: int = 180) -> Optional[dict]:
        """
        Recover task result if `colab exec` WebSocket drops temporarily.
        """
        logger.info("Checking task status on Colab VM (%s)...", receipt_path)
        check_code = (
            "import json, os\n"
            f"p = {repr(receipt_path)}\n"
            "if os.path.exists(p):\n"
            "    print('__RECEIPT__:' + open(p, encoding='utf-8').read(), flush=True)\n"
            "elif 'generate' not in globals():\n"
            "    print('__KERNEL_RESET__', flush=True)\n"
            "else:\n"
            "    print('__STILL_RUNNING__', flush=True)\n"
        )

        deadline = time.time() + max_wait_sec
        while time.time() < deadline:
            time.sleep(5)
            try:
                out = self._run_cli(
                    ["exec", "--timeout", "30", "-s", self.session_name],
                    input_text=check_code,
                    timeout=45,
                )
            except Exception as poll_exc:
                logger.warning("Polling retry after temporary connection error: %s", _sanitize_secret(str(poll_exc)))
                continue

            if "__RECEIPT__:" in out:
                raw_json = out.split("__RECEIPT__:", 1)[1].strip().splitlines()[0]
                return json.loads(raw_json)
            if "__KERNEL_RESET__" in out:
                logger.warning("Detected Colab Kernel restart. Re-bootstrapping environment...")
                self._pipeline_loaded = False
                self._run_bootstrap_script(preload_weights=self.preload_weights)
                return None
        return None

    def generate_image(self, params: dict) -> dict:
        """
        Send generation request to `generate()` on Colab and download output to local outputs directory.
        Protected by self._lock to ensure single-thread sequential execution.
        """
        with self._lock:
            if not self._is_ready:
                logger.info("Colab runtime not ready, attempting initialization/reconnection...")
                self._start_and_bootstrap_unlocked()
                if not self._is_ready:
                    raise RuntimeError(f"Colab runtime not ready: {self._last_error or 'GPU not allocated'}")

            was_pipeline_loaded = self._pipeline_loaded
            if not self._pipeline_loaded:
                try:
                    self._ensure_remote_pipeline_loaded()
                except RuntimeError as load_exc:
                    err_text = str(load_exc)
                    session_lost = self._is_session_lost_error(err_text)
                    if session_lost or "__KERNEL_NEEDS_BOOTSTRAP__" in err_text or self._is_recoverable_lazy_load_error(err_text):
                        logger.warning(
                            "Lazy pipeline load hit recoverable error (%s). Retrying via eager bootstrap...",
                            _sanitize_secret(err_text.splitlines()[0]),
                        )
                        self._is_ready = False
                        self._pipeline_loaded = False
                        self._start_and_bootstrap_unlocked(force_new=session_lost, preload_weights=True)
                    else:
                        raise

            job_id = uuid.uuid4().hex[:10]
            receipt_path = f"/content/pepper0_runtime/outputs/job_{job_id}.json"
            payload_json = json.dumps({"input": params}, ensure_ascii=False)

            remote_snippet = (
                "import json\n"
                "if 'generate' not in globals():\n"
                "    raise RuntimeError('__KERNEL_NEEDS_BOOTSTRAP__')\n"
                f"_req = json.loads({repr(payload_json)})\n"
                "_img_path, _seed, _elapsed = generate(_req)\n"
                "_meta = {'remote_path': _img_path, 'seed': _seed, 'elapsed': _elapsed}\n"
                f"with open({repr(receipt_path)}, 'w', encoding='utf-8') as _f:\n"
                "    json.dump(_meta, _f)\n"
                "print('__RESULT_JSON__:' + json.dumps(_meta), flush=True)\n"
            )

            def _exec_generate_once() -> Optional[dict]:
                stdout = self._run_cli(
                    ["exec", "--timeout", "1800", "-s", self.session_name],
                    input_text=remote_snippet,
                    timeout=1860,
                    stream_output=True,
                )
                match = re.search(r"__RESULT_JSON__:(\{.*\})", stdout)
                if match:
                    return json.loads(match.group(1))
                return None

            result_meta: Optional[dict] = None
            try:
                result_meta = _exec_generate_once()
            except RuntimeError as exc:
                err_text = str(exc)
                if self._is_session_lost_error(err_text):
                    logger.warning(
                        "Colab session '%s' was disconnected or expired on server (%s). "
                        "Re-allocating Colab VM and bootstrapping environment...",
                        self.session_name,
                        _sanitize_secret(err_text.strip()),
                    )
                    self._is_ready = False
                    self._pipeline_loaded = False
                    self._start_and_bootstrap_unlocked(
                        force_new=True,
                        preload_weights=(True if not was_pipeline_loaded else self.preload_weights),
                    )
                    result_meta = _exec_generate_once()
                elif "__KERNEL_NEEDS_BOOTSTRAP__" in err_text:
                    logger.warning("Kernel restarted, reloading Pepper0 environment and retrying...")
                    self._pipeline_loaded = False
                    self._run_bootstrap_script(
                        preload_weights=(True if not was_pipeline_loaded else self.preload_weights)
                    )
                    result_meta = _exec_generate_once()
                elif "Connection was lost" in err_text:
                    logger.warning(
                        "colab-cli WebSocket connection dropped temporarily while GPU is busy. "
                        "Waiting for result receipt from %s...",
                        receipt_path,
                    )
                    result_meta = self._poll_job_receipt(receipt_path, max_wait_sec=180)
                elif (not was_pipeline_loaded) and self._is_recoverable_lazy_load_error(err_text):
                    logger.warning(
                        "First lazy-load generation failed with recoverable error (%s). "
                        "Re-bootstrapping with preload_weights=True...",
                        _sanitize_secret(err_text.splitlines()[0]),
                    )
                    self._is_ready = False
                    self._pipeline_loaded = False
                    self._start_and_bootstrap_unlocked(force_new=False, preload_weights=True)
                    result_meta = _exec_generate_once()
                else:
                    raise

            if not result_meta:
                raise RuntimeError("No image output received from Colab VM.")

            self._pipeline_loaded = True
            remote_path = result_meta["remote_path"]
            used_seed = result_meta["seed"]
            elapsed_sec = result_meta.get("elapsed", 0.0)

            local_filename = Path(remote_path).name
            local_path = self.output_dir / local_filename
            download_target = (
                self._win_to_wsl_path(str(local_path))
                if (IS_WINDOWS and self.use_wsl)
                else str(local_path)
            )

            self._run_cli(
                ["download", "-s", self.session_name, remote_path, download_target],
                timeout=180,
            )

            return {
                "local_path": str(local_path),
                "remote_path": remote_path,
                "seed": used_seed,
                "elapsed": elapsed_sec,
            }

    def stop(self) -> None:
        """Stop Colab session upon API server shutdown if --keep-session flag is not set."""
        with self._lock:
            if not self._is_ready or self.keep_alive_on_exit:
                return
            if self.session_ownership == "user_owned":
                logger.info("Leaving user-owned Colab session '%s' running.", self.session_name)
                return
            try:
                logger.info("Stopping Colab session '%s'...", self.session_name)
                self._run_cli(["stop", "-s", self.session_name], timeout=60)
            except Exception as exc:
                logger.warning("Failed to stop Colab session automatically: %s", _sanitize_secret(str(exc)))
            finally:
                self._is_ready = False
                self._pipeline_loaded = False
                self.switch_state = "idle"

    def cancel_active_job(self) -> Dict[str, Any]:
        """Attempt genuine server-side interruption where supported (ComfyUI MOSS only)."""
        if self.active_model_id == MOSS_COLAB_MODEL_ID and self._is_ready:
            try:
                out = self._run_cli(
                    ["exec", "--timeout", "15", "-s", self.session_name],
                    input_text="ok = moss_interrupt() if 'moss_interrupt' in globals() else False\nprint('__INT__:' + str(bool(ok)), flush=True)\n",
                    timeout=25,
                )
                interrupted = "__INT__:True" in out
                return {
                    "cancelled": interrupted,
                    "server_interrupted": interrupted,
                    "mode": "comfyui_interrupt",
                    "detail": "Sent ComfyUI /interrupt to Colab VM." if interrupted else "No active ComfyUI job interrupted on VM.",
                }
            except Exception as exc:
                return {
                    "cancelled": False,
                    "server_interrupted": False,
                    "mode": "comfyui_interrupt",
                    "detail": _sanitize_secret(str(exc)),
                }
        return {
            "cancelled": False,
            "server_interrupted": False,
            "mode": "client_invalidate_only",
            "detail": "Diffusers adapter does not support mid-step server cancellation; client run invalidated instead.",
        }

    def generate_v2(self, model_id: str, validated_params: Dict[str, Any]) -> Dict[str, Any]:
        """Serialized multi-model generation dispatcher for registered Colab models."""
        if model_id == JANKU_MODEL_ID:
            if self.active_model_id != JANKU_MODEL_ID:
                self.switch_model(JANKU_MODEL_ID, preload=False)
            self.active_job_stage = "sampling"
            try:
                return self.generate_image(
                    {
                        "positive_prompt": validated_params["prompt"],
                        "negative_prompt": validated_params["negative_prompt"],
                        "width": validated_params["width"],
                        "height": validated_params["height"],
                        "seed": validated_params["seed"],
                        "steps": validated_params["steps"],
                        "cfg": validated_params["cfg"],
                        "lora_strength": validated_params["lora_strength"],
                        "auto_trigger": validated_params["auto_trigger"],
                    }
                )
            finally:
                self.active_job_stage = "idle"

        with self._lock:
            self._require_headless_eligibility()
            variant = str(validated_params.get("variant", "sft"))
            if (not self._is_ready) or self.active_model_id != MOSS_COLAB_MODEL_ID:
                self._switch_model_unlocked(
                    target_model_id=MOSS_COLAB_MODEL_ID,
                    variant=variant,
                    preload=False,
                    allow_user_takeover=False,
                    started_at=time.monotonic(),
                )
            self.active_job_stage = "sampling"
            try:
                wf_bundle = build_moss_comfy_workflow(
                    validated_params,
                    source_image_filename="moss_edit_input.png" if validated_params["workflow"] == "edit" else None,
                )
                wf_bundle["_meta_variant"] = variant
                wf_bundle["_meta_need_edit_lora"] = bool(
                    validated_params["workflow"] == "edit" or validated_params.get("lora_filename")
                )
                ref_b64 = validated_params.get("reference_image_base64") or None
                snippet = (
                    "import json\n"
                    "if 'moss_generate' not in globals():\n"
                    "    raise RuntimeError('__KERNEL_NEEDS_BOOTSTRAP__')\n"
                    f"_wf = json.loads({repr(json.dumps(wf_bundle))})\n"
                    f"_ref = {repr(ref_b64)}\n"
                    "_img_path, _seed, _elapsed = moss_generate(_wf, reference_image_b64=_ref)\n"
                    "_meta = {'remote_path': _img_path, 'seed': _seed, 'elapsed': _elapsed}\n"
                    "print('__RESULT_JSON__:' + json.dumps(_meta), flush=True)\n"
                )
                stdout = self._run_cli(
                    ["exec", "--timeout", "1800", "-s", self.session_name],
                    input_text=snippet,
                    timeout=1860,
                    stream_output=True,
                )
                match = re.search(r"__RESULT_JSON__:(\{.*\})", stdout)
                if not match:
                    raise RuntimeError("No MOSS-Image output received from Colab VM.")
                result_meta = json.loads(match.group(1))
                self._pipeline_loaded = True
                self._cache_state[MOSS_COLAB_MODEL_ID] = "warm"
                self.active_variant = variant
                self.active_job_stage = "retrieving_image"
                remote_path = result_meta["remote_path"]
                local_path = self.output_dir / Path(remote_path).name
                download_target = (
                    self._win_to_wsl_path(str(local_path))
                    if (IS_WINDOWS and self.use_wsl)
                    else str(local_path)
                )
                self._run_cli(["download", "-s", self.session_name, remote_path, download_target], timeout=180)
                return {
                    "local_path": str(local_path),
                    "remote_path": remote_path,
                    "seed": result_meta["seed"],
                    "elapsed": result_meta.get("elapsed", 0.0),
                }
            finally:
                self.active_job_stage = "idle"

    def prune_cache(self, target_model_id: str) -> Dict[str, Any]:
        """Invalidate VM NVMe cache for an inactive model without stopping the VM."""
        descriptor = get_registered_model(target_model_id)
        with self._lock:
            if self._pipeline_loaded and self.active_model_id == descriptor.id:
                self._unload_active_adapter_memory()
            if descriptor.id == MOSS_COLAB_MODEL_ID:
                code = (
                    "import shutil\n"
                    "from pathlib import Path\n"
                    "p = Path('/content/ComfyUI/models')\n"
                    "removed = 0\n"
                    "for sub in ('diffusion_models', 'text_encoders', 'vae', 'loras'):\n"
                    "    d = p / sub\n"
                    "    if d.is_dir():\n"
                    "        for f in d.iterdir():\n"
                    "            if f.is_file():\n"
                    "                f.unlink(missing_ok=True)\n"
                    "                removed += 1\n"
                    "print(f'__PRUNED__:{removed}', flush=True)\n"
                )
            else:
                code = (
                    "import shutil\n"
                    "from pathlib import Path\n"
                    "removed = 0\n"
                    "for target in (Path('/content/pepper0_runtime/huggingface'), Path('/content/pepper0_runtime/loras')):\n"
                    "    if target.is_dir():\n"
                    "        shutil.rmtree(target, ignore_errors=True)\n"
                    "        target.mkdir(parents=True, exist_ok=True)\n"
                    "        removed += 1\n"
                    "print(f'__PRUNED__:{removed}', flush=True)\n"
                )
            if self._is_ready:
                self._run_cli(["exec", "--timeout", "60", "-s", self.session_name], input_text=code, timeout=90)
            self._cache_state[descriptor.id] = "miss"
            self._bootstrapped_adapters.discard(descriptor.id)
            return {"status": "pruned", "model_id": descriptor.id, "cache_state": "miss"}


# ---------------------------------------------------------------------------
# Schema definitions for HTTP API (Pepper0 Diffusers & OpenAI Compatibility)
# ---------------------------------------------------------------------------
class Pepper0GenerateRequest(BaseModel):
    positive_prompt: Optional[str] = Field(
        default=None,
        description="Detailed positive description of the image to generate.",
    )
    prompt: Optional[str] = Field(
        default=None,
        description="Alias equivalent to positive_prompt.",
    )
    negative_prompt: str = Field(
        default="",
        description="Elements or attributes to exclude from the generated image.",
    )
    aspect_ratio: Optional[str] = Field(
        default="1024x1024 (1:1)",
        description="Aspect ratio preset: '1024x1024 (1:1)', '1344x768 (16:9)', '768x1344 (9:16)', etc.",
    )
    width: Optional[int] = Field(
        default=None,
        description="Direct width in pixels (overrides aspect_ratio, aligned to 8).",
    )
    height: Optional[int] = Field(
        default=None,
        description="Direct height in pixels (overrides aspect_ratio, aligned to 8).",
    )
    seed: int = Field(default=-1, description="Random seed (-1 = auto-generate; 0 is a valid seed).")
    steps: int = Field(default=30, ge=1, le=100, description="Number of sampling steps (default 30).")
    cfg: float = Field(default=5.0, ge=1.0, le=20.0, description="CFG scale (default 5.0).")
    lora_strength: float = Field(
        default=0.7,
        ge=0.0,
        le=2.0,
        description="Pepper0 Illustrious v1.1 LoRA adapter weight (default 0.7).",
    )
    auto_trigger: bool = Field(
        default=True,
        description="Auto-prepend 'pepper0, ' when missing from positive prompt.",
    )
    response_format: Literal["json", "b64_json", "image"] = Field(
        default="json",
        description="Response format: 'json' (metadata + path), 'b64_json' (with base64 data), or 'image' (PNG file stream).",
    )


class OpenAIImageCompatRequest(BaseModel):
    """Schema compatible with standard OpenAI Image Generation API (`/v1/images/generations`)."""

    model: str = Field(default="pepper0-janku-v5", description="Model name identifier.")
    prompt: str = Field(..., description="Prompt describing the image to generate.")
    n: int = Field(
        default=1,
        ge=1,
        le=10,
        strict=True,
        description="Number of images to generate (1-10, sequentially on the single Colab GPU).",
    )
    negative_prompt: str = Field(default="")
    size: str = Field(default="1024x1024", description="Image dimensions as WxH (e.g., '1024x1024', '1344x768').")
    steps: int = Field(default=30, ge=1, le=100)
    cfg: float = Field(default=5.0, ge=1.0, le=20.0)
    seed: int = Field(default=-1, description="Random seed (-1 = auto-generate; 0 is a valid seed).")
    lora_strength: float = Field(default=0.7, ge=0.0, le=2.0)
    auto_trigger: bool = Field(default=True)
    response_format: Literal["b64_json", "url"] = Field(default="b64_json")


# ---------------------------------------------------------------------------
# FastAPI single-thread application setup
# ---------------------------------------------------------------------------
RUNNER: Optional[ColabSingleThreadRunner] = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    if RUNNER is not None:
        try:
            RUNNER.start_and_bootstrap()
        except Exception as exc:
            logger.error("Could not initialize Colab GPU session during server startup: %s", _sanitize_secret(str(exc)))
            logger.warning(
                "API Server continues running at http://127.0.0.1:%d (Standby Mode). "
                "Check GET /health or send POST /api/bootstrap to retry connection.",
                DEFAULT_PORT,
            )
    yield
    if RUNNER is not None:
        RUNNER.stop()


app = FastAPI(
    title="Pepper0 Diffusers Colab Single-Thread API",
    description=(
        "Single-thread API automatically driving Google Colab GPU via google-colab-cli "
        "to run JANKU v5 + Pepper0 Illustrious v1.1 LoRA using Diffusers."
    ),
    version="1.0.0",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def _resolve_dimensions(aspect_ratio: Optional[str], width: Optional[int], height: Optional[int]) -> Tuple[int, int]:
    w, h = 1024, 1024
    if width is not None and height is not None:
        w, h = width, height
    elif aspect_ratio and aspect_ratio in ASPECT_RATIOS:
        w, h = ASPECT_RATIOS[aspect_ratio]
    elif aspect_ratio and "x" in aspect_ratio:
        raw = aspect_ratio.split("(")[0].strip().split("x")
        w, h = int(raw[0]), int(raw[1])

    # Align dimensions to multiples of 8 as required by SDXL VAE
    w = max(64, (w // 8) * 8)
    h = max(64, (h // 8) * 8)
    return w, h


@app.get("/health")
def health_check():
    """Check connection, pipeline load state, and GPU status of the Google Colab session."""
    is_ready = RUNNER._is_ready if RUNNER else False
    last_error = _sanitize_secret(RUNNER._last_error) if (RUNNER and RUNNER._last_error) else None
    eligibility = dict(RUNNER._eligibility) if (RUNNER and RUNNER._eligibility is not None) else None
    if eligibility and not eligibility.get("headless_permitted", False):
        status_label = "free_tier_handoff_required"
    elif is_ready:
        status_label = "ready"
    elif last_error:
        status_label = "waiting_for_gpu"
    else:
        status_label = "initializing"
    notice = None
    if eligibility and not eligibility.get("headless_permitted", False):
        notice = eligibility.get("detail")
    elif not is_ready and last_error:
        notice = (
            "Google Colab session is not ready yet (cluster congested, quota limit, or bootstrap error). "
            "Send POST /api/bootstrap to retry connection."
        )

    active_model_id = RUNNER.active_model_id if RUNNER else JANKU_MODEL_ID
    active_backend = "comfyui" if active_model_id == MOSS_COLAB_MODEL_ID else "diffusers"
    return {
        "status": status_label,
        "schema_version": REGISTRY_SCHEMA_VERSION,
        "backend": active_backend,
        "model": MODEL_DISPLAY_NAME if active_model_id == JANKU_MODEL_ID else "Colab MOSS-Image (ComfyUI)",
        "active_model_id": active_model_id,
        "active_variant": RUNNER.active_variant if RUNNER else None,
        "pipeline_loaded": RUNNER._pipeline_loaded if RUNNER else False,
        "preload_weights": RUNNER.preload_weights if RUNNER else False,
        "session_name": RUNNER.session_name if RUNNER else None,
        "session_ownership": RUNNER.session_ownership if RUNNER else "unknown",
        "switch_state": RUNNER.switch_state if RUNNER else "idle",
        "active_job_stage": RUNNER.active_job_stage if RUNNER else "idle",
        "cache_state": dict(RUNNER._cache_state) if RUNNER else {},
        "eligibility": eligibility,
        "gpu_type": RUNNER.gpu_type if RUNNER else None,
        "platform": "windows" if IS_WINDOWS else sys.platform,
        "use_wsl": RUNNER.use_wsl if RUNNER else False,
        "single_thread_locked": RUNNER._lock.locked() if RUNNER else False,
        "last_error": last_error,
        "notice": notice,
    }


class ColabSwitchRequest(BaseModel):
    target_model_id: str
    variant: Optional[str] = None
    preload: bool = False
    allow_user_session_takeover: bool = False


class ColabV2GenerateRequest(BaseModel):
    model_id: str
    params: Dict[str, Any]


class ColabCachePruneRequest(BaseModel):
    model_id: str


@app.get("/api/models")
def api_list_models():
    """Return versioned, allowlisted Colab capability descriptors + live runner state."""
    return {
        "schema_version": REGISTRY_SCHEMA_VERSION,
        "active_model_id": RUNNER.active_model_id if RUNNER else JANKU_MODEL_ID,
        "active_variant": RUNNER.active_variant if RUNNER else None,
        "session_ownership": RUNNER.session_ownership if RUNNER else "unknown",
        "cache_state": dict(RUNNER._cache_state) if RUNNER else {},
        "switch_timings_ms": dict(RUNNER._switch_timings_ms) if RUNNER else {},
        "models": list_registered_models(),
    }


@app.get("/api/colab/eligibility")
def api_colab_eligibility(refresh: bool = False):
    """Report real Colab account subscription / Compute Unit eligibility (Path B1 check)."""
    if RUNNER is None:
        return {
            "tier": "free",
            "has_compute_units": False,
            "headless_permitted": False,
            "detail": "Bridge runner is not initialized; use Free-Tier Notebook Handoff & Import.",
        }
    return RUNNER.check_colab_eligibility(force_refresh=refresh)


@app.post("/api/switch")
def api_switch_model(req: ColabSwitchRequest):
    """Serialized, ownership-aware switch between registered Colab models."""
    if RUNNER is None:
        raise HTTPException(status_code=500, detail="Runner has not been initialized.")
    try:
        return RUNNER.switch_model(
            target_model_id=req.target_model_id,
            variant=req.variant,
            preload=req.preload,
            allow_user_takeover=req.allow_user_session_takeover,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except ColabBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except UserOwnedSessionConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ColabPolicyBlockedError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except Exception as exc:
        safe_err = _sanitize_secret(str(exc))
        raise HTTPException(status_code=500, detail=safe_err) from exc


@app.post("/api/v2/generate")
def api_generate_v2(req: ColabV2GenerateRequest):
    """Registry-validated generation endpoint supporting JANKU and MOSS Colab adapters."""
    try:
        validated = validate_v2_generate_request(req.model_id, req.params)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    if RUNNER is None:
        raise HTTPException(status_code=500, detail="Runner has not been initialized.")

    try:
        result = RUNNER.generate_v2(req.model_id, validated)
    except ColabBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except UserOwnedSessionConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ColabPolicyBlockedError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except Exception as exc:
        safe_err = _sanitize_secret(str(exc))
        logger.error("Error during v2 Colab generation (%s): %s", req.model_id, safe_err)
        raise HTTPException(status_code=500, detail=safe_err) from exc

    local_path = Path(result["local_path"])
    resp_format = validated.get("response_format", "b64_json")
    if resp_format == "image":
        return FileResponse(
            path=str(local_path),
            media_type="image/png",
            filename=local_path.name,
            headers={"X-Seed": str(result["seed"])},
        )

    payload: Dict[str, Any] = {
        "status": "success",
        "model_id": req.model_id,
        "seed": result["seed"],
        "elapsed_seconds": round(float(result.get("elapsed", 0.0)), 2),
        "local_path": str(local_path),
        "remote_path": result.get("remote_path"),
    }
    if resp_format == "b64_json":
        payload["b64_json"] = base64.b64encode(local_path.read_bytes()).decode("utf-8")
    return JSONResponse(content=payload)


@app.post("/api/cancel")
def api_cancel_job():
    """Request server-side cancellation when the active adapter genuinely supports it."""
    if RUNNER is None:
        return {"cancelled": False, "server_interrupted": False, "mode": "offline", "detail": "Runner not initialized."}
    return RUNNER.cancel_active_job()


@app.get("/api/jobs/current")
def api_current_job():
    """Return safe, prompt-free, secret-free execution stage."""
    if RUNNER is None:
        return {"stage": "idle", "active_model_id": None, "switch_state": "idle", "locked": False}
    return {
        "stage": RUNNER.active_job_stage,
        "active_model_id": RUNNER.active_model_id,
        "switch_state": RUNNER.switch_state,
        "locked": RUNNER._lock.locked(),
    }


@app.post("/api/cache/prune")
def api_prune_cache(req: ColabCachePruneRequest):
    """Invalidate cached NVMe weights on Colab VM for the specified model."""
    if RUNNER is None:
        raise HTTPException(status_code=500, detail="Runner has not been initialized.")
    try:
        return RUNNER.prune_cache(req.model_id)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=_sanitize_secret(str(exc))) from exc


@app.post("/api/bootstrap")
def api_trigger_bootstrap(force_new: bool = False, preload: bool = False):
    """
    Manually trigger reconnection, initialization, or eager weight preload of the Colab session.
    CIVITAI_API_TOKEN is never accepted over HTTP; it is read only from os.environ inside Python.
    """
    if RUNNER is None:
        raise HTTPException(status_code=500, detail="Runner has not been initialized.")
    effective_preload = bool(preload or RUNNER.preload_weights)
    try:
        RUNNER.start_and_bootstrap(force_new=force_new, preload_weights=effective_preload)
        return {
            "status": "ready" if RUNNER._is_ready else "waiting_for_gpu",
            "message": "Successfully connected and initialized!" if RUNNER._is_ready else "Still waiting for GPU from Colab.",
            "pipeline_loaded": RUNNER._pipeline_loaded,
            "preload_weights": effective_preload,
            "session_name": RUNNER.session_name,
            "gpu_type": RUNNER.gpu_type,
        }
    except ColabPolicyBlockedError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except UserOwnedSessionConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except Exception as exc:
        safe_err = _sanitize_secret(str(exc))
        raise HTTPException(
            status_code=503,
            detail=f"Google Colab has not assigned GPU or bootstrap failed (503 Service Unavailable): {safe_err}",
        ) from exc


@app.post("/api/generate")
def api_generate_pepper0(req: Pepper0GenerateRequest):
    """
    Primary endpoint to generate images with JANKU v5 + Pepper0 Illustrious v1.1 via Diffusers.
    Uses synchronous def + internal mutex lock for strict single-thread execution.
    """
    if RUNNER is None:
        raise HTTPException(status_code=500, detail="Runner has not been initialized.")

    final_prompt = req.positive_prompt or req.prompt
    if not final_prompt or not final_prompt.strip():
        raise HTTPException(status_code=400, detail="Please provide prompt or positive_prompt.")

    width, height = _resolve_dimensions(req.aspect_ratio, req.width, req.height)
    payload = {
        "positive_prompt": final_prompt,
        "negative_prompt": req.negative_prompt,
        "width": width,
        "height": height,
        "seed": req.seed,
        "steps": req.steps,
        "cfg": req.cfg,
        "lora_strength": req.lora_strength,
        "auto_trigger": req.auto_trigger,
    }

    try:
        result = RUNNER.generate_image(payload)
    except Exception as exc:
        safe_err = _sanitize_secret(str(exc))
        logger.error("Error during image generation on Colab: %s", safe_err)
        raise HTTPException(status_code=500, detail=safe_err) from exc

    local_path = Path(result["local_path"])

    if req.response_format == "image":
        return FileResponse(
            path=str(local_path),
            media_type="image/png",
            filename=local_path.name,
            headers={"X-Seed": str(result["seed"])},
        )

    response_data = {
        "status": "success",
        "backend": "diffusers",
        "model": MODEL_DISPLAY_NAME,
        "seed": result["seed"],
        "width": width,
        "height": height,
        "steps": req.steps,
        "cfg": req.cfg,
        "lora_strength": req.lora_strength,
        "auto_trigger": req.auto_trigger,
        "elapsed_seconds": round(result.get("elapsed", 0.0), 2),
        "local_path": str(local_path),
        "remote_path": result["remote_path"],
    }

    if req.response_format == "b64_json":
        response_data["b64_json"] = base64.b64encode(local_path.read_bytes()).decode("utf-8")

    return JSONResponse(content=response_data)


@app.post("/v1/images/generations")
def openai_compatible_generations(req: OpenAIImageCompatRequest):
    """
    Endpoint compatible with standard OpenAI Image Generation API.
    """
    if req.response_format == "url":
        raise HTTPException(
            status_code=422,
            detail=(
                "response_format='url' is unsupported because this local bridge does not expose generated images "
                "through a public URL. Use 'b64_json'."
            ),
        )

    if RUNNER is None:
        raise HTTPException(status_code=500, detail="Runner has not been initialized.")

    width, height = _resolve_dimensions(req.size, None, None)
    payload = {
        "positive_prompt": req.prompt,
        "negative_prompt": req.negative_prompt,
        "width": width,
        "height": height,
        "seed": req.seed,
        "steps": req.steps,
        "cfg": req.cfg,
        "lora_strength": req.lora_strength,
        "auto_trigger": req.auto_trigger,
    }

    images = []
    try:
        for _ in range(req.n):
            result = RUNNER.generate_image(payload)
            local_path = Path(result["local_path"])
            images.append(
                {
                    "b64_json": base64.b64encode(local_path.read_bytes()).decode("utf-8"),
                    "local_path": str(local_path),
                    "revised_prompt": req.prompt,
                    "seed": result["seed"],
                }
            )
    except Exception as exc:
        safe_err = _sanitize_secret(str(exc))
        logger.error("Error during image generation on Colab: %s", safe_err)
        raise HTTPException(status_code=500, detail=safe_err) from exc

    return {
        "created": int(time.time()),
        "model": req.model,
        "seed": images[0]["seed"],
        "data": images,
    }


def parse_args(argv: Optional[List[str]] = None):
    parser = argparse.ArgumentParser(
        description=(
            "Automatically launch Google Colab via google-colab-cli and serve "
            "registered Colab models (JANKU v5 + Pepper0 and MOSS-Image)."
        )
    )
    parser.add_argument(
        "--model",
        default=JANKU_MODEL_ID,
        choices=[JANKU_MODEL_ID, MOSS_COLAB_MODEL_ID],
        help=f"Initial registered Colab model adapter to activate (default: {JANKU_MODEL_ID}).",
    )
    parser.add_argument(
        "--variant",
        default=None,
        choices=["sft", "base"],
        help="Optional MOSS-Image variant when --model is colab-moss-image (sft or base).",
    )
    parser.add_argument(
        "--session",
        default=DEFAULT_SESSION_NAME,
        help=f"Session name in google-colab-cli (default: {DEFAULT_SESSION_NAME}).",
    )
    parser.add_argument(
        "--gpu",
        default="T4",
        choices=["T4", "L4", "G4", "A100", "H100"],
        help="GPU type to allocate on Google Colab (default: T4).",
    )
    parser.add_argument(
        "--high-mem",
        action="store_true",
        help="Request high-memory instance (--high-mem) if account has Colab Pro.",
    )
    parser.add_argument(
        "--notebook",
        default=None,
        help="Path to custom .ipynb file to run during startup (optional).",
    )
    parser.add_argument(
        "--output-dir",
        default="./outputs",
        help="Local directory to store downloaded output images (default: ./outputs).",
    )
    parser.add_argument(
        "--keep-session",
        action="store_true",
        help="Keep Colab session active when stopping the API server.",
    )
    parser.add_argument(
        "--preload-weights",
        action="store_true",
        help="Download and load model/LoRA weights eagerly at startup instead of lazily on first request.",
    )
    parser.add_argument(
        "--use-wsl",
        action="store_true",
        help="On Windows: force running colab commands via WSL2 ('wsl colab ...').",
    )
    parser.add_argument(
        "--assign-retries",
        type=int,
        default=3,
        help="Max retries for session allocation on 503 Service Unavailable (default: 3).",
    )
    parser.add_argument(
        "--assign-delay",
        type=int,
        default=20,
        help="Delay between session retry attempts in seconds (default: 20).",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Host address to bind the API server to (default: 127.0.0.1).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Port number to bind the API server to (default: {DEFAULT_PORT}).",
    )
    return parser.parse_args(argv)


if __name__ == "__main__":
    import uvicorn

    cli_args = parse_args()
    RUNNER = ColabSingleThreadRunner(
        session_name=cli_args.session,
        gpu_type=cli_args.gpu,
        high_mem=cli_args.high_mem,
        notebook_path=cli_args.notebook,
        output_dir=cli_args.output_dir,
        keep_alive_on_exit=cli_args.keep_session,
        use_wsl=cli_args.use_wsl,
        assign_retries=cli_args.assign_retries,
        assign_retry_delay=cli_args.assign_delay,
        preload_weights=cli_args.preload_weights,
        initial_model_id=cli_args.model,
        initial_variant=cli_args.variant,
    )

    # Run uvicorn with workers=1 combined with threading.Lock() to strictly guarantee single-thread execution
    uvicorn.run(
        app,
        host=cli_args.host,
        port=cli_args.port,
        workers=1,
    )
