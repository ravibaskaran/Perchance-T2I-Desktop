# Persistent Scratchpad: Design Note

**Redesign note:** This document describes the existing scratchpad and its merge contract. The dedicated workspace is implemented (see [DESIGN.md](../DESIGN.md)) and preserves the contract below.

Status: Implemented and automatically tested; native layout verified over CDP at 1280x860 and 1024x720 in light, dark and system themes; packaged restart persistence, DPI scaling, screen reader and cross-machine operation unverified.
Scope of this note: the scratchpad concept, its state schema, merge semantics, cross-provider
behaviour, and snapshot/PNG fidelity. UI details describe the shipped dedicated workspace and
the pipeline contract it depends on.

Evidence levels used below: **implemented** means the code is in the tree, **tested
automatically** means a Vitest test asserts it, and **unverified** means no live or native check
was run. Restart persistence is implemented and covered at the store level, but has not been
re-checked in a packaged build.

## 1. Concept

Perchance's web Scratchpad is a persistent staging box: text you keep reusing ("golden hour,
soft rim light", "watermark, text") without retyping it into every prompt. The desktop fork
upgrades it into persistent, always-available context that:

- persists across app restarts and across Create sessions,
- never mutates the user's prompt draft,
- is merged deterministically at generation time,
- travels with the snapshot and the exported PNG so a restored image can explain itself.

Vocabulary used below:

- **Positive context**: subject/scene/style hints merged into the positive prompt.
- **Negative context**: artefact/quality hints merged into the negative prompt.
- **Placement**: whether the positive context goes before (`prepend`) or after (`append`) the
  user's draft.

## 2. UI placement and zero-scrollbar ergonomics

One source of truth (`scratchpadStore`), one editing surface (the Scratchpad workspace), and a
read-only summary in Create:

1. **Compact Create chip** (`src/components/ScratchpadSummary.vue`), in a top bar above the image
   stage inside `.main-area`:
   - Text is `Scratchpad on (Pos+Neg)` / `Scratchpad off (Off)` (and `Pos` / `Neg` variants),
     built from `scratchpadStore.hasAnyActive` and `activeSummaryLabel`.
   - The chip is read-only and has no toggle. Its `Edit` button calls
     `navigationStore.setWorkspace('scratchpad')`. Neither action mutates scratchpad text,
     enable flags or placement.
   - Active state uses the existing `--app-*` accent tokens; `Off` stays muted.
   - This replaced the former header pill in `App.vue` and the always-visible inline tray that
     used to sit above `ImagePreview`. `ControlPanel.vue` still has no scratchpad trigger.
2. **Dedicated workspace** `ScratchpadWorkspace.vue` (the Scratchpad tab in the shell) is the only
   editing surface. It mounts `ScratchpadPanel.vue` once, with the `embedded` prop, beside a
   resolved final-prompt preview that highlights draft and scratchpad sources separately
   (`.highlight` for draft tokens, `.highlight-scratchpad` for context tokens). Panel and preview
   read the same store, so they cannot diverge. `ScratchpadPanel.vue` is not mounted anywhere
   else in the app; its unit tests mount it directly.
3. **Clear confirmation** stays in the workspace: `ScratchpadPanel.vue` emits
   `clear-requested`, and `ScratchpadWorkspace.vue` asks through the existing confirm flow before
   `clearPositive`, `clearNegative` or `clearAll`. Navigation does not change drafts or enable
   flags.
4. **Retained store fields:** `isOpen`, `toggleOpen()` and `setOpen()` remain so older persisted
   `scratchpad` payloads keep hydrating and rollback stays safe, but no Create surface reads them
   and there is no tray to open. They no longer drive layout.
5. **Unchanged contract:** independent positive/negative enable toggles, positive
   `prepend`/`append` placement, negative always appended, translation before merge, the
   final-prompt preview, the `draft -> scratchpad -> style -> payload` order, and snapshot/restore
   provenance. The Edit Prompt & Preview dialog still highlights draft and scratchpad tokens
   separately.

Design tokens only (`--app-card`, `--app-panel`, `--app-border`, `--app-text-muted`,
`--app-accent*`); no new colours, no new font sizes.

