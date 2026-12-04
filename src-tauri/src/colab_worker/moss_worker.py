"""Perchance MOSS worker for an app-owned Colab runtime.

This file is trusted app code sent to the runtime with put_text_file and loaded
once per kernel, for example:

    import types
    perchance_worker = types.ModuleType("perchance_worker")
    source = open("/content/perchance/moss_worker.py", "r", encoding="utf-8").read()
    exec(compile(source, "moss_worker.py", "exec"), perchance_worker.__dict__)

Then call perchance_worker.status(), bootstrap(), start_comfy(), run_job(path)
and interrupt(). Every public call returns a JSON string.

Importing this file performs no work: it only defines constants and functions.
"""

import hashlib
import json
import math
import os
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

WORKER_VERSION = "1.0.0"

# Pinned ComfyUI master, fetched read-only with
# git ls-remote https://github.com/comfyanonymous/ComfyUI HEAD on 2026-12-04.
COMFY_REPO = "https://github.com/comfyanonymous/ComfyUI"
COMFY_COMMIT = "d57b9d0ab8a695304490d90afdad026af1cabfe1"
COMFY_PIN_DATE = "2026-12-04"

COMFY_DIR = "/content/ComfyUI"
PERCHANCE_DIR = "/content/perchance"
PROGRESS_FILE = os.path.join(PERCHANCE_DIR, "progress.json")
COMFY_LOG = os.path.join(PERCHANCE_DIR, "comfyui.log")
COMFY_URL = "http://127.0.0.1:8188"
HF_RESOLVE = "https://huggingface.co/Comfy-Org/MOSS-Image/resolve/main/"

# Sizes and sha256 values read from
# https://huggingface.co/api/models/Comfy-Org/MOSS-Image/tree/main?recursive=true
# on 2026-12-04 (the lfs.oid field is the sha256).
MODELS = {
    "sft": {
        "path": "diffusion_models/moss_image_sft_int8_convrot.safetensors",
        "size": 5413698958,
        "sha256": "b4d1475bc7eeffd7b809e82ea13a1fba1fb85c4e18365af3813722faa5c0fe4f",
    },
    "base": {
        "path": "diffusion_models/moss_image_base_int8_convrot.safetensors",
        "size": 5413698958,
        "sha256": "f601c1e1161915fb3fea003da0c1782e374dd960fbb3978bc0e4e3fa1f2d8e6f",
    },
    "text_encoder": {
        "path": "text_encoders/qwen3.5_9b_w4a8_gptq.safetensors",
        "size": 7343591088,
        "sha256": "4cc6a1543ad2061806da46f35f90cadb4801dcba246c44782cf42ec0feb6407c",
    },
    "vae": {
        "path": "vae/flux2-vae_small.safetensors",
        "size": 249521340,
        "sha256": "d8d52ba036475f5fb07c8b435e176d3d97ebfa82f0d1a1c317f9cc1e25bd013b",
    },
}
SHARED_MODEL_KEYS = ("text_encoder", "vae")
VARIANT_KEYS = ("sft", "base")

SAMPLERS = (
    "er_sde",
    "euler",
    "euler_ancestral",
    "dpmpp_2m",
    "dpmpp_sde",
    "dpmpp_2m_sde",
    "uni_pc",
    "res_multistep",
    "lcm",
)
SCHEDULERS = ("simple", "normal", "karras", "exponential", "sgm_uniform", "ddim_uniform", "beta")

UNET_NODE = "1"
CLIP_NODE = "2"
VAE_NODE = "3"
POSITIVE_NODE = "4"
NEGATIVE_NODE = "5"
LATENT_NODE = "6"
SAMPLER_NODE = "7"
DECODE_NODE = "8"
SAVE_NODE = "9"
SLG_NODE = "10"

MAX_PROMPT = 4000
MAX_NEGATIVE_PROMPT = 4000
MAX_SIDE = 2048
MIN_SIDE = 512
MAX_STEPS = 50
MIN_STEPS = 10
MAX_SEED = 2147483647
MAX_JOB_BYTES = 256 * 1024
DEFAULT_COMFY_TIMEOUT = 600.0
DEFAULT_STARTUP_TIMEOUT = 300.0


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------

def _now():
    return time.time()


