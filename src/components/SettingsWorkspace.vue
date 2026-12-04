<script setup lang="ts">
import { computed, ref } from 'vue';
import { useConfirm } from 'primevue/useconfirm';
import ModelManager, { type ProviderSettingsSection } from './ModelManager.vue';
import { useGeneratorStore } from '../stores/generatorStore';
import { useThemeStore, type ThemePreference } from '../stores/themeStore';
import { useFreellmStore } from '../stores/freellmStore';
import { usePollinationsStore } from '../stores/pollinationsStore';
import { useMossStore } from '../stores/mossStore';
import { useColabApiStore } from '../stores/colabApiStore';
import { useNavigationStore } from '../stores/navigationStore';

type SettingsSection = 'connections' | 'generation' | 'appearance' | 'storage' | 'advanced';

const store = useGeneratorStore();
const themeStore = useThemeStore();
const freellmStore = useFreellmStore();
const pollinationsStore = usePollinationsStore();
const mossStore = useMossStore();
const colabStore = useColabApiStore();
const nav = useNavigationStore();
const confirm = useConfirm();

const sections: Array<{ id: SettingsSection; label: string; icon: string }> = [
    { id: 'connections', label: 'Connections', icon: 'pi pi-link' },
    { id: 'generation', label: 'Generation', icon: 'pi pi-sliders-h' },
    { id: 'appearance', label: 'Appearance', icon: 'pi pi-sun' },
    { id: 'storage', label: 'Storage', icon: 'pi pi-database' },
    { id: 'advanced', label: 'Advanced', icon: 'pi pi-wrench' },
];

const activeSection = ref<SettingsSection>('connections');
const modelManagerVisible = ref(false);
const modelManagerTab = ref<ProviderSettingsSection>('builtin');

const themeOptions: Array<{ value: ThemePreference; label: string; icon: string }> = [
    { value: 'system', label: 'System', icon: 'pi pi-desktop' },
    { value: 'light', label: 'Light', icon: 'pi pi-sun' },
    { value: 'dark', label: 'Dark', icon: 'pi pi-moon' },
];

interface ProviderRow {
    id: ProviderSettingsSection;
    name: string;
    detail: string;
    tokenKey: 'freellm' | 'pollinations' | 'moss' | null;
    testId: string;
}

const providerRows: ProviderRow[] = [
    {
        id: 'builtin',
        name: 'Community Proxy',
        detail: 'Built-in worker and any custom HTTP endpoints you configured.',
        tokenKey: null,
        testId: 'settings-open-builtin',
    },
    {
        id: 'colab',
        name: 'Endpoints & Colab Notebooks',
        detail: 'Custom HTTP endpoints and the two manual browser notebooks.',
        tokenKey: null,
        testId: 'settings-open-colab',
    },
    {
        id: 'pollinations',
        name: 'Pollinations',
        detail: 'Authenticated image models, catalog refresh and safe mode.',
        tokenKey: 'pollinations',
        testId: 'settings-open-pollinations',
    },
    {
        id: 'freellm',
        name: 'FreeLLMAPI',
        detail: 'Self-hosted image catalog, model sync and model import.',
        tokenKey: 'freellm',
        testId: 'settings-open-freellm',
    },
    {
        id: 'moss',
        name: 'HF Spaces',
        detail: 'Gradio space profiles, token status, queue estimate and ping.',
        tokenKey: 'moss',
        testId: 'settings-open-moss',
    },
];

const openProviderSettings = (tab: ProviderSettingsSection) => {
    modelManagerTab.value = tab;
    modelManagerVisible.value = true;
};

const checking = ref(false);
const credentialCheckResults = ref<Partial<Record<NonNullable<ProviderRow['tokenKey']>, boolean | null>>>({});
const statusMessage = ref('');

/** Never report "connected" from a stored flag; only a credential check can. */
const statusFor = (row: ProviderRow): string => {
    if (row.tokenKey === null) return 'Live check in provider settings';
    if (checking.value) return 'Checking';
    const result = credentialCheckResults.value[row.tokenKey];
    if (result === undefined) return 'Not checked';
    if (result === null) return 'Could not check';
    return result ? 'Credential saved' : 'No credential saved';
};

