import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import { models as builtInModels } from '../../constants/models';
import { usePollinationsStore } from '../../stores/pollinationsStore';
import { useMossStore, mapGenericGradioArgs } from '../../stores/mossStore';
import {
    useModelsStore,
    isColabLocalUrl,
    getColabOrigin,
    getColabScriptForUrl,
    getColabPortForUrl,
    COLAB_PEPPER0_MODEL_ID,
} from '../../stores/modelsStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import { buildMetadataEntriesFromSnapshot, entriesToInspectedRecord } from '../pngMetadata';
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

describe('Options A, B, C & built-in/custom error diagnostics', () => {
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

    it('shows concrete errorMessage and Colab hint in ImagePreview on failed images', () => {
        const genStore = useGeneratorStore();
        const modelsStore = useModelsStore();
        const group = genStore.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'test portrait',
            negative: '',
            artStyle: 'No Style',
            model: COLAB_PEPPER0_MODEL_ID,
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        const img = {
            id: 'failed-colab-1',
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
        expect(modelsStore.getCustomModelById(COLAB_PEPPER0_MODEL_ID)?.url).toContain(':2504');

        const wrapper = mount(ImagePreview, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });

        expect(wrapper.text()).toContain('tcp connect error 127.0.0.1:2504');
        expect(wrapper.text()).toContain('ColabImageAPI');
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

    it('executes CustomModel batches sequentially and parses Pepper0 Colab local script on :2504', async () => {
        expect(isColabLocalUrl('http://127.0.0.1:2504/api/generate')).toBe(true);
        expect(isColabLocalUrl('http://localhost:2504/api/generate')).toBe(true);
        expect(isColabLocalUrl('http://127.0.0.1:2505/api/generate')).toBe(false);
        expect(getColabOrigin('http://127.0.0.1:2504/api/generate')).toBe('http://127.0.0.1:2504');
        expect(getColabScriptForUrl('http://127.0.0.1:2504/api/generate')).toBe('run_pepper0_colab_api.bat');
        expect(getColabPortForUrl('http://127.0.0.1:2504/api/generate')).toBe(2504);
        expect(getColabScriptForUrl('http://127.0.0.1:2505/api/generate')).toBeNull();
        expect(getColabScriptForUrl('http://127.0.0.1:2506/api/generate')).toBeNull();

        const modelsStore = useModelsStore();
        invokeMock.mockResolvedValueOnce({ ok: true, status: 200, bodyText: '{"status":"ok"}' });
        const health = await modelsStore.checkColabHealth('http://127.0.0.1:2504/api/generate');
        expect(health.ok).toBe(true);
        expect(modelsStore.colabHealth['http://127.0.0.1:2504']).toBe('online');

        // Verify sequential execution for CustomModel count = 2 (no concurrent overlap)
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

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        genStore.config.prompt = 'hi';
        genStore.config.count = 2;
        await genStore.generate();

        expect(maxConcurrent).toBe(1);
    });

    it('substitutes {steps}, {lora_strength}, and {auto_trigger} as unquoted JSON literals and records them in snapshot and PNG metadata', async () => {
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
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-pepper0-params');

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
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
            positive_prompt: 'anime knight',
            negative_prompt: 'blurry',
            width: 832,
            height: 1216,
            steps: 28,
            cfg: 5.5,
            seed: 42,
            lora_strength: 0.85,
            auto_trigger: false,
            response_format: 'b64_json',
        });

        const img = genStore.selectedImage;
        expect(img?.status).toBe('completed');
        expect(img?.snapshot?.requested.steps).toBe(28);
        expect(img?.snapshot?.resolved.effectiveSteps).toBe(28);
        expect(img?.snapshot?.requested.loraStrength).toBe(0.85);
        expect(img?.snapshot?.requested.autoTrigger).toBe(false);

        const metaEntries = buildMetadataEntriesFromSnapshot(img?.snapshot, img ?? null);
        const inspected = entriesToInspectedRecord(metaEntries);
        expect(inspected?.steps).toBe(28);
        expect(inspected?.loraStrength).toBe(0.85);
        expect(inspected?.autoTrigger).toBe(false);
    });

    it('performs lazy-to-eager weight preload fallback once when :2504 fails with a bootstrap error', async () => {
        const modelsStore = useModelsStore();
        const preloadSpy = vi.spyOn(modelsStore, 'preloadColabWeights').mockResolvedValue({
            ok: true,
            detail: 'preloaded',
        });

        let attempt = 0;
        vi.spyOn(api, 'generateImage').mockImplementation(async () => {
            attempt += 1;
            if (attempt === 1) {
                throw Object.assign(new Error('503: Pipeline weights not loaded; run bootstrap'), { httpStatus: 503 });
            }
            return new Blob(['ok'], { type: 'image/png' });
        });
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-fallback-ok');

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        genStore.config.prompt = 'lazy fallback test';
        genStore.config.artStyle = 'No Style';
        genStore.config.count = 1;

        await genStore.generate();

        expect(preloadSpy).toHaveBeenCalledTimes(1);
        expect(attempt).toBe(2);
        expect(genStore.selectedImage?.status).toBe('completed');
    });

    it('migrates legacy Colab model selection in loadHistoryImages() while preserving prompts and history', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = 'colab-qwen-image-2-1';
        genStore.config.prompt = 'keep my draft prompt';
        genStore.config.negative = 'keep my negative';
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

        expect(genStore.config.model).toBe(COLAB_PEPPER0_MODEL_ID);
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
