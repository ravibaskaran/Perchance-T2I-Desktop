#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Allowlisted Google Colab model registry, versioned capability schema,
and strict parameter validators for Perchance T2I Desktop.

Security boundary:
- Only allowlisted adapter IDs ('diffusers_pepper0', 'comfy_moss_image') and
  static capability descriptors are registered.
- Never accepts arbitrary remote UI schemas, arbitrary download URLs, or
  executable weight formats (.pt/.ckpt).
"""

from __future__ import annotations

import base64
import binascii
import re
from typing import Any, Dict, List, Literal, Optional, Tuple

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

REGISTRY_SCHEMA_VERSION = 1

JANKU_MODEL_ID = "colab-pepper0-janku"
MOSS_COLAB_MODEL_ID = "colab-moss-image"
SUPPORTED_COLAB_MODEL_IDS: Tuple[str, ...] = (JANKU_MODEL_ID, MOSS_COLAB_MODEL_ID)

MOSS_DEFAULT_EDIT_LORA = "moss_image_edit_lora_rank_64_bf16.safetensors"

MOSS_VARIANTS: Tuple[str, ...] = ("sft", "base")
MOSS_WORKFLOWS: Tuple[str, ...] = ("t2i", "edit")
MOSS_SAMPLERS: Tuple[str, ...] = (
    "euler",
    "er_sde",
    "euler_ancestral",
    "dpmpp_2m",
    "dpmpp_sde",
    "dpmpp_2m_sde",
    "uni_pc",
    "res_multistep",
    "lcm",
)
MOSS_SCHEDULERS: Tuple[str, ...] = (
    "simple",
    "normal",
    "karras",
    "exponential",
    "sgm_uniform",
    "ddim_uniform",
    "beta",
)

# Strict L2 filename allowlist: single filename ending in .safetensors, no paths or URLs.
SAFE_LORA_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.safetensors$")
MAX_REFERENCE_IMAGE_BYTES = 16 * 1024 * 1024


def validate_moss_lora_filename(raw: Optional[str]) -> Optional[str]:
    """
    Validate L2 MOSS LoRA selection:
    - None / '' / 'none' -> None (no extra LoRA)
    - 'auto' -> verified Comfy-Org edit LoRA filename
    - Safe single-segment '.safetensors' filename already present on Colab VM
    Rejects URLs, path traversal, directories, and pickle weights (.pt/.ckpt).
    """
    if raw is None:
        return None
    trimmed = raw.strip()
    if not trimmed or trimmed.lower() == "none":
        return None
    if trimmed.lower() == "auto":
        return MOSS_DEFAULT_EDIT_LORA
    if "://" in trimmed or ".." in trimmed or "/" in trimmed or "\\" in trimmed:
        raise ValueError(
            "MOSS LoRA filename must be a single .safetensors filename on Colab (URLs and paths are rejected)."
        )
    if not SAFE_LORA_FILENAME_RE.match(trimmed):
        raise ValueError(
            "MOSS LoRA filename must end with .safetensors and contain only letters, digits, '.', '_' or '-'."
        )
    return trimmed


def validate_reference_image_base64(raw: Optional[str]) -> Optional[bytes]:
    """Decode and verify PNG/JPEG/WEBP reference image bytes up to 16 MiB."""
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    if cleaned.lower().startswith("data:"):
        comma = cleaned.find(",")
        if comma == -1 or ";base64" not in cleaned[:comma].lower():
            raise ValueError("reference_image_base64 data URL must be base64-encoded.")
        cleaned = cleaned[comma + 1 :].strip()
    cleaned = re.sub(r"\s+", "", cleaned)
    try:
        decoded = base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"Invalid base64 reference image: {exc}") from exc
    if not decoded or len(decoded) > MAX_REFERENCE_IMAGE_BYTES:
        raise ValueError("Reference image must be between 1 byte and 16 MiB.")
    is_png = decoded.startswith(b"\x89PNG\r\n\x1a\n")
    is_jpeg = decoded.startswith(b"\xff\xd8\xff")
    is_webp = decoded.startswith(b"RIFF") and len(decoded) >= 12 and decoded[8:12] == b"WEBP"
    if not (is_png or is_jpeg or is_webp):
        raise ValueError("Reference image must be valid PNG, JPEG, or WEBP bytes.")
    return decoded


class DimensionCapability(BaseModel):
    model_config = ConfigDict(extra="forbid")

    min: int
    max: int
    step: int
    default_width: int
    default_height: int
    edit_derives_from_input: bool = False


class ReferenceImageCapability(BaseModel):
    model_config = ConfigDict(extra="forbid")

    supported: bool
    max_reference_images: int = Field(ge=0, le=1)
    workflows: List[str] = Field(default_factory=list)


class ParameterDescriptor(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: str
    label: str
    kind: Literal["number", "integer", "boolean", "enum", "lora_filename"]
    default: Any
    min: Optional[float] = None
    max: Optional[float] = None
    step: Optional[float] = None
    options: Optional[List[str]] = None


class ColabModelDescriptor(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = REGISTRY_SCHEMA_VERSION
    id: str
    legacy_ids: List[str] = Field(default_factory=list)
    display_name: str
    adapter_id: Literal["diffusers_pepper0", "comfy_moss_image"]
    runtime_engine: Literal["diffusers", "comfyui"]
    workflows: List[Literal["t2i", "edit"]]
    supports_cancel: bool
    requires_civitai_token: bool
    workspace_dir: str
    dimensions: DimensionCapability
    reference_image: ReferenceImageCapability
    parameters: List[ParameterDescriptor]


COLAB_MODEL_REGISTRY: Dict[str, ColabModelDescriptor] = {
    JANKU_MODEL_ID: ColabModelDescriptor(
        id=JANKU_MODEL_ID,
        legacy_ids=[],
        display_name="Colab JANKU v5 + Pepper0",
        adapter_id="diffusers_pepper0",
        runtime_engine="diffusers",
        workflows=["t2i"],
        supports_cancel=False,
        requires_civitai_token=True,
        workspace_dir="/content/pepper0_runtime",
        dimensions=DimensionCapability(
            min=64,
            max=2048,
            step=8,
            default_width=1024,
            default_height=1024,
            edit_derives_from_input=False,
        ),
        reference_image=ReferenceImageCapability(
            supported=False,
            max_reference_images=0,
            workflows=[],
        ),
        parameters=[
            ParameterDescriptor(key="cfg", label="CFG", kind="number", default=5.0, min=1.0, max=20.0, step=0.5),
            ParameterDescriptor(key="steps", label="Steps", kind="integer", default=30, min=10, max=50, step=1),
            ParameterDescriptor(key="lora_strength", label="LoRA", kind="number", default=0.7, min=0.0, max=1.2, step=0.05),
            ParameterDescriptor(key="auto_trigger", label="Auto pepper0 trigger", kind="boolean", default=True),
        ],
    ),
    MOSS_COLAB_MODEL_ID: ColabModelDescriptor(
        id=MOSS_COLAB_MODEL_ID,
        legacy_ids=[],
        display_name="Colab MOSS-Image (ComfyUI)",
        adapter_id="comfy_moss_image",
        runtime_engine="comfyui",
        workflows=["t2i", "edit"],
        supports_cancel=True,
        requires_civitai_token=False,
        workspace_dir="/content/ComfyUI",
        dimensions=DimensionCapability(
            min=512,
            max=2048,
            step=16,
            default_width=1024,
            default_height=1024,
            edit_derives_from_input=True,
        ),
        reference_image=ReferenceImageCapability(
            supported=True,
            max_reference_images=1,
            workflows=["edit"],
        ),
        parameters=[
            ParameterDescriptor(key="variant", label="Variant", kind="enum", default="sft", options=list(MOSS_VARIANTS)),
            ParameterDescriptor(key="cfg", label="CFG", kind="number", default=3.0, min=1.0, max=10.0, step=0.5),
            ParameterDescriptor(key="steps", label="Steps", kind="integer", default=30, min=10, max=50, step=1),
            ParameterDescriptor(key="sampler_name", label="Sampler", kind="enum", default="euler", options=list(MOSS_SAMPLERS)),
            ParameterDescriptor(key="scheduler", label="Scheduler", kind="enum", default="simple", options=list(MOSS_SCHEDULERS)),
            ParameterDescriptor(key="enable_slg", label="Skip Layer Guidance (L22)", kind="boolean", default=True),
            ParameterDescriptor(
                key="lora_filename",
                label="MOSS LoRA (.safetensors on Colab)",
                kind="lora_filename",
                default="None",
                options=["None", MOSS_DEFAULT_EDIT_LORA],
            ),
            ParameterDescriptor(key="lora_strength", label="LoRA Strength", kind="number", default=1.0, min=0.0, max=2.0, step=0.05),
        ],
    ),
}


class ColabJankuV2Params(BaseModel):
    model_config = ConfigDict(extra="forbid")

    prompt: str = Field(..., min_length=1)
    negative_prompt: str = Field(default="")
    width: int = Field(default=1024, ge=64, le=2048)
    height: int = Field(default=1024, ge=64, le=2048)
    steps: int = Field(default=30, ge=10, le=50)
    cfg: float = Field(default=5.0, ge=1.0, le=20.0)
    seed: int = Field(default=-1, ge=-1, le=2_147_483_647)
    lora_strength: float = Field(default=0.7, ge=0.0, le=1.2)
    auto_trigger: bool = Field(default=True)
    response_format: Literal["json", "b64_json", "image"] = Field(default="b64_json")

    @field_validator("prompt")
    @classmethod
    def _prompt_non_blank(cls, value: str) -> str:
        if not value or not value.strip():
            raise ValueError("prompt cannot be empty.")
        return value

    @field_validator("width", "height")
    @classmethod
    def _align_8(cls, value: int) -> int:
        return max(64, (value // 8) * 8)


class ColabMossV2Params(BaseModel):
    model_config = ConfigDict(extra="forbid")

    prompt: str = Field(..., min_length=1)
    negative_prompt: str = Field(default="")
    variant: Literal["sft", "base"] = Field(default="sft")
    workflow: Literal["t2i", "edit"] = Field(default="t2i")
    width: int = Field(default=1024, ge=512, le=2048)
    height: int = Field(default=1024, ge=512, le=2048)
    steps: int = Field(default=30, ge=10, le=50)
    cfg: float = Field(default=3.0, ge=1.0, le=10.0)
    seed: int = Field(default=-1, ge=-1, le=2_147_483_647)
    sampler_name: Literal[
        "euler",
        "er_sde",
        "euler_ancestral",
        "dpmpp_2m",
        "dpmpp_sde",
        "dpmpp_2m_sde",
        "uni_pc",
        "res_multistep",
        "lcm",
    ] = Field(default="euler")
    scheduler: Literal[
        "simple",
        "normal",
        "karras",
        "exponential",
        "sgm_uniform",
        "ddim_uniform",
        "beta",
    ] = Field(default="simple")
    enable_slg: bool = Field(default=True)
    lora_filename: Optional[str] = Field(default=None)
    lora_strength: float = Field(default=1.0, ge=0.0, le=2.0)
    reference_image_base64: Optional[str] = Field(default=None)
    response_format: Literal["json", "b64_json", "image"] = Field(default="b64_json")

    @field_validator("prompt")
    @classmethod
    def _prompt_non_blank(cls, value: str) -> str:
        if not value or not value.strip():
            raise ValueError("prompt cannot be empty.")
        return value

    @field_validator("width", "height")
    @classmethod
    def _align_16(cls, value: int) -> int:
        snapped = (value // 16) * 16
        return min(2048, max(512, snapped))

    @field_validator("lora_filename")
    @classmethod
    def _validate_lora(cls, value: Optional[str]) -> Optional[str]:
        return validate_moss_lora_filename(value)

    @model_validator(mode="after")
    def _validate_workflow_consistency(self) -> "ColabMossV2Params":
        ref_bytes = validate_reference_image_base64(self.reference_image_base64)
        if self.workflow == "edit":
            if ref_bytes is None:
                raise ValueError("MOSS edit workflow requires reference_image_base64.")
            # Cell 4 disables SLG and always applies core Edit LoRA first.
            self.enable_slg = False
        elif ref_bytes is not None:
            raise ValueError("reference_image_base64 requires workflow='edit'.")
        return self


def list_registered_models() -> List[Dict[str, Any]]:
    """Return validated capability descriptors for all registered Colab models."""
    return [COLAB_MODEL_REGISTRY[model_id].model_dump() for model_id in SUPPORTED_COLAB_MODEL_IDS]


def get_registered_model(model_id: str) -> ColabModelDescriptor:
    descriptor = COLAB_MODEL_REGISTRY.get(model_id)
    if descriptor is None:
        raise ValueError(f"Unsupported Colab model_id '{model_id}'. Registered: {', '.join(SUPPORTED_COLAB_MODEL_IDS)}")
    return descriptor


def validate_v2_generate_request(model_id: str, raw_params: Dict[str, Any]) -> Dict[str, Any]:
    """
    Validate and normalize generation parameters strictly against the registered
    model capability schema, rejecting unsupported fields.
    """
    descriptor = get_registered_model(model_id)
    if descriptor.id == JANKU_MODEL_ID:
        try:
            validated = ColabJankuV2Params(**raw_params)
        except ValidationError as exc:
            raise ValueError(f"Invalid parameters for {JANKU_MODEL_ID}: {exc}") from exc
        return validated.model_dump()

    try:
        validated_moss = ColabMossV2Params(**raw_params)
    except ValidationError as exc:
        raise ValueError(f"Invalid parameters for {MOSS_COLAB_MODEL_ID}: {exc}") from exc
    return validated_moss.model_dump()
