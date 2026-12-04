<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, type ComponentPublicInstance } from 'vue';
import Button from 'primevue/button';
import { useGeneratorStore } from '../stores/generatorStore';
import { useFreellmStore } from '../stores/freellmStore';
import { resolveActiveImageTarget } from '../utils/imageTarget';
import { resolvePromptProfile } from '../utils/promptProfiles';
import {
    createImprovementMachine,
    currentContext,
    type ImprovementSnapshot,
} from '../utils/promptImprovement';
import PromptReviewPanel from './PromptReviewPanel.vue';

const store = useGeneratorStore();
const freellmStore = useFreellmStore();

const panelOpen = ref(false);
const stale = ref(false);
const targetLabel = ref('');
const profileLabel = ref('');

/** Transient first-use gate: the first click discloses the request instead of sending it. Never persisted. */
const firstUsePending = ref(true);
const aiInfoOpen = ref(false);
const improveBtn = ref<ComponentPublicInstance | null>(null);
const aiInfoBtn = ref<ComponentPublicInstance | null>(null);
const continueBtn = ref<ComponentPublicInstance | null>(null);

const machine = createImprovementMachine({
    baseUrl: () => freellmStore.baseUrl,
    textModel: () => freellmStore.effectiveImprovementTextModel,
});

const snap = ref<ImprovementSnapshot>(machine.getSnapshot());
const sync = () => {
    snap.value = machine.getSnapshot();
};

/** Live draft + effective image target + profile, recomputed whenever any of them changes. */
const live = computed(() => {
    const target = resolveActiveImageTarget();
    return currentContext(store.config.prompt, target, resolvePromptProfile(target));
});

watch(live, (current) => {
    if (!machine.invalidate(current)) return;
    stale.value = true;
    sync();
});

const panelError = computed(() => (stale.value ? '' : snap.value.error));

async function openAiInfo(): Promise<void> {
    aiInfoOpen.value = true;
    if (!firstUsePending.value) return;
    await nextTick();
    continueBtn.value?.$el?.focus();
}

function closeAiInfo(): void {
    if (!aiInfoOpen.value) return;
    aiInfoOpen.value = false;
    aiInfoBtn.value?.$el?.focus();
}

async function toggleAiInfo(): Promise<void> {
    if (aiInfoOpen.value) {
        closeAiInfo();
        return;
    }
    await openAiInfo();
}

async function runImprovement(): Promise<void> {
    stale.value = false;
    panelOpen.value = true;
    const target = resolveActiveImageTarget();
    const profile = resolvePromptProfile(target);
    targetLabel.value = target.safeLabel;
    profileLabel.value = profile.label;
    const pending = machine.request(store.config.prompt, target, profile);
    sync();
    await pending;
    sync();
}

async function improve(): Promise<void> {
    // The first click only discloses; nothing leaves the app until Continue is pressed.
    if (firstUsePending.value) {
        stale.value = false;
        await openAiInfo();
        return;
    }
    await runImprovement();
}

async function continueAndImprove(): Promise<void> {
    if (!firstUsePending.value) return;
    firstUsePending.value = false;
    aiInfoOpen.value = false;
    // Focus Improve so the review panel captures it and returns focus there on close.
    improveBtn.value?.$el?.focus();
    await runImprovement();
}

function onEscape(): void {
    closeAiInfo();
}

function onUse(value: string): void {
    const applied = machine.accept(value);
    if (applied === null) return;
    store.config.prompt = applied;
    stale.value = false;
    panelOpen.value = false;
    sync();
}

function dismiss(action: 'keep' | 'cancel' | 'close'): void {
    machine[action]();
    stale.value = false;
    panelOpen.value = false;
    sync();
}

// Unmounting mid-request drops the pending result so a late response never lands.
onBeforeUnmount(() => machine.close());
</script>

