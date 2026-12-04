/** Registry schema version. Each profile carries its own content version. */
export const PROMPT_PROFILES_VERSION = 1;

export type PromptProfileKind = 'exact' | 'family' | 'generic';

export interface PromptProfile {
    id: string;
    kind: PromptProfileKind;
    /** Profile content version. Bump only the profile whose guidance or evidence changes. */
    version: number;
    label: string;
    guidance: string;
    source: string;
    /** ISO date the profile facts were last checked against this repository. */
    capturedAt: string;
    evidence: readonly string[];
}

/** Stable keys shared with imageTarget.ts; never rename without bumping the version. */
export const PROFILE_KEYS = {
    generic: 'generic-model-unverified',
    colabPepper0: 'proxy:colab-pepper0',
    colabMoss: 'proxy:colab-moss-image',
    proxyWorker: 'proxy:worker',
    pollinationsImage: 'pollinations:image-adapter',
    freeLlmImage: 'freellm:image-adapter',
    mossImage: 'moss:moss-image-sft',
} as const;

const GENERIC_PROFILE: PromptProfile = {
    id: PROFILE_KEYS.generic,
    kind: 'generic',
    version: 1,
    label: 'Generic model-unverified profile',
    guidance:
        'Model-specific behaviour is unverified for this target. Rewrite the draft as plain, readable descriptive prose that preserves the subject, intent, constraints, quoted text and language. Do not add weighting syntax, trigger words, negative prompts, quality tags or any other special syntax.',
    source: 'Application source and documentation audit',
    capturedAt: '2026-12-03',
    evidence: [
        'docs/ui-redesign-architecture.md: Image-model-aware improvement item 3 (unknown, auto, custom and opaque targets use a labelled generic fallback)',
    ],
};

