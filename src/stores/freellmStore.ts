import { defineStore } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '../utils/saveImage';
import type { MossTokenStatus } from './mossStore';

export const DEFAULT_FREELLM_BASE_URL = 'https://freellm.caliverse.com';

export interface FreeLlmImageModel {
    id: number;
    platform: string;
    modelId: string;
    displayName: string;
    enabled: boolean;
    quotaLabel?: string | null;
    keyCount: number;
    isCustom: boolean;
}

export interface FreeLlmModelOption {
    modelId: string;
    displayName: string;
    platform: string;
    enabled: boolean;
    keyCount: number;
    quotaLabel?: string | null;
}

export interface FreeLlmGenerateResponseWire {
    images: Array<{ base64: string; mimeType: string }>;
    model: string;
    provider: string;
    routedVia?: string | null;
}

interface FreeLlmPersistedState {
    baseUrl: string;
    selectedModelId: string;
    customModelId: string;
    cachedModels: FreeLlmImageModel[];
    lastSyncedAt: string | null;
    /** Text model used only by Improve prompt; never used for image generation. */
    improvementTextModel: string;
    // Transient runtime fields (API keys & dashboard credentials are NEVER persisted)
    tokenStatus: MossTokenStatus;
    isSyncing: boolean;
    lastError: string;
}

export function normalizeFreeLlmUrlInput(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_FREELLM_BASE_URL;
    return trimmed.endsWith('/v1') ? trimmed.slice(0, -3).replace(/\/+$/, '') : trimmed;
}

export function parseFreeLlmCatalogImport(rawText: string): FreeLlmImageModel[] {
    const text = rawText.trim();
    if (!text) {
        throw new Error('Paste /api/media JSON or comma/newline separated model IDs first.');
    }

    if (text.startsWith('{') || text.startsWith('[')) {
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : parsed?.models;
        if (!Array.isArray(list)) {
            throw new Error('JSON must be an array or an object with a "models" array from /api/media.');
        }
        const out: FreeLlmImageModel[] = [];
        const seen = new Set<string>();
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const modality = String((item as any).modality ?? 'image').toLowerCase();
            if (modality && modality !== 'image') continue;
            const modelId = String((item as any).modelId ?? (item as any).model_id ?? (item as any).id ?? '').trim();
            if (!modelId || seen.has(modelId)) continue;
            seen.add(modelId);
            out.push({
                id: Number((item as any).id) || 0,
                platform: String((item as any).platform || 'freellmapi'),
                modelId,
                displayName: String((item as any).displayName ?? (item as any).display_name ?? modelId),
                enabled: (item as any).enabled !== false,
                quotaLabel: (item as any).quotaLabel ?? (item as any).quota_label ?? null,
                keyCount: Number((item as any).keyCount ?? (item as any).key_count ?? 1),
                isCustom: Boolean((item as any).isCustom ?? (item as any).is_custom),
            });
        }
        if (out.length === 0) {
            throw new Error('No modality="image" entries found in pasted JSON.');
        }
        return out;
    }

    const ids = text
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    if (ids.length === 0) {
        throw new Error('No valid model IDs found.');
    }
    return Array.from(new Set(ids)).map((id, idx) => ({
        id: -(idx + 1),
        platform: 'manual',
        modelId: id,
        displayName: id,
        enabled: true,
        quotaLabel: null,
        keyCount: 1,
        isCustom: true,
    }));
}

