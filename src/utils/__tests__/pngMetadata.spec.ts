import { describe, it, expect } from 'vitest';
import {
    MAX_PNG_TEXT_BYTES,
    buildMetadataEntriesFromSnapshot,
    entriesToInspectedRecord,
    insertPngTextChunks,
    isPngBytes,
    parseComfyUiPromptChunk,
    readEmbeddedPngMetadata,
    readPngTextChunks,
} from '../pngMetadata';
import { prepareExportBytes } from '../saveImage';
import type { GenerationSnapshot } from '../generationSnapshot';

function makeMinimalPng(): Uint8Array {
    // Valid 1x1 transparent PNG
    const b64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

describe('Phase 3: Portable PNG metadata and export behavior', () => {
    it('embeds and reads ASCII tEXt and Unicode iTXt chunks without corrupting PNG', () => {
        const png = makeMinimalPng();
        expect(isPngBytes(png)).toBe(true);

        const entries: [string, string][] = [
            ['MOSS_Prompt', 'lantern 🏮\nTiếng Việt\n日本語'],
            ['MOSS_Negative', 'blurry'],
            ['MOSS_Mode', 'quality_cfg'],
            ['MOSS_Steps', '35'],
            ['MOSS_CFG', '3.0'],
            ['MOSS_Seed', '998877'],
            ['MOSS_Resolution', '1024x1024'],
            ['MOSS_Model', 'OpenMOSS-Team/MOSS-Image-SFT'],
            ['MOSS_Created', '2026-11-29T21:00:00'],
        ];

        const embedded = insertPngTextChunks(png, entries);
        const readBack = readPngTextChunks(embedded);
        expect(readBack).toEqual(entries);

        // Enforce 16 KiB limit
        expect(() =>
            insertPngTextChunks(png, [['MOSS_Prompt', 'x'.repeat(MAX_PNG_TEXT_BYTES + 1)]])
        ).toThrow(/16 KiB/);
    });

    it('builds MOSS 9-key entries without tokens and parses them back into InspectedRecord', async () => {
        const snapshot: GenerationSnapshot = {
            version: 1,
            provider: 'moss',
            modelId: 'moss-image-sft',
            modelName: 'MOSS-Image-SFT (HF Space)',
            endpointLabel: 'zephyr0-moss-image-heretic-zerogpu.hf.space',
            requested: {
                prompt: 'alpine mist',
                negative: 'fog',
                language: 'en',
                guidanceScale: 1.0,
                width: 1536,
                height: 864,
                useSeed: false,
                requestedSeed: -1,
                count: 1,
                mode: 'fast_6step',
                steps: 6,
            },
            resolved: {
                prompt: 'alpine mist',
                negative: 'fog',
                effectiveGuidanceScale: 1.0,
                effectiveSteps: 6,
                effectiveMode: 'fast_6step',
            },
            capturedAt: '2026-11-29T21:15:00.000Z',
        };

        const entries = buildMetadataEntriesFromSnapshot(snapshot, {
            id: 'img-1',
            seed: 314159,
            path: '',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });

        expect(entries.map(([k]) => k)).toEqual([
            'MOSS_Prompt',
            'MOSS_Negative',
            'MOSS_Mode',
            'MOSS_Steps',
            'MOSS_CFG',
            'MOSS_Seed',
            'MOSS_Resolution',
            'MOSS_Model',
            'MOSS_Created',
        ]);
        expect(JSON.stringify(entries)).not.toContain('hf_');

        const png = makeMinimalPng();
        const exported = await prepareExportBytes(png, entries, false);
        const parsed = readPngTextChunks(exported);
        const rec = entriesToInspectedRecord(parsed, 'C:\\out.png');
        expect(rec?.provider).toBe('moss');
        expect(rec?.seed).toBe(314159);
        expect(rec?.mode).toBe('fast_6step');
        expect(rec?.width).toBe(1536);
        expect(rec?.height).toBe(864);

        const importedRecord = entriesToInspectedRecord(
            [
                ['MOSS_Prompt', 'file prompt'],
                ['MOSS_Seed', '314159'],
                ['Perchance_Provider', 'Colab Notebook (Browser)'],
            ],
            'import.png'
        );
        expect(importedRecord?.seed).toBe(314159);
        expect(importedRecord?.seedSource).toBe('embedded');

        const proxyRecord = entriesToInspectedRecord(
            [
                ['MOSS_Prompt', 'embedded id'],
                ['MOSS_Model', 'Imported model'],
                ['Perchance_ModelId', 'my-embedded-model'],
                ['Perchance_Provider', 'worker.example.test'],
                ['MOSS_Seed', '314159'],
            ],
            'import.png'
        );
        expect(proxyRecord?.provider).toBe('proxy');
        expect(proxyRecord?.modelId).toBe('my-embedded-model');
        expect(proxyRecord?.seedSource).toBe('embedded');

        const stripped = await prepareExportBytes(png, entries, true);
        expect(readPngTextChunks(stripped)).toEqual([]);
    });
});


describe('export privacy', () => {
    it('removes existing PNG text metadata when stripping', async () => {
        const original = insertPngTextChunks(makeMinimalPng(), [['prompt', 'private prompt']]);
        const exported = await prepareExportBytes(original, undefined, true);
        expect(readPngTextChunks(exported)).toEqual([]);
        expect(isPngBytes(exported)).toBe(true);
    });

    it('keeps the original chunks of an imported image instead of laundering its provenance', async () => {
        const original = insertPngTextChunks(makeMinimalPng(), [['Comment', 'original chunk']]);
        for (const provenance of ['user_confirmed', 'embedded', 'unknown'] as const) {
            const imported: GenerationSnapshot = {
                version: 1,
                provider: 'proxy',
                modelId: 'colab-moss-image',
                modelName: 'Colab MOSS-Image',
                endpointLabel: 'Colab Notebook (Browser)',
                provenance,
                requested: {
                    prompt: 'imported prompt',
                    negative: '',
                    language: 'en',
                    guidanceScale: 4,
                    width: 1024,
                    height: 1024,
                    useSeed: true,
                    requestedSeed: 99,
                    count: 1,
                },
                resolved: { prompt: 'imported prompt', negative: '', effectiveGuidanceScale: 4 },
                capturedAt: '2026-12-04T00:00:00.000Z',
            };
            const entries = buildMetadataEntriesFromSnapshot(imported, {
                id: `img-${provenance}`,
                seed: 99,
                path: '',
                createdAt: new Date(),
                status: 'completed',
                likes: 0,
            });
            expect(entries, provenance).toEqual([]);
            const exported = await prepareExportBytes(original, entries, false);
            expect(readPngTextChunks(exported), provenance).toEqual([['Comment', 'original chunk']]);
            expect(readPngTextChunks(exported).some(([key]) => key === 'MOSS_Seed')).toBe(false);
        }
    });
});

describe('ComfyUI prompt graph parsing', () => {
    const graph = {
        '3': {
            class_type: 'KSampler',
            inputs: {
                seed: 98765,
                steps: 20,
                cfg: 7.5,
                sampler_name: 'euler',
                scheduler: 'normal',
            },
        },
        '5': { class_type: 'EmptyLatentImage', inputs: { width: 832, height: 1216 } },
        '8': { class_type: 'UNETLoader', inputs: { unet_name: 'moss.safetensors' } },
        '9': { class_type: 'LoraLoader', inputs: { lora_name: 'detail.safetensors' } },
    };

    it('reads KSampler values, size, unet and lora names', () => {
        expect(parseComfyUiPromptChunk(JSON.stringify(graph))).toEqual({
            seed: 98765,
            steps: 20,
            cfg: 7.5,
            samplerName: 'euler',
            scheduler: 'normal',
            width: 832,
            height: 1216,
            unetName: 'moss.safetensors',
            loraName: 'detail.safetensors',
        });
    });

    it('returns null for malformed JSON and for a graph without a KSampler', () => {
        expect(parseComfyUiPromptChunk('{not json')).toBeNull();
        expect(
            parseComfyUiPromptChunk(JSON.stringify({ '1': { class_type: 'EmptyLatentImage', inputs: { width: 8, height: 8 } } }))
        ).toBeNull();
    });

    it('follows the SaveImage chain to the hires sampler instead of the first KSampler', () => {
        const graph = {
            '3': {
                class_type: 'KSampler',
                inputs: {
                    seed: 111,
                    steps: 20,
                    cfg: 5,
                    sampler_name: 'euler',
                    scheduler: 'simple',
                    latent_image: ['5', 0],
                },
            },
            '4': {
                class_type: 'KSampler',
                inputs: {
                    seed: 222,
                    steps: 12,
                    cfg: 4,
                    sampler_name: 'dpmpp_2m',
                    scheduler: 'karras',
                    latent_image: ['7', 0],
                },
            },
            '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 768 } },
            '6': { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['8', 0] } },
            '7': { class_type: 'UpscaleLatent', inputs: { samples: ['3', 0], width: 1024, height: 1536 } },
            '8': { class_type: 'VAELoader', inputs: {} },
            '9': { class_type: 'SaveImage', inputs: { images: ['6', 0] } },
        };

        expect(parseComfyUiPromptChunk(JSON.stringify(graph))).toEqual({
            seed: 222,
            steps: 12,
            cfg: 4,
            samplerName: 'dpmpp_2m',
            scheduler: 'karras',
            width: 1024,
            height: 1536,
        });
    });

    it('warns when more than one KSampler remains and the graph cannot be resolved', () => {
        const graph = {
            '1': { class_type: 'KSampler', inputs: { seed: 10, steps: 20 } },
            '2': { class_type: 'KSamplerAdvanced', inputs: { noise_seed: 20, steps: 30 } },
        };
        const parsed = parseComfyUiPromptChunk(JSON.stringify(graph));
        expect(parsed?.seed).toBe(10);
        expect(parsed?.steps).toBe(20);
        expect(parsed?.warnings?.[0]).toContain('More than one KSampler');
    });

    it('tolerates malformed, null and nested link values without throwing', () => {
        const graph = {
            '1': {
                class_type: 'KSampler',
                inputs: {
                    seed: '15',
                    steps: [1, 2],
                    cfg: 6,
                    latent_image: ['missing', 0],
                    extra: { nested: ['1', 0] },
                },
            },
            '2': { class_type: 'SaveImage', inputs: { images: [['bad'], null] } },
            '3': null,
            '4': { class_type: 'PreviewImage', inputs: {} },
            '5': [],
        };
        const parsed = parseComfyUiPromptChunk(JSON.stringify(graph));
        expect(parsed?.seed).toBe(15);
        expect(parsed?.steps).toBeUndefined();
        expect(parsed?.width).toBeUndefined();
        expect(parsed?.warnings).toBeUndefined();
    });

    it('respects the 16 KiB text cap', () => {
        expect(parseComfyUiPromptChunk('x'.repeat(MAX_PNG_TEXT_BYTES + 1))).toBeNull();
    });

    it('classifies Perchance chunks before a ComfyUI prompt graph', () => {
        const png = insertPngTextChunks(makeMinimalPng(), [
            ['MOSS_Prompt', 'perchance prompt'],
            ['prompt', JSON.stringify(graph)],
        ]);
        const embedded = readEmbeddedPngMetadata(png, 'file.png');
        expect(embedded?.kind).toBe('perchance');
        expect(embedded?.record?.displayPrompt).toBe('perchance prompt');

        const comfyPng = insertPngTextChunks(makeMinimalPng(), [['prompt', JSON.stringify(graph)]]);
        const comfy = readEmbeddedPngMetadata(comfyPng, 'file.png');
        expect(comfy?.kind).toBe('comfyui');
        expect(comfy?.comfy?.seed).toBe(98765);
    });
});
