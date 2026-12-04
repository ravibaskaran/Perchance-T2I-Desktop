/**
 * Allowlisted Google Colab model registry, validated capability schema (v1),
 * L2 .safetensors validation, and Free-Tier notebook handoff helpers.
 */

export const COLAB_REGISTRY_VERSION = 1 as const;

export const COLAB_PEPPER0_MODEL_ID = 'colab-pepper0-janku';
export const COLAB_MOSS_MODEL_ID = 'colab-moss-image';
export const REGISTERED_COLAB_MODEL_IDS = [COLAB_PEPPER0_MODEL_ID, COLAB_MOSS_MODEL_ID] as const;

export const COLAB_BRIDGE_ORIGIN = 'http://127.0.0.1:2504';
export const COLAB_MOSS_DEFAULT_EDIT_LORA = 'moss_image_edit_lora_rank_64_bf16.safetensors';

export const MOSS_COLAB_VARIANTS = ['sft', 'base'] as const;
export type ColabMossVariant = (typeof MOSS_COLAB_VARIANTS)[number];

export const MOSS_COLAB_SAMPLERS = [
    'euler',
    'er_sde',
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

export type ColabExecutionMode = 'free_tier_notebook' | 'eligible_bridge';

export interface ColabCapabilityDescriptor {
    schemaVersion: 1;
    id: string;
    displayName: string;
    adapterId: 'diffusers_pepper0' | 'comfy_moss_image';
    runtimeEngine: 'diffusers' | 'comfyui';
    workflows: ReadonlyArray<'t2i' | 'edit'>;
    supportsCancel: boolean;
    requiresCivitaiToken: boolean;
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
        cfgMin: number;
        cfgMax: number;
        cfgStep: number;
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
        displayName: 'Colab JANKU v5 + Pepper0',
        adapterId: 'diffusers_pepper0',
        runtimeEngine: 'diffusers',
        workflows: ['t2i'],
        supportsCancel: false,
        requiresCivitaiToken: true,
        notebookUrl: 'https://colab.research.google.com/drive/1wUXXZOPtw-FLUF2qX6e_2NqbUWF5Wzw-',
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
        displayName: 'Colab MOSS-Image',
        adapterId: 'comfy_moss_image',
        runtimeEngine: 'comfyui',
        workflows: ['t2i', 'edit'],
        supportsCancel: true,
        requiresCivitaiToken: false,
        notebookUrl: 'https://colab.research.google.com/gist/ravibaskaran/15c2b0bfa1182b11921cc63cdedebc7e/moss-image-with-edit-coinnoin.ipynb',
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
            cfgMin: 1,
            cfgMax: 10,
            cfgStep: 0.5,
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

export function isRegisteredColabModelId(modelId?: string | null): boolean {
    return typeof modelId === 'string' && Object.prototype.hasOwnProperty.call(COLAB_CAPABILITY_REGISTRY, modelId);
}

export function getColabCapability(modelId?: string | null): ColabCapabilityDescriptor | null {
    if (!isRegisteredColabModelId(modelId)) return null;
    return COLAB_CAPABILITY_REGISTRY[modelId!];
}

const SAFE_LORA_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.safetensors$/;

/** Validate L2 MOSS LoRA choice on Colab without allowing URLs, paths, or pickle files. */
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

/** Validate untrusted capability descriptor payloads returned by a bridge. */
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
}

export interface ColabHandoffBundle {
    modelId: string;
    displayName: string;
    notebookUrl: string;
    workflow: 't2i' | 'edit';
    cellTitle: string;
    parametersText: string;
    notes: string[];
}

export function buildColabNotebookHandoff(input: ColabHandoffInput): ColabHandoffBundle {
    const cap = getColabCapability(input.modelId);
    if (!cap) {
        throw new Error(`Unsupported Colab model id: ${input.modelId}`);
    }

    const effectiveSeed = input.seed >= 0 ? Math.trunc(input.seed) : 0;

    if (cap.id === COLAB_PEPPER0_MODEL_ID) {
        const lines = [
            `# Target: ${cap.displayName} (pepper0-prod)`,
            `positive_prompt = ${JSON.stringify(input.prompt)}`,
            `negative_prompt = ${JSON.stringify(input.negativePrompt)}`,
            `width = ${input.width}`,
            `height = ${input.height}`,
            `steps = ${input.steps}`,
            `cfg = ${input.cfg}`,
            `seed = ${effectiveSeed}  # 0 = random`,
            `lora_strength = ${input.loraStrength}`,
            `auto_trigger = ${input.autoTrigger ? 'True' : 'False'}`,
        ];
        return {
            modelId: cap.id,
            displayName: cap.displayName,
            notebookUrl: cap.notebookUrl,
            workflow: 't2i',
            cellTitle: 'pepper0-prod cell parameters',
            parametersText: lines.join('\n'),
            notes: [
                'Run directly inside your browser Colab notebook to stay compliant with Colab Free Tier terms.',
                'Set CIVITAI_API_TOKEN in Colab Secrets (userdata) on your first session.',
                'Download the generated PNG from Colab and use Import Colab PNG in Perchance T2I.',
            ],
        };
    }

    const isEdit = Boolean(input.referenceFileName);
    const loraCheck = normalizeMossLoraFilename(input.loraFilename);
    const loraValue = loraCheck.valid ? loraCheck.normalized : 'None';
    const modelChoiceLabel = input.variant === 'base' ? 'Base (raw)' : 'SFT (instruction-tuned)';

    if (isEdit) {
        const lines = [
            `# Target: ${cap.displayName} (Cell 4. MOSS-Image Edit)`,
            `MODEL_CHOICE = ${JSON.stringify(modelChoiceLabel)}`,
            `EDIT_INSTRUCTION = ${JSON.stringify(input.prompt)}`,
            `NEGATIVE_PROMPT = ${JSON.stringify(input.negativePrompt)}`,
            `# Upload sample file in Colab Cell 4 prompt: ${input.referenceFileName}`,
            `LORA_FILENAME = ${JSON.stringify(loraValue)}`,
            `LORA_STRENGTH = ${input.loraStrength}`,
            `STEPS = ${input.steps}`,
            `CFG = ${input.cfg}`,
            `SEED = ${effectiveSeed}  # 0 = random`,
        ];
        return {
            modelId: cap.id,
            displayName: `${cap.displayName} (${input.variant.toUpperCase()} Edit)`,
            notebookUrl: cap.notebookUrl,
            workflow: 'edit',
            cellTitle: 'Cell 4. MOSS-Image Edit form fields',
            parametersText: lines.join('\n'),
            notes: [
                `Run Cell 1, Cell 2 (${modelChoiceLabel}), and Cell 4 directly inside Google Colab.`,
                `Upload reference image "${input.referenceFileName}" when Cell 4 prompts for upload.`,
                'Core Edit LoRA (moss_image_edit_lora_rank_64_bf16.safetensors) is always active in Cell 4.',
                'Save/download the @CoinNoin_MOSSEdit PNG and import it into Perchance T2I Library.',
            ],
        };
    }

    const lines = [
        `# Target: ${cap.displayName} (Cell 3. MOSS-Image Text-to-Image)`,
        `MODEL_CHOICE = ${JSON.stringify(modelChoiceLabel)}`,
        `PROMPT = ${JSON.stringify(input.prompt)}`,
        `NEGATIVE_PROMPT = ${JSON.stringify(input.negativePrompt)}`,
        `WIDTH = ${input.width}`,
        `HEIGHT = ${input.height}`,
        `LORA_FILENAME = ${JSON.stringify(loraValue)}`,
        `LORA_STRENGTH = ${input.loraStrength}`,
        `STEPS = ${input.steps}`,
        `CFG = ${input.cfg}`,
        `SAMPLER_NAME = ${JSON.stringify(input.samplerName)}`,
        `SCHEDULER = ${JSON.stringify(input.scheduler)}`,
        `SEED = ${effectiveSeed}  # 0 = random`,
        `ENABLE_SLG = ${input.enableSlg ? 'True' : 'False'}`,
    ];
    return {
        modelId: cap.id,
        displayName: `${cap.displayName} (${input.variant.toUpperCase()})`,
        notebookUrl: cap.notebookUrl,
        workflow: 't2i',
        cellTitle: 'Cell 3. MOSS-Image Text-to-Image form fields',
        parametersText: lines.join('\n'),
        notes: [
            `Run Cell 1, Cell 2 (${modelChoiceLabel}), and Cell 3 directly inside Google Colab.`,
            'Download the @CoinNoin_MOSST2I PNG and import it into Perchance T2I Library with full snapshot metadata.',
        ],
    };
}
