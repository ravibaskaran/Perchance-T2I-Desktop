#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
MOSS-Image ComfyUI Colab adapter, asset cache verifier, and workflow builder.

Grounded in the verified Comfy-Org/MOSS-Image + CoinNoin notebook workflow:
- Execution runs only inside Google Colab VM (/content/ComfyUI on internal 127.0.0.1:8188 --lowvram).
- Never executes arbitrary downloaded notebook cells or arbitrary remote UI code.
- Supports SFT and Base INT8 ConvRot variants, shared Qwen3.5 9B GPTQ text encoder,
  shared Flux2 small VAE, T2I (with optional Skip Layer Guidance layer 22 and optional
  L2 .safetensors LoRA), and Edit (with core Edit LoRA + optional second .safetensors LoRA).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from colab_registry import MOSS_DEFAULT_EDIT_LORA, validate_moss_lora_filename

COMFY_REPO_URL = "https://github.com/comfyanonymous/ComfyUI.git"
COMFY_WORKSPACE_DIR = "/content/ComfyUI"

SFT_UNET_FILENAME = "moss_image_sft_int8_convrot.safetensors"
BASE_UNET_FILENAME = "moss_image_base_int8_convrot.safetensors"
TEXT_ENCODER_FILENAME = "qwen3.5_9b_w4a8_gptq.safetensors"
VAE_FILENAME = "flux2-vae_small.safetensors"

MOSS_ASSET_URLS: Dict[str, str] = {
    SFT_UNET_FILENAME: "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/diffusion_models/moss_image_sft_int8_convrot.safetensors",
    BASE_UNET_FILENAME: "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/diffusion_models/moss_image_base_int8_convrot.safetensors",
    TEXT_ENCODER_FILENAME: "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/text_encoders/qwen3.5_9b_w4a8_gptq.safetensors",
    VAE_FILENAME: "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/vae/flux2-vae_small.safetensors",
    MOSS_DEFAULT_EDIT_LORA: "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/loras/moss_image_edit_lora_rank_64_bf16.safetensors",
}

MOSS_MIN_ASSET_BYTES: Dict[str, int] = {
    SFT_UNET_FILENAME: 4_000_000_000,
    BASE_UNET_FILENAME: 4_000_000_000,
    TEXT_ENCODER_FILENAME: 5_000_000_000,
    VAE_FILENAME: 150_000_000,
    MOSS_DEFAULT_EDIT_LORA: 50_000_000,
}

MOSS_VARIANT_FILENAMES: Dict[str, str] = {
    "sft": SFT_UNET_FILENAME,
    "base": BASE_UNET_FILENAME,
}

MIN_REQUIRED_FREE_BYTES = 15 * 1024 * 1024 * 1024  # 15 GiB guard before downloading weights


@dataclass(frozen=True)
class CachedAssetSpec:
    """Verified weight asset definition for local/VM NVMe caching."""

    filename: str
    subdir: str
    url: str
    min_bytes: int
    expected_sha256: Optional[str] = None


def compute_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def get_moss_required_assets(variant: str = "sft", include_edit_lora: bool = True) -> List[CachedAssetSpec]:
    if variant not in MOSS_VARIANT_FILENAMES:
        raise ValueError(f"Unsupported MOSS variant '{variant}'. Expected 'sft' or 'base'.")
    unet_file = MOSS_VARIANT_FILENAMES[variant]
    assets = [
        CachedAssetSpec(
            filename=unet_file,
            subdir="diffusion_models",
            url=MOSS_ASSET_URLS[unet_file],
            min_bytes=MOSS_MIN_ASSET_BYTES[unet_file],
        ),
        CachedAssetSpec(
            filename=TEXT_ENCODER_FILENAME,
            subdir="text_encoders",
            url=MOSS_ASSET_URLS[TEXT_ENCODER_FILENAME],
            min_bytes=MOSS_MIN_ASSET_BYTES[TEXT_ENCODER_FILENAME],
        ),
        CachedAssetSpec(
            filename=VAE_FILENAME,
            subdir="vae",
            url=MOSS_ASSET_URLS[VAE_FILENAME],
            min_bytes=MOSS_MIN_ASSET_BYTES[VAE_FILENAME],
        ),
    ]
    if include_edit_lora:
        assets.append(
            CachedAssetSpec(
                filename=MOSS_DEFAULT_EDIT_LORA,
                subdir="loras",
                url=MOSS_ASSET_URLS[MOSS_DEFAULT_EDIT_LORA],
                min_bytes=MOSS_MIN_ASSET_BYTES[MOSS_DEFAULT_EDIT_LORA],
            )
        )
    return assets


