import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { localStoragePlugin } from '../persistencePlugin';
import { useColabApiStore, type ColabRuntimeSnapshot } from '../../stores/colabApiStore';
import { useGeneratorStore, type PromptGroup } from '../../stores/generatorStore';
import { buildInspectionRecord, type GenerationSnapshot } from '../generationSnapshot';
import { insertPngTextChunks } from '../pngMetadata';
import * as imageCache from '../imageCache';
import * as textToImageApi from '../textToImageApi';
import { COLAB_API_MODEL_ID } from '../../stores/colabApiStore';

const invokeMock = vi.fn();
const listenMock = vi.fn(async (_event: string, _cb: unknown) => () => {});

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: (event: string, cb: unknown) => listenMock(event, cb),
}));

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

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

function readyRuntime(): ColabRuntimeSnapshot {
    return {
        state: 'ready',
        phaseStartedAtMs: Date.now(),
        detailCode: null,
        detailMessage: null,
        runtimeId: 'runtime-1',
        requestId: null,
        cleanupPending: false,
        workerVersion: 'worker-1',
        accountEmail: 'tester@example.com',
        download: null,
    };
}

const OAUTH = {
    connected: true,
    accountEmail: 'tester@example.com',
    clientId: 'client-123',
    quotaProject: 'quota-123',
    scopes: ['https://www.googleapis.com/auth/colaboratory'],
    lastError: null,
};

function generateResponse(seed: number | null) {
    return {
        requestId: 'req-1',
        images: [{ base64: 'aGVsbG8=', mimeType: 'image/png' }],
        actual: {
            seed,
            steps: 30,
            cfg: 3,
            samplerName: 'euler',
            scheduler: 'simple',
            width: 1024,
            height: 1024,
            variant: 'sft' as const,
            enableSlg: true,
        },
        elapsedSeconds: 5,
        workerVersion: 'worker-1',
    };
}

function installReadyCommands(generateResult: () => unknown) {
    invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'colab_runtime_get_state') return readyRuntime();
        if (cmd === 'colab_oauth_status') return OAUTH;
        if (cmd === 'colab_runtime_generate') return generateResult();
        if (cmd === 'colab_runtime_cancel_generate') return true;
        return null;
    });
}

async function initColabStore() {
    const store = useColabApiStore();
    await store.initRuntimeState();
    return store;
}

function configureColabGeneration(prompt: string) {
    const genStore = useGeneratorStore();
    genStore.config = {
        ...genStore.config,
        provider: 'colab',
        prompt,
        negative: '',
        artStyle: 'No Style',
        language: 'en',
        count: 1,
        useSeed: false,
        seed: -1,
    };
    return genStore;
}

