import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import ControlPanel from '../../components/ControlPanel.vue';
import ColabRuntimePanel from '../../components/ColabRuntimePanel.vue';
import SettingsWorkspace from '../../components/SettingsWorkspace.vue';
import BrowseImagesView from '../../components/BrowseImagesView.vue';
import App from '../../App.vue';
import {
    COLAB_API_MODEL_ID,
    COLAB_API_MODEL_NAME,
    COLAB_API_ENDPOINT_LABEL,
    useColabApiStore,
    type ColabOAuthStatus,
    type ColabRuntimeSnapshot,
    type ColabRuntimeState,
} from '../../stores/colabApiStore';
import { useGeneratorStore, type PromptGroup } from '../../stores/generatorStore';
import { COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID } from '../../stores/modelsStore';
import {
    buildMetadataEntriesFromSnapshot,
    entriesToInspectedRecord,
    insertPngTextChunks,
    readPngTextChunks,
} from '../pngMetadata';
import type { GenerationSnapshot } from '../generationSnapshot';

const invokeMock = vi.fn();
const listenMock = vi.fn();
const confirmRequire = vi.hoisted(() => vi.fn());
const dialogOpen = vi.hoisted(() => vi.fn());

type ListenCallback = (event: { event: string; payload: unknown }) => void;
let closeRequestHandler: ListenCallback | null = null;

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: (event: string, cb: ListenCallback) => listenMock(event, cb),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
    open: dialogOpen,
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: confirmRequire }),
}));

function setupDomEnv() {
    (window as any).__TAURI_INTERNALS__ = {};
    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })),
    });
    if (!globalThis.ResizeObserver) {
        globalThis.ResizeObserver = class ResizeObserver {
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver;
    }
}

function idleRuntime(overrides: Partial<ColabRuntimeSnapshot> = {}): ColabRuntimeSnapshot {
    return {
        state: 'idle',
        phaseStartedAtMs: Date.now(),
        detailCode: null,
        detailMessage: null,
        runtimeId: null,
        requestId: null,
        cleanupPending: false,
        workerVersion: null,
        accountEmail: null,
        download: null,
        ...overrides,
    };
}

function signedOutAccount(overrides: Partial<ColabOAuthStatus> = {}): ColabOAuthStatus {
    return {
        connected: false,
        accountEmail: null,
        clientId: null,
        quotaProject: null,
        scopes: [],
        lastError: null,
        ...overrides,
    };
}

function connectedAccount(overrides: Partial<ColabOAuthStatus> = {}): ColabOAuthStatus {
    return {
        connected: true,
        accountEmail: 'tester@example.com',
        clientId: 'client-123',
        quotaProject: 'quota-123',
        scopes: ['scope-a', 'scope-b'],
        lastError: null,
        ...overrides,
    };
}

function installCommands(overrides: Record<string, unknown> = {}) {
    invokeMock.mockImplementation(async (cmd: string) => {
        if (Object.prototype.hasOwnProperty.call(overrides, cmd)) return overrides[cmd];
        if (cmd === 'colab_runtime_get_state') return idleRuntime();
        if (cmd === 'colab_oauth_status') return signedOutAccount();
        if (cmd === 'colab_oauth_start' || cmd === 'colab_oauth_set_client' || cmd === 'colab_oauth_disconnect') {
            return signedOutAccount();
        }
        return null;
    });
}

function mountPanel() {
    return mount(ColabRuntimePanel, {
        global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
    });
}

async function mountControlPanel() {
    const wrapper = mount(ControlPanel, {
        global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
    });
    await flushPromises();
    return wrapper;
}

function makeMinimalPng(): Uint8Array {
    const b64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
}

