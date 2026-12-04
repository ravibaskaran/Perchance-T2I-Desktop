import { defineStore } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { models as builtInModelList, type ModelInfo } from '../constants/models';
import { isTauri } from '../utils/saveImage';
import {
    COLAB_CAPABILITY_REGISTRY,
    COLAB_MOSS_MODEL_ID,
    COLAB_PEPPER0_MODEL_ID as REGISTRY_JANKU_ID,
    getColabCapability,
    validateColabDescriptor,
    type ColabCapabilityDescriptor,
    type ColabExecutionMode,
    type ColabMossVariant,
} from '../utils/colabRegistry';
import type { MossTokenStatus } from './mossStore';

export type ResponseOutputType = 'json' | 'image';
export type ColabHealthStatus = 'unknown' | 'checking' | 'online' | 'standby' | 'offline';
export type ColabCacheStatus = 'miss' | 'partial' | 'warm' | 'unknown';
export type ColabSessionOwnership = 'unknown' | 'app_owned' | 'user_owned';

export interface ColabEligibilityInfo {
    tier: string;
    hasComputeUnits: boolean | null;
    headlessPermitted: boolean;
    detail: string;
}

export const COLAB_PEPPER0_MODEL_ID = REGISTRY_JANKU_ID;
export { COLAB_MOSS_MODEL_ID };
export const COLAB_PEPPER0_SCRIPT = 'run_pepper0_colab_api.bat';
export const COLAB_PEPPER0_PORT = 2504;
export const COLAB_PEPPER0_ORIGIN = 'http://127.0.0.1:2504';

export const LEGACY_COLAB_MODEL_IDS = [
    'colab-zimage-turbo',
    'colab-qwen-image-2-1',
    'colab-minimax-h3-image',
] as const;

export const LEGACY_COLAB_MODEL_NAMES: Record<string, string> = {
    'colab-zimage-turbo': 'Colab Z-Image-Turbo (Legacy)',
    'colab-qwen-image-2-1': 'Colab Qwen-Image-2.1 (Legacy)',
    'colab-minimax-h3-image': 'Colab MiniMax H3-Image (Legacy)',
};

export function isColabLocalUrl(url?: string): boolean {
    if (!url) return false;
    return /(?:127\.0\.0\.1|localhost):2504\b/i.test(url);
}

export function getColabOrigin(url?: string): string | null {
    if (!url || !isColabLocalUrl(url)) return null;
    try {
        return new URL(url).origin;
    } catch {
        return null;
    }
}

export function getColabScriptForUrl(url?: string): string | null {
    if (!isColabLocalUrl(url)) return null;
    return COLAB_PEPPER0_SCRIPT;
}

export function getColabPortForUrl(url?: string): number | null {
    if (!isColabLocalUrl(url)) return null;
    return COLAB_PEPPER0_PORT;
}

let colabListenersInitialized = false;
let colabExecutionQueue: Promise<void> = Promise.resolve();

export interface CustomModel {
    id: string;
    name: string;
    url: string;
    method: 'POST' | 'GET';
    headers: string;
    payload: string;
    responseType: ResponseOutputType;
    imageField: string;
    errorField: string;
    cfgMultiplier?: number;
    enabled: boolean;
    isBuiltIn: false;
}

export interface ModelPreset {
    id: string;
    label: string;
    model: Omit<CustomModel, 'isBuiltIn'>;
}

export interface SelectableModel {
    id: string;
    name: string;
    isBuiltIn: boolean;
    isNew?: boolean;
    deprecated?: boolean;
    sfwOnly?: boolean;
    note?: string;
    url?: string;
}

