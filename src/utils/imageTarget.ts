import {
    COLAB_PEPPER0_MODEL_ID,
    COLAB_PEPPER0_ORIGIN,
    useModelsStore,
} from '../stores/modelsStore';
import { COLAB_MOSS_MODEL_ID } from './colabRegistry';
import { useGeneratorStore } from '../stores/generatorStore';
import { usePollinationsStore } from '../stores/pollinationsStore';
import { useFreellmStore } from '../stores/freellmStore';
import { useMossStore } from '../stores/mossStore';
import { MOSS_DEFAULT_BASE_URL, MOSS_MODEL_ID } from './mossLogic';
import { PROFILE_KEYS, type PromptProfileKind } from './promptProfiles';

export type ImageProviderId = 'proxy' | 'pollinations' | 'freellm' | 'moss' | 'colab';

export interface ImageTarget {
    provider: ImageProviderId;
    /** Effective model id, blank whenever it could carry user-controlled or sensitive text. */
    modelId: string;
    safeLabel: string;
    profileKey: string;
    kind: PromptProfileKind;
    isVerified: boolean;
    isGeneric: boolean;
}

/** Store-agnostic view of every input that selects the real generation target. */
export interface ImageTargetSnapshot {
    provider: string;
    generatorModel: string;
    customModels: ReadonlyArray<{ id: string; url: string }>;
    builtInProxyModelIds: readonly string[];
    pollinations: {
        modelId: string;
        customModelId: string;
        knownModelIds: readonly string[];
    };
    freellm: {
        selectedModelId: string;
        customModelId: string;
    };
    moss: {
        baseUrl: string;
        profileKind: string;
    };
}

// Catalog ids legitimately contain "/" and "@". Anything with whitespace, controls,
// backslashes, "..", a URL scheme or query delimiters is treated as untrusted text.
const SAFE_MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9._@/-]{0,119}$/;