function colabSnapshot(seed: number | null): GenerationSnapshot {
    return {
        version: 1,
        provider: 'colab',
        modelId: COLAB_API_MODEL_ID,
        modelName: COLAB_API_MODEL_NAME,
        endpointLabel: COLAB_API_ENDPOINT_LABEL,
        requested: {
            prompt: 'a lantern in a courtyard',
            negative: 'blurry',
            language: 'en',
            guidanceScale: 3,
            width: 1024,
            height: 1024,
            useSeed: false,
            requestedSeed: -1,
            count: 1,
            steps: 30,
            colabVariant: 'sft',
            samplerName: 'euler',
            scheduler: 'simple',
            enableSlg: true,
        },
        resolved: {
            prompt: 'a lantern in a courtyard',
            negative: 'blurry',
            effectiveGuidanceScale: 3.5,
            effectiveSteps: 32,
        },
        actual: {
            seed,
            steps: 32,
            cfg: 3.5,
            samplerName: 'dpmpp_2m',
            scheduler: 'karras',
            width: 1024,
            height: 1024,
            variant: 'sft',
            enableSlg: true,
        },
        capturedAt: '2026-12-04T10:00:00.000Z',
    };
}

function colabGroup(): PromptGroup {
    return {
        id: 'group-colab',
        sessionId: 'session-colab',
        createdAt: new Date('2026-12-04T10:00:00.000Z'),
        config: {
            provider: 'colab',
            prompt: 'a lantern in a courtyard',
            negative: 'blurry',
            artStyle: 'No Style',
            model: COLAB_API_MODEL_ID,
            guidanceScale: 3,
            width: 1024,
            height: 1024,
            language: 'en',
            steps: 30,
            mossVariant: 'sft',
            samplerName: 'euler',
            scheduler: 'simple',
            enableSlg: true,
        },
        images: [
            {
                id: 'image-colab',
                seed: -1,
                seedSource: 'unknown',
                path: 'blob:colab-image',
                createdAt: new Date('2026-12-04T10:00:00.000Z'),
                status: 'completed',
                likes: 0,
                format: 'png',
                snapshot: colabSnapshot(null),
            },
        ],
    };
}

