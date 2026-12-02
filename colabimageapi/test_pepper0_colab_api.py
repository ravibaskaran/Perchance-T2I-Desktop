import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pepper0_colab_api as api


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
