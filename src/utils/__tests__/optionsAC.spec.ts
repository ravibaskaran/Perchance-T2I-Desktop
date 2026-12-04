import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import { models as builtInModels } from '../../constants/models';
import { usePollinationsStore } from '../../stores/pollinationsStore';
import { useMossStore, mapGenericGradioArgs } from '../../stores/mossStore';
import { useModelsStore, COLAB_MOSS_MODEL_ID } from '../../stores/modelsStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import * as api from '../textToImageApi';
import * as imageCache from '../imageCache';
import ImagePreview from '../../components/ImagePreview.vue';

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

describe('Options A, B, C and custom endpoint diagnostics', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        listenMock.mockClear();
        (window as any).__TAURI_INTERNALS__ = {};
    });

    it('excludes retired turbo and marks flux as SFW-only in built-in models', () => {
        const turbo = builtInModels.find((m) => m.id === 'turbo');
        const flux = builtInModels.find((m) => m.id === 'flux');
        const zimage = builtInModels.find((m) => m.id === 'zimage');

        expect(turbo).toBeUndefined();
        expect(flux?.sfwOnly).toBe(true);
        expect(zimage?.deprecated).toBeFalsy();
        expect(zimage?.sfwOnly).toBeFalsy();
    });

    it('shows the concrete error and a neutral custom endpoint hint in ImagePreview', () => {
        const genStore = useGeneratorStore();
        useModelsStore().addCustomModel({
            id: 'custom-local-rest',
            name: 'Local Custom Endpoint',
            url: 'http://127.0.0.1:2504',
            method: 'POST',
            headers: '',
            payload: '',
            responseType: 'json',
            imageField: '',
            errorField: '',
            enabled: true,
        });
        const group = genStore.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'test portrait',
            negative: '',
            artStyle: 'No Style',
            model: 'custom-local-rest',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        const img = {
            id: 'failed-custom-endpoint-1',
            seed: 42,
            path: '',
            createdAt: new Date(),
            status: 'failed' as const,
            errorMessage: 'HTTP Request Failed (custom_http_request): tcp connect error 127.0.0.1:2504',
            likes: 0,
        };
        genStore.addImageToGroup(group.id, img);
        genStore.selectedGroup = group;
        genStore.selectedImage = img;

        const wrapper = mount(ImagePreview, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });

        expect(wrapper.text()).toContain('tcp connect error 127.0.0.1:2504');
        expect(wrapper.text()).toContain('configured custom endpoint did not respond');
        expect(wrapper.text()).toContain('Endpoints and Colab Notebooks');
        expect(wrapper.text()).not.toContain('ColabImageAPI');
        expect(wrapper.text()).not.toContain('Start it in Manage');
    });

    it('isolates Pollinations key from localStorage and forwards safe=false & flux.2-klein-4b', async () => {
        const secretKey = 'pk_live_test_secret_do_not_persist_999';
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'pollinations_set_token') {
                return { configured: true, source: 'credential_manager', keyringAvailable: true };
            }
            if (cmd === 'pollinations_generate') {
                expect(args.request.model).toBe('black-forest-labs/flux.2-klein-4b');
                expect(args.request.safe).toBe(false);
                expect(args.request.negativePrompt).toBe('blurry');
                return {
                    // 1x1 transparent PNG base64
                    base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
                    mimeType: 'image/png',
                };
            }
            return { configured: true, source: 'credential_manager', keyringAvailable: true };
        });

        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-pollinations-1');

        const pollStore = usePollinationsStore();
        await pollStore.saveToken(secretKey);
        pollStore.modelId = 'black-forest-labs/flux.2-klein-4b';
        pollStore.safeMode = false;

        // Verify zero token leakage into localStorage
        const persistedRaw = JSON.stringify(localStorage);
        expect(persistedRaw).not.toContain(secretKey);
        expect(persistedRaw).not.toContain('pk_live_test');

        const genStore = useGeneratorStore();
        genStore.config.provider = 'pollinations';
        genStore.config.prompt = 'cyberpunk neon street';
        genStore.config.negative = 'blurry';
        genStore.config.artStyle = 'No Style';
        genStore.config.count = 1;
        await genStore.generate();

        expect(genStore.selectedImage?.status).toBe('completed');
        expect(genStore.selectedImage?.snapshot?.provider).toBe('pollinations');
        expect(genStore.selectedImage?.snapshot?.modelId).toBe('black-forest-labs/flux.2-klein-4b');
    });

    it('maps generic HF Gradio Space parameters and adds profiles in mossStore', () => {
        const mapped = mapGenericGradioArgs(
            [
                { name: 'num_inference_steps', label: 'Steps', paramType: 'number', defaultValue: 4 },
                { name: 'prompt', label: 'Prompt', paramType: 'string', defaultValue: '' },
                { name: 'negative_prompt', label: 'Negative', paramType: 'string', defaultValue: '' },
                { name: 'randomize_seed', label: 'Randomize', paramType: 'boolean', defaultValue: true },
                { name: 'seed', label: 'Seed', paramType: 'number', defaultValue: 0 },
                { name: 'width', label: 'Width', paramType: 'number', defaultValue: 1024 },
                { name: 'height', label: 'Height', paramType: 'number', defaultValue: 1024 },
                { name: 'guidance_scale', label: 'CFG', paramType: 'number', defaultValue: 3.5 },
            ],
            {
                prompt: 'editorial portrait',
                negative: 'low quality',
                seed: 777,
                width: 832,
                height: 1216,
                guidance: 4.5,
                steps: 24,
            }
        );

        expect(mapped).toEqual([24, 'editorial portrait', 'low quality', false, 777, 832, 1216, 4.5]);

        const mossStore = useMossStore();
        mossStore.ensureProfilesInitialized();
        const created = mossStore.addSpaceProfile({
            name: 'My Flux Dev Space',
            baseUrl: 'https://ravi-flux-test.hf.space',
            kind: 'gradio_generic',
            apiName: 'infer',
        });
        expect(mossStore.activeProfile.id).toBe(created.id);
        expect(mossStore.isGenericProfile).toBe(true);
        expect(mossStore.endpointHost).toBe('ravi-flux-test.hf.space');
    });

    it('executes custom endpoint batches sequentially', async () => {
        let activeCalls = 0;
        let maxConcurrent = 0;
        vi.spyOn(api, 'generateImage').mockImplementation(async () => {
            activeCalls += 1;
            maxConcurrent = Math.max(maxConcurrent, activeCalls);
            await new Promise((r) => setTimeout(r, 10));
            activeCalls -= 1;
            return new Blob(['ok'], { type: 'image/png' });
        });
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-seq');

        const modelsStore = useModelsStore();
        const custom = modelsStore.addCustomModel({
            name: 'Sequential REST endpoint',
            url: 'http://127.0.0.1:8188/generate',
            method: 'POST',
            headers: '',
            payload: '{"prompt":"{prompt}"}',
            responseType: 'json',
            imageField: 'b64_json',
            errorField: 'detail',
            enabled: true,
        });

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = custom.id;
        genStore.config.prompt = 'hi';
        genStore.config.artStyle = 'No Style';
        genStore.config.count = 2;
        await genStore.generate();

        expect(maxConcurrent).toBe(1);
        expect(genStore.selectedGroup?.images).toHaveLength(2);
    });

    it('never performs an HTTP call for a notebook model on generate', async () => {
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'manual notebook prompt';
        genStore.config.count = 1;
        invokeMock.mockClear();

        const result = await genStore.generate();

        expect(result).toEqual({ handoffPrepared: true });
        expect(genStore.promptGroups).toHaveLength(0);
        expect(genStore.lastColabHandoff?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(invokeMock).not.toHaveBeenCalledWith('custom_http_request', expect.anything());
    });

    it('migrates legacy Colab model selection to MOSS while preserving prompts and history', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = 'colab-qwen-image-2-1';
        genStore.config.prompt = 'keep my draft prompt';
        genStore.config.negative = 'keep my negative';
        genStore.config.language = 'en';
        delete (genStore.config as any).steps;
        delete (genStore.config as any).loraStrength;
        delete (genStore.config as any).autoTrigger;

        genStore.promptGroups.push({
            id: 'legacy-colab-grp',
            createdAt: new Date(),
            config: {
                provider: 'proxy',
                prompt: 'historical prompt',
                negative: '',
                artStyle: 'No Style',
                model: 'colab-minimax-h3-image',
                guidanceScale: 7,
                width: 1024,
                height: 1024,
                language: 'en',
            },
            images: [
                {
                    id: 'hist-img-1',
                    seed: 123,
                    path: '',
                    createdAt: new Date(),
                    status: 'completed',
                    likes: 0,
                },
            ],
        });
        vi.spyOn(imageCache, 'loadFromCache').mockResolvedValue('blob:cached-legacy-img');

        await genStore.loadHistoryImages();

        expect(genStore.config.model).toBe(COLAB_MOSS_MODEL_ID);
        expect(genStore.config.prompt).toBe('keep my draft prompt');
        expect(genStore.config.negative).toBe('keep my negative');
        expect(genStore.config.steps).toBe(30);
        expect(genStore.config.loraStrength).toBe(0.7);
        expect(genStore.config.autoTrigger).toBe(true);
        // Historical group keeps its legacy model ID and cached image
        expect(genStore.promptGroups[0].config.model).toBe('colab-minimax-h3-image');
        expect(genStore.promptGroups[0].images[0].path).toBe('blob:cached-legacy-img');
    });
});
