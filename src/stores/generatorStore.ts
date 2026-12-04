import { defineStore } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import {
    generateImage,
    getEndpointLabel,
    resolvePromptStrings,
} from '../utils/textToImageApi';
import { saveToCache, loadFromCache, deleteFromCache } from '../utils/imageCache';
import {
    useModelsStore,
    isColabLocalUrl,
    COLAB_PEPPER0_MODEL_ID,
    COLAB_MOSS_MODEL_ID,
    LEGACY_COLAB_MODEL_IDS,
} from './modelsStore';
import {
    buildColabNotebookHandoff,
    getDefaultColabModelParams,
    isColabNotebookModel,
    type ColabHandoffBundle,
    type ColabModelParams,
    type ColabMossSampler,
    type ColabMossScheduler,
    type ColabMossVariant,
} from '../utils/colabRegistry';
import { isPngBytes, readEmbeddedPngMetadata } from '../utils/pngMetadata';
import { useMossStore } from './mossStore';
import { usePollinationsStore } from './pollinationsStore';
import { useFreellmStore } from './freellmStore';
import {
    COLAB_API_ENDPOINT_LABEL,
    COLAB_API_MODEL_ID,
    COLAB_API_MODEL_NAME,
    useColabApiStore,
    type ColabActualParams,
} from './colabApiStore';
import {
    mergePromptSegment,
    scratchpadRequestedFields,
    useScratchpadStore,
    type ScratchpadContextInput,
    type ScratchpadPlacement,
} from './scratchpadStore';
import { MOSS_MODEL_ID, MOSS_MODEL_NAME } from '../utils/mossLogic';
import type {
    GenerationSnapshot,
    InspectedRecord,
    MossMode,
    ProviderId,
    SeedSource,
} from '../utils/generationSnapshot';

export interface GeneratorConfig {
    provider: ProviderId;
    prompt: string;
    negative: string;
    artStyle: string;
    model: string;
    guidanceScale: number;
    width: number;
    height: number;
    count: number;
    seed: number;
    useSeed: boolean;
    language: string;
    steps?: number;
    loraStrength?: number;
    autoTrigger?: boolean;
    mossVariant?: ColabMossVariant;
    samplerName?: ColabMossSampler;
    scheduler?: ColabMossScheduler;
    enableSlg?: boolean;
    loraFilename?: string;
    workflowMode?: 't2i' | 'edit';
}

export interface GeneratedImage {
    id: string;
    seed: number;
    seedSource?: SeedSource;
    path: string; // Transient Object URL
    createdAt: Date;
    status: 'pending' | 'completed' | 'failed';
    likes: number;
    errorMessage?: string;
    format?: 'png' | 'webp' | 'jpg';
    snapshot?: GenerationSnapshot;
}

export type ImportProvenance = 'embedded' | 'user_confirmed' | 'unknown';

export interface ExternalImageInput {
    name: string;
    mimeType: string;
    base64: string;
}

export interface ImportExternalOptions {
    handoff: ColabHandoffBundle | null;
    confirmHandoff: boolean;
    seed: number | null;
}

export interface PromptGroupConfig extends Omit<GeneratorConfig, 'count' | 'seed' | 'useSeed'> {
    mode?: MossMode;
    steps?: number;
    scratchpadPositive?: string;
    scratchpadNegative?: string;
    scratchpadPlacement?: ScratchpadPlacement;
}

/** Scratchpad state frozen at generate() start; all fields resolved. */
type FrozenScratchpad = Required<ScratchpadContextInput>;

export interface SampleFolderFileEntry {
    path: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    base64?: string;
}

export type SampleFeedMode = 'round-robin' | 'multi-ref';

export interface ModelSampleImageCapability {
    supported: boolean;
    maxReferenceImages: number;
    provider: 'proxy' | 'pollinations' | null;
    modelId: string;
}

/** Sample folder state frozen at generate() start. */
type FrozenSampleFeed = {
    folderPath: string;
    files: SampleFolderFileEntry[];
    mode: SampleFeedMode;
};

/** Draft, scratchpad and sample feed frozen once for a notebook handoff. */
type FrozenColabContext = {
    config: GeneratorConfig;
    scratchpad: FrozenScratchpad;
    sampleFiles: SampleFolderFileEntry[];
};

/** Which provider path (if any) can consume reference images for this config. */
export function getModelSampleImageCapability(
    config: Pick<GeneratorConfig, 'provider' | 'model'>,
    _modelsStore?: ReturnType<typeof useModelsStore>,
    pollinationsStore?: ReturnType<typeof usePollinationsStore>
): ModelSampleImageCapability {
    const unsupported: ModelSampleImageCapability = {
        supported: false,
        maxReferenceImages: 0,
        provider: null,
        modelId: config.model,
    };

    const provider = config.provider || 'proxy';
    if (provider === 'proxy' && config.model === COLAB_MOSS_MODEL_ID) {
        return {
            supported: true,
            maxReferenceImages: 1,
            provider: 'proxy',
            modelId: COLAB_MOSS_MODEL_ID,
        };
    }
    if (provider === 'pollinations') {
        if (!pollinationsStore?.supportsImageInput) return unsupported;
        return {
            supported: true,
            maxReferenceImages: pollinationsStore.maxReferenceImages,
            provider: 'pollinations',
            modelId: pollinationsStore.effectiveModelId,
        };
    }
    return unsupported;
}

/**
 * Pick the reference images for one batch item. Round-robin feeds one file per image;
 * multi-ref packs up to maxReferenceImages per image and slides the window across batches.
 */
export function selectSampleFilesForBatchItem<T>(
    files: T[],
    batchIndex: number,
    maxReferenceImages: number,
    mode: SampleFeedMode
): T[] {
    if (!files.length || maxReferenceImages <= 0) return [];
    const total = files.length;
    if (maxReferenceImages === 1 || mode === 'round-robin') {
        return [files[((batchIndex % total) + total) % total]];
    }
    const cap = Math.min(total, maxReferenceImages);
    const start = (((batchIndex * cap) % total) + total) % total;
    return Array.from({ length: cap }, (_, offset) => files[(start + offset) % total]);
}

async function resolveSampleBase64(entry: SampleFolderFileEntry): Promise<string> {
    const cached = entry.base64?.trim();
    if (cached) return cached;
    return await invoke<string>('read_local_file_base64', { path: entry.path });
}

function freezeSampleFeed(source: {
    sampleFolderPath: string;
    sampleFolderFiles: SampleFolderFileEntry[];
    sampleFeedMode: SampleFeedMode;
}): FrozenSampleFeed {
    return {
        folderPath: source.sampleFolderPath,
        files: [...source.sampleFolderFiles],
        mode: source.sampleFeedMode,
    };
}

function freezeScratchpad(): FrozenScratchpad {
    const scratchpadStore = useScratchpadStore();
    return {
        positiveText: scratchpadStore.activePositiveText,
        negativeText: scratchpadStore.activeNegativeText,
        positiveEnabled: scratchpadStore.positiveEnabled,
        negativeEnabled: scratchpadStore.negativeEnabled,
        placement: scratchpadStore.placement,
    };
}

/**
 * Cheap fingerprint of everything a notebook bundle was prepared from, using the
 * raw untranslated draft. It never calls translation, so a stale check cannot
 * fire a translation request per keystroke.
 */
function colabHandoffSignature(context: FrozenColabContext): string {
    const config = context.config;
    const hasRef = config.model === COLAB_MOSS_MODEL_ID && context.sampleFiles.length > 0;
    return JSON.stringify({
        modelId: config.model,
        prompt: config.prompt,
        negative: config.negative,
        artStyle: config.artStyle,
        language: config.language,
        guidanceScale: config.guidanceScale,
        width: config.width,
        height: config.height,
        steps: config.steps ?? null,
        loraStrength: config.loraStrength ?? null,
        autoTrigger: config.autoTrigger ?? null,
        mossVariant: config.mossVariant ?? null,
        samplerName: config.samplerName ?? null,
        scheduler: config.scheduler ?? null,
        enableSlg: config.enableSlg ?? null,
        loraFilename: config.loraFilename ?? null,
        workflowMode: config.workflowMode ?? null,
        useSeed: config.useSeed,
        seed: config.seed,
        workflow: hasRef ? 'edit' : config.model === COLAB_MOSS_MODEL_ID ? 't2i' : 'janku',
        referenceFileName: hasRef ? context.sampleFiles[0].fileName : null,
        sampleFileCount: context.sampleFiles.length,
        scratchpad: {
            positiveText: context.scratchpad.positiveText,
            negativeText: context.scratchpad.negativeText,
            positiveEnabled: context.scratchpad.positiveEnabled,
            negativeEnabled: context.scratchpad.negativeEnabled,
            placement: context.scratchpad.placement,
        },
    });
}

/**
 * Translate the prompt draft and the scratchpad segments together so a Vietnamese
 * scratchpad note is not lost (or sent untranslated) when the draft is translated.
 */
async function translateForGeneration(
    frozenDraft: GeneratorConfig,
    frozenScratchpad: FrozenScratchpad
): Promise<{
    prompt: string;
    negative: string;
    scratchpad: FrozenScratchpad;
    translatedFromLanguage?: string;
}> {
    if (frozenDraft.language !== 'vi') {
        return { prompt: frozenDraft.prompt, negative: frozenDraft.negative, scratchpad: frozenScratchpad };
    }

    const { translateToEnglish } = await import('../utils/translate');
    const [prompt, negative, positiveText, negativeText] = await Promise.all([
        translateToEnglish(frozenDraft.prompt, 'vi'),
        frozenDraft.negative ? translateToEnglish(frozenDraft.negative, 'vi') : Promise.resolve(frozenDraft.negative),
        frozenScratchpad.positiveText ? translateToEnglish(frozenScratchpad.positiveText, 'vi') : Promise.resolve(''),
        frozenScratchpad.negativeText ? translateToEnglish(frozenScratchpad.negativeText, 'vi') : Promise.resolve(''),
    ]);

    return {
        prompt,
        negative,
        scratchpad: { ...frozenScratchpad, positiveText, negativeText },
        translatedFromLanguage: 'vi',
    };
}

export interface PromptGroup {
    id: string;
    sessionId?: string;
    config: PromptGroupConfig; // Config without per-image fields
    images: GeneratedImage[];
    createdAt: Date;
}

interface ActiveGenerationRun {
    provider: ProviderId;
    group?: PromptGroup;
    cancelled: boolean;
}

// Keep run ownership out of Pinia state so it is never persisted or restored.
const activeGenerationRuns = new WeakMap<object, ActiveGenerationRun>();

function isActiveGenerationRun(store: object, run: ActiveGenerationRun): boolean {
    return !run.cancelled && activeGenerationRuns.get(store) === run;
}

