<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Button from 'primevue/button';
import Tag from 'primevue/tag';
import { useGeneratorStore } from '../stores/generatorStore';
import {
    COLAB_JANKU_DISPLAY_NAME,
    COLAB_JANKU_NOTEBOOK_URL,
    COLAB_MOSS_DISPLAY_NAME,
    COLAB_MOSS_NOTEBOOK_URL,
    COLAB_PEPPER0_MODEL_ID,
    isColabNotebookModel,
    type ColabHandoffBundle,
    type NotebookField,
} from '../utils/colabRegistry';
import { useScratchpadStore } from '../stores/scratchpadStore';
import ImportReviewDialog from './ImportReviewDialog.vue';

const props = defineProps<{
    modelId: string;
}>();

const store = useGeneratorStore();
const scratchpadStore = useScratchpadStore();

const panelRef = ref<HTMLElement | null>(null);
const importVisible = ref(false);
const isPreparing = ref(false);
const stale = ref(false);
const copyStatus = ref('');
const copyFailed = ref(false);
const prepareFailed = ref(false);

const notebookModelId = computed(() => (isColabNotebookModel(props.modelId) ? props.modelId : ''));
const isJanku = computed(() => notebookModelId.value === COLAB_PEPPER0_MODEL_ID);
const displayName = computed(() => (isJanku.value ? COLAB_JANKU_DISPLAY_NAME : COLAB_MOSS_DISPLAY_NAME));
const notebookUrl = computed(() => (isJanku.value ? COLAB_JANKU_NOTEBOOK_URL : COLAB_MOSS_NOTEBOOK_URL));

const bundle = computed<ColabHandoffBundle | null>(() => {
    const last = store.lastColabHandoff;
    return last && last.modelId === notebookModelId.value ? last : null;
});

const parameterBlock = computed<NotebookField | null>(
    () => bundle.value?.fields.find((field) => field.key === 'parameters_block') ?? null
);

const visibleFields = computed(() => bundle.value?.fields.filter((field) => field.key !== 'parameters_block') ?? []);

const unverifiedNote = computed(() => {
    if (!(bundle.value ? !bundle.value.verified : isJanku.value)) return '';
    return 'JANKU field names and seed behavior have not been verified against the notebook. End-to-end use is unverified.';
});

const showUnverified = computed(() => (bundle.value ? !bundle.value.verified : isJanku.value));

const steps = [
    'Choose a notebook model.',
    'Enter the prompt and settings in the app.',
    'Open the notebook in your browser.',
    'Paste each value into the notebook form field with the same name.',
    'Run the cell and download the image.',
    'Import the image here.',
];

const refreshStale = async () => {
    stale.value = bundle.value ? await store.isColabHandoffStale() : false;
};

// Debounced so typing a Vietnamese draft does not translate on every keystroke.
let staleTimer: ReturnType<typeof setTimeout> | null = null;
const scheduleStaleCheck = () => {
    if (staleTimer) clearTimeout(staleTimer);
    staleTimer = setTimeout(() => {
        staleTimer = null;
        void refreshStale();
    }, 200);
};

watch(
    () => [store.config, store.lastColabHandoff, store.sampleFolderFiles.length, scratchpadStore.activePositiveText, scratchpadStore.activeNegativeText, scratchpadStore.positiveEnabled, scratchpadStore.negativeEnabled, scratchpadStore.placement],
    scheduleStaleCheck,
    { deep: true }
);

onBeforeUnmount(() => {
    if (staleTimer) clearTimeout(staleTimer);
});

watch(
    () => props.modelId,
    () => {
        stale.value = false;
        copyStatus.value = '';
        copyFailed.value = false;
    }
);

const prepare = async () => {
    if (!notebookModelId.value) return;
    isPreparing.value = true;
    copyFailed.value = false;
    prepareFailed.value = false;
    copyStatus.value = '';
    try {
        await store.prepareColabHandoff();
        await refreshStale();
    } catch {
        // Do not expose provider, prompt, or internal error details in the UI.
        prepareFailed.value = true;
    } finally {
        isPreparing.value = false;
    }
};

const copyValue = async (value: string, key: string) => {
    copyFailed.value = false;
    try {
        if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
            throw new Error('Clipboard is not available.');
        }
        await navigator.clipboard.writeText(value);
        copyStatus.value = key;
    } catch {
        copyStatus.value = '';
        copyFailed.value = true;
    }
};

const reveal = async () => {
    await nextTick();
    const element = panelRef.value;
    if (!element || typeof element.scrollIntoView !== 'function') return;
    const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
};

defineExpose({ reveal });
</script>