## 3. State schema (`src/stores/scratchpadStore.ts`)

| Key               | Type                        | Default    | Notes |
| ----------------- | --------------------------- | ---------- | ----- |
| `positiveText`    | `string`                    | `""`       | Freeform, newlines allowed. |
| `negativeText`    | `string`                    | `""`       | Freeform, newlines allowed. |
| `positiveEnabled` | `boolean`                   | `true`     | Off = text kept but not merged. |
| `negativeEnabled` | `boolean`                   | `true`     | Off = text kept but not merged. |
| `placement`       | `'prepend' \| 'append'`     | `'append'` | Applies to positive context only. |
| `isOpen`          | `boolean`                   | `false`    | Retained for persisted-data compatibility; no Create UI reads it. |

Getters: `activePositiveText`, `activeNegativeText` (trimmed, empty when disabled),
`hasActivePositive`, `hasActiveNegative`, `hasAnyActive`, `activeSummaryLabel`.

Actions: `toggleOpen()`, `setOpen(val)`, `clearPositive()`, `clearNegative()`, `clearAll()`,
`applyToPrompts(prompt, negative)`, `getEffectivePrompt(draftPrompt)`.

There is no separate `notesText`. A toggle turned off is the staging mode: the text stays on
disk and in the box but is not injected, so `positiveText` / `negativeText` double as scratch
notes. This keeps one field per channel instead of three overlapping ones.

Persistence: `'scratchpad'` is added to `persistedStores` in `persistencePlugin.ts` with **no**
transient keys, so every key above survives a restart. Nothing secret is stored here.

## 4. Deterministic merge order and normalisation

Code locations: `normalizeScratchpadSegment` and `mergePromptSegment` are exported from
`src/stores/scratchpadStore.ts`. `resolvePromptStrings` is in `src/utils/textToImageApi.ts`
(lines 35 to 63). `src/utils/styleResolver.ts` holds only `resolveStyle()`, not the merge or
resolve helpers.

### 4.1 `normalizeScratchpadSegment(raw)`

1. `\r\n`, `\r` and `\n` become `", "`.
2. Runs of whitespace collapse to one space.
3. Every comma run (`", ,"`, `",,"`, `" , "`) collapses to `", "`, so there is never `,,`.
4. Leading and trailing commas/spaces are stripped.

`"  girl,\n\nred  hair ,  smiling  "` becomes `"girl, red hair, smiling"`.
Whitespace-only input becomes `""`.

### 4.2 `mergePromptSegment(draft, scratchpad, enabled, placement = 'append')`

- `context` = normalised scratchpad when `enabled`, else `""`. Trailing commas are stripped.
- `context === ""` -> `draft.trim()` (with trailing comma stripped).
- `draft.trim() === ""` -> `context` (so a scratchpad-only generation is possible).
- `placement === 'prepend'` -> `context + ", " + draft`.
- `placement === 'append'` -> `draft + ", " + context`.

Both sides are comma-stripped before joining, so `", ,"` is impossible.

### 4.3 Negative merge

Negative context is **always appended** after the user's negative draft:
`mergePromptSegment(negative, activeNegativeContext, 'append')`. Appending preserves the user's
own weighting order and keeps behaviour predictable across providers.

### 4.4 Art-style wrapping (`resolvePromptStrings`)

`resolvePromptStrings(config, scratchpad?)` returns
`{ prompt, negative, basePrompt, baseNegative }` (a superset of the old `{ prompt, negative }`,
so existing callers keep compiling).

Order of operations:

1. `basePrompt = mergePromptSegment(config.prompt, scratchpad.positiveText, …)`.
2. `baseNegative = mergePromptSegment(config.negative, scratchpad.negativeText, …)`.
3. The style template runs on `{ ...config, prompt: basePrompt, negative: baseNegative }`.

That last step is the whole point: `{prompt}` and `{negative}` inside built-in and custom style
templates receive subject + scratchpad together. If we templated first and merged afterwards,
styles that wrap or repeat `{prompt}` (e.g. 3D Disney repeats it twice) would drop the context
from one occurrence.