def _write_json_atomic(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = path + ".tmp." + str(os.getpid())
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False, allow_nan=False)
    os.replace(temporary, path)


def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def _write_text(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)


def _tail_of_file(path, limit=1500):
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - limit))
            return handle.read().decode("utf-8", "replace")
    except OSError:
        return ""


def _progress(phase, step, current_file="", file_done=0, file_total=0, done=0, total=0):
    _write_json_atomic(
        PROGRESS_FILE,
        {
            "worker_version": WORKER_VERSION,
            "phase": phase,
            "current_step": step,
            "file": current_file,
            "file_bytes_done": int(file_done),
            "file_bytes_total": int(file_total),
            "bytes_done": int(done),
            "bytes_total": int(total),
            "updated_unix": _now(),
        },
    )


def _run(command, step, cwd=None, timeout=1800.0):
    os.makedirs(PERCHANCE_DIR, exist_ok=True)
    log_path = os.path.join(PERCHANCE_DIR, "bootstrap.log")
    with open(log_path, "ab") as log:
        log.write(("\n$ " + " ".join(command) + "\n").encode("utf-8", "replace"))
        log.flush()
        try:
            result = subprocess.run(
                command,
                cwd=cwd,
                stdout=log,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                timeout=timeout,
                check=False,
            )
        except FileNotFoundError:
            raise RuntimeError(step + ": command not found: " + command[0])
        except subprocess.TimeoutExpired:
            raise RuntimeError(step + " timed out")
    if result.returncode != 0:
        raise RuntimeError(
            step + " failed (exit " + str(result.returncode) + "): " + _tail_of_file(log_path)
        )


def _http_json(url, payload=None, timeout=10.0, method=None):
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"} if data is not None else {},
        method=method or ("POST" if data is not None else "GET"),
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read()
    return json.loads(raw.decode("utf-8")) if raw else {}


def _comfy_alive(timeout=2.0):
    try:
        _http_json(COMFY_URL + "/system_stats", timeout=timeout)
        return True
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
        return False


def _find_uv():
    found = shutil.which("uv")
    if found:
        return found
    candidates = (
        "/usr/local/bin/uv",
        os.path.expanduser("~/.local/bin/uv"),
        os.path.expanduser("~/.cargo/bin/uv"),
    )
    for candidate in candidates:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


# ---------------------------------------------------------------------------
# validation
# ---------------------------------------------------------------------------

def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _validate_job(job):
    if not isinstance(job, dict):
        raise ValueError("job must be a JSON object")

    variant = job.get("variant")
    if variant not in VARIANT_KEYS:
        raise ValueError("variant must be one of " + ", ".join(VARIANT_KEYS))

    prompt = job.get("prompt")
    if not isinstance(prompt, str) or not 1 <= len(prompt) <= MAX_PROMPT:
        raise ValueError("prompt must be a string of 1 to " + str(MAX_PROMPT) + " characters")

    negative_prompt = job.get("negative_prompt", "")
    if not isinstance(negative_prompt, str) or len(negative_prompt) > MAX_NEGATIVE_PROMPT:
        raise ValueError(
            "negative_prompt must be a string of at most "
            + str(MAX_NEGATIVE_PROMPT)
            + " characters"
        )

    width = job.get("width")
    if not _is_int(width) or not MIN_SIDE <= width <= MAX_SIDE or width % 16 != 0:
        raise ValueError("width must be an integer from 512 to 2048 in multiples of 16")

    height = job.get("height")
    if not _is_int(height) or not MIN_SIDE <= height <= MAX_SIDE or height % 16 != 0:
        raise ValueError("height must be an integer from 512 to 2048 in multiples of 16")

    steps = job.get("steps")
    if not _is_int(steps) or not MIN_STEPS <= steps <= MAX_STEPS:
        raise ValueError("steps must be an integer from 10 to 50")

    cfg = job.get("cfg")
    if not _is_number(cfg) or not math.isfinite(float(cfg)) or not 0 <= float(cfg) <= 30:
        raise ValueError("cfg must be a finite number from 0 to 30")

    sampler_name = job.get("sampler_name")
    if sampler_name not in SAMPLERS:
        raise ValueError("sampler_name must be one of " + ", ".join(SAMPLERS))

    scheduler = job.get("scheduler")
    if scheduler not in SCHEDULERS:
        raise ValueError("scheduler must be one of " + ", ".join(SCHEDULERS))

    seed = job.get("seed")
    if not _is_int(seed) or not 0 <= seed <= MAX_SEED:
        raise ValueError("seed must be an integer from 0 to " + str(MAX_SEED))

    enable_slg = job.get("enable_slg", False)
    if not isinstance(enable_slg, bool):
        raise ValueError("enable_slg must be a boolean")

    return {
        "variant": variant,
        "prompt": prompt,
        "negative_prompt": negative_prompt,
        "width": width,
        "height": height,
        "steps": steps,
        "cfg": float(cfg),
        "sampler_name": sampler_name,
        "scheduler": scheduler,
        "seed": seed,
        "enable_slg": enable_slg,
    }