describe('colab API generation', () => {
    beforeEach(() => {
        localStorage.clear();
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        invokeMock.mockReset();
        listenMock.mockClear();
        listenMock.mockImplementation(async (_event: string, _cb: unknown) => () => {});
        (window as any).__TAURI_INTERNALS__ = {};
        vi.restoreAllMocks();
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:colab-image');
    });

    it('keeps fresh-install provider and model defaults unchanged', () => {
        const genStore = useGeneratorStore();
        expect(genStore.config.provider).toBe('proxy');
        expect(genStore.config.model).toBe('zimage');
    });

    it('loads legacy saved state that still carries the removed colabApiDraft key', async () => {
        localStorage.setItem('generator', JSON.stringify({
            config: {
                provider: 'colab',
                prompt: 'legacy placeholder',
                colabApiDraft: { variant: 'base', samplerName: 'euler', scheduler: 'simple', enableSlg: true },
            },
        }));

        const genStore = useGeneratorStore();
        await genStore.loadHistoryImages();

        expect(genStore.config.provider).toBe('colab');
        expect(genStore.config.prompt).toBe('legacy placeholder');
        expect('colabApiDraft' in (genStore.config as Record<string, unknown>)).toBe(false);
    });

    it('restoring a Colab API record never replaces the proxy model', () => {
        const genStore = useGeneratorStore();
        expect(genStore.config.provider).toBe('proxy');
        expect(genStore.config.model).toBe('zimage');

        const snapshot: GenerationSnapshot = {
            version: 1,
            provider: 'colab',
            modelId: COLAB_API_MODEL_ID,
            modelName: 'MOSS-Image (Colab API)',
            endpointLabel: 'Colab API (app-owned T4)',
            requested: {
                prompt: 'restored placeholder',
                negative: '',
                language: 'en',
                guidanceScale: 4,
                width: 1152,
                height: 896,
                useSeed: false,
                requestedSeed: 0,
                count: 1,
                steps: 26,
                colabVariant: 'base',
            },
            resolved: {
                prompt: 'restored placeholder',
                negative: '',
                effectiveGuidanceScale: 4,
                effectiveSteps: 26,
            },
            capturedAt: '2026-12-04T00:00:00.000Z',
        };
        const group: PromptGroup = {
            id: 'group-restore',
            config: {
                provider: 'colab',
                prompt: 'restored placeholder',
                negative: '',
                artStyle: 'No Style',
                model: COLAB_API_MODEL_ID,
                guidanceScale: 4,
                width: 1152,
                height: 896,
                language: 'en',
            },
            images: [],
            createdAt: new Date('2026-12-04T00:00:00.000Z'),
        };
        const record = buildInspectionRecord(group, {
            id: 'image-restore',
            seed: -1,
            seedSource: 'unknown',
            path: '',
            createdAt: new Date('2026-12-04T00:00:00.000Z'),
            status: 'completed',
            likes: 0,
            snapshot,
        });

        genStore.applyInspectorSettings(record!);

        expect(genStore.config.provider).toBe('colab');
        expect(genStore.config.model).toBe('zimage');
        expect(useColabApiStore().width).toBe(1152);
        expect(useColabApiStore().variant).toBe('base');

        // Switching back to the proxy provider still has a valid model.
        genStore.config.provider = 'proxy';
        expect(genStore.config.model).toBe('zimage');
    });

    it('labels an embedded Colab record with no endpoint label as the app-owned API', async () => {
        const genStore = useGeneratorStore();
        const png = insertPngTextChunks(makeMinimalPng(), [
            ['MOSS_Prompt', 'legacy colab prompt'],
            ['MOSS_Model', 'MOSS-Image'],
            ['Perchance_ModelId', COLAB_API_MODEL_ID],
            ['Perchance_Source', 'colab-api'],
        ]);

        await genStore.importExternalImages([
            { name: 'colab.png', mimeType: 'image/png', base64: bytesToBase64(png) },
        ]);

        const image = genStore.selectedImage!;
        expect(image.snapshot?.provider).toBe('colab');
        expect(image.snapshot?.endpointLabel).toBe('Colab API (app-owned T4)');
        expect(genStore.promptGroups[0].config.provider).toBe('colab');
    });

    it('generates through the Colab API and records requested and worker-reported actual values', async () => {
        installReadyCommands(() => generateResponse(424242));
        const colabStore = await initColabStore();
        const genStore = configureColabGeneration('a quiet lake at sunrise');

        await genStore.generate();

        expect(invokeMock).toHaveBeenCalledWith(
            'colab_runtime_generate',
            expect.objectContaining({
                request: expect.objectContaining({
                    prompt: 'a quiet lake at sunrise',
                    negativePrompt: '',
                    variant: 'sft',
                    width: 1024,
                    height: 1024,
                    steps: 30,
                    cfg: 3,
                    samplerName: 'euler',
                    scheduler: 'simple',
                    seed: 0,
                    enableSlg: true,
                }),
            })
        );

        const group = genStore.promptGroups[0];
        expect(group.config.provider).toBe('colab');
        expect(group.config.model).toBe(COLAB_API_MODEL_ID);

        const image = group.images[0];
        expect(image.status).toBe('completed');
        expect(image.seed).toBe(424242);
        expect(image.seedSource).toBe('server');
        expect(image.snapshot?.provider).toBe('colab');
        expect(image.snapshot?.endpointLabel).toBe('Colab API (app-owned T4)');
        expect(image.snapshot?.requested).toMatchObject({
            prompt: 'a quiet lake at sunrise',
            language: 'en',
            guidanceScale: 3,
            width: 1024,
            height: 1024,
            steps: 30,
            colabVariant: 'sft',
            samplerName: 'euler',
            scheduler: 'simple',
            enableSlg: true,
        });
        expect(image.snapshot?.actual).toMatchObject({ seed: 424242, steps: 30, cfg: 3 });

        // The snapshot survives JSON persistence and the existing inspection helper.
        const persisted = JSON.parse(JSON.stringify(image.snapshot)) as GenerationSnapshot;
        const record = buildInspectionRecord(group, { ...image, snapshot: persisted });
        expect(record?.provider).toBe('colab');
        expect(record?.providerLabel).toBe('Colab API (app-owned T4)');
        expect(record?.actual?.seed).toBe(424242);
        expect(record?.seedSource).toBe('server');

        // Only the Colab settings may persist; the prompt and account never live in this store.
        const raw = localStorage.getItem('colabApi') || '';
        const parsed = JSON.parse(raw);
        expect(parsed.steps).toBe(30);
        expect(parsed.samplerName).toBe('euler');
        expect(parsed.runtime).toBeUndefined();
        expect(parsed.account).toBeUndefined();
        expect(parsed.lastError).toBeUndefined();
        expect(raw).not.toContain('a quiet lake at sunrise');
        expect(raw).not.toContain('tester@example.com');
        expect(raw.toLowerCase()).not.toContain('token');
        expect(colabStore.account.connected).toBe(true);
    });

    it('keeps the seed unknown when the worker does not report one', async () => {
        installReadyCommands(() => generateResponse(null));
        await initColabStore();
        const genStore = configureColabGeneration('a quiet lake at sunrise');

        await genStore.generate();

        const image = genStore.promptGroups[0].images[0];
        expect(image.status).toBe('completed');
        expect(image.seed).toBe(-1);
        expect(image.seedSource).toBe('unknown');
        expect(image.snapshot?.actual?.seed).toBeNull();
    });

    it('does not present a partial worker report as actual values', async () => {
        installReadyCommands(() => {
            const response = generateResponse(4242);
            return { ...response, actual: { ...response.actual, steps: null, cfg: null } };
        });
        await initColabStore();
        const genStore = configureColabGeneration('a quiet lake at sunrise');

        await genStore.generate();

        const image = genStore.promptGroups[0].images[0];
        expect(image.status).toBe('completed');
        expect(image.snapshot?.actual).toBeUndefined();
        expect(image.snapshot?.resolved.effectiveSteps).toBe(30);
        expect(image.seed).toBe(4242);
        expect(image.seedSource).toBe('server');
    });

    it('marks the image failed with the safe provider message', async () => {
        installReadyCommands(() => {
            throw 'Colab runtime stopped before generation.';
        });
        await initColabStore();
        const genStore = configureColabGeneration('a quiet lake at sunrise');

        await genStore.generate();

        const image = genStore.promptGroups[0].images[0];
        expect(image.status).toBe('failed');
        expect(image.errorMessage).toBe('Colab runtime stopped before generation.');
        expect(genStore.lastGenerationError).toBe('Colab runtime stopped before generation.');
        expect(genStore.isGenerating).toBe(false);
    });

    it('cancels through the Colab command only when the provider is colab', async () => {
        const pending = deferred<unknown>();
        installReadyCommands(() => pending.promise);
        await initColabStore();
        const genStore = configureColabGeneration('a quiet lake at sunrise');

        const run = genStore.generate();
        await vi.waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('colab_runtime_generate', expect.anything())
        );

        await genStore.cancelActiveGeneration();
        expect(invokeMock).toHaveBeenCalledWith('colab_runtime_cancel_generate', undefined);
        expect(genStore.isGenerating).toBe(false);

        pending.resolve(generateResponse(7));
        await run;

        const image = genStore.promptGroups[0].images[0];
        expect(image.status).toBe('failed');
        expect(image.errorMessage).toBe('Cancelled by user.');
    });

    it('does not call the Colab cancel command for other providers', async () => {
        const pending = deferred<Blob>();
        const generateImage = vi.spyOn(textToImageApi, 'generateImage').mockReturnValue(pending.promise);
        const genStore = useGeneratorStore();
        genStore.config = {
            ...genStore.config,
            provider: 'proxy',
            model: 'zimage',
            prompt: 'proxy placeholder',
            artStyle: 'No Style',
            language: 'en',
            count: 1,
            useSeed: false,
            seed: -1,
        };

        const run = genStore.generate();
        await vi.waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1));

        await genStore.cancelActiveGeneration();
        expect(invokeMock).not.toHaveBeenCalledWith('colab_runtime_cancel_generate', undefined);

        pending.resolve(new Blob(['proxy image'], { type: 'image/png' }));
        await run;
    });

    it('still inspects an older snapshot that has no actual field', () => {
        const snapshot: GenerationSnapshot = {
            version: 1,
            provider: 'colab',
            modelId: COLAB_API_MODEL_ID,
            modelName: 'MOSS-Image (Colab API)',
            endpointLabel: 'Colab API (app-owned T4)',
            requested: {
                prompt: 'older placeholder',
                negative: '',
                language: 'en',
                guidanceScale: 3,
                width: 1024,
                height: 1024,
                useSeed: false,
                requestedSeed: 0,
                count: 1,
                steps: 30,
            },
            resolved: {
                prompt: 'older placeholder',
                negative: '',
                effectiveGuidanceScale: 3,
                effectiveSteps: 30,
            },
            capturedAt: '2026-12-01T00:00:00.000Z',
        };
        const group: PromptGroup = {
            id: 'group-1',
            config: {
                prompt: 'older placeholder',
                negative: '',
                artStyle: 'No Style',
                model: COLAB_API_MODEL_ID,
                guidanceScale: 3,
                width: 1024,
                height: 1024,
                language: 'en',
                provider: 'colab',
            },
            images: [],
            createdAt: new Date('2026-12-01T00:00:00.000Z'),
        };
        const record = buildInspectionRecord(group, {
            id: 'image-1',
            seed: -1,
            seedSource: 'unknown',
            path: '',
            createdAt: new Date('2026-12-01T00:00:00.000Z'),
            status: 'completed',
            likes: 0,
            snapshot,
        });

        expect(record?.sourceKind).toBe('snapshot');
        expect(record?.provider).toBe('colab');
        expect(record?.actual).toBeUndefined();
        expect(record?.displayPrompt).toBe('older placeholder');
    });
});
