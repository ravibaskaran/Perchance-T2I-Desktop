import { defineStore } from 'pinia';
import { ref } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauri } from '../utils/saveImage';
import {
    MOSS_COLAB_SAMPLERS,
    MOSS_COLAB_SCHEDULERS,
    MOSS_COLAB_VARIANTS,
    type ColabMossSampler,
    type ColabMossScheduler,
    type ColabMossVariant,
} from '../utils/colabRegistry';

export const COLAB_API_MODEL_ID = 'colab-api-moss-image';
export const COLAB_API_MODEL_NAME = 'MOSS-Image (Colab API)';
export const COLAB_API_ENDPOINT_LABEL = 'Colab API (app-owned T4)';

export type ColabRuntimeState =
    | 'signed_out'
    | 'idle'
    | 'waiting_for_t4'
    | 'runtime_starting'
    | 'moss_setup'
    | 'model_loading'
    | 'ready'
    | 'generating'
    | 'stopping'
    | 'stopped'
    | 'recovery_required'
    | 'error';

export interface ColabRuntimeDownload {
    bytesDone: number;
    bytesTotal: number;
    step: string;
}

export interface ColabRuntimeSnapshot {
    state: ColabRuntimeState;
    phaseStartedAtMs: number;
    detailCode: string | null;
    detailMessage: string | null;
    runtimeId: string | null;
    requestId: string | null;
    cleanupPending: boolean;
    workerVersion: string | null;
    accountEmail: string | null;
    download: ColabRuntimeDownload | null;
}

export interface ColabOAuthStatus {
    connected: boolean;
    accountEmail: string | null;
    clientId: string | null;
    quotaProject: string | null;
    scopes: string[];
    lastError: string | null;
}

export type ColabApiVariant = ColabMossVariant;
export type ColabApiSampler = ColabMossSampler;
export type ColabApiScheduler = ColabMossScheduler;

export interface ColabApiSettings {
    variant: ColabApiVariant;
    width: number;
    height: number;
    steps: number;
    cfg: number;
    samplerName: ColabApiSampler;
    scheduler: ColabApiScheduler;
    seed: number;
    enableSlg: boolean;
}

export interface ColabGenerateRequest extends ColabApiSettings {
    requestId: string;
    prompt: string;
    negativePrompt: string;
}

export interface ColabGeneratedImageWire {
    base64: string;
    mimeType: string;
}

/** Worker-reported values; Rust serializes a field as null when the worker did not report it. */
export interface ColabActualParams {
    seed: number | null;
    steps: number | null;
    cfg: number | null;
    samplerName: string | null;
    scheduler: string | null;
    width: number | null;
    height: number | null;
    variant: ColabApiVariant | null;
    enableSlg: boolean | null;
}

export interface ColabGenerateResponse {
    requestId: string;
    images: ColabGeneratedImageWire[];
    actual: ColabActualParams;
    elapsedSeconds: number;
    workerVersion: string | null;
}

export const DEFAULT_COLAB_API_SETTINGS: ColabApiSettings = {
    variant: 'sft',
    width: 1024,
    height: 1024,
    steps: 30,
    cfg: 3,
    samplerName: 'euler',
    scheduler: 'simple',
    seed: 0,
    enableSlg: true,
};

interface ColabApiStoreState extends ColabApiSettings {
    runtime: ColabRuntimeSnapshot | null;
    account: ColabOAuthStatus;
    isStarting: boolean;
    isStopping: boolean;
    isGenerating: boolean;
    lastError: string;
    /** Transient clock tick; makes phaseElapsedSeconds reactive without persisting time. */
    nowMs: number;
}

let runtimeUnlisten: UnlistenFn | null = null;
let phaseTicker: ReturnType<typeof setInterval> | null = null;
/** Session-only close-listener failure; kept out of state so a restart never restores it. */
const closeListenerErrorText = ref('');

function startPhaseTicker(target: { nowMs: number }) {
    target.nowMs = Date.now();
    if (phaseTicker) clearInterval(phaseTicker);
    phaseTicker = setInterval(() => {
        target.nowMs = Date.now();
    }, 1000);
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    const text = String(error ?? '').trim();
    return text || 'Colab request failed.';
}

function requireTauri() {
    if (!isTauri()) {
        throw new Error('Colab API requires the Tauri desktop app.');
    }
}

function emptyAccount(): ColabOAuthStatus {
    return {
        connected: false,
        accountEmail: null,
        clientId: null,
        quotaProject: null,
        scopes: [],
        lastError: null,
    };
}

/** Snap a Colab dimension to the 512..2048, multiple-of-16 contract. */
export function clampColabDimension(value: number): number {
    const clamped = Math.min(2048, Math.max(512, Number.isFinite(value) ? value : 1024));
    return Math.min(2048, Math.max(512, Math.round(clamped / 16) * 16));
}