def _read_job(job_path):
    if not isinstance(job_path, (str, os.PathLike)):
        raise ValueError("job_path must be a path")
    path = os.fspath(job_path)
    try:
        size = os.path.getsize(path)
    except OSError as error:
        raise ValueError("job file is not readable: " + type(error).__name__)
    if size > MAX_JOB_BYTES:
        raise ValueError("job file is too large")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            job = json.load(handle)
    except ValueError:
        raise ValueError("job file is not valid JSON")
    return _validate_job(job)


def _resolve_seed(seed):
    if seed == 0:
        return secrets.randbelow(MAX_SEED) + 1
    return seed


# ---------------------------------------------------------------------------
# graph
# ---------------------------------------------------------------------------

def _build_graph(job, seed):
    graph = {
        UNET_NODE: {
            "class_type": "UNETLoader",
            "inputs": {
                "unet_name": os.path.basename(MODELS[job["variant"]]["path"]),
                "weight_dtype": "default",
            },
        },
        CLIP_NODE: {
            "class_type": "CLIPLoader",
            "inputs": {
                "clip_name": os.path.basename(MODELS["text_encoder"]["path"]),
                "type": "moss_image",
            },
        },
        VAE_NODE: {
            "class_type": "VAELoader",
            "inputs": {"vae_name": os.path.basename(MODELS["vae"]["path"])},
        },
        POSITIVE_NODE: {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": job["prompt"], "clip": [CLIP_NODE, 0]},
        },
        NEGATIVE_NODE: {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": job["negative_prompt"], "clip": [CLIP_NODE, 0]},
        },
        LATENT_NODE: {
            "class_type": "EmptyFlux2LatentImage",
            "inputs": {
                "width": job["width"],
                "height": job["height"],
                "batch_size": 1,
            },
        },
        DECODE_NODE: {
            "class_type": "VAEDecode",
            "inputs": {"samples": [SAMPLER_NODE, 0], "vae": [VAE_NODE, 0]},
        },
        SAVE_NODE: {
            "class_type": "SaveImage",
            "inputs": {"images": [DECODE_NODE, 0], "filename_prefix": "perchance_moss"},
        },
    }

    model_input = [UNET_NODE, 0]
    if job["enable_slg"]:
        # ComfyUI names these fields start_percent and end_percent.
        graph[SLG_NODE] = {
            "class_type": "SkipLayerGuidanceDiTSimple",
            "inputs": {
                "model": [UNET_NODE, 0],
                "single_layers": "22",
                "start_percent": 0.0,
                "end_percent": 0.5,
            },
        }
        model_input = [SLG_NODE, 0]

    graph[SAMPLER_NODE] = {
        "class_type": "KSampler",
        "inputs": {
            "model": model_input,
            "positive": [POSITIVE_NODE, 0],
            "negative": [NEGATIVE_NODE, 0],
            "latent_image": [LATENT_NODE, 0],
            "seed": seed,
            "steps": job["steps"],
            "cfg": job["cfg"],
            "sampler_name": job["sampler_name"],
            "scheduler": job["scheduler"],
            "denoise": 1.0,
        },
    }
    return graph


# ---------------------------------------------------------------------------
# bootstrap
# ---------------------------------------------------------------------------

def _ensure_dirs():
    os.makedirs(PERCHANCE_DIR, exist_ok=True)
    os.makedirs(COMFY_DIR, exist_ok=True)


