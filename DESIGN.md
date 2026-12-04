# UI design: image-first desktop studio

**Status: implemented.** The supplied renders established the direction for a Windows desktop interface: a warm neutral workspace, restrained green accents, clear controls, and images as the focal point. This document resolves inconsistencies between the conceptual renders into one implementable system. Read [the architecture](docs/ui-redesign-architecture.md) and [delivery plan](docs/ui-redesign-plan.md) alongside it.

## Visual references

| Surface | Reference | Design intent |
| --- | --- | --- |
| Create and suggestion review | [Create render](docs/ui-redesign-reference/create.png) | Prompt controls, dominant image stage, previous outputs, optional review panel. |
| Create declutter | [Create declutter concept](docs/ui-redesign-reference/create-declutter-concept-2026-12-03.png) | Compact top bar, conditional panels and closed-by-default disclosures. Concept only: its green "Connected" indicator and "32 ms" are illustrative and were NOT implemented. |
| Settings | [Settings render](docs/ui-redesign-reference/settings.png) | Concise navigation and provider cards with advanced detail progressively disclosed. |
| Scratchpad | [Scratchpad render](docs/ui-redesign-reference/scratchpad.png) | Dedicated editing space for positive and negative context. |
| Library | [Library render](docs/ui-redesign-reference/library.png) | Searchable image grid and contextual inspector. |

