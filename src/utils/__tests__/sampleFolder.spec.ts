import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import {
    getModelSampleImageCapability,
    selectSampleFilesForBatchItem,
    useGeneratorStore,
    type SampleFolderFileEntry,
} from '../../stores/generatorStore';
import {
    DEFAULT_POLLINATIONS_MODELS,
    usePollinationsStore,
} from '../../stores/pollinationsStore';
import { useModelsStore } from '../../stores/modelsStore';
import { useMossStore } from '../../stores/mossStore';
import { isColabMiniMaxModel } from '../textToImageApi';
import * as imageCache from '../imageCache';
import ControlPanel from '../../components/ControlPanel.vue';
import StyleManager from '../../components/StyleManager.vue';
import StylePicker from '../../components/StylePicker.vue';

const invokeMock = vi.fn();
const listenMock = vi.fn(async () => () => {});
const openDialogMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: () => listenMock(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
    open: (...args: unknown[]) => openDialogMock(...args),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function pngResponse() {
    return { base64: PNG_1PX, mimeType: 'image/png' };
}

function customHttpOk(text: string) {
    return {
        status: 200,
        statusText: 'OK',
        ok: true,
        contentType: 'application/json',
        bodyBase64: '',
        bodyText: text,
    };
}

function makeEntry(fileName: string, mimeType = 'image/png'): SampleFolderFileEntry {
    return {
        path: `C:\\samples\\${fileName}`,
        fileName,
        mimeType,
        sizeBytes: 1024,
    };
}

/** Fresh Pinia + DOM stubs shared by the component-level suites. */
function resetTestEnvironment() {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    localStorage.clear();
    vi.restoreAllMocks();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
    listenMock.mockClear();
    openDialogMock.mockReset();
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
}

async function mountControlPanel() {
    const wrapper = mount(ControlPanel, {
        global: {
            plugins: [PrimeVue],
            directives: { tooltip: Tooltip },
            stubs: { teleport: true },
        },
    });
    await flushPromises();
    return wrapper;
}

describe('Sample folder reference images', () => {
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
    });

    it('feeds one sample per item in round-robin mode', () => {
        const files = ['a.png', 'b.png', 'c.png'];
        expect(selectSampleFilesForBatchItem(files, 0, 1, 'round-robin')).toEqual(['a.png']);
        expect(selectSampleFilesForBatchItem(files, 1, 1, 'round-robin')).toEqual(['b.png']);
        expect(selectSampleFilesForBatchItem(files, 4, 1, 'round-robin')).toEqual(['b.png']);
        expect(selectSampleFilesForBatchItem(files, 2, 10, 'round-robin')).toEqual(['c.png']);
        expect(selectSampleFilesForBatchItem([], 0, 10, 'multi-ref')).toEqual([]);
        expect(selectSampleFilesForBatchItem(files, 0, 0, 'multi-ref')).toEqual([]);
    });

    it('packs up to the model cap and slides the window in multi-ref mode', () => {
        const files = ['a', 'b', 'c', 'd', 'e', 'f'];
        expect(selectSampleFilesForBatchItem(files, 0, 2, 'multi-ref')).toEqual(['a', 'b']);
        expect(selectSampleFilesForBatchItem(files, 1, 2, 'multi-ref')).toEqual(['c', 'd']);
        expect(selectSampleFilesForBatchItem(files, 3, 2, 'multi-ref')).toEqual(['a', 'b']);
        // Folder smaller than the cap: every file is used, window wraps to the start.
        expect(selectSampleFilesForBatchItem(['x', 'y'], 5, 10, 'multi-ref')).toEqual(['x', 'y']);
    });

    it('reports capability only for verified image-input models', () => {
        const modelsStore = useModelsStore();
        const pollStore = usePollinationsStore();

        expect(
            getModelSampleImageCapability({ provider: 'proxy', model: 'colab-minimax-h3-image' }, modelsStore)
        ).toEqual({
            supported: true,
            maxReferenceImages: 1,
            provider: 'proxy',
            modelId: 'colab-minimax-h3-image',
        });
        expect(
            getModelSampleImageCapability({ provider: 'proxy', model: 'colab-zimage-turbo' }, modelsStore)
        ).toMatchObject({ supported: false, maxReferenceImages: 0, provider: null });
        expect(
            getModelSampleImageCapability({ provider: 'freellm', model: 'flux' }, modelsStore)
        ).toMatchObject({ supported: false, provider: null });

        pollStore.modelId = 'black-forest-labs/flux.2-klein-4b';
        pollStore.customModelId = '';
        expect(
            getModelSampleImageCapability({ provider: 'pollinations', model: 'ignored' }, modelsStore, pollStore)
        ).toEqual({
            supported: true,
            maxReferenceImages: 10,
            provider: 'pollinations',
            modelId: 'black-forest-labs/flux.2-klein-4b',
        });

        pollStore.modelId = 'flux';
        expect(
            getModelSampleImageCapability({ provider: 'pollinations', model: 'flux' }, modelsStore, pollStore)
        ).toMatchObject({ supported: false, provider: null });

        pollStore.customModelId = 'some/unlisted-model';
        expect(pollStore.activeModelOption).toBeNull();
        expect(pollStore.supportsImageInput).toBe(false);
        expect(pollStore.maxReferenceImages).toBe(0);
    });

    it('limits reference support to the MiniMax H3 Colab bridge', () => {
        expect(isColabMiniMaxModel('colab-minimax-h3-image')).toBe(true);
        expect(
            isColabMiniMaxModel('custom-x', {
                url: 'http://127.0.0.1:2506/api/generate',
            } as any)
        ).toBe(true);
        expect(
            isColabMiniMaxModel('custom-x', {
                url: 'http://127.0.0.1:2504/api/generate',
            } as any)
        ).toBe(false);
        expect(
            isColabMiniMaxModel('custom-x', {
                url: 'http://127.0.0.1:2505/api/generate',
            } as any)
        ).toBe(false);
        expect(isColabMiniMaxModel('flux')).toBe(false);
        expect(isColabMiniMaxModel('zimage')).toBe(false);
    });

    it('merges live Pollinations capability into the default model list', async () => {
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'pollinations_list_models') {
                return [
                    { id: 'flux', name: 'flux', supportsImageInput: false, maxReferenceImages: null },
                    {
                        id: 'black-forest-labs/flux.2-klein-4b',
                        name: 'black-forest-labs/flux.2-klein-4b',
                        supportsImageInput: true,
                        maxReferenceImages: 12,
                    },
                    { id: 'brand/new-model', name: 'Brand New', supportsImageInput: true, maxReferenceImages: 2 },
                ];
            }
            return null;
        });

        const pollStore = usePollinationsStore();
        await pollStore.refreshModels();

        const flux = pollStore.availableModels.find((m) => m.id === 'flux');
        expect(flux?.name).toBe('Flux (Pollinations)');
        expect(flux?.supportsImageInput).toBe(false);

        const klein = pollStore.availableModels.find((m) => m.id === 'black-forest-labs/flux.2-klein-4b');
        expect(klein?.name).toBe('Flux 2 Klein 4B (SDXL Replacement)');
        expect(klein?.supportsImageInput).toBe(true);
        expect(klein?.maxReferenceImages).toBe(12);

        expect(pollStore.availableModels.some((m) => m.id === 'brand/new-model')).toBe(true);
        expect(pollStore.availableModels).toHaveLength(DEFAULT_POLLINATIONS_MODELS.length + 1);
    });

    it('loads a folder without base64, keeps it out of localStorage, and clears it', async () => {
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'list_sample_folder_images') {
                return [makeEntry('one.png'), makeEntry('two.webp', 'image/webp')];
            }
            return null;
        });

        const genStore = useGeneratorStore();
        await genStore.loadSampleFolder('  C:\\samples  ');

        expect(invokeMock).toHaveBeenCalledWith('list_sample_folder_images', {
            folderPath: 'C:\\samples',
            includeBase64: false,
        });
        expect(genStore.sampleFolderPath).toBe('C:\\samples');
        expect(genStore.sampleFolderFiles.map((f) => f.fileName)).toEqual(['one.png', 'two.webp']);
        expect(genStore.sampleFolderError).toBe('');
        expect(genStore.sampleFolderLoading).toBe(false);

        const persisted = localStorage.getItem('generator') || '';
        expect(persisted).not.toContain('samples');
        expect(persisted).not.toContain('one.png');

        genStore.setSampleFeedMode('multi-ref');
        expect(genStore.sampleFeedMode).toBe('multi-ref');

        genStore.clearSampleFolder();
        expect(genStore.sampleFolderPath).toBe('');
        expect(genStore.sampleFolderFiles).toEqual([]);
        expect(genStore.sampleFolderError).toBe('');
    });

    it('flags an empty folder and surfaces load errors', async () => {
        const genStore = useGeneratorStore();

        invokeMock.mockResolvedValueOnce([]);
        await genStore.loadSampleFolder('C:\\empty');
        expect(genStore.sampleFolderFiles).toEqual([]);
        expect(genStore.sampleFolderError).toContain('No supported images');

        invokeMock.mockRejectedValueOnce(new Error("Sample folder not found: 'C:\\missing'"));
        await genStore.loadSampleFolder('C:\\missing');
        expect(genStore.sampleFolderError).toContain('Sample folder not found');
        expect(genStore.sampleFolderFiles).toEqual([]);
    });

    it('sends reference_image_b64 to the MiniMax Colab bridge and records it in the snapshot', async () => {
        const referenceB64 = 'cmVmZXJlbmNlLWJ5dGVz';
        let capturedBody = '';

        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'list_sample_folder_images') {
                return [makeEntry('pose.png')];
            }
            if (cmd === 'read_local_file_base64') {
                expect(args.path).toBe('C:\\samples\\pose.png');
                return referenceB64;
            }
            if (cmd === 'custom_http_request') {
                capturedBody = args.request.body;
                return customHttpOk(JSON.stringify({ b64_json: PNG_1PX }));
            }
            return null;
        });

        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-minimax-1');

        const genStore = useGeneratorStore();
        await genStore.loadSampleFolder('C:\\samples');

        genStore.config.provider = 'proxy';
        genStore.config.model = 'colab-minimax-h3-image';
        genStore.config.prompt = 'same pose, red jacket';
        genStore.config.negative = '';
        genStore.config.artStyle = 'No Style';
        genStore.config.count = 1;

        await genStore.generate();

        const sent = JSON.parse(capturedBody);
        expect(sent.positive_prompt).toBe('same pose, red jacket');
        expect(sent.reference_image_b64).toBe(referenceB64);

        const image = genStore.selectedImage;
        expect(image?.status).toBe('completed');
        expect(image?.snapshot?.requested.sampleFolderPath).toBe('C:\\samples');
        expect(image?.snapshot?.requested.sampleFileNames).toEqual(['pose.png']);
        expect(JSON.stringify(image?.snapshot)).not.toContain(referenceB64);
    });

    it('keeps text-only Colab payloads free of reference_image_b64', async () => {
        let capturedBody = '';
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'custom_http_request') {
                capturedBody = args.request.body;
                return customHttpOk(JSON.stringify({ b64_json: PNG_1PX }));
            }
            return null;
        });

        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-minimax-2');

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = 'colab-minimax-h3-image';
        genStore.config.prompt = 'text only';
        genStore.config.negative = '';
        genStore.config.artStyle = 'No Style';
        genStore.config.count = 1;

        await genStore.generate();

        expect(capturedBody).not.toContain('reference_image_b64');
        expect(genStore.selectedImage?.snapshot?.requested.sampleFolderPath).toBeUndefined();
        expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'read_local_file_base64')).toBe(false);
    });

    it('forwards sample images as data URLs to Pollinations image edits', async () => {
        let capturedRequest: any = null;
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'pollinations_set_token') {
                return { configured: true, source: 'credential_manager', keyringAvailable: true };
            }
            if (cmd === 'list_sample_folder_images') {
                return [makeEntry('one.png'), makeEntry('two.jpg', 'image/jpeg')];
            }
            if (cmd === 'read_local_file_base64') {
                return args.path.endsWith('two.jpg') ? 'anBlZw==' : 'cG5n';
            }
            if (cmd === 'pollinations_generate') {
                capturedRequest = args.request;
                return pngResponse();
            }
            return { configured: true, source: 'credential_manager', keyringAvailable: true };
        });

        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-pollinations-ref');

        const pollStore = usePollinationsStore();
        await pollStore.saveToken('pk_test_key');
        pollStore.modelId = 'black-forest-labs/flux.2-klein-4b';
        pollStore.customModelId = '';

        const genStore = useGeneratorStore();
        await genStore.loadSampleFolder('C:\\samples');
        genStore.setSampleFeedMode('multi-ref');

        genStore.config.provider = 'pollinations';
        genStore.config.prompt = 'match this lighting';
        genStore.config.negative = '';
        genStore.config.artStyle = 'No Style';
        genStore.config.count = 1;

        await genStore.generate();

        expect(capturedRequest.referenceImages).toEqual([
            'data:image/png;base64,cG5n',
            'data:image/jpeg;base64,anBlZw==',
        ]);
        expect(capturedRequest.maxReferenceImages).toBe(10);

        const image = genStore.selectedImage;
        expect(image?.status).toBe('completed');
        expect(image?.snapshot?.requested.sampleFileNames).toEqual(['one.png', 'two.jpg']);
    });
});

