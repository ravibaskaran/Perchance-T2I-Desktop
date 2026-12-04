<script setup lang="ts">
import { computed } from 'vue';
import { useScratchpadStore } from '../stores/scratchpadStore';
import { useNavigationStore } from '../stores/navigationStore';

const scratchpad = useScratchpadStore();
const nav = useNavigationStore();

// Read-only view of the scratchpad state; content only changes inside the Scratchpad workspace.
const isActive = computed(() => scratchpad.hasAnyActive);
const summaryLabel = computed(() =>
    `Scratchpad ${isActive.value ? 'on' : 'off'} (${scratchpad.activeSummaryLabel})`
);
</script>

<template>
    <div class="scratchpad-summary" data-testid="scratchpad-summary" role="group"
        aria-label="Scratchpad status">
        <span class="summary-state" :class="{ active: isActive }" aria-hidden="true"></span>
        <span class="summary-label" aria-live="polite">{{ summaryLabel }}</span>
        <button type="button" class="summary-edit" data-testid="scratchpad-edit-btn"
            :aria-label="`Edit scratchpad (${scratchpad.activeSummaryLabel})`" @click="nav.setWorkspace('scratchpad')">
            <i class="pi pi-pencil" aria-hidden="true"></i>
            <span>Edit</span>
        </button>
    </div>
</template>

<style scoped>
.scratchpad-summary {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
    padding: 0.2rem 0.55rem;
    border: 1px solid var(--app-border);
    border-radius: 999px;
    background: var(--app-panel);
    color: var(--app-text);
    font-size: 0.78rem;
    white-space: nowrap;
}

.summary-state {
    width: 0.45rem;
    height: 0.45rem;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--app-text-muted);
}

.summary-state.active {
    background: var(--app-accent);
}

.summary-label {
    overflow: hidden;
    text-overflow: ellipsis;
}

.summary-edit {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    border: none;
    background: transparent;
    color: var(--app-accent);
    font: inherit;
    font-weight: 600;
    padding: 0.1rem 0.25rem;
    border-radius: 6px;
    cursor: pointer;
}

.summary-edit:hover {
    background: var(--app-accent-soft);
}

.summary-edit:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
    .summary-edit {
        transition: none;
    }
}
</style>