def inspect_asset_cache(cache_root: Path, specs: List[CachedAssetSpec]) -> Dict[str, Any]:
    """
    Inspect existing NVMe cache directory without modifying files.
    Classifies cache state as 'warm', 'partial', or 'miss'.
    """
    per_asset: List[Dict[str, Any]] = []
    ready_count = 0
    for spec in specs:
        dest = cache_root / spec.subdir / spec.filename
        part = dest.with_suffix(dest.suffix + ".part")
        if dest.is_file():
            size = dest.stat().st_size
            valid_size = size >= spec.min_bytes
            valid_sha = True
            if valid_size and spec.expected_sha256:
                valid_sha = compute_sha256(dest) == spec.expected_sha256.lower()
            valid = valid_size and valid_sha
            if valid:
                ready_count += 1
            per_asset.append(
                {
                    "filename": spec.filename,
                    "subdir": spec.subdir,
                    "status": "warm" if valid else "corrupt",
                    "size_bytes": size,
                    "has_partial_temp": part.exists(),
                }
            )
        else:
            per_asset.append(
                {
                    "filename": spec.filename,
                    "subdir": spec.subdir,
                    "status": "partial" if part.exists() else "miss",
                    "size_bytes": part.stat().st_size if part.is_file() else 0,
                    "has_partial_temp": part.exists(),
                }
            )

    if ready_count == len(specs) and specs:
        overall = "warm"
    elif ready_count > 0 or any(item["status"] in ("partial", "corrupt") for item in per_asset):
        overall = "partial"
    else:
        overall = "miss"

    return {
        "status": overall,
        "ready_count": ready_count,
        "total_count": len(specs),
        "assets": per_asset,
    }