<template>
    <section ref="panelRef" class="notebook-panel" aria-labelledby="colab-notebook-title"
        data-testid="colab-notebook-panel">
        <header class="panel-head">
            <div class="head-text">
                <h3 id="colab-notebook-title">Colab notebook</h3>
                <span class="head-model">{{ displayName }}</span>
            </div>
            <div class="head-tags">
                <Tag value="Manual" severity="info" class="panel-tag" data-testid="colab-manual-badge" />
                <Tag v-if="showUnverified" value="Unverified" severity="warn" class="panel-tag"
                    data-testid="colab-unverified-badge" />
            </div>
        </header>

        <p class="panel-lede">
            The app does not connect to Colab. You run the notebook in your browser and import the result.
        </p>

        <ol class="step-list" data-testid="colab-notebook-steps">
            <li v-for="(step, index) in steps" :key="step" class="step-item">
                <span class="step-number tabular" aria-hidden="true">{{ index + 1 }}</span>
                <span>{{ step }}</span>
            </li>
        </ol>

        <div class="panel-actions">
            <Button icon="pi pi-list" label="Prepare values" size="small" severity="secondary" outlined
                :loading="isPreparing" data-testid="colab-handoff-btn" @click="prepare" />
            <a class="notebook-link" :href="notebookUrl" target="_blank" rel="noopener noreferrer"
                data-testid="colab-open-notebook">
                <i class="pi pi-external-link" aria-hidden="true"></i>
                Open notebook
            </a>
            <Button icon="pi pi-upload" label="Import image" size="small" severity="secondary" text
                data-testid="colab-import-btn" @click="importVisible = true" />
        </div>

        <p v-if="prepareFailed" class="copy-error" role="alert" data-testid="colab-prepare-error">
            Could not prepare notebook values. Try again.
        </p>
        <p v-if="copyFailed" class="copy-error" role="alert" data-testid="colab-copy-error">
            Copy failed. Select the value and copy it manually.
        </p>
        <p v-else-if="copyStatus" class="copy-ok" role="status" data-testid="colab-copy-status">
            Copied {{ copyStatus }}.
        </p>

        <template v-if="bundle">
            <div class="bundle-head">
                <span class="bundle-title">{{ bundle.cellTitle }}</span>
                <span class="bundle-seed">Seed: {{ bundle.seedMode === 'random' ? 'random (0)' : 'fixed' }}</span>
            </div>

            <p v-if="showUnverified && unverifiedNote" class="unverified-note" data-testid="colab-unverified-note">
                {{ unverifiedNote }}
            </p>

            <div v-if="stale" class="stale-note" role="status" data-testid="colab-handoff-stale">
                <span>The draft or settings changed after these values were prepared.</span>
                <Button label="Prepare again" size="small" severity="secondary" text data-testid="colab-prepare-again"
                    :loading="isPreparing" @click="prepare" />
            </div>

            <ul class="field-list" data-testid="colab-handoff-fields">
                <li v-for="field in visibleFields" :key="field.key" class="field-row"
                    :data-testid="`colab-field-${field.key}`">
                    <div class="field-text">
                        <span class="field-label">{{ field.label }}</span>
                        <span class="field-value" aria-hidden="true" :title="field.value">{{ field.value }}</span>
                        <span class="sr-only">{{ field.label }}: {{ field.value }}</span>
                        <span v-if="field.warning" class="field-warning">{{ field.warning }}</span>
                    </div>
                    <div class="field-actions">
                        <Button icon="pi pi-copy" label="Copy" size="small" severity="secondary" text
                            :aria-label="`Copy ${field.label}`" :data-testid="`colab-copy-${field.key}`"
                            @click="copyValue(field.value, field.label)" />
                        <Button v-if="field.singleLineValue !== undefined && field.singleLineValue !== field.value"
                            label="Copy single-line" size="small" severity="secondary" text
                            :aria-label="`Copy ${field.label} as a single line`"
                            :data-testid="`colab-copy-single-${field.key}`"
                            @click="copyValue(field.singleLineValue, `${field.label} single-line`)" />
                    </div>
                </li>
            </ul>

            <div v-if="isJanku && parameterBlock" class="block-copy" data-testid="colab-parameters-block">
                <div class="block-head">
                    <span class="field-label">Full parameter block</span>
                    <Button icon="pi pi-copy" label="Copy block" size="small" severity="secondary" text
                        data-testid="colab-copy-block" @click="copyValue(parameterBlock.value, 'parameter block')" />
                </div>
                <pre class="block-text">{{ parameterBlock.value }}</pre>
            </div>

            <div v-if="bundle.warnings.length" class="note-group" data-testid="colab-handoff-warnings">
                <span class="note-title">Warnings</span>
                <ul class="note-list">
                    <li v-for="warning in bundle.warnings" :key="warning">{{ warning }}</li>
                </ul>
            </div>

            <div v-if="bundle.notes.length" class="note-group" data-testid="colab-handoff-notes">
                <span class="note-title">Notes</span>
                <ul class="note-list">
                    <li v-for="note in bundle.notes" :key="note">{{ note }}</li>
                </ul>
            </div>
        </template>

        <p v-else class="panel-empty" data-testid="colab-handoff-empty">
            Prepare the values to see the notebook form fields for this model.
        </p>

        <p class="cache-note" data-testid="colab-cache-note">
            While the same Colab runtime is running, the notebook reuses the files it already downloaded. They are
            stored on the runtime, not on Google Drive, and a reset or a deleted runtime downloads them again. This was
            not measured by the app.
        </p>

        <ImportReviewDialog v-model:visible="importVisible" :bundle="bundle" :model-id="notebookModelId"
            :bundle-stale="stale" />
    </section>