When `scratchpad` is omitted, `resolvePromptStrings` reads `useScratchpadStore()` inside a
`try/catch`; an isolated call without an active Pinia simply gets no context. Generation paths
always pass an explicit frozen snapshot, so mid-flight edits to the box cannot change a batch.

## 5. Cross-provider behaviour

Every provider freezes the scratchpad at the top of `generate()`:

```ts
const scratchpadStore = useScratchpadStore();
const frozenScratchpad = {
    positiveText: scratchpadStore.activePositiveText,
    negativeText: scratchpadStore.activeNegativeText,
    positiveEnabled: scratchpadStore.positiveEnabled,
    negativeEnabled: scratchpadStore.negativeEnabled,
    placement: scratchpadStore.placement,
};
```

| Provider | Merge point | Payload |
| --- | --- | --- |
| `proxy` (Community Proxy, custom endpoints and manual Colab notebooks) | `resolvePromptStrings(perImageConfig, frozenScratchpad)` | merged `prompt` + `negative` via `style.prompt/negative`, then `{prompt}`/`{negative}`/`{negative_prompt}` placeholders in custom templates. Colab notebook models go through the manual handoff: the same merged values are prepared for the notebook's `PROMPT` and `NEGATIVE_PROMPT` fields, with the same merge order. |
| `pollinations` (Pollinations Direct) | `resolvePromptStrings(apiConfig, frozenScratchpad)` | merged `prompt` and `negativePrompt` to `pollinationsStore.runGeneration`. |
| `freellm` (FreeLLMAPI) | `resolvePromptStrings(apiConfig, frozenScratchpad)` | merged `prompt` to `freellmStore.runGeneration`. The API has no negative channel, so the negative context is recorded in the snapshot but not sent; the UI keeps the existing dimmed "Negative (ignored by FreeLLMAPI)" hint. |
| `moss` (HF Spaces / Gradio ZeroGPU) | `resolvePromptStrings(perImageConfig, frozenScratchpad)` | Art styles apply here too (`src/stores/generatorStore.ts`, around lines 1210 to 1214; covered by `src/utils/__tests__/sampleFolder.spec.ts` around lines 640 to 671), so the style template wraps the merged prompt as for the other providers. The merged `prompt` and `negative` go to `mossStore.runGeneration` and the same pair is stored in `snapshot.resolved`. In `draft_3step` / `fast_6step` the server locks guidance and negative, so the merged negative is still passed and recorded for fidelity while the UI keeps dimming the negative field. |

Pre-flight guards use the **effective merged positive prompt**
(`mergePromptSegment(frozenDraft.prompt, …)`), so a user with an empty draft but a non-empty
positive scratchpad can generate. An empty draft with no active context still blocks exactly as
before.

## 6. Vietnamese translation rule (`language === 'vi'`)

Applied identically on `proxy`, `pollinations` and `freellm`:

1. `translateForGeneration` runs the draft prompt, the draft negative, `frozenScratchpad.positiveText`
   and `frozenScratchpad.negativeText` through `translateToEnglish(..., 'vi')` in one
   `Promise.all`. Empty segments are skipped, not sent to the translator.
2. The translated segments replace the frozen snapshot **before** `resolvePromptStrings`, so the
   merge, the style template and the outbound payload are all English.
3. Translation happens **before** merging (not after), because merging Vietnamese and English
   halves would create a string the translator segments unpredictably.
4. Snapshots keep the original Vietnamese text in `requested.prompt` / `requested.scratchpadPositive`
   and the English result in `resolved.prompt`, with `resolved.translatedFromLanguage = 'vi'`.

MOSS does not translate (existing behaviour): MOSS forces `language: 'en'` and the UI already
warns that auto-translation is ignored on HF Spaces.

**Limitation:** the language picker in `ControlPanel.vue` offers 12 options, but
`translateForGeneration()` (`src/stores/generatorStore.ts`, lines 168 to 195) returns the draft
and scratchpad unchanged for every code except `vi`. Only Vietnamese is translated. Chinese,
Spanish, French, German, Japanese, Korean, Russian, Portuguese, Italian and Thai reach the
provider as typed, even though the prompt placeholder says the text will be auto-translated.
English needs no translation. This is existing behaviour, not a regression from the redesign.