/** Keep every setting inside the bounds the Rust command validates again. */
export function normalizeColabApiSettings(input: ColabApiSettings): ColabApiSettings {
    const steps = Math.trunc(Number.isFinite(input.steps) ? input.steps : DEFAULT_COLAB_API_SETTINGS.steps);
    const cfg = Number.isFinite(input.cfg) ? input.cfg : DEFAULT_COLAB_API_SETTINGS.cfg;
    const seed = Math.trunc(Number.isFinite(input.seed) ? input.seed : 0);
    return {
        variant: (MOSS_COLAB_VARIANTS as readonly string[]).includes(input.variant)
            ? input.variant
            : DEFAULT_COLAB_API_SETTINGS.variant,
        width: clampColabDimension(input.width),
        height: clampColabDimension(input.height),
        steps: Math.min(50, Math.max(10, steps)),
        cfg: Math.min(30, Math.max(0, cfg)),
        samplerName: (MOSS_COLAB_SAMPLERS as readonly string[]).includes(input.samplerName)
            ? input.samplerName
            : DEFAULT_COLAB_API_SETTINGS.samplerName,
        scheduler: (MOSS_COLAB_SCHEDULERS as readonly string[]).includes(input.scheduler)
            ? input.scheduler
            : DEFAULT_COLAB_API_SETTINGS.scheduler,
        seed: Math.min(2147483647, Math.max(0, seed)),
        enableSlg: Boolean(input.enableSlg),
    };
}

/** Build the exact request the Rust command validates; the prompt is forwarded unchanged. */
export function buildColabGenerateRequest(
    settings: ColabApiSettings,
    input: { prompt: string; negativePrompt?: string }
): ColabGenerateRequest {
    return {
        requestId: crypto.randomUUID(),
        prompt: input.prompt,
        negativePrompt: input.negativePrompt ?? '',
        ...normalizeColabApiSettings(settings),
    };
}

/** Truthful status text for every runtime state. */
export function describeColabRuntime(
    runtime: ColabRuntimeSnapshot | null,
    elapsedSeconds: number
): string {
    if (!runtime) return 'Colab runtime state is not loaded yet.';
    const minutes = Math.floor(Math.max(0, elapsedSeconds) / 60);
    const parts: string[] = [];
    switch (runtime.state) {
        case 'signed_out':
            parts.push('Not signed in to Google. Connect a Google account to start an app-owned Colab runtime.');
            break;
        case 'idle':
            parts.push('Colab runtime is idle. Start it when you are ready.');
            break;
        case 'waiting_for_t4':
            parts.push(
                minutes >= 1
                    ? `Waiting for a free T4 runtime. Startup has not completed yet after ${minutes} minute${minutes === 1 ? '' : 's'}.`
                    : 'Waiting for a free T4 runtime. Startup has not completed yet.'
            );
            break;
        case 'runtime_starting':
            parts.push('The Colab runtime is starting.');
            break;
        case 'moss_setup':
            parts.push('Setting up the MOSS worker on the Colab runtime.');
            break;
        case 'model_loading': {
            const download = runtime.download;
            if (!download) {
                parts.push('Loading the MOSS-Image model on the Colab runtime.');
            } else if (download.bytesTotal > 0) {
                const doneMb = Math.round(download.bytesDone / 1048576);
                const totalMb = Math.round(download.bytesTotal / 1048576);
                parts.push(`Loading the MOSS-Image model: ${doneMb} / ${totalMb} MB (${download.step}).`);
            } else {
                parts.push(`Loading the MOSS-Image model (${download.step}).`);
            }
            break;
        }
        case 'ready':
            parts.push('Colab runtime is ready.');
            break;
        case 'generating':
            parts.push('Generating an image on the Colab runtime.');
            break;
        case 'stopping':
            parts.push('Stopping the Colab runtime.');
            break;
        case 'stopped':
            parts.push('Colab runtime is stopped.');
            if (runtime.runtimeId) {
                parts.push(`The app-created runtime ${runtime.runtimeId} still exists.`);
            }
            if (runtime.cleanupPending) {
                parts.push('Cleanup is still pending, so the runtime has not been confirmed removed.');
            }
            break;
        case 'recovery_required':
            parts.push(
                runtime.runtimeId
                    ? `Recovery required for runtime ${runtime.runtimeId}. The app-created runtime still exists.`
                    : 'Recovery required. An app-created runtime may still exist.'
            );
            if (runtime.cleanupPending) {
                parts.push('Cleanup is still pending.');
            }
            break;
        case 'error':
            parts.push('Colab reported an error.');
            break;
        default:
            return 'Colab runtime state is not recognised.';
    }
    // Rust only fills this with a bounded, user-safe message.
    const detail = runtime.detailMessage?.trim();
    if (detail) parts.push(detail);
    return parts.join(' ');
}