const PROFILES: readonly PromptProfile[] = [
    {
        id: PROFILE_KEYS.colabPepper0,
        kind: 'exact',
        version: 2,
        label: 'Colab JANKU v5 + Pepper0 notebook (manual, unverified)',
        guidance:
            'This target is the manual JANKU notebook workflow, not a local server. The app prepares copyable values for fields whose names have not been checked against the notebook, including a separate negative prompt and an auto_trigger flag that may control a "pepper0, " trigger. This request supplies only the positive draft, so keep the rewrite positive. No emphasis or weight syntax is documented for this notebook. Describe subject, composition, lighting and rendering style in one readable passage.',
        source: 'Application source audit and manual notebook workflow',
        capturedAt: '2026-12-04',
        evidence: [
            'src/utils/colabRegistry.ts: buildJankuBundle prepares positive_prompt, negative_prompt, lora_strength and auto_trigger for the manual notebook, and marks its field names unverified; the retired bridge adapter no longer exists in this repository',
            'src/stores/modelsStore.ts: MODEL_PRESETS colab-pepper0-janku selects the JANKU browser notebook entry',
        ],
    },
    {
        id: PROFILE_KEYS.colabMoss,
        kind: 'exact',
        version: 1,
        label: 'Colab ComfyUI workflow: MOSS-Image (SFT / Base)',
        guidance:
            'This target is MOSS-Image running on Google Colab via ComfyUI (SFT or Base INT8 ConvRot with Qwen3.5 text encoding). It accepts long natural-language descriptions, lighting and camera details, and a separate negative prompt. When performing an Edit workflow, describe only what to change while keeping unchanged scene elements preserved. Do not add SDXL trigger tokens or weighting parentheses.',
        source: 'Notebook source (revision 7041db27) and application audit',
        capturedAt: '2026-12-04',
        evidence: [
            'MOSS notebook revision 7041db27 (user notebook): the Edit cell fixes the sampler to euler and scheduler to normal; CFG is an unbounded number field and SEED 0 means random',
            'src/utils/colabRegistry.ts: colab-moss-image capability descriptor for T2I and single-image Edit',
        ],
    },
    {
        id: PROFILE_KEYS.proxyWorker,
        kind: 'family',
        version: 1,
        label: 'Community proxy worker (adapter-verified)',
        guidance:
            'This target is the bundled community proxy worker. The app sends one positive prompt string plus a separate negative parameter, and the worker internals are outside this repository, so model-specific syntax is unverified. Write one plain descriptive prompt that keeps the draft subject and constraints, and do not add weight syntax, trigger tokens or quality tags.',
        source: 'Application source audit',
        capturedAt: '2026-12-03',
        evidence: [
            'src/utils/textToImageApi.ts: generateWithBuiltInModel appends prompt and negative_prompt to the worker URL',
            'src/constants/models.ts: built-in proxy model notes (flux via Cloudflare Workers AI, zimage via Pollinations)',
        ],
    },
    {
        id: PROFILE_KEYS.pollinationsImage,
        kind: 'family',
        version: 1,
        label: 'Pollinations image API (adapter-verified)',
        guidance:
            'This target is the Pollinations image API. The adapter sends the positive prompt and, separately, a negative prompt query parameter when one is set, but this request supplies only the positive draft. No weight or emphasis syntax is documented by this app. Write one plain descriptive prompt that keeps the draft subject, composition and style cues without inventing syntax.',
        source: 'Application source audit',
        capturedAt: '2026-12-03',
        evidence: [
            'src-tauri/src/pollinations.rs: generation URL includes prompt and an optional negative_prompt query parameter',
            'src/stores/pollinationsStore.ts: effectiveModelId is customModelId or the selected model id',
        ],
    },
    // FreeLLM catalog IDs are dynamic and adapter-opaque. Keep this at the verified
    // transport-family level unless an exact model and its prompt semantics have
    // primary-source support; the adapter itself cannot verify downstream syntax.
    {
        id: PROFILE_KEYS.freeLlmImage,
        kind: 'family',
        version: 2,
        label: 'FreeLLMAPI image endpoint (adapter-verified)',
        guidance:
            'This target uses the app FreeLLMAPI image adapter, which passes one positive prompt string with size, count, response format and an optional model ID; it does not add a negative prompt or inject trigger or weighting syntax. Any text already present in the draft, including syntax-like text, is still passed as part of that string, and the selected model may interpret it. The exact downstream image model and its prompt syntax are not verified by this adapter profile, so prefer a plain, self-contained descriptive prompt that preserves the draft subject, intent and constraints. Do not mention generation mechanics.',
        source: 'Application source audit',
        capturedAt: '2026-12-03',
        evidence: [
            'src-tauri/src/freellm.rs: image payload holds prompt, n, size, response_format and optional model only',
            'src/stores/generatorStore.ts: generateFreeLlm passes resolved.prompt only, with no negative prompt',
        ],
    },
    {
        id: PROFILE_KEYS.mossImage,
        kind: 'family',
        version: 1,
        label: 'MOSS-Image-SFT Hugging Face Space',
        guidance:
            'This target is the MOSS-Image-SFT Hugging Face Space through the app fixed 9-argument call, which forwards positive and negative prompts, width and height, steps and guidance. This request supplies only the positive draft. No weight syntax or trigger keywords are documented for this Space. Write one readable descriptive prompt that preserves the subject, composition and style of the draft.',
        source: 'Application source audit',
        capturedAt: '2026-12-03',
        evidence: [
            'src-tauri/src/moss.rs: the MOSS Gradio payload data array is prompt, negative, mode, width, height, steps, guidance, seed and batch',
            'src/stores/mossStore.ts: the moss_9arg profile sends prompt, negative, mode, width, height, steps, guidance and batch through moss_generate',
            'src/utils/mossLogic.ts: MOSS_MODEL_ID, MOSS_CANONICAL_MODEL and MOSS_DEFAULT_BASE_URL constants',
        ],
    },
];

const PROFILE_BY_KEY: Readonly<Record<string, PromptProfile>> = Object.freeze(
    Object.fromEntries(PROFILES.map((profile) => [profile.id, profile])),
);

export function genericPromptProfile(): PromptProfile {
    return GENERIC_PROFILE;
}

/** Generic wins whenever the target is unverified, whatever key it carries. */
export function resolvePromptProfile(target: {
    profileKey: string;
    kind: PromptProfileKind;
    isVerified: boolean;
}): PromptProfile {
    if (target.kind === 'generic' || !target.isVerified) return GENERIC_PROFILE;
    return PROFILE_BY_KEY[target.profileKey] ?? GENERIC_PROFILE;
}
