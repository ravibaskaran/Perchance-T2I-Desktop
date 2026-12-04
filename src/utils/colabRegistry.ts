/**
 * Colab notebook registry and manual browser-notebook handoff helpers.
 *
 * The manual notebook flow never starts, controls, or calls a Colab runtime. It only
 * prepares copyable values for the real notebook form fields. App-owned runtimes through
 * Google's official Colab API are handled separately by colabApiStore and colab_api.rs.
 */

export const COLAB_REGISTRY_VERSION = 1 as const;

export const COLAB_PEPPER0_MODEL_ID = 'colab-pepper0-janku';
export const COLAB_MOSS_MODEL_ID = 'colab-moss-image';
export const REGISTERED_COLAB_MODEL_IDS = [COLAB_PEPPER0_MODEL_ID, COLAB_MOSS_MODEL_ID] as const;

export type ColabModelId = typeof COLAB_MOSS_MODEL_ID | typeof COLAB_PEPPER0_MODEL_ID;
export type NotebookWorkflow = 'moss_t2i' | 'moss_edit' | 'janku';

export const COLAB_MOSS_DISPLAY_NAME = 'Colab MOSS-Image';
export const COLAB_JANKU_DISPLAY_NAME = 'Colab JANKU v5 + Pepper0';
export const COLAB_MOSS_NOTEBOOK_URL =
    'https://colab.research.google.com/gist/ravibaskaran/15c2b0bfa1182b11921cc63cdedebc7e/moss-image-with-edit-coinnoin.ipynb';
export const COLAB_JANKU_NOTEBOOK_URL =
    'https://colab.research.google.com/drive/1wUXXZOPtw-FLUF2qX6e_2NqbUWF5Wzw-';

export const COLAB_MOSS_DEFAULT_EDIT_LORA = 'moss_image_edit_lora_rank_64_bf16.safetensors';

export const MOSS_COLAB_VARIANTS = ['sft', 'base'] as const;
export type ColabMossVariant = (typeof MOSS_COLAB_VARIANTS)[number];

export const MOSS_COLAB_SAMPLERS = [
    'er_sde',
    'euler',
    'euler_ancestral',
    'dpmpp_2m',
    'dpmpp_sde',
    'dpmpp_2m_sde',
    'uni_pc',
    'res_multistep',
    'lcm',
] as const;
export type ColabMossSampler = (typeof MOSS_COLAB_SAMPLERS)[number];

export const MOSS_COLAB_SCHEDULERS = [
    'simple',
    'normal',
    'karras',
    'exponential',
    'sgm_uniform',
    'ddim_uniform',
    'beta',
] as const;
export type ColabMossScheduler = (typeof MOSS_COLAB_SCHEDULERS)[number];

/** Kept for callers that still describe the two notebook entries. */
export interface ColabCapabilityDescriptor {
    schemaVersion: 1;
    id: string;
    displayName: string;
    adapterId: 'diffusers_pepper0' | 'comfy_moss_image';
    runtimeEngine: 'diffusers' | 'comfyui';
    workflows: ReadonlyArray<'t2i' | 'edit'>;
    notebookUrl: string;
    dimensions: {
        min: number;
        max: number;
        step: number;
        defaultWidth: number;
        defaultHeight: number;
        editDerivesFromInput: boolean;
    };
    referenceImage: {
        supported: boolean;
        maxReferenceImages: number;
    };
    limits: {
        cfgMin: number | null;
        cfgMax: number | null;
        cfgStep: number | null;
        stepsMin: number;
        stepsMax: number;
        loraMin: number;
        loraMax: number;
        loraStep: number;
        countMax: number;
    };
}