const checkCredentials = async () => {
    checking.value = true;
    statusMessage.value = 'Checking saved credentials';
    try {
        const results = await Promise.all([
            freellmStore.refreshTokenStatus(),
            pollinationsStore.refreshTokenStatus(),
            mossStore.refreshTokenStatus(),
        ]);
        credentialCheckResults.value = {
            freellm: results[0]?.configured ?? null,
            pollinations: results[1]?.configured ?? null,
            moss: results[2]?.configured ?? null,
        };
        statusMessage.value = results.some((result) => result === null)
            ? 'Some saved credential statuses could not be read. A saved credential is not a live connection.'
            : 'Saved credential status updated. A saved credential is not a live connection.';
    } catch {
        credentialCheckResults.value = { freellm: null, pollinations: null, moss: null };
        statusMessage.value = 'Saved credentials could not be read on this device.';
    } finally {
        checking.value = false;
    }
};

const providerLabel = computed(() => {
    const labels: Record<string, string> = {
        proxy: 'Community Proxy / Local',
        pollinations: 'Pollinations',
        freellm: 'FreeLLMAPI',
        moss: 'HF Spaces',
        colab: 'Colab API (app-owned T4)',
    };
    return labels[store.config.provider] ?? store.config.provider;
});

const googleBusy = ref(false);
const googleMessage = ref('');

const googleAccountLabel = computed(() =>
    colabStore.account.connected ? colabStore.account.accountEmail || 'Signed in' : 'Not signed in'
);
const googleConfigured = computed(() => colabStore.account.connected || Boolean(colabStore.account.clientId));
const showReconnectGoogle = computed(
    () => Boolean(colabStore.account.lastError) || (!colabStore.account.connected && Boolean(colabStore.account.clientId))
);

const googleErrorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const connectGoogle = async () => {
    googleBusy.value = true;
    googleMessage.value = 'Waiting for Google sign-in in your system browser.';
    try {
        await colabStore.connectAccount();
        googleMessage.value = colabStore.account.connected
            ? 'Google account connected.'
            : 'Google sign-in did not complete.';
    } catch (error) {
        googleMessage.value = googleErrorText(error);
    } finally {
        googleBusy.value = false;
    }
};

const pickGoogleClient = async () => {
    googleBusy.value = true;
    googleMessage.value = '';
    try {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const selected = await open({
            multiple: false,
            title: 'Select Google OAuth client configuration',
        });
        if (typeof selected === 'string' && selected.trim()) {
            await colabStore.setClientFromPath(selected);
            googleMessage.value = 'Client configuration saved. Connect Google to sign in.';
        }
    } catch (error) {
        googleMessage.value = googleErrorText(error);
    } finally {
        googleBusy.value = false;
    }
};

const requestGoogleDisconnect = () => {
    confirm.require({
        header: 'Disconnect Google account?',
        message:
            'This removes only the Google sign-in this app stored in Windows Credential Manager. Other Google sign-ins on this device are not affected.',
        icon: 'pi pi-exclamation-triangle',
        acceptLabel: 'Disconnect',
        rejectLabel: 'Cancel',
        acceptProps: { severity: 'danger' },
        accept: async () => {
            googleBusy.value = true;
            googleMessage.value = '';
            try {
                await colabStore.disconnectAccount();
                googleMessage.value = 'The app sign-in was removed. Other Google sign-ins are unchanged.';
            } catch (error) {
                googleMessage.value = googleErrorText(error);
            } finally {
                googleBusy.value = false;
            }
        },
    });
};

const storageSummary = computed(() => ({
    groups: store.promptGroups.length,
    images: store.totalImagesCount,
    priorGroups: store.priorSessionGroups.length,
}));

const openCreate = () => nav.setWorkspace('create');
const openLibrary = () => nav.setWorkspace('library');

const onImprovementTextModelChange = (event: Event) => {
    const target = event.target as HTMLInputElement | null;
    freellmStore.setImprovementTextModel(target?.value ?? '');
};
</script>