export const MODEL_PRESETS: ModelPreset[] = [
    {
        id: COLAB_PEPPER0_MODEL_ID,
        label: 'Colab JANKU v5 + Pepper0 (:2504)',
        model: {
            id: COLAB_PEPPER0_MODEL_ID,
            name: 'Colab JANKU v5 + Pepper0',
            url: `${COLAB_PEPPER0_ORIGIN}/api/generate`,
            method: 'POST',
            headers: JSON.stringify(
                {
                    'Content-Type': 'application/json',
                },
                null,
                2
            ),
            payload: JSON.stringify(
                {
                    positive_prompt: '{prompt}',
                    negative_prompt: '{negative}',
                    width: '__WIDTH__',
                    height: '__HEIGHT__',
                    steps: '__STEPS__',
                    cfg: '__CFG__',
                    seed: '__SEED__',
                    lora_strength: '__LORA_STRENGTH__',
                    auto_trigger: '__AUTO_TRIGGER__',
                    response_format: 'b64_json',
                },
                null,
                2
            )
                .replace('"__WIDTH__"', '{width}')
                .replace('"__HEIGHT__"', '{height}')
                .replace('"__STEPS__"', '{steps}')
                .replace('"__CFG__"', '{cfg}')
                .replace('"__SEED__"', '{seed}')
                .replace('"__LORA_STRENGTH__"', '{lora_strength}')
                .replace('"__AUTO_TRIGGER__"', '{auto_trigger}'),
            responseType: 'json',
            imageField: 'b64_json',
            errorField: 'detail',
            enabled: true,
        },
    },
    {
        id: COLAB_MOSS_MODEL_ID,
        label: 'Colab MOSS-Image (:2504 / Browser Notebook)',
        model: {
            id: COLAB_MOSS_MODEL_ID,
            name: 'Colab MOSS-Image',
            url: `${COLAB_PEPPER0_ORIGIN}/api/v2/generate`,
            method: 'POST',
            headers: JSON.stringify(
                {
                    'Content-Type': 'application/json',
                },
                null,
                2
            ),
            payload: JSON.stringify(
                {
                    model_id: COLAB_MOSS_MODEL_ID,
                    params: {
                        prompt: '{prompt}',
                        negative_prompt: '{negative}',
                        variant: 'sft',
                        workflow: 't2i',
                        width: '__WIDTH__',
                        height: '__HEIGHT__',
                        steps: '__STEPS__',
                        cfg: '__CFG__',
                        seed: '__SEED__',
                        response_format: 'b64_json',
                    },
                },
                null,
                2
            )
                .replace('"__WIDTH__"', '{width}')
                .replace('"__HEIGHT__"', '{height}')
                .replace('"__STEPS__"', '{steps}')
                .replace('"__CFG__"', '{cfg}')
                .replace('"__SEED__"', '{seed}'),
            responseType: 'json',
            imageField: 'b64_json',
            errorField: 'detail',
            enabled: true,
        },
    },
    {
        id: 'openai-images-preset',
        label: 'OpenAI /v1/images/generations',
        model: {
            id: 'openai-images-preset',
            name: 'OpenAI Image Gen',
            url: 'http://127.0.0.1:2504/v1/images/generations',
            method: 'POST',
            headers: JSON.stringify(
                {
                    'Content-Type': 'application/json',
                    Authorization: 'Bearer YOUR_API_KEY',
                },
                null,
                2
            ),
            payload: JSON.stringify(
                {
                    model: 'janku-v5-pepper0',
                    prompt: '{prompt}',
                    negative_prompt: '{negative}',
                    size: '{width}x{height}',
                    steps: '{steps_raw}',
                    cfg: '{cfg_raw}',
                    seed: '{seed_raw}',
                    response_format: 'b64_json',
                },
                null,
                2
            )
                .replace('"{steps_raw}"', '{steps}')
                .replace('"{cfg_raw}"', '{cfg}')
                .replace('"{seed_raw}"', '{seed}'),
            responseType: 'json',
            imageField: 'data[0].b64_json',
            errorField: 'error.message',
            enabled: true,
        },
    },
    {
        id: 'direct-image-preset',
        label: 'Direct Image Stream',
        model: {
            id: 'direct-image-preset',
            name: 'Colab Direct Image',
            url: 'http://127.0.0.1:2504/api/generate',
            method: 'POST',
            headers: JSON.stringify(
                {
                    'Content-Type': 'application/json',
                },
                null,
                2
            ),
            payload: JSON.stringify(
                {
                    positive_prompt: '{prompt}',
                    negative_prompt: '{negative}',
                    width: '{width_raw}',
                    height: '{height_raw}',
                    steps: '{steps_raw}',
                    cfg: '{cfg_raw}',
                    seed: '{seed_raw}',
                    lora_strength: '{lora_raw}',
                    auto_trigger: '{auto_trigger_raw}',
                    response_format: 'image',
                },
                null,
                2
            )
                .replace('"{width_raw}"', '{width}')
                .replace('"{height_raw}"', '{height}')
                .replace('"{steps_raw}"', '{steps}')
                .replace('"{cfg_raw}"', '{cfg}')
                .replace('"{seed_raw}"', '{seed}')
                .replace('"{lora_raw}"', '{lora_strength}')
                .replace('"{auto_trigger_raw}"', '{auto_trigger}'),
            responseType: 'image',
            imageField: '',
            errorField: 'detail',
            enabled: true,
        },
    },
];

const COLAB_PRESET_IDS: string[] = [COLAB_PEPPER0_MODEL_ID, COLAB_MOSS_MODEL_ID];

function createDefaultColabModels(): CustomModel[] {
    return MODEL_PRESETS
        .filter(p => COLAB_PRESET_IDS.includes(p.id))
        .map(p => ({
            ...p.model,
            isBuiltIn: false as const,
        }));
}