// Create a hash key from config (excluding seed, count, useSeed)
function getConfigHash(config: Partial<PromptGroupConfig>): string {
    const provider = config.provider || 'proxy';
    const {
        prompt = '',
        negative = '',
        artStyle = '',
        model = '',
        guidanceScale = 7,
        width = 1024,
        height = 1024,
        language = 'en',
        mode,
        steps,
        loraStrength,
        autoTrigger,
        scratchpadPositive,
        scratchpadNegative,
        scratchpadPlacement,
    } = config;
    return JSON.stringify({
        provider,
        prompt,
        negative,
        artStyle,
        model,
        guidanceScale,
        width,
        height,
        language,
        mode: provider === 'moss' ? mode : undefined,
        steps: provider === 'moss' || provider === 'proxy' ? steps : undefined,
        loraStrength: provider === 'proxy' ? loraStrength : undefined,
        autoTrigger: provider === 'proxy' ? autoTrigger : undefined,
        ...(provider === 'colab'
            ? {
                  colabVariant: config.mossVariant,
                  colabSteps: steps,
                  samplerName: config.samplerName,
                  scheduler: config.scheduler,
                  enableSlg: config.enableSlg,
              }
            : {}),
        ...(provider === 'proxy' && config.model === COLAB_MOSS_MODEL_ID
            ? {
                  colabVariant: (config as PromptGroupConfig & { mossVariant?: ColabMossVariant }).mossVariant,
                  samplerName: (config as PromptGroupConfig & { samplerName?: string }).samplerName,
                  scheduler: (config as PromptGroupConfig & { scheduler?: string }).scheduler,
                  enableSlg: (config as PromptGroupConfig & { enableSlg?: boolean }).enableSlg,
                  loraFilename: (config as PromptGroupConfig & { loraFilename?: string }).loraFilename,
                  workflowMode: (config as PromptGroupConfig & { workflowMode?: 't2i' | 'edit' }).workflowMode,
              }
            : {}),
        scratchpadPositive,
        scratchpadNegative,
        scratchpadPlacement,
    });
}

function decodeBase64Bytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/**
 * Only a fully reported result carries worker truth into the snapshot; a partial
 * report is omitted instead of being filled with the requested settings.
 */
function reportedColabActual(
    actual: ColabActualParams | null | undefined
): GenerationSnapshot['actual'] | null {
    if (!actual) return null;
    const { seed, steps, cfg, samplerName, scheduler, width, height, variant, enableSlg } = actual;
    if (steps === null || cfg === null || samplerName === null || scheduler === null) return null;
    if (width === null || height === null || variant === null || enableSlg === null) return null;
    return { seed, steps, cfg, samplerName, scheduler, width, height, variant, enableSlg };
}

function normalizeExternalImage(entry: ExternalImageInput): { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; bytes: Uint8Array } {
    const mimeType = (entry.mimeType || 'image/png').split(';', 1)[0].trim().toLowerCase();
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/webp') {
        throw new Error('Only PNG, JPEG and WebP images can be imported.');
    }
    const bytes = decodeBase64Bytes(entry.base64);
    const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp =
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    const signatureMatches =
        (mimeType === 'image/png' && isPngBytes(bytes)) ||
        (mimeType === 'image/jpeg' && isJpeg) ||
        (mimeType === 'image/webp' && isWebp);
    if (!signatureMatches) {
        throw new Error(`The file "${entry.name}" does not match its declared image type.`);
    }
    return { mimeType, bytes };
}

interface SnapshotImportResult {
    snapshot: GenerationSnapshot;
    seed: number;
    seedSource: SeedSource;
}

function buildUnknownSnapshot(targetModelId: string, targetModelName: string): SnapshotImportResult {
    return {
        snapshot: {
            version: 1,
            provider: 'proxy',
            modelId: targetModelId,
            modelName: targetModelName,
            endpointLabel: 'Colab Notebook (Browser)',
            provenance: 'unknown',
            metadataNote: 'No usable embedded metadata and the handoff was not confirmed; requested values are unknown.',
            requested: {
                prompt: '',
                negative: '',
                language: 'en',
                guidanceScale: 0,
                width: 0,
                height: 0,
                useSeed: false,
                requestedSeed: -1,
                count: 1,
            },
            resolved: {
                prompt: '',
                negative: '',
                effectiveGuidanceScale: 0,
            },
            capturedAt: new Date().toISOString(),
        },
        seed: -1,
        seedSource: 'unknown',
    };
}

function buildEmbeddedSnapshot(
    meta: ReturnType<typeof readEmbeddedPngMetadata>,
    targetModelId: string,
    targetModelName: string
): SnapshotImportResult {
    if (!meta) return buildUnknownSnapshot(targetModelId, targetModelName);

    if (meta.record) {
        const rec = meta.record;
        const provider: ProviderId = rec.provider === 'moss' || rec.provider === 'pollinations' || rec.provider === 'freellm' || rec.provider === 'colab'
            ? rec.provider
            : 'proxy';
        // Prefer the file's own identity; only a file with no model id falls back to the current target.
        const modelId = rec.modelId || (provider === 'proxy' ? targetModelId : '');
        const modelName = rec.modelName || (modelId === targetModelId ? targetModelName : 'Unknown Model');
        const endpointLabel = rec.endpointLabel ?? (provider === 'colab'
            ? COLAB_API_ENDPOINT_LABEL
            : provider === 'moss'
              ? ''
              : 'Colab Notebook (Browser)');
        const seed = typeof rec.seed === 'number' && rec.seed >= 0 ? Math.trunc(rec.seed) : -1;
        return {
            snapshot: {
                version: 1,
                provider,
                modelId,
                modelName,
                endpointLabel,
                provenance: 'embedded',
                metadataNote: 'Read from the Perchance/MOSS text chunks embedded in the PNG.',
                requested: {
                    prompt: rec.displayPrompt,
                    negative: rec.negativePrompt,
                    ...(rec.artStyle ? { artStyle: rec.artStyle } : {}),
                    language: rec.language ?? 'en',
                    guidanceScale: typeof rec.guidanceScale === 'number' ? rec.guidanceScale : 0,
                    width: typeof rec.width === 'number' ? rec.width : 0,
                    height: typeof rec.height === 'number' ? rec.height : 0,
                    useSeed: seed >= 0,
                    requestedSeed: seed,
                    count: 1,
                    ...(typeof rec.steps === 'number' ? { steps: rec.steps } : {}),
                    ...(typeof rec.loraStrength === 'number' ? { loraStrength: rec.loraStrength } : {}),
                    ...(typeof rec.autoTrigger === 'boolean' ? { autoTrigger: rec.autoTrigger } : {}),
                    ...(rec.colabVariant ? { colabVariant: rec.colabVariant } : {}),
                    ...(rec.samplerName ? { samplerName: rec.samplerName } : {}),
                    ...(rec.scheduler ? { scheduler: rec.scheduler } : {}),
                    ...(typeof rec.enableSlg === 'boolean' ? { enableSlg: rec.enableSlg } : {}),
                    ...(rec.loraFilename ? { loraFilename: rec.loraFilename } : {}),
                    ...(rec.workflowMode ? { workflowMode: rec.workflowMode } : {}),
                },
                resolved: {
                    prompt: rec.resolvedPrompt ?? rec.displayPrompt,
                    negative: rec.resolvedNegative ?? rec.negativePrompt,
                    effectiveGuidanceScale: typeof rec.guidanceScale === 'number' ? rec.guidanceScale : 0,
                    ...(typeof rec.steps === 'number' ? { effectiveSteps: rec.steps } : {}),
                },
                capturedAt: rec.createdAt || new Date().toISOString(),
            },
            seed,
            seedSource: 'embedded',
        };
    }

    const comfy = meta.comfy;
    if (!comfy) return buildUnknownSnapshot(targetModelId, targetModelName);
    const seed = typeof comfy.seed === 'number' && comfy.seed >= 0 ? Math.trunc(comfy.seed) : -1;
    return {
        snapshot: {
            version: 1,
            provider: 'proxy',
            modelId: targetModelId,
            modelName: comfy.unetName || targetModelName,
            endpointLabel: 'Colab Notebook (Browser)',
            provenance: 'embedded',
            metadataNote: 'Read from the ComfyUI prompt graph embedded in the PNG.',
            requested: {
                prompt: '',
                negative: '',
                language: 'en',
                guidanceScale: typeof comfy.cfg === 'number' ? comfy.cfg : 0,
                width: typeof comfy.width === 'number' ? comfy.width : 0,
                height: typeof comfy.height === 'number' ? comfy.height : 0,
                useSeed: seed >= 0,
                requestedSeed: seed,
                count: 1,
                ...(typeof comfy.steps === 'number' ? { steps: comfy.steps } : {}),
                ...(comfy.samplerName ? { samplerName: comfy.samplerName } : {}),
                ...(comfy.scheduler ? { scheduler: comfy.scheduler } : {}),
                ...(comfy.loraName ? { loraFilename: comfy.loraName } : {}),
            },
            resolved: {
                prompt: '',
                negative: '',
                effectiveGuidanceScale: typeof comfy.cfg === 'number' ? comfy.cfg : 0,
                ...(typeof comfy.steps === 'number' ? { effectiveSteps: comfy.steps } : {}),
            },
            capturedAt: new Date().toISOString(),
        },
        seed,
        seedSource: 'embedded',
    };
}