<template>
    <div class="settings-workspace" data-testid="settings-workspace">
        <nav class="settings-rail" aria-label="Settings sections" data-testid="settings-sections">
            <button v-for="section in sections" :key="section.id" type="button" class="rail-btn"
                :class="{ active: activeSection === section.id }"
                :aria-current="activeSection === section.id ? 'true' : undefined"
                :data-testid="`settings-section-${section.id}`" @click="activeSection = section.id">
                <i :class="section.icon" aria-hidden="true"></i>
                <span>{{ section.label }}</span>
            </button>
        </nav>

        <div class="settings-pane">
            <div class="settings-inner">
                <p class="sr-only" role="status" aria-live="polite" data-testid="settings-status">{{ statusMessage }}</p>

                <template v-if="activeSection === 'connections'">
                    <header class="pane-head">
                        <h1>Connections</h1>
                        <p class="pane-sub">
                            Every provider, endpoint, model sync and notebook control stays in the provider settings
                            dialog. Keys are stored in Windows Credential Manager and are never shown here.
                        </p>
                    </header>

                    <div class="pane-actions">
                        <button type="button" class="act-btn primary" data-testid="settings-open-manager"
                            @click="openProviderSettings('builtin')">
                            <i class="pi pi-cog" aria-hidden="true"></i>
                            Manage providers and models
                        </button>
                        <button type="button" class="act-btn" :disabled="checking" data-testid="settings-check-status"
                            @click="checkCredentials">
                            <i class="pi pi-refresh" aria-hidden="true"></i>
                            Check saved credentials
                        </button>
                    </div>

                    <section class="account-block" aria-labelledby="settings-google-heading"
                        data-testid="settings-google-account">
                        <div class="account-head">
                            <h2 id="settings-google-heading">Google account</h2>
                            <span class="account-state" data-testid="settings-google-state">{{ googleAccountLabel }}</span>
                        </div>
                        <p class="account-note">
                            Colab API uses your own Google account. The system browser opens for sign-in, and the app
                            asks for two permissions.
                        </p>
                        <ul class="scope-list">
                            <li><strong>Manage Colab runtimes:</strong> create, use and delete the T4 runtime this app
                                owns.</li>
                            <li><strong>Show your account email:</strong> display which Google account is connected.</li>
                        </ul>
                        <div class="account-actions">
                            <button type="button" class="act-btn primary" :disabled="googleBusy"
                                data-testid="settings-google-connect" @click="connectGoogle">
                                <i class="pi pi-google" aria-hidden="true"></i>
                                Connect Google
                            </button>
                            <button v-if="showReconnectGoogle" type="button" class="act-btn" :disabled="googleBusy"
                                data-testid="settings-google-reconnect" @click="connectGoogle">
                                <i class="pi pi-refresh" aria-hidden="true"></i>
                                Reconnect
                            </button>
                            <button type="button" class="act-btn" :disabled="googleBusy"
                                data-testid="settings-google-pick-client" @click="pickGoogleClient">
                                <i class="pi pi-file" aria-hidden="true"></i>
                                Pick client configuration file
                            </button>
                            <button v-if="colabStore.account.connected || colabStore.account.clientId" type="button"
                                class="act-btn" :disabled="googleBusy" data-testid="settings-google-disconnect"
                                @click="requestGoogleDisconnect">
                                <i class="pi pi-sign-out" aria-hidden="true"></i>
                                Disconnect
                            </button>
                        </div>
                        <p v-if="colabStore.account.quotaProject" class="account-meta tabular"
                            data-testid="settings-google-quota">
                            Quota project: {{ colabStore.account.quotaProject }}
                        </p>
                        <p v-if="googleMessage" class="account-message" role="status"
                            data-testid="settings-google-message">{{ googleMessage }}</p>
                        <p v-if="colabStore.account.lastError" class="account-error" role="alert"
                            data-testid="settings-google-error">{{ colabStore.account.lastError }}</p>
                    </section>

                    <ul class="provider-list">
                        <li v-for="row in providerRows" :key="row.id" class="provider-row" :data-testid="`settings-provider-${row.id}`">
                            <div class="provider-text">
                                <span class="provider-name">{{ row.name }}</span>
                                <span class="provider-detail">{{ row.detail }}</span>
                                <span class="provider-status" data-testid="settings-provider-status">{{ statusFor(row) }}</span>
                            </div>
                            <button type="button" class="act-btn" :data-testid="row.testId"
                                :aria-label="`Open ${row.name} settings`" @click="openProviderSettings(row.id)">
                                Open
                            </button>
                        </li>
                    </ul>
                    <p class="pane-note">
                        A saved credential only means a key exists on this device. Use each provider's own check in
                        provider settings for a live connection result.
                    </p>
                </template>

                <template v-else-if="activeSection === 'generation'">
                    <header class="pane-head">
                        <h1>Generation</h1>
                        <p class="pane-sub">
                            Image generation options stay with the Create workspace so provider-specific controls sit
                            next to the prompt. The prompt-improvement text model is set here.
                        </p>
                    </header>
                    <dl class="summary-grid">
                        <div class="summary-item">
                            <dt>Provider</dt>
                            <dd>{{ providerLabel }}</dd>
                        </div>
                        <div class="summary-item">
                            <dt>Art style</dt>
                            <dd>{{ store.config.artStyle }}</dd>
                        </div>
                        <div class="summary-item">
                            <dt>Size</dt>
                            <dd class="tabular">{{ store.config.width }} x {{ store.config.height }}</dd>
                        </div>
                        <div class="summary-item">
                            <dt>Images this session</dt>
                            <dd class="tabular">{{ store.currentSessionImagesCount }}</dd>
                        </div>
                    </dl>
                    <button type="button" class="act-btn primary" data-testid="settings-open-create"
                        @click="openCreate">
                        <i class="pi pi-bolt" aria-hidden="true"></i>
                        Open Create
                    </button>
                    <section class="improvement-block" aria-labelledby="settings-improvement-title">
                        <h2 id="settings-improvement-title">Prompt improvement</h2>
                        <div class="improvement-field">
                            <label for="settings-improvement-text-model">Prompt improvement text model</label>
                            <input id="settings-improvement-text-model" class="improvement-input" type="text"
                                data-testid="settings-improvement-text-model"
                                :value="freellmStore.improvementTextModel" placeholder="auto"
                                aria-describedby="settings-improvement-hint" spellcheck="false" autocomplete="off"
                                @change="onImprovementTextModelChange" />
                        </div>
                        <p id="settings-improvement-hint" class="pane-note">
                            Text model used only by Improve prompt. It does not change your image provider or image
                            model. Leave as auto for the service default.
                        </p>
                        <div class="improvement-actions">
                            <button type="button" class="act-btn" data-testid="settings-improvement-reset"
                                @click="freellmStore.setImprovementTextModel('auto')">
                                <i class="pi pi-refresh" aria-hidden="true"></i>
                                Reset to auto
                            </button>
                            <p class="improvement-effective" data-testid="settings-improvement-effective">
                                Effective text model:
                                <span class="tabular">{{ freellmStore.effectiveImprovementTextModel }}</span>
                            </p>
                        </div>
                    </section>
                    <p class="pane-note">
                        Provider, model, count, seed and advanced image parameters stay in Create and in provider
                        settings. The text model above is the only prompt-improvement setting here.
                    </p>
                </template>

                <template v-else-if="activeSection === 'appearance'">
                    <header class="pane-head">
                        <h1>Appearance</h1>
                        <p class="pane-sub">The theme applies to every workspace and is saved with your preferences.</p>
                    </header>
                    <div class="theme-row" role="group" aria-label="Theme preference">
                        <button v-for="opt in themeOptions" :key="opt.value" type="button" class="act-btn theme-choice"
                            :class="{ active: themeStore.preference === opt.value }"
                            :aria-pressed="themeStore.preference === opt.value"
                            :data-testid="`settings-theme-btn-${opt.value}`"
                            @click="themeStore.setPreference(opt.value)">
                            <i :class="opt.icon" aria-hidden="true"></i>
                            <span>{{ opt.label }}</span>
                        </button>
                    </div>
                    <p class="pane-note">
                        System follows the Windows app theme. The same control is in the header on every workspace.
                    </p>
                </template>

                <template v-else-if="activeSection === 'storage'">
                    <header class="pane-head">
                        <h1>Storage</h1>
                        <p class="pane-sub">Images and prompt history are cached on this device only.</p>
                    </header>
                    <dl class="summary-grid">
                        <div class="summary-item">
                            <dt>Prompt groups</dt>
                            <dd class="tabular" data-testid="settings-storage-groups">{{ storageSummary.groups }}</dd>
                        </div>
                        <div class="summary-item">
                            <dt>Images cached</dt>
                            <dd class="tabular" data-testid="settings-storage-images">{{ storageSummary.images }}</dd>
                        </div>
                        <div class="summary-item">
                            <dt>Prior sessions</dt>
                            <dd class="tabular" data-testid="settings-storage-prior">{{ storageSummary.priorGroups }}</dd>
                        </div>
                    </dl>
                    <p class="pane-note">
                        Clearing prior sessions is a confirmed action in the Library workspace. Browse and inspect
                        cached images in the Library workspace.
                    </p>
                    <button type="button" class="act-btn" data-testid="settings-open-history" @click="openLibrary">
                        <i class="pi pi-images" aria-hidden="true"></i>
                        Open Library
                    </button>
                </template>

                <template v-else>
                    <header class="pane-head">
                        <h1>Advanced</h1>
                        <p class="pane-sub">
                            Provider settings and maintenance remain inside the provider settings dialog rather than a
                            second set of controls here.
                        </p>
                    </header>
                    <div class="pane-actions">
                        <button type="button" class="act-btn" data-testid="settings-open-endpoints"
                            @click="openProviderSettings('colab')">
                            <i class="pi pi-server" aria-hidden="true"></i>
                            Custom endpoints and Colab notebooks
                        </button>
                        <button type="button" class="act-btn" data-testid="settings-open-import"
                            @click="openProviderSettings('freellm')">
                            <i class="pi pi-cloud-download" aria-hidden="true"></i>
                            Model sync and import
                        </button>
                    </div>
                    <dl class="summary-grid compact">
                        <div class="summary-item">
                            <dt>Credential store</dt>
                            <dd>Windows Credential Manager</dd>
                        </div>
                        <div class="summary-item">
                            <dt>Colab API</dt>
                            <dd data-testid="settings-colab-configured">{{ googleConfigured ? 'Configured' : 'Not configured' }}</dd>
                        </div>
                    </dl>
                    <p class="pane-note">
                        No app-wide advanced options are configurable here yet. Anything not listed above is managed by
                        its provider section.
                    </p>
                </template>
            </div>
        </div>

        <ModelManager v-model:visible="modelManagerVisible" :initialTab="modelManagerTab" />
    </div>
