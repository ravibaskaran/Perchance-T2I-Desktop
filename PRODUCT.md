# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

The web-based interface runs primarily inside a Windows Tauri desktop application.

## Users

An individual creating, refining and managing generated images on Windows.

## Product Purpose

Help the user compose prompts, generate images with their chosen provider and model, inspect results, and revisit or reuse previous work. The user wants optional FreeLLM-assisted prompt improvement, separate from image generation.

## Operating Context

The desktop app offers Create and image browsing, persistent prompt context, several image providers, local or remote connections, and image export. The user chooses the image-generation provider and model. FreeLLM may improve a prompt but does not determine the image provider.

## Capabilities and Constraints

- Preserve existing image providers, settings, credentials, images, metadata, styles and user preferences.
- Preserve the enabled scratchpad context and prompt merge behavior, including prepend/append placement.
- Fit the desktop shell at 1280 × 860 and a minimum of 1024 × 720, with scrolling limited to inner panes.
- Keep tokens in Windows Credential Manager, never in frontend persistence or logs.
- Describe real connection and progress states only.
- Support light, dark and system theme preferences.

## Evidence on Hand

The user supplied conceptual renders of Create with prompt review, Settings, Scratchpad and Library. The renders are visual guidance, not evidence that their sample models, counts or statuses exist.

## Product Principles

1. Make composing and reviewing prompts straightforward without hiding what is sent.
2. Keep prompt improvement optional and distinct from image generation.
3. Keep generated images central and existing work recoverable.
4. Put connection detail near the task without exposing secrets or inventing status.
5. Preserve existing capabilities while simplifying their presentation.
