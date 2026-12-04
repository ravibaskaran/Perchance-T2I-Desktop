#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Focused tests for Colab registry, capability validation, ownership-aware switching, and VM NVMe caching."""

from __future__ import annotations

import asyncio
import base64
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import colab_registry as reg
import moss_colab_adapter as moss_adapter
import pepper0_colab_api as api

TINY_PNG_B64 = base64.b64encode(
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
    b"\x00\x00\x00\x0cIDATx\x9cc```\x00\x00\x00\x04\x00\x01\xf6\x178U\x00\x00\x00\x00IEND\xaeB`\x82"
).decode("ascii")


def _asgi_request(method: str, path: str, payload: dict | None = None):
    body = json.dumps(payload).encode("utf-8") if payload is not None else b""
    messages = []
    sent_body = False

    async def receive():
        nonlocal sent_body
        if not sent_body:
            sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(msg):
        messages.append(msg)

    headers = [(b"host", b"testserver")]
    if payload is not None:
        headers.extend(
            [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode("ascii")),
            ]
        )

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 12345),
    }
    asyncio.run(api.app(scope, receive, send))
    status = next(m["status"] for m in messages if m["type"] == "http.response.start")
    raw = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    return status, json.loads(raw)


class RegistryAndValidationTests(unittest.TestCase):
    def test_lists_both_registered_colab_models_with_schema_v1(self):
        with patch.object(api, "RUNNER", None):
            status, body = _asgi_request("GET", "/api/models")
        self.assertEqual(status, 200)
        self.assertEqual(body["schema_version"], 1)
        ids = [m["id"] for m in body["models"]]
        self.assertEqual(ids, [reg.JANKU_MODEL_ID, reg.MOSS_COLAB_MODEL_ID])

        moss_desc = next(m for m in body["models"] if m["id"] == reg.MOSS_COLAB_MODEL_ID)
        self.assertTrue(moss_desc["supports_cancel"])
        self.assertTrue(moss_desc["reference_image"]["supported"])
        self.assertEqual(moss_desc["reference_image"]["max_reference_images"], 1)
        self.assertFalse(moss_desc["requires_civitai_token"])

    def test_rejects_unknown_model_and_unsupported_fields_at_boundary(self):
        with self.assertRaises(ValueError):
            reg.validate_v2_generate_request("unknown-colab-model", {"prompt": "hello"})

        # Unsupported MOSS fields rejected on JANKU
        status, body = _asgi_request(
            "POST",
            "/api/v2/generate",
            {
                "model_id": reg.JANKU_MODEL_ID,
                "params": {"prompt": "test", "variant": "sft", "enable_slg": True},
            },
        )
        self.assertEqual(status, 422)
        self.assertIn("detail", body)

        # Unsupported JANKU field rejected on MOSS
        status2, body2 = _asgi_request(
            "POST",
            "/api/v2/generate",
            {
                "model_id": reg.MOSS_COLAB_MODEL_ID,
                "params": {"prompt": "test", "auto_trigger": True},
            },
        )
        self.assertEqual(status2, 422)
        self.assertIn("detail", body2)

    def test_l2_lora_validation_accepts_safe_safetensors_and_rejects_unsafe_inputs(self):
        self.assertIsNone(reg.validate_moss_lora_filename(None))
        self.assertIsNone(reg.validate_moss_lora_filename("None"))
        self.assertEqual(reg.validate_moss_lora_filename("auto"), reg.MOSS_DEFAULT_EDIT_LORA)
        self.assertEqual(reg.validate_moss_lora_filename("my_style_v2.safetensors"), "my_style_v2.safetensors")

        for unsafe in (
            "https://evil.example/a.safetensors",
            "../escape.safetensors",
            "dir/sub.safetensors",
            "legacy_model.ckpt",
            "unsafe_weights.pt",
        ):
            with self.subTest(unsafe=unsafe):
                with self.assertRaises(ValueError):
                    reg.validate_moss_lora_filename(unsafe)

    def test_moss_edit_requires_valid_image_bytes(self):
        with self.assertRaises(ValueError):
            reg.validate_v2_generate_request(
                reg.MOSS_COLAB_MODEL_ID,
                {"prompt": "Change shirt to blue", "workflow": "edit"},
            )
        with self.assertRaises(ValueError):
            reg.validate_v2_generate_request(
                reg.MOSS_COLAB_MODEL_ID,
                {
                    "prompt": "Change shirt",
                    "workflow": "edit",
                    "reference_image_base64": base64.b64encode(b"not-an-image").decode("ascii"),
                },
            )
        valid = reg.validate_v2_generate_request(
            reg.MOSS_COLAB_MODEL_ID,
            {
                "prompt": "Change shirt to blue",
                "workflow": "edit",
                "reference_image_base64": TINY_PNG_B64,
                "enable_slg": True,
            },
        )
        self.assertEqual(valid["workflow"], "edit")
        self.assertFalse(valid["enable_slg"])

    def test_workflow_builder_covers_t2i_and_edit_graphs(self):
        t2i = moss_adapter.build_moss_comfy_workflow(
            {
                "prompt": "A sunny park",
                "negative_prompt": "blurry",
                "variant": "sft",
                "workflow": "t2i",
                "width": 1024,
                "height": 1024,
                "steps": 30,
                "cfg": 3.0,
                "seed": 42,
                "sampler_name": "euler",
                "scheduler": "simple",
                "enable_slg": True,
                "lora_filename": None,
            }
        )
        self.assertEqual(t2i["resolved_seed"], 42)
        self.assertIn("slg", t2i["workflow"])
        self.assertEqual(t2i["workflow"]["unet"]["inputs"]["unet_name"], moss_adapter.SFT_UNET_FILENAME)

        edit = moss_adapter.build_moss_comfy_workflow(
            {
                "prompt": "Make the jacket leather",
                "negative_prompt": "blurry",
                "variant": "base",
                "workflow": "edit",
                "steps": 30,
                "cfg": 4.0,
                "seed": 7,
                "sampler_name": "euler",
                "scheduler": "normal",
                "lora_filename": "custom_style.safetensors",
                "lora_strength": 0.8,
            },
            source_image_filename="src.png",
        )
        self.assertEqual(edit["workflow"]["unet"]["inputs"]["unet_name"], moss_adapter.BASE_UNET_FILENAME)
        self.assertIn("lora_edit", edit["workflow"])
        self.assertIn("lora_user", edit["workflow"])
        self.assertEqual(edit["workflow"]["pos"]["class_type"], "TextEncodeMOSSImageEdit")
        self.assertNotIn("slg", edit["workflow"])


class EligibilityAndSwitchStateMachineTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.runner = api.ColabSingleThreadRunner(
            session_name="perchance-test-session",
            output_dir=self.temp_dir.name,
        )
        self.runner._prepare_cli_command = lambda: None
        self.runner._ensure_authenticated_interactive = lambda: None

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_free_tier_blocks_headless_automation_with_403_and_health_notice(self):
        self.runner._run_cli = lambda args, **kw: "Subscription tier: SUBSCRIPTION_TIER_FREE\nCompute units remaining: 0"
        eligibility = self.runner.check_colab_eligibility(force_refresh=True)
        self.assertFalse(eligibility["headless_permitted"])
        self.assertEqual(eligibility["tier"], "free")

        with patch.object(api, "RUNNER", self.runner):
            status_h, health = _asgi_request("GET", "/health")
            self.assertEqual(status_h, 200)
            self.assertEqual(health["status"], "free_tier_handoff_required")

            status_sw, sw_body = _asgi_request(
                "POST",
                "/api/switch",
                {"target_model_id": reg.MOSS_COLAB_MODEL_ID, "variant": "sft"},
            )
            self.assertEqual(status_sw, 403)
            self.assertIn("Free Tier", sw_body["detail"])

    def test_janku_to_moss_to_janku_switch_unloads_memory_and_preserves_session(self):
        cli_calls = []

        def fake_cli(args, input_text=None, **kw):
            cli_calls.append((list(args), input_text))
            if args == ["usage"]:
                return "Subscription tier: SUBSCRIPTION_TIER_PRO\nCompute units remaining: 95.5"
            if args == ["sessions"]:
                return "perchance-test-session (T4)"
            if input_text and api.OWNER_MARKER_PATH in input_text and "open(" in input_text:
                return '__OWNER__:{"owner":"perchance-desktop"}'
            if input_text and "pepper0_unload" in input_text:
                return "__UNLOADED__"
            if input_text and "moss_unload" in input_text:
                return "__UNLOADED__"
            if args[:2] == ["exec", "--timeout"] and "-f" in args:
                idx = args.index("-f")
                script_text = Path(args[idx + 1]).read_text(encoding="utf-8")
                if "__MOSS_COLAB_READY__" in script_text:
                    return "__MOSS_COLAB_READY__"
                return "__PEPPER0_COLAB_READY__"
            return ""

        self.runner._run_cli = fake_cli
        self.runner._is_ready = True
        self.runner.active_model_id = reg.JANKU_MODEL_ID

        res1 = self.runner.switch_model(reg.MOSS_COLAB_MODEL_ID, variant="sft", preload=False)
        self.assertEqual(res1["active_model_id"], reg.MOSS_COLAB_MODEL_ID)
        self.assertEqual(res1["active_variant"], "sft")
        self.assertTrue(any(inp and "pepper0_unload" in inp for _, inp in cli_calls))
        # Ensure app-owned session was NOT deleted when switching
        self.assertFalse(any(a[0] in ("delete", "stop") for a, _ in cli_calls))

        res2 = self.runner.switch_model(reg.JANKU_MODEL_ID, preload=False)
        self.assertEqual(res2["active_model_id"], reg.JANKU_MODEL_ID)
        self.assertTrue(any(inp and "moss_unload" in inp for _, inp in cli_calls))

    def test_cli_model_and_variant_initialize_runner_and_health_without_defaulting_to_janku(self):
        parsed = api.parse_args(["--model", reg.MOSS_COLAB_MODEL_ID, "--variant", "base"])
        self.assertEqual(parsed.model, reg.MOSS_COLAB_MODEL_ID)
        self.assertEqual(parsed.variant, "base")

        moss_runner = api.ColabSingleThreadRunner(
            session_name="perchance-moss-cli-test",
            output_dir=str(Path(self.temp_dir.name) / "moss_out"),
            initial_model_id=parsed.model,
            initial_variant=parsed.variant,
        )
        moss_runner._prepare_cli_command = lambda: None
        moss_runner._ensure_authenticated_interactive = lambda: None
        moss_runner._run_cli = lambda args, **kw: "Current balance: 0.00 compute units" if args == ["usage"] else ""
        moss_runner.check_colab_eligibility(force_refresh=True)

        with patch.object(api, "RUNNER", moss_runner):
            status, body = _asgi_request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "free_tier_handoff_required")
        self.assertEqual(body["active_model_id"], reg.MOSS_COLAB_MODEL_ID)
        self.assertEqual(body["active_variant"], "base")

    def test_ownership_guard_never_terminates_or_mutates_user_owned_session(self):
        cli_calls = []

        def fake_cli(args, input_text=None, **kw):
            cli_calls.append((list(args), input_text))
            if args == ["usage"]:
                return "Subscription tier: SUBSCRIPTION_TIER_PRO\nCompute units: 50"
            if args == ["sessions"]:
                return "perchance-test-session (T4)"
            if input_text and "__OWNER__:" in input_text:
                return "__OWNER__:NONE"
            return ""

        self.runner._run_cli = fake_cli
        with patch.object(api, "RUNNER", self.runner):
            status, body = _asgi_request(
                "POST",
                "/api/switch",
                {"target_model_id": reg.MOSS_COLAB_MODEL_ID},
            )
        self.assertEqual(status, 409)
        self.assertIn("user-owned", body["detail"])
        self.assertFalse(any(a[0] in ("delete", "stop") for a, _ in cli_calls))

        # stop() on shutdown also leaves user_owned sessions running
        self.runner._is_ready = True
        self.runner.session_ownership = "user_owned"
        self.runner.stop()
        self.assertFalse(any(a[0] in ("delete", "stop") for a, _ in cli_calls))

    def test_concurrent_busy_conflict_cancel_and_recovery_from_startup_failure(self):
        # 1. Busy switch returns HTTP 409 immediately
        self.runner._lock.acquire()
        try:
            with patch.object(api, "RUNNER", self.runner):
                status, _ = _asgi_request(
                    "POST",
                    "/api/switch",
                    {"target_model_id": reg.MOSS_COLAB_MODEL_ID},
                )
            self.assertEqual(status, 409)
        finally:
            self.runner._lock.release()

        # 2. Startup failure sets last_error and health -> waiting_for_gpu, then reconnect recovers
        calls = {"n": 0}

        def flaky_cli(args, input_text=None, **kw):
            if args == ["usage"]:
                return "Subscription tier: SUBSCRIPTION_TIER_PRO\nCompute units: 50"
            if args == ["sessions"]:
                calls["n"] += 1
                if calls["n"] == 1:
                    raise RuntimeError("503 Service Unavailable")
                return ""
            if args[:1] == ["new"]:
                return "created"
            if args[:2] == ["exec", "--timeout"] and "-f" in args:
                return "__PEPPER0_COLAB_READY__"
            return ""

        self.runner._run_cli = flaky_cli
        with self.assertRaises(RuntimeError):
            self.runner.start_and_bootstrap()
        with patch.object(api, "RUNNER", self.runner):
            _, h_fail = _asgi_request("GET", "/health")
            self.assertEqual(h_fail["status"], "waiting_for_gpu")

            # Reconnect clears stale error
            status_b, b_res = _asgi_request("POST", "/api/bootstrap")
            self.assertEqual(status_b, 200)
            self.assertEqual(b_res["status"], "ready")
            _, h_ok = _asgi_request("GET", "/health")
            self.assertEqual(h_ok["status"], "ready")
            self.assertIsNone(h_ok["last_error"])

        # 3. Genuine ComfyUI interrupt vs Diffusers client-only cancel & safe job status
        self.runner.active_model_id = reg.MOSS_COLAB_MODEL_ID
        self.runner._is_ready = True
        self.runner._run_cli = lambda args, input_text=None, **kw: "__INT__:True"
        with patch.object(api, "RUNNER", self.runner):
            c_status, c_body = _asgi_request("POST", "/api/cancel")
            self.assertEqual(c_status, 200)
            self.assertTrue(c_body["server_interrupted"])

            self.runner.active_model_id = reg.JANKU_MODEL_ID
            c2_status, c2_body = _asgi_request("POST", "/api/cancel")
            self.assertEqual(c2_status, 200)
            self.assertFalse(c2_body["server_interrupted"])
            self.assertEqual(c2_body["mode"], "client_invalidate_only")

            j_status, j_body = _asgi_request("GET", "/api/jobs/current")
            self.assertEqual(j_status, 200)
            self.assertNotIn("prompt", j_body)


class AssetCacheLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache_root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_miss_warm_corrupt_invalidation_and_shared_reuse(self):
        sft_spec = moss_adapter.CachedAssetSpec(
            filename="moss_sft.safetensors",
            subdir="diffusion_models",
            url="https://example.invalid/moss_sft.safetensors",
            min_bytes=16,
        )
        shared_spec = moss_adapter.CachedAssetSpec(
            filename="qwen_shared.safetensors",
            subdir="text_encoders",
            url="https://example.invalid/qwen_shared.safetensors",
            min_bytes=16,
        )
        base_spec = moss_adapter.CachedAssetSpec(
            filename="moss_base.safetensors",
            subdir="diffusion_models",
            url="https://example.invalid/moss_base.safetensors",
            min_bytes=16,
        )

        downloads = []

        def fake_fetch(_url: str, part_path: Path):
            downloads.append(part_path.name)
            part_path.write_bytes(b"valid-weight-bytes-0123456789")

        # 1. Cache miss
        before = moss_adapter.inspect_asset_cache(self.cache_root, [sft_spec, shared_spec])
        self.assertEqual(before["status"], "miss")

        r1 = moss_adapter.ensure_cached_asset(self.cache_root, sft_spec, fake_fetch, min_free_bytes=0)
        r2 = moss_adapter.ensure_cached_asset(self.cache_root, shared_spec, fake_fetch, min_free_bytes=0)
        self.assertEqual(r1["status"], "downloaded")
        self.assertEqual(r2["status"], "downloaded")

        # 2. Warm reuse (0 additional downloads)
        downloads.clear()
        r_warm = moss_adapter.ensure_cached_asset(self.cache_root, sft_spec, fake_fetch, min_free_bytes=0)
        self.assertEqual(r_warm["status"], "warm")
        self.assertTrue(r_warm["reused"])
        self.assertEqual(downloads, [])

        # 3. Switching SFT -> Base reuses shared text encoder, fetches only Base UNet
        r_shared = moss_adapter.ensure_cached_asset(self.cache_root, shared_spec, fake_fetch, min_free_bytes=0)
        r_base = moss_adapter.ensure_cached_asset(self.cache_root, base_spec, fake_fetch, min_free_bytes=0)
        self.assertTrue(r_shared["reused"])
        self.assertEqual(r_base["status"], "downloaded")

        # 4. Corrupt / truncated file + stale .part detected and healed
        dest = self.cache_root / sft_spec.subdir / sft_spec.filename
        dest.write_bytes(b"corrupt")
        dest.with_suffix(".safetensors.part").write_bytes(b"partial")
        inspected = moss_adapter.inspect_asset_cache(self.cache_root, [sft_spec])
        self.assertEqual(inspected["assets"][0]["status"], "corrupt")
        self.assertTrue(inspected["assets"][0]["has_partial_temp"])

        repaired = moss_adapter.ensure_cached_asset(self.cache_root, sft_spec, fake_fetch, min_free_bytes=0)
        self.assertEqual(repaired["status"], "downloaded")
        self.assertTrue(repaired["corrupt_cleaned"])

        # 5. Invalidation resets to miss and fresh runtime re-downloads cleanly
        pruned = moss_adapter.invalidate_asset_cache(self.cache_root, [sft_spec, shared_spec, base_spec])
        self.assertGreaterEqual(pruned["removed_files"], 3)
        after = moss_adapter.inspect_asset_cache(self.cache_root, [sft_spec, shared_spec])
        self.assertEqual(after["status"], "miss")

    def test_rejects_download_when_free_disk_below_guard(self):
        spec = moss_adapter.CachedAssetSpec(
            filename="huge.safetensors",
            subdir="diffusion_models",
            url="https://example.invalid/huge.safetensors",
            min_bytes=8,
        )
        with patch("moss_colab_adapter.shutil.disk_usage") as mock_du:
            mock_du.return_value = type("Usage", (), {"total": 100, "used": 99, "free": 1024})()
            with self.assertRaises(RuntimeError) as ctx:
                moss_adapter.ensure_cached_asset(self.cache_root, spec, lambda u, p: None, min_free_bytes=10_000_000)
        self.assertIn("Insufficient ephemeral Colab disk space", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