describe('ControlPanel sample folder control', () => {
    beforeEach(() => {
        resetTestEnvironment();
    });

    afterEach(() => {
        delete (window as any).__TAURI_INTERNALS__;
    });

    async function loadFolder(files: SampleFolderFileEntry[], path = 'C:\\samples\\poses') {
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'list_sample_folder_images') return files;
            return { configured: false, source: 'none', keyringAvailable: true };
        });
        await useGeneratorStore().loadSampleFolder(path);
    }

    it('shows the control for the MiniMax H3 bridge with a 1 ref/img cap', async () => {
        const store = useGeneratorStore();
        store.config.provider = 'proxy';
        store.config.model = 'colab-minimax-h3-image';

        const wrapper = await mountControlPanel();
        const block = wrapper.get('[data-testid="sample-folder-control"]');
        expect(block.get('[data-testid="sample-folder-cap-badge"]').text()).toBe('1 ref/img');
        expect(block.get('[data-testid="sample-folder-summary"]').text()).toContain('Sample Folder (Optional)');
        expect(block.find('[data-testid="sample-folder-clear-btn"]').exists()).toBe(false);
        expect(block.find('[data-testid="sample-feed-mode"]').exists()).toBe(false);
    });

    it.each(['colab-zimage-turbo', 'colab-qwen-image-2-1', 'flux', 'zimage'])(
        'hides the control for proxy model %s',
        async (model) => {
            const store = useGeneratorStore();
            store.config.provider = 'proxy';
            store.config.model = model;

            const wrapper = await mountControlPanel();
            expect(wrapper.find('[data-testid="sample-folder-control"]').exists()).toBe(false);
        }
    );

    it('offers up to 10 refs and a feed-mode toggle for Pollinations Klein', async () => {
        const store = useGeneratorStore();
        const pollStore = usePollinationsStore();
        pollStore.modelId = 'black-forest-labs/flux.2-klein-4b';
        pollStore.customModelId = '';
        store.config.provider = 'pollinations';

        await loadFolder([makeEntry('one.png'), makeEntry('two.jpg', 'image/jpeg')]);
        const wrapper = await mountControlPanel();

        const block = wrapper.get('[data-testid="sample-folder-control"]');
        expect(block.get('[data-testid="sample-folder-cap-badge"]').text()).toBe('up to 10 refs');
        expect(block.get('[data-testid="sample-folder-summary"]').text()).toContain('poses');
        expect(block.get('[data-testid="sample-folder-count"]').text()).toBe('2 imgs');
        expect(block.get('[data-testid="sample-folder-feed-hint"]').text())
            .toContain('Feeds 1 sample per generated image (rotates 2 files)');

        const mode = block.get('[data-testid="sample-feed-mode"]');
        expect(mode.text()).toContain('Rotate (1/img)');
        expect(mode.text()).toContain('Pack (2/call)');

        await mode.findAll('button')[1].trigger('click');
        expect(store.sampleFeedMode).toBe('multi-ref');
        expect(block.get('[data-testid="sample-feed-mode"]').findAll('button')[1].classes())
            .toContain('active');
        expect(block.get('[data-testid="sample-folder-feed-hint"]').text())
            .toContain('Packs 2 sample refs per edit call (/v1/images/edits)');
    });

    it.each(['flux', 'tongyi-mai/z-image-turbo'])(
        'hides the control for Pollinations model %s',
        async (modelId) => {
            const store = useGeneratorStore();
            const pollStore = usePollinationsStore();
            pollStore.modelId = modelId;
            pollStore.customModelId = '';
            store.config.provider = 'pollinations';

            const wrapper = await mountControlPanel();
            expect(wrapper.find('[data-testid="sample-folder-control"]').exists()).toBe(false);
        }
    );

    it('hides the control for an unverified custom Pollinations model id', async () => {
        const store = useGeneratorStore();
        const pollStore = usePollinationsStore();
        pollStore.modelId = 'flux';
        pollStore.customModelId = 'my-unknown-model';
        store.config.provider = 'pollinations';

        const wrapper = await mountControlPanel();
        expect(pollStore.effectiveModelId).toBe('my-unknown-model');
        expect(wrapper.find('[data-testid="sample-folder-control"]').exists()).toBe(false);
    });

    it.each(['freellm', 'moss'] as const)('hides the control for the %s provider', async (provider) => {
        const store = useGeneratorStore();
        store.config.provider = provider;

        const wrapper = await mountControlPanel();
        expect(wrapper.find('[data-testid="sample-folder-control"]').exists()).toBe(false);
    });

    it('picks a folder through the dialog and clears it back to the empty state', async () => {
        const store = useGeneratorStore();
        store.config.provider = 'proxy';
        store.config.model = 'colab-minimax-h3-image';
        openDialogMock.mockResolvedValue('C:\\samples\\refs');
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'list_sample_folder_images') {
                return [makeEntry('one.png'), makeEntry('two.png')];
            }
            return { configured: false, source: 'none', keyringAvailable: true };
        });

        const wrapper = await mountControlPanel();
        await wrapper.get('[data-testid="sample-folder-pick-btn"]').trigger('click');
        await flushPromises();

        expect(openDialogMock).toHaveBeenCalledWith({
            directory: true,
            multiple: false,
            title: 'Select Sample Images Folder',
        });
        expect(store.sampleFolderPath).toBe('C:\\samples\\refs');

        const block = wrapper.get('[data-testid="sample-folder-control"]');
        expect(block.get('[data-testid="sample-folder-summary"]').text()).toContain('refs');
        expect(block.get('[data-testid="sample-folder-summary"]').attributes('title'))
            .toBe('C:\\samples\\refs');
        expect(block.get('[data-testid="sample-folder-count"]').text()).toBe('2 imgs');
        expect(block.find('[data-testid="sample-feed-mode"]').exists()).toBe(false);

        await block.get('[data-testid="sample-folder-clear-btn"]').trigger('click');
        await nextTick();

        expect(store.sampleFolderPath).toBe('');
        expect(store.sampleFolderFiles).toEqual([]);
        const cleared = wrapper.get('[data-testid="sample-folder-control"]');
        expect(cleared.get('[data-testid="sample-folder-summary"]').text())
            .toContain('Sample Folder (Optional)');
        expect(cleared.find('[data-testid="sample-folder-clear-btn"]').exists()).toBe(false);
    });

    it('reports a folder that holds no supported images', async () => {
        const store = useGeneratorStore();
        store.config.provider = 'proxy';
        store.config.model = 'colab-minimax-h3-image';

        await loadFolder([]);
        const wrapper = await mountControlPanel();

        expect(wrapper.get('[data-testid="sample-folder-error"]').text())
            .toContain('No supported images (.png, .jpg, .jpeg, .webp) found in folder.');
    });
});

