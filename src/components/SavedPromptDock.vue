<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import Button from 'primevue/button';
import Tag from 'primevue/tag';
import Checkbox from 'primevue/checkbox';
import { invoke } from '@tauri-apps/api/core';
import { useConfirm } from 'primevue/useconfirm';
import { useToast } from 'primevue/usetoast';
import { useGeneratorStore } from '../stores/generatorStore';
import { useModelsStore } from '../stores/modelsStore';
import { useMossStore } from '../stores/mossStore';
import { isTauri } from '../utils/saveImage';
import { entriesToInspectedRecord, readPngTextChunks } from '../utils/pngMetadata';
import {
    buildInspectionRecord,
    checkRestoreCompatibility,
    formatMossModeLabel,
    isDraftEqualToRecord,
    type InspectedRecord,
} from '../utils/generationSnapshot';

const store = useGeneratorStore();
const modelsStore = useModelsStore();
const mossStore = useMossStore();
const confirm = useConfirm();
const toast = useToast();

const isCollapsed = ref(false);
const showDetails = ref(false);
const userToggledCollapse = ref(false);

const isLoading = ref(false);
const loadError = ref<string | null>(null);
const inspectedRecord = ref<InspectedRecord | null>(null);
const externalRecord = ref<InspectedRecord | null>(null);

let requestSeq = 0;

const updateAutoCollapse = () => {
    if (userToggledCollapse.value) return;
    if (typeof window !== 'undefined') {
        isCollapsed.value = window.innerHeight < 680;
    }
};

onMounted(() => {
    updateAutoCollapse();
    if (typeof window !== 'undefined') {
        window.addEventListener('resize', updateAutoCollapse);
    }
});

onBeforeUnmount(() => {
    if (typeof window !== 'undefined') {
        window.removeEventListener('resize', updateAutoCollapse);
    }
});

const toggleCollapsed = () => {
    userToggledCollapse.value = true;
    isCollapsed.value = !isCollapsed.value;
};

const refreshInspection = async () => {
    const seq = ++requestSeq;
    const activeGroup = store.selectedGroup;
    const activeImage = store.selectedImage;
    const targetId = activeImage?.id ?? activeGroup?.id ?? '';

    if (externalRecord.value) {
        inspectedRecord.value = externalRecord.value;
        isLoading.value = false;
        loadError.value = null;
        return;
    }

    if (!activeGroup && !activeImage) {
        inspectedRecord.value = null;
        isLoading.value = false;
        loadError.value = null;
        return;
    }

    isLoading.value = true;
    loadError.value = null;

    try {
        const record = buildInspectionRecord(activeGroup, activeImage, (id) => modelsStore.getModelName(id));
        // Yield a microtask so rapid selection changes can exercise stale-request guard cleanly
        await Promise.resolve();

        const currentTargetId = store.selectedImage?.id ?? store.selectedGroup?.id ?? '';
        if (seq !== requestSeq || currentTargetId !== targetId) {
            return;
        }
        inspectedRecord.value = record;
    } catch (e) {
        if (seq !== requestSeq) return;
        inspectedRecord.value = null;
        loadError.value = e instanceof Error ? e.message : String(e);
    } finally {
        if (seq === requestSeq) {
            isLoading.value = false;
        }
    }
};

watch(
    () => [
        store.selectedGroup?.id ?? null,
        store.selectedImage?.id ?? null,
        store.selectedImage?.status ?? null,
        store.selectedImage?.seed ?? null,
    ],
    () => {
        externalRecord.value = null;
        void refreshInspection();
    },
    { immediate: true }
);

const headerSummary = computed(() => {
    const rec = inspectedRecord.value;
    if (!rec) return '';
    const parts = [rec.modelName];
    if (rec.mode) parts.push(formatMossModeLabel(rec.mode));
    if (typeof rec.seed === 'number' && rec.seed >= 0) parts.push(`Seed ${rec.seed}`);
    return parts.join(' · ');
});

const resolvedDiffers = computed(() => {
    const rec = inspectedRecord.value;
    if (!rec?.resolvedPrompt) return false;
    return rec.resolvedPrompt.trim() !== rec.displayPrompt.trim();
});

