<script setup lang="ts">
import { onMounted, computed } from 'vue';
import ControlPanel from './components/ControlPanel.vue';
import PromptList from './components/PromptList.vue';
import ImagePreview from './components/ImagePreview.vue';
import SavedPromptDock from './components/SavedPromptDock.vue';
import HistoryPanel from './components/HistoryPanel.vue';
import BrowseImagesView from './components/BrowseImagesView.vue';
import ScratchpadPanel from './components/ScratchpadPanel.vue';
import AppNav from './components/AppNav.vue';
import ScratchpadWorkspace from './components/ScratchpadWorkspace.vue';
import SettingsWorkspace from './components/SettingsWorkspace.vue';
import { useGeneratorStore } from './stores/generatorStore';
import { useScratchpadStore } from './stores/scratchpadStore';
import { useThemeStore, type ThemePreference } from './stores/themeStore';
import { useNavigationStore, WORKSPACE_LABELS } from './stores/navigationStore';

const store = useGeneratorStore();
const scratchpadStore = useScratchpadStore();
const themeStore = useThemeStore();
const nav = useNavigationStore();

const themeOptions: { value: ThemePreference; label: string; icon: string }[] = [
    { value: 'system', label: 'System', icon: 'pi pi-desktop' },
    { value: 'light', label: 'Light', icon: 'pi pi-sun' },
    { value: 'dark', label: 'Dark', icon: 'pi pi-moon' },
];

const priorImagesCount = computed(() =>
    store.priorSessionGroups.reduce((sum, g) => sum + g.images.length, 0)
);

const workspaceStatus = computed(() => `Workspace: ${WORKSPACE_LABELS[nav.workspace]}`);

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

                <AppNav v-model="nav.workspace" :library-count="store.totalImagesCount" />

                <button type="button" class="mode-btn scratchpad-toggle"
                    :class="{ active: scratchpadStore.isOpen || scratchpadStore.hasAnyActive }"
                    :aria-pressed="scratchpadStore.isOpen"
                    :aria-label="`Persistent scratchpad (${scratchpadStore.activeSummaryLabel})`"
                    data-testid="header-scratchpad-btn" @click="scratchpadStore.toggleOpen()">
                    <i class="pi pi-bookmark" aria-hidden="true"></i>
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
                        :aria-pressed="themeStore.preference === opt.value"
                        :aria-label="`Theme: ${opt.label}`"
                        :data-testid="`theme-btn-${opt.value}`" :title="`Theme: ${opt.label}`"
                        @click="themeStore.setPreference(opt.value)">
                        <i :class="opt.icon" aria-hidden="true"></i>
                        <span>{{ opt.label }}</span>
                    </button>
                </div>
            </div>
        </header>

        <p class="sr-only" role="status" aria-live="polite" data-testid="workspace-status">{{ workspaceStatus }}</p>

        <!-- Every workspace stays mounted so drafts, filters and stage state survive navigation. -->
        <main class="workspace-host">
            <section v-show="nav.workspace === 'create'" class="workspace" aria-label="Create workspace"
                data-testid="workspace-create">
                <div class="app-layout">
                    <!-- Left sidebar: Controls + Prompt List (vertical split) -->
                    <div class="left-sidebar">
                        <ControlPanel class="control-section" />
                        <PromptList class="prompt-section" @open-browse="nav.setWorkspace('library')" />
                    </div>

                    <!-- Main area: Scratchpad + Preview + Saved Prompt Dock + History -->
                    <div class="main-area">
                        <ScratchpadPanel />
                        <ImagePreview class="preview-area" @open-browse="nav.setWorkspace('library')" />
                        <SavedPromptDock />
                        <HistoryPanel class="history-area" />
                    </div>
                </div>
            </section>

            <section v-show="nav.workspace === 'library'" class="workspace" aria-label="Library workspace"
                data-testid="workspace-library">
                <BrowseImagesView @switch-to-create="nav.setWorkspace('create')" />
            </section>

            <section v-show="nav.workspace === 'scratchpad'" class="workspace" aria-label="Scratchpad workspace"
                data-testid="workspace-scratchpad">
                <ScratchpadWorkspace />
            </section>

            <section v-show="nav.workspace === 'settings'" class="workspace" aria-label="Settings workspace"
                data-testid="workspace-settings">
                <SettingsWorkspace />
            </section>
        </main>
    </div>
</template>

<style>
.shell-root {
    display: flex;
    flex-direction: column;
    height: 100vh;
    width: 100%;
    min-width: 0;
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
    overflow: hidden;
}

.header-left,
.header-right {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
}

.header-left {
    flex: 1 1 auto;
    overflow: hidden;
}

.header-right {
    flex: 0 0 auto;
}

.brand {
    font-size: 0.85rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    white-space: nowrap;
    flex-shrink: 0;
}

.mode-switcher,
.theme-switcher {
    display: inline-flex;
    align-items: center;
    padding: 2px;
    border-radius: 8px;
    background: var(--app-bg);
    border: 1px solid var(--app-border);
    flex-shrink: 0;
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
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 0.15s, color 0.15s;
}

.mode-btn:hover,
.theme-btn:hover {
    color: var(--app-text);
}

.mode-btn:focus-visible,
.theme-btn:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

.mode-btn.active {
    background: var(--app-accent);
    color: var(--app-accent-fg);
    font-weight: 600;
}

.theme-btn.active {
    background: var(--app-card);
    color: var(--app-text);
    box-shadow: 0 1px 2px color-mix(in srgb, var(--app-text), transparent 88%);
}

.mode-badge {
    padding: 0 0.38rem;
    border-radius: 999px;
    font-size: 0.68rem;
    font-weight: 600;
    background: color-mix(in srgb, var(--app-text), transparent 82%);
}

.nav-alias {
    display: none;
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
    background: color-mix(in srgb, var(--app-text), transparent 80%);
    border-color: transparent;
}

.session-pill {
    font-size: 0.72rem;
    color: var(--app-text-muted);
    padding-left: 0.75rem;
    border-left: 1px solid var(--app-border);
    white-space: nowrap;
    flex-shrink: 0;
}

.tabular {
    font-variant-numeric: tabular-nums;
}

.workspace-host {
    flex: 1;
    display: flex;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--app-bg);
    color: var(--app-text);
}

.workspace {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
}

.left-sidebar {
    width: 21rem;
    flex-shrink: 0;
    display: grid;
    grid-template-rows: minmax(0, 1fr) minmax(8.5rem, 22vh);
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--app-sidebar);
    border-right: 1px solid var(--app-border);
}

.control-section {
    padding: 0.65rem 0.75rem;
    border-bottom: 1px solid var(--app-border);
    min-width: 0;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
}

.left-sidebar > .prompt-section {
    min-width: 0;
    min-height: 0;
    overflow: hidden;
}

.main-area {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
}

.history-area {
    border-top: 1px solid var(--app-border);
    background: var(--app-sidebar);
    flex-shrink: 0;
}

@media (max-width: 1100px) {
    .scratchpad-toggle span:not(.sp-pill-badge) {
        display: none;
    }

    .session-pill {
        display: none;
    }

    .theme-btn span {
        display: none;
    }

    .left-sidebar {
        width: 19.5rem;
    }
}
</style>