export const COLAB_CAPABILITY_REGISTRY: Readonly<Record<string, ColabCapabilityDescriptor>> = Object.freeze({
    [COLAB_PEPPER0_MODEL_ID]: {
        schemaVersion: 1,
        id: COLAB_PEPPER0_MODEL_ID,
        displayName: COLAB_JANKU_DISPLAY_NAME,
        adapterId: 'diffusers_pepper0',
        runtimeEngine: 'diffusers',
        workflows: ['t2i'],
        notebookUrl: COLAB_JANKU_NOTEBOOK_URL,
        dimensions: {
            min: 64,
            max: 2048,
            step: 8,
            defaultWidth: 1024,
            defaultHeight: 1024,
            editDerivesFromInput: false,
        },
        referenceImage: {
            supported: false,
            maxReferenceImages: 0,
        },
        limits: {
            cfgMin: 1,
            cfgMax: 20,
            cfgStep: 0.5,
            stepsMin: 10,
            stepsMax: 50,
            loraMin: 0,
            loraMax: 1.2,
            loraStep: 0.05,
            countMax: 30,
        },
    },
    [COLAB_MOSS_MODEL_ID]: {
        schemaVersion: 1,
        id: COLAB_MOSS_MODEL_ID,
        displayName: COLAB_MOSS_DISPLAY_NAME,
        adapterId: 'comfy_moss_image',
        runtimeEngine: 'comfyui',
        workflows: ['t2i', 'edit'],
        notebookUrl: COLAB_MOSS_NOTEBOOK_URL,
        dimensions: {
            min: 512,
            max: 2048,
            step: 16,
            defaultWidth: 1024,
            defaultHeight: 1024,
            editDerivesFromInput: true,
        },
        referenceImage: {
            supported: true,
            maxReferenceImages: 1,
        },
        limits: {
            cfgMin: null,
            cfgMax: null,
            cfgStep: null,
            stepsMin: 10,
            stepsMax: 50,
            loraMin: 0,
            loraMax: 2.0,
            loraStep: 0.05,
            countMax: 8,
        },
    },
});

export interface ColabModelParams {
    guidanceScale: number;
    steps: number;
    width: number;
    height: number;
    loraStrength: number;
    autoTrigger: boolean;
    mossVariant: ColabMossVariant;
    samplerName: ColabMossSampler;
    scheduler: ColabMossScheduler;
    enableSlg: boolean;
    mossLoraFilename: string;
}

export function getDefaultColabModelParams(modelId: string): ColabModelParams {
    if (modelId === COLAB_MOSS_MODEL_ID) {
        return {
            guidanceScale: 3.0,
            steps: 30,
            width: 1024,
            height: 1024,
            loraStrength: 1.0,
            autoTrigger: false,
            mossVariant: 'sft',
            samplerName: 'euler',
            scheduler: 'simple',
            enableSlg: true,
            mossLoraFilename: 'None',
        };
    }
    return {
        guidanceScale: 5.0,
        steps: 30,
        width: 1024,
        height: 1024,
        loraStrength: 0.7,
        autoTrigger: true,
        mossVariant: 'sft',
        samplerName: 'euler',
        scheduler: 'simple',
        enableSlg: false,
        mossLoraFilename: 'None',
    };
}

export function isColabNotebookModel(modelId: string): modelId is ColabModelId {
    return modelId === COLAB_MOSS_MODEL_ID || modelId === COLAB_PEPPER0_MODEL_ID;
}

/** Kept so existing callers do not need to change in the same slice. */
export function isRegisteredColabModelId(modelId?: string | null): boolean {
    return typeof modelId === 'string' && isColabNotebookModel(modelId);
}

export function getColabCapability(modelId?: string | null): ColabCapabilityDescriptor | null {
    if (typeof modelId !== 'string' || !isColabNotebookModel(modelId)) return null;
    return COLAB_CAPABILITY_REGISTRY[modelId];
}

const SAFE_LORA_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.safetensors$/;