export const useColabApiStore = defineStore('colabApi', {
    state: (): ColabApiStoreState => ({
        ...DEFAULT_COLAB_API_SETTINGS,
        runtime: null,
        account: emptyAccount(),
        isStarting: false,
        isStopping: false,
        isGenerating: false,
        lastError: '',
        nowMs: Date.now(),
    }),

    getters: {
        phaseElapsedSeconds(state): number {
            if (!state.runtime) return 0;
            return Math.max(0, Math.floor((state.nowMs - state.runtime.phaseStartedAtMs) / 1000));
        },

        statusText(): string {
            return describeColabRuntime(this.runtime, this.phaseElapsedSeconds);
        },

        /** Empty until App.vue reports that the window close listener could not be registered. */
        closeListenerError(): string {
            return closeListenerErrorText.value;
        },

        settings(state): ColabApiSettings {
            return normalizeColabApiSettings(state);
        },
    },

    actions: {
        markCloseListenerReady() {
            closeListenerErrorText.value = '';
        },

        markCloseListenerFailed(message: string) {
            closeListenerErrorText.value = message;
        },

        async initRuntimeState() {
            if (!isTauri()) {
                this.runtime = null;
                return;
            }
            startPhaseTicker(this);
            if (runtimeUnlisten) {
                runtimeUnlisten();
                runtimeUnlisten = null;
            }
            try {
                runtimeUnlisten = await listen<ColabRuntimeSnapshot>('colab-runtime-state', (event) => {
                    // Every event belongs to this single app-owned runtime; nothing to filter.
                    this.runtime = event.payload;
                    this.nowMs = Date.now();
                });
            } catch {
                // A listener failure must not block the snapshot read below.
            }
            try {
                this.runtime = await invoke<ColabRuntimeSnapshot>('colab_runtime_get_state');
                this.nowMs = Date.now();
            } catch (error) {
                this.lastError = errorMessage(error);
            }
            await this.refreshAccount();
        },

        async startRuntime(): Promise<ColabRuntimeSnapshot | null> {
            requireTauri();
            this.isStarting = true;
            this.lastError = '';
            try {
                const snapshot = await invoke<ColabRuntimeSnapshot>('colab_runtime_start', {
                    variant: this.variant,
                });
                this.runtime = snapshot;
                this.nowMs = Date.now();
                return snapshot;
            } catch (error) {
                this.lastError = errorMessage(error);
                throw new Error(this.lastError);
            } finally {
                this.isStarting = false;
            }
        },

        async stopRuntime(): Promise<ColabRuntimeSnapshot | null> {
            requireTauri();
            this.isStopping = true;
            this.lastError = '';
            try {
                const snapshot = await invoke<ColabRuntimeSnapshot>('colab_runtime_stop');
                this.runtime = snapshot;
                this.nowMs = Date.now();
                return snapshot;
            } catch (error) {
                this.lastError = errorMessage(error);
                throw new Error(this.lastError);
            } finally {
                this.isStopping = false;
            }
        },

        async generate(input: { prompt: string; negativePrompt?: string }): Promise<ColabGenerateResponse> {
            requireTauri();
            const request = buildColabGenerateRequest(this.settings, input);
            this.isGenerating = true;
            this.lastError = '';
            try {
                return await invoke<ColabGenerateResponse>('colab_runtime_generate', { request });
            } catch (error) {
                this.lastError = errorMessage(error);
                throw new Error(this.lastError);
            } finally {
                this.isGenerating = false;
            }
        },

        async cancelGenerate(): Promise<boolean> {
            if (!isTauri()) return false;
            try {
                return await invoke<boolean>('colab_runtime_cancel_generate');
            } catch (error) {
                this.lastError = errorMessage(error);
                return false;
            }
        },

        async refreshAccount(): Promise<ColabOAuthStatus | null> {
            if (!isTauri()) return null;
            try {
                const status = await invoke<ColabOAuthStatus>('colab_oauth_status');
                this.account = status;
                return status;
            } catch (error) {
                this.account = { ...this.account, lastError: errorMessage(error) };
                return null;
            }
        },

        async setClientFromPath(path: string): Promise<ColabOAuthStatus> {
            return this.runAccountCommand('colab_oauth_set_client', { path });
        },

        async connectAccount(): Promise<ColabOAuthStatus> {
            return this.runAccountCommand('colab_oauth_start');
        },

        async disconnectAccount(): Promise<ColabOAuthStatus> {
            return this.runAccountCommand('colab_oauth_disconnect');
        },

        async runAccountCommand(
            command: string,
            args?: Record<string, unknown>
        ): Promise<ColabOAuthStatus> {
            requireTauri();
            this.lastError = '';
            try {
                const status = await invoke<ColabOAuthStatus>(command, args);
                this.account = status;
                return status;
            } catch (error) {
                this.lastError = errorMessage(error);
                throw new Error(this.lastError);
            }
        },

        getPreFlightBlockReason(prompt: string): string | null {
            if (!isTauri()) {
                return 'Colab API requires the Tauri desktop app.';
            }
            if (!prompt.trim()) {
                return 'Prompt cannot be empty.';
            }
            if (this.isStarting) {
                return 'The Colab runtime is starting. Wait for it to become ready.';
            }
            if (this.isStopping) {
                return 'The Colab runtime is stopping. Wait for it to stop.';
            }
            if (this.isGenerating || this.runtime?.state === 'generating') {
                return 'The Colab runtime is already generating an image.';
            }
            if (!this.runtime || this.runtime.state !== 'ready') {
                return this.statusText;
            }
            return null;
        },
    },
});
