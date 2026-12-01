<script setup lang="ts">
import { ref, onMounted, computed } from 'vue';
import ControlPanel from './components/ControlPanel.vue';
import PromptList from './components/PromptList.vue';
import ImagePreview from './components/ImagePreview.vue';
import SavedPromptDock from './components/SavedPromptDock.vue';
import HistoryPanel from './components/HistoryPanel.vue';
import BrowseImagesView from './components/BrowseImagesView.vue';
import ScratchpadPanel from './components/ScratchpadPanel.vue';
import { useGeneratorStore } from './stores/generatorStore';
import { useScratchpadStore } from './stores/scratchpadStore';
import { useThemeStore, type ThemePreference } from './stores/themeStore';

const store = useGeneratorStore();
const scratchpadStore = useScratchpadStore();
const themeStore = useThemeStore();

const workspaceMode = ref<'create' | 'browse'>('create');

const themeOptions: { value: ThemePreference; label: string; icon: string }[] = [
    { value: 'system', label: 'System', icon: 'pi pi-desktop' },
    { value: 'light', label: 'Light', icon: 'pi pi-sun' },
    { value: 'dark', label: 'Dark', icon: 'pi pi-moon' },
];

const priorImagesCount = computed(() =>
    store.priorSessionGroups.reduce((sum, g) => sum + g.images.length, 0)
);

onMounted(async () => {
    themeStore.initThemeListener();
    await store.loadHistoryImages();
    store.startFreshCreateSession();
});
</script>

<template>
    <div class="shell-root">
        <header class="app-header">
            <div class="header-left">
                <span class="brand">Perchance T2I</span>

                <nav class="mode-switcher" aria-label="Workspace mode">
                    <button type="button" class="mode-btn" :class="{ active: workspaceMode === 'create' }"
                        data-testid="workspace-create-btn" @click="workspaceMode = 'create'">
                        <i class="pi pi-bolt"></i>
                        Create
                    </button>
                    <button type="button" class="mode-btn" :class="{ active: workspaceMode === 'browse' }"
                        data-testid="workspace-browse-btn" @click="workspaceMode = 'browse'">
                        <i class="pi pi-images"></i>
                        Browse Images
                        <span v-if="store.totalImagesCount > 0" class="mode-badge tabular">
                            {{ store.totalImagesCount }}
                        </span>
                    </button>
                </nav>

                <button type="button" class="mode-btn scratchpad-toggle"
                    :class="{ active: scratchpadStore.isOpen || scratchpadStore.hasAnyActive }"
                    :aria-pressed="scratchpadStore.isOpen" aria-label="Toggle persistent scratchpad"
                    data-testid="header-scratchpad-btn" @click="scratchpadStore.toggleOpen()">
                    <i class="pi pi-bookmark"></i>
                    <span>Scratchpad</span>
                    <span class="sp-pill-badge tabular">{{ scratchpadStore.activeSummaryLabel }}</span>
                </button>

                <span v-if="store.totalImagesCount > 0" class="session-pill tabular">
                    {{ priorImagesCount }} prior · {{ store.currentSessionImagesCount }} this session
                </span>
            </div>

            <div class="header-right">
                <div class="theme-switcher" role="group" aria-label="Theme mode" data-testid="theme-switcher">
                    <button v-for="opt in themeOptions" :key="opt.value" type="button" class="theme-btn"
                        :class="{ active: themeStore.preference === opt.value }"
                        :data-testid="`theme-btn-${opt.value}`" :title="`Theme: ${opt.label}`"
                        @click="themeStore.setPreference(opt.value)">
                        <i :class="opt.icon"></i>
                        <span>{{ opt.label }}</span>
                    </button>
                </div>
            </div>
        </header>

        <div v-show="workspaceMode === 'create'" class="app-layout">
            <!-- Left sidebar: Controls + Prompt List (vertical split) -->
            <div class="left-sidebar">
                <ControlPanel class="control-section" />
                <PromptList class="prompt-section" @open-browse="workspaceMode = 'browse'" />
            </div>

            <!-- Main area: Scratchpad + Preview + Saved Prompt Dock + History -->
            <div class="main-area">
                <ScratchpadPanel />
                <ImagePreview class="preview-area" @open-browse="workspaceMode = 'browse'" />
                <SavedPromptDock />
                <HistoryPanel class="history-area" />
            </div>
        </div>

        <BrowseImagesView v-if="workspaceMode === 'browse'" @switch-to-create="workspaceMode = 'create'" />
    </div>
</template>

<style>
.shell-root {
    display: flex;
    flex-direction: column;
    height: 100vh;
    width: 100%;
    overflow: hidden;
    background: var(--app-bg);
    color: var(--app-text);
}

.app-header {
    height: 2.75rem;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 0.85rem;
    background: var(--app-sidebar);
    border-bottom: 1px solid var(--app-border);
    gap: 0.75rem;
}

.header-left,
.header-right {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
}

.brand {
    font-size: 0.85rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    white-space: nowrap;
}

.mode-switcher,
.theme-switcher {
    display: inline-flex;
    align-items: center;
    padding: 2px;
    border-radius: 8px;
    background: var(--app-bg);
    border: 1px solid var(--app-border);
}

.mode-btn,
.theme-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.25rem 0.6rem;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: var(--app-text-muted);
    font-size: 0.75rem;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 0.15s, color 0.15s;
}

.mode-btn:hover,
.theme-btn:hover {
    color: var(--app-text);
}

.mode-btn.active {
    background: var(--app-accent);
    color: var(--app-accent-fg);
    font-weight: 600;
}

.theme-btn.active {
    background: var(--app-card);
    color: var(--app-text);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}

.mode-badge {
    padding: 0 0.38rem;
    border-radius: 999px;
    font-size: 0.68rem;
    font-weight: 600;
    background: rgba(0, 0, 0, 0.18);
}

.sp-pill-badge {
    padding: 0 0.34rem;
    border-radius: 999px;
    font-size: 0.63rem;
    font-weight: 700;
    letter-spacing: 0.01em;
    color: var(--app-text-muted);
    background: var(--app-elevated);
    border: 1px solid var(--app-border);
}

.mode-btn.active .sp-pill-badge {
    color: var(--app-accent-fg);
    background: rgba(0, 0, 0, 0.2);
    border-color: transparent;
}

@media (max-width: 1100px) {
    .scratchpad-toggle span:not(.sp-pill-badge) {
        display: none;
    }
}

.session-pill {
    font-size: 0.72rem;
    color: var(--app-text-muted);
    padding-left: 0.75rem;
    border-left: 1px solid var(--app-border);
    white-space: nowrap;
}

.tabular {
    font-variant-numeric: tabular-nums;
}

.app-layout {
    display: flex;
    flex: 1;
    min-height: 0;
    background: var(--app-bg);
    color: var(--app-text);
}

.left-sidebar {
    width: 21rem;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--app-sidebar);
    border-right: 1px solid var(--app-border);
}

.control-section {
    padding: 0.65rem 0.75rem;
    border-bottom: 1px solid var(--app-border);
    flex-shrink: 1;
    min-width: 0;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
    scrollbar-width: none;
}

.left-sidebar > .prompt-section {
    flex: 1;
    min-height: 8.5rem;
    min-width: 0;
    overflow: hidden;
}

.main-area {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.preview-area {
    flex: 1;
    min-height: 8rem;
}

.history-area {
    border-top: 1px solid var(--app-border);
    background: var(--app-sidebar);
}
</style>