const resolvedNegativeDiffers = computed(() => {
    const rec = inspectedRecord.value;
    if (!rec?.resolvedNegative) return false;
    return rec.resolvedNegative.trim() !== rec.negativePrompt.trim();
});

/** Import provenance only; older images without it keep their previous rendering. */
const importProvenanceLabel = (provenance: string): string => {
    switch (provenance) {
        case 'embedded':
            return 'Imported: values read from the file';
        case 'user_confirmed':
            return 'Imported: values you confirmed';
        default:
            return 'Imported: values unknown';
    }
};

const seedSourceText = (source?: string): string => {
    switch (source) {
        case 'embedded':
            return 'read from the file';
        case 'user_confirmed':
            return 'you confirmed';
        default:
            return 'unknown';
    }
};

const handleCopyPrompt = async () => {
    const rec = inspectedRecord.value;
    if (!rec?.displayPrompt) return;
    try {
        await navigator.clipboard.writeText(rec.displayPrompt);
        toast.add({ severity: 'success', summary: 'Copied', detail: 'Saved prompt copied.', life: 2000 });
    } catch {
        toast.add({ severity: 'error', summary: 'Copy Failed', detail: 'Could not access clipboard.', life: 2500 });
    }
};

const handleUseAsDraft = () => {
    const rec = inspectedRecord.value;
    if (!rec) return;

    if (store.config.prompt === rec.displayPrompt) {
        toast.add({ severity: 'info', summary: 'No Change', detail: 'Prompt is already in the draft.', life: 2000 });
        return;
    }

    const expectedRecordId = rec.recordId;
    confirm.require({
        header: 'Replace current draft?',
        message: 'This replaces the current prompt draft only. It will not generate an image.',
        icon: 'pi pi-pencil',
        acceptLabel: 'Continue',
        rejectLabel: 'Cancel',
        accept: () => {
            if (inspectedRecord.value?.recordId !== expectedRecordId) return;
            store.applyInspectorPrompt(rec.displayPrompt);
            toast.add({ severity: 'success', summary: 'Draft Updated', detail: 'Saved prompt copied to draft.', life: 2000 });
        },
    });
};

const handleRestoreAll = () => {
    const rec = inspectedRecord.value;
    if (!rec) return;

    if (
        isDraftEqualToRecord(rec, store.config, {
            mode: mossStore.mode,
            steps: mossStore.steps,
            cfg: mossStore.cfg,
            width: mossStore.width,
            height: mossStore.height,
            seed: mossStore.seed,
        })
    ) {
        toast.add({ severity: 'info', summary: 'No Change', detail: 'These settings are already in the draft.', life: 2000 });
        return;
    }

    const targetProvider = rec.provider === 'moss' ? 'moss' : 'proxy';
    const compat = checkRestoreCompatibility(rec, targetProvider);
    const warningSuffix = compat.warnings.length > 0 ? ` Note: ${compat.warnings.join(' ')}` : '';
    const expectedRecordId = rec.recordId;

    confirm.require({
        header: 'Replace current settings?',
        message: `This restores the saved prompt and compatible settings into the draft. It will not generate an image.${warningSuffix}`,
        icon: 'pi pi-history',
        acceptLabel: 'Continue',
        rejectLabel: 'Cancel',
        accept: () => {
            if (inspectedRecord.value?.recordId !== expectedRecordId) return;
            store.applyInspectorSettings(rec);
            toast.add({ severity: 'success', summary: 'Settings Restored', detail: 'Saved settings loaded into draft.', life: 2000 });
        },
    });
};