def _ensure_aria2():
    if shutil.which("aria2c"):
        return "present"
    if not shutil.which("apt-get"):
        return "skipped (apt-get not available)"
    _run(["apt-get", "install", "-y", "-qq", "aria2"], "install aria2", timeout=600.0)
    return "installed"


def _ensure_comfy():
    git_dir = os.path.join(COMFY_DIR, ".git")
    if not os.path.isdir(git_dir):
        if os.path.isdir(COMFY_DIR) and os.listdir(COMFY_DIR):
            raise RuntimeError("ComfyUI directory exists without git metadata")
        _run(["git", "clone", COMFY_REPO, COMFY_DIR], "clone ComfyUI", timeout=1800.0)

    current = _run(
        ["git", "-C", COMFY_DIR, "rev-parse", "HEAD"], "read ComfyUI commit", timeout=60.0
    )
    if current.strip() == COMFY_COMMIT:
        return "cached"

    try:
        _run(
            ["git", "-C", COMFY_DIR, "fetch", "--depth", "1", "origin", COMFY_COMMIT],
            "fetch pinned ComfyUI commit",
            timeout=900.0,
        )
        _run(
            ["git", "-C", COMFY_DIR, "checkout", "--force", "FETCH_HEAD"],
            "checkout pinned ComfyUI commit",
            timeout=300.0,
        )
    except RuntimeError:
        _run(["git", "-C", COMFY_DIR, "fetch", "origin"], "fetch ComfyUI", timeout=900.0)
        _run(
            ["git", "-C", COMFY_DIR, "checkout", "--force", COMFY_COMMIT],
            "checkout pinned ComfyUI commit",
            timeout=300.0,
        )

    current = _run(
        ["git", "-C", COMFY_DIR, "rev-parse", "HEAD"], "verify ComfyUI commit", timeout=60.0
    )
    if current.strip() != COMFY_COMMIT:
        raise RuntimeError("ComfyUI checkout does not match the pinned commit")
    return "updated"