function buildConfirmedSnapshot(
    bundle: ColabHandoffBundle,
    typedSeed: number | null,
    targetModelId: string,
    targetModelName: string
): SnapshotImportResult {
    const fields = new Map(bundle.fields.map((field) => [field.key, field.value]));
    const read = (...keys: string[]): string | undefined => {
        for (const key of keys) {
            const value = fields.get(key);
            if (value !== undefined) return value;
        }
        return undefined;
    };
    const readNumber = (...keys: string[]): number | undefined => {
        const raw = read(...keys);
        if (raw === undefined || raw.trim() === '') return undefined;
        const value = Number(raw);
        return Number.isFinite(value) ? value : undefined;
    };
    const readBoolean = (...keys: string[]): boolean | undefined => {
        const raw = read(...keys);
        if (raw === undefined) return undefined;
        if (raw === 'True' || raw === 'true') return true;
        if (raw === 'False' || raw === 'false') return false;
        return undefined;
    };

    const prompt = read('PROMPT', 'EDIT_INSTRUCTION', 'positive_prompt') ?? '';
    const negative = read('NEGATIVE_PROMPT', 'negative_prompt') ?? '';
    const steps = readNumber('STEPS', 'steps');
    const cfg = readNumber('CFG', 'cfg');
    const width = readNumber('WIDTH', 'width');
    const height = readNumber('HEIGHT', 'height');
    const loraStrength = readNumber('LORA_STRENGTH', 'lora_strength');
    const loraFilename = read('LORA_FILENAME', 'lora_name');
    const samplerName = read('SAMPLER_NAME', 'sampler_name');
    const scheduler = read('SCHEDULER', 'scheduler');
    const enableSlg = readBoolean('ENABLE_SLG');
    // AUTO_DOWNLOAD is a MOSS bundle field and is always True; only JANKU carries auto_trigger.
    const autoTrigger =
        bundle.modelId === COLAB_PEPPER0_MODEL_ID ? readBoolean('auto_trigger') : undefined;
    const modelChoice = read('MODEL_CHOICE');
    const bundleSeed = readNumber('SEED', 'seed');
    const fixedBundleSeed = bundleSeed !== undefined && bundleSeed > 0 ? Math.trunc(bundleSeed) : undefined;
    const fixedTypedSeed =
        typedSeed !== null && Number.isFinite(typedSeed) && typedSeed > 0 ? Math.trunc(typedSeed) : undefined;
    const seed = fixedTypedSeed ?? fixedBundleSeed;
    const seedSource: SeedSource = seed !== undefined ? 'user_confirmed' : 'unknown';
    const workflowMode = bundle.workflow === 'moss_edit' ? 'edit' : bundle.workflow === 'moss_t2i' ? 't2i' : undefined;

    return {
        snapshot: {
            version: 1,
            provider: 'proxy',
            modelId: targetModelId,
            modelName: targetModelName,
            endpointLabel: 'Colab Notebook (Browser)',
            provenance: 'user_confirmed',
            metadataNote: 'Requested values were confirmed from the prepared notebook handoff.',
            requested: {
                prompt,
                negative,
                // The bundle knows the draft language; an older bundle has none, so do not invent 'en'.
                language: bundle.requestedLanguage ?? '',
                guidanceScale: cfg ?? 0,
                width: width ?? 0,
                height: height ?? 0,
                useSeed: seed !== undefined,
                requestedSeed: seed ?? -1,
                count: 1,
                ...(steps !== undefined ? { steps } : {}),
                ...(loraStrength !== undefined ? { loraStrength } : {}),
                ...(autoTrigger !== undefined ? { autoTrigger } : {}),
                ...(modelChoice ? { colabVariant: modelChoice.includes('Base') ? 'base' : 'sft' } : {}),
                ...(samplerName ? { samplerName } : {}),
                ...(scheduler ? { scheduler } : {}),
                ...(enableSlg !== undefined ? { enableSlg } : {}),
                ...(loraFilename ? { loraFilename } : {}),
                ...(workflowMode ? { workflowMode } : {}),
            },
            resolved: {
                prompt,
                negative,
                effectiveGuidanceScale: cfg ?? 0,
                ...(steps !== undefined ? { effectiveSteps: steps } : {}),
            },
            capturedAt: new Date().toISOString(),
        },
        seed: seed ?? -1,
        seedSource,
    };
}

function buildImportedGroupConfig(snapshot: GenerationSnapshot, targetModelId: string): PromptGroupConfig {
    const model = snapshot.modelId || (snapshot.provider === 'moss' ? MOSS_MODEL_ID : targetModelId);
    return {
        provider: snapshot.provider,
        prompt: snapshot.requested.prompt,
        negative: snapshot.requested.negative,
        artStyle: snapshot.requested.artStyle ?? '',
        model,
        guidanceScale: snapshot.requested.guidanceScale,
        width: snapshot.requested.width,
        height: snapshot.requested.height,
        language: snapshot.requested.language,
        ...(snapshot.requested.steps !== undefined ? { steps: snapshot.requested.steps } : {}),
        ...(snapshot.requested.loraStrength !== undefined ? { loraStrength: snapshot.requested.loraStrength } : {}),
        ...(snapshot.requested.autoTrigger !== undefined ? { autoTrigger: snapshot.requested.autoTrigger } : {}),
        ...(snapshot.requested.colabVariant ? { mossVariant: snapshot.requested.colabVariant } : {}),
        ...(snapshot.requested.samplerName ? { samplerName: snapshot.requested.samplerName as ColabMossSampler } : {}),
        ...(snapshot.requested.scheduler ? { scheduler: snapshot.requested.scheduler as ColabMossScheduler } : {}),
        ...(snapshot.requested.enableSlg !== undefined ? { enableSlg: snapshot.requested.enableSlg } : {}),
        ...(snapshot.requested.loraFilename ? { loraFilename: snapshot.requested.loraFilename } : {}),
        ...(snapshot.requested.workflowMode ? { workflowMode: snapshot.requested.workflowMode } : {}),
    };
}