const handleInspectFile = async () => {
    const seq = ++requestSeq;
    try {
        if (isTauri()) {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const selected = await open({
                multiple: false,
                filters: [{ name: 'Generated Images', extensions: ['png', 'webp'] }],
            });
            if (!selected || typeof selected !== 'string') return;

            isLoading.value = true;
            loadError.value = null;
            const pairs = await invoke<[string, string][]>('read_image_metadata_file', { path: selected });
            if (seq !== requestSeq) return;

            const rec = entriesToInspectedRecord(pairs, selected);
            if (!rec) {
                externalRecord.value = null;
                inspectedRecord.value = null;
                loadError.value = 'No saved prompt metadata found in that file or sidecar.';
            } else {
                externalRecord.value = rec;
                inspectedRecord.value = rec;
                userToggledCollapse.value = true;
                isCollapsed.value = false;
            }
            return;
        }

        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.png,image/png';
        input.onchange = async () => {
            const file = input.files?.[0];
            if (!file) return;
            const localSeq = ++requestSeq;
            isLoading.value = true;
            loadError.value = null;
            try {
                const buf = await file.arrayBuffer();
                const pairs = readPngTextChunks(new Uint8Array(buf));
                if (localSeq !== requestSeq) return;
                const rec = entriesToInspectedRecord(pairs, file.name);
                if (!rec) {
                    inspectedRecord.value = null;
                    loadError.value = 'No saved prompt metadata found in that PNG.';
                } else {
                    externalRecord.value = rec;
                    inspectedRecord.value = rec;
                    userToggledCollapse.value = true;
                    isCollapsed.value = false;
                }
            } catch (err) {
                if (localSeq !== requestSeq) return;
                loadError.value = err instanceof Error ? err.message : String(err);
            } finally {
                if (localSeq === requestSeq) isLoading.value = false;
            }
        };
        input.click();
    } catch (e) {
        if (seq !== requestSeq) return;
        loadError.value = e instanceof Error ? e.message : String(e);
    } finally {
        if (seq === requestSeq) {
            isLoading.value = false;
        }
    }
};

defineExpose({
    setExternalRecord: (record: InspectedRecord | null) => {
        externalRecord.value = record;
        void refreshInspection();
    },
});
</script>

