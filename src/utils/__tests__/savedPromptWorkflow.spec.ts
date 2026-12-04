import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { nextTick } from 'vue';
import { useGeneratorStore } from '../../stores/generatorStore';
import { useStylesStore } from '../../stores/stylesStore';
import { COLAB_MOSS_MODEL_ID } from '../../stores/modelsStore';
import { buildInspectionRecord } from '../generationSnapshot';
import SavedPromptDock from '../../components/SavedPromptDock.vue';
import BrowseImagesView from '../../components/BrowseImagesView.vue';
import * as api from '../textToImageApi';
import * as imageCache from '../imageCache';
import * as translate from '../translate';

const confirmRequireMock = vi.fn();
const toastAddMock = vi.fn();

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({
        require: confirmRequireMock,
    }),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({
        add: toastAddMock,
    }),
}));

describe('Phase 1: Saved-prompt workflow and immutable snapshots', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        localStorage.clear();
        vi.restoreAllMocks();
        confirmRequireMock.mockReset();
        toastAddMock.mockReset();
        vi.stubGlobal('URL', {
            createObjectURL: vi.fn((_blob: Blob) => `blob:mock-${Math.random()}`),
            revokeObjectURL: vi.fn(),
        });
    });

    it('keeps current draft untouched when loading legacy history and browsing groups', async () => {
        const store = useGeneratorStore();
        store.config.prompt = 'my active unsaved draft';
        store.config.seed = 999;
        store.config.useSeed = true;

        store.promptGroups.push({
            id: 'legacy-group-1',
            config: {
                prompt: 'old saved prompt',
                negative: 'bad hands',
                artStyle: 'Cinematic',
                model: 'zimage',
                guidanceScale: 7,
                width: 1024,
                height: 1024,
                language: 'en',
            } as any,
            images: [
                {
                    id: 'legacy-img-1',
                    seed: 4242,
                    path: 'blob:stale',
                    createdAt: new Date('2026-01-01T00:00:00Z'),
                    status: 'completed',
                    likes: 1,
                },
                {
                    id: 'legacy-img-missing',
                    seed: 4243,
                    path: 'blob:stale-2',
                    createdAt: new Date('2026-01-01T00:01:00Z'),
                    status: 'completed',
                    likes: 0,
                },
            ],
            createdAt: new Date('2026-01-01T00:00:00Z'),
        });

        vi.spyOn(imageCache, 'loadFromCache').mockImplementation(async (id) =>
            id === 'legacy-img-1' ? 'blob:rehydrated-1' : null
        );

        await store.loadHistoryImages();

        expect(store.selectedGroup?.id).toBe('legacy-group-1');
        expect(store.selectedImage?.id).toBe('legacy-img-1');
        expect(store.promptGroups[0].images[1].status).toBe('failed');
        // Draft stays untouched!
        expect(store.config.prompt).toBe('my active unsaved draft');
        expect(store.config.seed).toBe(999);
        expect(store.config.useSeed).toBe(true);

        const rec = buildInspectionRecord(store.selectedGroup, store.selectedImage);
        expect(rec?.sourceKind).toBe('legacy');
        expect(rec?.displayPrompt).toBe('old saved prompt');
        expect(rec?.negativePrompt).toBe('bad hands');
    });

    it('freezes requested and resolved prompt snapshots at generate() start even if draft changes mid-flight', async () => {
        const store = useGeneratorStore();
        const stylesStore = useStylesStore();
        stylesStore.addCustomStyle({
            name: 'Custom Neon',
            promptTemplate: '{prompt}, neon glow, {negative}',
            negativeTemplate: '{negative}, dull',
        });

        store.config.prompt = 'một cô gái';
        store.config.negative = 'mờ';
        store.config.artStyle = 'Custom Neon';
        store.config.language = 'vi';
        store.config.count = 1;
        store.config.seed = 12345;
        store.config.useSeed = true;

        vi.spyOn(translate, 'translateToEnglish').mockImplementation(async (text) =>
            text === 'một cô gái' ? 'a girl' : 'blurry'
        );
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);

        let resolveGen!: (blob: Blob) => void;
        const genSpy = vi.spyOn(api, 'generateImage').mockImplementation(
            () =>
                new Promise<Blob>((resolve) => {
                    resolveGen = resolve;
                })
        );

        const genPromise = store.generate();
        await flushPromises();

        // User edits draft while request is still in-flight
        store.config.prompt = 'completely different draft while running';
        store.config.artStyle = 'No Style';
        store.config.language = 'en';

        resolveGen(new Blob(['png'], { type: 'image/png' }));
        await genPromise;

        expect(genSpy).toHaveBeenCalledTimes(1);
        const [calledCfg, calledOpts] = genSpy.mock.calls[0];
        expect(calledCfg.prompt).toBe('a girl');
        expect(calledOpts?.preResolved?.prompt).toBe('a girl, neon glow, blurry');

        const group = store.promptGroups[0];
        expect(group.config.prompt).toBe('một cô gái');
        expect(group.config.artStyle).toBe('Custom Neon');

        const img = group.images[0];
        expect(img.status).toBe('completed');
        expect(img.snapshot?.requested.prompt).toBe('một cô gái');
        expect(img.snapshot?.resolved.prompt).toBe('a girl, neon glow, blurry');
        expect(img.snapshot?.resolved.translatedFromLanguage).toBe('vi');
    });

    it('captures distinct resolved prompts in batches for randomized styles and records failures properly', async () => {
        const store = useGeneratorStore();
        store.config.prompt = 'street cat';
        store.config.artStyle = 'Professional Photo';
        store.config.language = 'en';
        store.config.count = 2;
        store.config.useSeed = false;

        const randSpy = vi.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.9).mockReturnValue(0.2);
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);

        let callCount = 0;
        const genSpy = vi.spyOn(api, 'generateImage').mockImplementation(async () => {
            callCount += 1;
            if (callCount === 2) {
                throw new Error('Upstream 502');
            }
            return new Blob(['ok'], { type: 'image/png' });
        });

        await store.generate();
        randSpy.mockRestore();

        expect(genSpy).toHaveBeenCalledTimes(2);
        const imgs = store.promptGroups[0].images;
        expect(imgs).toHaveLength(2);
        const completed = imgs.find((i) => i.status === 'completed');
        const failed = imgs.find((i) => i.status === 'failed');
        expect(completed).toBeDefined();
        expect(failed?.errorMessage).toBe('Upstream 502');
    });

    it('renders SavedPromptDock with Unicode, confirms Use as draft and Restore, and guards stale selections', async () => {
        const store = useGeneratorStore();
        store.config.prompt = 'current editable draft';

        const unicodePrompt = 'A glowing lantern🏮\n日本語テスト\nTiếng Việt có dấu';
        store.promptGroups = [
            {
                id: 'g-unicode',
                config: {
                    provider: 'proxy',
                    prompt: unicodePrompt,
                    negative: 'lowres',
                    artStyle: 'Cinematic',
                    model: 'zimage',
                    guidanceScale: 9,
                    width: 768,
                    height: 1024,
                    language: 'en',
                },
                images: [
                    {
                        id: 'img-a',
                        seed: 777,
                        seedSource: 'client',
                        path: 'blob:a',
                        createdAt: new Date(),
                        status: 'completed',
                        likes: 0,
                        snapshot: {
                            version: 1,
                            provider: 'proxy',
                            modelId: 'zimage',
                            modelName: 'Z-Image Turbo',
                            endpointLabel: 'manh9011.workers.dev',
                            requested: {
                                prompt: unicodePrompt,
                                negative: 'lowres',
                                artStyle: 'Cinematic',
                                language: 'en',
                                guidanceScale: 9,
                                width: 768,
                                height: 1024,
                                useSeed: true,
                                requestedSeed: 777,
                                count: 1,
                            },
                            resolved: {
                                prompt: `${unicodePrompt}, cinematic shot`,
                                negative: 'lowres',
                                effectiveGuidanceScale: 9,
                            },
                            capturedAt: '2026-11-29T12:00:00.000Z',
                        },
                    },
                    {
                        id: 'img-b',
                        seed: 888,
                        seedSource: 'client',
                        path: 'blob:b',
                        createdAt: new Date(),
                        status: 'completed',
                        likes: 0,
                        snapshot: {
                            version: 1,
                            provider: 'proxy',
                            modelId: 'flux',
                            modelName: 'Flux Schnell',
                            endpointLabel: 'manh9011.workers.dev',
                            requested: {
                                prompt: 'second image prompt',
                                negative: '',
                                artStyle: 'No Style',
                                language: 'en',
                                guidanceScale: 7,
                                width: 1024,
                                height: 1024,
                                useSeed: false,
                                requestedSeed: -1,
                                count: 1,
                            },
                            resolved: {
                                prompt: 'second image prompt',
                                negative: '',
                                effectiveGuidanceScale: 7,
                            },
                            capturedAt: '2026-11-29T12:05:00.000Z',
                        },
                    },
                ],
                createdAt: new Date(),
            },
        ];

        store.selectGroup(store.promptGroups[0]);

        const writeTextMock = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: writeTextMock },
            configurable: true,
        });

        const wrapper = mount(SavedPromptDock, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        expect(wrapper.get('[data-testid="saved-prompt-text"]').text()).toContain('Tiếng Việt có dấu');

        // Rapid switch A -> B -> A must settle on A
        store.selectImage(store.promptGroups[0].images[1]);
        await nextTick();
        store.selectImage(store.promptGroups[0].images[0]);
        await flushPromises();
        expect(wrapper.get('[data-testid="saved-prompt-text"]').text()).toContain('日本語テスト');

        // Copy prompt without mutating draft
        await wrapper.get('[data-testid="copy-saved-prompt"]').trigger('click');
        expect(writeTextMock).toHaveBeenCalledWith(unicodePrompt);
        expect(store.config.prompt).toBe('current editable draft');

        // Use as draft asks confirmation and updates only prompt
        const genSpy = vi.spyOn(store, 'generate');
        await wrapper.get('[data-testid="use-as-draft"]').trigger('click');
        expect(confirmRequireMock).toHaveBeenCalledTimes(1);
        confirmRequireMock.mock.calls[0][0].accept();
        expect(store.config.prompt).toBe(unicodePrompt);
        expect(store.config.width).toBe(1024); // settings unchanged by prompt-only restore
        expect(genSpy).not.toHaveBeenCalled();

        // Details + Restore all settings
        await wrapper.get('[data-testid="toggle-details"]').trigger('click');
        expect(wrapper.get('[data-testid="dock-details"]').text()).toContain('Z-Image Turbo');
        await wrapper.get('[data-testid="restore-all-settings"]').trigger('click');
        expect(confirmRequireMock).toHaveBeenCalledTimes(2);
        confirmRequireMock.mock.calls[1][0].accept();
        expect(store.config.width).toBe(768);
        expect(store.config.height).toBe(1024);
        expect(store.config.seed).toBe(777);
        expect(store.config.useSeed).toBe(true);
        expect(genSpy).not.toHaveBeenCalled();
    });

    it('shows import provenance and seed source for imported images while legacy images render unchanged', async () => {
        const store = useGeneratorStore();
        const group = store.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'imported prompt',
            negative: '',
            artStyle: 'No Style',
            model: COLAB_MOSS_MODEL_ID,
            guidanceScale: 3,
            width: 1024,
            height: 1024,
            language: 'en',
        });

        const makeImage = (id: string, seed: number, provenance: 'embedded' | 'user_confirmed' | 'unknown') => ({
            id,
            seed,
            seedSource: provenance,
            path: `blob:${id}`,
            createdAt: new Date(),
            status: 'completed' as const,
            likes: 0,
            snapshot: {
                version: 1 as const,
                provider: 'proxy' as const,
                modelId: COLAB_MOSS_MODEL_ID,
                modelName: 'Colab MOSS-Image',
                endpointLabel: 'Colab Notebook (Browser)',
                provenance,
                requested: {
                    prompt: 'imported prompt',
                    negative: '',
                    language: 'en',
                    guidanceScale: 3,
                    width: 1024,
                    height: 1024,
                    useSeed: seed >= 0,
                    requestedSeed: seed,
                    count: 1,
                },
                resolved: {
                    prompt: 'imported prompt',
                    negative: '',
                    effectiveGuidanceScale: 3,
                },
                capturedAt: '2026-12-04T10:00:00.000Z',
            },
        });

        store.addImageToGroup(group.id, makeImage('import-embedded', 777, 'embedded'));
        store.addImageToGroup(group.id, makeImage('import-confirmed', 888, 'user_confirmed'));
        store.addImageToGroup(group.id, makeImage('import-unknown', -1, 'unknown'));
        store.addImageToGroup(group.id, {
            id: 'legacy-image',
            seed: 42,
            path: 'blob:legacy',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });
        store.selectGroup(group);

        const wrapper = mount(SavedPromptDock, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip } },
        });
        await flushPromises();
        await wrapper.get('[data-testid="toggle-details"]').trigger('click');

        const expectations: Array<[string, string, string]> = [
            ['import-embedded', 'Imported: values read from the file', 'read from the file'],
            ['import-confirmed', 'Imported: values you confirmed', 'you confirmed'],
            ['import-unknown', 'Imported: values unknown', 'unknown'],
        ];
        for (const [id, provenance, source] of expectations) {
            store.selectImage(group.images.find((image) => image.id === id)!);
            await nextTick();
            await flushPromises();
            expect(wrapper.get('[data-testid="dock-import-provenance"]').text()).toBe(provenance);
            expect(wrapper.get('[data-testid="dock-details"]').text()).toContain(`(${source})`);
        }

        // An older image with no provenance keeps its previous rendering.
        store.selectImage(group.images.find((image) => image.id === 'legacy-image')!);
        await nextTick();
        await flushPromises();
        expect(wrapper.find('[data-testid="dock-import-provenance"]').exists()).toBe(false);
        expect(wrapper.get('[data-testid="dock-details"]').text()).toContain('(unverified)');
        expect(wrapper.get('[data-testid="dock-details"]').text()).not.toContain('Imported:');
    });

    it('shows import provenance in the Library inspector for imported images', async () => {
        const store = useGeneratorStore();
        const group = store.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'library imported prompt',
            negative: '',
            artStyle: 'No Style',
            model: COLAB_MOSS_MODEL_ID,
            guidanceScale: 3,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        store.addImageToGroup(group.id, {
            id: 'library-import',
            seed: 777,
            seedSource: 'embedded',
            path: 'blob:library-import',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
            snapshot: {
                version: 1 as const,
                provider: 'proxy' as const,
                modelId: COLAB_MOSS_MODEL_ID,
                modelName: 'Colab MOSS-Image',
                endpointLabel: 'Colab Notebook (Browser)',
                provenance: 'embedded' as const,
                requested: {
                    prompt: 'library imported prompt',
                    negative: '',
                    language: 'en',
                    guidanceScale: 3,
                    width: 1024,
                    height: 1024,
                    useSeed: true,
                    requestedSeed: 777,
                    count: 1,
                },
                resolved: {
                    prompt: 'library imported prompt',
                    negative: '',
                    effectiveGuidanceScale: 3,
                },
                capturedAt: '2026-12-04T10:00:00.000Z',
            },
        });
        store.selectGroup(group);

        const wrapper = mount(BrowseImagesView, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        expect(wrapper.get('[data-testid="browse-import-provenance"]').text()).toBe(
            'Imported: values read from the file'
        );
        expect(wrapper.text()).toContain('(read from the file)');
    });
});
