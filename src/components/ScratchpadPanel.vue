<script setup lang="ts">
import { computed } from 'vue';
import { useScratchpadStore } from '../stores/scratchpadStore';
import { useGeneratorStore } from '../stores/generatorStore';
import { useMossStore } from '../stores/mossStore';
import { isGuidanceLocked } from '../utils/mossLogic';

defineProps<{
    /** Render as the Scratchpad workspace editor: always visible, no Hide action. */
    embedded?: boolean;
}>();

const scratchpadStore = useScratchpadStore();
const store = useGeneratorStore();
const mossStore = useMossStore();

const negativeIgnoredLabel = computed(() => {
    if (store.config.provider === 'freellm') return 'Ignored by FreeLLMAPI';
    if (
        store.config.provider === 'moss'
        && !mossStore.isGenericProfile
        && isGuidanceLocked(mossStore.mode)
    ) {
        return 'Locked in Draft/Fast mode';
    }
    return '';
});

const translationLabel = computed(() =>
    store.config.language === 'vi' && store.config.provider !== 'moss' ? 'auto-translated from VI' : ''
);

const hasAnyText = computed(() => scratchpadStore.positiveText.length > 0 || scratchpadStore.negativeText.length > 0);

const emit = defineEmits<{
    (event: 'clear-requested', target: 'positive' | 'negative' | 'all'): void;
}>();
</script>

<template>
    <section v-if="embedded || scratchpadStore.isOpen" class="scratchpad-panel" aria-label="Persistent scratchpad">
        <header class="sp-header">
            <div class="sp-title-group">
                <i class="pi pi-bookmark sp-icon"></i>
                <span class="sp-title">Persistent Scratchpad</span>
                <span class="sp-badge tabular" :class="{ active: scratchpadStore.hasAnyActive }"
                    data-testid="scratchpad-status-badge">
                    {{ scratchpadStore.activeSummaryLabel }}
                </span>
                <span class="sp-hint">
                    Persists across sessions · merged into every generation when enabled<span
                        v-if="translationLabel"> ({{ translationLabel }})</span>
                </span>
            </div>

            <div class="sp-controls">
                <div class="sp-segmented" role="group" aria-label="Positive context placement">
                    <button type="button" data-testid="scratchpad-placement-prepend"
                        :class="{ active: scratchpadStore.placement === 'prepend' }"
                        :aria-pressed="scratchpadStore.placement === 'prepend'"
                        @click="scratchpadStore.placement = 'prepend'">Prepend</button>
                    <button type="button" data-testid="scratchpad-placement-append"
                        :class="{ active: scratchpadStore.placement === 'append' }"
                        :aria-pressed="scratchpadStore.placement === 'append'"
                        @click="scratchpadStore.placement = 'append'">Append</button>
                </div>
                <button v-if="hasAnyText" type="button" class="sp-text-btn" data-testid="scratchpad-clear-all"
                    @click="embedded ? emit('clear-requested', 'all') : scratchpadStore.clearAll()">Clear all</button>
                <button v-if="!embedded" type="button" class="sp-text-btn" data-testid="scratchpad-hide-btn"
                    title="Hide scratchpad" @click="scratchpadStore.setOpen(false)">Hide</button>
            </div>
        </header>

        <div class="sp-body">
            <div class="sp-col">
                <div class="sp-col-head">
                    <label class="sp-toggle">
                        <input type="checkbox" v-model="scratchpadStore.positiveEnabled"
                            data-testid="scratchpad-pos-toggle" />
                        <span>Positive Context</span>
                    </label>
                    <span class="sp-count tabular" data-testid="scratchpad-pos-count">{{ scratchpadStore.positiveText.trim().length }}</span>
                    <button type="button" class="sp-clear" data-testid="scratchpad-pos-clear"
                        :disabled="!scratchpadStore.positiveText"
                        @click="embedded ? emit('clear-requested', 'positive') : scratchpadStore.clearPositive()">Clear</button>
                </div>
                <textarea v-model="scratchpadStore.positiveText" data-testid="scratchpad-pos-input" rows="2"
                    class="sp-textarea" :class="{ dimmed: !scratchpadStore.positiveEnabled }"
                    aria-label="Persistent positive context"
                    placeholder="Persistent positive context (character sheet, quality tags, lighting...)"></textarea>
            </div>

            <div class="sp-col">
                <div class="sp-col-head">
                    <label class="sp-toggle">
                        <input type="checkbox" v-model="scratchpadStore.negativeEnabled"
                            data-testid="scratchpad-neg-toggle" />
                        <span>Negative Context</span>
                    </label>
                    <span v-if="negativeIgnoredLabel" class="sp-neg-hint" data-testid="scratchpad-neg-hint">
                        {{ negativeIgnoredLabel }}
                    </span>
                    <button type="button" class="sp-clear" data-testid="scratchpad-neg-clear"
                        :disabled="!scratchpadStore.negativeText"
                        @click="embedded ? emit('clear-requested', 'negative') : scratchpadStore.clearNegative()">Clear</button>
                </div>
                <textarea v-model="scratchpadStore.negativeText" data-testid="scratchpad-neg-input" rows="2"
                    class="sp-textarea" :class="{ dimmed: !scratchpadStore.negativeEnabled }"
                    aria-label="Persistent negative context"
                    placeholder="Persistent negative exclusions (watermark, bad anatomy, blurry...)"></textarea>
            </div>
        </div>
    </section>