def _ensure_python_deps():
    marker = os.path.join(PERCHANCE_DIR, "deps-" + COMFY_COMMIT[:12] + ".done")
    if os.path.isfile(marker):
        return "cached"

    uv = _find_uv()
    if uv is None:
        _run(
            [sys.executable, "-m", "pip", "install", "--quiet", "uv"],
            "install uv",
            timeout=600.0,
        )
        uv = _find_uv()
    if uv is None:
        raise RuntimeError("uv is not available on the runtime")

    _run(
        [uv, "pip", "install", "--system", "-r", "requirements.txt"],
        "install ComfyUI requirements",
        cwd=COMFY_DIR,
        timeout=1800.0,
    )
    _run(
        [
            uv,
            "pip",
            "install",
            "--system",
            "xformers!=0.0.18",
            "--extra-index-url",
            "https://download.pytorch.org/whl/cu121",
        ],
        "install xformers",
        cwd=COMFY_DIR,
        timeout=1800.0,
    )
    _write_json_atomic(
        marker,
        {"commit": COMFY_COMMIT, "worker_version": WORKER_VERSION, "installed_unix": _now()},
    )
    return "installed"


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(4 * 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _sidecar_path(destination):
    return destination + ".sha256"


def _sidecar_matches(destination, spec):
    record = _read_json(_sidecar_path(destination))
    if not isinstance(record, dict):
        return False
    try:
        stat = os.stat(destination)
    except OSError:
        return False
    return (
        record.get("sha256") == spec["sha256"]
        and record.get("size") == spec["size"]
        and record.get("mtime_ns") == stat.st_mtime_ns
    )


def _write_sidecar(destination, spec):
    stat = os.stat(destination)
    _write_json_atomic(
        _sidecar_path(destination),
        {"sha256": spec["sha256"], "size": spec["size"], "mtime_ns": stat.st_mtime_ns},
    )


def _download_file(spec, destination, step, overall_base, overall_total):
    relative = spec["path"]
    expected = spec["size"]
    part = destination + ".part"
    os.makedirs(os.path.dirname(destination), exist_ok=True)

    start = os.path.getsize(part) if os.path.isfile(part) else 0
    if start > expected:
        os.remove(part)
        start = 0

    headers = {"User-Agent": "perchance-t2i/" + WORKER_VERSION}
    if start:
        headers["Range"] = "bytes=" + str(start) + "-"
    request = urllib.request.Request(HF_RESOLVE + relative, headers=headers)

    try:
        response = urllib.request.urlopen(request, timeout=120)
    except urllib.error.HTTPError as error:
        if error.code == 416 and start >= expected:
            response = None
        else:
            raise RuntimeError("download failed (" + str(error.code) + "): " + relative)

    written = start
    if response is not None:
        status = getattr(response, "status", 200)
        mode = "ab" if start and status == 206 else "wb"
        if mode == "wb":
            written = 0
        last_update = 0.0
        with response, open(part, mode) as handle:
            while True:
                chunk = response.read(4 * 1024 * 1024)
                if not chunk:
                    break
                handle.write(chunk)
                written += len(chunk)
                if written > expected:
                    handle.close()
                    os.remove(part)
                    raise RuntimeError("download too large: " + relative)
                now = time.monotonic()
                if now - last_update > 0.5:
                    _progress(
                        "downloading",
                        step,
                        relative,
                        written,
                        expected,
                        overall_base + written,
                        overall_total,
                    )
                    last_update = now
            handle.flush()
            os.fsync(handle.fileno())

    actual = os.path.getsize(part) if os.path.isfile(part) else 0
    if actual != expected:
        if actual > expected:
            os.remove(part)
        raise RuntimeError(
            "download incomplete: " + relative + " (" + str(actual) + "/" + str(expected) + ")"
        )

    digest = _sha256_file(part)
    if digest != spec["sha256"]:
        os.remove(part)
        raise RuntimeError("checksum mismatch: " + relative)

    os.replace(part, destination)
    _write_sidecar(destination, spec)
    _progress(
        "downloading",
        step,
        relative,
        expected,
        expected,
        overall_base + expected,
        overall_total,
    )
    return "downloaded"


def _ensure_file(spec, step, overall_base, overall_total):
    destination = os.path.join(COMFY_DIR, "models", *spec["path"].split("/"))
    expected = spec["size"]

    if os.path.isfile(destination) and os.path.getsize(destination) == expected:
        if _sidecar_matches(destination, spec):
            _progress(
                "downloading",
                step,
                spec["path"],
                expected,
                expected,
                overall_base + expected,
                overall_total,
            )
            return "cached"
        if _sha256_file(destination) == spec["sha256"]:
            _write_sidecar(destination, spec)
            return "verified"
        os.remove(destination)

    if os.path.isfile(destination):
        os.remove(destination)

    for attempt in (1, 2):
        try:
            return _download_file(spec, destination, step, overall_base, overall_total)
        except RuntimeError as error:
            if attempt == 1 and "checksum mismatch" in str(error):
                continue
            raise


def _ensure_model_set(variant):
    keys = list(SHARED_MODEL_KEYS)
    if variant:
        keys.append(variant)
    total = sum(MODELS[key]["size"] for key in keys)
    done = 0
    outcomes = {}
    for key in keys:
        spec = MODELS[key]
        outcomes[spec["path"]] = _ensure_file(
            spec, "download " + os.path.basename(spec["path"]), done, total
        )
        done += spec["size"]
    _progress("downloading", "models ready", "", 0, 0, done, total)
    return outcomes, total


def bootstrap(variant="sft"):
    """Install ComfyUI and download shared models plus the hinted variant.

    variant may be None to download only the shared text encoder and VAE. A job
    for the other variant downloads that variant on its first run_job call.
    """
    if variant is not None and variant not in VARIANT_KEYS:
        raise ValueError("variant must be one of " + ", ".join(VARIANT_KEYS) + " or None")

    _ensure_dirs()
    warnings = []

    _progress("bootstrap", "install aria2")
    try:
        _ensure_aria2()
    except RuntimeError as error:
        warnings.append(str(error))

    _progress("bootstrap", "prepare ComfyUI")
    _ensure_comfy()

    _progress("bootstrap", "install python packages")
    _ensure_python_deps()

    _progress("downloading", "download models")
    outcomes, total = _ensure_model_set(variant)

    _progress("ready", "ready", "", 0, 0, total, total)
    return json.dumps(
        {
            "ok": True,
            "worker_version": WORKER_VERSION,
            "phase": "ready",
            "comfy_commit": COMFY_COMMIT,
            "comfy_pin_date": COMFY_PIN_DATE,
            "files": outcomes,
            "warnings": warnings,
        }
    )


# ---------------------------------------------------------------------------
# ComfyUI process and jobs
# ---------------------------------------------------------------------------

def _start_comfy_process(timeout_seconds):
    os.makedirs(PERCHANCE_DIR, exist_ok=True)
    with open(COMFY_LOG, "ab") as log:
        process = subprocess.Popen(
            [sys.executable, "main.py", "--port", "8188", "--lowvram"],
            cwd=COMFY_DIR,
            stdout=log,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        )

    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(
                "ComfyUI exited during startup: " + _tail_of_file(COMFY_LOG)
            )
        if _comfy_alive(timeout=2.0):
            return process.pid
        time.sleep(1.0)

    raise TimeoutError(
        "ComfyUI did not become ready in " + str(int(timeout_seconds)) + " seconds"
    )


def start_comfy(timeout_seconds=DEFAULT_STARTUP_TIMEOUT):
    if _comfy_alive(timeout=2.0):
        return json.dumps({"ok": True, "already_running": True, "url": COMFY_URL})
    pid = _start_comfy_process(timeout_seconds)
    return json.dumps(
        {"ok": True, "already_running": False, "pid": pid, "url": COMFY_URL}
    )


def _post_prompt(graph):
    body = {"prompt": graph, "client_id": uuid.uuid4().hex}
    try:
        response = _http_json(COMFY_URL + "/prompt", body, timeout=60.0)
    except urllib.error.HTTPError as error:
        detail = ""
        try:
            data = json.loads(error.read(65536).decode("utf-8", "replace"))
        except (ValueError, OSError):
            data = {}
        node_errors = data.get("node_errors")
        if isinstance(node_errors, dict) and node_errors:
            detail = " at nodes " + ", ".join(sorted(str(key) for key in node_errors))
        raise ValueError("ComfyUI rejected the graph" + detail)

    if not isinstance(response, dict) or not response.get("prompt_id"):
        raise RuntimeError("ComfyUI did not return a prompt id")
    if response.get("node_errors"):
        raise ValueError(
            "ComfyUI rejected the graph at nodes "
            + ", ".join(sorted(str(key) for key in response["node_errors"]))
        )
    return response["prompt_id"]


def _history(prompt_id):
    url = COMFY_URL + "/history/" + urllib.parse.quote(prompt_id, safe="")
    try:
        data = _http_json(url, timeout=10.0)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return {}
        raise
    return data if isinstance(data, dict) else {}


def _actual_from_history(entry, job, resolved_seed):
    seed = resolved_seed
    graph = entry.get("prompt") if isinstance(entry, dict) else None
    if isinstance(graph, list) and len(graph) >= 3 and isinstance(graph[2], dict):
        graph = graph[2]
    if isinstance(graph, dict):
        node = graph.get(SAMPLER_NODE)
        inputs = node.get("inputs") if isinstance(node, dict) else None
        if isinstance(inputs, dict):
            value = inputs.get("seed")
            if _is_int(value) and value >= 0:
                seed = value
    return {
        "seed": seed,
        "steps": job["steps"],
        "cfg": job["cfg"],
        "sampler_name": job["sampler_name"],
        "scheduler": job["scheduler"],
        "width": job["width"],
        "height": job["height"],
        "variant": job["variant"],
        "enable_slg": job["enable_slg"],
    }


def _job_result(ok, images, actual, elapsed, error=None):
    result = {
        "ok": ok,
        "images": images,
        "actual": actual,
        "elapsed_seconds": elapsed,
    }
    if error:
        result["error"] = error
    return json.dumps(result)


def run_job(job_path, timeout_seconds=DEFAULT_COMFY_TIMEOUT):
    if not _is_number(timeout_seconds) or timeout_seconds <= 0:
        raise ValueError("timeout_seconds must be a positive number")

    job = _read_job(job_path)
    seed = _resolve_seed(job["seed"])

    _progress("downloading", "ensure job model")
    _ensure_model_set(job["variant"])

    _progress("generating", "start ComfyUI")
    if not _comfy_alive(timeout=2.0):
        start_comfy()

    graph = _build_graph(job, seed)
    _progress("generating", "ComfyUI job running")
    started = time.monotonic()
    prompt_id = _post_prompt(graph)
    entry = None

    while True:
        history = _history(prompt_id)
        candidate = history.get(prompt_id)
        if isinstance(candidate, dict):
            entry = candidate
            status = entry.get("status") if isinstance(entry.get("status"), dict) else {}
            state = status.get("status_str")
            if state == "error":
                actual = _actual_from_history(entry, job, seed)
                elapsed = round(time.monotonic() - started, 1)
                return _job_result(
                    False,
                    [],
                    actual,
                    elapsed,
                    "ComfyUI reported an execution error",
                )
            if state == "success" or entry.get("outputs"):
                break

        if time.monotonic() - started > timeout_seconds:
            try:
                _http_json(COMFY_URL + "/interrupt", {}, timeout=10.0)
            except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError):
                pass
            actual = _actual_from_history(entry or {}, job, seed)
            elapsed = round(time.monotonic() - started, 1)
            return _job_result(False, [], actual, elapsed, "ComfyUI job timed out")

        time.sleep(1.0)

    images = []
    outputs = entry.get("outputs") if isinstance(entry, dict) else None
    if isinstance(outputs, dict):
        for node_output in outputs.values():
            if not isinstance(node_output, dict):
                continue
            for image in node_output.get("images") or []:
                if isinstance(image, dict) and image.get("filename"):
                    images.append(
                        {
                            "filename": str(image["filename"]),
                            "subfolder": str(image.get("subfolder", "")),
                        }
                    )

    actual = _actual_from_history(entry, job, seed)
    elapsed = round(time.monotonic() - started, 1)
    return _job_result(True, images, actual, elapsed)