/** Validate an L2 MOSS LoRA choice without allowing URLs, paths, or pickle files. */
export function normalizeMossLoraFilename(raw: string | undefined | null): { valid: boolean; normalized: string; error?: string } {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'none') {
        return { valid: true, normalized: 'None' };
    }
    if (trimmed.toLowerCase() === 'auto') {
        return { valid: true, normalized: COLAB_MOSS_DEFAULT_EDIT_LORA };
    }
    if (trimmed.includes('://') || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
        return {
            valid: false,
            normalized: 'None',
            error: 'Use only a single .safetensors filename stored on Colab (URLs and paths are rejected).',
        };
    }
    if (!SAFE_LORA_FILENAME_RE.test(trimmed)) {
        return {
            valid: false,
            normalized: 'None',
            error: 'MOSS LoRA filename must end with .safetensors (no .pt or .ckpt weights).',
        };
    }
    return { valid: true, normalized: trimmed };
}

/** Validate an allowlisted notebook descriptor payload. */
export function validateColabDescriptor(raw: unknown): ColabCapabilityDescriptor {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Capability descriptor must be an object.');
    }
    const obj = raw as Record<string, unknown>;
    if (obj.schemaVersion !== 1 && obj.schema_version !== 1) {
        throw new Error('Unsupported Colab descriptor schema version.');
    }
    const id = String(obj.id ?? '').trim();
    const expected = getColabCapability(id);
    if (!expected) {
        throw new Error(`Unregistered Colab model id: "${id}"`);
    }
    const adapter = String(obj.adapterId ?? obj.adapter_id ?? '').trim();
    if (adapter !== expected.adapterId) {
        throw new Error(`Unexpected adapter "${adapter}" for "${id}".`);
    }
    return expected;
}

export const COLAB_NOTEBOOK_DEFAULT_MODEL_ID = COLAB_MOSS_MODEL_ID;

export interface NotebookField {
    key: string;
    label: string;
    value: string;
    kind: 'text' | 'number' | 'choice' | 'boolean';
    allowed?: readonly string[];
    min?: number;
    max?: number;
    step?: number;
    warning?: string;
    singleLineValue?: string;
}

export interface ColabHandoffBundle {
    modelId: ColabModelId;
    displayName: string;
    notebookUrl: string;
    workflow: NotebookWorkflow;
    cellTitle: string;
    fields: NotebookField[];
    notes: string[];
    warnings: string[];
    verified: boolean;
    seedMode: 'random' | 'fixed';
    sourceDigest: string;
    preparedAt: string;
    /**
     * Cheap fingerprint of the raw draft and settings the bundle was prepared from.
     * The store adds it; it never includes translated text.
     */
    preparedSignature?: string;
    /** Draft language at preparation time, so a confirmed import does not force 'en'. */
    requestedLanguage?: string;
}

export interface ColabHandoffInput {
    modelId: string;
    prompt: string;
    negativePrompt: string;
    width: number;
    height: number;
    steps: number;
    cfg: number;
    seed: number;
    loraStrength: number;
    autoTrigger: boolean;
    variant: ColabMossVariant;
    samplerName: ColabMossSampler;
    scheduler: ColabMossScheduler;
    enableSlg: boolean;
    loraFilename: string;
    referenceFileName?: string;
    workflow?: 't2i' | 'edit' | NotebookWorkflow;
}

const MOSS_MODEL_CHOICES = ['SFT (instruction-tuned)', 'Base (raw)'] as const;

function toSingleLine(value: string): string {
    return value.replace(/\r\n|\r|\n/g, ', ');
}

function hasLineBreak(value: string): boolean {
    return /\r\n|\r|\n/.test(value);
}

function formatNumber(value: number): string {
    return String(value);
}

function normalizeMossDimension(raw: number, label: string): { value: number; warning?: string } {
    const original = Number.isFinite(raw) ? raw : 1024;
    let next = Math.round(original / 16) * 16;
    if (next < 512) next = 512;
    if (next > 2048) next = 2048;
    const warning =
        next !== original
            ? `${label} ${formatNumber(original)} was adjusted to ${next}: the notebook accepts multiples of 16 from 512 to 2048.`
            : undefined;
    return { value: next, warning };
}

