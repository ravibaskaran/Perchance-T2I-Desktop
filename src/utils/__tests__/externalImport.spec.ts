import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { localStoragePlugin } from '../persistencePlugin';
import {
    COLAB_MOSS_MODEL_ID,
    COLAB_PEPPER0_MODEL_ID,
    useModelsStore,
} from '../../stores/modelsStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import { buildColabNotebookHandoff } from '../colabRegistry';
import { MOSS_MODEL_ID } from '../mossLogic';
import { buildInspectionRecord, type GenerationSnapshot } from '../generationSnapshot';
import { insertPngTextChunks } from '../pngMetadata';
import * as translate from '../translate';
import * as imageCache from '../imageCache';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

function makeMinimalPng(): Uint8Array {
    const b64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

function pngWithText(entries: [string, string][]): string {
    return bytesToBase64(insertPngTextChunks(makeMinimalPng(), entries));
}

function setup() {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    return {
        models: useModelsStore(),
        generator: useGeneratorStore(),
    };
}

const SAVED: Blob[] = [];

describe('provenance-correct external image import', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        SAVED.length = 0;
        vi.spyOn(imageCache, 'saveToCache').mockImplementation(async (_id: string, blob: Blob) => {
            SAVED.push(blob);
        });
        if (typeof URL.createObjectURL !== 'function') {
            (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(() => 'blob:test');
        }
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    });

    it('reads seed, steps, cfg, sampler, scheduler and size from a ComfyUI prompt graph', async () => {
        const graph = {
            '3': {
                class_type: 'KSampler',
                inputs: {
                    seed: 123456,
                    steps: 24,
                    cfg: 6.5,
                    sampler_name: 'dpmpp_2m',
                    scheduler: 'karras',
                },
            },
            '5': { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 512 } },
            '10': { class_type: 'UNETLoader', inputs: { unet_name: 'moss_image_sft.safetensors' } },
            '11': { class_type: 'LoraLoader', inputs: { lora_name: 'style.safetensors' } },
        };
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;

        const imported = await generator.importExternalImages([
            { name: 'comfy.png', mimeType: 'image/png', base64: pngWithText([['prompt', JSON.stringify(graph)]]) },
        ]);

        expect(imported).toBe(1);
        const image = generator.selectedImage!;
        expect(image.snapshot?.provenance).toBe('embedded');
        expect(image.snapshot?.requested.requestedSeed).toBe(123456);
        expect(image.snapshot?.requested.steps).toBe(24);
        expect(image.snapshot?.requested.guidanceScale).toBe(6.5);
        expect(image.snapshot?.requested.samplerName).toBe('dpmpp_2m');
        expect(image.snapshot?.requested.scheduler).toBe('karras');
        expect(image.snapshot?.requested.width).toBe(768);
        expect(image.snapshot?.requested.height).toBe(512);
        expect(image.snapshot?.requested.loraFilename).toBe('style.safetensors');
        expect(image.seed).toBe(123456);
        expect(image.seedSource).toBe('embedded');
    });

    it('reads Perchance/MOSS text chunks as embedded metadata', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        const base64 = pngWithText([
            ['MOSS_Prompt', 'embedded lantern'],
            ['MOSS_Negative', 'fog'],
            ['MOSS_CFG', '4.5'],
            ['MOSS_Seed', '777'],
            ['MOSS_Resolution', '640x480'],
            ['MOSS_Steps', '18'],
            ['Perchance_ModelId', COLAB_MOSS_MODEL_ID],
            ['Perchance_Provider', 'Colab Notebook (Browser)'],
        ]);

        await generator.importExternalImages([{ name: 'perchance.png', mimeType: 'image/png', base64 }]);

        const image = generator.selectedImage!;
        expect(image.snapshot?.provenance).toBe('embedded');
        expect(image.snapshot?.requested.prompt).toBe('embedded lantern');
        expect(image.snapshot?.requested.negative).toBe('fog');
        expect(image.snapshot?.requested.width).toBe(640);
        expect(image.snapshot?.requested.height).toBe(480);
        expect(image.snapshot?.requested.requestedSeed).toBe(777);
        expect(image.snapshot?.requested.steps).toBe(18);
        expect(image.seed).toBe(777);
        expect(image.seedSource).toBe('embedded');
    });

    it('does not copy the current screen values when a PNG has no metadata and is not confirmed', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        generator.config.prompt = 'SCREEN PROMPT';
        generator.config.negative = 'SCREEN NEGATIVE';
        generator.config.seed = 99;
        generator.config.useSeed = true;

        await generator.importExternalImages([
            { name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) },
        ]);

        const image = generator.selectedImage!;
        expect(image.snapshot?.provenance).toBe('unknown');
        expect(image.snapshot?.requested.prompt).toBe('');
        expect(image.snapshot?.requested.negative).toBe('');
        expect(image.snapshot?.requested.requestedSeed).toBe(-1);
        expect(image.snapshot?.requested.useSeed).toBe(false);
        expect(image.snapshot?.endpointLabel).toBe('Colab Notebook (Browser)');
        expect(image.snapshot?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(image.seed).toBe(-1);
        expect(image.seedSource).toBe('unknown');
    });

    it('uses the confirmed handoff values and preserves the prepared language for files without embedded values', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        generator.config.provider = 'proxy';
        generator.config.prompt = 'handoff prompt';
        generator.config.negative = 'handoff negative';
        generator.config.language = 'fr';
        generator.config.width = 1024;
        generator.config.height = 1024;
        generator.config.steps = 24;
        generator.config.guidanceScale = 3.5;
        generator.config.loraStrength = 1;
        generator.config.autoTrigger = false;
        generator.config.mossVariant = 'sft';
        generator.config.samplerName = 'er_sde';
        generator.config.scheduler = 'simple';
        generator.config.enableSlg = true;
        generator.config.loraFilename = 'None';
        generator.config.useSeed = true;
        generator.config.seed = 4242;
        const bundle = await generator.prepareColabHandoff();

        await generator.importExternalImages(
            [{ name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) }],
            { handoff: bundle, confirmHandoff: true, seed: null }
        );

        const image = generator.selectedImage!;
        expect(image.snapshot?.provenance).toBe('user_confirmed');
        expect(image.snapshot?.requested.prompt).toBe(
            bundle.fields.find((field) => field.key === 'PROMPT')?.value
        );
        expect(image.snapshot?.requested.negative).toBe(
            bundle.fields.find((field) => field.key === 'NEGATIVE_PROMPT')?.value
        );
        expect(image.snapshot?.requested.language).toBe('fr');
        expect(image.snapshot?.requested.requestedSeed).toBe(4242);
        expect(image.snapshot?.requested.steps).toBe(24);
        expect(image.snapshot?.requested.guidanceScale).toBe(3.5);
        expect(image.seed).toBe(4242);
        expect(image.seedSource).toBe('user_confirmed');
    });

    it('does not apply a handoff prepared for a different notebook model', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        const other = buildColabNotebookHandoff({
            modelId: COLAB_PEPPER0_MODEL_ID,
            prompt: 'janku prompt',
            negativePrompt: '',
            width: 1024,
            height: 1024,
            steps: 30,
            cfg: 5,
            seed: 12,
            loraStrength: 0.7,
            autoTrigger: true,
            variant: 'sft',
            samplerName: 'euler',
            scheduler: 'simple',
            enableSlg: false,
            loraFilename: 'None',
        });

        await generator.importExternalImages(
            [{ name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) }],
            { handoff: other, confirmHandoff: true, seed: null }
        );

        const image = generator.selectedImage!;
        expect(image.snapshot?.provenance).toBe('unknown');
        expect(image.snapshot?.requested.prompt).toBe('');
        expect(image.snapshot?.modelId).toBe(COLAB_MOSS_MODEL_ID);
    });

    it('marks a typed seed as user confirmed and leaves a random handoff seed unknown', async () => {
        const typed = setup();
        typed.generator.config.model = COLAB_MOSS_MODEL_ID;
        typed.generator.config.useSeed = false;
        const typedBundle = await typed.generator.prepareColabHandoff();
        await typed.generator.importExternalImages(
            [{ name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) }],
            { handoff: typedBundle, confirmHandoff: true, seed: 777 }
        );
        const typedImage = typed.generator.selectedImage!;
        expect(typedImage.snapshot?.requested.requestedSeed).toBe(777);
        expect(typedImage.seed).toBe(777);
        expect(typedImage.seedSource).toBe('user_confirmed');

        localStorage.clear();
        const random = setup();
        random.generator.config.model = COLAB_MOSS_MODEL_ID;
        random.generator.config.useSeed = false;
        const randomBundle = await random.generator.prepareColabHandoff();
        await random.generator.importExternalImages(
            [{ name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) }],
            { handoff: randomBundle, confirmHandoff: true, seed: null }
        );
        const randomImage = random.generator.selectedImage!;
        expect(randomImage.snapshot?.provenance).toBe('user_confirmed');
        expect(randomImage.snapshot?.requested.requestedSeed).toBe(-1);
        expect(randomImage.seed).toBe(-1);
        expect(randomImage.seedSource).toBe('unknown');
    });

    it('keeps JPEG and WebP bytes and MIME type unchanged and marks them unknown', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
        const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

        await generator.importExternalImages([
            { name: 'photo.jpg', mimeType: 'image/jpeg', base64: bytesToBase64(jpeg) },
            { name: 'photo.webp', mimeType: 'image/webp', base64: bytesToBase64(webp) },
        ]);

        expect(SAVED).toHaveLength(2);
        expect(SAVED[0].type).toBe('image/jpeg');
        expect(new Uint8Array(await SAVED[0].arrayBuffer())).toEqual(jpeg);
        expect(SAVED[1].type).toBe('image/webp');
        expect(new Uint8Array(await SAVED[1].arrayBuffer())).toEqual(webp);
        const images = generator.selectedGroup!.images;
        expect(images.every((image) => image.snapshot?.provenance === 'unknown')).toBe(true);
        expect(images.map((image) => image.format)).toEqual(['webp', 'jpg']);
    });

    it('rejects mismatched image types before caching any item in a multi-file import', async () => {
        const { generator } = setup();
        const validPng = bytesToBase64(makeMinimalPng());

        await expect(
            generator.importExternalImages([
                { name: 'valid.png', mimeType: 'image/png', base64: validPng },
                { name: 'not-jpeg.jpg', mimeType: 'image/jpeg', base64: validPng },
            ])
        ).rejects.toThrow('does not match its declared image type');

        expect(SAVED).toHaveLength(0);
        expect(generator.promptGroups).toHaveLength(0);
    });

    it('keeps old snapshots without provenance readable and legacy records at seedSource unknown', () => {
        const snapshot: GenerationSnapshot = {
            version: 1,
            provider: 'proxy',
            modelId: 'legacy-model',
            modelName: 'Legacy',
            endpointLabel: 'Old endpoint',
            requested: {
                prompt: 'old prompt',
                negative: '',
                language: 'en',
                guidanceScale: 7,
                width: 512,
                height: 512,
                useSeed: true,
                requestedSeed: 10,
                count: 1,
            },
            resolved: {
                prompt: 'old prompt',
                negative: '',
                effectiveGuidanceScale: 7,
            },
            capturedAt: '2025-01-01T00:00:00.000Z',
        };
        const record = buildInspectionRecord(null, {
            id: 'old-image',
            seed: 10,
            path: '',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
            snapshot,
        });
        expect(record?.provenance).toBeUndefined();
        expect(record?.seedSource).toBe('unknown');
        expect(record?.displayPrompt).toBe('old prompt');
    });

    it('reports a stored handoff as stale when the draft or target model changes', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        generator.config.prompt = 'first draft';
        await generator.prepareColabHandoff();

        expect(await generator.isColabHandoffStale()).toBe(false);
        generator.config.prompt = 'second draft';
        expect(await generator.isColabHandoffStale()).toBe(true);
        generator.config.prompt = 'first draft';
        expect(await generator.isColabHandoffStale()).toBe(false);
        generator.config.model = COLAB_PEPPER0_MODEL_ID;
        expect(await generator.isColabHandoffStale()).toBe(true);
    });

    it('does not translate from the stale check while typing a Vietnamese draft', async () => {
        const { generator } = setup();
        const translateSpy = vi.spyOn(translate, 'translateToEnglish').mockImplementation(async (text) =>
            text === 'đèn lồng' ? 'a lantern' : 'blurry'
        );
        generator.config.model = COLAB_MOSS_MODEL_ID;
        generator.config.provider = 'proxy';
        generator.config.language = 'vi';
        generator.config.prompt = 'đèn lồng';
        generator.config.negative = 'mờ';
        await generator.prepareColabHandoff();
        expect(translateSpy).toHaveBeenCalled();

        translateSpy.mockClear();
        expect(await generator.isColabHandoffStale()).toBe(false);
        generator.config.prompt = 'đèn lồng hai';
        expect(await generator.isColabHandoffStale()).toBe(true);
        expect(translateSpy).not.toHaveBeenCalled();
    });

    it('rejects a confirmed handoff changed just before import without waiting for a stale flag', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        generator.config.prompt = 'prepared prompt';
        const bundle = await generator.prepareColabHandoff();

        generator.config.prompt = 'edited right before import';
        await generator.importExternalImages(
            [{ name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) }],
            { handoff: bundle, confirmHandoff: true, seed: null }
        );

        const image = generator.selectedImage!;
        expect(image.snapshot?.provenance).toBe('unknown');
        expect(image.snapshot?.requested.prompt).toBe('');
    });

    it('reads auto_trigger only for JANKU and never maps MOSS AUTO_DOWNLOAD to autoTrigger', async () => {
        const moss = setup();
        moss.generator.config.model = COLAB_MOSS_MODEL_ID;
        moss.generator.config.autoTrigger = false;
        const mossBundle = await moss.generator.prepareColabHandoff();
        expect(mossBundle.fields.find((field) => field.key === 'AUTO_DOWNLOAD')?.value).toBe('True');
        await moss.generator.importExternalImages(
            [{ name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) }],
            { handoff: mossBundle, confirmHandoff: true, seed: null }
        );
        expect(moss.generator.selectedImage?.snapshot?.requested.autoTrigger).toBeUndefined();

        localStorage.clear();
        const janku = setup();
        janku.generator.config.model = COLAB_PEPPER0_MODEL_ID;
        janku.generator.config.language = 'fr';
        janku.generator.config.autoTrigger = true;
        const jankuBundle = await janku.generator.prepareColabHandoff();
        await janku.generator.importExternalImages(
            [{ name: 'bare.png', mimeType: 'image/png', base64: bytesToBase64(makeMinimalPng()) }],
            { handoff: jankuBundle, confirmHandoff: true, seed: null }
        );
        const jankuImage = janku.generator.selectedImage!;
        expect(jankuImage.snapshot?.requested.autoTrigger).toBe(true);
        expect(jankuImage.snapshot?.requested.language).toBe('fr');
    });

    it('keeps a MOSS HF Space PNG labelled as moss and prefers an embedded model id', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        const hfSpacePng = pngWithText([
            ['MOSS_Prompt', 'hf space lantern'],
            ['MOSS_Mode', 'fast_6step'],
            ['MOSS_CFG', '1.0'],
            ['MOSS_Seed', '42'],
            ['MOSS_Resolution', '1024x1024'],
            ['MOSS_Model', 'MOSS-Image-SFT (HF Space)'],
            ['MOSS_Created', '2026-12-04T00:00:00'],
        ]);

        await generator.importExternalImages([{ name: 'hf.png', mimeType: 'image/png', base64: hfSpacePng }]);
        const hf = generator.selectedImage!.snapshot!;
        expect(hf.provider).toBe('moss');
        expect(hf.modelId).not.toBe(COLAB_MOSS_MODEL_ID);
        expect(hf.modelId).toBe('');
        expect(hf.endpointLabel).not.toBe('Colab Notebook (Browser)');
        expect(hf.modelName).toContain('MOSS-Image-SFT');

        const embeddedIdPng = pngWithText([
            ['MOSS_Prompt', 'embedded id'],
            ['MOSS_Model', 'Imported model'],
            ['Perchance_ModelId', 'my-embedded-model'],
            ['Perchance_Provider', 'worker.example.test'],
        ]);
        await generator.importExternalImages([{ name: 'id.png', mimeType: 'image/png', base64: embeddedIdPng }]);
        const embeddedImage = generator.promptGroups
            .flatMap((group) => group.images)
            .find((image) => image.snapshot?.requested.prompt === 'embedded id');
        expect(embeddedImage).toBeDefined();
        const embedded = embeddedImage!.snapshot!;
        expect(embedded.provider).toBe('proxy');
        expect(embedded.modelId).toBe('my-embedded-model');
        expect(embedded.endpointLabel).toBe('worker.example.test');
    });

    it('keeps each imported image in a group matching its own embedded prompt and provider', async () => {
        const { generator } = setup();
        generator.config.model = COLAB_MOSS_MODEL_ID;
        await generator.importExternalImages([
            {
                name: 'proxy.png',
                mimeType: 'image/png',
                base64: pngWithText([
                    ['MOSS_Prompt', 'proxy prompt'],
                    ['Perchance_ModelId', 'custom-model'],
                    ['Perchance_Provider', 'local endpoint'],
                ]),
            },
            {
                name: 'moss.png',
                mimeType: 'image/png',
                base64: pngWithText([
                    ['MOSS_Prompt', 'moss prompt'],
                    ['MOSS_Mode', 'fast_6step'],
                    ['MOSS_Model', 'MOSS-Image-SFT (HF Space)'],
                ]),
            },
        ]);

        expect(generator.promptGroups).toHaveLength(2);
        expect(generator.promptGroups.map((group) => [group.config.prompt, group.config.provider, group.config.model])).toEqual(expect.arrayContaining([
            ['proxy prompt', 'proxy', 'custom-model'],
            ['moss prompt', 'moss', MOSS_MODEL_ID],
        ]));
    });

    it('prepares a handoff on generate for a notebook model without bridge calls or a prompt group', async () => {
        const { generator } = setup();
        generator.config.provider = 'proxy';
        generator.config.model = COLAB_MOSS_MODEL_ID;
        generator.config.prompt = 'a small test lantern';
        generator.config.count = 1;
        invokeMock.mockReset();

        const result = await generator.generate();

        expect(result).toEqual({ handoffPrepared: true });
        expect(generator.promptGroups).toHaveLength(0);
        expect(generator.lastColabHandoff?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(generator.lastColabHandoff?.fields.length).toBeGreaterThan(0);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it('drops retired bridge keys on hydrate, keeps other data, and nulls an old handoff shape', () => {
        localStorage.setItem(
            'models',
            JSON.stringify({
                colabExecutionMode: 'eligible_bridge',
                colabEligibility: { tier: 'x' },
                colabHealth: { 'http://127.0.0.1:2504': 'online' },
                colabSwitchState: 'ready',
                colabSessionOwnership: 'app_owned',
                colabCacheState: {},
                colabRegisteredCapabilities: {},
                colabRepoPath: 'E:\\tmp\\colabimageapi',
                colabSharedSession: false,
                colabPreloadWeights: true,
                civitaiTokenStatus: { configured: true },
                builtInEnabled: { zimage: false },
                customModels: [],
                userNote: 'keep me',
            })
        );
        localStorage.setItem(
            'generator',
            JSON.stringify({ lastColabHandoff: { modelId: COLAB_MOSS_MODEL_ID, parametersText: 'old shape' } })
        );

        const { models, generator } = setup();

        expect((models as unknown as Record<string, unknown>).colabExecutionMode).toBeUndefined();
        expect((models as unknown as Record<string, unknown>).colabHealth).toBeUndefined();
        expect((models as unknown as Record<string, unknown>).colabRepoPath).toBeUndefined();
        expect((models as unknown as Record<string, unknown>).civitaiTokenStatus).toBeUndefined();
        expect((models.$state as unknown as Record<string, unknown>).userNote).toBe('keep me');
        expect(models.builtInEnabled.zimage).toBe(false);
        expect(models.customModels).toEqual([]);
        expect(generator.lastColabHandoff).toBeNull();
    });
});