</template>

<style scoped>
.settings-workspace {
    flex: 1;
    display: flex;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--app-bg);
    color: var(--app-text);
}

.settings-rail {
    width: 13.5rem;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    padding: 1rem 0.6rem;
    background: var(--app-sidebar);
    border-right: 1px solid var(--app-border);
}

.rail-btn {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    padding: 0.45rem 0.6rem;
    border: 1px solid transparent;
    border-radius: 7px;
    background: transparent;
    color: var(--app-text-muted);
    font-size: 0.8rem;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
}

.rail-btn:hover {
    background: var(--app-hover);
    color: var(--app-text);
}

.rail-btn.active {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
    font-weight: 600;
}

.settings-pane {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 1.25rem 1.5rem 2rem;
}

.settings-inner {
    max-width: 46rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
}

.pane-head h1 {
    margin: 0;
    font-size: 1.15rem;
    font-weight: 650;
    letter-spacing: -0.01em;
}

.pane-sub {
    margin: 0.4rem 0 0;
    font-size: 0.78rem;
    line-height: 1.45;
    color: var(--app-text-muted);
    max-width: 42rem;
}

.pane-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
}

.act-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.75rem;
    font-size: 0.78rem;
    font-weight: 500;
    border-radius: 6px;
    border: 1px solid var(--app-border-strong);
    background: var(--app-card);
    color: var(--app-text);
    cursor: pointer;
    transition: background-color 0.15s, border-color 0.15s;
}