function resolveMossLora(raw: string): { value: string; warning?: string } {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'none') return { value: 'None' };
    if (trimmed.toLowerCase() === 'auto') return { value: 'auto' };
    const check = normalizeMossLoraFilename(trimmed);
    if (!check.valid) {
        return {
            value: 'None',
            warning: `LORA_FILENAME "${trimmed}" is not an L2-safe .safetensors filename and was replaced with "None". ${check.error ?? ''}`.trim(),
        };
    }
    return { value: check.normalized };
}

function resolveMossSeed(raw: number): { value: string; mode: 'random' | 'fixed'; warning?: string } {
    const seed = Number.isFinite(raw) ? Math.trunc(raw) : 0;
    if (seed <= 0) {
        return {
            value: '0',
            mode: 'random',
            warning:
                'SEED 0 means random in this notebook; the app cannot know the effective seed unless the notebook or the file reports it.',
        };
    }
    return { value: String(seed), mode: 'fixed' };
}

function resolveMossSteps(raw: number): { value: number; warning?: string } {
    const steps = Number.isFinite(raw) ? raw : 30;
    const warning =
        steps < 10 || steps > 50
            ? `STEPS ${formatNumber(steps)} is outside the notebook slider range 10 to 50; it was passed through unchanged.`
            : undefined;
    return { value: steps, warning };
}

function resolveMossCfg(raw: number, defaultValue: number): { value: number; warning?: string } {
    if (Number.isFinite(raw)) return { value: raw };
    return {
        value: defaultValue,
        warning: `CFG was not a finite number; the notebook default ${defaultValue} was used.`,
    };
}

function resolveMossVariant(raw: ColabMossVariant, warnings: string[]): ColabMossVariant {
    if (MOSS_COLAB_VARIANTS.includes(raw)) return raw;
    warnings.push(
        `MODEL_CHOICE "${String(raw)}" is not a recognized variant (sft or base); the bundle uses SFT.`
    );
    return 'sft';
}

function resolveMossSampler(raw: ColabMossSampler, warnings: string[]): { value: string; warning?: string } {
    if (MOSS_COLAB_SAMPLERS.includes(raw)) return { value: raw };
    const warning = `SAMPLER_NAME "${String(raw)}" is not in the notebook sampler list; it was passed through unchanged.`;
    warnings.push(warning);
    return { value: String(raw), warning };
}

function resolveMossScheduler(raw: ColabMossScheduler, warnings: string[]): { value: string; warning?: string } {
    if (MOSS_COLAB_SCHEDULERS.includes(raw)) return { value: raw };
    const warning = `SCHEDULER "${String(raw)}" is not in the notebook scheduler list; it was passed through unchanged.`;
    warnings.push(warning);
    return { value: String(raw), warning };
}

function resolveMossLoraStrength(raw: number, warnings: string[]): { value: number; warning?: string } {
    if (Number.isFinite(raw) && raw >= 0 && raw <= 2) return { value: raw };
    if (!Number.isFinite(raw)) {
        const warning = 'LORA_STRENGTH was not a finite number; 1 was used.';
        warnings.push(warning);
        return { value: 1, warning };
    }
    const warning = `LORA_STRENGTH ${formatNumber(raw)} is outside 0 to 2; it was passed through unchanged.`;
    warnings.push(warning);
    return { value: raw, warning };
}

function promptField(key: 'PROMPT' | 'NEGATIVE_PROMPT' | 'EDIT_INSTRUCTION', value: string): NotebookField {
    const singleLineValue = toSingleLine(value);
    const warning = hasLineBreak(value)
        ? `${key} contains line breaks and the notebook form field is single-line; use singleLineValue.`
        : undefined;
    return { key, label: key, value, kind: 'text', singleLineValue, ...(warning ? { warning } : {}) };
}

