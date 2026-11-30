import { defineStore } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { models as builtInModelList, type ModelInfo } from '../constants/models';
import { isTauri } from '../utils/saveImage';

export type ResponseOutputType = 'json' | 'image';
export type ColabHealthStatus = 'unknown' | 'checking' | 'online' | 'offline';

export function isColabLocalUrl(url?: string): boolean {
    if (!url) return false;
    return /127\.0\.0\.1:(2504|2505|2506)|localhost:(2504|2505|2506)/i.test(url);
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
    if (!url) return null;
    if (url.includes(':2504')) return 'run_zimage_colab_api.bat';
    if (url.includes(':2505')) return 'run_qwen_colab_api.bat';
    if (url.includes(':2506')) return 'run_minimax_h3_colab_api.bat';
    return null;
}

export function getColabPortForUrl(url?: string): number | null {
    if (!url) return null;
    if (url.includes(':2504')) return 2504;
    if (url.includes(':2505')) return 2505;
    if (url.includes(':2506')) return 2506;
    return null;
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
        id: 'colab-zimage-turbo',
        label: 'Colab Z-Image-Turbo (:2504)',
        model: {
            id: 'colab-zimage-turbo',
            name: 'Colab Z-Image-Turbo',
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
                    aspect_ratio: '{ratio}',
                    steps: 8,
                    cfg: 1.0,
                    seed: '{seed_raw}',
                    variant: 'Turbo',
                    quant: 'Q6',
                    response_format: 'b64_json',
                },
                null,
                2
            ).replace('"{seed_raw}"', '{seed}'),
            responseType: 'json',
            imageField: 'b64_json',
            errorField: 'detail',
            enabled: true,
        },
    },
    {
        id: 'colab-qwen-image-2-1',
        label: 'Colab Qwen-Image-2.1 (:2505)',
        model: {
            id: 'colab-qwen-image-2-1',
            name: 'Colab Qwen-Image-2.1',
            url: 'http://127.0.0.1:2505/api/generate',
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
                    aspect_ratio: '{ratio}',
                    steps: 30,
                    cfg: 6.0,
                    seed: '{seed_raw}',
                    quant: 'Q6',
                    encoder_quant: 'UD-Q4_K_XL',
                    response_format: 'b64_json',
                },
                null,
                2
            ).replace('"{seed_raw}"', '{seed}'),
            responseType: 'json',
            imageField: 'b64_json',
            errorField: 'detail',
            enabled: true,
        },
    },
    {
        id: 'colab-minimax-h3-image',
        label: 'Colab MiniMax H3-Image (:2506)',
        model: {
            id: 'colab-minimax-h3-image',
            name: 'Colab MiniMax H3-Image',
            url: 'http://127.0.0.1:2506/api/generate',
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
                    aspect_ratio: '{ratio}',
                    steps: 6,
                    cfg: 1.0,
                    seed: '{seed_raw}',
                    quant: 'Q4',
                    encoder: 'compact_4b_int8',
                    response_format: 'b64_json',
                },
                null,
                2
            ).replace('"{seed_raw}"', '{seed}'),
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
                    model: 'z-image-turbo',
                    prompt: '{prompt}',
                    negative_prompt: '{negative}',
                    size: '{width}x{height}',
                    steps: 8,
                    cfg: '{cfg_raw}',
                    seed: '{seed_raw}',
                    response_format: 'b64_json',
                },
                null,
                2
            ).replace('"{cfg_raw}"', '{cfg}').replace('"{seed_raw}"', '{seed}'),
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
                    aspect_ratio: '{ratio}',
                    steps: 8,
                    cfg: '{cfg_raw}',
                    seed: '{seed_raw}',
                    response_format: 'image',
                },
                null,
                2
            ).replace('"{cfg_raw}"', '{cfg}').replace('"{seed_raw}"', '{seed}'),
            responseType: 'image',
            imageField: '',
            errorField: 'detail',
            enabled: true,
        },
    },
];

