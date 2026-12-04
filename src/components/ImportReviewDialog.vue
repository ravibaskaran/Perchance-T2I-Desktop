<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import Button from 'primevue/button';
import Checkbox from 'primevue/checkbox';
import InputNumber from 'primevue/inputnumber';
import { useGeneratorStore } from '../stores/generatorStore';
import { readEmbeddedPngMetadata } from '../utils/pngMetadata';
import { isTauri } from '../utils/saveImage';
import type { ColabHandoffBundle } from '../utils/colabRegistry';

interface ReviewEntry {
    name: string;
    mimeType: string;
    base64: string;
    hasEmbedded: boolean;
}

const props = defineProps<{
    visible: boolean;
    bundle: ColabHandoffBundle | null;
    modelId: string;
    bundleStale: boolean;
}>();

const emit = defineEmits<{
    (e: 'update:visible', value: boolean): void;
}>();

const store = useGeneratorStore();

const dialogRef = ref<HTMLElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const entries = ref<ReviewEntry[]>([]);
const usePreparedValues = ref(false);
const seedInput = ref<number | null>(null);
const error = ref('');
const reading = ref(false);
const importing = ref(false);
const resultCount = ref(0);
const resultLabels = ref<string[]>([]);

let previouslyFocused: HTMLElement | null = null;

const canConfirmBundle = computed(
    () => Boolean(props.bundle && props.bundle.modelId === props.modelId && !props.bundleStale)
);
const done = computed(() => resultCount.value > 0);

const mimeFromName = (name: string, fallback: string): string => {
    const ext = name.split('.').pop()?.toLowerCase();
    if (ext === 'webp') return 'image/webp';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'png') return 'image/png';
    return fallback || 'image/png';
};

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function hasEmbeddedValues(name: string, mimeType: string, base64: string): boolean {
    if (!mimeType.toLowerCase().includes('png')) return false;
    try {
        return readEmbeddedPngMetadata(base64ToBytes(base64), name) !== null;
    } catch {
        return false;
    }
}

function upsertEntry(entry: Omit<ReviewEntry, 'hasEmbedded'>) {
    const existing = entries.value.find((item) => item.name === entry.name && item.base64 === entry.base64);
    if (existing) return;
    entries.value.push({
        ...entry,
        hasEmbedded: hasEmbeddedValues(entry.name, entry.mimeType, entry.base64),
    });
}

function resetSelection() {
    entries.value = [];
    seedInput.value = null;
    error.value = '';
    resultCount.value = 0;
    resultLabels.value = [];
    usePreparedValues.value = canConfirmBundle.value;
}

watch(
    () => props.visible,
    async (open) => {
        if (open) {
            previouslyFocused = (document.activeElement as HTMLElement | null) ?? null;
            resetSelection();
            await nextTick();
            dialogRef.value?.querySelector<HTMLElement>('[data-testid="colab-import-choose"]')?.focus();
        } else {
            previouslyFocused?.focus?.();
            previouslyFocused = null;
        }
    }
);

watch(canConfirmBundle, (available) => {
    if (!available) usePreparedValues.value = false;
});

const close = () => {
    if (importing.value) return;
    emit('update:visible', false);
};

const FOCUSABLE =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const focusableNodes = (): HTMLElement[] => {
    if (!dialogRef.value) return [];
    return Array.from(dialogRef.value.querySelectorAll<HTMLElement>(FOCUSABLE));
};

const onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
        event.stopPropagation();
        close();
        return;
    }
    if (event.key !== 'Tab') return;
    const nodes = focusableNodes();
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
};

const onFilesChosen = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) {
        return;
    }
    reading.value = true;
    error.value = '';
    try {
        for (const file of files) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            upsertEntry({
                name: file.name,
                mimeType: mimeFromName(file.name, file.type),
                base64: bytesToBase64(bytes),
            });
        }
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        reading.value = false;
    }
};

