<script setup lang="ts">
import { computed, ref } from 'vue';
import { useConfirm } from 'primevue/useconfirm';
import ScratchpadPanel from './ScratchpadPanel.vue';
import { useGeneratorStore } from '../stores/generatorStore';
import { normalizeScratchpadSegment, useScratchpadStore } from '../stores/scratchpadStore';
import { resolvePromptStrings } from '../utils/textToImageApi';

const scratchpad = useScratchpadStore();
const store = useGeneratorStore();
const confirm = useConfirm();

const statusMessage = ref('');

type SourceKind = 'plain' | 'draft' | 'context';

interface PreviewPart {
    text: string;
    kind: SourceKind;
}

/** Mark which part of the resolved prompt came from the draft and which from the scratchpad. */
const splitSources = (full: string, segments: Array<{ text: string; kind: 'draft' | 'context' }>): PreviewPart[] => {
    let rest = full;
    const parts: PreviewPart[] = [];
    while (rest) {
        let at = -1;
        let hit: { text: string; kind: 'draft' | 'context' } | null = null;
        for (const segment of segments) {
            if (!segment.text) continue;
            const index = rest.indexOf(segment.text);
            if (index !== -1 && (at === -1 || index < at)) {
                at = index;
                hit = segment;
            }
        }
        if (!hit) {
            parts.push({ text: rest, kind: 'plain' });
            break;
        }
        if (at > 0) parts.push({ text: rest.slice(0, at), kind: 'plain' });
        parts.push({ text: hit.text, kind: hit.kind });
        rest = rest.slice(at + hit.text.length);
    }
    return parts;
};

const resolved = computed(() => resolvePromptStrings(store.config));
const positiveContext = computed(() =>
    scratchpad.hasActivePositive ? normalizeScratchpadSegment(scratchpad.activePositiveText) : ''
);
const negativeContext = computed(() =>
    scratchpad.hasActiveNegative ? normalizeScratchpadSegment(scratchpad.activeNegativeText) : ''
);
const positiveParts = computed(() =>
    splitSources(resolved.value.prompt, [
        { text: positiveContext.value, kind: 'context' },
        { text: store.config.prompt.trim(), kind: 'draft' },
    ])
);
const negativeParts = computed(() =>
    splitSources(resolved.value.negative, [
        { text: negativeContext.value, kind: 'context' },
        { text: store.config.negative.trim(), kind: 'draft' },
    ])
);
const placementLabel = computed(() => (scratchpad.placement === 'prepend' ? 'before' : 'after'));

const partClass = (kind: SourceKind): string => {
    if (kind === 'context') return 'src-context';
    if (kind === 'draft') return 'src-draft';
    return '';
};

const requestClear = (target: 'positive' | 'negative' | 'all') => {
    const labels = {
        positive: 'positive context',
        negative: 'negative context',
        all: 'positive and negative context',
    };
    confirm.require({
        header: 'Clear scratchpad?',
        message: `Remove the saved ${labels[target]}? This cannot be undone.`,
        icon: 'pi pi-exclamation-triangle',
        acceptClass: 'p-button-danger',
        acceptLabel: 'Clear',
        rejectLabel: 'Cancel',
        accept: () => {
            if (target === 'positive') scratchpad.clearPositive();
            else if (target === 'negative') scratchpad.clearNegative();
            else scratchpad.clearAll();
            statusMessage.value = `Cleared ${labels[target]}.`;
        },
    });
};
</script>

