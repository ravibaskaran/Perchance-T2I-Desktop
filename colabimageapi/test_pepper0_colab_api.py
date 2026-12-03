import asyncio
import base64
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pepper0_colab_api as api


def _post_json(path, payload):
    """Run an in-process ASGI request without requiring an HTTP client dependency."""
    body = json.dumps(payload).encode("utf-8")
    response_messages = []
    received_request = False

    async def receive():
        nonlocal received_request
        if not received_request:
            received_request = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        response_messages.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "root_path": "",
        "headers": [
            (b"host", b"testserver"),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode("ascii")),
        ],
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 12345),
    }
    asyncio.run(api.app(scope, receive, send))

    status = next(
        message["status"]
        for message in response_messages
        if message["type"] == "http.response.start"
    )
    response_body = b"".join(
        message.get("body", b"")
        for message in response_messages
        if message["type"] == "http.response.body"
    )
    return status, json.loads(response_body)


class FakeRunner:
    def __init__(self, output_dir):
        self.output_dir = Path(output_dir)
        self.calls = []

    def generate_image(self, params):
        self.calls.append(dict(params))
        image_path = self.output_dir / f"image-{len(self.calls)}.png"
        image_path.write_bytes(f"image-{len(self.calls)}".encode("utf-8"))
        seed = 1000 + len(self.calls) if params["seed"] == -1 else params["seed"]
        return {
            "local_path": str(image_path),
            "seed": seed,
        }


class OpenAIImageGenerationsTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.runner = FakeRunner(self.temp_dir.name)

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_default_n_preserves_single_image_response(self):
        with patch.object(api, "RUNNER", self.runner):
            status, response = _post_json("/v1/images/generations", {"prompt": "A cat"})

        self.assertEqual(status, 200)
        self.assertEqual(self.runner.calls[0]["seed"], -1)
        self.assertEqual(response["seed"], 1001)
        self.assertEqual(len(self.runner.calls), 1)
        self.assertEqual(len(response["data"]), 1)
        self.assertEqual(
            response["data"][0]["b64_json"],
            base64.b64encode(b"image-1").decode("utf-8"),
        )

    def test_n_generates_and_returns_each_requested_image(self):
        with patch.object(api, "RUNNER", self.runner):
            status, response = _post_json(
                "/v1/images/generations",
                {"prompt": "A cat", "n": 3, "seed": 17, "response_format": "b64_json"},
            )

        self.assertEqual(status, 200)
        self.assertEqual(len(self.runner.calls), 3)
        self.assertEqual(len(response["data"]), 3)
        self.assertEqual(response["seed"], 17)
        self.assertEqual([image["seed"] for image in response["data"]], [17, 17, 17])
        for index, image in enumerate(response["data"], start=1):
            self.assertEqual(
                base64.b64decode(image["b64_json"]),
                f"image-{index}".encode("utf-8"),
            )
            self.assertEqual(image["revised_prompt"], "A cat")

    def test_zero_is_preserved_as_an_explicit_seed(self):
        with patch.object(api, "RUNNER", self.runner):
            status, response = _post_json(
                "/v1/images/generations",
                {"prompt": "A cat", "seed": 0},
            )

        self.assertEqual(status, 200)
        self.assertEqual(self.runner.calls[0]["seed"], 0)
        self.assertEqual(response["seed"], 0)
        self.assertEqual(response["data"][0]["seed"], 0)

    def test_minus_one_selects_random_seed(self):
        with patch.object(api, "RUNNER", self.runner):
            status, response = _post_json(
                "/v1/images/generations",
                {"prompt": "A cat", "seed": -1},
            )

        self.assertEqual(status, 200)
        self.assertEqual(self.runner.calls[0]["seed"], -1)
        self.assertEqual(response["seed"], 1001)
        self.assertEqual(response["data"][0]["seed"], 1001)

    def test_seed_schemas_default_to_minus_one(self):
        self.assertEqual(api.Pepper0GenerateRequest(prompt="A cat").seed, -1)
        self.assertEqual(api.OpenAIImageCompatRequest(prompt="A cat").seed, -1)

    def test_remote_generation_treats_only_minus_one_as_random(self):
        self.assertIn('seed = int(values.get("seed", -1))', api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn("if seed == -1:", api.REMOTE_BOOTSTRAP_CODE)
        self.assertNotIn("if seed <= 0:", api.REMOTE_BOOTSTRAP_CODE)

    def test_url_response_format_is_rejected_without_running_generation(self):
        with patch.object(api, "RUNNER", self.runner):
            status, response = _post_json(
                "/v1/images/generations",
                {"prompt": "A cat", "response_format": "url"},
            )

        self.assertEqual(status, 422)
        self.assertIn("does not expose generated images", response["detail"])
        self.assertIn("b64_json", response["detail"])
        self.assertEqual(self.runner.calls, [])

    def test_invalid_n_values_are_rejected_at_the_api_boundary(self):
        for invalid_n in (0, 11, True, "2"):
            with self.subTest(n=invalid_n), patch.object(api, "RUNNER", self.runner):
                status, response = _post_json(
                    "/v1/images/generations",
                    {"prompt": "A cat", "n": invalid_n},
                )

                self.assertEqual(status, 422)
                self.assertIn("detail", response)

        self.assertEqual(self.runner.calls, [])


class CliOutputTests(unittest.TestCase):
    def test_removes_ansi_colors_and_preserves_traceback_summary(self):
        output = "\x1b[0;32mTraceback (most recent call last):\x1b[0m\r\nImportError: broken wheel\r\n"

        cleaned = api._clean_cli_output(output)

        self.assertEqual(
            cleaned,
            "Traceback (most recent call last):\nImportError: broken wheel\n",
        )
        self.assertIn("ImportError: broken wheel", cleaned)

    def test_removes_osc_terminal_title_sequences(self):
        self.assertEqual(api._clean_cli_output("before\x1b]0;title\x07after"), "beforeafter")


class BootstrapReadinessTests(unittest.TestCase):
    def test_diffusers_import_probe_precedes_ready_marker(self):
        import_probe = "from diffusers import DiffusionPipeline, EulerAncestralDiscreteScheduler"

        self.assertIn(import_probe, api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn("capture_output=True", api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn("fresh Python process", api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn("Restart the Colab runtime", api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn('"import peft; "', api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn("_required_pkgs = list(dict.fromkeys([", api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn('"diffusers>=0.42.1,<1",', api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn('"transformers>=5,<6",', api.REMOTE_BOOTSTRAP_CODE)
        self.assertIn('"huggingface_hub>=1,<2",', api.REMOTE_BOOTSTRAP_CODE)
        self.assertLess(
            api.REMOTE_BOOTSTRAP_CODE.index("_import_probe = subprocess.run("),
            api.REMOTE_BOOTSTRAP_CODE.index('print("__PEPPER0_COLAB_READY__", flush=True)'),
        )

    def test_runtime_dependencies_keep_diffusers_and_hub_compatible(self):
        self.assertIn(
            '("diffusers", "diffusers", "diffusers>=0.42.1,<1", (0, 42, 1), (1, 0, 0))',
            api.REMOTE_BOOTSTRAP_CODE,
        )
        self.assertIn(
            '("transformers", "transformers", "transformers>=5,<6", (5, 0, 0), (6, 0, 0))',
            api.REMOTE_BOOTSTRAP_CODE,
        )
        self.assertIn(
            '("huggingface_hub", "huggingface_hub", "huggingface_hub>=1,<2", (1, 0, 0), (2, 0, 0))',
            api.REMOTE_BOOTSTRAP_CODE,
        )

    def test_vae_slicing_uses_current_autoencoder_api(self):
        self.assertIn("loaded_pipe.vae.enable_slicing()", api.REMOTE_BOOTSTRAP_CODE)
        self.assertNotIn("loaded_pipe.enable_vae_slicing()", api.REMOTE_BOOTSTRAP_CODE)


if __name__ == "__main__":
    unittest.main()