const chooseFiles = () => {
    if (!isTauri()) {
        fileInputRef.value?.click();
        return;
    }
    void (async () => {
        reading.value = true;
        error.value = '';
        try {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const selected = await open({
                multiple: true,
                title: 'Import notebook image(s)',
                filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
            });
            const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
            const { invoke } = await import('@tauri-apps/api/core');
            for (const filePath of paths) {
                const base64 = await invoke<string>('read_local_file_base64', { path: filePath });
                upsertEntry({
                    name: filePath.split(/[\\/]/).pop() || 'notebook_output.png',
                    mimeType: mimeFromName(filePath, 'image/png'),
                    base64,
                });
            }
        } catch (e) {
            error.value = e instanceof Error ? e.message : String(e);
        } finally {
            reading.value = false;
        }
    })();
};

const labelFor = (entry: ReviewEntry): string => {
    if (entry.hasEmbedded) return 'values read from the file';
    if (usePreparedValues.value && canConfirmBundle.value) return 'values you confirmed';
    return 'values unknown';
};

const confirmImport = async () => {
    if (done.value) {
        close();
        return;
    }
    if (!entries.value.length) {
        error.value = 'Choose at least one image to import.';
        return;
    }
    importing.value = true;
    error.value = '';
    try {
        const confirmHandoff = usePreparedValues.value && canConfirmBundle.value;
        const seed = typeof seedInput.value === 'number' && Number.isFinite(seedInput.value) ? seedInput.value : null;
        const added = await store.importExternalImages(
            entries.value.map((entry) => ({
                name: entry.name,
                mimeType: entry.mimeType,
                base64: entry.base64,
            })),
            {
                handoff: confirmHandoff ? props.bundle : null,
                confirmHandoff,
                seed,
            }
        );
        resultCount.value = added;
        resultLabels.value = entries.value.map((entry) => `${entry.name}: ${labelFor(entry)}`);
    } catch (e) {
        error.value = e instanceof Error ? e.message : String(e);
    } finally {
        importing.value = false;
    }
};
</script>

<template>
    <div v-if="visible" class="import-overlay" @mousedown.self="close">
        <div ref="dialogRef" class="import-dialog" role="dialog" aria-modal="true"
            aria-labelledby="colab-import-title" aria-describedby="colab-import-help" data-testid="colab-import-dialog"
            @keydown="onKeydown">
            <header class="import-head">
                <h2 id="colab-import-title">Import notebook image</h2>
                <button type="button" class="close-btn" aria-label="Close import dialog" data-testid="colab-import-close"
                    @click="close">
                    <i class="pi pi-times" aria-hidden="true"></i>
                </button>
            </header>

            <p id="colab-import-help" class="import-help">
                PNG, JPEG and WebP are accepted. A PNG that carries the app or ComfyUI metadata is labelled as read
                from the file. Other files keep unknown values unless you apply the prepared notebook values.
            </p>

            <input ref="fileInputRef" class="file-input" type="file" accept="image/png,image/jpeg,image/webp" multiple
                data-testid="colab-import-file-input" aria-label="Choose notebook images" @change="onFilesChosen" />

            <div class="import-actions">
                <Button icon="pi pi-folder-open" label="Choose images" size="small" severity="secondary" outlined
                    :loading="reading" data-testid="colab-import-choose" @click="chooseFiles" />
                <span class="import-count tabular">{{ entries.length }} selected</span>
            </div>

            <ul v-if="entries.length" class="entry-list" data-testid="colab-import-entries">
                <li v-for="entry in entries" :key="entry.base64.slice(0, 24) + entry.name" class="entry-row">
                    <div class="entry-text">
                        <span class="entry-name">{{ entry.name }}</span>
                        <span class="entry-kind" :class="{ embedded: entry.hasEmbedded }">
                            {{ entry.hasEmbedded ? 'values read from file' : 'no embedded values' }}
                        </span>
                    </div>
                    <Button icon="pi pi-times" size="small" severity="secondary" text
                        :aria-label="`Remove ${entry.name}`"
                        @click="entries = entries.filter((item) => item !== entry)" />
                </li>
            </ul>

            <div v-if="canConfirmBundle" class="confirm-block">
                <div class="confirm-row">
                    <Checkbox v-model="usePreparedValues" :binary="true" inputId="colabUsePreparedValues"
                        data-testid="colab-import-confirm-handoff" />
                    <label for="colabUsePreparedValues" class="confirm-label">
                        Use the prepared notebook values for files without embedded values
                    </label>
                </div>
                <div class="seed-row">
                    <label for="colabImportSeed" class="confirm-label">Seed printed in the notebook (optional)</label>
                    <InputNumber v-model="seedInput" inputId="colabImportSeed" :useGrouping="false" :min="0"
                        placeholder="Leave blank if random" class="seed-input"
                        data-testid="colab-import-seed" />
                </div>
                <p class="confirm-hint">
                    Confirmed values are labelled as values you confirmed. A typed seed becomes a confirmed seed.
                </p>
            </div>
            <p v-else class="confirm-hint" data-testid="colab-import-no-handoff">
                No current prepared values are available for this model. Files without embedded values are imported
                as unknown.
            </p>

            <p v-if="error" class="import-error" role="alert" data-testid="colab-import-error">{{ error }}</p>

            <p v-if="done" class="import-result" role="status" data-testid="colab-import-result">
                Added {{ resultCount }} image{{ resultCount === 1 ? '' : 's' }}.
                <span v-for="label in resultLabels" :key="label" class="result-label">{{ label }}</span>
            </p>

            <footer class="import-footer">
                <Button :label="done ? 'Close' : 'Cancel'" size="small" severity="secondary" text
                    :disabled="importing" @click="close" />
                <Button :label="done ? 'Done' : 'Add to library'" icon="pi pi-upload" size="small"
                    :loading="importing" :disabled="!entries.length && !done" data-testid="colab-import-confirm"
                    @click="confirmImport" />
            </footer>
        </div>
    </div>
