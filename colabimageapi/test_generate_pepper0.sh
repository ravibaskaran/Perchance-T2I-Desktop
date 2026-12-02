#!/usr/bin/env bash
# =============================================================================
# Send test generation request for Pepper0 Diffusers API Server (Port 2504)
# =============================================================================

echo "========================================================================="
echo "   SENDING TEST GENERATION REQUEST FOR PEPPER0 (PORT 2504)"
echo "========================================================================="

curl -X POST "http://127.0.0.1:2504/api/generate" \
  -H "Content-Type: application/json" \
  -d '{"positive_prompt": "1girl, solo, standing in golden hour sunlight, detailed anime illustration", "aspect_ratio": "1024x1024 (1:1)", "steps": 30, "cfg": 5.0, "lora_strength": 0.7, "auto_trigger": true, "seed": 42}'

echo ""
echo "========================================================================="
