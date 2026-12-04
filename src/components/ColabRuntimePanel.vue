<script setup lang="ts">
import { computed, ref } from 'vue';
import Button from 'primevue/button';
import Checkbox from 'primevue/checkbox';
import InputNumber from 'primevue/inputnumber';
import Select from 'primevue/select';
import SelectButton from 'primevue/selectbutton';
import Tag from 'primevue/tag';
import { useConfirm } from 'primevue/useconfirm';
import { useColabApiStore, type ColabApiVariant, type ColabRuntimeState } from '../stores/colabApiStore';
import { MOSS_COLAB_SAMPLERS, MOSS_COLAB_SCHEDULERS } from '../utils/colabRegistry';

const colab = useColabApiStore();
const confirm = useConfirm();
const actionError = ref('');

const state = computed<ColabRuntimeState | null>(() => colab.runtime?.state ?? null);
const accountEmail = computed(
    () => colab.account.accountEmail || colab.runtime?.accountEmail || ''
);
const accountLabel = computed(() =>
    colab.account.connected ? accountEmail.value || 'Signed in' : 'Not signed in'
);

const STATE_LABELS: Record<ColabRuntimeState, string> = {
    signed_out: 'Signed out',
    idle: 'Idle',
    waiting_for_t4: 'Waiting for T4',
    runtime_starting: 'Runtime starting',
    moss_setup: 'MOSS setup',
    model_loading: 'Model loading',
    ready: 'Ready',
    generating: 'Generating',
    stopping: 'Stopping',
    stopped: 'Stopped',
    recovery_required: 'Recovery required',
    error: 'Error',
};

const stateLabel = computed(() => (state.value ? STATE_LABELS[state.value] : 'Not loaded'));

const stateTone = computed(() => {
    switch (state.value) {
        case 'ready':
            return 'success';
        case 'waiting_for_t4':
        case 'runtime_starting':
        case 'moss_setup':
        case 'model_loading':
        case 'generating':
        case 'stopping':
            return 'warn';
        case 'recovery_required':
        case 'error':
            return 'danger';
        case 'signed_out':
            return 'warn';
        default:
            return 'secondary';
    }
});

const ACTIVE_PHASES: ColabRuntimeState[] = [
    'waiting_for_t4',
    'runtime_starting',
    'moss_setup',
    'model_loading',
    'generating',
    'stopping',
];

const BLOCKED_START_PHASES: ColabRuntimeState[] = [
    'waiting_for_t4',
    'runtime_starting',
    'moss_setup',
    'model_loading',
    'ready',
    'generating',
    'stopping',
    'recovery_required',
];

const startDisabled = computed(
    () =>
        !colab.account.connected ||
        colab.isStarting ||
        colab.isStopping ||
        (state.value !== null && BLOCKED_START_PHASES.includes(state.value))
);

const showStop = computed(
    () =>
        Boolean(colab.runtime?.cleanupPending) ||
        (Boolean(colab.runtime?.runtimeId) &&
            state.value !== null &&
            !['signed_out', 'idle', 'stopped'].includes(state.value))
);

const showReconnect = computed(() => state.value === 'signed_out' || !colab.account.connected);

const showElapsed = computed(() => state.value !== null && ACTIVE_PHASES.includes(state.value));

const showBusy = computed(
    () =>
        colab.isStarting ||
        colab.isGenerating ||
        (state.value !== null &&
            ['waiting_for_t4', 'runtime_starting', 'moss_setup', 'model_loading', 'generating'].includes(state.value))
);

const MB = 1048576;
const formatMb = (bytes: number): string => (Math.max(0, bytes) / MB).toFixed(1);
const downloadLabel = computed(() => {
    const download = colab.runtime?.download;
    if (!download) return '';
    return download.bytesTotal > 0
        ? `${formatMb(download.bytesDone)} of ${formatMb(download.bytesTotal)} MB`
        : `${formatMb(download.bytesDone)} MB so far`;
});

const formatElapsed = (totalSeconds: number): string => {
    const seconds = Math.max(0, Math.floor(totalSeconds));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return rest === 0 ? `${minutes}m` : `${minutes}m ${String(rest).padStart(2, '0')}s`;
};

const variantOptions: { label: string; value: ColabApiVariant }[] = [
    { label: 'SFT', value: 'sft' },
    { label: 'Base', value: 'base' },
];

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const runAction = async (action: () => Promise<unknown>) => {
    actionError.value = '';
    try {
        await action();
    } catch (error) {
        actionError.value = errorText(error);
    }
};

const startRuntime = () => runAction(() => colab.startRuntime());

const stopRuntime = () => runAction(() => colab.stopRuntime());

const reconnectAccount = () => runAction(() => colab.connectAccount());