export const useGeneratorStore = defineStore('generator', {
    state: () => ({
        config: {
            provider: 'proxy' as ProviderId,
            prompt: "attractive woman",
            negative: "",
            artStyle: "Painted Anime",
            model: "zimage",
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            count: 3,
            seed: -1,
            useSeed: false,
            language: "en",
            steps: 30,
            loraStrength: 0.7,
            autoTrigger: true,
            mossVariant: 'sft',
            samplerName: 'euler',
            scheduler: 'simple',
            enableSlg: true,
            loraFilename: 'None',
        } as GeneratorConfig,
        colabModelSettings: {
            [COLAB_PEPPER0_MODEL_ID]: getDefaultColabModelParams(COLAB_PEPPER0_MODEL_ID),
            [COLAB_MOSS_MODEL_ID]: getDefaultColabModelParams(COLAB_MOSS_MODEL_ID),
        } as Record<string, ColabModelParams>,
        lastColabHandoff: null as ColabHandoffBundle | null,
        promptGroups: [] as PromptGroup[],
        selectedGroup: null as PromptGroup | null,
        selectedImage: null as GeneratedImage | null,
        currentSessionId: crypto.randomUUID(),
        isGenerating: false,
        lastGenerationError: '',
        stripMetadataOnExport: false,
        // Sample folder reference-image feed (transient: never persisted)
        sampleFolderPath: '' as string,
        sampleFolderFiles: [] as SampleFolderFileEntry[],
        sampleFeedMode: 'round-robin' as SampleFeedMode,
        sampleFolderLoading: false as boolean,
        sampleFolderError: '' as string,
    }),
    getters: {
        currentSessionGroups: (state): PromptGroup[] => {
            return state.promptGroups.filter(g => g.sessionId === state.currentSessionId);
        },
        priorSessionGroups: (state): PromptGroup[] => {
            return state.promptGroups.filter(g => g.sessionId !== state.currentSessionId);
        },
        totalImagesCount: (state): number => {
            return state.promptGroups.reduce((sum, g) => sum + g.images.length, 0);
        },
        currentSessionImagesCount: (state): number => {
            return state.promptGroups
                .filter(g => g.sessionId === state.currentSessionId)
                .reduce((sum, g) => sum + g.images.length, 0);
        },
        // Get sorted groups
        sortedGroups: (state) => (sortBy: 'date' | 'alpha') => {
            const groups = [...state.promptGroups];
            if (sortBy === 'alpha') {
                return groups.sort((a, b) => a.config.prompt.localeCompare(b.config.prompt));
            }
            return groups.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        },
        // Get newest image from a group (for thumbnail)
        getGroupThumbnail: () => (group: PromptGroup): GeneratedImage | null => {
            const completed = group.images.filter(img => img.status === 'completed');
            return completed.length > 0 ? completed[0] : null;
        }
    },
    actions: {
        startFreshCreateSession() {
            this.currentSessionId = crypto.randomUUID();
            this.selectedGroup = null;
            this.selectedImage = null;
        },

        updateConfig(newConfig: Partial<GeneratorConfig>) {
            this.config = { ...this.config, ...newConfig };
        },

        saveColabModelSettings(modelId: string) {
            if (!isColabNotebookModel(modelId)) return;
            const defaults = getDefaultColabModelParams(modelId);
            this.colabModelSettings[modelId] = {
                guidanceScale: Number.isFinite(this.config.guidanceScale) ? this.config.guidanceScale : defaults.guidanceScale,
                steps: typeof this.config.steps === 'number' && Number.isFinite(this.config.steps) ? this.config.steps : defaults.steps,
                width: Number.isFinite(this.config.width) ? this.config.width : defaults.width,
                height: Number.isFinite(this.config.height) ? this.config.height : defaults.height,
                loraStrength:
                    typeof this.config.loraStrength === 'number' && Number.isFinite(this.config.loraStrength)
                        ? this.config.loraStrength
                        : defaults.loraStrength,
                autoTrigger: typeof this.config.autoTrigger === 'boolean' ? this.config.autoTrigger : defaults.autoTrigger,
                mossVariant: this.config.mossVariant ?? defaults.mossVariant,
                samplerName: this.config.samplerName ?? defaults.samplerName,
                scheduler: this.config.scheduler ?? defaults.scheduler,
                enableSlg: typeof this.config.enableSlg === 'boolean' ? this.config.enableSlg : defaults.enableSlg,
                mossLoraFilename: this.config.loraFilename ?? defaults.mossLoraFilename,
            };
        },

        selectProxyModel(nextModelId: string, options?: { resetToDefaults?: boolean }) {
            const prevModelId = this.config.model;
            if (isColabNotebookModel(prevModelId) && prevModelId !== nextModelId) {
                this.saveColabModelSettings(prevModelId);
            }
            this.config.model = nextModelId;
            const modelsStore = useModelsStore();
            modelsStore.syncActiveNotebookModel(nextModelId);
            if (!isColabNotebookModel(nextModelId)) return;

            const saved = options?.resetToDefaults
                ? getDefaultColabModelParams(nextModelId)
                : (this.colabModelSettings[nextModelId] ?? getDefaultColabModelParams(nextModelId));

            // Preserve prompt, negative, artStyle, language, and scratchpad while applying model-specific params.
            this.updateConfig({
                model: nextModelId,
                guidanceScale: saved.guidanceScale,
                steps: saved.steps,
                width: saved.width,
                height: saved.height,
                loraStrength: saved.loraStrength,
                autoTrigger: saved.autoTrigger,
                mossVariant: saved.mossVariant,
                samplerName: saved.samplerName,
                scheduler: saved.scheduler,
                enableSlg: saved.enableSlg,
                loraFilename: saved.mossLoraFilename,
            });
        },

        async buildCurrentColabHandoff(context?: FrozenColabContext): Promise<ColabHandoffBundle> {
            // Freeze once so an edit during translation cannot mix an old prompt with new settings.
            const frozen: FrozenColabContext = context ?? {
                config: { ...this.config },
                scratchpad: freezeScratchpad(),
                sampleFiles: [...this.sampleFolderFiles],
            };
            const translation = await translateForGeneration(frozen.config, frozen.scratchpad);
            const apiConfig: GeneratorConfig = {
                ...frozen.config,
                prompt: translation.prompt,
                negative: translation.negative,
            };
            const resolvedStrings = resolvePromptStrings(apiConfig, translation.scratchpad);
            const hasRef = frozen.config.model === COLAB_MOSS_MODEL_ID && frozen.sampleFiles.length > 0;

            const bundle = buildColabNotebookHandoff({
                modelId: frozen.config.model,
                prompt: resolvedStrings.prompt,
                negativePrompt: resolvedStrings.negative,
                width: frozen.config.width,
                height: frozen.config.height,
                steps: frozen.config.steps ?? 30,
                cfg: frozen.config.guidanceScale,
                seed: frozen.config.useSeed ? frozen.config.seed : -1,
                loraStrength: frozen.config.loraStrength ?? (frozen.config.model === COLAB_MOSS_MODEL_ID ? 1.0 : 0.7),
                autoTrigger: frozen.config.autoTrigger ?? true,
                variant: frozen.config.mossVariant ?? 'sft',
                samplerName: frozen.config.samplerName ?? 'euler',
                scheduler: frozen.config.scheduler ?? (hasRef ? 'normal' : 'simple'),
                enableSlg: hasRef ? false : (frozen.config.enableSlg ?? true),
                loraFilename: frozen.config.loraFilename ?? 'None',
                referenceFileName: hasRef ? frozen.sampleFiles[0].fileName : undefined,
                workflow: hasRef ? 'edit' : 't2i',
            });
            return {
                ...bundle,
                preparedSignature: colabHandoffSignature(frozen),
                requestedLanguage: frozen.config.language,
            };
        },

        async prepareColabHandoff(context?: FrozenColabContext): Promise<ColabHandoffBundle> {
            const bundle = await this.buildCurrentColabHandoff(context);
            this.lastColabHandoff = bundle;
            return bundle;
        },

        async isColabHandoffStale(): Promise<boolean> {
            const stored = this.lastColabHandoff;
            if (!stored) return false;
            if (!isColabNotebookModel(this.config.model) || stored.modelId !== this.config.model) return true;
            if (!stored.preparedSignature) return true;
            // Cheap comparison only: no translation and no bundle rebuild.
            const current: FrozenColabContext = {
                config: { ...this.config },
                scratchpad: freezeScratchpad(),
                sampleFiles: [...this.sampleFolderFiles],
            };
            return stored.preparedSignature !== colabHandoffSignature(current);
        },

        async importExternalImages(
            entries: ExternalImageInput[],
            options?: Partial<ImportExternalOptions>
        ): Promise<number> {
            if (!entries.length) return 0;
            // Validate the full batch before writing any image to the cache, so
            // a malformed later item cannot leave a misleading partial import.
            const validatedEntries = entries.map((entry) => ({
                ...entry,
                ...normalizeExternalImage(entry),
            }));
            const modelsStore = useModelsStore();
            const handoff = options?.handoff ?? null;
            const confirmHandoff = Boolean(options?.confirmHandoff);
            const typedSeed =
                typeof options?.seed === 'number' && Number.isFinite(options.seed) ? options.seed : null;
            const targetModelId = isColabNotebookModel(this.config.model)
                ? this.config.model
                : handoff && isColabNotebookModel(handoff.modelId)
                  ? handoff.modelId
                  : COLAB_MOSS_MODEL_ID;
            const targetModelName = modelsStore.getModelName(targetModelId);
            // Recompute the cheap signature at import time: a debounced stale flag can lag a fast edit.
            const currentSignature = colabHandoffSignature({
                config: { ...this.config },
                scratchpad: freezeScratchpad(),
                sampleFiles: [...this.sampleFolderFiles],
            });
            const confirmedHandoff =
                confirmHandoff &&
                handoff &&
                handoff.modelId === targetModelId &&
                Boolean(handoff.preparedSignature) &&
                handoff.preparedSignature === currentSignature
                    ? handoff
                    : null;

            let imported = 0;
            for (const entry of validatedEntries) {
                const mime = entry.mimeType;
                const bytes = entry.bytes;
                const embedded = mime.toLowerCase().includes('png')
                    ? readEmbeddedPngMetadata(bytes, entry.name)
                    : null;
                const result = embedded
                    ? buildEmbeddedSnapshot(embedded, targetModelId, targetModelName)
                    : confirmedHandoff
                      ? buildConfirmedSnapshot(confirmedHandoff, typedSeed, targetModelId, targetModelName)
                      : buildUnknownSnapshot(targetModelId, targetModelName);
                const snapshot = result.snapshot;

                // Each file gets a group matching its own snapshot. A mixed
                // multi-file selection must not inherit the first file's prompt,
                // provider or model metadata.
                const group = this.findOrCreateGroup(buildImportedGroupConfig(snapshot, targetModelId));
                this.selectedGroup = group;

                const imgId = crypto.randomUUID();
                const blob = new Blob([bytes], { type: mime });
                await saveToCache(imgId, blob);
                const objectUrl = URL.createObjectURL(blob);
                this.addImageToGroup(group.id, {
                    id: imgId,
                    seed: result.seed,
                    seedSource: result.seedSource,
                    path: objectUrl,
                    createdAt: new Date(),
                    status: 'completed',
                    likes: 0,
                    format: mime.toLowerCase().includes('webp')
                        ? 'webp'
                        : mime.toLowerCase().includes('jpeg') || mime.toLowerCase().includes('jpg')
                          ? 'jpg'
                          : 'png',
                    snapshot,
                });
                imported += 1;
            }
            return imported;
        },

        async loadSampleFolder(folderPath: string) {
            const trimmed = folderPath.trim();
            if (!trimmed) {
                this.sampleFolderError = 'Choose a sample folder first.';
                return;
            }
            this.sampleFolderLoading = true;
            this.sampleFolderError = '';
            try {
                const entries = await invoke<SampleFolderFileEntry[]>('list_sample_folder_images', {
                    folderPath: trimmed,
                    includeBase64: false,
                });
                this.sampleFolderPath = trimmed;
                this.sampleFolderFiles = Array.isArray(entries) ? entries : [];
                this.sampleFolderError = this.sampleFolderFiles.length === 0
                    ? 'No supported images (.png, .jpg, .jpeg, .webp) found in folder.'
                    : '';
            } catch (e) {
                this.sampleFolderPath = trimmed;
                this.sampleFolderFiles = [];
                this.sampleFolderError = e instanceof Error ? e.message : String(e);
            } finally {
                this.sampleFolderLoading = false;
            }
        },

        clearSampleFolder() {
            this.sampleFolderPath = '';
            this.sampleFolderFiles = [];
            this.sampleFolderError = '';
        },

        setSampleFeedMode(mode: SampleFeedMode) {
            this.sampleFeedMode = mode;
        },

        findOrCreateGroup(config: PromptGroupConfig): PromptGroup {
            const hash = getConfigHash(config);
            let group = this.promptGroups.find(
                g => g.sessionId === this.currentSessionId && getConfigHash(g.config) === hash
            );

            if (!group) {
                const {
                    provider = 'proxy',
                    prompt,
                    negative,
                    artStyle,
                    model,
                    guidanceScale,
                    width,
                    height,
                    language,
                    mode,
                    steps,
                    loraStrength,
                    autoTrigger,
                    scratchpadPositive,
                    scratchpadNegative,
                    scratchpadPlacement,
                } = config;
                group = {
                    id: crypto.randomUUID(),
                    sessionId: this.currentSessionId,
                    config: {
                        provider,
                        prompt,
                        negative,
                        artStyle,
                        model,
                        guidanceScale,
                        width,
                        height,
                        language,
                        ...(provider === 'moss' ? { mode, steps } : {}),
                        ...(provider === 'proxy' && typeof steps === 'number' ? { steps } : {}),
                        ...(provider === 'proxy' && typeof loraStrength === 'number' ? { loraStrength } : {}),
                        ...(provider === 'proxy' && typeof autoTrigger === 'boolean' ? { autoTrigger } : {}),
                        ...(provider === 'colab'
                            ? {
                                  ...(typeof steps === 'number' ? { steps } : {}),
                                  mossVariant: config.mossVariant,
                                  samplerName: config.samplerName,
                                  scheduler: config.scheduler,
                                  enableSlg: config.enableSlg,
                              }
                            : {}),
                        ...(scratchpadPositive ? { scratchpadPositive } : {}),
                        ...(scratchpadNegative ? { scratchpadNegative } : {}),
                        ...(scratchpadPlacement ? { scratchpadPlacement } : {}),
                    },
                    images: [],
                    createdAt: new Date()
                };
                this.promptGroups.unshift(group);
            }
            return group;
        },

        addImageToGroup(groupId: string, image: GeneratedImage, generationRun?: ActiveGenerationRun) {
            if (generationRun && !isActiveGenerationRun(this, generationRun)) return;
            const group = this.promptGroups.find(g => g.id === groupId);
            if (group) {
                group.images.unshift(image);
                // Update group's createdAt to newest
                group.createdAt = new Date();
                // Auto-select
                if (!this.selectedGroup) {
                    this.selectedGroup = group;
                }
                if (!this.selectedImage || image.status === 'pending') {
                    this.selectedImage = image;
                }
            }
        },

        updateGroupImage(
            groupId: string,
            imageId: string,
            updates: Partial<GeneratedImage>,
            generationRun?: ActiveGenerationRun
        ) {
            if (generationRun && !isActiveGenerationRun(this, generationRun)) return;
            const group = this.promptGroups.find(g => g.id === groupId);
            if (group) {
                const imgIndex = group.images.findIndex(img => img.id === imageId);
                if (imgIndex !== -1) {
                    group.images[imgIndex] = { ...group.images[imgIndex], ...updates };
                    if (this.selectedImage && this.selectedImage.id === imageId) {
                        this.selectedImage = group.images[imgIndex];
                    }
                }
            }
        },

        selectGroup(group: PromptGroup | null) {
            // Browse-only selection: never overwrite the current editable draft (this.config).
            this.selectedGroup = group;
            if (group) {
                if (group.images.length > 0) {
                    const completed = group.images.filter(img => img.status === 'completed');
                    this.selectedImage = completed.length > 0 ? completed[0] : group.images[0];
                } else {
                    this.selectedImage = null;
                }
            } else {
                this.selectedImage = null;
            }
        },

        selectImage(image: GeneratedImage | null) {
            this.selectedImage = image;
        },

        async deletePromptGroup(groupId: string) {
            const index = this.promptGroups.findIndex(g => g.id === groupId);
            if (index !== -1) {
                const group = this.promptGroups[index];
                // Delete all images from cache
                for (const img of group.images) {
                    try {
                        await deleteFromCache(img.id);
                    } catch (e) {
                        console.error("Failed to delete from cache", e);
                    }
                }
                this.promptGroups.splice(index, 1);

                // Update selection (stay inside current session when active)
                if (this.selectedGroup?.id === groupId) {
                    const fallbackPool = this.currentSessionGroups.length > 0
                        ? this.currentSessionGroups
                        : [];
                    this.selectedGroup = fallbackPool.length > 0 ? fallbackPool[0] : null;
                    if (this.selectedGroup && this.selectedGroup.images.length > 0) {
                        this.selectedImage = this.selectedGroup.images[0];
                    } else {
                        this.selectedImage = null;
                    }
                }
            }
        },

        async deleteImagesByIds(imageIds: string[]) {
            if (imageIds.length === 0) return;
            const idSet = new Set(imageIds);
            const emptyGroupIds: string[] = [];

            for (const group of this.promptGroups) {
                const beforeLen = group.images.length;
                if (beforeLen === 0) continue;
                const remaining: GeneratedImage[] = [];
                for (const img of group.images) {
                    if (idSet.has(img.id)) {
                        try {
                            await deleteFromCache(img.id);
                        } catch (e) {
                            console.error("Failed to delete from cache", e);
                        }
                    } else {
                        remaining.push(img);
                    }
                }
                if (remaining.length !== beforeLen) {
                    group.images = remaining;
                }
                if (group.images.length === 0) {
                    emptyGroupIds.push(group.id);
                }
            }

            if (emptyGroupIds.length > 0) {
                const emptySet = new Set(emptyGroupIds);
                this.promptGroups = this.promptGroups.filter(g => !emptySet.has(g.id));
            }

            if (this.selectedGroup) {
                const refreshed = this.promptGroups.find(g => g.id === this.selectedGroup?.id) || null;
                if (!refreshed) {
                    const fallback = this.currentSessionGroups[0] || null;
                    this.selectGroup(fallback);
                } else if (this.selectedImage && idSet.has(this.selectedImage.id)) {
                    this.selectedImage = refreshed.images[0] || null;
                }
            }
        },

        async deleteImages(imageIds: string[]) {
            await this.deleteImagesByIds(imageIds);
        },

        async clearPriorSessions(): Promise<number> {
            const priorGroups = this.promptGroups.filter(g => g.sessionId !== this.currentSessionId);
            let removedCount = 0;
            for (const group of priorGroups) {
                for (const img of group.images) {
                    removedCount += 1;
                    try {
                        await deleteFromCache(img.id);
                    } catch (e) {
                        console.error("Failed to delete from cache", e);
                    }
                }
            }
            this.promptGroups = this.promptGroups.filter(g => g.sessionId === this.currentSessionId);
            if (this.selectedGroup && this.selectedGroup.sessionId !== this.currentSessionId) {
                this.selectGroup(this.currentSessionGroups[0] || null);
            }
            return removedCount;
        },

        async loadHistoryImages() {
            // Always clear transient generation lock & stale pending items from prior sessions
            this.isGenerating = false;
            this.lastGenerationError = '';

            // Normalize legacy config shapes and clear stale transient Object URLs
            if (!this.config.provider) {
                this.config.provider = 'proxy';
            }
            // The removed per-model Colab draft may still exist in older saved state.
            delete (this.config as GeneratorConfig & { colabApiDraft?: unknown }).colabApiDraft;
            if (this.config.model === 'turbo') {
                this.config.model = 'zimage';
            }
            if (
                this.config.provider === 'proxy' &&
                (LEGACY_COLAB_MODEL_IDS as readonly string[]).includes(this.config.model)
            ) {
                this.config.model = COLAB_MOSS_MODEL_ID;
            }
            const modelsStore = useModelsStore();
            modelsStore.syncActiveNotebookModel(this.config.model);
            this.config.steps ??= 30;
            this.config.loraStrength ??= 0.7;
            this.config.autoTrigger ??= true;
            this.config.mossVariant ??= 'sft';
            this.config.samplerName ??= 'euler';
            this.config.scheduler ??= 'simple';
            this.config.enableSlg ??= true;
            this.config.loraFilename ??= 'None';
            if (!this.colabModelSettings[COLAB_PEPPER0_MODEL_ID]) {
                this.colabModelSettings[COLAB_PEPPER0_MODEL_ID] = getDefaultColabModelParams(COLAB_PEPPER0_MODEL_ID);
            }
            if (!this.colabModelSettings[COLAB_MOSS_MODEL_ID]) {
                this.colabModelSettings[COLAB_MOSS_MODEL_ID] = getDefaultColabModelParams(COLAB_MOSS_MODEL_ID);
            }
            this.promptGroups.forEach(g => {
                if (!g.config.provider) {
                    g.config.provider = 'proxy';
                }
                g.images.forEach(img => {
                    img.path = '';
                    if (img.status === 'pending') {
                        img.status = 'failed';
                        img.errorMessage = img.errorMessage || 'Generation interrupted when app closed.';
                    }
                });
            });

            const promises: Promise<void>[] = [];
            for (const group of this.promptGroups) {
                for (const img of group.images) {
                    if (img.status === 'completed') {
                        promises.push((async () => {
                            const url = await loadFromCache(img.id);
                            if (url) {
                                img.path = url;
                            } else {
                                img.status = 'failed';
                                img.errorMessage = img.errorMessage || 'Cached image missing from local cache';
                            }
                        })());
                    }
                }
            }
            await Promise.all(promises);

            // Auto-select latest group for inspection only (leaves editable draft intact)
            if (this.promptGroups.length > 0) {
                this.selectGroup(this.promptGroups[0]);
            }
        },

        async generate() {
            if (this.isGenerating) return;
            const run: ActiveGenerationRun = {
                provider: this.config.provider || 'proxy',
                cancelled: false,
            };
            activeGenerationRuns.set(this, run);
            this.isGenerating = true;
            this.lastGenerationError = '';

            try {
                // Freeze editable draft at invocation time so mid-flight edits cannot mutate history.
                const frozenDraft: GeneratorConfig = {
                    ...this.config,
                    provider: run.provider,
                };

                // Freeze the staging scratchpad too: edits mid-flight must not leak into this batch.
                const frozenScratchpad = freezeScratchpad();

                // Reference-image feed frozen for this batch (folder state can change mid-flight).
                const frozenSample = freezeSampleFeed(this);

                if (frozenDraft.provider === 'moss') {
                    await this.generateMoss(frozenDraft, frozenScratchpad, run);
                    return;
                }
                if (frozenDraft.provider === 'pollinations') {
                    await this.generatePollinations(frozenDraft, frozenScratchpad, frozenSample, run);
                    return;
                }
                if (frozenDraft.provider === 'freellm') {
                    await this.generateFreeLlm(frozenDraft, frozenScratchpad, run);
                    return;
                }
                if (frozenDraft.provider === 'colab') {
                    await this.generateColabApi(frozenDraft, frozenScratchpad, run);
                    return;
                }

                const modelsStore = useModelsStore();
                if (isColabNotebookModel(frozenDraft.model)) {
                    this.saveColabModelSettings(frozenDraft.model);
                    await this.prepareColabHandoff({
                        config: frozenDraft,
                        scratchpad: frozenScratchpad,
                        sampleFiles: frozenSample.files,
                    });
                    return { handoffPrepared: true };
                }

                const customModel = modelsStore.getCustomModelById(frozenDraft.model);
                const modelName = modelsStore.getModelName(frozenDraft.model);
                const endpointLabel = getEndpointLabel(frozenDraft.model);
                const cfgMultiplier = customModel?.cfgMultiplier ?? 1;

                const usesSteps = Boolean(customModel?.payload && /\{steps\}/i.test(customModel.payload));
                const usesLoraStrength = Boolean(customModel?.payload && /\{lora_strength\}/i.test(customModel.payload));
                const usesAutoTrigger = Boolean(customModel?.payload && /\{auto_trigger\}/i.test(customModel.payload));
                const effectiveSteps =
                    usesSteps && typeof frozenDraft.steps === 'number' && Number.isFinite(frozenDraft.steps)
                        ? frozenDraft.steps
                        : undefined;
                const effectiveLoraStrength =
                    usesLoraStrength && typeof frozenDraft.loraStrength === 'number' && Number.isFinite(frozenDraft.loraStrength)
                        ? frozenDraft.loraStrength
                        : undefined;
                const effectiveAutoTrigger =
                    usesAutoTrigger && typeof frozenDraft.autoTrigger === 'boolean'
                        ? frozenDraft.autoTrigger
                        : undefined;

                // Translate prompt if Vietnamese
                const translation = await translateForGeneration(frozenDraft, frozenScratchpad);
                if (!isActiveGenerationRun(this, run)) return;
                const translatedFromLanguage = translation.translatedFromLanguage;

                // Prepare config for API (translated)
                const apiConfig: GeneratorConfig = {
                    ...frozenDraft,
                    prompt: translation.prompt,
                    negative: translation.negative
                };

                // Find or create the group for this frozen config (using ORIGINAL prompt/language)
                const group = this.findOrCreateGroup({
                    ...frozenDraft,
                    steps: effectiveSteps,
                    loraStrength: effectiveLoraStrength,
                    autoTrigger: effectiveAutoTrigger,
                    ...scratchpadRequestedFields(frozenScratchpad),
                });
                run.group = group;
                this.selectedGroup = group;

                const count = frozenDraft.count;
                const tasks: Array<() => Promise<void>> = [];

                for (let i = 0; i < count; i++) {
                    const baseSeed = frozenDraft.useSeed ? frozenDraft.seed : -1;
                    const seed = baseSeed === -1 ? Math.floor(Math.random() * 2147483647) : baseSeed + i;
                    const perImageConfig: GeneratorConfig = { ...apiConfig, seed };
                    // Resolve style once per image (captures choose(...) randomness deterministically)
                    const resolvedStrings = resolvePromptStrings(perImageConfig, translation.scratchpad);

                    const snapshot: GenerationSnapshot = {
                        version: 1,
                        provider: 'proxy',
                        modelId: frozenDraft.model,
                        modelName,
                        endpointLabel,
                        requested: {
                            prompt: frozenDraft.prompt,
                            negative: frozenDraft.negative,
                            artStyle: frozenDraft.artStyle,
                            language: frozenDraft.language,
                            guidanceScale: frozenDraft.guidanceScale,
                            width: frozenDraft.width,
                            height: frozenDraft.height,
                            useSeed: frozenDraft.useSeed,
                            requestedSeed: frozenDraft.seed,
                            count: frozenDraft.count,
                            ...(effectiveSteps !== undefined ? { steps: effectiveSteps } : {}),
                            ...(effectiveLoraStrength !== undefined ? { loraStrength: effectiveLoraStrength } : {}),
                            ...(effectiveAutoTrigger !== undefined ? { autoTrigger: effectiveAutoTrigger } : {}),
                            ...scratchpadRequestedFields(frozenScratchpad),
                        },
                        resolved: {
                            prompt: resolvedStrings.prompt,
                            negative: resolvedStrings.negative,
                            translatedFromLanguage,
                            effectiveGuidanceScale: Math.round(frozenDraft.guidanceScale * cfgMultiplier * 10000) / 10000,
                            ...(effectiveSteps !== undefined ? { effectiveSteps } : {}),
                        },
                        capturedAt: new Date().toISOString(),
                    };

                    const tempId = crypto.randomUUID();
                    const pendingImage: GeneratedImage = {
                        id: tempId,
                        seed,
                        seedSource: 'client',
                        path: '',
                        createdAt: new Date(),
                        status: 'pending',
                        likes: 0,
                        format: 'png',
                        snapshot,
                    };
                    this.addImageToGroup(group.id, pendingImage, run);

                    tasks.push(async () => {
                        if (!isActiveGenerationRun(this, run)) return;
                        try {
                            const blob = await generateImage(perImageConfig, {
                                throwOnError: true,
                                preResolved: resolvedStrings,
                            });
                            if (!isActiveGenerationRun(this, run)) return;
                            if (blob) {
                                await saveToCache(tempId, blob);
                                if (!isActiveGenerationRun(this, run)) return;
                                const objectUrl = URL.createObjectURL(blob);
                                this.updateGroupImage(group.id, tempId, {
                                    path: objectUrl,
                                    status: 'completed',
                                    errorMessage: undefined,
                                }, run);
                            } else {
                                throw new Error("No image blob returned");
                            }
                        } catch (e) {
                            if (!isActiveGenerationRun(this, run)) return;
                            const errMsg = e instanceof Error ? e.message : String(e);
                            console.error("Single image generation failed", e);
                            this.updateGroupImage(group.id, tempId, {
                                status: 'failed',
                                errorMessage: errMsg,
                            }, run);
                        }
                    });
                }

                // Custom/local endpoints (such as single-GPU ColabImageAPI) run sequentially to avoid GPU contention.
                if (customModel && isColabLocalUrl(customModel.url)) {
                    await modelsStore.runWithColabLock(async () => {
                        for (const runTask of tasks) {
                            if (!isActiveGenerationRun(this, run)) break;
                            await runTask();
                        }
                    });
                } else if (customModel) {
                    for (const runTask of tasks) {
                        if (!isActiveGenerationRun(this, run)) break;
                        await runTask();
                    }
                } else {
                    await Promise.all(tasks.map((runTask) => runTask()));
                }

            } catch (error) {
                if (!isActiveGenerationRun(this, run)) return;
                const msg = error instanceof Error ? error.message : String(error);
                this.lastGenerationError = msg;
                console.error("Generation batch failed:", error);
            } finally {
                if (isActiveGenerationRun(this, run)) {
                    activeGenerationRuns.delete(this);
                    this.isGenerating = false;
                }
            }
        },

        async generateFreeLlm(
            frozenDraft: GeneratorConfig,
            frozenScratchpad: FrozenScratchpad,
            run: ActiveGenerationRun
        ) {
            const freellmStore = useFreellmStore();
            const blockReason = freellmStore.getPreFlightBlockReason(
                mergePromptSegment(
                    frozenDraft.prompt,
                    frozenScratchpad.positiveText,
                    frozenScratchpad.positiveEnabled,
                    frozenScratchpad.placement
                )
            );
            if (blockReason) {
                throw new Error(blockReason);
            }

            const modelId = freellmStore.effectiveModelId;
            const modelName = freellmStore.effectiveModelName;

            const translation = await translateForGeneration(frozenDraft, frozenScratchpad);
            if (!isActiveGenerationRun(this, run)) return;
            const translatedFromLanguage = translation.translatedFromLanguage;

            const apiConfig: GeneratorConfig = {
                ...frozenDraft,
                model: modelId,
                prompt: translation.prompt,
                negative: translation.negative,
            };

            const group = this.findOrCreateGroup({
                ...frozenDraft,
                model: modelId,
                ...scratchpadRequestedFields(frozenScratchpad),
            });
            run.group = group;
            this.selectedGroup = group;

            let remaining = frozenDraft.count;
            while (remaining > 0 && isActiveGenerationRun(this, run)) {
                const chunkCount = Math.min(4, remaining);
                remaining -= chunkCount;
                const resolved = resolvePromptStrings(apiConfig, translation.scratchpad);
                const pendingIds: string[] = [];

                const baseSnapshot: GenerationSnapshot = {
                    version: 1,
                    provider: 'freellm',
                    modelId,
                    modelName,
                    endpointLabel: freellmStore.endpointHost,
                    requested: {
                        prompt: frozenDraft.prompt,
                        negative: frozenDraft.negative,
                        artStyle: frozenDraft.artStyle,
                        language: frozenDraft.language,
                        guidanceScale: frozenDraft.guidanceScale,
                        width: frozenDraft.width,
                        height: frozenDraft.height,
                        useSeed: frozenDraft.useSeed,
                        requestedSeed: frozenDraft.seed,
                        count: frozenDraft.count,
                        ...scratchpadRequestedFields(frozenScratchpad),
                    },
                    resolved: {
                        prompt: resolved.prompt,
                        negative: resolved.negative,
                        translatedFromLanguage,
                        effectiveGuidanceScale: frozenDraft.guidanceScale,
                    },
                    capturedAt: new Date().toISOString(),
                };

                for (let i = 0; i < chunkCount; i++) {
                    const tempId = crypto.randomUUID();
                    pendingIds.push(tempId);
                    this.addImageToGroup(group.id, {
                        id: tempId,
                        seed: -1,
                        seedSource: 'unknown',
                        path: '',
                        createdAt: new Date(),
                        status: 'pending',
                        likes: 0,
                        format: 'png',
                        snapshot: baseSnapshot,
                    }, run);
                }

                try {
                    const res = await freellmStore.runGeneration({
                        prompt: resolved.prompt,
                        width: frozenDraft.width,
                        height: frozenDraft.height,
                        n: chunkCount,
                    });
                    if (!isActiveGenerationRun(this, run)) return;

                    for (let i = 0; i < pendingIds.length; i++) {
                        const id = pendingIds[i];
                        const item = res.images[i] || res.images[0];
                        if (!item) {
                            this.updateGroupImage(group.id, id, {
                                status: 'failed',
                                errorMessage: 'Missing image data from FreeLLMAPI response.',
                            }, run);
                            continue;
                        }
                        const binary = atob(item.base64);
                        const bytes = new Uint8Array(binary.length);
                        for (let j = 0; j < binary.length; j += 1) {
                            bytes[j] = binary.charCodeAt(j);
                        }
                        const mime = item.mimeType || 'image/png';
                        const blob = new Blob([bytes], { type: mime });
                        await saveToCache(id, blob);
                        if (!isActiveGenerationRun(this, run)) return;
                        const objectUrl = URL.createObjectURL(blob);
                        const format = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
                        this.updateGroupImage(group.id, id, {
                            path: objectUrl,
                            format,
                            status: 'completed',
                            errorMessage: undefined,
                            snapshot: {
                                ...baseSnapshot,
                                modelId: res.model || modelId,
                                modelName: res.provider ? `${res.model || modelId} (${res.provider})` : modelName,
                                endpointLabel: res.routedVia || freellmStore.endpointHost,
                            },
                        }, run);
                    }
                } catch (err) {
                    if (!isActiveGenerationRun(this, run)) return;
                    const msg = err instanceof Error ? err.message : String(err);
                    for (const id of pendingIds) {
                        this.updateGroupImage(group.id, id, {
                            status: 'failed',
                            errorMessage: msg,
                        }, run);
                    }
                }
            }
        },

        async generatePollinations(
            frozenDraft: GeneratorConfig,
            frozenScratchpad: FrozenScratchpad,
            frozenSample: FrozenSampleFeed,
            run: ActiveGenerationRun
        ) {
            const pollinationsStore = usePollinationsStore();
            const blockReason = pollinationsStore.getPreFlightBlockReason(
                mergePromptSegment(
                    frozenDraft.prompt,
                    frozenScratchpad.positiveText,
                    frozenScratchpad.positiveEnabled,
                    frozenScratchpad.placement
                )
            );
            if (blockReason) {
                throw new Error(blockReason);
            }

            const modelId = pollinationsStore.effectiveModelId;
            const modelName = pollinationsStore.effectiveModelName;
            const sampleCapability = getModelSampleImageCapability(
                { provider: 'pollinations', model: modelId },
                undefined,
                pollinationsStore
            );

            const translation = await translateForGeneration(frozenDraft, frozenScratchpad);
            if (!isActiveGenerationRun(this, run)) return;
            const translatedFromLanguage = translation.translatedFromLanguage;

            const apiConfig: GeneratorConfig = {
                ...frozenDraft,
                model: modelId,
                prompt: translation.prompt,
                negative: translation.negative,
            };

            const group = this.findOrCreateGroup({
                ...frozenDraft,
                model: modelId,
                ...scratchpadRequestedFields(frozenScratchpad),
            });
            run.group = group;
            this.selectedGroup = group;

            const count = frozenDraft.count;
            for (let i = 0; i < count && isActiveGenerationRun(this, run); i++) {
                const tempId = crypto.randomUUID();
                const reqSeed = frozenDraft.useSeed && frozenDraft.seed >= 0
                    ? frozenDraft.seed + i
                    : Math.floor(Math.random() * 2147483647);

                const resolved = resolvePromptStrings(apiConfig, translation.scratchpad);
                const selectedSamples = sampleCapability.supported
                    ? selectSampleFilesForBatchItem(
                          frozenSample.files,
                          i,
                          sampleCapability.maxReferenceImages,
                          frozenSample.mode
                      )
                    : [];
                const snapshot: GenerationSnapshot = {
                    version: 1,
                    provider: 'pollinations',
                    modelId,
                    modelName,
                    endpointLabel: 'gen.pollinations.ai',
                    requested: {
                        prompt: frozenDraft.prompt,
                        negative: frozenDraft.negative,
                        artStyle: frozenDraft.artStyle,
                        language: frozenDraft.language,
                        guidanceScale: frozenDraft.guidanceScale,
                        width: frozenDraft.width,
                        height: frozenDraft.height,
                        useSeed: frozenDraft.useSeed,
                        requestedSeed: frozenDraft.seed,
                        count,
                        ...scratchpadRequestedFields(frozenScratchpad),
                        ...(selectedSamples.length > 0
                            ? {
                                  sampleFolderPath: frozenSample.folderPath,
                                  sampleFileNames: selectedSamples.map((entry) => entry.fileName),
                              }
                            : {}),
                    },
                    resolved: {
                        prompt: resolved.prompt,
                        negative: resolved.negative,
                        translatedFromLanguage,
                        effectiveGuidanceScale: frozenDraft.guidanceScale,
                    },
                    capturedAt: new Date().toISOString(),
                };

                this.addImageToGroup(group.id, {
                    id: tempId,
                    seed: reqSeed,
                    seedSource: 'client',
                    path: '',
                    createdAt: new Date(),
                    status: 'pending',
                    likes: 0,
                    format: 'jpg',
                    snapshot,
                }, run);

                try {
                    const referenceImages = selectedSamples.length > 0
                        ? await Promise.all(
                              selectedSamples.map(async (entry) =>
                                  `data:${entry.mimeType || 'image/png'};base64,${await resolveSampleBase64(entry)}`
                              )
                          )
                        : undefined;
                    if (!isActiveGenerationRun(this, run)) return;
                    const res = await pollinationsStore.runGeneration({
                        prompt: resolved.prompt,
                        negativePrompt: resolved.negative,
                        width: frozenDraft.width,
                        height: frozenDraft.height,
                        seed: reqSeed,
                        ...(referenceImages
                            ? {
                                  referenceImages,
                                  maxReferenceImages: sampleCapability.maxReferenceImages,
                              }
                            : {}),
                    });
                    if (!isActiveGenerationRun(this, run)) return;
                    const binary = atob(res.base64);
                    const bytes = new Uint8Array(binary.length);
                    for (let j = 0; j < binary.length; j += 1) {
                        bytes[j] = binary.charCodeAt(j);
                    }
                    const mime = res.mimeType || 'image/jpeg';
                    const blob = new Blob([bytes], { type: mime });
                    await saveToCache(tempId, blob);
                    if (!isActiveGenerationRun(this, run)) return;
                    const objectUrl = URL.createObjectURL(blob);
                    const format = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
                    this.updateGroupImage(group.id, tempId, {
                        path: objectUrl,
                        format,
                        status: 'completed',
                        errorMessage: undefined,
                    }, run);
                } catch (err) {
                    if (!isActiveGenerationRun(this, run)) return;
                    const msg = err instanceof Error ? err.message : String(err);
                    this.updateGroupImage(group.id, tempId, {
                        status: 'failed',
                        errorMessage: msg,
                    }, run);
                }
            }
        },

        async generateMoss(
            frozenDraft: GeneratorConfig,
            frozenScratchpad: FrozenScratchpad,
            run: ActiveGenerationRun
        ) {
            const mossStore = useMossStore();
            // Pre-flight only cares about the draft + scratchpad; the style template never adds a prompt on its own.
            const mossPrompt = mergePromptSegment(
                frozenDraft.prompt,
                frozenScratchpad.positiveText,
                frozenScratchpad.positiveEnabled,
                frozenScratchpad.placement
            );
            const blockReason = mossStore.getPreFlightBlockReason(mossPrompt);
            if (blockReason) {
                throw new Error(blockReason);
            }

            const profile = mossStore.activeProfile;
            const isGeneric = profile.kind === 'gradio_generic';
            const effectiveBatch = isGeneric ? 1 : mossStore.batch;
            const modelId = isGeneric ? profile.id : MOSS_MODEL_ID;
            const modelName = isGeneric ? profile.name : MOSS_MODEL_NAME;

            const frozenMoss = {
                mode: mossStore.mode,
                steps: mossStore.steps,
                cfg: mossStore.cfg,
                width: mossStore.width,
                height: mossStore.height,
                batch: effectiveBatch,
                seed: mossStore.seed,
                endpointHost: mossStore.endpointHost,
            };

            // Art styles wrap the prompt (and negative) for every provider, HF Spaces included.
            const resolvedMoss = resolvePromptStrings(
                { ...frozenDraft, seed: frozenMoss.seed >= 0 ? frozenMoss.seed : -1 },
                frozenScratchpad
            );

            const groupConfig: PromptGroupConfig = {
                provider: 'moss',
                prompt: frozenDraft.prompt,
                negative: frozenDraft.negative,
                artStyle: frozenDraft.artStyle,
                model: modelId,
                guidanceScale: frozenMoss.cfg,
                width: frozenMoss.width,
                height: frozenMoss.height,
                language: 'en',
                mode: isGeneric ? undefined : frozenMoss.mode,
                steps: frozenMoss.steps,
                ...scratchpadRequestedFields(frozenScratchpad),
            };

            const group = this.findOrCreateGroup(groupConfig);
            run.group = group;
            this.selectedGroup = group;

            const requestId = crypto.randomUUID();
            const pendingIds: string[] = [];

            const snapshotTemplate: GenerationSnapshot = {
                version: 1,
                provider: 'moss',
                modelId,
                modelName,
                endpointLabel: frozenMoss.endpointHost,
                requested: {
                    prompt: frozenDraft.prompt,
                    negative: frozenDraft.negative,
                    artStyle: frozenDraft.artStyle,
                    language: 'en',
                    guidanceScale: frozenMoss.cfg,
                    width: frozenMoss.width,
                    height: frozenMoss.height,
                    useSeed: frozenMoss.seed >= 0,
                    requestedSeed: frozenMoss.seed,
                    count: frozenMoss.batch,
                    mode: isGeneric ? undefined : frozenMoss.mode,
                    steps: frozenMoss.steps,
                    ...scratchpadRequestedFields(frozenScratchpad),
                },
                resolved: {
                    prompt: resolvedMoss.prompt,
                    negative: resolvedMoss.negative,
                    effectiveGuidanceScale: frozenMoss.cfg,
                    effectiveSteps: frozenMoss.steps,
                    effectiveMode: isGeneric ? undefined : frozenMoss.mode,
                },
                capturedAt: new Date().toISOString(),
            };

            for (let i = 0; i < frozenMoss.batch && isActiveGenerationRun(this, run); i++) {
                const tempId = crypto.randomUUID();
                pendingIds.push(tempId);
                this.addImageToGroup(group.id, {
                    id: tempId,
                    seed: frozenMoss.seed,
                    seedSource: frozenMoss.seed >= 0 ? 'client' : 'unknown',
                    path: '',
                    createdAt: new Date(),
                    status: 'pending',
                    likes: 0,
                    format: 'webp',
                    snapshot: snapshotTemplate,
                }, run);
            }

            try {
                if (!isActiveGenerationRun(this, run)) return;
                const res = await mossStore.runGeneration({
                    requestId,
                    prompt: resolvedMoss.prompt,
                    negative: resolvedMoss.negative,
                    mode: frozenMoss.mode,
                    width: frozenMoss.width,
                    height: frozenMoss.height,
                    steps: frozenMoss.steps,
                    guidance: frozenMoss.cfg,
                    seed: frozenMoss.seed,
                    batch: frozenMoss.batch,
                });
                if (!isActiveGenerationRun(this, run)) return;

                if (res.cancelled) {
                    for (const id of pendingIds) {
                        this.updateGroupImage(group.id, id, {
                            status: 'failed',
                            errorMessage: 'Cancelled by user.',
                        }, run);
                    }
                    return;
                }

                for (let i = 0; i < pendingIds.length; i++) {
                    if (!isActiveGenerationRun(this, run)) return;
                    const id = pendingIds[i];
                    const item = res.images[i];
                    if (!item) {
                        this.updateGroupImage(group.id, id, {
                            status: 'failed',
                            errorMessage: 'Missing image item from Space response.',
                        }, run);
                        continue;
                    }
                    const binary = atob(item.base64);
                    const bytes = new Uint8Array(binary.length);
                    for (let j = 0; j < binary.length; j += 1) {
                        bytes[j] = binary.charCodeAt(j);
                    }
                    const mime = item.mimeType || 'image/webp';
                    const blob = new Blob([bytes], { type: mime });
                    await saveToCache(id, blob);
                    if (!isActiveGenerationRun(this, run)) return;
                    const objectUrl = URL.createObjectURL(blob);
                    this.updateGroupImage(group.id, id, {
                        seed: item.seed,
                        seedSource: 'server',
                        format: mime.includes('png') ? 'png' : 'webp',
                        path: objectUrl,
                        status: 'completed',
                        errorMessage: undefined,
                    }, run);
                }
            } catch (e) {
                if (!isActiveGenerationRun(this, run)) return;
                const msg = e instanceof Error ? e.message : String(e);
                for (const id of pendingIds) {
                    this.updateGroupImage(group.id, id, {
                        status: 'failed',
                        errorMessage: msg,
                    }, run);
                }
                throw e;
            }
        },

        async generateColabApi(
            frozenDraft: GeneratorConfig,
            frozenScratchpad: FrozenScratchpad,
            run: ActiveGenerationRun
        ) {
            const colabStore = useColabApiStore();
            // Pre-flight only cares about the draft + scratchpad; the style template never adds a prompt on its own.
            const draftPrompt = mergePromptSegment(
                frozenDraft.prompt,
                frozenScratchpad.positiveText,
                frozenScratchpad.positiveEnabled,
                frozenScratchpad.placement
            );
            const blockReason = colabStore.getPreFlightBlockReason(draftPrompt);
            if (blockReason) {
                throw new Error(blockReason);
            }

            // The persisted colabApi settings are the only source of truth for this provider.
            const settings = colabStore.settings;
            const requestedSeed = settings.seed;
            const pendingSeed = requestedSeed > 0 ? requestedSeed : -1;

            // Same draft -> scratchpad -> style resolution every provider uses.
            const resolved = resolvePromptStrings(
                {
                    ...frozenDraft,
                    model: COLAB_API_MODEL_ID,
                    width: settings.width,
                    height: settings.height,
                    guidanceScale: settings.cfg,
                    steps: settings.steps,
                    seed: pendingSeed,
                    useSeed: pendingSeed >= 0,
                },
                frozenScratchpad
            );

            const group = this.findOrCreateGroup({
                provider: 'colab',
                prompt: frozenDraft.prompt,
                negative: frozenDraft.negative,
                artStyle: frozenDraft.artStyle,
                model: COLAB_API_MODEL_ID,
                guidanceScale: settings.cfg,
                width: settings.width,
                height: settings.height,
                language: 'en',
                steps: settings.steps,
                mossVariant: settings.variant,
                samplerName: settings.samplerName,
                scheduler: settings.scheduler,
                enableSlg: settings.enableSlg,
                ...scratchpadRequestedFields(frozenScratchpad),
            });
            run.group = group;
            this.selectedGroup = group;

            const baseSnapshot: GenerationSnapshot = {
                version: 1,
                provider: 'colab',
                modelId: COLAB_API_MODEL_ID,
                modelName: COLAB_API_MODEL_NAME,
                endpointLabel: COLAB_API_ENDPOINT_LABEL,
                requested: {
                    prompt: frozenDraft.prompt,
                    negative: frozenDraft.negative,
                    artStyle: frozenDraft.artStyle,
                    language: 'en',
                    guidanceScale: settings.cfg,
                    width: settings.width,
                    height: settings.height,
                    useSeed: pendingSeed >= 0,
                    requestedSeed,
                    count: 1,
                    steps: settings.steps,
                    colabVariant: settings.variant,
                    samplerName: settings.samplerName,
                    scheduler: settings.scheduler,
                    enableSlg: settings.enableSlg,
                    ...scratchpadRequestedFields(frozenScratchpad),
                },
                resolved: {
                    prompt: resolved.prompt,
                    negative: resolved.negative,
                    effectiveGuidanceScale: settings.cfg,
                    effectiveSteps: settings.steps,
                },
                capturedAt: new Date().toISOString(),
            };

            const tempId = crypto.randomUUID();
            this.addImageToGroup(group.id, {
                id: tempId,
                seed: pendingSeed,
                seedSource: pendingSeed >= 0 ? 'client' : 'unknown',
                path: '',
                createdAt: new Date(),
                status: 'pending',
                likes: 0,
                format: 'png',
                snapshot: baseSnapshot,
            }, run);

            try {
                if (!isActiveGenerationRun(this, run)) return;
                const res = await colabStore.generate({
                    prompt: resolved.prompt,
                    negativePrompt: resolved.negative,
                });
                if (!isActiveGenerationRun(this, run)) return;

                const item = res.images[0];
                if (!item) {
                    throw new Error('Colab API returned no image.');
                }

                const bytes = decodeBase64Bytes(item.base64);
                const mime = item.mimeType || 'image/png';
                const blob = new Blob([bytes], { type: mime });
                await saveToCache(tempId, blob);
                if (!isActiveGenerationRun(this, run)) return;
                const objectUrl = URL.createObjectURL(blob);
                const workerSeed = typeof res.actual?.seed === 'number' ? res.actual.seed : null;
                const reportedActual = reportedColabActual(res.actual);

                this.updateGroupImage(group.id, tempId, {
                    path: objectUrl,
                    format: mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg',
                    status: 'completed',
                    errorMessage: undefined,
                    // A worker-reported seed is server truth; without one the seed stays unknown.
                    ...(workerSeed !== null
                        ? { seed: workerSeed, seedSource: 'server' as const }
                        : { seed: pendingSeed, seedSource: 'unknown' as const }),
                    snapshot: {
                        ...baseSnapshot,
                        resolved: {
                            prompt: resolved.prompt,
                            negative: resolved.negative,
                            effectiveGuidanceScale: res.actual?.cfg ?? settings.cfg,
                            effectiveSteps: res.actual?.steps ?? settings.steps,
                        },
                        ...(reportedActual ? { actual: reportedActual } : {}),
                    },
                }, run);
            } catch (e) {
                if (!isActiveGenerationRun(this, run)) return;
                const msg = e instanceof Error ? e.message : String(e);
                this.updateGroupImage(group.id, tempId, {
                    status: 'failed',
                    errorMessage: msg,
                }, run);
                throw e;
            }
        },

        async cancelActiveGeneration() {
            const run = activeGenerationRuns.get(this);
            if (!run) {
                if (this.selectedGroup) {
                    for (const img of this.selectedGroup.images) {
                        if (img.status === 'pending') {
                            img.status = 'failed';
                            img.errorMessage = 'Cancelled by user.';
                        }
                    }
                }
                this.isGenerating = false;
                return true;
            }
            if (run.cancelled) return true;

            if (run.group) {
                for (const img of run.group.images) {
                    if (img.status === 'pending') {
                        this.updateGroupImage(run.group.id, img.id, {
                            status: 'failed',
                            errorMessage: 'Cancelled by user.',
                        }, run);
                    }
                }
            }

            // Invalidate before awaiting provider cancellation so late callbacks cannot mutate this run.
            run.cancelled = true;
            let cancelled = false;
            if (run.provider === 'moss') {
                const mossStore = useMossStore();
                cancelled = await mossStore.cancelGeneration();
                if (activeGenerationRuns.get(this) === run) {
                    activeGenerationRuns.delete(this);
                    this.isGenerating = false;
                }
                return cancelled || true;
            }
            if (run.provider === 'colab') {
                const colabStore = useColabApiStore();
                cancelled = await colabStore.cancelGenerate();
                if (activeGenerationRuns.get(this) === run) {
                    activeGenerationRuns.delete(this);
                    this.isGenerating = false;
                }
                return cancelled || true;
            }
            // Other providers do not expose an abort signal; invalidate their client-side results instead.
            if (activeGenerationRuns.get(this) === run) {
                activeGenerationRuns.delete(this);
                this.isGenerating = false;
            }
            return cancelled || true;
        },

        applyInspectorPrompt(promptText: string) {
            this.config.prompt = promptText;
        },

        applyInspectorSettings(record: InspectedRecord) {
            const updates: Partial<GeneratorConfig> = {
                prompt: record.displayPrompt,
                negative: record.negativePrompt,
            };
            if (record.provider === 'proxy' || record.provider === 'pollinations' || record.provider === 'freellm' || record.provider === 'moss' || record.provider === 'colab') {
                updates.provider = record.provider;
            }
            if (record.provider === 'freellm') {
                const freellmStore = useFreellmStore();
                if (record.modelId) {
                    if (freellmStore.modelOptions.some((m) => m.modelId === record.modelId)) {
                        freellmStore.selectedModelId = record.modelId;
                        freellmStore.customModelId = '';
                    } else {
                        freellmStore.customModelId = record.modelId;
                    }
                }
                if (record.artStyle) updates.artStyle = record.artStyle;
                if (record.language) updates.language = record.language;
                if (typeof record.width === 'number') updates.width = record.width;
                if (typeof record.height === 'number') updates.height = record.height;
            } else if (record.provider === 'moss') {
                const mossStore = useMossStore();
                if (record.modelId && mossStore.profiles.some((p) => p.id === record.modelId)) {
                    mossStore.selectProfile(record.modelId);
                }
                if (record.mode) mossStore.setMode(record.mode);
                if (typeof record.steps === 'number') mossStore.setSteps(record.steps);
                if (typeof record.guidanceScale === 'number') mossStore.setCfg(record.guidanceScale);
                if (typeof record.width === 'number' && typeof record.height === 'number') {
                    mossStore.setDimensions(record.width, record.height);
                }
                mossStore.setSeed(typeof record.seed === 'number' ? record.seed : -1);
            } else if (record.provider === 'colab') {
                const colabStore = useColabApiStore();
                if (typeof record.width === 'number') colabStore.width = record.width;
                if (typeof record.height === 'number') colabStore.height = record.height;
                if (typeof record.steps === 'number') colabStore.steps = record.steps;
                if (typeof record.guidanceScale === 'number') colabStore.cfg = record.guidanceScale;
                if (record.colabVariant) colabStore.variant = record.colabVariant;
                if (record.samplerName) colabStore.samplerName = record.samplerName as ColabMossSampler;
                if (record.scheduler) colabStore.scheduler = record.scheduler as ColabMossScheduler;
                if (typeof record.enableSlg === 'boolean') colabStore.enableSlg = record.enableSlg;
                if (typeof record.seed === 'number' && record.seed >= 0) colabStore.seed = record.seed;
                // Provider 'colab' always forces COLAB_API_MODEL_ID at generate time; leaving
                // config.model alone keeps the previous proxy model valid after switching back.
                if (record.artStyle) updates.artStyle = record.artStyle;
            } else if (record.provider === 'pollinations') {
                const pollinationsStore = usePollinationsStore();
                if (record.modelId) {
                    if (pollinationsStore.availableModels.some((m) => m.id === record.modelId)) {
                        pollinationsStore.modelId = record.modelId;
                        pollinationsStore.customModelId = '';
                    } else {
                        pollinationsStore.customModelId = record.modelId;
                    }
                }
                if (record.artStyle) updates.artStyle = record.artStyle;
                if (record.language) updates.language = record.language;
                if (typeof record.width === 'number') updates.width = record.width;
                if (typeof record.height === 'number') updates.height = record.height;
                if (typeof record.seed === 'number' && record.seed >= 0) {
                    updates.seed = record.seed;
                    updates.useSeed = true;
                } else {
                    updates.seed = -1;
                    updates.useSeed = false;
                }
            } else {
                if (record.modelId) {
                    updates.model = (LEGACY_COLAB_MODEL_IDS as readonly string[]).includes(record.modelId)
                        ? COLAB_MOSS_MODEL_ID
                        : record.modelId;
                }
                if (record.artStyle) updates.artStyle = record.artStyle;
                if (record.language) updates.language = record.language;
                if (typeof record.guidanceScale === 'number') updates.guidanceScale = record.guidanceScale;
                if (typeof record.steps === 'number') updates.steps = record.steps;
                if (typeof record.loraStrength === 'number') updates.loraStrength = record.loraStrength;
                if (typeof record.autoTrigger === 'boolean') updates.autoTrigger = record.autoTrigger;
                if (record.colabVariant) updates.mossVariant = record.colabVariant;
                if (record.samplerName) updates.samplerName = record.samplerName as ColabMossSampler;
                if (record.scheduler) updates.scheduler = record.scheduler as ColabMossScheduler;
                if (typeof record.enableSlg === 'boolean') updates.enableSlg = record.enableSlg;
                if (record.loraFilename !== undefined) updates.loraFilename = record.loraFilename;
                if (typeof record.width === 'number') updates.width = record.width;
                if (typeof record.height === 'number') updates.height = record.height;
                if (typeof record.seed === 'number' && record.seed >= 0) {
                    updates.seed = record.seed;
                    updates.useSeed = true;
                } else {
                    updates.seed = -1;
                    updates.useSeed = false;
                }
            }
            this.config = { ...this.config, ...updates };
            if ((this.config.provider || 'proxy') === 'proxy') {
                if (isColabNotebookModel(this.config.model)) {
                    this.saveColabModelSettings(this.config.model);
                }
                useModelsStore().syncActiveNotebookModel(this.config.model);
            }
        },

        restore(group: PromptGroup, image?: GeneratedImage) {
            // Explicit restore helper (does not trigger generation)
            const updates: Partial<GeneratorConfig> = {
                ...group.config,
                provider: group.config.provider || 'proxy',
            };
            if (image && image.seed >= 0) {
                updates.seed = image.seed;
                updates.useSeed = true;
            }
            this.config = {
                ...this.config,
                ...updates,
            };
            this.selectedGroup = group;
            if (image) {
                this.selectedImage = image;
            }
        },

        findImageById(imageId: string): GeneratedImage | undefined {
            if (this.selectedGroup) {
                const inSelected = this.selectedGroup.images.find(i => i.id === imageId);
                if (inSelected) return inSelected;
            }
            for (const group of this.promptGroups) {
                const found = group.images.find(i => i.id === imageId);
                if (found) return found;
            }
            return undefined;
        },

        likeImage(imageId: string) {
            const img = this.findImageById(imageId);
            if (img) {
                img.likes = (img.likes || 0) + 1;
            }
        },

        unlikeImage(imageId: string) {
            const img = this.findImageById(imageId);
            if (img && img.likes > 0) {
                img.likes--;
            }
        },

        resetLikes(imageId: string) {
            const img = this.findImageById(imageId);
            if (img) {
                img.likes = 0;
            }
        },

        toggleFavoriteImage(imageId: string) {
            const img = this.findImageById(imageId);
            if (img) {
                img.likes = img.likes > 0 ? 0 : 1;
            }
        }
    }
});