.act-btn:hover:not(:disabled) {
    background: var(--app-hover);
}

.act-btn:disabled {
    opacity: 0.5;
    cursor: default;
}

.act-btn.primary {
    border-color: transparent;
    background: var(--app-accent);
    color: var(--app-accent-fg);
    font-weight: 600;
}

.act-btn.primary:hover:not(:disabled) {
    background: var(--app-accent);
    filter: brightness(1.06);
}

.act-btn.theme-choice.active {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
    font-weight: 600;
}

.account-block {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.85rem 0.9rem;
    border: 1px solid var(--app-border);
    border-radius: 10px;
    background: var(--app-card);
}

.account-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem;
}

.account-head h2 {
    margin: 0;
    font-size: 0.85rem;
    font-weight: 650;
}

.account-state {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--app-text);
    overflow-wrap: anywhere;
    text-align: right;
}

.account-note,
.account-message,
.account-meta {
    margin: 0;
    font-size: 0.73rem;
    line-height: 1.45;
    color: var(--app-text-muted);
}

.account-meta {
    color: var(--app-text-subtle);
}

.scope-list {
    margin: 0;
    padding-left: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    font-size: 0.73rem;
    line-height: 1.45;
    color: var(--app-text-muted);
}

.scope-list strong {
    font-weight: 600;
    color: var(--app-text);
}

