import { defineStore } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { models as builtInModelList, type ModelInfo } from '../constants/models';
import { isTauri } from '../utils/saveImage';
import type { MossTokenStatus } from './mossStore';

export type ResponseOutputType = 'json' | 'image';
export type ColabHealthStatus = 'unknown' | 'checking' | 'online' | 'offline';

export const COLAB_PEPPER0_MODEL_ID = 'colab-pepper0-janku';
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

const COLAB_PRESET_IDS: string[] = [COLAB_PEPPER0_MODEL_ID];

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
    // Transient runtime status for local Colab server & Civitai credential
    civitaiTokenStatus: MossTokenStatus;
    colabHealth: Record<string, ColabHealthStatus>;
    colabStatusDetail: string;
    colabLogs: Record<number, string>;
    colabManagedPorts: number[];
    colabStartingAll: boolean;
    colabStartAllCancelled: boolean;
}

export const useModelsStore = defineStore('models', {
    state: (): ModelsState => ({
        builtInEnabled: Object.fromEntries(builtInModelList.map(m => [m.id, true])),
        customModels: createDefaultColabModels(),
        colabRepoPath: '',
        colabSharedSession: true,
        colabPreloadWeights: false,
        civitaiTokenStatus: { configured: false, source: 'none', keyringAvailable: false },
        colabHealth: {},
        colabStatusDetail: '',
        colabLogs: {},
        colabManagedPorts: [],
        colabStartingAll: false,
        colabStartAllCancelled: false,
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
            const pepper0Preset = MODEL_PRESETS.find(p => p.id === COLAB_PEPPER0_MODEL_ID);
            if (!pepper0Preset) return 0;
            const existing = this.customModels.find(m => m.id === pepper0Preset.model.id);
            if (!existing) {
                this.addCustomModel({ ...pepper0Preset.model });
                return 1;
            }
            return 0;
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
                        this.colabHealth = { ...this.colabHealth, [origin]: 'online' };
                        this.colabStatusDetail = `${origin} online (${res.status}).`;
                        return { ok: true, detail: this.colabStatusDetail };
                    }
                    this.colabHealth = { ...this.colabHealth, [origin]: 'offline' };
                    this.colabStatusDetail = `${origin} returned HTTP ${res.status}.`;
                    return { ok: false, detail: this.colabStatusDetail };
                }
                const resp = await fetch(healthUrl, { method: 'GET' });
                const ok = resp.ok;
                this.colabHealth = { ...this.colabHealth, [origin]: ok ? 'online' : 'offline' };
                this.colabStatusDetail = `${origin} ${ok ? 'online' : `HTTP ${resp.status}`}.`;
                return { ok, detail: this.colabStatusDetail };
            } catch (e) {
                this.colabHealth = { ...this.colabHealth, [origin]: 'offline' };
                const msg = e instanceof Error ? e.message : String(e);
                this.colabStatusDetail = `${origin} offline (${msg}).`;
                return { ok: false, detail: this.colabStatusDetail };
            }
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
            options?: { preloadWeights?: boolean }
        ): Promise<string> {
            if (!isTauri()) {
                throw new Error('Launching local Colab scripts requires the desktop app.');
            }
            if (!this.colabRepoPath.trim()) {
                throw new Error('Set your Colab repo folder path first in Manage Providers -> Local Colab.');
            }
            await this.initColabListeners();
            const preloadWeights = options?.preloadWeights ?? this.colabPreloadWeights;
            const res = await invoke<{
                port: number;
                pid: number | null;
                sharedSession: boolean;
                alreadyOnline?: boolean;
                message: string;
            }>(
                'colab_start_server',
                {
                    repoPath: this.colabRepoPath.trim(),
                    scriptName,
                    sharedSession: this.colabSharedSession,
                    preloadWeights,
                }
            );
            this.colabHealth = {
                ...this.colabHealth,
                [`http://127.0.0.1:${res.port}`]: res.alreadyOnline ? 'online' : 'checking',
            };
            this.colabStatusDetail = res.message;
            await this.refreshManagedColabPorts();
            return res.message;
        },

        async startColabServer(options?: { preloadWeights?: boolean }): Promise<string> {
            if (!isTauri()) {
                throw new Error('Launching local Colab servers requires the desktop app.');
            }
            if (!this.colabRepoPath.trim()) {
                throw new Error('Set your Colab repo folder path first in Manage Providers -> Local Colab.');
            }
            if (this.colabStartingAll) {
                return 'Colab startup sequence is already running.';
            }

            await this.initColabListeners();
            this.colabStartingAll = true;
            this.colabStartAllCancelled = false;

            const origin = COLAB_PEPPER0_ORIGIN;

            try {
                this.colabStatusDetail = 'Starting Colab JANKU v5 + Pepper0 (:2504)...';
                const launchMsg = await this.launchColabScript(COLAB_PEPPER0_SCRIPT, options);

                for (let poll = 0; poll < 240; poll++) {
                    if (this.colabStartAllCancelled) break;
                    if (this.colabHealth[origin] === 'online') break;
                    const health = await this.checkColabHealth(origin);
                    if (health.ok) break;
                    await new Promise((r) => setTimeout(r, 2500));
                }

                if (this.colabStartAllCancelled) {
                    return 'Colab startup cancelled.';
                }
                const online = this.colabHealth[origin] === 'online';
                this.colabStatusDetail = online
                    ? 'Colab JANKU v5 + Pepper0 (:2504) online.'
                    : (launchMsg || 'Colab server (:2504) did not report online before timeout.');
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
