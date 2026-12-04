<script setup lang="ts">
import { onMounted, computed, ref, watch, onBeforeUnmount } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import Dialog from 'primevue/dialog';
import Button from 'primevue/button';
import ControlPanel from './components/ControlPanel.vue';
import PromptList from './components/PromptList.vue';
import ImagePreview from './components/ImagePreview.vue';
import SavedPromptDock from './components/SavedPromptDock.vue';
import HistoryPanel from './components/HistoryPanel.vue';
import BrowseImagesView from './components/BrowseImagesView.vue';
import ScratchpadSummary from './components/ScratchpadSummary.vue';
import AppNav from './components/AppNav.vue';
import ScratchpadWorkspace from './components/ScratchpadWorkspace.vue';
import SettingsWorkspace from './components/SettingsWorkspace.vue';
import { useGeneratorStore } from './stores/generatorStore';
import { useColabApiStore } from './stores/colabApiStore';
import { useThemeStore, type ThemePreference } from './stores/themeStore';
import { useNavigationStore, WORKSPACE_LABELS } from './stores/navigationStore';

const store = useGeneratorStore();
const colabApi = useColabApiStore();
const themeStore = useThemeStore();
const nav = useNavigationStore();

// The scratchpad UI now lives only in the Scratchpad workspace; scratchpadStore.isOpen is
// kept for persisted-data compatibility.
// null = automatic (follow selection); true/false is an explicit user override.
const dockOverride = ref<boolean | null>(null);

const savedPromptVisible = computed(() =>
    dockOverride.value ?? Boolean(store.selectedGroup || store.selectedImage)
);
// Only this session's groups matter here: prior-session groups live in the Library.
const promptListVisible = computed(() => store.currentSessionGroups.length > 0);
const historyVisible = computed(() => Boolean(store.selectedGroup));

const toggleSavedPrompt = () => {
    dockOverride.value = !savedPromptVisible.value;
};

// A new selection returns the dock to automatic visibility.
watch([() => store.selectedGroup, () => store.selectedImage], () => {
    dockOverride.value = null;
});

const themeOptions: { value: ThemePreference; label: string; icon: string }[] = [
    { value: 'system', label: 'System', icon: 'pi pi-desktop' },
    { value: 'light', label: 'Light', icon: 'pi pi-sun' },
    { value: 'dark', label: 'Dark', icon: 'pi pi-moon' },
];

const workspaceStatus = computed(() => `Workspace: ${WORKSPACE_LABELS[nav.workspace]}`);

// Rust owns window-close interception; this dialog only answers the event it sends.
const closePromptVisible = ref(false);
const closePromptPending = ref(false);
const closePromptError = ref('');
let closeUnlisten: UnlistenFn | null = null;

const openClosePrompt = () => {
    closePromptError.value = '';
    closePromptVisible.value = true;
};

const resolveClosePrompt = async (stopRuntime: boolean) => {
    closePromptPending.value = true;
    closePromptError.value = '';
    try {
        await invoke('colab_runtime_close_app', { stopRuntime });
        closePromptVisible.value = false;
    } catch (e) {
        closePromptError.value = e instanceof Error ? e.message : String(e);
    } finally {
        closePromptPending.value = false;
    }
};

const dismissClosePrompt = () => {
    closePromptVisible.value = false;
};

onBeforeUnmount(() => {
    closeUnlisten?.();
    closeUnlisten = null;
});