const COLAB_PRESET_IDS = [
    'colab-zimage-turbo',
    'colab-qwen-image-2-1',
    'colab-minimax-h3-image',
];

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
    // Transient runtime status for local Colab servers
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

        restoreColabPresets(): number {
            let updated = 0;
            for (const preset of MODEL_PRESETS) {
                if (!COLAB_PRESET_IDS.includes(preset.id)) continue;
                const existing = this.customModels.find(m => m.id === preset.model.id);
                if (!existing) {
                    this.addCustomModel({ ...preset.model });
                    updated++;
                } else if (existing.payload.includes('"cfg": {cfg}')) {
                    const defaultCfg = preset.id === 'colab-qwen-image-2-1' ? '6.0' : '1.0';
                    existing.payload = existing.payload.replace('"cfg": {cfg}', `"cfg": ${defaultCfg}`);
                    updated++;
                }
            }
            return updated;
        },

        setColabRepoPath(repoPath: string) {
            this.colabRepoPath = repoPath.trim();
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

        async launchColabScript(scriptName: string): Promise<string> {
            if (!isTauri()) {
                throw new Error('Launching local Colab scripts requires the desktop app.');
            }
            if (!this.colabRepoPath.trim()) {
                throw new Error('Set your ColabImageAPI folder path first in Manage Providers -> Local Colab.');
            }
            await this.initColabListeners();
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

        async startAllColab(): Promise<string> {
            if (!isTauri()) {
                throw new Error('Launching local Colab servers requires the desktop app.');
            }
            if (!this.colabRepoPath.trim()) {
                throw new Error('Set your ColabImageAPI folder path first in Manage Providers -> Local Colab.');
            }
            if (this.colabStartingAll) {
                return 'Colab startup sequence is already running.';
            }

            await this.initColabListeners();
            this.colabStartingAll = true;
            this.colabStartAllCancelled = false;

            const targets = [
                { port: 2504, script: 'run_zimage_colab_api.bat', label: 'Z-Image-Turbo (:2504)' },
                { port: 2505, script: 'run_qwen_colab_api.bat', label: 'Qwen-Image-2.1 (:2505)' },
                { port: 2506, script: 'run_minimax_h3_colab_api.bat', label: 'MiniMax H3 (:2506)' },
            ];

            try {
                for (let idx = 0; idx < targets.length; idx++) {
                    if (this.colabStartAllCancelled) break;
                    const t = targets[idx];
                    const origin = `http://127.0.0.1:${t.port}`;
                    this.colabStatusDetail = `Starting ${idx + 1}/3: ${t.label}...`;
                    await this.launchColabScript(t.script);

                    // Wait for this port to reach online (staggered bootstrap avoids shared Colab VM races)
                    for (let poll = 0; poll < 240; poll++) {
                        if (this.colabStartAllCancelled) break;
                        if (this.colabHealth[origin] === 'online') break;
                        const health = await this.checkColabHealth(origin);
                        if (health.ok) break;
                        await new Promise((r) => setTimeout(r, 2500));
                    }
                }
                if (this.colabStartAllCancelled) {
                    return 'Colab startup cancelled.';
                }
                const onlineCount = targets.filter((t) => this.colabHealth[`http://127.0.0.1:${t.port}`] === 'online').length;
                this.colabStatusDetail = `${onlineCount}/3 Colab servers online on shared GPU session.`;
                return this.colabStatusDetail;
            } finally {
                this.colabStartingAll = false;
            }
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

        async stopAllColab(): Promise<void> {
            if (!isTauri()) return;
            this.colabStartAllCancelled = true;
            this.colabStartingAll = false;
            await invoke('colab_stop_all');
            this.colabLogs = {};
            for (const p of [2504, 2505, 2506]) {
                this.colabHealth = { ...this.colabHealth, [`http://127.0.0.1:${p}`]: 'offline' };
            }
            this.colabStatusDetail = 'Stopped all Colab servers and cleared listeners on :2504/:2505/:2506.';
            await this.refreshManagedColabPorts();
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
