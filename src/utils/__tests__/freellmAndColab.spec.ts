import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import {
    useFreellmStore,
    parseFreeLlmCatalogImport,
    normalizeFreeLlmUrlInput,
} from '../../stores/freellmStore';
import {
    useModelsStore,
    COLAB_PEPPER0_MODEL_ID,
    LEGACY_COLAB_MODEL_NAMES,
} from '../../stores/modelsStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import * as imageCache from '../imageCache';
import ControlPanel from '../../components/ControlPanel.vue';
import ModelManager from '../../components/ModelManager.vue';

const invokeMock = vi.fn();
const listenMock = vi.fn(async () => () => {});

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: () => listenMock(),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

describe('FreeLLMAPI, headless shared Colab, and scalable provider UI', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        listenMock.mockClear();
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
    });

    it('normalizes FreeLLMAPI URL and imports/caches modality=image catalog without persisting secrets', async () => {
        expect(normalizeFreeLlmUrlInput('https://freellm.caliverse.com/v1/')).toBe('https://freellm.caliverse.com');

        const imported = parseFreeLlmCatalogImport(
            JSON.stringify({
                models: [
                    {
                        id: 10,
                        platform: 'cloudflare',
                        modelId: '@cf/black-forest-labs/flux-1-schnell',
                        displayName: 'Flux 1 Schnell',
                        modality: 'image',
                        enabled: true,
                        keyCount: 1,
                        isCustom: false,
                    },
                    {
                        id: 11,
                        platform: 'huggingface',
                        modelId: 'wan-2',
                        displayName: 'Wan Video',
                        modality: 'video',
                        enabled: true,
                        keyCount: 1,
                        isCustom: false,
                    },
                ],
            })
        );
        expect(imported).toHaveLength(1);
        expect(imported[0].modelId).toBe('@cf/black-forest-labs/flux-1-schnell');

        const secretKey = 'freellmapi-secret-test-key-xyz';
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'freellm_set_token') {
                return { configured: true, source: 'credential_manager', keyringAvailable: true };
            }
            if (cmd === 'freellm_generate') {
                expect(args.request.baseUrl).toBe('https://freellm.caliverse.com');
                expect(args.request.model).toBe('auto');
                return {
                    images: [
                        {
                            base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
                            mimeType: 'image/png',
                        },
                    ],
                    model: '@cf/black-forest-labs/flux-1-schnell',
                    provider: 'cloudflare',
                    routedVia: 'cloudflare/@cf/black-forest-labs/flux-1-schnell',
                };
            }
            return { configured: true, source: 'credential_manager', keyringAvailable: true };
        });

        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-freellm-1');

        const freellmStore = useFreellmStore();
        await nextTick();
        await freellmStore.saveToken(secretKey);
        freellmStore.importMediaCatalog('flux, sdxl');
        freellmStore.selectedModelId = 'auto';
        await nextTick();
        await flushPromises();

        const persisted = localStorage.getItem('freellm') || '';
        expect(persisted).not.toContain(secretKey);
        expect(persisted).toContain('flux');

        const genStore = useGeneratorStore();
        genStore.config.provider = 'freellm';
        genStore.config.prompt = 'dramatic skyline';
        genStore.config.artStyle = 'No Style';
        genStore.config.count = 1;
        await genStore.generate();

        const img = genStore.selectedImage;
        expect(img?.status).toBe('completed');
        expect(img?.snapshot?.provider).toBe('freellm');
        expect(img?.snapshot?.modelName).toBe('@cf/black-forest-labs/flux-1-schnell (cloudflare)');
        expect(img?.snapshot?.endpointLabel).toBe('cloudflare/@cf/black-forest-labs/flux-1-schnell');
    });

    it('launches Pepper0 Colab server headlessly on :2504, supports preload fallback, and serializes GPU lock', async () => {
        invokeMock.mockResolvedValue({
            port: 2504,
            pid: 12345,
            sharedSession: true,
            message: 'Started pepper0_colab_api.py silently on :2504',
        });

        const modelsStore = useModelsStore();
        modelsStore.setColabRepoPath('E:\\tmp\\pepper0-colab-api');
        modelsStore.colabSharedSession = true;

        await modelsStore.launchColabScript('run_pepper0_colab_api.bat');
        expect(invokeMock).toHaveBeenCalledWith('colab_start_server', {
            repoPath: 'E:\\tmp\\pepper0-colab-api',
            scriptName: 'run_pepper0_colab_api.bat',
            sharedSession: true,
            preloadWeights: false,
        });
        expect(modelsStore.colabHealth['http://127.0.0.1:2504']).toBe('checking');

        invokeMock.mockResolvedValueOnce({
            port: 2504,
            pid: null,
            sharedSession: true,
            alreadyOnline: true,
            message: 'Colab server on :2504 is already online.',
        });
        await modelsStore.launchColabScript('run_pepper0_colab_api.bat', { preloadWeights: true });
        expect(modelsStore.colabHealth['http://127.0.0.1:2504']).toBe('online');

        // Verify startColabServer orchestrates :2504
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'colab_start_server') {
                expect(args.scriptName).toBe('run_pepper0_colab_api.bat');
                return { port: 2504, pid: 2504, sharedSession: true, alreadyOnline: true, message: 'ok' };
            }
            return [];
        });
        const summary = await modelsStore.startColabServer();
        expect(summary).toContain(':2504');
        expect(summary).toContain('online');

        // Verify preloadColabWeights() calls POST /api/bootstrap?preload=true first
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'custom_http_request' && args.request.url === 'http://127.0.0.1:2504/api/bootstrap?preload=true') {
                expect(args.request.method).toBe('POST');
                return { ok: true, status: 200, bodyText: '{"status":"ready"}' };
            }
            return [];
        });
        const directPreload = await modelsStore.preloadColabWeights();
        expect(directPreload.ok).toBe(true);

        // Verify preloadColabWeights() falls back to eager restart when /api/bootstrap fails
        let restartedWithPreload = false;
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'custom_http_request' && args.request.url === 'http://127.0.0.1:2504/api/bootstrap?preload=true') {
                return { ok: false, status: 503, bodyText: 'unavailable' };
            }
            if (cmd === 'colab_stop_all') {
                return undefined;
            }
            if (cmd === 'colab_start_server') {
                restartedWithPreload = Boolean(args.preloadWeights);
                return { port: 2504, pid: 2504, sharedSession: true, alreadyOnline: true, message: 'restarted' };
            }
            return [];
        });
        const fallbackPreload = await modelsStore.preloadColabWeights();
        expect(restartedWithPreload).toBe(true);
        expect(fallbackPreload.ok).toBe(true);

        // Verify GPU lock prevents overlapping tasks
        let active = 0;
        let maxActive = 0;
        await Promise.all([
            modelsStore.runWithColabLock(async () => {
                active++;
                maxActive = Math.max(maxActive, active);
                await new Promise((r) => setTimeout(r, 15));
                active--;
            }),
            modelsStore.runWithColabLock(async () => {
                active++;
                maxActive = Math.max(maxActive, active);
                await new Promise((r) => setTimeout(r, 10));
                active--;
            }),
        ]);
        expect(maxActive).toBe(1);
    });

    it('migrates legacy Colab models idempotently, resolves legacy names, and keeps Civitai token out of localStorage', async () => {
        const modelsStore = useModelsStore();
        modelsStore.customModels = [
            {
                id: 'colab-zimage-turbo',
                name: 'Colab Z-Image-Turbo',
                url: 'http://127.0.0.1:2504/api/generate',
                method: 'POST',
                headers: '',
                payload: '{}',
                responseType: 'json',
                imageField: 'b64_json',
                errorField: 'detail',
                enabled: true,
                isBuiltIn: false,
            },
            {
                id: 'colab-qwen-image-2-1',
                name: 'Colab Qwen-Image-2.1',
                url: 'http://127.0.0.1:2505/api/generate',
                method: 'POST',
                headers: '',
                payload: '{}',
                responseType: 'json',
                imageField: 'b64_json',
                errorField: 'detail',
                enabled: true,
                isBuiltIn: false,
            },
            {
                id: 'colab-minimax-h3-image',
                name: 'Colab MiniMax H3-Image',
                url: 'http://127.0.0.1:2506/api/generate',
                method: 'POST',
                headers: '',
                payload: '{}',
                responseType: 'json',
                imageField: 'b64_json',
                errorField: 'detail',
                enabled: true,
                isBuiltIn: false,
            },
            {
                id: 'user-custom-rest',
                name: 'My Custom REST',
                url: 'https://example.com/gen',
                method: 'POST',
                headers: '',
                payload: '{}',
                responseType: 'json',
                imageField: 'b64_json',
                errorField: 'detail',
                enabled: true,
                isBuiltIn: false,
            },
        ];

        const first = modelsStore.migrateLegacyColabModels();
        expect(first).toEqual({ removed: 3, added: true });
        expect(modelsStore.customModels.map((m) => m.id)).toEqual([
            COLAB_PEPPER0_MODEL_ID,
            'user-custom-rest',
        ]);

        // Idempotent second call preserves everything without duplicating
        const second = modelsStore.migrateLegacyColabModels();
        expect(second).toEqual({ removed: 0, added: false });
        expect(modelsStore.customModels).toHaveLength(2);

        // Legacy names remain readable for historical Browse/SavedPromptDock records
        expect(LEGACY_COLAB_MODEL_NAMES['colab-zimage-turbo']).toBe('Colab Z-Image-Turbo (Legacy)');
        expect(modelsStore.getModelName('colab-zimage-turbo')).toBe('Colab Z-Image-Turbo (Legacy)');
        expect(modelsStore.getModelName('colab-qwen-image-2-1')).toBe('Colab Qwen-Image-2.1 (Legacy)');
        expect(modelsStore.getModelName('colab-minimax-h3-image')).toBe('Colab MiniMax H3-Image (Legacy)');

        // Civitai token status & initColabEnvironment + transient persistence exclusion
        const secretToken = 'civitai_secret_token_abc123';
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'colab_default_repo_path') {
                return 'E:\\tmp\\pepper0-colab-api';
            }
            if (cmd === 'civitai_set_token') {
                expect(args.token).toBe(secretToken);
                return { configured: true, source: 'credential_manager', keyringAvailable: true };
            }
            if (cmd === 'civitai_token_status') {
                return { configured: true, source: 'credential_manager', keyringAvailable: true };
            }
            if (cmd === 'civitai_clear_token') {
                return { configured: false, source: 'none', keyringAvailable: true };
            }
            return [];
        });

        modelsStore.setColabRepoPath('E:\\tmp\\colabimageapi');
        modelsStore.colabPreloadWeights = true;
        await modelsStore.saveCivitaiToken(secretToken);
        await modelsStore.initColabEnvironment();

        expect(modelsStore.colabRepoPath).toBe('E:\\tmp\\pepper0-colab-api');
        expect(modelsStore.civitaiTokenStatus.configured).toBe(true);
        await nextTick();

        const persistedModels = localStorage.getItem('models') || '';
        expect(persistedModels).not.toContain(secretToken);
        expect(persistedModels).not.toContain('civitaiTokenStatus');
        expect(JSON.parse(persistedModels).colabPreloadWeights).toBe(true);

        await modelsStore.clearCivitaiToken();
        expect(modelsStore.civitaiTokenStatus.configured).toBe(false);
    });

    it('renders cascading provider dropdown and 2-pane settings navigation rail cleanly', async () => {
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });

        const cp = mount(ControlPanel, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        expect(cp.find('[data-testid="provider-switcher"]').exists()).toBe(true);
        const genStore = useGeneratorStore();
        genStore.config.provider = 'freellm';
        await flushPromises();

        expect(cp.get('[data-testid="provider-subtitle"]').text()).toContain('freellm.caliverse.com');
        expect(cp.find('[data-testid="freellm-model-row"]').exists()).toBe(true);
        expect(cp.get('[data-testid="freellm-block-banner"]').text()).toContain('FreeLLMAPI key not configured');

        const mm = mount(ModelManager, {
            props: { visible: false, initialTab: 'colab' },
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { teleport: true },
            },
        });
        await mm.setProps({ visible: true });
        await flushPromises();
        expect(mm.find('[data-testid="settings-nav-freellm"]').exists()).toBe(true);
        expect(mm.find('[data-testid="settings-nav-custom"]').exists()).toBe(false);
        expect(mm.find('[data-testid="settings-nav-colab"]').exists()).toBe(true);
        const buttonLabels = mm.findAll('button').map((b) => b.text());
        expect(buttonLabels).toContain('New Model');
        expect(buttonLabels.some((l) => l.includes('Restore'))).toBe(true);
        expect(mm.text()).toContain('Colab JANKU v5 + Pepper0');
    });

    it('keeps the Colab status strip compact and prompt textareas at 3/2 rows', async () => {
        invokeMock.mockResolvedValue([2504]);

        const modelsStore = useModelsStore();
        modelsStore.setColabRepoPath('E:\\tmp\\pepper0-colab-api');
        modelsStore.colabManagedPorts = [2504];
        const genStore = useGeneratorStore();
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;

        const cp = mount(ControlPanel, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        const strip = cp.get('[data-testid="colab-status-bar"]');
        expect(strip.text()).toContain('COLAB:');
        const buttonLabels = strip.findAll('button').map((b) => b.text());
        expect(buttonLabels).toContain('Check');
        expect(buttonLabels.some((l) => l.startsWith('Start'))).toBe(true);
        expect(buttonLabels.some((l) => l.startsWith('Stop'))).toBe(true);

        const textareas = cp.findAll('textarea.prompt-input');
        expect(textareas).toHaveLength(2);
        expect(textareas[0].attributes('rows')).toBe('3');
        expect(textareas[1].attributes('rows')).toBe('2');
    });

    it('clears persisted isGenerating lock and interrupted pending images on startup and cancel', async () => {
        localStorage.setItem(
            'generator',
            JSON.stringify({
                isGenerating: true,
                lastGenerationError: 'stale crash error',
                promptGroups: [
                    {
                        id: 'grp-stale',
                        createdAt: 1700000000000,
                        config: {
                            provider: 'perchance',
                            prompt: 'test',
                            negative: '',
                            artStyle: 'No Style',
                            model: 'zimage',
                            guidanceScale: 7,
                            width: 1024,
                            height: 1024,
                            language: 'en',
                        },
                        images: [
                            {
                                id: 'img-pending',
                                seed: 123,
                                path: '',
                                createdAt: 1700000000000,
                                status: 'pending',
                                likes: 0,
                            },
                        ],
                    },
                ],
            }),
        );

        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);

        const genStore = useGeneratorStore();
        expect(genStore.isGenerating).toBe(false);
        expect(genStore.lastGenerationError).toBe('');

        await genStore.loadHistoryImages();
        expect(genStore.isGenerating).toBe(false);
        expect(genStore.promptGroups[0].images[0].status).toBe('failed');
        expect(genStore.promptGroups[0].images[0].errorMessage).toContain('interrupted');

        genStore.isGenerating = true;
        genStore.promptGroups[0].images[0].status = 'pending';
        await nextTick();
        const saved = JSON.parse(localStorage.getItem('generator') || '{}');
        expect(saved.isGenerating).toBeUndefined();
        expect(saved.lastGenerationError).toBeUndefined();

        await genStore.cancelActiveGeneration();
        expect(genStore.isGenerating).toBe(false);
        expect(genStore.promptGroups[0].images[0].status).toBe('failed');
        expect(genStore.promptGroups[0].images[0].errorMessage).toBe('Cancelled by user.');
    });
});