</template>

<style scoped>
.scratchpad-panel {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.sp-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    min-height: 2rem;
    padding: 0.25rem 0.75rem;
    border-bottom: 1px solid var(--app-border);
    background: var(--app-sidebar);
}

.sp-title-group {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
}

.sp-icon {
    font-size: 0.72rem;
    color: var(--app-text-muted);
}

.sp-title {
    font-size: 0.8rem;
    font-weight: 600;
    white-space: nowrap;
}

.sp-badge {
    font-size: 0.64rem;
    font-weight: 700;
    padding: 0.05rem 0.4rem;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    color: var(--app-text-muted);
    white-space: nowrap;
}

.sp-badge.active {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
}

.sp-hint {
    font-size: 0.67rem;
    color: var(--app-text-subtle);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
}

.sp-controls {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    flex-shrink: 0;
}

.sp-segmented {
    display: inline-flex;
    border: 1px solid var(--app-border);
    border-radius: 6px;
    overflow: hidden;
}

.sp-segmented button {
    padding: 0.12rem 0.45rem;
    font-size: 0.67rem;
    border: none;
    background: transparent;
    color: var(--app-text-muted);
    cursor: pointer;
}

.sp-segmented button.active {
    background: var(--app-accent);
    color: var(--app-accent-fg);
    font-weight: 600;
}

.sp-text-btn {
    padding: 0.15rem 0.3rem;
    font-size: 0.7rem;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--app-text-muted);
    cursor: pointer;
}

.sp-text-btn:hover {
    background: var(--app-hover);
    color: var(--app-text);
}

.sp-body {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.65rem;
    padding: 0.5rem 0.75rem;
    background: var(--app-panel);
    border-bottom: 1px solid var(--app-border);
    max-height: 7.75rem;
    overflow: hidden;
}

.sp-col {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    min-width: 0;
}

.sp-col-head {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
}

.sp-toggle {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.7rem;
    color: var(--app-text-muted);
    cursor: pointer;
    min-width: 0;
}

.sp-toggle input {
    margin: 0;
    width: 0.8rem;
    height: 0.8rem;
    accent-color: var(--app-accent);
}

.sp-count {
    font-size: 0.64rem;
    color: var(--app-text-subtle);
}

.sp-neg-hint {
    font-size: 0.62rem;
    padding: 0 0.3rem;
    border-radius: 999px;
    background: var(--app-elevated);
    color: var(--app-text-subtle);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.sp-clear {
    margin-left: auto;
    padding: 0 0.25rem;
    font-size: 0.65rem;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--app-text-muted);
    cursor: pointer;
}

.sp-clear:hover:not(:disabled) {
    background: var(--app-hover);
    color: var(--app-text);
}

.sp-clear:disabled {
    opacity: 0.4;
    cursor: default;
}

.sp-textarea {
    width: 100%;
    min-height: 2.6rem;
    resize: none;
    scrollbar-width: none;
    font-family: inherit;
    font-size: 0.75rem;
    line-height: 1.35;
    padding: 0.35rem 0.5rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    color: var(--app-text);
}

.sp-textarea::-webkit-scrollbar {
    display: none;
}

.sp-textarea:focus {
    outline: none;
    border-color: var(--app-selected-border);
}

.sp-textarea.dimmed {
    opacity: 0.55;
}

@media (max-width: 900px) {
    .sp-hint {
        display: none;
    }

    .sp-body {
        grid-template-columns: 1fr;
        max-height: 10.5rem;
        overflow-y: auto;
        scrollbar-width: none;
    }

    .sp-body::-webkit-scrollbar {
        display: none;
    }
}
</style>