function makeDigest(modelId: string, workflow: NotebookWorkflow, fields: NotebookField[]): string {
    const raw = JSON.stringify({
        modelId,
        workflow,
        fields: fields.map((field) => [field.key, field.value]),
    });
    let hash = 0x811c9dc5;
    for (let i = 0; i < raw.length; i += 1) {
        hash ^= raw.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function buildMossT2iBundle(input: ColabHandoffInput, warnings: string[]): ColabHandoffBundle {
    const variant = resolveMossVariant(input.variant, warnings);
    const modelChoice = variant === 'base' ? 'Base (raw)' : 'SFT (instruction-tuned)';
    const width = normalizeMossDimension(input.width, 'WIDTH');
    const height = normalizeMossDimension(input.height, 'HEIGHT');
    const steps = resolveMossSteps(input.steps);
    const cfg = resolveMossCfg(input.cfg, 3);
    const lora = resolveMossLora(input.loraFilename);
    const loraStrength = resolveMossLoraStrength(input.loraStrength, warnings);
    const seed = resolveMossSeed(input.seed);
    const sampler = resolveMossSampler(input.samplerName, warnings);
    const scheduler = resolveMossScheduler(input.scheduler, warnings);
    for (const warning of [width.warning, height.warning, steps.warning, cfg.warning, lora.warning, seed.warning]) {
        if (warning) warnings.push(warning);
    }

    const promptValue = promptField('PROMPT', input.prompt);
    const negativeValue = promptField('NEGATIVE_PROMPT', input.negativePrompt);
    for (const warning of [promptValue.warning, negativeValue.warning]) {
        if (warning) warnings.push(warning);
    }

    const fields: NotebookField[] = [
        { key: 'MODEL_CHOICE', label: 'MODEL_CHOICE', value: modelChoice, kind: 'choice', allowed: MOSS_MODEL_CHOICES },
        promptValue,
        negativeValue,
        { key: 'WIDTH', label: 'WIDTH', value: String(width.value), kind: 'number', min: 512, max: 2048, step: 16, ...(width.warning ? { warning: width.warning } : {}) },
        { key: 'HEIGHT', label: 'HEIGHT', value: String(height.value), kind: 'number', min: 512, max: 2048, step: 16, ...(height.warning ? { warning: height.warning } : {}) },
        { key: 'LORA_FILENAME', label: 'LORA_FILENAME', value: lora.value, kind: 'choice', ...(lora.warning ? { warning: lora.warning } : {}) },
        { key: 'LORA_STRENGTH', label: 'LORA_STRENGTH', value: String(loraStrength.value), kind: 'number', min: 0, max: 2, step: 0.05, ...(loraStrength.warning ? { warning: loraStrength.warning } : {}) },
        { key: 'STEPS', label: 'STEPS', value: String(steps.value), kind: 'number', min: 10, max: 50, step: 1, ...(steps.warning ? { warning: steps.warning } : {}) },
        { key: 'CFG', label: 'CFG', value: String(cfg.value), kind: 'number', ...(cfg.warning ? { warning: cfg.warning } : {}) },
        {
            key: 'SAMPLER_NAME',
            label: 'SAMPLER_NAME',
            value: sampler.value,
            kind: 'choice',
            allowed: MOSS_COLAB_SAMPLERS,
            ...(sampler.warning ? { warning: sampler.warning } : {}),
        },
        {
            key: 'SCHEDULER',
            label: 'SCHEDULER',
            value: scheduler.value,
            kind: 'choice',
            allowed: MOSS_COLAB_SCHEDULERS,
            ...(scheduler.warning ? { warning: scheduler.warning } : {}),
        },
        { key: 'SEED', label: 'SEED', value: seed.value, kind: 'number', min: 0, ...(seed.warning ? { warning: seed.warning } : {}) },
        { key: 'ENABLE_SLG', label: 'ENABLE_SLG', value: input.enableSlg ? 'True' : 'False', kind: 'boolean' },
        { key: 'AUTO_DOWNLOAD', label: 'AUTO_DOWNLOAD', value: 'True', kind: 'boolean' },
    ];

    return {
        modelId: COLAB_MOSS_MODEL_ID,
        displayName: COLAB_MOSS_DISPLAY_NAME,
        notebookUrl: COLAB_MOSS_NOTEBOOK_URL,
        workflow: 'moss_t2i',
        cellTitle: '3. MOSS-Image Text-to-Image Generation',
        fields,
        notes: [
            'Open the MOSS-Image notebook in your browser and paste each value into the cell 3 form fields.',
            'Run the notebook manually; the app does not start, control, or generate through Colab.',
            'Download the generated PNG and import it into Perchance T2I.',
        ],
        warnings,
        verified: true,
        seedMode: seed.mode,
        sourceDigest: makeDigest(COLAB_MOSS_MODEL_ID, 'moss_t2i', fields),
        preparedAt: new Date().toISOString(),
    };
}

function buildMossEditBundle(input: ColabHandoffInput, warnings: string[]): ColabHandoffBundle {
    const variant = resolveMossVariant(input.variant, warnings);
    const modelChoice = variant === 'base' ? 'Base (raw)' : 'SFT (instruction-tuned)';
    const steps = resolveMossSteps(input.steps);
    const cfg = resolveMossCfg(input.cfg, 4);
    const lora = resolveMossLora(input.loraFilename);
    const loraStrength = resolveMossLoraStrength(input.loraStrength, warnings);
    const seed = resolveMossSeed(input.seed);
    for (const warning of [steps.warning, cfg.warning, lora.warning, seed.warning]) {
        if (warning) warnings.push(warning);
    }

    const instructionValue = promptField('EDIT_INSTRUCTION', input.prompt);
    const negativeValue = promptField('NEGATIVE_PROMPT', input.negativePrompt);
    for (const warning of [instructionValue.warning, negativeValue.warning]) {
        if (warning) warnings.push(warning);
    }

    const fields: NotebookField[] = [
        { key: 'UPLOAD_SOURCE_IMAGE', label: 'UPLOAD_SOURCE_IMAGE', value: 'True', kind: 'boolean' },
        { key: 'MODEL_CHOICE', label: 'MODEL_CHOICE', value: modelChoice, kind: 'choice', allowed: MOSS_MODEL_CHOICES },
        instructionValue,
        negativeValue,
        { key: 'LORA_FILENAME', label: 'LORA_FILENAME', value: lora.value, kind: 'choice', ...(lora.warning ? { warning: lora.warning } : {}) },
        { key: 'LORA_STRENGTH', label: 'LORA_STRENGTH', value: String(loraStrength.value), kind: 'number', min: 0, max: 2, step: 0.05, ...(loraStrength.warning ? { warning: loraStrength.warning } : {}) },
        { key: 'STEPS', label: 'STEPS', value: String(steps.value), kind: 'number', min: 10, max: 50, step: 1, ...(steps.warning ? { warning: steps.warning } : {}) },
        { key: 'CFG', label: 'CFG', value: String(cfg.value), kind: 'number', ...(cfg.warning ? { warning: cfg.warning } : {}) },
        { key: 'SEED', label: 'SEED', value: seed.value, kind: 'number', min: 0, ...(seed.warning ? { warning: seed.warning } : {}) },
        { key: 'AUTO_DOWNLOAD', label: 'AUTO_DOWNLOAD', value: 'True', kind: 'boolean' },
    ];

    const notes = [
        'Upload the same source image in the notebook cell 4 upload field before running it.',
        'As read from notebook revision 7041db27, the Edit cell fixes the sampler to euler and scheduler to normal, so it has no size, sampler, scheduler, or SLG fields.',
        'The notebook recommends CFG 4.0 for Edit; the app value is passed through unchanged.',
        'Run the notebook manually; the app does not start, control, or generate through Colab.',
        'Download the generated PNG and import it into Perchance T2I.',
    ];
    if (input.referenceFileName) {
        notes.unshift(`Source image filename from the app: "${input.referenceFileName}". Upload the same image in the notebook.`);
    }

    return {
        modelId: COLAB_MOSS_MODEL_ID,
        displayName: COLAB_MOSS_DISPLAY_NAME,
        notebookUrl: COLAB_MOSS_NOTEBOOK_URL,
        workflow: 'moss_edit',
        cellTitle: '4. MOSS-Image Edit',
        fields,
        notes,
        warnings,
        verified: true,
        seedMode: seed.mode,
        sourceDigest: makeDigest(COLAB_MOSS_MODEL_ID, 'moss_edit', fields),
        preparedAt: new Date().toISOString(),
    };
}

function buildJankuBundle(input: ColabHandoffInput, warnings: string[]): ColabHandoffBundle {
    const seed = Number.isFinite(input.seed) && input.seed >= 0 ? Math.trunc(input.seed) : 0;
    const seedMode = seed > 0 ? 'fixed' : 'random';
    const seedWarning =
        seedMode === 'random'
            ? 'If this notebook treats SEED 0 as random, the effective seed is only known from the notebook after a manual run (unverified).'
            : undefined;
    if (seedWarning) {
        warnings.push(seedWarning);
    }

    const blockLines = [
        `# Target: ${COLAB_JANKU_DISPLAY_NAME}`,
        `positive_prompt = ${JSON.stringify(input.prompt)}`,
        `negative_prompt = ${JSON.stringify(input.negativePrompt)}`,
        `width = ${input.width}`,
        `height = ${input.height}`,
        `steps = ${input.steps}`,
        `cfg = ${input.cfg}`,
        `seed = ${seed}  # 0 = random`,
        `lora_strength = ${input.loraStrength}`,
        `auto_trigger = ${input.autoTrigger ? 'True' : 'False'}`,
    ];

    const fields: NotebookField[] = [
        { key: 'positive_prompt', label: 'positive_prompt', value: input.prompt, kind: 'text' },
        { key: 'negative_prompt', label: 'negative_prompt', value: input.negativePrompt, kind: 'text' },
        { key: 'width', label: 'width', value: String(input.width), kind: 'number' },
        { key: 'height', label: 'height', value: String(input.height), kind: 'number' },
        { key: 'steps', label: 'steps', value: String(input.steps), kind: 'number' },
        { key: 'cfg', label: 'cfg', value: String(input.cfg), kind: 'number' },
        { key: 'seed', label: 'seed', value: String(seed), kind: 'number', ...(seedWarning ? { warning: seedWarning } : {}) },
        { key: 'lora_strength', label: 'lora_strength', value: String(input.loraStrength), kind: 'number' },
        { key: 'auto_trigger', label: 'auto_trigger', value: input.autoTrigger ? 'True' : 'False', kind: 'boolean' },
        { key: 'parameters_block', label: 'parameters_block', value: blockLines.join('\n'), kind: 'text' },
    ];

    return {
        modelId: COLAB_PEPPER0_MODEL_ID,
        displayName: COLAB_JANKU_DISPLAY_NAME,
        notebookUrl: COLAB_JANKU_NOTEBOOK_URL,
        workflow: 'janku',
        cellTitle: 'JANKU v5 + Pepper0',
        fields,
        notes: [
            'Open the JANKU notebook in your browser and paste each value into its form fields.',
            'These field names have not been checked against the JANKU notebook.',
            'Run the notebook manually; the app does not start, control, or generate through Colab.',
            'Download the generated PNG and import it into Perchance T2I.',
        ],
        warnings,
        verified: false,
        seedMode,
        sourceDigest: makeDigest(COLAB_PEPPER0_MODEL_ID, 'janku', fields),
        preparedAt: new Date().toISOString(),
    };
}

export function buildColabNotebookHandoff(input: ColabHandoffInput): ColabHandoffBundle {
    if (!isColabNotebookModel(input.modelId)) {
        throw new Error(`Unsupported Colab notebook model id: ${input.modelId}`);
    }
    const warnings: string[] = [];
    if (input.modelId === COLAB_PEPPER0_MODEL_ID) {
        return buildJankuBundle(input, warnings);
    }
    const isEdit =
        input.workflow === 'edit' ||
        input.workflow === 'moss_edit' ||
        (!input.workflow && Boolean(input.referenceFileName));
    return isEdit ? buildMossEditBundle(input, warnings) : buildMossT2iBundle(input, warnings);
}