def ensure_cached_asset(
    cache_root: Path,
    spec: CachedAssetSpec,
    fetcher: Any,
    min_free_bytes: int = MIN_REQUIRED_FREE_BYTES,
) -> Dict[str, Any]:
    """
    Atomic cache resolver with warm reuse, corrupt/incomplete recovery,
    disk-space guard, and atomic .part -> final rename.
    """
    target_dir = cache_root / spec.subdir
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = target_dir / spec.filename
    part = dest.with_suffix(dest.suffix + ".part")
    manifest_path = dest.with_suffix(dest.suffix + ".cache.json")

    cleaned_corrupt = False
    if dest.is_file():
        size = dest.stat().st_size
        size_ok = size >= spec.min_bytes
        sha_ok = True
        if size_ok and spec.expected_sha256:
            sha_ok = compute_sha256(dest) == spec.expected_sha256.lower()
        if size_ok and sha_ok:
            return {
                "filename": spec.filename,
                "status": "warm",
                "reused": True,
                "corrupt_cleaned": False,
                "path": str(dest),
                "size_bytes": size,
            }
        # Corrupt or incomplete file found at final destination: remove cleanly.
        dest.unlink(missing_ok=True)
        manifest_path.unlink(missing_ok=True)
        cleaned_corrupt = True

    if part.exists():
        # Discard stale incomplete temp artifacts before fresh download.
        part.unlink(missing_ok=True)
        cleaned_corrupt = True

    usage = shutil.disk_usage(cache_root)
    if min_free_bytes > 0 and usage.free < min_free_bytes:
        free_gib = usage.free / (1024 ** 3)
        req_gib = min_free_bytes / (1024 ** 3)
        raise RuntimeError(
            f"Insufficient ephemeral Colab disk space ({free_gib:.1f} GiB free, need >= {req_gib:.1f} GiB) "
            f"before caching {spec.filename}. Prune unused cached models first."
        )

    fetcher(spec.url, part)
    if not part.is_file():
        raise RuntimeError(f"Download finished without creating expected temp file for {spec.filename}.")

    actual_size = part.stat().st_size
    if actual_size < spec.min_bytes:
        part.unlink(missing_ok=True)
        raise RuntimeError(
            f"Incomplete download for {spec.filename}: got {actual_size} bytes, expected >= {spec.min_bytes} bytes."
        )

    digest = compute_sha256(part) if spec.expected_sha256 else None
    if spec.expected_sha256 and digest != spec.expected_sha256.lower():
        part.unlink(missing_ok=True)
        raise RuntimeError(
            f"SHA-256 verification failed for {spec.filename}: expected {spec.expected_sha256}, got {digest}."
        )

    part.replace(dest)
    manifest_path.write_text(
        json.dumps(
            {
                "filename": spec.filename,
                "url": spec.url,
                "size_bytes": actual_size,
                "sha256": digest,
                "verified_at": int(time.time()),
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return {
        "filename": spec.filename,
        "status": "downloaded",
        "reused": False,
        "corrupt_cleaned": cleaned_corrupt,
        "path": str(dest),
        "size_bytes": actual_size,
    }


def invalidate_asset_cache(cache_root: Path, specs: List[CachedAssetSpec]) -> Dict[str, Any]:
    """Remove cached weight files and manifests for the supplied asset specs."""
    removed_files = 0
    reclaimed_bytes = 0
    for spec in specs:
        dest = cache_root / spec.subdir / spec.filename
        part = dest.with_suffix(dest.suffix + ".part")
        manifest = dest.with_suffix(dest.suffix + ".cache.json")
        for target in (dest, part, manifest):
            if target.is_file():
                reclaimed_bytes += target.stat().st_size
                target.unlink(missing_ok=True)
                removed_files += 1
    return {
        "removed_files": removed_files,
        "reclaimed_bytes": reclaimed_bytes,
    }


def build_moss_comfy_workflow(
    params: Dict[str, Any],
    source_image_filename: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Construct the ComfyUI node workflow graph matching ravibaskaran's MOSS-Image
    notebook gist (Cell 3 for T2I, Cell 4 for Edit).
    """
    variant = str(params.get("variant", "sft"))
    if variant not in MOSS_VARIANT_FILENAMES:
        raise ValueError(f"Unsupported MOSS variant '{variant}'.")
    unet_filename = MOSS_VARIANT_FILENAMES[variant]

    workflow_mode = str(params.get("workflow", "t2i"))
    positive_prompt = str(params.get("prompt") or params.get("positive_prompt") or "").strip()
    negative_prompt = str(params.get("negative_prompt") or "")
    steps = int(params.get("steps", 30))
    cfg = float(params.get("cfg", 4.0 if workflow_mode == "edit" else 3.0))
    seed = int(params.get("seed", -1))
    if seed < 0:
        seed = int.from_bytes(os.urandom(4), "big") or 1

    sampler_name = str(params.get("sampler_name", "euler"))
    scheduler = str(params.get("scheduler", "normal" if workflow_mode == "edit" else "simple"))
    lora_filename = validate_moss_lora_filename(params.get("lora_filename"))
    lora_strength = float(params.get("lora_strength", 1.0))

    graph: Dict[str, Any] = {
        "unet": {
            "class_type": "UNETLoader",
            "inputs": {"unet_name": unet_filename, "weight_dtype": "default"},
        },
        "clip": {
            "class_type": "CLIPLoader",
            "inputs": {"clip_name": TEXT_ENCODER_FILENAME, "type": "moss_image", "device": "default"},
        },
        "vae": {
            "class_type": "VAELoader",
            "inputs": {"vae_name": VAE_FILENAME},
        },
    }

    if workflow_mode == "edit":
        if not source_image_filename:
            raise ValueError("MOSS edit workflow requires source_image_filename inside ComfyUI/input.")

        graph["lora_edit"] = {
            "class_type": "LoraLoaderModelOnly",
            "inputs": {
                "lora_name": MOSS_DEFAULT_EDIT_LORA,
                "strength_model": 1.0,
                "model": ["unet", 0],
            },
        }
        model_ref: List[Any] = ["lora_edit", 0]

        if lora_filename and lora_filename != MOSS_DEFAULT_EDIT_LORA and lora_strength > 0:
            graph["lora_user"] = {
                "class_type": "LoraLoaderModelOnly",
                "inputs": {
                    "lora_name": lora_filename,
                    "strength_model": lora_strength,
                    "model": model_ref,
                },
            }
            model_ref = ["lora_user", 0]

        graph["load"] = {
            "class_type": "LoadImage",
            "inputs": {"image": source_image_filename},
        }
        graph["scale"] = {
            "class_type": "ImageScaleToTotalPixels",
            "inputs": {
                "image": ["load", 0],
                "upscale_method": "lanczos",
                "megapixels": 1.0,
                "resolution_steps": 16,
            },
        }
        graph["size"] = {
            "class_type": "GetImageSize",
            "inputs": {"image": ["scale", 0]},
        }
        graph["latent"] = {
            "class_type": "EmptyFlux2LatentImage",
            "inputs": {"width": ["size", 0], "height": ["size", 1], "batch_size": 1},
        }
        graph["pos"] = {
            "class_type": "TextEncodeMOSSImageEdit",
            "inputs": {
                "clip": ["clip", 0],
                "vae": ["vae", 0],
                "images.image_0": ["scale", 0],
                "prompt": positive_prompt,
                "edit_format": "Moss-Image-Edit",
                "image_strength": 1.0,
            },
        }
        graph["neg"] = {
            "class_type": "TextEncodeMOSSImageEdit",
            "inputs": {
                "clip": ["clip", 0],
                "vae": ["vae", 0],
                "images.image_0": ["scale", 0],
                "prompt": negative_prompt,
                "edit_format": "Moss-Image-Edit",
                "image_strength": 1.0,
            },
        }
        brand_prefix = "Perchance_MOSSEdit"
    else:
        width = int(params.get("width", 1024))
        height = int(params.get("height", 1024))
        enable_slg = bool(params.get("enable_slg", True))

        graph["pos"] = {
            "class_type": "CLIPTextEncode",
            "inputs": {"clip": ["clip", 0], "text": positive_prompt},
        }
        graph["neg"] = {
            "class_type": "CLIPTextEncode",
            "inputs": {"clip": ["clip", 0], "text": negative_prompt},
        }
        graph["latent"] = {
            "class_type": "EmptyFlux2LatentImage",
            "inputs": {"width": width, "height": height, "batch_size": 1},
        }
        model_ref = ["unet", 0]

        if lora_filename and lora_strength > 0:
            graph["lora"] = {
                "class_type": "LoraLoaderModelOnly",
                "inputs": {
                    "lora_name": lora_filename,
                    "strength_model": lora_strength,
                    "model": model_ref,
                },
            }
            model_ref = ["lora", 0]

        if enable_slg:
            graph["slg"] = {
                "class_type": "SkipLayerGuidanceDiTSimple",
                "inputs": {
                    "double_layers": "",
                    "single_layers": "22",
                    "start_percent": 0.0,
                    "end_percent": 0.5,
                    "model": model_ref,
                },
            }
            model_ref = ["slg", 0]

        brand_prefix = "Perchance_MOSST2I"

    graph["sampler"] = {
        "class_type": "KSampler",
        "inputs": {
            "seed": seed,
            "steps": steps,
            "cfg": cfg,
            "sampler_name": sampler_name,
            "scheduler": scheduler,
            "denoise": 1.0,
            "model": model_ref,
            "positive": ["pos", 0],
            "negative": ["neg", 0],
            "latent_image": ["latent", 0],
        },
    }
    graph["decode"] = {
        "class_type": "VAEDecode",
        "inputs": {"samples": ["sampler", 0], "vae": ["vae", 0]},
    }
    graph["save"] = {
        "class_type": "SaveImage",
        "inputs": {"filename_prefix": brand_prefix, "images": ["decode", 0]},
    }
    return {"workflow": graph, "resolved_seed": seed}


REMOTE_MOSS_BOOTSTRAP_CODE = r'''
import base64
import gc
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

WORKSPACE = Path("/content/ComfyUI")
MODELS_DIR = WORKSPACE / "models"
INPUT_DIR = WORKSPACE / "input"
OUTPUT_DIR = WORKSPACE / "output"
DIRS = {
    "diffusion_models": MODELS_DIR / "diffusion_models",
    "text_encoders": MODELS_DIR / "text_encoders",
    "vae": MODELS_DIR / "vae",
    "loras": MODELS_DIR / "loras",
    "input": INPUT_DIR,
    "output": OUTPUT_DIR,
}

MOSS_ASSET_SPECS = {
    "moss_image_sft_int8_convrot.safetensors": (
        "diffusion_models",
        "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/diffusion_models/moss_image_sft_int8_convrot.safetensors",
        4_000_000_000,
    ),
    "moss_image_base_int8_convrot.safetensors": (
        "diffusion_models",
        "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/diffusion_models/moss_image_base_int8_convrot.safetensors",
        4_000_000_000,
    ),
    "qwen3.5_9b_w4a8_gptq.safetensors": (
        "text_encoders",
        "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/text_encoders/qwen3.5_9b_w4a8_gptq.safetensors",
        5_000_000_000,
    ),
    "flux2-vae_small.safetensors": (
        "vae",
        "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/vae/flux2-vae_small.safetensors",
        150_000_000,
    ),
    "moss_image_edit_lora_rank_64_bf16.safetensors": (
        "loras",
        "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/loras/moss_image_edit_lora_rank_64_bf16.safetensors",
        50_000_000,
    ),
}

import torch
if not torch.cuda.is_available():
    raise RuntimeError("Google Colab GPU runtime (T4/L4/A100) required for MOSS-Image.")

if not WORKSPACE.exists():
    print("[MOSS-Bootstrap] Cloning ComfyUI...", flush=True)
    subprocess.run(["git", "clone", "--depth", "1", "https://github.com/comfyanonymous/ComfyUI", str(WORKSPACE)], check=True)
else:
    print("[MOSS-Bootstrap] Reusing existing /content/ComfyUI workspace...", flush=True)

for _d in DIRS.values():
    _d.mkdir(parents=True, exist_ok=True)

_comfy_reqs = WORKSPACE / "requirements.txt"
if _comfy_reqs.is_file():
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "uv"], check=False)
    _uv = shutil.which("uv")
    if _uv:
        subprocess.run([_uv, "pip", "install", "--system", "-q", "-r", str(_comfy_reqs)], check=True)
    else:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-r", str(_comfy_reqs)], check=True)

if shutil.which("aria2c") is None:
    subprocess.run(["apt-get", "-y", "install", "-qq", "aria2"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)


def _download_moss_file(filename: str) -> str:
    subdir, url, min_bytes = MOSS_ASSET_SPECS[filename]
    dest_dir = DIRS[subdir]
    dest = dest_dir / filename
    part = dest.with_suffix(dest.suffix + ".part")

    if dest.is_file():
        if dest.stat().st_size >= min_bytes:
            return "warm"
        print(f"[MOSS-Cache] Corrupt/incomplete cached file {filename}; removing and re-downloading...", flush=True)
        dest.unlink(missing_ok=True)
    part.unlink(missing_ok=True)

    free_bytes = shutil.disk_usage("/content").free
    if free_bytes < 15 * 1024 * 1024 * 1024:
        raise RuntimeError(
            f"Insufficient Colab VM disk space ({free_bytes / (1024**3):.1f} GiB free; need >= 15 GiB) before downloading {filename}."
        )

    print(f"[MOSS-Cache] Downloading {filename}...", flush=True)
    if shutil.which("aria2c") is not None:
        subprocess.run(
            [
                "aria2c",
                "--console-log-level=error",
                "--summary-interval=10",
                "-c", "-x", "16", "-s", "16", "-k", "1M",
                "-o", part.name,
                url,
                "-d", str(dest_dir),
            ],
            check=True,
        )
    else:
        import requests
        with requests.get(url, stream=True, allow_redirects=True, timeout=300) as r:
            r.raise_for_status()
            with open(part, "wb") as f:
                for chunk in r.iter_content(chunk_size=1048576):
                    if chunk:
                        f.write(chunk)

    if not part.is_file() or part.stat().st_size < min_bytes:
        part.unlink(missing_ok=True)
        raise RuntimeError(f"Download verification failed for {filename} (missing or below {min_bytes} bytes).")

    part.replace(dest)
    return "downloaded"


def moss_ensure_assets(variant: str = "sft", include_edit_lora: bool = True):
    unet_file = "moss_image_sft_int8_convrot.safetensors" if variant == "sft" else "moss_image_base_int8_convrot.safetensors"
    targets = [unet_file, "qwen3.5_9b_w4a8_gptq.safetensors", "flux2-vae_small.safetensors"]
    if include_edit_lora:
        targets.append("moss_image_edit_lora_rank_64_bf16.safetensors")
    results = {}
    for fname in targets:
        results[fname] = _download_moss_file(fname)
    return results


def moss_cache_status(variant: str = "sft"):
    unet_file = "moss_image_sft_int8_convrot.safetensors" if variant == "sft" else "moss_image_base_int8_convrot.safetensors"
    targets = [unet_file, "qwen3.5_9b_w4a8_gptq.safetensors", "flux2-vae_small.safetensors", "moss_image_edit_lora_rank_64_bf16.safetensors"]
    status = {}
    for fname in targets:
        subdir, _, min_bytes = MOSS_ASSET_SPECS[fname]
        dest = DIRS[subdir] / fname
        status[fname] = bool(dest.is_file() and dest.stat().st_size >= min_bytes)
    return {"variant": variant, "all_cached": all(status.values()), "files": status}


def _comfy_ready() -> bool:
    try:
        with urllib.request.urlopen("http://127.0.0.1:8188/system_stats", timeout=2) as resp:
            return resp.status == 200
    except Exception:
        return False


def moss_start_comfyui():
    if _comfy_ready():
        return
    print("[MOSS-Colab] Starting internal ComfyUI (--port 8188 --lowvram)...", flush=True)
    proc = subprocess.Popen(
        [sys.executable, "main.py", "--port", "8188", "--lowvram"],
        cwd=str(WORKSPACE),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    globals()["MOSS_COMFY_PROC"] = proc
    deadline = time.time() + 120
    while time.time() < deadline:
        if _comfy_ready():
            print("[MOSS-Colab] ComfyUI internal API is ready.", flush=True)
            return
        if proc.poll() is not None:
            raise RuntimeError(f"ComfyUI exited early during startup (code {proc.returncode}).")
        time.sleep(1.5)
    raise RuntimeError("ComfyUI did not become ready on 127.0.0.1:8188 within 120s.")


def moss_unload():
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8188/free",
            data=json.dumps({"unload_models": True, "free_memory": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        urllib.request.urlopen(req, timeout=5)
    except Exception:
        pass
    proc = globals().get("MOSS_COMFY_PROC")
    if proc is not None and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
    globals()["MOSS_COMFY_PROC"] = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    print("[MOSS-Colab] Unloaded ComfyUI memory (disk cache preserved).", flush=True)


def moss_interrupt():
    try:
        req = urllib.request.Request("http://127.0.0.1:8188/interrupt", data=b"", method="POST")
        urllib.request.urlopen(req, timeout=5)
        return True
    except Exception:
        return False


def moss_generate(workflow_payload: dict, reference_image_b64: str = None, ref_ext: str = "png"):
    variant = workflow_payload.get("_meta_variant", "sft")
    need_edit_lora = bool(workflow_payload.get("_meta_need_edit_lora", True))
    moss_ensure_assets(variant=variant, include_edit_lora=need_edit_lora)

    if reference_image_b64:
        INPUT_DIR.mkdir(parents=True, exist_ok=True)
        src_name = f"moss_edit_{uuid.uuid4().hex[:8]}.{ref_ext}"
        (INPUT_DIR / src_name).write_bytes(base64.b64decode(reference_image_b64))
        if "load" in workflow_payload["workflow"]:
            workflow_payload["workflow"]["load"]["inputs"]["image"] = src_name

    moss_start_comfyui()
    body = json.dumps({"prompt": workflow_payload["workflow"]}).encode("utf-8")
    req = urllib.request.Request(
        "http://127.0.0.1:8188/prompt",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    t0 = time.monotonic()
    with urllib.request.urlopen(req, timeout=30) as resp:
        prompt_id = json.loads(resp.read().decode("utf-8"))["prompt_id"]

    outputs = None
    while True:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:8188/history/{prompt_id}", timeout=10) as hresp:
                hist = json.loads(hresp.read().decode("utf-8"))
            if prompt_id in hist:
                entry = hist[prompt_id]
                status_info = entry.get("status", {})
                if status_info.get("status_str") == "error":
                    raise RuntimeError(f"ComfyUI execution failed: {status_info}")
                outputs = entry.get("outputs", {})
                break
        except RuntimeError:
            raise
        except Exception:
            pass
        time.sleep(1.0)

    for node_output in (outputs or {}).values():
        if "images" in node_output:
            for item in node_output["images"]:
                out_path = OUTPUT_DIR / item["filename"]
                if out_path.is_file():
                    return str(out_path), int(workflow_payload["resolved_seed"]), time.monotonic() - t0
    raise RuntimeError("ComfyUI finished without producing an output image.")


if globals().get("PRELOAD_DEFAULT_WEIGHTS", False):
    moss_ensure_assets(variant=globals().get("MOSS_PRELOAD_VARIANT", "sft"), include_edit_lora=True)
    moss_start_comfyui()
else:
    print("[MOSS-Colab] Lazy weight loading active (ComfyUI weights download on first generation).", flush=True)

print("__MOSS_COLAB_READY__", flush=True)
'''
