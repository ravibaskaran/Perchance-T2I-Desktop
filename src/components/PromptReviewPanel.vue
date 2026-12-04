<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Button from 'primevue/button';
import { sanitizeSuggestion, type ImprovementState } from '../utils/promptImprovement';

const props = withDefaults(
    defineProps<{
        originalDraft: string;
        suggestion: string;
        targetLabel: string;
        profileLabel: string;
        state: ImprovementState;
        error: string;
        hostLabel: string;
        showDisclosure?: boolean;
        stale?: boolean;
    }>(),
    {
        showDisclosure: true,
        stale: false,
    },
);

const emit = defineEmits(['use', 'keep', 'cancel', 'close', 'retry']);

const panelRef = ref<HTMLElement | null>(null);
const edited = ref(sanitizeSuggestion(props.suggestion));
let previouslyFocused: HTMLElement | null = null;

watch(
    () => props.suggestion,
    (value) => {
        edited.value = sanitizeSuggestion(value);
    },
);

const isReview = computed(() => props.state === 'review');
const canUse = computed(() => isReview.value && !props.stale && edited.value.trim().length > 0);
const statusText = computed(() => {
    if (props.stale) return 'The draft or image target changed. Request a fresh suggestion before using this one.';
    return '';
});

function applySuggestion(): void {
    const value = sanitizeSuggestion(edited.value);
    if (!value || !canUse.value) return;
    emit('use', value);
}

onMounted(async () => {
    const active = document.activeElement;
    previouslyFocused = active instanceof HTMLElement ? active : null;
    await nextTick();
    panelRef.value?.focus();
});

onBeforeUnmount(() => {
    previouslyFocused?.focus();
    previouslyFocused = null;
});
</script>

<template>
    <section
        ref="panelRef"
        class="prp"
        role="region"
        aria-labelledby="prp-title"
        :aria-busy="props.state === 'requesting'"
        data-testid="prompt-review-panel"
        tabindex="-1"
        @keydown.esc.stop="emit('close')"
    >
        <header class="prp-head">
            <i class="pi pi-sparkles prp-icon" aria-hidden="true"></i>
            <h2 id="prp-title" class="prp-title">Review prompt suggestion</h2>
            <Button
                icon="pi pi-times"
                text
                rounded
                type="button"
                aria-label="Close prompt review"
                data-testid="prompt-review-close"
                @click="emit('close')"
            />
        </header>

        <p v-if="props.showDisclosure" class="prp-disclosure" data-testid="prompt-review-disclosure">
            Improve prompt sends a request to the /v1/chat/completions endpoint on {{ props.hostLabel }}
            and sends your saved FreeLLM key to that host in an Authorization header. The body holds a
            fixed system instruction, your positive draft, a safe image-target label (provider and
            model family, or 'unknown'), the selected prompt-profile guidance, and the model, stream
            and max_tokens control fields; scratchpad, negative prompt, style, images, history and
            endpoint URLs are not included. It does not change the image provider or model and does
            not generate an image.
        </p>

        <dl class="prp-meta">
            <div class="prp-meta-row">
                <dt>Image target</dt>
                <dd data-testid="prompt-review-target">{{ props.targetLabel }}</dd>
            </div>
            <div class="prp-meta-row">
                <dt>Profile</dt>
                <dd data-testid="prompt-review-profile">{{ props.profileLabel }}</dd>
            </div>
        </dl>

        <p v-if="props.error" class="prp-status prp-error" role="alert" data-testid="prompt-review-error">
            {{ props.error }}
        </p>

        <p class="prp-status" role="status" aria-live="polite" data-testid="prompt-review-status">
            <span v-if="props.state === 'requesting'" class="prp-status-inline">
                <i class="pi pi-spinner pi-spin" aria-hidden="true"></i>
                Requesting a suggestion from the text service.
            </span>
            <span v-else>{{ statusText }}</span>
        </p>

        <div class="prp-columns">
            <div class="prp-col">
                <h3 id="prp-original-label" class="prp-col-title">Original draft</h3>
                <p class="prp-original" aria-labelledby="prp-original-label" data-testid="prompt-review-original">{{ props.originalDraft }}</p>
            </div>
            <div class="prp-col">
                <label class="prp-col-title" for="prp-suggestion">Editable suggestion</label>
                <textarea
                    id="prp-suggestion"
                    v-model="edited"
                    class="prp-textarea"
                    rows="6"
                    :disabled="!isReview"
                    aria-describedby="prp-suggestion-hint"
                    data-testid="prompt-review-suggestion"
                ></textarea>
                <p id="prp-suggestion-hint" class="prp-hint">
                    Plain text. Use suggestion replaces only the positive draft.
                </p>
            </div>
        </div>

        <footer class="prp-actions">
            <Button
                v-if="props.error"
                label="Retry"
                icon="pi pi-refresh"
                severity="secondary"
                outlined
                type="button"
                data-testid="prompt-review-retry"
                @click="emit('retry')"
            />
            <span class="prp-spacer"></span>
            <Button label="Close" text type="button" data-testid="prompt-review-close-text" @click="emit('close')" />
            <Button label="Cancel" text type="button" data-testid="prompt-review-cancel" @click="emit('cancel')" />
            <Button
                label="Keep original"
                severity="secondary"
                outlined
                type="button"
                data-testid="prompt-review-keep"
                @click="emit('keep')"
            />
            <Button
                label="Use suggestion"
                icon="pi pi-check"
                type="button"
                data-testid="prompt-review-use"
                :disabled="!canUse"
                @click="applySuggestion"
            />
        </footer>
    </section>