.account-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
}

.account-error {
    margin: 0;
    font-size: 0.73rem;
    line-height: 1.45;
    color: var(--app-danger, var(--app-text));
    overflow-wrap: anywhere;
}

.provider-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--app-border);
    border-radius: 10px;
    background: var(--app-card);
    overflow: hidden;
}

.provider-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.7rem 0.85rem;
    border-bottom: 1px solid var(--app-border);
}

.provider-row:last-child {
    border-bottom: none;
}

.provider-text {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
}

.provider-name {
    font-size: 0.82rem;
    font-weight: 600;
}

.provider-detail {
    font-size: 0.72rem;
    color: var(--app-text-muted);
    line-height: 1.4;
}

.provider-status {
    font-size: 0.68rem;
    font-weight: 600;
    color: var(--app-text-muted);
    padding-top: 0.15rem;
}

.pane-note {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.45;
    color: var(--app-text-subtle);
}

.summary-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
    gap: 0.6rem;
    margin: 0;
}

.summary-grid.compact {
    grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr));
}

.summary-item {
    border: 1px solid var(--app-border);
    border-radius: 8px;
    background: var(--app-panel);
    padding: 0.55rem 0.7rem;
    min-width: 0;
}

.summary-item dt {
    font-size: 0.68rem;
    font-weight: 600;
    color: var(--app-text-muted);
}

.summary-item dd {
    margin: 0.15rem 0 0;
    font-size: 0.85rem;
    color: var(--app-text);
    overflow-wrap: anywhere;
}

.theme-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
}

.improvement-block {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    max-width: 32rem;
    padding: 0.85rem 0.9rem;
    border: 1px solid var(--app-border);
    border-radius: 10px;
    background: var(--app-card);
}

.improvement-block h2 {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 650;
}

.improvement-field {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
}

.improvement-field label {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--app-text-muted);
}

.improvement-input {
    width: 100%;
    padding: 0.4rem 0.55rem;
    border: 1px solid var(--app-border-strong);
    border-radius: 6px;
    background: var(--app-panel);
    color: var(--app-text);
    font-family: inherit;
    font-size: 0.8rem;
}

.improvement-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
}

.improvement-effective {
    margin: 0;
    font-size: 0.72rem;
    color: var(--app-text-subtle);
    overflow-wrap: anywhere;
}

@media (max-width: 900px) {
    .settings-workspace {
        flex-direction: column;
    }

    .settings-rail {
        width: 100%;
        flex-direction: row;
        overflow-x: auto;
        overflow-y: hidden;
        border-right: none;
        border-bottom: 1px solid var(--app-border);
        padding: 0.5rem;
    }

    .rail-btn {
        width: auto;
        white-space: nowrap;
    }
}

@media (prefers-reduced-motion: reduce) {
    .act-btn {
        transition: none;
    }
}
</style>