export function sanitizeModelId(raw: string): string {
    const id = String(raw ?? '').trim();
    if (!id || id.length > 120) return '';
    if (id.includes('..') || id.includes('\\')) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(id)) return '';
    if (/[?#&=]/.test(id)) return '';
    return SAFE_MODEL_ID.test(id) ? id : '';
}

function originOf(raw: string): string {
    try {
        return new URL(String(raw ?? '').trim()).origin;
    } catch {
        return '';
    }
}

function isLocalCustomEndpointUrl(raw: string): boolean {
    return originOf(raw) !== '' && originOf(raw) === COLAB_PEPPER0_ORIGIN;
}

function isDefaultMossSpace(raw: string): boolean {
    return originOf(raw) !== '' && originOf(raw) === originOf(MOSS_DEFAULT_BASE_URL);
}

function normalizeProvider(raw: string): ImageProviderId {
    return raw === 'pollinations' || raw === 'freellm' || raw === 'moss' || raw === 'colab' ? raw : 'proxy';
}

function genericTarget(provider: ImageProviderId, safeLabel: string): ImageTarget {
    return {
        provider,
        modelId: '',
        safeLabel,
        profileKey: PROFILE_KEYS.generic,
        kind: 'generic',
        isVerified: false,
        isGeneric: true,
    };
}

function verifiedTarget(
    provider: ImageProviderId,
    modelId: string,
    safeLabel: string,
    profileKey: string,
    kind: 'exact' | 'family',
): ImageTarget {
    return { provider, modelId, safeLabel, profileKey, kind, isVerified: true, isGeneric: false };
}

export function resolveImageTarget(snapshot: ImageTargetSnapshot): ImageTarget {
    const provider = normalizeProvider(snapshot.provider);

    if (provider === 'pollinations') {
        if (snapshot.pollinations.customModelId.trim()) {
            return genericTarget('pollinations', 'Custom Pollinations model (unverified)');
        }
        const modelId = sanitizeModelId(snapshot.pollinations.modelId.trim() || 'flux');
        if (!modelId || !snapshot.pollinations.knownModelIds.includes(modelId)) {
            return genericTarget('pollinations', 'Pollinations image API (unlisted model)');
        }
        return verifiedTarget(
            'pollinations',
            modelId,
            'Pollinations image API',
            PROFILE_KEYS.pollinationsImage,
            'family',
        );
    }

    if (provider === 'freellm') {
        if (snapshot.freellm.customModelId.trim()) {
            return genericTarget('freellm', 'FreeLLMAPI image model (custom, unverified)');
        }
        const selected = snapshot.freellm.selectedModelId.trim();
        // `auto` picks the real image model per request, so no model identity can be frozen here.
        if (!selected || selected === 'auto') {
            return genericTarget('freellm', 'FreeLLMAPI image router (model chosen per request)');
        }
        const modelId = sanitizeModelId(selected);
        if (!modelId) {
            return genericTarget('freellm', 'FreeLLMAPI image model (unverified)');
        }
        return verifiedTarget('freellm', modelId, 'FreeLLMAPI image model', PROFILE_KEYS.freeLlmImage, 'family');
    }

    if (provider === 'moss') {
        // The 9-argument kind alone is not proof: only the default Space host is MOSS-Image-SFT.
        if (snapshot.moss.profileKind === 'moss_9arg' && isDefaultMossSpace(snapshot.moss.baseUrl)) {
            return verifiedTarget('moss', MOSS_MODEL_ID, 'MOSS-Image-SFT Hugging Face Space', PROFILE_KEYS.mossImage, 'family');
        }
        return genericTarget('moss', 'Hugging Face Space image endpoint (model not verified)');
    }

    if (provider === 'colab') {
        // The prompt profile registry has no Colab API entry yet, so stay honest: unverified.
        return genericTarget('colab', 'Colab API MOSS-Image');
    }

    const generatorModel = snapshot.generatorModel.trim();
    const customModel = snapshot.customModels.find((model) => model.id === generatorModel);
    if (customModel) {
        if (customModel.id === COLAB_MOSS_MODEL_ID) {
            return verifiedTarget(
                'proxy',
                COLAB_MOSS_MODEL_ID,
                'Google Colab ComfyUI workflow (MOSS-Image SFT/Base)',
                PROFILE_KEYS.colabMoss,
                'exact',
            );
        }
        if (customModel.id === COLAB_PEPPER0_MODEL_ID) {
            return verifiedTarget(
                'proxy',
                COLAB_PEPPER0_MODEL_ID,
                'Colab JANKU v5 + Pepper0 notebook (manual, unverified)',
                PROFILE_KEYS.colabPepper0,
                'exact',
            );
        }
        if (isLocalCustomEndpointUrl(customModel.url)) {
            return genericTarget('proxy', 'Local custom endpoint');
        }
        // Custom ids, names and URLs are user text and may carry secrets, so none of them travel.
        return genericTarget('proxy', 'Custom HTTP image endpoint (model unknown)');
    }
    if (!generatorModel) {
        return genericTarget('proxy', 'Unknown image model');
    }
    if (snapshot.builtInProxyModelIds.includes(generatorModel)) {
        const modelId = sanitizeModelId(generatorModel);
        if (modelId) {
            return verifiedTarget('proxy', modelId, 'Community proxy worker', PROFILE_KEYS.proxyWorker, 'family');
        }
    }
    return genericTarget('proxy', 'Unknown image model');
}

export function readImageTargetSnapshot(): ImageTargetSnapshot {
    const generator = useGeneratorStore();
    const models = useModelsStore();
    const pollinations = usePollinationsStore();
    const freellm = useFreellmStore();
    const moss = useMossStore();
    return {
        provider: generator.config.provider,
        generatorModel: generator.config.model,
        customModels: models.customModels.map((model) => ({ id: model.id, url: model.url })),
        builtInProxyModelIds: models.builtInModels.map((model) => model.id),
        pollinations: {
            modelId: pollinations.modelId,
            customModelId: pollinations.customModelId,
            knownModelIds: pollinations.availableModels.map((model) => model.id),
        },
        freellm: {
            selectedModelId: freellm.selectedModelId,
            customModelId: freellm.customModelId,
        },
        moss: {
            baseUrl: moss.activeProfile.baseUrl || moss.spaceBaseUrl,
            profileKind: moss.activeProfile.kind,
        },
    };
}

export function resolveActiveImageTarget(): ImageTarget {
    return resolveImageTarget(readImageTargetSnapshot());
}

/** The only target text allowed into the outbound payload. */
export function buildSafeTargetContext(target: ImageTarget): string {
    return `provider: ${target.provider}; model: ${target.safeLabel}`;
}
