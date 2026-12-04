import { defineStore } from 'pinia';
import { models as builtInModelList, type ModelInfo } from '../constants/models';
import { useGeneratorStore } from './generatorStore';
import {
    COLAB_MOSS_MODEL_ID,
    COLAB_NOTEBOOK_DEFAULT_MODEL_ID,
    COLAB_PEPPER0_MODEL_ID as REGISTRY_JANKU_ID,
    isColabNotebookModel,
    type ColabMossVariant,
} from '../utils/colabRegistry';

export type ResponseOutputType = 'json' | 'image';

export const COLAB_PEPPER0_MODEL_ID = REGISTRY_JANKU_ID;
export { COLAB_MOSS_MODEL_ID };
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

function notebookPreset(id: string, label: string, name: string): ModelPreset {
    return {
        id,
        label,
        model: {
            id,
            name,
            url: '',
            method: 'POST',
            headers: '',
            payload: '',
            responseType: 'json',
            imageField: '',
            errorField: '',
            enabled: true,
        },
    };
}

export const MODEL_PRESETS: ModelPreset[] = [
    notebookPreset(COLAB_MOSS_MODEL_ID, 'Colab MOSS-Image (Browser Notebook)', 'Colab MOSS-Image'),
    notebookPreset(COLAB_PEPPER0_MODEL_ID, 'Colab JANKU v5 + Pepper0 (Browser Notebook)', 'Colab JANKU v5 + Pepper0'),
];

export const COLAB_PRESET_IDS: string[] = [COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID];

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
    /** Persisted active notebook entry. Generator sync corrects it when the draft is not a notebook model. */
    colabActiveModelId: string;
    colabActiveVariant: ColabMossVariant;
}

export const useModelsStore = defineStore('models', {
    state: (): ModelsState => ({
        builtInEnabled: Object.fromEntries(builtInModelList.map(m => [m.id, true])),
        customModels: createDefaultColabModels(),
        colabActiveModelId: COLAB_NOTEBOOK_DEFAULT_MODEL_ID,
        colabActiveVariant: 'sft',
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
                .filter(m => m.enabled || isColabNotebookModel(m.id))
                .map(m => ({
                    id: m.id,
                    name: m.name,
                    isBuiltIn: false,
                    url: m.url,
                }));

            return [...enabledBuiltIn, ...enabledCustom];
        },

        activeNotebookModelId(): string {
            const draftModelId = useGeneratorStore().config.model;
            return isColabNotebookModel(draftModelId)
                ? draftModelId
                : COLAB_NOTEBOOK_DEFAULT_MODEL_ID;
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

        /** Keep the persisted active notebook entry aligned with the draft selection. */
        syncActiveNotebookModel(draftModelId: string) {
            this.colabActiveModelId = isColabNotebookModel(draftModelId)
                ? draftModelId
                : COLAB_NOTEBOOK_DEFAULT_MODEL_ID;
        },

        migrateLegacyColabModels(): { removed: number; added: boolean } {
            const legacySet = new Set<string>(LEGACY_COLAB_MODEL_IDS);
            const before = this.customModels.length;
            this.customModels = this.customModels.filter(m => !legacySet.has(m.id));
            const removed = before - this.customModels.length;

            let added = false;
            const mossPreset = MODEL_PRESETS.find(p => p.id === COLAB_MOSS_MODEL_ID);
            if (mossPreset && !this.customModels.some(m => m.id === COLAB_MOSS_MODEL_ID)) {
                this.customModels.unshift({
                    ...mossPreset.model,
                    isBuiltIn: false,
                });
                added = true;
            }
            return { removed, added };
        },

        ensureRegisteredColabModels(): number {
            let added = 0;
            for (const presetId of COLAB_PRESET_IDS) {
                const preset = MODEL_PRESETS.find(p => p.id === presetId);
                if (!preset) continue;

                const existing = this.customModels.find(m => m.id === preset.model.id);
                if (!existing) {
                    this.customModels.push({
                        ...preset.model,
                        isBuiltIn: false,
                    });
                    added += 1;
                }
            }
            return added;
        },

        async initColabEnvironment(): Promise<void> {
            this.migrateLegacyColabModels();
            this.ensureRegisteredColabModels();
            this.syncActiveNotebookModel(useGeneratorStore().config.model);
        },

        runWithColabLock<T>(task: () => Promise<T>): Promise<T> {
            // Local custom endpoints still benefit from serializing shared GPU work.
            const next = colabExecutionQueue.then(task, task);
            colabExecutionQueue = next.then(
                () => undefined,
                () => undefined
            );
            return next;
        },
    },
});
