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
    COLAB_MOSS_MODEL_ID,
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

describe('FreeLLMAPI, custom endpoints, and manual notebook workflow', () => {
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

    it('serializes custom endpoint step, LoRA and trigger literals without inventing values', async () => {
        let capturedBody = '';
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'custom_http_request') {
                capturedBody = args.request.body;
                return {
                    status: 200,
                    statusText: 'OK',
                    ok: true,
                    contentType: 'application/json',
                    bodyBase64: '',
                    bodyText: JSON.stringify({
                        b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
                    }),
                };
            }
            return null;
        });
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-custom-endpoint');

        const modelsStore = useModelsStore();
        const custom = modelsStore.addCustomModel({
            name: 'Local REST endpoint',
            url: 'https://example.com/generate',
            method: 'POST',
            headers: '',
            payload:
                '{"prompt":"{prompt}","negative_prompt":"{negative}","width":{width},"height":{height},"steps":{steps},"cfg":{cfg},"seed":{seed},"lora_strength":{lora_strength},"auto_trigger":{auto_trigger}}',
            responseType: 'json',
            imageField: 'b64_json',
            errorField: 'detail',
            enabled: true,
        });

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = custom.id;
        genStore.config.prompt = 'anime knight';
        genStore.config.negative = 'blurry';
        genStore.config.artStyle = 'No Style';
        genStore.config.guidanceScale = 5.5;
        genStore.config.width = 832;
        genStore.config.height = 1216;
        genStore.config.steps = 28;
        genStore.config.loraStrength = 0.85;
        genStore.config.autoTrigger = false;
        genStore.config.seed = 42;
        genStore.config.useSeed = true;
        genStore.config.count = 1;

        await genStore.generate();

        const parsed = JSON.parse(capturedBody);
        expect(parsed).toEqual({
            prompt: 'anime knight',
            negative_prompt: 'blurry',
            width: 832,
            height: 1216,
            steps: 28,
            cfg: 5.5,
            seed: 42,
            lora_strength: 0.85,
            auto_trigger: false,
        });
        expect(genStore.selectedImage?.snapshot?.requested.steps).toBe(28);
        expect(genStore.selectedImage?.snapshot?.requested.loraStrength).toBe(0.85);
        expect(genStore.selectedImage?.snapshot?.requested.autoTrigger).toBe(false);
    });

    it('migrates legacy notebook models to MOSS idempotently, resolves legacy names, and keeps an explicit JANKU selection', async () => {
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
        expect(modelsStore.customModels.map((m) => m.id)).toEqual([COLAB_MOSS_MODEL_ID, 'user-custom-rest']);

        const second = modelsStore.migrateLegacyColabModels();
        expect(second).toEqual({ removed: 0, added: false });
        expect(modelsStore.customModels).toHaveLength(2);

        // Legacy names remain readable for historical Browse/SavedPromptDock records
        expect(LEGACY_COLAB_MODEL_NAMES['colab-zimage-turbo']).toBe('Colab Z-Image-Turbo (Legacy)');
        expect(modelsStore.getModelName('colab-zimage-turbo')).toBe('Colab Z-Image-Turbo (Legacy)');
        expect(modelsStore.getModelName('colab-qwen-image-2-1')).toBe('Colab Qwen-Image-2.1 (Legacy)');
        expect(modelsStore.getModelName('colab-minimax-h3-image')).toBe('Colab MiniMax H3-Image (Legacy)');

        // A legacy draft id maps to MOSS.
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = 'colab-qwen-image-2-1';
        await genStore.loadHistoryImages();
        expect(genStore.config.model).toBe(COLAB_MOSS_MODEL_ID);

        // An explicit JANKU selection survives the environment sync.
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        modelsStore.colabActiveModelId = COLAB_PEPPER0_MODEL_ID;
        await modelsStore.initColabEnvironment();
        expect(genStore.config.model).toBe(COLAB_PEPPER0_MODEL_ID);
        expect(modelsStore.colabActiveModelId).toBe(COLAB_PEPPER0_MODEL_ID);
    });

    it('renders the cascading provider dropdown and the Endpoints & Colab Notebooks settings rail', async () => {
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
        const colabNav = mm.get('[data-testid="settings-nav-colab"]');
        expect(colabNav.text()).toContain('Endpoints & Colab Notebooks');
        const buttonLabels = mm.findAll('button').map((b) => b.text());
        expect(buttonLabels).toContain('New Model');
        expect(buttonLabels).toContain('Restore notebook models');
        expect(mm.text()).toContain('Colab JANKU v5 + Pepper0');
        expect(mm.text()).toContain('Colab MOSS-Image');
    });

    it('keeps prompt textareas at 3/2 rows and shows no bridge status strip', async () => {
        invokeMock.mockResolvedValue([2504]);

        const genStore = useGeneratorStore();
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;

        const cp = mount(ControlPanel, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        expect(cp.find('[data-testid="colab-status-bar"]').exists()).toBe(false);
        expect(cp.find('[data-testid="colab-handoff-strip"]').exists()).toBe(false);
        const textareas = cp.findAll('textarea.prompt-input');
        expect(textareas).toHaveLength(2);
        expect(textareas[0].attributes('rows')).toBe('3');
        expect(textareas[1].attributes('rows')).toBe('2');
        expect(genStore.isGenerating).toBe(false);
    });

    it('never calls a retired Colab command when preparing notebook values', async () => {
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'manual only';

        const cp = mount(ControlPanel, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();
        await cp.get('[data-testid="colab-handoff-btn"]').trigger('click');
        await flushPromises();

        expect(genStore.lastColabHandoff?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        const invokedCommands = invokeMock.mock.calls.map(([cmd]) => cmd);
        for (const retired of [
            'colab_start_server',
            'colab_stop_server',
            'colab_stop_all',
            'colab_running_ports',
            'colab_default_repo_path',
            'civitai_token_status',
            'civitai_set_token',
            'civitai_clear_token',
        ]) {
            expect(invokedCommands, retired).not.toContain(retired);
        }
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