const requestStop = () => {
    const runtimeId = colab.runtime?.runtimeId;
    confirm.require({
        header: 'Delete the app-created Colab runtime?',
        message: `Stopping deletes the Colab runtime this app created${runtimeId ? ` (${runtimeId})` : ''}. The T4 it used is released. Generated images and settings are not affected.`,
        icon: 'pi pi-exclamation-triangle',
        acceptLabel: 'Stop and delete runtime',
        rejectLabel: 'Keep it running',
        acceptProps: { severity: 'danger' },
        accept: () => {
            void stopRuntime();
        },
    });
};
</script>

<template>
    <section class="colab-panel" data-testid="colab-runtime-panel" aria-labelledby="colab-panel-title">
        <h3 id="colab-panel-title" class="colab-title">Colab runtime</h3>

        <div class="status-line">
            <Tag :value="stateLabel" :severity="stateTone" class="state-tag" data-testid="colab-state-tag" />
            <span class="account" data-testid="colab-account-status">Account: {{ accountLabel }}</span>
        </div>

        <p class="status-text" data-testid="colab-runtime-status" role="status" aria-live="polite">{{ colab.statusText }}</p>

        <div v-if="showElapsed || downloadLabel" class="phase-meta tabular">
            <span v-if="showElapsed" data-testid="colab-elapsed">Elapsed: {{ formatElapsed(colab.phaseElapsedSeconds) }}</span>
            <span v-if="downloadLabel" data-testid="colab-download">Download: {{ downloadLabel }}</span>
        </div>

        <p v-if="showBusy" class="busy-line" role="status" data-testid="colab-indeterminate">
            <i class="pi pi-spin pi-spinner" aria-hidden="true"></i>
            <span>Working. The runtime does not report a percentage.</span>
        </p>

        <div class="action-row">
            <Button label="Start" icon="pi pi-play" size="small" :disabled="startDisabled"
                :loading="colab.isStarting" data-testid="colab-start" @click="startRuntime" />
            <Button v-if="showStop" label="Stop runtime" icon="pi pi-power-off" size="small" severity="danger"
                outlined :loading="colab.isStopping" :disabled="colab.isStopping" data-testid="colab-stop"
                @click="requestStop" />
            <Button v-if="showReconnect" label="Reconnect Google account" icon="pi pi-sign-in" size="small"
                severity="secondary" :loading="colab.isStarting" data-testid="colab-reconnect"
                @click="reconnectAccount" />
        </div>

        <div v-if="state === 'recovery_required'" class="recovery-note" role="alert"
            data-testid="colab-recovery-message">
            <i class="pi pi-exclamation-triangle" aria-hidden="true"></i>
            <div>
                <p class="recovery-line">
                    Recovery required for runtime <span class="mono">{{ colab.runtime?.runtimeId || 'unknown runtime' }}</span>.
                </p>
                <p class="recovery-line">
                    {{ colab.runtime?.cleanupPending
                        ? 'Cleanup is pending. The app-created runtime has not been deleted yet.'
                        : 'No cleanup is pending.' }}
                </p>
            </div>
        </div>

        <p v-if="actionError || colab.lastError" class="action-error" role="alert" data-testid="colab-action-error">
            {{ actionError || colab.lastError }}
        </p>

        <p v-if="colab.closeListenerError" class="action-error" role="alert"
            data-testid="colab-close-listener-error">
            {{ colab.closeListenerError }}
        </p>

        <details class="colab-settings" data-testid="colab-settings">
            <summary class="settings-summary">
                <i class="pi pi-chevron-right settings-chevron" aria-hidden="true"></i>
                <span>Colab settings</span>
            </summary>
            <div class="settings-body">
                <div class="field-row">
                    <span class="field-label">Variant</span>
                    <SelectButton v-model="colab.variant" :options="variantOptions" optionLabel="label"
                        optionValue="value" :allowEmpty="false" size="small" fluid aria-label="Colab variant"
                        data-testid="colab-variant" />
                </div>

                <div class="field-row">
                    <label for="colab-width" class="field-label">Width</label>
                    <InputNumber inputId="colab-width" v-model="colab.width" :min="512" :max="2048" :step="16"
                        :useGrouping="false" size="small" fluid aria-label="Colab width" data-testid="colab-width" />
                    <label for="colab-height" class="field-label">Height</label>
                    <InputNumber inputId="colab-height" v-model="colab.height" :min="512" :max="2048" :step="16"
                        :useGrouping="false" size="small" fluid aria-label="Colab height" data-testid="colab-height" />
                </div>

                <div class="field-row">
                    <label for="colab-steps" class="field-label">Steps</label>
                    <InputNumber inputId="colab-steps" v-model="colab.steps" :min="10" :max="50" :useGrouping="false"
                        size="small" fluid aria-label="Colab steps" data-testid="colab-steps" />
                    <label for="colab-cfg" class="field-label">CFG</label>
                    <InputNumber inputId="colab-cfg" v-model="colab.cfg" :min="0" :max="30" :useGrouping="false"
                        size="small" fluid aria-label="Colab CFG" data-testid="colab-cfg" />
                </div>

                <div class="field-row">
                    <span class="field-label">Sampler</span>
                    <Select v-model="colab.samplerName" :options="[...MOSS_COLAB_SAMPLERS]" fluid size="small"
                        aria-label="Colab sampler" data-testid="colab-sampler" />
                </div>

                <div class="field-row">
                    <span class="field-label">Scheduler</span>
                    <Select v-model="colab.scheduler" :options="[...MOSS_COLAB_SCHEDULERS]" fluid size="small"
                        aria-label="Colab scheduler" data-testid="colab-scheduler" />
                </div>

                <div class="field-row">
                    <label for="colab-seed" class="field-label">Seed</label>
                    <InputNumber inputId="colab-seed" v-model="colab.seed" :min="0" :max="2147483647"
                        :useGrouping="false" size="small" fluid aria-label="Colab seed" data-testid="colab-seed" />
                </div>
                <p class="hint">0 means a random seed. The runtime reports the seed it used when it can.</p>

                <div class="field-row toggle-row">
                    <Checkbox v-model="colab.enableSlg" :binary="true" inputId="colabSlg"
                        data-testid="colab-slg" />
                    <label for="colabSlg" class="hint">Skip-layer guidance</label>
                </div>

                <p class="hint scope-note">Text to image only. This provider has no LoRA or image edit controls.</p>
            </div>
        </details>
    </section>
