# MOSS on Colab: staged proof of concept

Status: **historical PoC record**, superseded for future architecture by [MOSS Colab desktop architecture](moss-colab-desktop-architecture.md) and [implementation plan](moss-colab-desktop-implementation-plan.md). The user reports the experimental single-cell notebook generated an image successfully. The current app still supports the manual notebook handoff and separate Hugging Face Space provider; desktop automation is not implemented.

## Evidence and constraints

- The user reports the existing MOSS notebook works manually on a free Colab T4. The user's API Explorer response reports standard T4 `eligible: true`. Neither confirms capacity on demand nor API-driven MOSS inference.
- An API create request was accepted, but the operation returned `DEADLINE_EXCEEDED`. Subsequent GETs of its test runtime ID returned 404 over approximately 80 seconds. The helper did not perform an explicit delete because it never confirmed the runtime existed. No GPU test or image generation was performed through the API.
- A later, separate API test created a standard T4 runtime and a Jupyter kernel (HTTP 201), then deleted the test-owned runtime (HTTP 200; GET 404). The GPU command timed out over WebSocket, so code execution and API image generation remain unverified.
- The source notebook gist contains a setup code cell, an asset-download code cell, a text-to-image cell, and a distinct edit cell. Source inspection did not execute the notebook. Do not reproduce the notebook's original sample prompts.
- Google advertises a headless Colab API, while its FAQ restricts remote control and notebook-UI bypass on free managed runtimes without a positive compute-unit balance. Whether the proposed desktop inference workflow is permitted is unresolved. Obtain explicit clarification before building or testing that workflow on a free managed runtime. See [Colab FAQ](https://research.google.com/colaboratory/faq.html#resource-limits) and [Colab API announcement](https://medium.com/google-colab/the-google-colab-api-and-mcp-endpoint-for-developers-and-agents-65cfef497056).

## Phase 1: single-action manual notebook

Work on a new copy, never overwrite the user's gist or existing notebook. Extract the existing setup, download and text-to-image logic in that order. A single code cell with Colab form fields should initialize the environment, download the selected files, load the selected model and generate one image. Keep the existing low-memory settings, default SFT selection, optional LoRA support and deterministic seed semantics. Use a benign sample prompt and strip outputs, credentials and original sample prompt content. The edit workflow stays in the original notebook until separately migrated and tested.

An experimental copy is at `docs/experiments/moss-one-step-experimental.ipynb`. It concatenates the source gist's three code cells into one Colab code cell and replaces both default prompt fields. The user reports a successful manual SFT 1024×1024 generation and supplied the displayed image and output log. Original-PNG metadata, app import and independent API execution remain unverified. Review the code before running; it installs dependencies and fetches model files from upstream. The original notebook and its edit workflow remain untouched. The source includes shell escapes and live upstream dependencies, so this experimental copy must not be treated as a pinned or independently security-audited release.

The setup cell contains IPython shell escapes, so do not assume its raw source is valid ordinary Python or concatenate it into a `.py` file without adaptation. Inspect the full cells and their dependencies before creating the combined notebook. Run the combined cell from the Colab notebook UI, not via a remote bridge. Display and save one output image; record GPU name, actual seed if available, notebook revision, model variant, settings, elapsed time and whether metadata is embedded. No background service, tunnel, remote UI or public endpoint is part of this phase.

## Phase 2: API lifecycle validation

This is separate from the manual notebook proof of concept. OAuth must authenticate the intended Google account without replacing unrelated credentials. Request only standard T4, use a unique runtime ID plus a UUID request ID, and record ownership locally without tokens. Check account eligibility and expected quota/billing before creation. Never attach to or stop an existing user-owned runtime without permission.

Use a **provisional 10-minute total startup window**, not a claim of guaranteed provisioning. Show elapsed time and an indeterminate waiting state. Preserve the original request ID and parameters and recover the operation using Google's documented idempotent semantics; `DEADLINE_EXCEEDED` is ambiguous, not a confirmed failure. Use bounded backoff, distinguish quota/capacity, auth and cancellation errors, and avoid new allocations while an earlier one may still be pending. At ten minutes say startup has not completed, provide keep-waiting and status recovery; cancellation is only complete after the app verifies the outcome. Reconcile late arrivals and delete only confirmed app-owned runtimes. Validate a harmless GPU identification command, then delete the test runtime and verify its absence. [CreateRuntime reference](https://developers.google.com/colab/api/reference/mcp/tools_list/create_runtime).

## Phase 3: conditional desktop inference design

Proceed only after the free-runtime permission question is resolved in favor of this usage and phase 2 passes. Design a typed local Tauri adapter that controls an app-owned runtime via Google's authenticated API. Separate allocation, bootstrap, readiness, generation, result retrieval and teardown. Reuse the existing manual model handoff and image import logic rather than replacing them. The remote worker must have an allowlisted interface for MOSS setup and generation, with data treated as data, never arbitrary executable code. Prefer authenticated Jupyter facilities over a public inference server. Keep prompts and credentials out of logs, validate model IDs, input size, dimensions and LoRA filenames, and handle errors without exposing runtime proxy tokens.

States: idle → authenticating → allocating → bootstrapping → loading → ready → generating → ready; stopping → stopped, with explicit recoverable error and allocation-unknown states. One runtime and one generation at a time. Return only real output metadata and identify missing or user-confirmed fields. No promise of cancellation, streaming progress or warm starts until tested.

Cache downloaded model artifacts only within the running VM initially; a new or recycled VM must be treated as cold. Drive persistence or other caching requires separate evaluation of transfer time, user consent, storage and service terms. Never claim cache reuse merely because a runtime ID exists. Preserve the original notebook, existing JANKU manual flow, MOSS HF Space integration, images, preferences and credentials.

## Verification and exit criteria

| Stage | Verification | Exit criterion |
| --- | --- | --- |
| Manual copy | One benign prompt on a user-operated T4, original notebook untouched | Image displays, downloads and imports; setup and model settings recorded |
| Lifecycle | Correct account, unique request ID, T4 create, GPU probe and owned-runtime deletion | GPU identified and deletion verified; no other sessions affected |
| MOSS worker | Compare one-shot output and parameters against the manual reference | Image and actual seed retrieved; defaults and error handling confirmed |
| App integration | Mock API state/error tests, import/provenance tests, keyboard and narrow-window UI tests | All tests pass; no regression to manual, JANKU or HF Space paths |
| Portable | Build and smoke test from a path with spaces after actual implementation | One verified portable release; keep old release until replacement passes |

Test unavailable T4, 10-minute timeout, late creation, duplicate retries, user cancellation, expired credentials, VM reset, failed model download, out-of-memory, invalid inputs, interrupted output transfer and app restart. Do not label an API test or image generation successful without observed evidence. Do not remove user runtimes, files or credentials as part of testing.