<template>
    <section id="saved-prompt-dock" class="saved-prompt-dock" data-testid="saved-prompt-dock"
        aria-label="Saved prompt inspector">
        <div class="dock-header">
            <button type="button" class="dock-toggle" @click="toggleCollapsed"
                :aria-expanded="!isCollapsed" data-testid="dock-toggle">
                <i :class="isCollapsed ? 'pi pi-chevron-right' : 'pi pi-chevron-down'"></i>
                <span class="dock-title">Saved prompt</span>
                <Tag v-if="inspectedRecord?.sourceKind === 'legacy'" value="Legacy" severity="secondary"
                    class="dock-badge" />
                <Tag v-else-if="inspectedRecord?.sourceKind === 'file'" value="File" severity="info"
                    class="dock-badge" />
                <span v-if="headerSummary" class="dock-summary" :title="headerSummary">{{ headerSummary }}</span>
            </button>

            <div class="dock-actions">
                <Button icon="pi pi-folder-open" size="small" severity="secondary" text
                    v-tooltip.top="'Inspect image file (PNG or WebP + .txt)'" @click="handleInspectFile"
                    data-testid="inspect-file-btn" />
                <template v-if="inspectedRecord">
                    <Button label="Copy" icon="pi pi-copy" size="small" severity="secondary" text
                        @click="handleCopyPrompt" data-testid="copy-saved-prompt" />
                    <Button label="Use as draft" icon="pi pi-arrow-up-left" size="small" severity="secondary" text
                        @click="handleUseAsDraft" data-testid="use-as-draft" />
                    <Button :label="showDetails ? 'Hide details' : 'Details'"
                        :icon="showDetails ? 'pi pi-angle-up' : 'pi pi-angle-down'" size="small" severity="secondary" text
                        @click="showDetails = !showDetails; if (isCollapsed) { userToggledCollapse = true; isCollapsed = false; }"
                        data-testid="toggle-details" />
                </template>
            </div>
        </div>

        <div v-if="!isCollapsed" class="dock-body">
            <div v-if="isLoading" class="dock-state" data-testid="dock-loading" role="status" aria-live="polite">
                Loading saved prompt...
            </div>
            <div v-else-if="loadError" class="dock-state dock-error" data-testid="dock-error" role="alert">
                Couldn't read saved prompt: {{ loadError }}
            </div>
            <div v-else-if="!inspectedRecord" class="dock-state" data-testid="dock-empty" role="status">
                Select an image to inspect its saved prompt.
            </div>
            <template v-else>
                <div class="prompt-scroll" data-testid="saved-prompt-text">
                    <span v-if="inspectedRecord.displayPrompt">{{ inspectedRecord.displayPrompt }}</span>
                    <span v-else class="muted-text">(Empty prompt)</span>
                </div>

                <div v-if="inspectedRecord.sourceKind === 'legacy'" class="legacy-hint" data-testid="legacy-hint">
                    Saved inputs from earlier history format (resolved prompt text was not recorded).
                </div>

                <div v-if="showDetails" class="details-panel" data-testid="dock-details">
                    <div class="details-grid">
                        <div class="detail-row" v-if="resolvedDiffers">
                            <span class="detail-label">Sent prompt</span>
                            <span class="detail-value multiline">{{ inspectedRecord.resolvedPrompt }}</span>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Negative</span>
                            <span class="detail-value multiline">{{ inspectedRecord.negativePrompt || '(None)' }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.scratchpadPositive">
                            <span class="detail-label">Scratchpad (+)</span>
                            <span class="detail-value multiline" data-testid="dock-scratchpad-positive">
                                {{ inspectedRecord.scratchpadPositive }}
                            </span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.scratchpadNegative">
                            <span class="detail-label">Scratchpad (-)</span>
                            <span class="detail-value multiline" data-testid="dock-scratchpad-negative">
                                {{ inspectedRecord.scratchpadNegative }}
                            </span>
                        </div>
                        <div class="detail-row" v-if="resolvedNegativeDiffers">
                            <span class="detail-label">Sent negative</span>
                            <span class="detail-value multiline" data-testid="dock-resolved-negative">
                                {{ inspectedRecord.resolvedNegative }}
                            </span>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Provider</span>
                            <span class="detail-value">{{ inspectedRecord.providerLabel }}</span>
                        </div>
                        <div class="detail-row">
                            <span class="detail-label">Model</span>
                            <span class="detail-value">{{ inspectedRecord.modelName }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.artStyle">
                            <span class="detail-label">Style</span>
                            <span class="detail-value">{{ inspectedRecord.artStyle }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.mode">
                            <span class="detail-label">Mode</span>
                            <span class="detail-value">{{ formatMossModeLabel(inspectedRecord.mode) }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.colabVariant">
                            <span class="detail-label">Variant</span>
                            <span class="detail-value">{{ inspectedRecord.colabVariant.toUpperCase() }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.samplerName || inspectedRecord.scheduler">
                            <span class="detail-label">Sampler</span>
                            <span class="detail-value">{{ [inspectedRecord.samplerName, inspectedRecord.scheduler].filter(Boolean).join(' / ') }}</span>
                        </div>
                        <div class="detail-row" v-if="typeof inspectedRecord.enableSlg === 'boolean'">
                            <span class="detail-label">SLG (L22)</span>
                            <span class="detail-value">{{ inspectedRecord.enableSlg ? 'Enabled' : 'Disabled' }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.loraFilename">
                            <span class="detail-label">LoRA</span>
                            <span class="detail-value">{{ inspectedRecord.loraFilename }}</span>
                        </div>
                        <div class="detail-row" v-if="typeof inspectedRecord.steps === 'number'">
                            <span class="detail-label">Steps</span>
                            <span class="detail-value tabular">{{ inspectedRecord.steps }}</span>
                        </div>
                        <div class="detail-row" v-if="typeof inspectedRecord.guidanceScale === 'number'">
                            <span class="detail-label">Prompt strength</span>
                            <span class="detail-value tabular">{{ inspectedRecord.guidanceScale }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.width && inspectedRecord.height">
                            <span class="detail-label">Size</span>
                            <span class="detail-value tabular">{{ inspectedRecord.width }}x{{ inspectedRecord.height }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.provenance">
                            <span class="detail-label">Values</span>
                            <span class="detail-value" data-testid="dock-import-provenance">{{ importProvenanceLabel(inspectedRecord.provenance) }}</span>
                        </div>
                        <div class="detail-row" v-if="typeof inspectedRecord.seed === 'number'">
                            <span class="detail-label">Seed</span>
                            <span class="detail-value tabular">
                                {{ inspectedRecord.seed >= 0 ? inspectedRecord.seed : 'Random' }}
                                <span v-if="inspectedRecord.provenance" class="muted-text">
                                    ({{ seedSourceText(inspectedRecord.seedSource) }})
                                </span>
                                <span v-else-if="inspectedRecord.seedSource === 'unknown'" class="muted-text">(unverified)</span>
                            </span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.translatedFromLanguage">
                            <span class="detail-label">Translated</span>
                            <span class="detail-value">{{ inspectedRecord.translatedFromLanguage }} -> en</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.createdAt">
                            <span class="detail-label">Created</span>
                            <span class="detail-value tabular">{{ inspectedRecord.createdAt }}</span>
                        </div>
                        <div class="detail-row" v-if="inspectedRecord.errorMessage">
                            <span class="detail-label">Error</span>
                            <span class="detail-value dock-error">{{ inspectedRecord.errorMessage }}</span>
                        </div>
                    </div>
                    <div class="details-footer">
                        <label class="strip-toggle">
                            <Checkbox v-model="store.stripMetadataOnExport" :binary="true" inputId="stripMetaExport" />
                            <span>Strip metadata on export</span>
                        </label>
                        <Button label="Restore all settings" icon="pi pi-history" size="small" severity="secondary"
                            outlined @click="handleRestoreAll" data-testid="restore-all-settings" />
                    </div>
                </div>
            </template>
        </div>
    </section>
</template>

<style scoped>
.saved-prompt-dock {
    background: var(--app-sidebar);
    border-top: 1px solid var(--app-border);
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
}

.dock-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.2rem 0.65rem;
    min-height: 2rem;
}

.dock-toggle {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    background: transparent;
    border: none;
    color: var(--app-text);
    cursor: pointer;
    padding: 0.25rem 0;
    min-width: 0;
    flex: 1;
    text-align: left;
    font-size: 0.85rem;
}

.dock-title {
    font-weight: 600;
    white-space: nowrap;
}

.dock-badge {
    font-size: 0.65rem;
    padding: 0.1rem 0.35rem;
}

.dock-summary {
    color: var(--app-text-muted);
    font-size: 0.75rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.dock-actions {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    flex-shrink: 0;
}

.dock-body {
    padding: 0 0.75rem 0.5rem 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
}

.dock-state {
    font-size: 0.8rem;
    color: var(--app-text-muted);
    padding: 0.25rem 0;
}

.dock-error {
    color: var(--app-danger);
}

.prompt-scroll {
    max-height: 3.25rem;
    overflow-y: auto;
    scrollbar-width: none;
    padding: 0.45rem 0.6rem;
    background: var(--app-panel);
    border: 1px solid var(--app-border);
    border-radius: 6px;
    font-size: 0.85rem;
    line-height: 1.4;
    color: var(--app-text);
    white-space: pre-wrap;
    word-break: break-word;
    user-select: text;
}

.legacy-hint {
    font-size: 0.72rem;
    color: var(--app-text-muted);
}

.muted-text {
    color: var(--app-text-muted);
}

.details-panel {
    background: var(--app-panel);
    border: 1px solid var(--app-border);
    border-radius: 6px;
    padding: 0.5rem 0.6rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
}

.details-grid {
    max-height: 7.5rem;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
}

.detail-row {
    display: grid;
    grid-template-columns: 7.5rem 1fr;
    gap: 0.5rem;
    font-size: 0.78rem;
    align-items: start;
}

.detail-label {
    color: var(--app-text-muted);
    font-weight: 500;
}

.detail-value {
    color: var(--app-text);
    word-break: break-word;
    user-select: text;
}

.detail-value.multiline {
    white-space: pre-wrap;
}

.tabular {
    font-variant-numeric: tabular-nums;
}

.details-footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
}

.strip-toggle {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.76rem;
    color: var(--app-text-muted);
    cursor: pointer;
}
</style>