def interrupt():
    if not _comfy_alive(timeout=1.5):
        return json.dumps({"ok": False, "error": "ComfyUI is not running"})
    try:
        _http_json(COMFY_URL + "/interrupt", {}, timeout=10.0)
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, ValueError) as error:
        return json.dumps({"ok": False, "error": "interrupt failed: " + type(error).__name__})
    return json.dumps({"ok": True})


def status():
    record = _read_json(PROGRESS_FILE)
    if not isinstance(record, dict):
        record = {
            "worker_version": WORKER_VERSION,
            "phase": "not_started",
            "current_step": "not started",
            "bytes_done": 0,
            "bytes_total": 0,
        }
    record["ok"] = True
    record["worker_version"] = WORKER_VERSION
    record["comfy_url"] = COMFY_URL
    record["comfy_running"] = _comfy_alive(timeout=1.5)
    record["models"] = {}
    for key, spec in MODELS.items():
        path = os.path.join(COMFY_DIR, "models", *spec["path"].split("/"))
        try:
            size = os.path.getsize(path)
        except OSError:
            size = 0
        record["models"][key] = {"present": size == spec["size"], "bytes": size}
    return json.dumps(record)


# ---------------------------------------------------------------------------
# self test (pure validation and graph checks, no network or /content writes)
# ---------------------------------------------------------------------------