</template>

<style scoped>
.prp {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    box-sizing: border-box;
    max-width: 100%;
    padding: 1rem;
    border: 1px solid var(--app-border);
    border-radius: 12px;
    background: var(--app-card);
    color: var(--app-text);
}

.prp:focus-visible,
.prp :focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

.prp-head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

.prp-icon {
    color: var(--app-accent);
}

.prp-title {
    flex: 1;
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
    color: var(--app-text);
}

.prp-disclosure {
    margin: 0;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--app-accent-border);
    border-radius: 8px;
    background: var(--app-accent-soft);
    color: var(--app-text-muted);
    font-size: 0.8125rem;
    line-height: 1.4;
}

.prp-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1.5rem;
    margin: 0;
    font-size: 0.8125rem;
}

.prp-meta-row {
    display: flex;
    gap: 0.375rem;
}

.prp-meta dt {
    color: var(--app-text-subtle);
}

.prp-meta dd {
    margin: 0;
    color: var(--app-text);
    font-weight: 600;
}

.prp-status {
    min-height: 1.25rem;
    margin: 0;
    color: var(--app-danger);
    font-size: 0.8125rem;
}

.prp-error {
    font-weight: 600;
}

.prp-status-inline {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    color: var(--app-text-muted);
}

.prp-columns {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 0.75rem;
}

.prp-col {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    min-width: 0;
}

.prp-col-title {
    margin: 0;
    color: var(--app-text-muted);
    font-size: 0.8125rem;
    font-weight: 600;
}

.prp-original {
    flex: 1;
    margin: 0;
    padding: 0.5rem 0.625rem;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
    color: var(--app-text);
    font-size: 0.875rem;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}

.prp-textarea {
    box-sizing: border-box;
    width: 100%;
    min-height: 8rem;
    padding: 0.5rem 0.625rem;
    border: 1px solid var(--app-border-strong);
    border-radius: 8px;
    background: var(--app-elevated);
    color: var(--app-text);
    font: inherit;
    font-size: 0.875rem;
    line-height: 1.5;
    resize: vertical;
}

.prp-hint {
    margin: 0;
    color: var(--app-text-subtle);
    font-size: 0.75rem;
}

.prp-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
}

.prp-spacer {
    flex: 1;
}

@media (max-width: 1024px) {
    .prp {
        max-height: min(60vh, 480px);
        overflow-y: auto;
    }
}

@media (prefers-reduced-motion: reduce) {
    .prp,
    .prp * {
        transition: none !important;
        animation: none !important;
    }
}
</style>