## 7. Snapshot and restore fidelity

`GenerationSnapshot.requested` keeps the user's standalone draft:

- `requested.prompt` = `frozenDraft.prompt` (as typed, untranslated)
- `requested.negative` = `frozenDraft.negative`
- `requested.scratchpadPositive?` = active positive context, unmerged
- `requested.scratchpadNegative?` = active negative context, unmerged
- `requested.scratchpadPlacement?` = placement, only when positive context was active

`GenerationSnapshot.resolved` stores the final merged + style-resolved `prompt` / `negative`.

`PromptGroupConfig` carries the same three scratchpad fields (and they participate in
`getConfigHash`), so two batches that differ only by scratchpad context form separate groups.

Consequences for restore:

- "Use as draft" (`applyInspectorPrompt`) and "Restore all settings" (`applyInspectorSettings`)
  write `record.displayPrompt` / `record.negativePrompt` into the draft box. Because those are
  the standalone draft, the scratchpad text is **not** baked into the box, so the next
  generation does not apply it twice.
- The scratchpad store keeps the user's current context, which is what merges next time.

PNG metadata (`buildMetadataEntriesFromSnapshot`) adds, for non-MOSS providers:

- `Perchance_ScratchpadPositive`
- `Perchance_ScratchpadNegative`
- `Perchance_ScratchpadPlacement`
- `Perchance_ResolvedNegative` (only when it differs from `MOSS_Negative`)

`entriesToInspectedRecord` reads them back into `InspectedRecord.scratchpadPositive` /
`scratchpadNegative` / `scratchpadPlacement` / `resolvedNegative`.

MOSS exports intentionally keep the canonical 9-key contract (`MOSS_Prompt` = standalone draft),
so importing a MOSS PNG restores the draft without duplication; the merged MOSS prompt remains
available in the session snapshot.

## 8. Slice plan

1. **Slice 1 (done)**: design note, `scratchpadStore`, `resolvePromptStrings` merge,
   `persistencePlugin`, snapshot + PNG metadata fields, provider pipeline wiring, tests.
2. **Slice 2 (done)**: `ScratchpadPanel.vue`, inspector scratchpad display and the workspace
   wiring. The original header pill and inline Create tray were later replaced by the read-only
   `ScratchpadSummary` chip described in Section 2.
3. **Slice 3 (done for the redesign)**: the dedicated `ScratchpadWorkspace.vue` tab and the
   embedded panel share one store and one merge path; badges and ARIA labels ship. No open/close
   animation is involved because Create no longer has a tray. Phase 3 QA results are in Section 10.

## 9. Open risks

- Style templates that place `{negative}` inside the **positive** template (a few legacy styles
  do) now receive the merged negative there too; this is the intended upgrade but is a visible
  prompt change for those styles.
- Translation quality for a long scratchpad note depends on the free Google endpoint already
  used by `translate.ts`; failures fall back to the original text, which then merges untranslated.
- Scratchpad text is user context, so it is stored in `localStorage` (`scratchpad` key) in clear
  text, same as the prompt draft.

## 10. Phase 3 QA notes

- **Style thumbnails stay clean**: `StylePicker.vue` calls
  `generateImage(config, { preResolved: resolvePromptStrings(config, null) })`, so style previews
  never include the user's positive or negative scratchpad context. Thumbnails are style samples,
  not user generations, and must not change when the scratchpad is edited.
- **Minimum height floor**: at the `1280x860` default window, the Create top bar and any visible
  dock or panel must leave the image stage usable. `src/style.css` keeps
  `.preview-area { min-height: 8rem }` and `HistoryPanel.vue` keeps `.history-panel { min-height: 0 }`
  with a fixed `9.25rem` (`min(22rem, 38vh)` expanded). Showing a panel must not collapse the stage
  or add shell scrollbars. The 2026-12-03 declutter has not been re-checked natively at
  `1280x860` or `1024x720`; the earlier Phase 3 measurements describe the pre-declutter layout.