</template>

<style scoped>
.notebook-panel {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    min-width: 0;
    padding: 0.6rem 0.65rem;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
    color: var(--app-text);
    scroll-margin-block: 0.5rem;
}

.panel-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.5rem;
}

.head-text {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
}

.head-text h3 {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 650;
    letter-spacing: -0.01em;
}

.head-model {
    font-size: 0.72rem;
    color: var(--app-text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.head-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    flex-shrink: 0;
}

.panel-tag {
    font-size: 0.62rem;
    padding: 0.1rem 0.4rem;
}

.panel-lede,
.panel-empty,
.cache-note {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.45;
    color: var(--app-text-muted);
}

.step-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 0.18rem;
}

.step-item {
    display: flex;
    align-items: flex-start;
    gap: 0.4rem;
    font-size: 0.72rem;
    line-height: 1.35;
    color: var(--app-text-muted);
}

.step-number {
    flex-shrink: 0;
    width: 1.05rem;
    height: 1.05rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    background: var(--app-elevated);
    color: var(--app-text-subtle);
    font-size: 0.62rem;
    font-weight: 600;
}

.panel-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
}

.notebook-link {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.3rem 0.45rem;
    border-radius: 6px;
    border: 1px solid var(--app-border-strong);
    background: var(--app-card);
    color: var(--app-text);
    font-size: 0.74rem;
    font-weight: 500;
    text-decoration: none;
}

.notebook-link:hover {
    background: var(--app-hover);
}

.notebook-link:focus-visible,
.panel-actions :deep(.p-button:focus-visible),
.field-actions :deep(.p-button:focus-visible),
.block-head :deep(.p-button:focus-visible),
.block-copy:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

.bundle-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
    padding-top: 0.1rem;
    border-top: 1px solid var(--app-border);
}

.bundle-title {
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--app-text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.bundle-seed {
    flex-shrink: 0;
    font-size: 0.68rem;
    color: var(--app-text-subtle);
    font-variant-numeric: tabular-nums;
}

.unverified-note {
    margin: 0;
    padding: 0.3rem 0.45rem;
    border: 1px solid var(--app-danger-border);
    border-radius: 6px;
    background: var(--app-danger-soft);
    color: var(--app-danger);
    font-size: 0.7rem;
    line-height: 1.35;
}

.stale-note {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.35rem;
    padding: 0.3rem 0.45rem;
    border: 1px solid var(--app-accent-border);
    border-radius: 6px;
    background: var(--app-accent-soft);
    font-size: 0.71rem;
    line-height: 1.35;
    color: var(--app-text);
}

.field-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
}

.field-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.4rem;
    padding: 0.25rem 0.35rem;
    border: 1px solid var(--app-border);
    border-radius: 6px;
    background: var(--app-card);
    min-width: 0;
}

.field-text {
    display: flex;
    flex-direction: column;
    gap: 0.05rem;
    min-width: 0;
    flex: 1;
}

.field-label {
    font-family: monospace;
    font-size: 0.66rem;
    font-weight: 600;
    color: var(--app-text-subtle);
    letter-spacing: 0.01em;
}

.field-value {
    font-size: 0.74rem;
    color: var(--app-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
}

.field-warning {
    font-size: 0.66rem;
    line-height: 1.35;
    color: var(--app-danger);
}

.field-actions {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.1rem;
    flex-shrink: 0;
}

.block-copy {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.35rem 0.4rem;
    border: 1px solid var(--app-border);
    border-radius: 6px;
    background: var(--app-card);
}

.block-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
}

.block-text {
    margin: 0;
    max-height: 9rem;
    overflow: auto;
    font-family: monospace;
    font-size: 0.68rem;
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--app-text);
}

.note-group {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
}

.note-title {
    font-size: 0.68rem;
    font-weight: 650;
    color: var(--app-text-subtle);
    text-transform: uppercase;
    letter-spacing: 0.04em;
}

.note-list {
    margin: 0;
    padding-left: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.12rem;
    font-size: 0.7rem;
    line-height: 1.4;
    color: var(--app-text-muted);
}

.copy-ok,
.copy-error {
    margin: 0;
    font-size: 0.7rem;
}

.copy-ok {
    color: var(--app-accent);
}

.copy-error {
    color: var(--app-danger);
}

.sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
}

@media (prefers-reduced-motion: reduce) {
    .notebook-panel {
        scroll-behavior: auto;
    }

    .notebook-link {
        transition: none;
    }
}
</style>