</template>

<style scoped>
.import-overlay {
    position: fixed;
    inset: 0;
    z-index: 1200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    background: var(--app-overlay-bg);
}

.import-dialog {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    width: min(30rem, 100%);
    max-height: min(34rem, 100%);
    overflow-y: auto;
    padding: 1rem;
    border: 1px solid var(--app-border-strong);
    border-radius: 12px;
    background: var(--app-card);
    color: var(--app-text);
    box-shadow: 0 18px 40px color-mix(in srgb, var(--app-text), transparent 82%);
}

.import-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
}

.import-head h2 {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 650;
    letter-spacing: -0.01em;
}

.close-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.75rem;
    height: 1.75rem;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--app-text-muted);
    cursor: pointer;
}

.close-btn:hover {
    background: var(--app-hover);
    color: var(--app-text);
}

.import-help,
.confirm-hint {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.45;
    color: var(--app-text-muted);
}

.file-input {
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

.file-input:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

.import-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

.import-count {
    font-size: 0.72rem;
    color: var(--app-text-subtle);
}

.entry-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
    overflow: hidden;
}

.entry-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.4rem 0.55rem;
    border-bottom: 1px solid var(--app-border);
    min-width: 0;
}

.entry-row:last-child {
    border-bottom: none;
}

.entry-text {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
}

.entry-name {
    font-size: 0.78rem;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.entry-kind {
    font-size: 0.68rem;
    color: var(--app-text-subtle);
}

.entry-kind.embedded {
    color: var(--app-accent);
}

.confirm-block {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding: 0.55rem 0.6rem;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
}

.confirm-row,
.seed-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
}

.confirm-label {
    font-size: 0.76rem;
    line-height: 1.35;
    color: var(--app-text);
    cursor: pointer;
}

.seed-row {
    flex-wrap: wrap;
}

.seed-input {
    width: 9rem;
}

.import-error {
    margin: 0;
    padding: 0.35rem 0.5rem;
    border: 1px solid var(--app-danger-border);
    border-radius: 6px;
    background: var(--app-danger-soft);
    color: var(--app-danger);
    font-size: 0.74rem;
}

.import-result {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    margin: 0;
    padding: 0.45rem 0.55rem;
    border: 1px solid var(--app-accent-border);
    border-radius: 8px;
    background: var(--app-accent-soft);
    color: var(--app-text);
    font-size: 0.76rem;
}

.result-label {
    color: var(--app-text-muted);
    font-size: 0.7rem;
    overflow-wrap: anywhere;
}

.import-footer {
    display: flex;
    justify-content: flex-end;
    gap: 0.4rem;
}

.close-btn:focus-visible,
.file-input:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
    .import-dialog {
        scroll-behavior: auto;
    }
}
</style>