def _self_test():
    base = {
        "variant": "sft",
        "prompt": "a red fox in snow",
        "negative_prompt": "blurry",
        "width": 1024,
        "height": 1024,
        "steps": 24,
        "cfg": 4.5,
        "sampler_name": "er_sde",
        "scheduler": "simple",
        "seed": 0,
        "enable_slg": True,
    }
    failures = []

    def check(name, condition):
        if condition:
            print("PASS " + name)
        else:
            failures.append(name)
            print("FAIL " + name)

    def check_ok(name, function):
        try:
            function()
            check(name, True)
        except Exception as error:
            failures.append(name)
            print("FAIL " + name + ": " + type(error).__name__ + ": " + str(error))

    def check_fail(name, function):
        try:
            function()
        except ValueError:
            check(name, True)
        except Exception as error:
            failures.append(name)
            print("FAIL " + name + ": wrong error " + type(error).__name__)
        else:
            failures.append(name)
            print("FAIL " + name + ": no ValueError")

    check_ok("valid job", lambda: _validate_job(dict(base)))
    for key, spec in MODELS.items():
        check(
            key + " hash and size",
            len(spec["sha256"]) == 64
            and all(character in "0123456789abcdef" for character in spec["sha256"])
            and spec["size"] > 0
            and ".." not in spec["path"],
        )
    check("cfg becomes float", isinstance(_validate_job(dict(base))["cfg"], float))
    check_fail("job not object", lambda: _validate_job([]))
    check_fail("variant invalid", lambda: _validate_job(dict(base, variant="edit")))
    check_fail("prompt empty", lambda: _validate_job(dict(base, prompt="")))
    check_fail("prompt too long", lambda: _validate_job(dict(base, prompt="x" * 4001)))
    check_fail("prompt not string", lambda: _validate_job(dict(base, prompt=7)))
    check_fail(
        "negative too long", lambda: _validate_job(dict(base, negative_prompt="x" * 4001))
    )
    check_fail("negative not string", lambda: _validate_job(dict(base, negative_prompt=7)))
    check_fail("width low", lambda: _validate_job(dict(base, width=500)))
    check_fail("width not multiple", lambda: _validate_job(dict(base, width=520)))
    check_fail("width high", lambda: _validate_job(dict(base, width=2064)))
    check_fail("width not int", lambda: _validate_job(dict(base, width="1024")))
    check_fail("width bool", lambda: _validate_job(dict(base, width=True)))
    check_fail("height low", lambda: _validate_job(dict(base, height=500)))
    check_fail("height high", lambda: _validate_job(dict(base, height=2064)))
    check_fail("steps low", lambda: _validate_job(dict(base, steps=9)))
    check_fail("steps high", lambda: _validate_job(dict(base, steps=51)))
    check_fail("steps float", lambda: _validate_job(dict(base, steps=20.0)))
    check_fail("cfg low", lambda: _validate_job(dict(base, cfg=-1)))
    check_fail("cfg high", lambda: _validate_job(dict(base, cfg=31)))
    check_fail("cfg nan", lambda: _validate_job(dict(base, cfg=float("nan"))))
    check_fail("cfg bool", lambda: _validate_job(dict(base, cfg=True)))
    check_fail("sampler unknown", lambda: _validate_job(dict(base, sampler_name="ddim")))
    check_fail("scheduler unknown", lambda: _validate_job(dict(base, scheduler="linear")))
    check_fail("seed negative", lambda: _validate_job(dict(base, seed=-1)))
    check_fail("seed high", lambda: _validate_job(dict(base, seed=2147483648)))
    check_fail("seed float", lambda: _validate_job(dict(base, seed=1.5)))
    check_fail("seed bool", lambda: _validate_job(dict(base, seed=True)))
    check_fail("slg not bool", lambda: _validate_job(dict(base, enable_slg="yes")))

    chosen = _resolve_seed(0)
    check("seed zero random in range", 1 <= chosen <= MAX_SEED)
    check("seed fixed kept", _resolve_seed(42) == 42)

    job = _validate_job(dict(base))
    graph = _build_graph(job, chosen)
    check("graph sampler seed reported", graph[SAMPLER_NODE]["inputs"]["seed"] == chosen)
    check(
        "graph slg node",
        graph[SLG_NODE]["class_type"] == "SkipLayerGuidanceDiTSimple"
        and graph[SLG_NODE]["inputs"]["single_layers"] == "22"
        and graph[SLG_NODE]["inputs"]["start_percent"] == 0.0
        and graph[SLG_NODE]["inputs"]["end_percent"] == 0.5
        and graph[SAMPLER_NODE]["inputs"]["model"] == [SLG_NODE, 0],
    )
    check(
        "graph no lora",
        all("lora" not in node["class_type"].lower() for node in graph.values()),
    )
    check(
        "graph latent size",
        graph[LATENT_NODE]["inputs"]["width"] == 1024
        and graph[LATENT_NODE]["inputs"]["height"] == 1024,
    )

    plain = _build_graph(_validate_job(dict(base, enable_slg=False)), 7)
    check(
        "graph without slg",
        SLG_NODE not in plain and plain[SAMPLER_NODE]["inputs"]["model"] == [UNET_NODE, 0],
    )

    actual = _actual_from_history({}, job, chosen)
    result = _job_result(True, [], actual, 1.2)
    check("result omits prompt", base["prompt"] not in result)

    if failures:
        print(str(len(failures)) + " FAILED")
        return 1
    print("ALL PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(_self_test())