The renders are conceptual, not pixel-perfect contracts. Example prompts, model names, counts, connection indicators and GPU details are not claims about available features or current state. Their typography and title bars differ: use the Create/Settings sans-serif direction consistently, and retain the existing native Windows window controls rather than reproducing decorative duplicates. The [Genim inspiration](https://dribbble.com/shots/26727717-Genim-Ai-Image-Generator) informs visual restraint, not a requirement to copy its product or monochrome palette.

Implementation follows the rules below, not the renders' pixel values: one navigation shell and four workspaces, the `--app-*` token themes, the viewport and inner-scroll constraints, and progressive disclosure of advanced controls. Nothing in the images should be read as a screenshot of the shipped app.

## Shared design system

- **Hierarchy:** shell navigation first, task controls second, image/content first within each workspace. Primary action is visually strongest; avoid repeated prominent buttons.
- **Colour:** warm off-white light surfaces, dark readable text, fine neutral dividers, deep green for active selection and primary actions. Provide equivalent dark surfaces and sufficient contrast in both themes. Use semantic `--app-*` variables via `themeStore.ts`; do not hard-code a light-only palette. Exact values are implementation choices, not extracted claims from renders, and native-rendered contrast still needs a visual check in both themes.
- **Type:** Windows-friendly system sans-serif stack, one compact scale, normal line height and readable labels. Avoid the oversized serif in two renders, decorative type and external font dependencies.
- **Controls:** consistent bordered inputs and rounded cards, labelled icons and visible keyboard focus. Show hover, selected, disabled, loading, success and error states. Status uses text plus icon, never colour alone.
- **Motion:** quick functional feedback only, respect reduced-motion preferences. No decorative animation required.
- **Layout:** shell stays within viewport at 1280 × 860 and 1024 × 720; `min-width: 0` and `min-height: 0` on flex/grid children; only bounded inner panes scroll. No hidden inaccessible content or shell-level scrollbar. Maintain usable controls at Windows scaling and larger text, tested rather than assumed.

## Navigation and composition

Use Create, Library, Scratchpad and Settings in one consistent navigation shell. Theme preference remains discoverable as System, Light and Dark. Connection status is shown only when supported by an actual check, with unknown and checking distinct from connected. Do not add fake native title-bar controls or claim an unused provider is connected.

At wide sizes, Create uses a control column, a central stage whose top bar holds the compact scratchpad summary chip and the `Saved prompt` toggle, and, only while reviewing, a suggestion panel. The saved-prompt inspector appears when an image or group is selected or from that toggle; the history panel appears when a group is selected; the session prompt list appears when the current session has prompt groups. They are hidden with `v-show`, not unmounted, because the history panel hosts the app's only confirm dialog and one toast host. At minimum size, the suggestion becomes a bounded overlay or replaceable inspector with an explicit close action; it must not squeeze the stage or hide Generate. Library inspector similarly collapses into an overlay/replaceable pane. Scratchpad and Settings columns may stack or switch panes, with content available through inner scrolling. Test the actual geometry rather than depending on the wider mockup dimensions.

## Create and prompt improvement

1. Select an existing image provider/model (including the manual Colab notebook models `colab-moss-image`, the default, and `colab-pepper0-janku`, unverified) and enter the positive draft. Keep negative prompt, style, reference image, size, seed, count and model-specific controls (e.g. JANKU auto-trigger vs MOSS SFT/Base variant, sampler, scheduler, SLG toggle, L2-validated `.safetensors` LoRA, and the notebook field preparation and image import controls) dynamically scoped per model capability using progressive disclosure. Per-model tuning drafts are preserved across switches.
2. **Improve prompt** explicitly sends the current positive draft plus safe selected image-model context and applicable prompt-profile guidance to the user's configured FreeLLM text service. A compact **AI info** control holds this disclosure: it names the configured host and the authorization header, and lists the transmitted fields (a fixed system instruction, the positive draft, a safe image-target label giving the provider and model family or `unknown`, the prompt-profile guidance, and the model, stream and max_tokens controls). The first Improve click sends nothing and opens that disclosure with a `Continue and improve` action; only that action sends one request. AI info remains discoverable afterward. Scratchpad context, negative draft, style contents, images, history and endpoint URLs are not included in the text payload. Improvement is optional and does not generate an image or change the selected image provider/model. Explain when the model is unknown and generic guidance is used.
3. Show the unchanged original next to an editable suggestion, identifying the image target and profile used. **Use suggestion** replaces only the positive draft; **Keep original** discards the candidate. Neither action starts generation. Cancel, failure, empty response, timeout or closing the panel leaves the draft intact. If the draft or image target/profile changed while the request ran or before acceptance, mark the suggestion stale and require a fresh request.
4. Generate remains the existing explicit action. Its frozen draft and scratchpad follow the existing translation and `draft -> scratchpad -> style -> payload` pipeline. Show provider-reported progress only; otherwise use an indeterminate loading indicator. Keep cancellation where the provider supports it.

The image stage keeps fit-to-container, wheel zoom, drag pan and double-click reset. Preserve save/export, copy, upscale, metadata and selection controls. The prompt list appears only while the current session has prompt groups, and its Library link never replaces history. Present empty, generating, completed, failed and missing-image states; no sample image is presented as user content.

## Scratchpad

Use a dedicated workspace inspired by the reference, but **do not implement the reference's Send to Create literally**: scratchpad content already contributes automatically when enabled. Expose positive and negative text, independent enable controls, positive prepend/append placement, clear actions with appropriate confirmation, and a read-only summary chip in Create that reports the active state and opens the workspace, without toggling or editing content. Switching workspaces does not alter drafts or toggle inclusion. Explain that negative context is appended and that styles wrap the merged prompt. Retain the existing final-prompt preview and source highlighting.

The render's named saved snippets are not established as an existing feature. Do not invent a snippet database or conflate it with the existing saved-image prompt inspector. If desired later, specify it as a separate feature with a data model and migration decision.

## Library

Adapt the existing Browse Images workspace into Library. Keep search, favourites, provider/model/aspect/session filters, sorting, grouping, failed-image visibility, tile sizing, loupe, multiselect and bulk actions, even if secondary controls move behind a labelled Filters or More control. Image cards show a clear selected state and keyboard-operable favourite control. The inspector shows available prompt, provider/model, seed, dimensions, date and status, without fabricating absent metadata. Preserve copy, use as draft, compatible full settings restore, open/export, selection and delete confirmations. Empty library, no matching results, unavailable image and failed generation have distinct recovery states.

## Settings

Provide Connections, Generation, Appearance, Storage and Advanced only where their existing functionality can be mapped. Within Connections, retain Community Proxy, Endpoints & Colab Notebooks, Pollinations, FreeLLM and HF Spaces. Provider cards surface the few actions needed to configure and, where supported, check a connection; endpoint CRUD, profile parameters and model sync/import stay reachable under explicit advanced disclosure. Do not remove working capabilities, endpoint configurations or credentials merely because they are absent from the render. Key fields show status, not secret values; changing/removing a key is deliberate. A check or sync must report its own actual result.

## Implemented versus outstanding

**Implemented and automatically tested:** the single navigation shell and four workspaces kept mounted with `v-show`, light/dark/system tokens, bounded inner scrolling, the sticky Generate dock at `1024x720`, Library filter and inspector overlays, the scratchpad merge and toggle contract, Library search/filters/restore, and the prompt-improvement state machine with its request construction. The Create declutter (compact scratchpad chip plus on-demand panels with `v-show`), the closed-by-default Negative/Style/Advanced disclosures, the persisted FreeLLM prompt-improvement text model with its default, malformed-value and pre-upgrade migration tests, and the AI info first-use gate (no request before `Continue and improve`) are implemented with focused tests. Earlier slices passed `vue-tsc`, `npm test`, `npm run build` and `cargo test` on the author's machine; no gate or native run was recorded for this documentation pass, so the declutter, text-model and disclosure changes remain native-unverified.

**Live-verified once:** FreeLLM text model listing and a single text completion, using the existing Credential Manager key.

**Unverified, so not claimed:** real Windows DPI scaling and enlarged text, live image generation on all four providers, Real-ESRGAN GPU upscaling, portable operation on another machine, real screen-reader behaviour, HTTP-level cancellation of an in-flight improvement request, and a second live check of the exact `stream:false` + `max_tokens:512` payload.

The acceptance criteria below remain the design contract. Before the declutter change, native WebView2 geometry, workspace switching, theme switching and computed contrast were checked over CDP at both required viewport sizes; the decluttered Create has not been re-checked natively, and real DPI scaling, screen-reader behaviour and live providers remain open work, not shipped claims. See [docs/ui-redesign-plan.md](docs/ui-redesign-plan.md) for the release verification record.

## Acceptance

- All four workspaces use the same navigation, type, icon and token system in both themes.
- At both required viewport sizes every action is reachable without shell overflow. Preview interactions remain intact.
- Keyboard navigation, visible focus, labelled controls and error/status announcements work throughout.
- No design example is treated as a real model, status, credential or generated image.
- Improvement is separate from generation and preserves scratchpad semantics and user content.