onMounted(async () => {
    themeStore.initThemeListener();
    try {
        closeUnlisten = await listen('colab-close-requested', openClosePrompt);
    } catch {
        closeUnlisten = null;
        colabApi.markCloseListenerFailed(
            'Close safety is unavailable: the app could not register its window close listener, so closing will not stop an app-created Colab runtime.'
        );
    }
    if (closeUnlisten) {
        // Rust only intercepts a window close after this listener reports it is registered.
        try {
            await invoke('colab_close_listener_ready');
            colabApi.markCloseListenerReady();
        } catch {
            colabApi.markCloseListenerFailed(
                'Close safety is unconfirmed: the app registered its window close listener but could not report it ready, so closing may not stop an app-created Colab runtime.'
            );
        }
    }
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
                    <div class="left-sidebar" :class="{ 'prompt-list-hidden': !promptListVisible }">
                        <ControlPanel class="control-section" />
                        <PromptList v-show="promptListVisible" class="prompt-section"
                            @open-browse="nav.setWorkspace('library')" />
                    </div>

                    <!-- Main area: compact summary bar + Preview + Saved Prompt Dock + History -->
                    <div class="main-area">
                        <div class="create-topbar">
                            <ScratchpadSummary />
                            <button type="button" class="topbar-btn" data-testid="saved-prompt-toggle"
                                :aria-expanded="savedPromptVisible" aria-controls="saved-prompt-dock"
                                :title="savedPromptVisible ? 'Hide saved prompt' : 'Show saved prompt'"
                                @click="toggleSavedPrompt">
                                <i class="pi pi-file" aria-hidden="true"></i>
                                <span>{{ savedPromptVisible ? 'Hide saved prompt' : 'Show saved prompt' }}</span>
                            </button>
                        </div>
                        <ImagePreview class="preview-area" @open-browse="nav.setWorkspace('library')" />
                        <!-- v-show keeps these mounted: the dock holds live store subscriptions and
                             HistoryPanel hosts the app's only ConfirmDialog. A second Toast host lives
                             in ImagePreview. -->
                        <SavedPromptDock v-show="savedPromptVisible" />
                        <HistoryPanel v-show="historyVisible" class="history-area" />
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

        <Dialog v-model:visible="closePromptVisible" modal
            header="Stop the Colab runtime this app created before closing?" class="colab-close-dialog"
            :closable="!closePromptPending" :closeOnEscape="!closePromptPending" data-testid="colab-close-dialog">
            <p class="close-dialog-text">
                This app created a Colab runtime. Stop and close deletes it now. Close, keep running leaves it in your
                Google account.
            </p>
            <p v-if="closePromptError" class="close-dialog-error" role="alert">{{ closePromptError }}</p>
            <template #footer>
                <Button label="Cancel" severity="secondary" text :disabled="closePromptPending"
                    data-testid="colab-close-cancel" @click="dismissClosePrompt" />
                <Button label="Close, keep running" severity="secondary" outlined :disabled="closePromptPending"
                    data-testid="colab-close-keep" @click="resolveClosePrompt(false)" />
                <Button label="Stop and close" severity="danger" :loading="closePromptPending"
                    data-testid="colab-close-stop" @click="resolveClosePrompt(true)" />
            </template>
        </Dialog>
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

/* PromptList is v-show hidden when empty; collapse its grid row instead of leaving a gap. */
.left-sidebar.prompt-list-hidden {
    grid-template-rows: minmax(0, 1fr);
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

.create-topbar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
    padding: 0.3rem 0.65rem;
    border-bottom: 1px solid var(--app-border);
    background: var(--app-bg);
    min-width: 0;
}

.topbar-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.2rem 0.55rem;
    border: 1px solid var(--app-border);
    border-radius: 999px;
    background: var(--app-panel);
    color: var(--app-text);
    font-size: 0.78rem;
    font-weight: 500;
    white-space: nowrap;
    cursor: pointer;
}

.topbar-btn:hover {
    background: var(--app-elevated);
}

.topbar-btn:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

.topbar-btn[aria-expanded="true"] {
    border-color: var(--app-accent);
    color: var(--app-accent);
}


.history-area {
    border-top: 1px solid var(--app-border);
    background: var(--app-sidebar);
    flex-shrink: 0;
}

.close-dialog-text {
    margin: 0;
    max-width: 34rem;
    font-size: 0.82rem;
    line-height: 1.5;
}

.close-dialog-error {
    margin: 0.6rem 0 0;
    color: var(--app-danger, var(--app-text));
    font-size: 0.78rem;
    line-height: 1.4;
}

@media (max-width: 1100px) {
    .theme-btn span {
        display: none;
    }

    .left-sidebar {
        width: 19.5rem;
    }
}
</style>