describe('Art style selection', () => {
    beforeEach(() => {
        resetTestEnvironment();
    });

    afterEach(() => {
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('selects a built-in style from StyleManager and closes the dialog', async () => {
        const store = useGeneratorStore();
        store.config.artStyle = 'No Style';

        const wrapper = mount(StyleManager, {
            props: { visible: true },
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { teleport: true },
            },
        });
        await flushPromises();

        const cards = wrapper.findAll('[data-testid="style-manager-card"]');
        expect(cards.length).toBeGreaterThan(1);
        const cinematic = cards.find((card) => card.text() === 'Cinematic');
        expect(cinematic).toBeTruthy();

        await cinematic!.trigger('click');
        await nextTick();

        expect(store.config.artStyle).toBe('Cinematic');
        expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
        // The chosen card carries the active state and the check badge.
        const active = wrapper.findAll('[data-testid="style-manager-card"]')
            .find((card) => card.text() === 'Cinematic')!;
        expect(active.classes()).toContain('active');
        expect(active.find('.active-check-badge').exists()).toBe(true);
    });

    it('emits the chosen style from StylePicker', async () => {
        const wrapper = mount(StylePicker, {
            props: { modelValue: 'No Style' },
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        const items = wrapper.findAll('[data-testid="style-picker-item"]');
        expect(items.length).toBeGreaterThan(1);
        const cinematic = items.find((item) => item.text() === 'Cinematic');
        expect(cinematic).toBeTruthy();

        await cinematic!.trigger('click');

        expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['Cinematic']);
        expect(wrapper.emitted('select')?.[0]).toEqual(['Cinematic']);
    });

    it.each(['proxy', 'pollinations', 'freellm', 'moss'] as const)(
        'keeps the art style trigger for the %s provider',
        async (provider) => {
            const store = useGeneratorStore();
            store.config.provider = provider;
            store.config.artStyle = 'Cinematic';

            const wrapper = await mountControlPanel();
            const trigger = wrapper.get('button.style-trigger-btn');
            expect(trigger.text()).toContain('Cinematic');
        }
    );

    it('applies the selected art style to the HF Spaces payload and snapshot', async () => {
        let captured: any = null;
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'moss_generate') {
                captured = args.request;
                return {
                    images: [{ base64: btoa('WEBPBYTES'), mimeType: 'image/webp', seed: 998877 }],
                    elapsedSeconds: 9,
                    cancelled: false,
                    reachedServer: true,
                };
            }
            return { configured: true, source: 'credential_manager', keyringAvailable: true };
        });
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:moss-art-style');

        const moss = useMossStore();
        await moss.refreshTokenStatus();
        moss.setMode('fast_6step');
        moss.setDimensions(1024, 1024);
        moss.setSeed(-1);
        moss.setBatch(1);

        const store = useGeneratorStore();
        store.config.provider = 'moss';
        store.config.prompt = 'portrait of a woman';
        store.config.negative = 'blurry';
        store.config.artStyle = 'Cinematic';

        await store.generate();

        expect(captured).not.toBeNull();
        expect(captured.prompt).toContain('portrait of a woman, cinematic shot, dynamic lighting');
        expect(captured.negative).toContain('blurry, bad lighting');

        const image = store.selectedImage;
        expect(image?.status).toBe('completed');
        expect(image?.snapshot?.requested.artStyle).toBe('Cinematic');
        expect(image?.snapshot?.requested.prompt).toBe('portrait of a woman');
        expect(image?.snapshot?.resolved.prompt).toBe(captured.prompt);
        expect(store.selectedGroup?.config.artStyle).toBe('Cinematic');
    });
});
