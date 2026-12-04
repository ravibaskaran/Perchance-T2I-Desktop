import type { GeneratorConfig, GeneratedImage, PromptGroup } from '../stores/generatorStore';
import type { ScratchpadPlacement } from '../stores/scratchpadStore';

export type ProviderId = 'proxy' | 'pollinations' | 'freellm' | 'moss' | 'colab';
export type MossMode = 'draft_3step' | 'fast_6step' | 'quality_cfg';
export type SeedSource = 'client' | 'server' | 'embedded' | 'user_confirmed' | 'unknown';
export type SnapshotProvenance = 'embedded' | 'user_confirmed' | 'unknown';

export interface GenerationSnapshot {
    version: 1;
    provider: ProviderId;
    modelId: string;
    modelName: string;
    endpointLabel: string;
    provenance?: SnapshotProvenance;
    metadataNote?: string;
    requested: {
        prompt: string;
        negative: string;
        artStyle?: string;
        language: string;
        guidanceScale: number;
        width: number;
        height: number;
        useSeed: boolean;
        requestedSeed: number;
        count: number;
        mode?: MossMode;
        steps?: number;
        loraStrength?: number;
        autoTrigger?: boolean;
        colabVariant?: 'sft' | 'base';
        samplerName?: string;
        scheduler?: string;
        enableSlg?: boolean;
        loraFilename?: string;
        workflowMode?: 't2i' | 'edit';
        scratchpadPositive?: string;
        scratchpadNegative?: string;
        scratchpadPlacement?: ScratchpadPlacement;
        /** Sample folder used as reference-image feed for this image, if any. */
        sampleFolderPath?: string;
        sampleFileNames?: string[];
    };
    resolved: {
        prompt: string;
        negative: string;
        translatedFromLanguage?: string;
        effectiveGuidanceScale: number;
        effectiveSteps?: number;
        effectiveMode?: MossMode;
    };
    /** Worker-reported values from providers that echo what actually ran. Additive and optional. */
    actual?: {
        seed: number | null;
        steps: number;
        cfg: number;
        samplerName: string;
        scheduler: string;
        width: number;
        height: number;
        variant: 'sft' | 'base';
        enableSlg: boolean;
    };
    capturedAt: string;
}

export interface InspectedRecord {
    sourceKind: 'snapshot' | 'legacy' | 'file';
    recordId: string;
    filePath?: string;
    displayPrompt: string;
    resolvedPrompt?: string;
    negativePrompt: string;
    resolvedNegative?: string;
    translatedFromLanguage?: string;
    provider: ProviderId | 'unknown';
    providerLabel: string;
    /** Raw endpoint label from the file, when the chunk carries one. */
    endpointLabel?: string;
    provenance?: SnapshotProvenance;
    metadataNote?: string;
    modelId?: string;
    modelName: string;
    artStyle?: string;
    language?: string;
    mode?: MossMode;
    steps?: number;
    loraStrength?: number;
    autoTrigger?: boolean;
    colabVariant?: 'sft' | 'base';
    samplerName?: string;
    scheduler?: string;
    enableSlg?: boolean;
    loraFilename?: string;
    workflowMode?: 't2i' | 'edit';
    guidanceScale?: number;
    width?: number;
    height?: number;
    seed?: number;
    seedSource?: SeedSource;
    createdAt?: string;
    status?: 'pending' | 'completed' | 'failed';
    errorMessage?: string;
    scratchpadPositive?: string;
    scratchpadNegative?: string;
    scratchpadPlacement?: ScratchpadPlacement;
    sampleFolderPath?: string;
    sampleFileNames?: string[];
    /** Worker-reported values carried through from the snapshot. */
    actual?: GenerationSnapshot['actual'];
}

export interface RestoreCompatibility {
    compatible: boolean;
    warnings: string[];
}

export function normalizeMossMode(value: string | undefined | null): MossMode {
    if (value === 'draft_3step' || value === 'fast_6step' || value === 'quality_cfg') {
        return value;
    }
    return 'fast_6step';
}

export function formatMossModeLabel(mode: MossMode): string {
    switch (mode) {
        case 'draft_3step':
            return 'Draft (3 steps)';
        case 'fast_6step':
            return 'Fast (6 steps)';
        case 'quality_cfg':
            return 'Quality (custom)';
    }
}

