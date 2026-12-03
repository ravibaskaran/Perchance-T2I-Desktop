<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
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

/** FreeLLM text model for the rewrite. Independent of the image provider/model and never persisted. */
// why free text: the freellm_list_text_models catalog consumer is deliberately deferred, so no live listing is fetched here.
const textModel = ref('auto');
const panelOpen = ref(false);
const stale = ref(false);
const targetLabel = ref('');
const profileLabel = ref('');

const machine = createImprovementMachine({
    baseUrl: () => freellmStore.baseUrl,
    textModel: () => textModel.value,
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

async function improve(): Promise<void> {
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
    <div class="iph">
        <div class="iph-bar">
            <Button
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
            <label class="iph-model-label" for="iph-text-model">Text model</label>
            <input
                id="iph-text-model"
                v-model="textModel"
                class="iph-model-input"
                type="text"
                spellcheck="false"
                autocomplete="off"
                placeholder="auto"
                aria-describedby="iph-model-hint"
                data-testid="improve-text-model"
            />
        </div>
        <p id="iph-model-hint" class="iph-hint">
            FreeLLM text model for the rewrite. Any catalog text-model id may be entered; the image
            provider and model below are not changed.
        </p>
        <p class="iph-disclosure" data-testid="improve-disclosure">
            Improve prompt sends your positive draft and the selected image-model context (a safe
            provider and model label) to {{ freellmStore.endpointHost }}. Scratchpad, negative
            prompt, styles, images, history and endpoint details are not included in the prompt. Your saved
            FreeLLM key is sent to this host in an authorization header.
        </p>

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

.iph-model-label {
    color: var(--app-text-muted);
    font-size: 0.75rem;
}

.iph-model-input {
    box-sizing: border-box;
    flex: 1;
    min-width: 5rem;
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--app-border-strong);
    border-radius: 6px;
    background: var(--app-elevated);
    color: var(--app-text);
    font: inherit;
    font-size: 0.75rem;
}

.iph :focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

.iph-hint {
    margin: 0;
    color: var(--app-text-subtle);
    font-size: 0.75rem;
}

.iph-disclosure {
    margin: 0;
    padding: 0.375rem 0.625rem;
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
    color: var(--app-text-muted);
    font-size: 0.75rem;
    line-height: 1.4;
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