interface ModelsState {
    builtInEnabled: Record<string, boolean>;
    customModels: CustomModel[];
    colabRepoPath: string;
    colabSharedSession: boolean;
    colabPreloadWeights: boolean;
    colabExecutionMode: ColabExecutionMode;
    // Transient runtime status for local Colab server & Civitai credential
    civitaiTokenStatus: MossTokenStatus;
    colabHealth: Record<string, ColabHealthStatus>;
    colabStatusDetail: string;
    colabLogs: Record<number, string>;
    colabManagedPorts: number[];
    colabStartingAll: boolean;
    colabStartAllCancelled: boolean;
    colabSwitchInFlight: boolean;
    colabSwitchState: string;
    colabActiveModelId: string;
    colabActiveVariant: ColabMossVariant;
    colabSessionOwnership: ColabSessionOwnership;
    colabCacheState: Record<string, ColabCacheStatus>;
    colabEligibility: ColabEligibilityInfo | null;
    colabRegisteredCapabilities: Record<string, ColabCapabilityDescriptor>;
}

export const useModelsStore = defineStore('models', {
    state: (): ModelsState => ({
        builtInEnabled: Object.fromEntries(builtInModelList.map(m => [m.id, true])),
        customModels: createDefaultColabModels(),
        colabRepoPath: '',
        colabSharedSession: true,
        colabPreloadWeights: false,
        colabExecutionMode: 'free_tier_notebook',
        civitaiTokenStatus: { configured: false, source: 'none', keyringAvailable: false },
        colabHealth: {},
        colabStatusDetail: '',
        colabLogs: {},
        colabManagedPorts: [],
        colabStartingAll: false,
        colabStartAllCancelled: false,
        colabSwitchInFlight: false,
        colabSwitchState: 'idle',
        colabActiveModelId: COLAB_PEPPER0_MODEL_ID,
        colabActiveVariant: 'sft',
        colabSessionOwnership: 'unknown',
        colabCacheState: {
            [COLAB_PEPPER0_MODEL_ID]: 'unknown',
            [COLAB_MOSS_MODEL_ID]: 'unknown',
        },
        colabEligibility: null,
        colabRegisteredCapabilities: { ...COLAB_CAPABILITY_REGISTRY },
    }),

    getters: {
        builtInModels: (state): (ModelInfo & { enabled: boolean })[] => {
            return builtInModelList.map(m => ({
                ...m,
                enabled: state.builtInEnabled[m.id] !== false,
            }));
        },

        availableModels(state): SelectableModel[] {
            const enabledBuiltIn: SelectableModel[] = builtInModelList
                .filter(m => state.builtInEnabled[m.id] !== false)
                .map(m => ({
                    id: m.id,
                    name: m.name,
                    isBuiltIn: true,
                    isNew: m.isNew,
                    deprecated: m.deprecated,
                    sfwOnly: m.sfwOnly,
                    note: m.note,
                }));

            const enabledCustom: SelectableModel[] = state.customModels
                .filter(m => m.enabled)
                .map(m => ({
                    id: m.id,
                    name: m.name,
                    isBuiltIn: false,
                    url: m.url,
                }));

            return [...enabledBuiltIn, ...enabledCustom];
        },

        getColabCapabilityForId: () => (id?: string): ColabCapabilityDescriptor | null => {
            return getColabCapability(id);
        },

        getCustomModelById: (state) => (id: string): CustomModel | undefined => {
            return state.customModels.find(m => m.id === id);
        },

        getModelName: (state) => (id: string): string => {
            const builtIn = builtInModelList.find(m => m.id === id);
            if (builtIn) return builtIn.name;
            const custom = state.customModels.find(m => m.id === id);
            if (custom) return custom.name;
            if (id in LEGACY_COLAB_MODEL_NAMES) return LEGACY_COLAB_MODEL_NAMES[id];
            if (id === 'turbo') return 'SDXL Turbo (Deprecated)';
            return id;
        },
    },

    actions: {
        setBuiltInEnabled(id: string, enabled: boolean) {
            this.builtInEnabled = {
                ...this.builtInEnabled,
                [id]: enabled,
            };
        },

        addCustomModel(model: Omit<CustomModel, 'id' | 'isBuiltIn'> & { id?: string }): CustomModel {
            const newModel: CustomModel = {
                id: model.id || `custom-${crypto.randomUUID()}`,
                name: model.name.trim(),
                url: model.url.trim(),
                method: model.method || 'POST',
                headers: model.headers || '',
                payload: model.payload || '',
                responseType: model.responseType || 'json',
                imageField: model.imageField ?? '',
                errorField: model.errorField ?? '',
                cfgMultiplier: typeof model.cfgMultiplier === 'number' && model.cfgMultiplier > 0 ? model.cfgMultiplier : 1,
                enabled: model.enabled ?? true,
                isBuiltIn: false,
            };
            this.customModels.push(newModel);
            return newModel;
        },

        updateCustomModel(id: string, updates: Partial<Omit<CustomModel, 'id' | 'isBuiltIn'>>) {
            const index = this.customModels.findIndex(m => m.id === id);
            if (index !== -1) {
                this.customModels[index] = {
                    ...this.customModels[index],
                    ...updates,
                };
            }
        },

        deleteCustomModel(id: string) {
            const index = this.customModels.findIndex(m => m.id === id);
            if (index !== -1) {
                this.customModels.splice(index, 1);
            }
        },

        duplicateCustomModel(model: CustomModel): CustomModel {
            return this.addCustomModel({
                name: `${model.name} (Copy)`,
                url: model.url,
                method: model.method,
                headers: model.headers,
                payload: model.payload,
                responseType: model.responseType,
                imageField: model.imageField,
                errorField: model.errorField,
                cfgMultiplier: model.cfgMultiplier,
                enabled: model.enabled,
            });
        },

        migrateLegacyColabModels(): { removed: number; added: boolean } {
            const legacySet = new Set<string>(LEGACY_COLAB_MODEL_IDS);
            const before = this.customModels.length;
            this.customModels = this.customModels.filter(m => !legacySet.has(m.id));
            const removed = before - this.customModels.length;

            let added = false;
            const pepper0Preset = MODEL_PRESETS.find(p => p.id === COLAB_PEPPER0_MODEL_ID);
            if (pepper0Preset && !this.customModels.some(m => m.id === COLAB_PEPPER0_MODEL_ID)) {
                this.customModels.unshift({
                    ...pepper0Preset.model,
                    isBuiltIn: false,
                });
                added = true;
            }
            return { removed, added };
        },

        restoreColabPresets(): number {
            this.migrateLegacyColabModels();
            let added = 0;
            for (const presetId of COLAB_PRESET_IDS) {
                const preset = MODEL_PRESETS.find(p => p.id === presetId);
                if (preset && !this.customModels.some(m => m.id === preset.model.id)) {
                    this.addCustomModel({ ...preset.model });
                    added += 1;
                }
            }
            return added;
        },

        ensureRegisteredColabModels(): number {
            let added = 0;
            for (const presetId of COLAB_PRESET_IDS) {
                if (presetId === COLAB_PEPPER0_MODEL_ID) continue;
                const preset = MODEL_PRESETS.find(p => p.id === presetId);
                if (preset && !this.customModels.some(m => m.id === preset.model.id)) {
                    this.customModels.push({
                        ...preset.model,
                        isBuiltIn: false,
                    });
                    added += 1;
                }
            }
            return added;
        },

        setColabExecutionMode(mode: ColabExecutionMode) {
            this.colabExecutionMode = mode;
        },

        setColabRepoPath(repoPath: string) {
            this.colabRepoPath = repoPath.trim();
        },

        async refreshCivitaiTokenStatus(): Promise<MossTokenStatus> {
            if (!isTauri()) {
                this.civitaiTokenStatus = { configured: false, source: 'none', keyringAvailable: false };
                return this.civitaiTokenStatus;
            }
            try {
                const res = await invoke<MossTokenStatus>('civitai_token_status');
                this.civitaiTokenStatus = res;
                return res;
            } catch {
                return this.civitaiTokenStatus;
            }
        },

        async saveCivitaiToken(raw: string): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('civitai_set_token', { token: raw });
            this.civitaiTokenStatus = res;
            return res;
        },

        async clearCivitaiToken(): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('civitai_clear_token');
            this.civitaiTokenStatus = res;
            return res;
        },

        async initColabEnvironment(): Promise<void> {
            this.migrateLegacyColabModels();
            this.ensureRegisteredColabModels();

            const current = this.colabRepoPath.trim();
            const normalizedCurrent = current.replace(/[\\/]+$/, '').toLowerCase();
            const pointsToLegacyRepo =
                normalizedCurrent === 'e:\\tmp\\colabimageapi' ||
                normalizedCurrent === 'e:/tmp/colabimageapi';

            if (isTauri() && (!current || pointsToLegacyRepo)) {
                try {
                    const detected = await invoke<string | null>('colab_default_repo_path');
                    if (typeof detected === 'string' && detected.trim()) {
                        this.colabRepoPath = detected.trim();
                    }
                } catch {
                    // Keep existing value if command is unavailable or no repo was auto-detected.
                }
            }

            await Promise.all([
                this.refreshCivitaiTokenStatus(),
                this.initColabListeners(),
            ]);
        },

        async checkColabHealth(url?: string): Promise<{ ok: boolean; detail: string }> {
            const origin = getColabOrigin(url);
            if (!origin) {
                return { ok: false, detail: 'Not a local ColabImageAPI endpoint.' };
            }
            const healthUrl = `${origin}/health`;
            this.colabHealth = { ...this.colabHealth, [origin]: 'checking' };
            try {
                if (isTauri()) {
                    const res = await invoke<{ ok: boolean; status: number; bodyText?: string | null }>('custom_http_request', {
                        request: {
                            url: healthUrl,
                            method: 'GET',
                            headers: {},
                            body: null,
                        },
                    });
                    if (res.ok) {
                        const { freeTierStandby } = this.applyColabHealthBody(res.bodyText);
                        this.colabHealth = { ...this.colabHealth, [origin]: freeTierStandby ? 'standby' : 'online' };
                        this.colabStatusDetail = freeTierStandby
                            ? `${origin} standby (Free Tier handoff mode)`
                            : `${origin} online (${res.status}).`;
                        void this.refreshRegisteredColabCapabilities(origin);
                        return { ok: !freeTierStandby, detail: this.colabStatusDetail };
                    }
                    this.colabHealth = { ...this.colabHealth, [origin]: 'offline' };
                    this.colabSwitchState = 'error';
                    this.colabStatusDetail = `${origin} returned HTTP ${res.status}.`;
                    return { ok: false, detail: this.colabStatusDetail };
                }
                const resp = await fetch(healthUrl, { method: 'GET' });
                const ok = resp.ok;
                let freeTierStandby = false;
                if (ok) {
                    const text = await resp.text().catch(() => '');
                    freeTierStandby = this.applyColabHealthBody(text).freeTierStandby;
                } else {
                    this.colabSwitchState = 'error';
                }
                this.colabHealth = {
                    ...this.colabHealth,
                    [origin]: !ok ? 'offline' : freeTierStandby ? 'standby' : 'online',
                };
                this.colabStatusDetail = !ok
                    ? `${origin} HTTP ${resp.status}.`
                    : freeTierStandby
                        ? `${origin} standby (Free Tier handoff mode).`
                        : `${origin} online.`;
                return { ok: ok && !freeTierStandby, detail: this.colabStatusDetail };
            } catch (e) {
                this.colabHealth = { ...this.colabHealth, [origin]: 'offline' };
                this.colabSessionOwnership = 'unknown';
                this.colabSwitchState = 'idle';
                const msg = e instanceof Error ? e.message : String(e);
                this.colabStatusDetail = `${origin} offline (${msg}).`;
                return { ok: false, detail: this.colabStatusDetail };
            }
        },

        applyColabHealthBody(bodyText?: string | null): { freeTierStandby: boolean } {
            if (!bodyText) return { freeTierStandby: false };
            try {
                const parsed = JSON.parse(bodyText) as Record<string, unknown>;
                let freeTierStandby = parsed.status === 'free_tier_handoff_required';
                if (typeof parsed.active_model_id === 'string' && getColabCapability(parsed.active_model_id)) {
                    this.colabActiveModelId = parsed.active_model_id;
                }
                if (parsed.active_variant === 'sft' || parsed.active_variant === 'base') {
                    this.colabActiveVariant = parsed.active_variant;
                }
                if (
                    parsed.session_ownership === 'app_owned' ||
                    parsed.session_ownership === 'user_owned' ||
                    parsed.session_ownership === 'unknown'
                ) {
                    this.colabSessionOwnership = parsed.session_ownership;
                }
                if (typeof parsed.switch_state === 'string') {
                    this.colabSwitchState = parsed.switch_state;
                }
                if (parsed.cache_state && typeof parsed.cache_state === 'object') {
                    this.colabCacheState = {
                        ...this.colabCacheState,
                        ...(parsed.cache_state as Record<string, ColabCacheStatus>),
                    };
                }
                if (parsed.eligibility && typeof parsed.eligibility === 'object') {
                    const elig = parsed.eligibility as Record<string, unknown>;
                    this.colabEligibility = {
                        tier: String(elig.tier ?? 'unknown'),
                        hasComputeUnits: typeof elig.has_compute_units === 'boolean' ? elig.has_compute_units : null,
                        headlessPermitted: Boolean(elig.headless_permitted),
                        detail: String(elig.detail ?? ''),
                    };
                    if (!this.colabEligibility.headlessPermitted) {
                        this.colabExecutionMode = 'free_tier_notebook';
                        freeTierStandby = true;
                    }
                }
                return { freeTierStandby };
            } catch {
                // Ignore non-JSON health text cleanly
                return { freeTierStandby: false };
            }
        },

        async refreshRegisteredColabCapabilities(origin = COLAB_PEPPER0_ORIGIN): Promise<void> {
            const url = `${origin}/api/models`;
            try {
                let text = '';
                if (isTauri()) {
                    const res = await invoke<{ ok: boolean; bodyText?: string | null }>('custom_http_request', {
                        request: { url, method: 'GET', headers: {}, body: null },
                    });
                    if (!res.ok || !res.bodyText) return;
                    text = res.bodyText;
                } else {
                    const resp = await fetch(url);
                    if (!resp.ok) return;
                    text = await resp.text();
                }
                const data = JSON.parse(text) as { models?: unknown[] };
                if (!Array.isArray(data.models)) return;
                const validated: Record<string, ColabCapabilityDescriptor> = {};
                for (const raw of data.models) {
                    const desc = validateColabDescriptor(raw);
                    validated[desc.id] = desc;
                }
                if (Object.keys(validated).length > 0) {
                    this.colabRegisteredCapabilities = validated;
                }
            } catch {
                // Fall back to static allowlisted capability registry cleanly
            }
        },

        async switchColabModel(
            targetModelId: string,
            options?: { variant?: ColabMossVariant; preload?: boolean; allowUserSessionTakeover?: boolean }
        ): Promise<{ ok: boolean; conflict?: boolean; policyBlocked?: boolean; detail: string }> {
            if (!getColabCapability(targetModelId)) {
                return { ok: false, detail: `Unregistered Colab model id: ${targetModelId}` };
            }
            if (this.colabExecutionMode === 'free_tier_notebook') {
                this.colabActiveModelId = targetModelId;
                if (options?.variant) this.colabActiveVariant = options.variant;
                const displayName = getColabCapability(targetModelId)?.displayName || targetModelId;
                this.colabStatusDetail = `Selected ${displayName} for Free-Tier Notebook Handoff.`;
                return {
                    ok: true,
                    detail: this.colabStatusDetail,
                };
            }

            return await this.runWithColabLock(async () => {
                this.colabSwitchInFlight = true;
                this.colabSwitchState = 'switching';
                try {
                    const body = JSON.stringify({
                        target_model_id: targetModelId,
                        variant: options?.variant,
                        preload: Boolean(options?.preload),
                        allow_user_session_takeover: Boolean(options?.allowUserSessionTakeover),
                    });
                    const url = `${COLAB_PEPPER0_ORIGIN}/api/switch`;
                    const res = isTauri()
                        ? await invoke<{ ok: boolean; status: number; bodyText?: string | null }>('custom_http_request', {
                            request: {
                                url,
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body,
                            },
                        })
                        : await (async () => {
                            const r = await fetch(url, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body,
                            });
                            return { ok: r.ok, status: r.status, bodyText: await r.text() };
                        })();

                    if (res.ok) {
                        this.colabActiveModelId = targetModelId;
                        if (options?.variant) this.colabActiveVariant = options.variant;
                        this.colabSwitchState = 'ready';
                        this.applyColabHealthBody(res.bodyText);
                        this.colabStatusDetail = `Active Colab adapter: ${targetModelId}`;
                        return { ok: true, detail: this.colabStatusDetail };
                    }
                    const detail = res.bodyText || `HTTP ${res.status}`;
                    if (res.status === 409) {
                        this.colabSwitchState = 'conflict_user_owned';
                        this.colabStatusDetail = detail;
                        return { ok: false, conflict: true, detail };
                    }
                    if (res.status === 403) {
                        this.colabSwitchState = 'idle';
                        this.colabExecutionMode = 'free_tier_notebook';
                        this.colabStatusDetail = detail;
                        return { ok: false, policyBlocked: true, detail };
                    }
                    this.colabSwitchState = 'error';
                    this.colabStatusDetail = detail;
                    return { ok: false, detail };
                } catch (e) {
                    this.colabSwitchState = 'error';
                    const detail = e instanceof Error ? e.message : String(e);
                    this.colabStatusDetail = detail;
                    return { ok: false, detail };
                } finally {
                    this.colabSwitchInFlight = false;
                }
            });
        },

        async cancelColabJob(): Promise<{ cancelled: boolean; serverInterrupted: boolean; detail: string }> {
            const url = `${COLAB_PEPPER0_ORIGIN}/api/cancel`;
            try {
                const res = isTauri()
                    ? await invoke<{ ok: boolean; bodyText?: string | null }>('custom_http_request', {
                        request: { url, method: 'POST', headers: {}, body: null },
                    })
                    : await (async () => {
                        const r = await fetch(url, { method: 'POST' });
                        return { ok: r.ok, bodyText: await r.text() };
                    })();
                if (res.ok && res.bodyText) {
                    const parsed = JSON.parse(res.bodyText) as {
                        cancelled?: boolean;
                        server_interrupted?: boolean;
                        detail?: string;
                    };
                    return {
                        cancelled: Boolean(parsed.cancelled),
                        serverInterrupted: Boolean(parsed.server_interrupted),
                        detail: parsed.detail || '',
                    };
                }
            } catch {
                // Bridge offline
            }
            return { cancelled: false, serverInterrupted: false, detail: 'Client run invalidated.' };
        },

        async checkAllColabHealth(): Promise<void> {
            const seen = new Set<string>();
            const targets: string[] = [];
            for (const m of this.customModels) {
                const origin = getColabOrigin(m.url);
                if (origin && !seen.has(origin)) {
                    seen.add(origin);
                    targets.push(m.url);
                }
            }
            await Promise.all(targets.map((url) => this.checkColabHealth(url)));
        },

        async initColabListeners(): Promise<void> {
            if (!isTauri() || colabListenersInitialized) return;
            colabListenersInitialized = true;
            try {
                await listen<{ port: number; line: string; ready: boolean }>('colab-log', (ev) => {
                    const { port, line, ready } = ev.payload;
                    if (ready) {
                        const nextLogs = { ...this.colabLogs };
                        delete nextLogs[port];
                        this.colabLogs = nextLogs;
                    } else {
                        this.colabLogs = { ...this.colabLogs, [port]: line };
                    }
                });
                await listen<{ port: number; status: ColabHealthStatus; detail: string }>('colab-status', (ev) => {
                    const { port, status, detail } = ev.payload;
                    const origin = `http://127.0.0.1:${port}`;
                    this.colabHealth = { ...this.colabHealth, [origin]: status };
                    this.colabStatusDetail = detail;
                    const nextLogs = { ...this.colabLogs };
                    delete nextLogs[port];
                    this.colabLogs = nextLogs;
                    void this.refreshManagedColabPorts();
                });
                await this.refreshManagedColabPorts();
            } catch {
                colabListenersInitialized = false;
            }
        },

        async refreshManagedColabPorts(): Promise<number[]> {
            if (!isTauri()) return [];
            try {
                const ports = await invoke<number[]>('colab_running_ports');
                this.colabManagedPorts = ports;
                return ports;
            } catch {
                return this.colabManagedPorts;
            }
        },

        async launchColabScript(
            scriptName: string,
            options?: { preloadWeights?: boolean; modelId?: string; variant?: ColabMossVariant }
        ): Promise<string> {
            if (!isTauri()) {
                throw new Error('Launching local Colab scripts requires the desktop app.');
            }
            if (!this.colabRepoPath.trim()) {
                throw new Error('Set your Colab repo folder path first in Manage Providers -> Local Colab.');
            }
            await this.initColabListeners();
            const preloadWeights = options?.preloadWeights ?? this.colabPreloadWeights;
            const invokePayload: Record<string, unknown> = {
                repoPath: this.colabRepoPath.trim(),
                scriptName,
                sharedSession: this.colabSharedSession,
                preloadWeights,
            };
            if (options?.modelId) {
                invokePayload.modelId = options.modelId;
                if (options.variant) {
                    invokePayload.variant = options.variant;
                }
            }
            const res = await invoke<{
                port: number;
                pid: number | null;
                sharedSession: boolean;
                alreadyOnline?: boolean;
                message: string;
            }>('colab_start_server', invokePayload);
            this.colabHealth = {
                ...this.colabHealth,
                [`http://127.0.0.1:${res.port}`]: res.alreadyOnline ? 'online' : 'checking',
            };
            this.colabStatusDetail = res.message;
            await this.refreshManagedColabPorts();
            return res.message;
        },

        async startColabServer(options?: {
            preloadWeights?: boolean;
            modelId?: string;
            variant?: ColabMossVariant;
        }): Promise<string> {
            if (!isTauri()) {
                throw new Error('Launching local Colab servers requires the desktop app.');
            }
            if (!this.colabRepoPath.trim()) {
                throw new Error('Set your Colab repo folder path first in Manage Providers -> Local Colab.');
            }
            if (this.colabStartingAll) {
                return 'Colab startup sequence is already running.';
            }

            const targetModelId = options?.modelId && getColabCapability(options.modelId)
                ? options.modelId
                : this.colabActiveModelId;
            const targetVariant = targetModelId === COLAB_MOSS_MODEL_ID
                ? (options?.variant ?? this.colabActiveVariant)
                : undefined;
            const targetLabel = getColabCapability(targetModelId)?.displayName || 'Colab JANKU v5 + Pepper0';

            await this.initColabListeners();
            this.colabStartingAll = true;
            this.colabStartAllCancelled = false;

            const origin = COLAB_PEPPER0_ORIGIN;

            try {
                this.colabStatusDetail = `Starting ${targetLabel} (:2504)...`;
                const launchMsg = await this.launchColabScript(COLAB_PEPPER0_SCRIPT, {
                    preloadWeights: options?.preloadWeights,
                    modelId: targetModelId !== COLAB_PEPPER0_MODEL_ID ? targetModelId : undefined,
                    variant: targetVariant,
                });

                for (let poll = 0; poll < 240; poll++) {
                    if (this.colabStartAllCancelled) break;
                    const currentHealth = this.colabHealth[origin];
                    if (currentHealth === 'online' || currentHealth === 'standby') break;
                    const health = await this.checkColabHealth(origin);
                    if (health.ok || this.colabHealth[origin] === 'standby') break;
                    await new Promise((r) => setTimeout(r, 2500));
                }

                if (this.colabStartAllCancelled) {
                    return 'Colab startup cancelled.';
                }

                if (
                    this.colabHealth[origin] === 'online' &&
                    this.colabExecutionMode === 'eligible_bridge' &&
                    this.colabActiveModelId !== targetModelId
                ) {
                    const sw = await this.switchColabModel(targetModelId, {
                        variant: targetVariant,
                        preload: options?.preloadWeights,
                    });
                    if (!sw.ok) {
                        return sw.detail;
                    }
                }

                const finalStatus = this.colabHealth[origin];
                if (finalStatus === 'standby') {
                    this.colabStatusDetail = `${targetLabel} (:2504) standby (Free Tier handoff required).`;
                } else if (finalStatus === 'online') {
                    this.colabStatusDetail = `${targetLabel} (:2504) online.`;
                } else {
                    this.colabStatusDetail = launchMsg || 'Colab server (:2504) did not report online before timeout.';
                }
                return this.colabStatusDetail;
            } finally {
                this.colabStartingAll = false;
            }
        },

        async startAllColab(): Promise<string> {
            return await this.startColabServer();
        },

        async stopColabPort(port: number): Promise<string> {
            if (!isTauri()) return '';
            const msg = await invoke<string>('colab_stop_server', { port });
            this.colabHealth = { ...this.colabHealth, [`http://127.0.0.1:${port}`]: 'offline' };
            const nextLogs = { ...this.colabLogs };
            delete nextLogs[port];
            this.colabLogs = nextLogs;
            this.colabStatusDetail = msg;
            await this.refreshManagedColabPorts();
            return msg;
        },

        async stopColabServer(): Promise<void> {
            if (!isTauri()) return;
            this.colabStartAllCancelled = true;
            this.colabStartingAll = false;
            await invoke('colab_stop_all');
            this.colabLogs = {};
            this.colabHealth = { ...this.colabHealth, [COLAB_PEPPER0_ORIGIN]: 'offline' };
            this.colabStatusDetail = 'Stopped Colab server and cleared listeners on :2504.';
            await this.refreshManagedColabPorts();
        },

        async stopAllColab(): Promise<void> {
            await this.stopColabServer();
        },

        async preloadColabWeights(): Promise<{ ok: boolean; detail: string }> {
            const bootstrapUrl = `${COLAB_PEPPER0_ORIGIN}/api/bootstrap?preload=true`;
            this.colabStatusDetail = 'Preloading Colab JANKU v5 + Pepper0 weights on :2504...';
            let bootstrapDetail = '';

            try {
                if (isTauri()) {
                    const res = await invoke<{ ok: boolean; status: number; bodyText?: string | null }>(
                        'custom_http_request',
                        {
                            request: {
                                url: bootstrapUrl,
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: null,
                            },
                        }
                    );
                    if (res.ok) {
                        this.colabHealth = { ...this.colabHealth, [COLAB_PEPPER0_ORIGIN]: 'online' };
                        this.colabStatusDetail = 'Colab weights preloaded on :2504.';
                        return { ok: true, detail: this.colabStatusDetail };
                    }
                    bootstrapDetail = res.bodyText?.trim() || `HTTP ${res.status}`;
                } else {
                    const resp = await fetch(bootstrapUrl, { method: 'POST' });
                    if (resp.ok) {
                        this.colabHealth = { ...this.colabHealth, [COLAB_PEPPER0_ORIGIN]: 'online' };
                        this.colabStatusDetail = 'Colab weights preloaded on :2504.';
                        return { ok: true, detail: this.colabStatusDetail };
                    }
                    bootstrapDetail = `HTTP ${resp.status}`;
                }
            } catch (e) {
                bootstrapDetail = e instanceof Error ? e.message : String(e);
            }

            // Eager restart fallback when live /api/bootstrap?preload=true fails or server is offline.
            if (isTauri() && this.colabRepoPath.trim()) {
                this.colabStatusDetail = `Bootstrap preload failed (${bootstrapDetail}); restarting :2504 with preloadWeights=true...`;
                await this.stopColabServer();
                const startMsg = await this.startColabServer({ preloadWeights: true });
                const online = this.colabHealth[COLAB_PEPPER0_ORIGIN] === 'online';
                return { ok: online, detail: startMsg };
            }

            this.colabStatusDetail = `Colab weight preload failed (${bootstrapDetail}).`;
            return { ok: false, detail: this.colabStatusDetail };
        },

        runWithColabLock<T>(task: () => Promise<T>): Promise<T> {
            // Serialize requests across all Colab ports so one shared T4 GPU never runs 2 sd-cli jobs at once.
            const next = colabExecutionQueue.then(task, task);
            colabExecutionQueue = next.then(
                () => undefined,
                () => undefined
            );
            return next;
        },
    },
});
