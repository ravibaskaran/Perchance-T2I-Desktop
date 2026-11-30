# Private ZeroGPU Flux / SDXL Gradio Space Template

Use this template if you want a **free-on-demand, unfiltered open-weights Flux or SDXL backend** hosted in your own private Hugging Face Space and called from the **HF Spaces** tab in Perchance T2I Desktop.

Why host your own private Space instead of relying on Community Proxy:

1. **Zero external prompt censor**: Models run directly in PyTorch/Diffusers inside your private Space without Cloudflare Workers AI edge filters.
2. **Modern open weights**: Run Flux.1 Schnell (`black-forest-labs/FLUX.1-schnell`) or an unfiltered SDXL / Flux fine-tune without paying per image.
3. **ZeroGPU quota sharing**: Uses the exact same Hugging Face Pro / ZeroGPU account and token stored in Windows Credential Manager (never stored in browser storage).

## 1. Create the Space on Hugging Face

1. Go to `https://huggingface.co/new-space`.
2. Choose **Gradio** SDK and **ZeroGPU (H200/A100)** hardware.
3. Set visibility to **Private**.
4. Add your Hugging Face access token under `Settings -> Variables and secrets` only if downloading a gated model (e.g. `HF_TOKEN`). Open-weights Flux Schnell weights download cleanly without a gated license agreement on `black-forest-labs/FLUX.1-schnell` or community mirrors.

## 2. `requirements.txt`

```txt
diffusers>=0.32.0
transformers>=4.47.0
accelerate>=1.1.0
safetensors>=0.4.5
sentencepiece>=0.2.0
protobuf>=5.28.0
spaces>=0.30.0
gradio>=5.0.0
torch>=2.5.0
```

## 3. `app.py` (Flux Schnell + Gradio API)

This exposes a named `/generate` Gradio endpoint matching `gradio_api/call/generate`, compatible with **Probe API** in `Manage Models -> HF Spaces`.

```python
import random
import spaces
import torch
import gradio as gr
from diffusers import FluxPipeline

MODEL_ID = "black-forest-labs/FLUX.1-schnell"

pipe = FluxPipeline.from_pretrained(MODEL_ID, torch_dtype=torch.bfloat16)
pipe.to("cuda")


@spaces.GPU(duration=60)
def generate(
    prompt: str,
    negative_prompt: str = "",
    seed: int = 0,
    randomize_seed: bool = True,
    width: int = 1024,
    height: int = 1024,
    guidance_scale: float = 0.0,
    num_inference_steps: int = 4,
):
    if randomize_seed or seed < 0:
        seed = random.randint(0, 2147483647)
    generator = torch.Generator(device="cuda").manual_seed(int(seed))

    result = pipe(
        prompt=prompt,
        width=int(width),
        height=int(height),
        guidance_scale=float(guidance_scale),
        num_inference_steps=int(num_inference_steps),
        max_sequence_length=256,
        generator=generator,
    )
    return result.images[0], int(seed)


with gr.Blocks() as demo:
    gr.Markdown("## Private Flux ZeroGPU Studio")
    prompt = gr.Textbox(label="Prompt")
    negative_prompt = gr.Textbox(label="Negative Prompt", value="")
    seed = gr.Number(label="Seed", value=0, precision=0)
    randomize_seed = gr.Checkbox(label="Randomize Seed", value=True)
    width = gr.Slider(512, 1536, value=1024, step=16, label="Width")
    height = gr.Slider(512, 1536, value=1024, step=16, label="Height")
    guidance_scale = gr.Slider(0.0, 10.0, value=0.0, step=0.5, label="Guidance Scale")
    num_inference_steps = gr.Slider(1, 50, value=4, step=1, label="Steps")
    btn = gr.Button("Generate")
    out_img = gr.Image(label="Output", type="pil")
    out_seed = gr.Number(label="Used Seed", precision=0)

    btn.click(
        fn=generate,
        inputs=[
            prompt,
            negative_prompt,
            seed,
            randomize_seed,
            width,
            height,
            guidance_scale,
            num_inference_steps,
        ],
        outputs=[out_img, out_seed],
        api_name="generate",
    )

demo.queue().launch()
```

> **Tip for SDXL fine-tunes:** Replace `FluxPipeline` with `StableDiffusionXLPipeline.from_pretrained(...)` and pass `negative_prompt=negative_prompt`, `guidance_scale=7.0`, and `num_inference_steps=28`.

## 4. Connect in Perchance T2I Desktop

1. Open **Manage Models -> HF Spaces**.
2. Click **New Space** and select **Generic Gradio (Flux / SDXL / Custom)**.
3. Paste your Space direct URL (`https://<your-user>-<your-space>.hf.space`).
4. Click **Probe API** (calls `/gradio_api/info` and auto-detects endpoint & argument order), then click **Save Profile**.
5. Select the **HF Spaces** provider in the left sidebar and generate!
