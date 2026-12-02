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
import { useModelsStore } from '../../stores/modelsStore';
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

    it('launches Colab servers headlessly with sharedSession=true and serializes cross-port GPU tasks', async () => {
        invokeMock.mockResolvedValue({
            port: 2505,
            pid: 12345,
            sharedSession: true,
            message: 'Started qwen_colab_api.py silently on :2505',
        });

        const modelsStore = useModelsStore();
        modelsStore.setColabRepoPath('E:\\tmp\\colabimageapi');
        modelsStore.colabSharedSession = true;

        await modelsStore.launchColabScript('run_qwen_colab_api.bat');
        expect(invokeMock).toHaveBeenCalledWith('colab_start_server', {
            repoPath: 'E:\\tmp\\colabimageapi',
            scriptName: 'run_qwen_colab_api.bat',
            sharedSession: true,
        });
        expect(modelsStore.colabHealth['http://127.0.0.1:2505']).toBe('checking');

        invokeMock.mockResolvedValueOnce({
            port: 2505,
            pid: null,
            sharedSession: true,
            alreadyOnline: true,
            message: 'Colab server on :2505 is already online.',
        });
        await modelsStore.launchColabScript('run_qwen_colab_api.bat');
        expect(modelsStore.colabHealth['http://127.0.0.1:2505']).toBe('online');

        // Verify startAllColab orchestrates all 3 models sequentially
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'colab_start_server') {
                const port = args.scriptName.includes('zimage')
                    ? 2504
                    : args.scriptName.includes('qwen')
                    ? 2505
                    : 2506;
                return { port, pid: port, sharedSession: true, alreadyOnline: true, message: 'ok' };
            }
            return [];
        });
        const summary = await modelsStore.startAllColab();
        expect(summary).toContain('3/3 Colab servers online');

        // Verify cross-port GPU lock prevents overlapping tasks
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
        expect(buttonLabels).toEqual(expect.arrayContaining(['New Model', 'Restore ColabImageAPI Models']));
        expect(mm.text()).toContain('Colab Z-Image-Turbo');
        expect(mm.text()).toContain('Colab Qwen-Image-2.1');
        expect(mm.text()).toContain('Colab MiniMax H3-Image');
    });

    it('keeps the Colab status strip compact and prompt textareas at 3/2 rows', async () => {
        invokeMock.mockResolvedValue([2504]);

        const modelsStore = useModelsStore();
        modelsStore.setColabRepoPath('E:\\tmp\\colabimageapi');
        modelsStore.colabManagedPorts = [2504];
        const genStore = useGeneratorStore();
        genStore.config.model = 'colab-zimage-turbo';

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
        expect(buttonLabels).toEqual(expect.arrayContaining(['Check', 'Start All', 'Stop All']));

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