<template>
    <div class="iph" @keydown.esc="onEscape">
        <div class="iph-bar">
            <Button
                ref="improveBtn"
                label="Improve prompt"
                icon="pi pi-sparkles"
                severity="secondary"
                outlined
                size="small"
                type="button"
                data-testid="improve-prompt-btn"
                :loading="snap.state === 'requesting'"
                @click="improve"
            />
            <Button
                ref="aiInfoBtn"
                label="AI info"
                icon="pi pi-info-circle"
                severity="secondary"
                text
                size="small"
                type="button"
                data-testid="improve-ai-info-btn"
                aria-controls="iph-ai-info"
                :aria-expanded="aiInfoOpen ? 'true' : 'false'"
                @click="toggleAiInfo"
            />
        </div>

        <section
            v-show="aiInfoOpen"
            id="iph-ai-info"
            class="iph-ai-info"
            role="region"
            aria-label="AI information"
            data-testid="improve-ai-info"
            @keydown.esc.stop.prevent="closeAiInfo"
        >
            <header class="iph-ai-info-head">
                <h2 class="iph-ai-info-title">AI information</h2>
                <Button
                    icon="pi pi-times"
                    text
                    rounded
                    size="small"
                    type="button"
                    aria-label="Close AI information"
                    data-testid="improve-ai-info-close"
                    @click="closeAiInfo"
                />
            </header>
            <p class="iph-ai-info-text" data-testid="improve-ai-info-text">
                Improve prompt sends a request to the /v1/chat/completions endpoint on
                {{ freellmStore.endpointHost }} and sends your saved FreeLLM key to that host in an
                Authorization header. The body holds a fixed system instruction, your positive draft,
                a safe image-target label (provider and model family, or 'unknown'), the selected
                prompt-profile guidance, and the model, stream and max_tokens control fields;
                scratchpad, negative prompt, style, images, history and endpoint URLs are not
                included. It does not change the image provider or model and does not generate an
                image.
            </p>
            <p class="iph-ai-info-model" data-testid="improve-ai-info-model">
                Text model: {{ freellmStore.effectiveImprovementTextModel }}. Set it in
                Settings &gt; Generation.
            </p>
            <div v-if="firstUsePending" class="iph-ai-info-gate">
                <p class="iph-ai-info-gate-text">
                    Nothing has been sent yet. Continue sends one request with the details above.
                </p>
                <Button
                    ref="continueBtn"
                    label="Continue and improve"
                    icon="pi pi-check"
                    size="small"
                    type="button"
                    data-testid="improve-continue-btn"
                    @click="continueAndImprove"
                />
            </div>
        </section>

        <div v-if="stale" class="iph-stale" role="status" aria-live="polite" data-testid="improve-stale">
            <span>Suggestion expired.</span>
            <Button
                label="Request a fresh suggestion"
                icon="pi pi-refresh"
                severity="secondary"
                outlined
                size="small"
                type="button"
                data-testid="improve-fresh-btn"
                @click="improve"
            />
        </div>

        <div v-if="panelOpen" class="iph-panel">
            <PromptReviewPanel
                :original-draft="store.config.prompt"
                :suggestion="snap.suggestion"
                :target-label="targetLabel"
                :profile-label="profileLabel"
                :state="snap.state"
                :error="panelError"
                :host-label="freellmStore.endpointHost"
                :show-disclosure="true"
                :stale="stale"
                @use="onUse"
                @keep="dismiss('keep')"
                @cancel="dismiss('cancel')"
                @close="dismiss('close')"
                @retry="improve"
            />
        </div>
    </div>
</template>

<style scoped>
.iph {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    min-width: 0;
}

.iph-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
}

.iph :focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

/* A bounded inline disclosure: it scrolls inside the control pane and never overlays the image stage. */
.iph-ai-info {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    box-sizing: border-box;
    max-height: min(38vh, 300px);
    min-width: 0;
    overflow-y: auto;
    padding: 0.5rem 0.625rem;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
    color: var(--app-text);
    font-size: 0.75rem;
    line-height: 1.45;
}

.iph-ai-info-head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

.iph-ai-info-title {
    flex: 1;
    margin: 0;
    color: var(--app-text);
    font-size: 0.8125rem;
    font-weight: 600;
}

.iph-ai-info-text,
.iph-ai-info-gate-text {
    margin: 0;
}

.iph-ai-info-model {
    margin: 0;
    color: var(--app-text-muted);
}

.iph-ai-info-gate {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding-top: 0.375rem;
    border-top: 1px solid var(--app-border);
}

.iph-stale {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    padding: 0.375rem 0.625rem;
    border: 1px solid var(--app-accent-border);
    border-radius: 8px;
    background: var(--app-accent-soft);
    color: var(--app-text);
    font-size: 0.75rem;
}

/* A bounded inspector: it scrolls inside the control pane and never overlays the image stage. */
.iph-panel {
    max-height: min(64vh, 560px);
    min-width: 0;
    overflow-y: auto;
}

@media (max-width: 1100px) {
    .iph-panel {
        max-height: min(52vh, 420px);
    }
}

@media (prefers-reduced-motion: reduce) {
    .iph,
    .iph * {
        transition: none !important;
        animation: none !important;
    }
}
</style>
