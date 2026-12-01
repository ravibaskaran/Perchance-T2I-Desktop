import { defineStore } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '../utils/saveImage';
import type { MossTokenStatus } from './mossStore';

export interface PollinationsModelOption {
    id: string;
    name: string;
    description?: string | null;
    supportsImageInput?: boolean;
    maxReferenceImages?: number | null;
}

export const DEFAULT_POLLINATIONS_MODELS: PollinationsModelOption[] = [
    {
        id: 'flux',
        name: 'Flux (Pollinations)',
        description: 'Open-weights Flux Schnell on Pollinations (supports safe=false)',
        supportsImageInput: false,
        maxReferenceImages: null,
    },
    {
        id: 'black-forest-labs/flux.2-klein-4b',
        name: 'Flux 2 Klein 4B (SDXL Replacement)',
        description: 'Modern fast Flux 2 architecture',
        supportsImageInput: true,
        maxReferenceImages: 10,
    },
    {
        id: 'tongyi-mai/z-image-turbo',
        name: 'Z-Image Turbo (Pollinations)',
        description: 'Fast Z-Image Turbo direct',
        supportsImageInput: false,
        maxReferenceImages: null,
    },
];

interface PollinationsState {
    modelId: string;
    customModelId: string;
    safeMode: boolean;
    nologo: boolean;
    enhance: boolean;
    availableModels: PollinationsModelOption[];
    // Transient runtime fields (API key is never persisted here)
    tokenStatus: MossTokenStatus;
    isRefreshingModels: boolean;
    lastError: string;
}

export const usePollinationsStore = defineStore('pollinations', {
    state: (): PollinationsState => ({
        modelId: 'flux',
        customModelId: '',
        safeMode: false,
        nologo: true,
        enhance: false,
        availableModels: [...DEFAULT_POLLINATIONS_MODELS],
        tokenStatus: { configured: false, source: 'none', keyringAvailable: false },
        isRefreshingModels: false,
        lastError: '',
    }),

    getters: {
        effectiveModelId(state): string {
            return state.customModelId.trim() || state.modelId || 'flux';
        },

        effectiveModelName(state): string {
            const custom = state.customModelId.trim();
            if (custom) return custom;
            return state.availableModels.find((m) => m.id === state.modelId)?.name || state.modelId;
        },

        /** Model row for the active ID; null when the user typed an unlisted custom ID. */
        activeModelOption(state): PollinationsModelOption | null {
            return state.availableModels.find((m) => m.id === this.effectiveModelId) ?? null;
        },

        supportsImageInput(): boolean {
            const option = this.activeModelOption;
            return Boolean(option?.supportsImageInput && (option?.maxReferenceImages ?? 1) > 0);
        },

        maxReferenceImages(): number {
            if (!this.supportsImageInput) return 0;
            return Math.max(1, this.activeModelOption?.maxReferenceImages ?? 1);
        },
    },

    actions: {
        initRuntimeState() {
            this.lastError = '';
            void this.refreshTokenStatus();
        },

        async refreshTokenStatus(): Promise<MossTokenStatus> {
            if (!isTauri()) {
                this.tokenStatus = { configured: false, source: 'none', keyringAvailable: false };
                return this.tokenStatus;
            }
            try {
                const res = await invoke<MossTokenStatus>('pollinations_token_status');
                this.tokenStatus = res;
                return res;
            } catch {
                return this.tokenStatus;
            }
        },

        async saveToken(rawToken: string): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('pollinations_set_token', { token: rawToken });
            this.tokenStatus = res;
            return res;
        },

        async clearToken(): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('pollinations_clear_token');
            this.tokenStatus = res;
            return res;
        },

        async refreshModels(): Promise<PollinationsModelOption[]> {
            if (!isTauri()) return this.availableModels;
            this.isRefreshingModels = true;
            try {
                const list = await invoke<PollinationsModelOption[]>('pollinations_list_models');
                if (Array.isArray(list) && list.length > 0) {
                    const liveById = new Map<string, PollinationsModelOption>();
                    for (const item of list) {
                        if (item?.id) liveById.set(item.id, item);
                    }
                    // Defaults first (friendly names), updated with live image-input capability.
                    const merged: PollinationsModelOption[] = DEFAULT_POLLINATIONS_MODELS.map((def) => {
                        const live = liveById.get(def.id);
                        if (!live) return def;
                        return {
                            ...def,
                            name: live.name && live.name !== live.id ? live.name : def.name,
                            description: live.description ?? def.description,
                            supportsImageInput: Boolean(live.supportsImageInput),
                            maxReferenceImages: live.maxReferenceImages ?? null,
                        };
                    });
                    const known = new Set(merged.map((m) => m.id));
                    for (const item of list) {
                        if (item?.id && !known.has(item.id)) merged.push(item);
                    }
                    this.availableModels = merged;
                }
                return this.availableModels;
            } finally {
                this.isRefreshingModels = false;
            }
        },

        getPreFlightBlockReason(prompt: string): string | null {
            if (!isTauri()) {
                return 'Pollinations Direct requires the Tauri desktop app to keep your API key in Windows Credential Manager.';
            }
            if (!this.tokenStatus.configured) {
                return 'Pollinations API key not configured. Add it in Manage Models -> Pollinations Direct.';
            }
            if (!prompt.trim()) {
                return 'Prompt cannot be empty.';
            }
            return null;
        },

        async runGeneration(params: {
            prompt: string;
            negativePrompt: string;
            width: number;
            height: number;
            seed: number;
            referenceImages?: string[];
            maxReferenceImages?: number;
        }): Promise<{ base64: string; mimeType: string }> {
            this.lastError = '';
            try {
                return await invoke<{ base64: string; mimeType: string }>('pollinations_generate', {
                    request: {
                        prompt: params.prompt,
                        negativePrompt: params.negativePrompt,
                        model: this.effectiveModelId,
                        width: params.width,
                        height: params.height,
                        seed: params.seed,
                        safe: this.safeMode,
                        nologo: this.nologo,
                        enhance: this.enhance,
                        referenceImages: params.referenceImages,
                        maxReferenceImages: params.maxReferenceImages,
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