describe('Colab API provider UI', () => {
    beforeEach(() => {
        localStorage.clear();
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        invokeMock.mockReset();
        listenMock.mockReset();
        confirmRequire.mockReset();
        dialogOpen.mockReset();
        closeRequestHandler = null;
        listenMock.mockImplementation(async (event: string, cb: ListenCallback) => {
            if (event === 'colab-close-requested') closeRequestHandler = cb;
            return () => {};
        });
        vi.restoreAllMocks();
        setupDomEnv();
        installCommands();
    });

    it('offers the Colab API provider without changing the fresh default', async () => {
        const genStore = useGeneratorStore();
        expect(genStore.config.provider).toBe('proxy');

        const wrapper = await mountControlPanel();
        const select = wrapper.getComponent('[data-testid="provider-switcher"]');
        await select.find('.p-select-dropdown').trigger('click');
        await flushPromises();

        const option = wrapper
            .findAll('.p-select-option')
            .find((item) => item.text().includes('Colab API (MOSS, app-owned T4)'));
        expect(option).toBeDefined();
        expect(genStore.config.provider).toBe('proxy');

        await (select as unknown as { vm: { $emit: (name: string, value: unknown) => void } }).vm.$emit(
            'update:modelValue',
            'colab'
        );
        await flushPromises();

        expect(genStore.config.provider).toBe('colab');
        expect(wrapper.find('[data-testid="colab-runtime-panel"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="proxy-model-select"]').exists()).toBe(false);
        wrapper.unmount();
    });

    it('renders every runtime state with truthful text, elapsed time and recovery details', async () => {
        const colab = useColabApiStore();
        const wrapper = mountPanel();
        const status = () => wrapper.get('[data-testid="colab-runtime-status"]').text();

        const cases: Array<{
            state: ColabRuntimeState;
            overrides?: Partial<ColabRuntimeSnapshot>;
            expected: string;
        }> = [
            { state: 'signed_out', expected: 'Not signed in to Google' },
            { state: 'idle', expected: 'Colab runtime is idle' },
            { state: 'waiting_for_t4', overrides: { phaseStartedAtMs: Date.now() - 600000 }, expected: 'after 10 minutes' },
            { state: 'runtime_starting', expected: 'The Colab runtime is starting' },
            { state: 'moss_setup', expected: 'Setting up the MOSS worker on the Colab runtime' },
            { state: 'model_loading', expected: 'Loading the MOSS-Image model on the Colab runtime' },
            { state: 'ready', expected: 'Colab runtime is ready' },
            { state: 'generating', expected: 'Generating an image on the Colab runtime' },
            { state: 'stopping', expected: 'Stopping the Colab runtime' },
            { state: 'stopped', expected: 'Colab runtime is stopped' },
            {
                state: 'recovery_required',
                overrides: { runtimeId: 'runtime-77', cleanupPending: true },
                expected: 'Recovery required for runtime runtime-77',
            },
            { state: 'error', overrides: { detailMessage: 'worker crashed' }, expected: 'worker crashed' },
        ];

        for (const testCase of cases) {
            colab.runtime = idleRuntime({ state: testCase.state, ...testCase.overrides });
            colab.nowMs = Date.now();
            await nextTick();
            expect(status(), testCase.state).toContain(testCase.expected);
            expect(status(), testCase.state).not.toContain('unavailable');
        }

        colab.runtime = idleRuntime({
            state: 'waiting_for_t4',
            phaseStartedAtMs: Date.now() - 600000,
        });
        colab.nowMs = Date.now();
        await nextTick();
        expect(status()).toContain('Startup has not completed yet');
        expect(wrapper.get('[data-testid="colab-elapsed"]').text()).toContain('10m');

        colab.runtime = idleRuntime({
            state: 'recovery_required',
            runtimeId: 'runtime-77',
            cleanupPending: true,
        });
        colab.nowMs = Date.now();
        await nextTick();
        const recovery = wrapper.get('[data-testid="colab-recovery-message"]').text();
        expect(recovery).toContain('runtime-77');
        expect(recovery).toContain('Cleanup is pending');
        wrapper.unmount();
    });

    it('keeps Stop available and the text explicit while cleanup is pending', async () => {
        const colab = useColabApiStore();
        colab.account = connectedAccount();
        colab.runtime = idleRuntime({
            state: 'stopped',
            runtimeId: 'runtime-55',
            cleanupPending: true,
            detailCode: 'cleanup_pending',
            detailMessage: 'Colab did not confirm that the app-owned runtime was removed.',
        });

        const wrapper = mountPanel();
        const status = wrapper.get('[data-testid="colab-runtime-status"]').text();
        expect(status).toContain('Colab runtime is stopped');
        expect(status).toContain('Cleanup is still pending');
        expect(status).toContain('Colab did not confirm that the app-owned runtime was removed');
        expect(status).not.toBe('Colab runtime is stopped.');
        expect(wrapper.find('[data-testid="colab-stop"]').exists()).toBe(true);
        wrapper.unmount();
    });

    it('includes the owned-runtime notice for a recovery state', async () => {
        const colab = useColabApiStore();
        colab.account = connectedAccount();
        colab.runtime = idleRuntime({
            state: 'recovery_required',
            runtimeId: 'runtime-88',
            cleanupPending: true,
            detailCode: 'owned_runtime_found',
            detailMessage: 'An app-owned Colab runtime from a previous session is available. Start reuses it.',
        });

        const wrapper = mountPanel();
        const status = wrapper.get('[data-testid="colab-runtime-status"]').text();
        expect(status).toContain('The app-created runtime still exists');
        expect(status).toContain('Start reuses it');
        expect(wrapper.find('[data-testid="colab-recovery-message"]').exists()).toBe(true);
        wrapper.unmount();
    });

    it('disables Start when signed out and asks before deleting an app-owned runtime', async () => {
        const colab = useColabApiStore();
        colab.account = signedOutAccount();
        colab.runtime = idleRuntime({ state: 'signed_out' });

        const wrapper = mountPanel();
        expect(wrapper.get('[data-testid="colab-start"]').attributes('disabled')).toBeDefined();
        expect(wrapper.find('[data-testid="colab-stop"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="colab-reconnect"]').exists()).toBe(true);
        wrapper.unmount();

        colab.account = connectedAccount();
        colab.runtime = idleRuntime({ state: 'ready', runtimeId: 'runtime-9' });
        const ready = mountPanel();
        expect(ready.get('[data-testid="colab-start"]').attributes('disabled')).toBeDefined();
        await ready.get('[data-testid="colab-stop"]').trigger('click');

        expect(confirmRequire).toHaveBeenCalledTimes(1);
        const request = confirmRequire.mock.calls[0][0];
        expect(request.header).toContain('Delete');
        expect(request.message).toContain('this app created');
        expect(request.acceptLabel).toContain('delete');
        ready.unmount();
    });

    it('keeps Reconnect for signed_out and when the account is disconnected', () => {
        const colab = useColabApiStore();

        colab.account = connectedAccount();
        colab.runtime = idleRuntime({ state: 'signed_out' });
        const signedOut = mountPanel();
        expect(signedOut.find('[data-testid="colab-reconnect"]').exists()).toBe(true);
        expect(signedOut.get('[data-testid="colab-reconnect"]').text()).toContain('Reconnect');
        signedOut.unmount();

        colab.account = signedOutAccount();
        colab.runtime = idleRuntime({ state: 'ready', runtimeId: 'runtime-9' });
        const disconnected = mountPanel();
        expect(disconnected.find('[data-testid="colab-reconnect"]').exists()).toBe(true);
        disconnected.unmount();
    });

    it('binds the Colab settings controls to the store settings', async () => {
        const colab = useColabApiStore();
        colab.account = connectedAccount();
        colab.runtime = idleRuntime();
        const wrapper = mountPanel();

        const emit = async (testId: string, value: unknown) => {
            const field = wrapper.getComponent(`[data-testid="${testId}"]`) as unknown as {
                vm: { $emit: (name: string, next: unknown) => void };
            };
            field.vm.$emit('update:modelValue', value);
            await nextTick();
        };

        await emit('colab-width', 768);
        await emit('colab-height', 1152);
        await emit('colab-steps', 24);
        await emit('colab-cfg', 4.5);
        await emit('colab-seed', 1234);
        await emit('colab-variant', 'base');
        await emit('colab-sampler', 'dpmpp_2m');
        await emit('colab-scheduler', 'karras');
        await emit('colab-slg', false);

        expect(colab.width).toBe(768);
        expect(colab.height).toBe(1152);
        expect(colab.steps).toBe(24);
        expect(colab.cfg).toBe(4.5);
        expect(colab.seed).toBe(1234);
        expect(colab.variant).toBe('base');
        expect(colab.samplerName).toBe('dpmpp_2m');
        expect(colab.scheduler).toBe('karras');
        expect(colab.enableSlg).toBe(false);
        expect(wrapper.get('[data-testid="colab-settings"]').text()).toContain('0 means a random seed');
        wrapper.unmount();
    });

    it('keeps Generate disabled until the runtime is ready and exposes the reason', async () => {
        const genStore = useGeneratorStore();
        const colab = useColabApiStore();
        genStore.config.provider = 'colab';
        genStore.config.prompt = 'a lantern in a courtyard';
        genStore.config.negative = '';
        installCommands({
            colab_runtime_get_state: idleRuntime({ state: 'idle' }),
            colab_oauth_status: connectedAccount(),
        });

        const wrapper = await mountControlPanel();
        const generateButton = () => wrapper.get('[data-testid="generate-btn"]');

        expect(generateButton().attributes('disabled')).toBeDefined();
        const reason = wrapper.get('[data-testid="colab-generate-reason"]');
        expect(reason.text()).toContain('idle');
        expect(generateButton().attributes('aria-describedby')).toBe('colab-generate-reason');

        colab.runtime = idleRuntime({ state: 'ready', runtimeId: 'runtime-1' });
        await nextTick();

        expect(generateButton().attributes('disabled')).toBeUndefined();
        expect(wrapper.find('[data-testid="colab-generate-reason"]').exists()).toBe(false);
        wrapper.unmount();
    });

    it('shows the Google account group and calls account commands with the right arguments', async () => {
        const colab = useColabApiStore();
        colab.account = signedOutAccount({ clientId: 'client-123' });
        installCommands({
            colab_oauth_start: connectedAccount(),
            colab_oauth_set_client: connectedAccount(),
            colab_oauth_disconnect: signedOutAccount(),
        });

        const wrapper = mount(SettingsWorkspace, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        const group = wrapper.get('[data-testid="settings-google-account"]');
        expect(group.text()).toContain('Manage Colab runtimes');
        expect(group.text()).toContain('Show your account email');
        expect(wrapper.get('[data-testid="settings-google-state"]').text()).toBe('Not signed in');

        await wrapper.get('[data-testid="settings-google-connect"]').trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith('colab_oauth_start', undefined);
        expect(wrapper.get('[data-testid="settings-google-state"]').text()).toBe('tester@example.com');

        dialogOpen.mockResolvedValue('C:\\client.json');
        await wrapper.get('[data-testid="settings-google-pick-client"]').trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith('colab_oauth_set_client', { path: 'C:\\client.json' });

        await wrapper.get('[data-testid="settings-google-disconnect"]').trigger('click');
        expect(confirmRequire).toHaveBeenCalledTimes(1);
        const request = confirmRequire.mock.calls[0][0];
        expect(request.message).toContain('Other Google sign-ins on this device are not affected.');
        await request.accept();
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith('colab_oauth_disconnect', undefined);
        wrapper.unmount();
    });

    it('offers Reconnect when the stored account reported an error', async () => {
        const colab = useColabApiStore();
        colab.account = signedOutAccount({ clientId: 'client-123', lastError: 'Session expired' });
        installCommands({ colab_oauth_start: connectedAccount() });

        const wrapper = mount(SettingsWorkspace, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        expect(wrapper.get('[data-testid="settings-google-error"]').text()).toContain('Session expired');
        await wrapper.get('[data-testid="settings-google-reconnect"]').trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith('colab_oauth_start', undefined);
        wrapper.unmount();
    });

    it('answers colab-close-requested with the chosen close action', async () => {
        const wrapper = mount(App, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        const openDialog = async () => {
            expect(closeRequestHandler).toBeTruthy();
            closeRequestHandler!({ event: 'colab-close-requested', payload: null });
            await nextTick();
            await flushPromises();
            expect(wrapper.find('[data-testid="colab-close-stop"]').exists()).toBe(true);
        };

        await openDialog();
        await wrapper.get('[data-testid="colab-close-stop"]').trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith('colab_runtime_close_app', { stopRuntime: true });

        invokeMock.mockClear();
        await openDialog();
        await wrapper.get('[data-testid="colab-close-keep"]').trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith('colab_runtime_close_app', { stopRuntime: false });

        invokeMock.mockClear();
        await openDialog();
        await wrapper.get('[data-testid="colab-close-cancel"]').trigger('click');
        await flushPromises();
        expect(invokeMock).not.toHaveBeenCalledWith('colab_runtime_close_app', expect.anything());
        wrapper.unmount();
    });

    it('reports close-listener readiness to Rust after the listener is registered', async () => {
        const wrapper = mount(App, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        expect(invokeMock).toHaveBeenCalledWith('colab_close_listener_ready', undefined);
        expect(useColabApiStore().closeListenerError).toBe('');
        wrapper.unmount();
    });

    it('surfaces a failed close-listener registration instead of reporting readiness', async () => {
        listenMock.mockImplementation(async (event: string) => {
            if (event === 'colab-close-requested') throw new Error('listener registration failed');
            return () => {};
        });

        const wrapper = mount(App, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        expect(invokeMock).not.toHaveBeenCalledWith('colab_close_listener_ready', undefined);
        expect(useColabApiStore().closeListenerError).toContain('could not register its window close listener');
        wrapper.unmount();

        const panel = mountPanel();
        expect(panel.get('[data-testid="colab-close-listener-error"]').text()).toContain(
            'could not register its window close listener'
        );
        panel.unmount();
    });

    it('labels Colab API images and separates requested from reported values', async () => {
        const genStore = useGeneratorStore();
        genStore.promptGroups = [colabGroup()];

        const wrapper = mount(BrowseImagesView, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        expect(wrapper.text()).toContain('Colab API');
        const tile = wrapper.get('[data-testid="browse-tile-image-colab"]');
        await tile.get('button.tile-main-action').trigger('click');
        await nextTick();

        expect(wrapper.get('.insp-block').text()).toBeTruthy();
        expect(wrapper.text()).toContain('Colab API (app-owned T4)');
        expect(wrapper.text()).toContain('Requested');
        const actual = wrapper.get('[data-testid="browse-actual-parameters"]');
        expect(actual.text()).toContain('Actual (reported by runtime)');
        expect(actual.text()).toContain('32');
        expect(actual.text()).toContain('3.5');
        expect(actual.text()).toContain('dpmpp_2m');
        expect(actual.text()).toContain('karras');
        expect(wrapper.get('[data-testid="browse-actual-seed"]').text()).toBe('Not reported');
        wrapper.unmount();
    });

    it('round-trips Colab API metadata with and without a reported seed', () => {
        const reported = buildMetadataEntriesFromSnapshot(colabSnapshot(4242), {
            id: 'image-reported',
            seed: 4242,
            seedSource: 'server',
            path: '',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });
        expect(reported).toContainEqual(['MOSS_Seed', '4242']);
        expect(reported).toContainEqual(['Perchance_Provider', 'colab']);
        expect(reported).toContainEqual(['Perchance_ModelId', COLAB_API_MODEL_ID]);
        expect(reported).toContainEqual(['Perchance_Source', 'colab-api']);

        const png = insertPngTextChunks(makeMinimalPng(), reported);
        const stored = entriesToInspectedRecord(readPngTextChunks(png), 'colab.png');
        expect(stored?.provider).toBe('colab');
        expect(stored?.providerLabel).toBe('Colab API (app-owned T4)');
        expect(stored?.seed).toBe(4242);
        expect(stored?.seedSource).toBe('embedded');

        const unreported = buildMetadataEntriesFromSnapshot(colabSnapshot(null), {
            id: 'image-unreported',
            seed: -1,
            seedSource: 'unknown',
            path: '',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });
        expect(unreported.some(([key]) => key === 'MOSS_Seed')).toBe(false);
        expect(unreported).toContainEqual(['Perchance_Source', 'colab-api']);

        const imported = entriesToInspectedRecord(unreported, 'colab-unknown.png');
        expect(imported?.provider).toBe('colab');
        expect(imported?.seed).toBeUndefined();
        expect(imported?.seedSource).toBe('unknown');
    });

    it('keeps the manual Colab notebook panels unchanged for proxy models', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;

        const moss = await mountControlPanel();
        expect(moss.find('[data-testid="colab-notebook-panel"]').exists()).toBe(true);
        expect(moss.find('[data-testid="colab-runtime-panel"]').exists()).toBe(false);
        moss.unmount();

        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        const janku = await mountControlPanel();
        const labels = janku.findAll('button').map((button) => button.text().trim());
        expect(labels).toContain('Prepare values');
        expect(labels).toContain('Import image');
        expect(janku.find('[data-testid="colab-runtime-panel"]').exists()).toBe(false);
        janku.unmount();
    });
});