<template>
    <div class="scratchpad-workspace" data-testid="scratchpad-workspace">
        <div class="ws-scroll">
            <div class="ws-inner">
                <header class="ws-head">
                    <div class="ws-head-text">
                        <h1>Scratchpad</h1>
                        <p class="ws-sub">
                            Reusable context merged into every generation while it is enabled. Switching workspaces
                            never changes these drafts or toggles.
                        </p>
                    </div>
                    <span class="ws-badge" :class="{ on: scratchpad.hasAnyActive }"
                        data-testid="scratchpad-workspace-summary">
                        {{ scratchpad.activeSummaryLabel }}
                    </span>
                </header>

                <div class="ctx-explain" data-testid="scratchpad-merge-explainer">
                    <p>
                        <strong>Positive context</strong> is merged {{ placementLabel }} the draft text.
                    </p>
                    <p>
                        <strong>Negative context</strong> is always appended after the negative draft.
                        Art styles wrap the merged prompt.
                    </p>
                </div>

                <div class="ws-panel">
                    <ScratchpadPanel embedded @clear-requested="requestClear" />
                </div>

                <section class="ws-section" aria-labelledby="scratchpad-preview-title">
                    <div class="ws-section-head">
                        <h2 id="scratchpad-preview-title">Final prompt preview</h2>
                        <div class="legend" aria-hidden="true">
                            <span class="legend-item"><span class="swatch draft"></span>Draft</span>
                            <span class="legend-item"><span class="swatch context"></span>Scratchpad</span>
                        </div>
                    </div>
                    <p class="preview-label">Positive prompt</p>
                    <div class="preview-box" data-testid="scratchpad-preview-prompt">
                        <template v-if="resolved.prompt">
                            <span v-for="(part, index) in positiveParts" :key="index"
                                :class="partClass(part.kind)">{{ part.text }}</span>
                        </template>
                        <span v-else class="preview-empty">
                            No prompt yet. Add a draft in Create, or enable positive context above.
                        </span>
                    </div>
                    <p class="preview-label">Negative prompt</p>
                    <div class="preview-box" data-testid="scratchpad-preview-negative">
                        <template v-if="resolved.negative">
                            <span v-for="(part, index) in negativeParts" :key="index"
                                :class="partClass(part.kind)">{{ part.text }}</span>
                        </template>
                        <span v-else class="preview-empty">No negative prompt.</span>
                    </div>
                    <p class="preview-note">
                        Preview only. Generate stays on Create and uses the existing order: draft, then scratchpad,
                        then style.
                    </p>
                </section>

                <section class="ws-section" aria-labelledby="scratchpad-clear-title">
                    <h2 id="scratchpad-clear-title">Clear context</h2>
                    <p class="ws-sub">Clearing asks for confirmation and cannot be undone.</p>
                    <div class="clear-row">
                        <button type="button" class="act-btn" :disabled="!scratchpad.positiveText"
                            data-testid="scratchpad-clear-positive" @click="requestClear('positive')">
                            Clear positive
                        </button>
                        <button type="button" class="act-btn" :disabled="!scratchpad.negativeText"
                            data-testid="scratchpad-clear-negative" @click="requestClear('negative')">
                            Clear negative
                        </button>
                        <button type="button" class="act-btn danger"
                            :disabled="!scratchpad.positiveText && !scratchpad.negativeText"
                            data-testid="scratchpad-clear-both" @click="requestClear('all')">
                            Clear all
                        </button>
                    </div>
                    <p class="sr-only" role="status" aria-live="polite">{{ statusMessage }}</p>
                </section>
            </div>
        </div>
    </div>
</template>

<style scoped>
.scratchpad-workspace {
    flex: 1;
    display: flex;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--app-bg);
    color: var(--app-text);
}

.ws-scroll {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 1.25rem 1.5rem 2rem;
}

.ws-inner {
    max-width: 58rem;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    min-width: 0;
}

.ws-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
}

.ws-head-text {
    min-width: 0;
}

.ws-head h1 {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 650;
    letter-spacing: -0.01em;
}

.ws-sub {
    margin: 0.35rem 0 0;
    font-size: 0.78rem;
    line-height: 1.45;
    color: var(--app-text-muted);
    max-width: 46rem;
}

.ws-badge {
    flex-shrink: 0;
    font-size: 0.68rem;
    font-weight: 700;
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    color: var(--app-text-muted);
    background: var(--app-card);
}

.ws-badge.on {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
}

.ctx-explain {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem 1.75rem;
    padding: 0.6rem 0.75rem;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
}

.ctx-explain p {
    margin: 0;
    font-size: 0.76rem;
    line-height: 1.45;
    color: var(--app-text-muted);
}

.ctx-explain strong {
    color: var(--app-text);
    font-weight: 600;
}

.ws-panel {
    min-width: 0;
    border: 1px solid var(--app-border);
    border-radius: 10px;
    overflow: hidden;
    background: var(--app-card);
}

.ws-panel :deep(.sp-body) {
    max-height: none;
    overflow: visible;
}

.ws-panel :deep(.sp-textarea) {
    min-height: 7rem;
}

.ws-section {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    min-width: 0;
}

.ws-section h2 {
    margin: 0;
    font-size: 0.88rem;
    font-weight: 650;
}

.ws-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    min-width: 0;
}

.legend {
    display: inline-flex;
    gap: 0.75rem;
    font-size: 0.68rem;
    color: var(--app-text-muted);
}

.legend-item {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
}

.swatch {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 2px;
    border: 1px solid var(--app-border-strong);
}

.swatch.draft {
    background: var(--app-elevated);
}

.swatch.context {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
}

.preview-label {
    margin: 0.35rem 0 0;
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--app-text-muted);
}

.preview-box {
    max-height: 12rem;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.6rem 0.7rem;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
    font-size: 0.78rem;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--app-text);
}

.preview-empty {
    color: var(--app-text-subtle);
}

.preview-note {
    margin: 0.15rem 0 0;
    font-size: 0.7rem;
    color: var(--app-text-subtle);
}

.src-context {
    background: var(--app-accent-soft);
    color: var(--app-text);
    border-radius: 3px;
    box-shadow: inset 0 0 0 1px var(--app-accent-border);
}

.src-draft {
    background: var(--app-elevated);
    border-radius: 3px;
}

.clear-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
}

.act-btn {
    padding: 0.32rem 0.7rem;
    font-size: 0.75rem;
    font-weight: 500;
    border-radius: 6px;
    border: 1px solid var(--app-border-strong);
    background: var(--app-card);
    color: var(--app-text);
    cursor: pointer;
}

.act-btn:hover:not(:disabled) {
    background: var(--app-hover);
}

.act-btn.danger {
    border-color: var(--app-danger-border);
    color: var(--app-danger);
}

.act-btn:disabled {
    opacity: 0.5;
    cursor: default;
}

@media (prefers-reduced-motion: reduce) {
    .act-btn {
        transition: none;
    }
}
</style>