export const useFreellmStore = defineStore('freellm', {
    state: (): FreeLlmPersistedState => ({
        baseUrl: DEFAULT_FREELLM_BASE_URL,
        selectedModelId: 'auto',
        customModelId: '',
        cachedModels: [],
        lastSyncedAt: null,
        improvementTextModel: 'auto',
        tokenStatus: { configured: false, source: 'none', keyringAvailable: false },
        isSyncing: false,
        lastError: '',
    }),

    getters: {
        endpointHost(state): string {
            try {
                return new URL(state.baseUrl).host || 'freellm.caliverse.com';
            } catch {
                return 'freellm.caliverse.com';
            }
        },

        effectiveModelId(state): string {
            return state.customModelId.trim() || state.selectedModelId || 'auto';
        },

        /**
         * Falls back to 'auto' for empty, oversized, whitespace or control-character values.
         * Rust `normalize_text_model` rejects any whitespace and silently sends 'auto', so the
         * displayed value must not accept an id Rust would drop.
         */
        effectiveImprovementTextModel(state): string {
            const raw = state.improvementTextModel;
            if (typeof raw !== 'string') return 'auto';
            const trimmed = raw.trim();
            if (!trimmed || trimmed.length > 200 || /\s/.test(trimmed) || /[\u0000-\u001F\u007F]/.test(trimmed)) {
                return 'auto';
            }
            return trimmed;
        },

        modelOptions(state): FreeLlmModelOption[] {
            const autoOption: FreeLlmModelOption = {
                modelId: 'auto',
                displayName: 'Auto (Router Best Available)',
                platform: 'router',
                enabled: true,
                keyCount: 1,
            };
            const seen = new Set<string>(['auto']);
            const cached: FreeLlmModelOption[] = [];
            for (const m of state.cachedModels) {
                if (!m.modelId || seen.has(m.modelId)) continue;
                seen.add(m.modelId);
                cached.push({
                    modelId: m.modelId,
                    displayName: m.displayName || m.modelId,
                    platform: m.platform,
                    enabled: m.enabled,
                    keyCount: m.keyCount,
                    quotaLabel: m.quotaLabel,
                });
            }
            return [autoOption, ...cached];
        },

        effectiveModelName(): string {
            const target = this.effectiveModelId;
            return this.modelOptions.find((m) => m.modelId === target)?.displayName || target;
        },
    },

    actions: {
        initRuntimeState() {
            this.lastError = '';
            this.isSyncing = false;
            this.baseUrl = normalizeFreeLlmUrlInput(this.baseUrl);
            void this.refreshTokenStatus();
        },

        setBaseUrl(raw: string) {
            this.baseUrl = normalizeFreeLlmUrlInput(raw);
        },

        setImprovementTextModel(value: string) {
            this.improvementTextModel = String(value ?? '').trim().slice(0, 200) || 'auto';
        },

        async refreshTokenStatus(): Promise<MossTokenStatus | null> {
            if (!isTauri()) {
                this.tokenStatus = { configured: false, source: 'none', keyringAvailable: false };
                return this.tokenStatus;
            }
            try {
                const res = await invoke<MossTokenStatus>('freellm_token_status');
                this.tokenStatus = res;
                return res;
            } catch {
                return null;
            }
        },

        async saveToken(rawToken: string): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('freellm_set_token', { token: rawToken });
            this.tokenStatus = res;
            return res;
        },

        async clearToken(): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('freellm_clear_token');
            this.tokenStatus = res;
            return res;
        },

        async syncViaLogin(email: string, password: string): Promise<FreeLlmImageModel[]> {
            if (!isTauri()) {
                throw new Error('Live FreeLLMAPI sync requires the desktop app.');
            }
            this.isSyncing = true;
            this.lastError = '';
            try {
                const list = await invoke<FreeLlmImageModel[]>('freellm_sync_media_models', {
                    baseUrl: this.baseUrl,
                    email: email.trim(),
                    password,
                });
                this.cachedModels = list;
                this.lastSyncedAt = new Date().toISOString();
                if (
                    this.selectedModelId !== 'auto'
                    && !list.some((m) => m.modelId === this.selectedModelId)
                ) {
                    this.selectedModelId = 'auto';
                }
                return list;
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                this.lastError = msg;
                throw new Error(msg);
            } finally {
                this.isSyncing = false;
            }
        },

        importMediaCatalog(rawText: string): FreeLlmImageModel[] {
            const parsed = parseFreeLlmCatalogImport(rawText);
            this.cachedModels = parsed;
            this.lastSyncedAt = new Date().toISOString();
            this.lastError = '';
            return parsed;
        },

        clearCachedModels() {
            this.cachedModels = [];
            this.lastSyncedAt = null;
            this.selectedModelId = 'auto';
        },

        getPreFlightBlockReason(prompt: string): string | null {
            if (!isTauri()) {
                return 'FreeLLMAPI requires the desktop app to keep your API key in Windows Credential Manager.';
            }
            if (!this.tokenStatus.configured) {
                return 'FreeLLMAPI key not configured. Open Manage Providers -> FreeLLMAPI to add it.';
            }
            if (!prompt.trim()) {
                return 'Prompt cannot be empty.';
            }
            return null;
        },

        async runGeneration(params: {
            prompt: string;
            width: number;
            height: number;
            n: number;
        }): Promise<FreeLlmGenerateResponseWire> {
            this.lastError = '';
            try {
                return await invoke<FreeLlmGenerateResponseWire>('freellm_generate', {
                    request: {
                        baseUrl: this.baseUrl,
                        model: this.effectiveModelId,
                        prompt: params.prompt,
                        n: params.n,
                        width: params.width,
                        height: params.height,
                    },
                });
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                this.lastError = msg;
                throw new Error(msg);
            }
        },
    },
});