export function formatProviderLabel(provider: ProviderId | 'unknown', endpointLabel?: string): string {
    if (provider === 'moss') {
        return endpointLabel ? `HF Spaces (${endpointLabel})` : 'HF Spaces';
    }
    if (provider === 'pollinations') {
        return endpointLabel ? `Pollinations Direct (${endpointLabel})` : 'Pollinations Direct';
    }
    if (provider === 'freellm') {
        return endpointLabel ? `FreeLLMAPI (${endpointLabel})` : 'FreeLLMAPI';
    }
    if (provider === 'colab') {
        return 'Colab API (app-owned T4)';
    }
    if (provider === 'proxy') {
        return endpointLabel ? `Community Proxy / Custom (${endpointLabel})` : 'Community Proxy / Custom';
    }
    return endpointLabel || 'Unknown Provider';
}

export function buildInspectionRecord(
    group: PromptGroup | null,
    image: GeneratedImage | null,
    resolveModelName: (id: string) => string = (id) => id
): InspectedRecord | null {
    if (!group && !image) return null;

    if (image?.snapshot) {
        const snap = image.snapshot;
        return {
            sourceKind: 'snapshot',
            recordId: image.id,
            displayPrompt: snap.requested.prompt,
            resolvedPrompt: snap.resolved.prompt,
            negativePrompt: snap.requested.negative,
            resolvedNegative: snap.resolved.negative,
            translatedFromLanguage: snap.resolved.translatedFromLanguage,
            provider: snap.provider,
            providerLabel: formatProviderLabel(snap.provider, snap.endpointLabel),
            endpointLabel: snap.endpointLabel,
            provenance: snap.provenance,
            metadataNote: snap.metadataNote,
            modelId: snap.modelId,
            modelName: snap.modelName,
            artStyle: snap.requested.artStyle,
            language: snap.requested.language,
            mode: snap.resolved.effectiveMode ?? snap.requested.mode,
            steps: snap.resolved.effectiveSteps ?? snap.requested.steps,
            loraStrength: snap.requested.loraStrength,
            autoTrigger: snap.requested.autoTrigger,
            colabVariant: snap.requested.colabVariant,
            samplerName: snap.requested.samplerName,
            scheduler: snap.requested.scheduler,
            enableSlg: snap.requested.enableSlg,
            loraFilename: snap.requested.loraFilename,
            workflowMode: snap.requested.workflowMode,
            guidanceScale: snap.resolved.effectiveGuidanceScale,
            width: snap.requested.width,
            height: snap.requested.height,
            seed: image.seed,
            seedSource: image.seedSource ?? 'unknown',
            createdAt: snap.capturedAt || String(image.createdAt),
            status: image.status,
            errorMessage: image.errorMessage,
            scratchpadPositive: snap.requested.scratchpadPositive,
            scratchpadNegative: snap.requested.scratchpadNegative,
            scratchpadPlacement: snap.requested.scratchpadPlacement,
            sampleFolderPath: snap.requested.sampleFolderPath,
            sampleFileNames: snap.requested.sampleFileNames,
            actual: snap.actual,
        };
    }

    if (!group) return null;

    // Legacy PromptGroup record from prior app versions without per-image snapshot
    const cfg = group.config;
    const inferredProvider: ProviderId =
        cfg.provider === 'moss' || cfg.provider === 'colab' ? cfg.provider : 'proxy';
    const modelName = cfg.model ? resolveModelName(cfg.model) : 'Unknown Model';
    const createdRaw = image?.createdAt ?? group.createdAt;
    const createdAt = createdRaw instanceof Date ? createdRaw.toISOString() : String(createdRaw || '');

    return {
        sourceKind: 'legacy',
        recordId: image?.id ?? group.id,
        displayPrompt: cfg.prompt ?? '',
        negativePrompt: cfg.negative ?? '',
        provider: inferredProvider,
        providerLabel: formatProviderLabel(inferredProvider),
        modelId: cfg.model,
        modelName,
        artStyle: cfg.artStyle,
        language: cfg.language,
        mode: cfg.mode,
        steps: cfg.steps,
        loraStrength: cfg.loraStrength,
        autoTrigger: cfg.autoTrigger,
        guidanceScale: cfg.guidanceScale,
        width: cfg.width,
        height: cfg.height,
        seed: image?.seed,
        seedSource: image ? 'unknown' : undefined,
        createdAt,
        status: image?.status,
        errorMessage: image?.errorMessage,
        scratchpadPositive: cfg.scratchpadPositive,
        scratchpadNegative: cfg.scratchpadNegative,
        scratchpadPlacement: cfg.scratchpadPlacement,
    };
}

