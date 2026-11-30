import { describe, it, expect } from 'vitest';
import {
    MAX_PNG_TEXT_BYTES,
    buildMetadataEntriesFromSnapshot,
    entriesToInspectedRecord,
    insertPngTextChunks,
    isPngBytes,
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
});