</template>

<style scoped>
.colab-panel {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.55rem 0.6rem;
    border: 1px solid var(--app-border);
    border-radius: 9px;
    background: var(--app-panel);
    min-width: 0;
}

.colab-title {
    margin: 0;
    font-size: 0.78rem;
    font-weight: 650;
    color: var(--app-text);
}

.status-line {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
    min-width: 0;
}

.state-tag {
    font-size: 0.6rem;
    padding: 0.1rem 0.32rem;
}

.account {
    font-size: 0.7rem;
    color: var(--app-text-muted);
    overflow-wrap: anywhere;
}

.status-text {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.4;
    color: var(--app-text);
}

.phase-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.65rem;
    font-size: 0.68rem;
    color: var(--app-text-muted);
}

.busy-line {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    margin: 0;
    font-size: 0.68rem;
    color: var(--app-text-muted);
}

.busy-line .pi {
    font-size: 0.7rem;
    color: var(--app-accent);
}

.action-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
}

.recovery-note {
    display: flex;
    gap: 0.4rem;
    padding: 0.4rem 0.5rem;
    border: 1px solid var(--app-danger-border);
    border-radius: 7px;
    background: var(--app-danger-soft);
    color: var(--app-text);
}

.recovery-note .pi {
    color: var(--app-danger);
    margin-top: 0.1rem;
}

.recovery-line {
    margin: 0;
    font-size: 0.7rem;
    line-height: 1.45;
}

.mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.68rem;
    overflow-wrap: anywhere;
}

.action-error {
    margin: 0;
    font-size: 0.7rem;
    line-height: 1.4;
    color: var(--app-danger);
    overflow-wrap: anywhere;
}

.colab-settings {
    border-top: 1px solid var(--app-border);
    padding-top: 0.35rem;
}

.settings-summary {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--app-text-muted);
    cursor: pointer;
    list-style: none;
}

.settings-summary::-webkit-details-marker {
    display: none;
}

.settings-chevron {
    font-size: 0.6rem;
    transition: transform 0.15s ease;
}

.colab-settings[open] .settings-chevron {
    transform: rotate(90deg);
}

.settings-summary:focus-visible {
    outline: 2px solid var(--app-accent);
    outline-offset: 2px;
    border-radius: 4px;
}

.settings-body {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding-top: 0.4rem;
}

.field-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
}

.field-label {
    font-size: 0.7rem;
    color: var(--app-text-muted);
    white-space: nowrap;
}

.field-row > :deep(.p-inputnumber),
.field-row > :deep(.p-select),
.field-row > :deep(.p-selectbutton) {
    flex: 1;
    min-width: 0;
}

.toggle-row {
    gap: 0.35rem;
}

.hint {
    margin: 0;
    font-size: 0.66rem;
    line-height: 1.4;
    color: var(--app-text-subtle);
}

.scope-note {
    padding-top: 0.1rem;
}

@media (prefers-reduced-motion: reduce) {
    .settings-chevron {
        transition: none;
    }
}
</style>