export function checkRestoreCompatibility(
    record: InspectedRecord,
    targetProvider: ProviderId
): RestoreCompatibility {
    const warnings: string[] = [];
    if (record.provider === 'moss' && targetProvider === 'proxy') {
        warnings.push('MOSS mode and steps are not used by Community Proxy / Custom models.');
    }
    if (record.provider === 'proxy' && targetProvider === 'moss') {
        if (record.artStyle && record.artStyle !== 'No Style') {
            warnings.push(`Art style "${record.artStyle}" is not applied by HF MOSS Space.`);
        }
        if (record.language && record.language !== 'en') {
            warnings.push(`Language "${record.language}" auto-translation is ignored by HF MOSS Space.`);
        }
    }
    return {
        compatible: warnings.length === 0,
        warnings,
    };
}

export function isDraftEqualToRecord(
    record: InspectedRecord,
    config: GeneratorConfig,
    mossDraft?: { mode: MossMode; steps: number; cfg: number; width: number; height: number; seed: number }
): boolean {
    if (config.prompt !== record.displayPrompt) return false;
    if (config.negative !== record.negativePrompt) return false;

    const recordSeed = typeof record.seed === 'number' && record.seed >= 0 ? record.seed : -1;
    if (record.provider === 'moss' && mossDraft) {
        if (config.provider !== 'moss') return false;
        if (record.mode && mossDraft.mode !== record.mode) return false;
        if (typeof record.steps === 'number' && mossDraft.steps !== record.steps) return false;
        if (typeof record.guidanceScale === 'number' && Math.abs(mossDraft.cfg - record.guidanceScale) > 0.05) return false;
        if (typeof record.width === 'number' && mossDraft.width !== record.width) return false;
        if (typeof record.height === 'number' && mossDraft.height !== record.height) return false;
        if (mossDraft.seed !== recordSeed) return false;
        return true;
    }

    if (record.provider === 'proxy' && config.provider !== 'proxy') return false;
    if (record.provider === 'pollinations' && config.provider !== 'pollinations') return false;
    if (record.provider === 'freellm' && config.provider !== 'freellm') return false;
    if (record.provider === 'colab' && config.provider !== 'colab') return false;
    if (record.modelId && config.model !== record.modelId) return false;
    if (record.artStyle && config.artStyle !== record.artStyle) return false;
    if (record.language && config.language !== record.language) return false;
    if (typeof record.steps === 'number' && typeof config.steps === 'number' && config.steps !== record.steps) return false;
    if (typeof record.loraStrength === 'number' && typeof config.loraStrength === 'number' && Math.abs(config.loraStrength - record.loraStrength) > 0.01) return false;
    if (typeof record.autoTrigger === 'boolean' && typeof config.autoTrigger === 'boolean' && config.autoTrigger !== record.autoTrigger) return false;
    if (record.colabVariant && config.mossVariant !== record.colabVariant) return false;
    if (record.samplerName && config.samplerName !== record.samplerName) return false;
    if (record.scheduler && config.scheduler !== record.scheduler) return false;
    if (typeof record.enableSlg === 'boolean' && typeof config.enableSlg === 'boolean' && config.enableSlg !== record.enableSlg) return false;
    if (record.loraFilename && config.loraFilename !== record.loraFilename) return false;
    if (typeof record.guidanceScale === 'number' && Math.abs(config.guidanceScale - record.guidanceScale) > 0.05) return false;
    if (typeof record.width === 'number' && config.width !== record.width) return false;
    if (typeof record.height === 'number' && config.height !== record.height) return false;

    if (recordSeed >= 0) {
        if (!config.useSeed || config.seed !== recordSeed) return false;
    } else if (config.useSeed) {
        return false;
    }
    return true;
}
