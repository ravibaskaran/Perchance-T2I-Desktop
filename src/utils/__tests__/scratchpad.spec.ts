import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import App from '../../App.vue';
import ScratchpadPanel from '../../components/ScratchpadPanel.vue';
import ControlPanel from '../../components/ControlPanel.vue';
import SavedPromptDock from '../../components/SavedPromptDock.vue';
import BrowseImagesView from '../../components/BrowseImagesView.vue';
import ScratchpadWorkspace from '../../components/ScratchpadWorkspace.vue';
import SettingsWorkspace from '../../components/SettingsWorkspace.vue';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore, type GeneratorConfig, type PromptGroup } from '../../stores/generatorStore';
import {
    mergePromptSegment,
    normalizeScratchpadSegment,
    useScratchpadStore,
} from '../../stores/scratchpadStore';
import { useStylesStore } from '../../stores/stylesStore';
import { usePollinationsStore } from '../../stores/pollinationsStore';
import { useFreellmStore } from '../../stores/freellmStore';
import { useMossStore } from '../../stores/mossStore';
import * as api from '../textToImageApi';
import * as imageCache from '../imageCache';
import * as translate from '../translate';
import { buildInspectionRecord } from '../generationSnapshot';
import {
    buildMetadataEntriesFromSnapshot,
    entriesToInspectedRecord,
    insertPngTextChunks,
    readPngTextChunks,
} from '../pngMetadata';

const invokeMock = vi.fn();
const confirmRequireMock = vi.fn();
const toastAddMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => () => {},
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: confirmRequireMock }),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: toastAddMock }),
}));

const PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const TOKEN_READY = { configured: true, source: 'credential_manager', keyringAvailable: true };

function makeMinimalPng(): Uint8Array {
    const bin = atob(PNG_B64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function baseConfig(overrides: Partial<GeneratorConfig> = {}): GeneratorConfig {
    return {
        provider: 'proxy',
        prompt: 'portrait of a woman',
        negative: 'blurry',
        artStyle: 'No Style',
        model: 'zimage',
        guidanceScale: 7,
        width: 1024,
        height: 1024,
        count: 1,
        seed: -1,
        useSeed: false,
        language: 'en',
        ...overrides,
    };
}

function mountPinia() {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    return pinia;
}

describe('Phase 1/2: persistent scratchpad store and generation pipeline', () => {
    beforeEach(() => {
        localStorage.clear();
        mountPinia();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        (window as any).__TAURI_INTERNALS__ = {};
        vi.stubGlobal('URL', {
            createObjectURL: vi.fn(() => 'blob:scratchpad-mock'),
            revokeObjectURL: vi.fn(),
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('persists scratchpad text across restarts and never leaks it into the prompt draft', async () => {
        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour\nsoft rim light';
        scratchpad.negativeText = 'watermark, text';
        scratchpad.placement = 'prepend';
        scratchpad.isOpen = true;
        await nextTick();

        expect(JSON.parse(localStorage.getItem('scratchpad') || '{}')).toMatchObject({
            positiveText: 'golden hour\nsoft rim light',
            negativeText: 'watermark, text',
            positiveEnabled: true,
            negativeEnabled: true,
            placement: 'prepend',
            isOpen: true,
        });

        // Simulated app restart: a fresh Pinia instance rehydrates from localStorage.
        mountPinia();
        const restored = useScratchpadStore();
        expect(restored.positiveText).toBe('golden hour\nsoft rim light');
        expect(restored.negativeText).toBe('watermark, text');
        expect(restored.placement).toBe('prepend');
        expect(restored.isOpen).toBe(true);

        const generator = useGeneratorStore();
        generator.startFreshCreateSession();
        generator.config.prompt = '';
        generator.config.negative = '';
        generator.selectGroup(null);

        expect(restored.positiveText).toBe('golden hour\nsoft rim light');
        expect(restored.negativeText).toBe('watermark, text');
        expect(restored.placement).toBe('prepend');
    });

    it('normalizes multiline scratchpad text and honours toggles plus placement', () => {
        expect(normalizeScratchpadSegment('  girl,\n\nred  hair ,  smiling  ')).toBe('girl, red hair, smiling');
        expect(normalizeScratchpadSegment('girl,\r\nred hair')).toBe('girl, red hair');
        expect(normalizeScratchpadSegment(' , ,  ')).toBe('');
        expect(normalizeScratchpadSegment('   ')).toBe('');

        // Empty draft + active context, trailing commas and whitespace-only context.
        expect(mergePromptSegment('', 'golden hour', true)).toBe('golden hour');
        expect(mergePromptSegment('   ', 'golden hour', true)).toBe('golden hour');
        expect(mergePromptSegment('girl,', 'golden hour', true, 'append')).toBe('girl, golden hour');
        expect(mergePromptSegment('girl', 'golden hour,', true, 'append')).toBe('girl, golden hour');
        expect(mergePromptSegment('girl', 'golden hour', true, 'prepend')).toBe('golden hour, girl');
        expect(mergePromptSegment('girl,', 'golden hour,', true, 'prepend')).toBe('golden hour, girl');
        expect(mergePromptSegment('girl', 'golden hour', false)).toBe('girl');
        expect(mergePromptSegment('girl', '   ', true)).toBe('girl');

        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour\nsoft rim light';
        scratchpad.negativeText = 'watermark,\ntext';

        expect(scratchpad.getEffectivePrompt('portrait')).toBe('portrait, golden hour, soft rim light');
        expect(scratchpad.applyToPrompts('portrait', 'blurry')).toEqual({
            prompt: 'portrait, golden hour, soft rim light',
            negative: 'blurry, watermark, text',
        });
        expect(scratchpad.activeSummaryLabel).toBe('Pos+Neg');

        scratchpad.placement = 'prepend';
        expect(scratchpad.getEffectivePrompt('portrait')).toBe('golden hour, soft rim light, portrait');

        scratchpad.positiveEnabled = false;
        expect(scratchpad.hasActivePositive).toBe(false);
        expect(scratchpad.getEffectivePrompt('portrait')).toBe('portrait');
        expect(scratchpad.activeSummaryLabel).toBe('Neg');

        scratchpad.negativeEnabled = false;
        expect(scratchpad.hasAnyActive).toBe(false);
        expect(scratchpad.activeSummaryLabel).toBe('Off');
        expect(scratchpad.applyToPrompts('portrait', 'blurry')).toEqual({
            prompt: 'portrait',
            negative: 'blurry',
        });

        // Text survives toggles so it can act as pure staging notes.
        expect(scratchpad.positiveText).toBe('golden hour\nsoft rim light');
    });

    it('merges scratchpad into the art-style template before placeholder substitution', () => {
        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';

        const plain = api.resolvePromptStrings(baseConfig());
        expect(plain.basePrompt).toBe('portrait of a woman, golden hour');
        expect(plain.baseNegative).toBe('blurry, watermark');
        expect(plain.prompt).toBe('portrait of a woman, golden hour');
        expect(plain.negative).toBe('blurry, watermark');

        // Explicit frozen context wins over the live store.
        const frozen = api.resolvePromptStrings(baseConfig(), {
            positiveText: 'frozen context',
            positiveEnabled: true,
            placement: 'prepend',
        });
        expect(frozen.prompt).toBe('frozen context, portrait of a woman');

        // {prompt} / {negative} inside a custom style receive the merged strings.
        useStylesStore().addCustomStyle({
            name: 'Scratchpad Neon',
            promptTemplate: '{prompt}, neon glow',
            negativeTemplate: '{negative}, dull',
        });
        const styled = api.resolvePromptStrings(baseConfig({ artStyle: 'Scratchpad Neon' }));
        expect(styled.prompt).toBe('portrait of a woman, golden hour, neon glow');
        expect(styled.negative).toBe('blurry, watermark, dull');

        // An explicit empty context disables merging for that call.
        const disabled = api.resolvePromptStrings(baseConfig(), null);
        expect(disabled.prompt).toBe('portrait of a woman');

        // Style thumbnails pass null context, so active scratchpad state can never leak into them.
        const thumbnail = api.resolvePromptStrings(baseConfig({ artStyle: 'Scratchpad Neon' }), null);
        expect(thumbnail.prompt).toBe('portrait of a woman, neon glow');
        expect(thumbnail.negative).toBe('blurry, dull');
        expect(thumbnail.prompt).not.toContain('golden hour');
        expect(thumbnail.negative).not.toContain('watermark');
    });

    it('sends the merged prompt and negative to the proxy/custom backend', async () => {
        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour, soft rim light';
        scratchpad.negativeText = 'watermark';

        const generator = useGeneratorStore();
        generator.config = baseConfig();
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);
        const genSpy = vi.spyOn(api, 'generateImage').mockResolvedValue(new Blob(['png'], { type: 'image/png' }));

        await generator.generate();

        expect(genSpy).toHaveBeenCalledTimes(1);
        const [sentConfig, sentOptions] = genSpy.mock.calls[0];
        expect(sentConfig.prompt).toBe('portrait of a woman');
        expect(sentOptions?.preResolved?.prompt).toBe('portrait of a woman, golden hour, soft rim light');
        expect(sentOptions?.preResolved?.negative).toBe('blurry, watermark');

        const snapshot = generator.promptGroups[0].images[0].snapshot;
        expect(snapshot?.requested.prompt).toBe('portrait of a woman');
        expect(snapshot?.requested.scratchpadPositive).toBe('golden hour, soft rim light');
        expect(snapshot?.requested.scratchpadNegative).toBe('watermark');
        expect(snapshot?.requested.scratchpadPlacement).toBe('append');
        expect(snapshot?.resolved.prompt).toBe('portrait of a woman, golden hour, soft rim light');
        expect(snapshot?.resolved.negative).toBe('blurry, watermark');
        expect(generator.promptGroups[0].config.prompt).toBe('portrait of a woman');

        // Same draft with different scratchpad context forms a separate group.
        scratchpad.positiveText = 'night scene';
        await generator.generate();
        expect(genSpy).toHaveBeenCalledTimes(2);
        expect(generator.promptGroups).toHaveLength(2);
        expect(generator.promptGroups[0].config.scratchpadPositive).toBe('night scene');
    });

    it('sends the merged prompt and negativePrompt to Pollinations Direct', async () => {
        let captured: any = null;
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'pollinations_generate') {
                captured = args.request;
                return { base64: PNG_B64, mimeType: 'image/png' };
            }
            return TOKEN_READY;
        });
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);

        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour\nsoft rim light';
        scratchpad.negativeText = 'watermark';
        scratchpad.placement = 'prepend';

        const pollinations = usePollinationsStore();
        await pollinations.saveToken('pk_test_scratchpad');

        const generator = useGeneratorStore();
        generator.config = baseConfig({ provider: 'pollinations', prompt: '' });
        await generator.generate();

        expect(captured).not.toBeNull();
        expect(captured.prompt).toBe('golden hour, soft rim light');
        expect(captured.negativePrompt).toBe('blurry, watermark');
        expect(generator.lastGenerationError).toBe('');
        expect(generator.promptGroups[0].images[0].snapshot?.requested.prompt).toBe('');
    });

    it('sends the merged prompt to FreeLLMAPI and blocks only when nothing is effective', async () => {
        let captured: any = null;
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'freellm_generate') {
                captured = args.request;
                return {
                    images: [{ base64: PNG_B64, mimeType: 'image/png' }],
                    model: 'flux-test',
                    provider: 'cloudflare',
                    routedVia: 'cloudflare/flux-test',
                };
            }
            return TOKEN_READY;
        });
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);

        const freellm = useFreellmStore();
        await freellm.saveToken('freellm_test_scratchpad');

        const scratchpad = useScratchpadStore();
        const generator = useGeneratorStore();
        generator.config = baseConfig({ provider: 'freellm', prompt: '' });

        // Empty draft and no scratchpad context still blocks.
        await generator.generate();
        expect(generator.lastGenerationError).toContain('Prompt cannot be empty');
        expect(captured).toBeNull();

        // Positive scratchpad alone is enough to generate.
        scratchpad.positiveText = 'golden hour, soft rim light';
        await generator.generate();
        expect(captured.prompt).toBe('golden hour, soft rim light');
        expect(generator.lastGenerationError).toBe('');
    });

    it('merges scratchpad into the HF Spaces payload and resolved snapshot', async () => {
        let captured: any = null;
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'moss_generate') {
                captured = args.request;
                return {
                    images: [{ base64: btoa('WEBPBYTES'), mimeType: 'image/webp', seed: 554433 }],
                    elapsedSeconds: 12,
                    cancelled: false,
                    reachedServer: true,
                };
            }
            return TOKEN_READY;
        });
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);

        const moss = useMossStore();
        await moss.refreshTokenStatus();
        moss.setMode('fast_6step');
        moss.setDimensions(1024, 1024);
        moss.setSeed(-1);
        moss.setBatch(1);

        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour, soft rim light';
        scratchpad.negativeText = 'watermark';

        const generator = useGeneratorStore();
        generator.config = baseConfig({ provider: 'moss' });
        await generator.generate();

        expect(captured).not.toBeNull();
        expect(captured.prompt).toBe('portrait of a woman, golden hour, soft rim light');
        expect(captured.negative).toBe('blurry, watermark');

        const snapshot = generator.promptGroups[0].images[0].snapshot;
        expect(snapshot?.resolved.prompt).toBe('portrait of a woman, golden hour, soft rim light');
        expect(snapshot?.resolved.negative).toBe('blurry, watermark');
        expect(snapshot?.requested.prompt).toBe('portrait of a woman');
        expect(snapshot?.requested.scratchpadPositive).toBe('golden hour, soft rim light');
    });

    it('translates both the Vietnamese draft and the Vietnamese scratchpad before merging', async () => {
        const dictionary: Record<string, string> = {
            'cô gái': 'a girl',
            mờ: 'blurry',
            'ánh hoàng hôn': 'golden hour',
            'hình mờ': 'watermark',
        };
        const translateSpy = vi
            .spyOn(translate, 'translateToEnglish')
            .mockImplementation(async (text: string) => dictionary[text] ?? text);
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);
        const genSpy = vi.spyOn(api, 'generateImage').mockResolvedValue(new Blob(['png'], { type: 'image/png' }));

        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'ánh hoàng hôn';
        scratchpad.negativeText = 'hình mờ';

        const generator = useGeneratorStore();
        generator.config = baseConfig({ prompt: 'cô gái', negative: 'mờ', language: 'vi' });
        await generator.generate();

        expect(translateSpy).toHaveBeenCalledWith('ánh hoàng hôn', 'vi');
        expect(translateSpy).toHaveBeenCalledWith('hình mờ', 'vi');

        const sentOptions = genSpy.mock.calls[0][1];
        expect(sentOptions?.preResolved?.prompt).toBe('a girl, golden hour');
        expect(sentOptions?.preResolved?.negative).toBe('blurry, watermark');

        const snapshot = generator.promptGroups[0].images[0].snapshot;
        expect(snapshot?.requested.prompt).toBe('cô gái');
        expect(snapshot?.requested.scratchpadPositive).toBe('ánh hoàng hôn');
        expect(snapshot?.resolved.prompt).toBe('a girl, golden hour');
        expect(snapshot?.resolved.translatedFromLanguage).toBe('vi');
    });

    it('round-trips scratchpad provenance through PNG metadata without baking it into the draft', async () => {
        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';

        const generator = useGeneratorStore();
        generator.config = baseConfig();
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);
        vi.spyOn(api, 'generateImage').mockResolvedValue(new Blob(['png'], { type: 'image/png' }));

        await generator.generate();

        const group = generator.promptGroups[0];
        const image = group.images[0];
        const entries = buildMetadataEntriesFromSnapshot(image.snapshot, image);
        expect(entries).toEqual(
            expect.arrayContaining([
                ['MOSS_Prompt', 'portrait of a woman'],
                ['MOSS_Negative', 'blurry'],
                ['Perchance_ScratchpadPositive', 'golden hour'],
                ['Perchance_ScratchpadNegative', 'watermark'],
                ['Perchance_ScratchpadPlacement', 'append'],
                ['Perchance_ResolvedPrompt', 'portrait of a woman, golden hour'],
                ['Perchance_ResolvedNegative', 'blurry, watermark'],
            ])
        );

        const record = entriesToInspectedRecord(
            readPngTextChunks(insertPngTextChunks(makeMinimalPng(), entries)),
            'C:\\shots\\portrait.png'
        );
        expect(record?.displayPrompt).toBe('portrait of a woman');
        expect(record?.negativePrompt).toBe('blurry');
        expect(record?.resolvedPrompt).toBe('portrait of a woman, golden hour');
        expect(record?.resolvedNegative).toBe('blurry, watermark');
        expect(record?.scratchpadPositive).toBe('golden hour');
        expect(record?.scratchpadNegative).toBe('watermark');
        expect(record?.scratchpadPlacement).toBe('append');

        // The in-session inspector record carries the same provenance.
        const sessionRecord = buildInspectionRecord(group, image);
        expect(sessionRecord?.displayPrompt).toBe('portrait of a woman');
        expect(sessionRecord?.scratchpadPositive).toBe('golden hour');

        // Restoring only the standalone draft keeps the scratchpad out of the prompt box.
        generator.config.prompt = '';
        generator.config.negative = '';
        generator.applyInspectorSettings(record!);
        expect(generator.config.prompt).toBe('portrait of a woman');
        expect(generator.config.negative).toBe('blurry');
        expect(generator.config.prompt).not.toContain('golden hour');

        generator.applyInspectorPrompt(record!.displayPrompt);
        expect(generator.config.prompt).toBe('portrait of a woman');
    });
});

function makeScratchpadGroup(store: ReturnType<typeof useGeneratorStore>, prompt: string): PromptGroup {
    const snapshot = {
        version: 1 as const,
        provider: 'proxy' as const,
        modelId: 'zimage',
        modelName: 'Z-Image Turbo',
        endpointLabel: 'manh9011.workers.dev',
        requested: {
            prompt,
            negative: 'blurry',
            artStyle: 'No Style',
            language: 'en',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            useSeed: true,
            requestedSeed: 42,
            count: 1,
            scratchpadPositive: 'golden hour',
            scratchpadNegative: 'watermark',
            scratchpadPlacement: 'append' as const,
        },
        resolved: {
            prompt: `${prompt}, golden hour`,
            negative: 'blurry, watermark',
            effectiveGuidanceScale: 7,
        },
        capturedAt: '2026-12-01T10:00:00.000Z',
    };

    return {
        id: 'sp-group',
        sessionId: store.currentSessionId,
        config: {
            provider: 'proxy',
            prompt,
            negative: 'blurry',
            artStyle: 'No Style',
            model: 'zimage',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
            scratchpadPositive: 'golden hour',
            scratchpadNegative: 'watermark',
            scratchpadPlacement: 'append',
        },
        images: [
            {
                id: 'sp-image',
                seed: 42,
                seedSource: 'client',
                path: 'blob:sp-image',
                createdAt: new Date('2026-12-01T10:00:00Z'),
                status: 'completed',
                likes: 0,
                snapshot,
            },
        ],
        createdAt: new Date('2026-12-01T10:00:00Z'),
    };
}

describe('Phase 2: persistent scratchpad UI', () => {
    beforeEach(() => {
        localStorage.clear();
        mountPinia();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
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
        vi.stubGlobal('URL', {
            createObjectURL: vi.fn(() => 'blob:scratchpad-ui-mock'),
            revokeObjectURL: vi.fn(),
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('toggles, clears, and switches placement inside ScratchpadPanel', async () => {
        const scratchpad = useScratchpadStore();
        scratchpad.setOpen(true);
        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';

        const wrapper = mount(ScratchpadPanel);
        await nextTick();

        expect(wrapper.get('[data-testid="scratchpad-status-badge"]').text()).toBe('Pos+Neg');
        expect(wrapper.get('[data-testid="scratchpad-pos-count"]').text()).toBe('11');
        expect((wrapper.get('[data-testid="scratchpad-pos-input"]').element as HTMLTextAreaElement).value)
            .toBe('golden hour');

        // Placement segmented control
        expect(wrapper.get('[data-testid="scratchpad-placement-append"]').classes()).toContain('active');
        await wrapper.get('[data-testid="scratchpad-placement-prepend"]').trigger('click');
        expect(scratchpad.placement).toBe('prepend');
        expect(wrapper.get('[data-testid="scratchpad-placement-prepend"]').classes()).toContain('active');
        await wrapper.get('[data-testid="scratchpad-placement-append"]').trigger('click');
        expect(scratchpad.placement).toBe('append');

        // Enable toggles dim the fields and drive the badge
        await wrapper.get('[data-testid="scratchpad-pos-toggle"]').setValue(false);
        expect(scratchpad.positiveEnabled).toBe(false);
        expect(wrapper.get('[data-testid="scratchpad-pos-input"]').classes()).toContain('dimmed');
        expect(wrapper.get('[data-testid="scratchpad-status-badge"]').text()).toBe('Neg');
        await wrapper.get('[data-testid="scratchpad-neg-toggle"]').setValue(false);
        expect(scratchpad.negativeEnabled).toBe(false);
        expect(wrapper.get('[data-testid="scratchpad-status-badge"]').text()).toBe('Off');

        // Per-field clears
        await wrapper.get('[data-testid="scratchpad-neg-clear"]').trigger('click');
        expect(scratchpad.negativeText).toBe('');
        await wrapper.get('[data-testid="scratchpad-pos-clear"]').trigger('click');
        expect(scratchpad.positiveText).toBe('');

        // Clear all appears only while text exists
        expect(wrapper.find('[data-testid="scratchpad-clear-all"]').exists()).toBe(false);
        scratchpad.positiveText = 'rim light';
        scratchpad.negativeText = 'text';
        await nextTick();
        await wrapper.get('[data-testid="scratchpad-clear-all"]').trigger('click');
        expect(scratchpad.positiveText).toBe('');
        expect(scratchpad.negativeText).toBe('');

        // Hide closes the panel
        await wrapper.get('[data-testid="scratchpad-hide-btn"]').trigger('click');
        expect(scratchpad.isOpen).toBe(false);
        await nextTick();
        expect(wrapper.find('[data-testid="scratchpad-pos-input"]').exists()).toBe(false);
    });

    it('requires confirmation before clearing from the embedded Scratchpad workspace editor', async () => {
        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';
        confirmRequireMock.mockClear();

        const wrapper = mount(ScratchpadWorkspace, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        await wrapper.get('[data-testid="scratchpad-clear-all"]').trigger('click');
        expect(scratchpad.positiveText).toBe('golden hour');
        expect(scratchpad.negativeText).toBe('watermark');
        expect(confirmRequireMock).toHaveBeenCalledTimes(1);
        confirmRequireMock.mock.calls[0][0].accept();
        expect(scratchpad.positiveText).toBe('');
        expect(scratchpad.negativeText).toBe('');
    });

    it('shows a fresh error status after a credential refresh failure instead of stale saved state', async () => {
        const freellm = useFreellmStore();
        const pollinations = usePollinationsStore();
        const moss = useMossStore();
        const wrapper = mount(SettingsWorkspace, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { ModelManager: true },
            },
        });
        await flushPromises();

        freellm.tokenStatus.configured = true;
        pollinations.tokenStatus.configured = true;
        moss.tokenStatus.configured = true;
        const freellmRefresh = vi.spyOn(freellm, 'refreshTokenStatus')
            .mockResolvedValueOnce({ configured: true, source: 'credential_manager', keyringAvailable: true })
            .mockResolvedValueOnce(null);
        vi.spyOn(pollinations, 'refreshTokenStatus').mockResolvedValue({
            configured: true, source: 'credential_manager', keyringAvailable: true,
        });
        vi.spyOn(moss, 'refreshTokenStatus').mockResolvedValue({
            configured: true, source: 'credential_manager', keyringAvailable: true,
        });

        await wrapper.get('[data-testid="settings-check-status"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="settings-provider-freellm"] [data-testid="settings-provider-status"]')
            .text()).toBe('Credential saved');

        await wrapper.get('[data-testid="settings-check-status"]').trigger('click');
        await flushPromises();
        expect(freellmRefresh).toHaveBeenCalledTimes(2);
        expect(wrapper.get('[data-testid="settings-provider-freellm"] [data-testid="settings-provider-status"]')
            .text()).toBe('Could not check');
        expect(wrapper.get('[data-testid="settings-status"]').text()).toContain('Some saved credential statuses could not be read');
    });

    it('explains when negative context is not sent or is auto-translated', async () => {
        const scratchpad = useScratchpadStore();
        const store = useGeneratorStore();
        const moss = useMossStore();
        scratchpad.setOpen(true);
        scratchpad.negativeText = 'watermark';

        store.config.provider = 'freellm';
        const freellmPanel = mount(ScratchpadPanel);
        await nextTick();
        expect(freellmPanel.get('[data-testid="scratchpad-neg-hint"]').text()).toContain('Ignored by FreeLLMAPI');
        freellmPanel.unmount();

        store.config.provider = 'moss';
        moss.setMode('fast_6step');
        const mossPanel = mount(ScratchpadPanel);
        await nextTick();
        expect(mossPanel.get('[data-testid="scratchpad-neg-hint"]').text()).toContain('Locked in Draft/Fast mode');
        mossPanel.unmount();

        store.config.provider = 'proxy';
        store.config.language = 'vi';
        const viPanel = mount(ScratchpadPanel);
        await nextTick();
        expect(viPanel.text()).toContain('auto-translated from VI');
        expect(viPanel.find('[data-testid="scratchpad-neg-hint"]').exists()).toBe(false);
    });

    it('keeps the scratchpad panel out of Create and links the top-bar summary to the Scratchpad workspace', async () => {
        vi.stubGlobal('ResizeObserver', class {
            observe() {}
            unobserve() {}
            disconnect() {}
        });

        const scratchpad = useScratchpadStore();
        const app = mount(App, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        // The Create main area is preview-first: no scratchpad tray, no header pill.
        const mainArea = app.get('.main-area');
        expect(mainArea.find('[data-testid="scratchpad-pos-input"]').exists()).toBe(false);
        expect(app.find('[data-testid="header-scratchpad-btn"]').exists()).toBe(false);

        const summary = app.get('[data-testid="scratchpad-summary"]');
        expect(summary.text()).toContain('Scratchpad off (Off)');

        scratchpad.positiveText = 'golden hour';
        await flushPromises();
        expect(summary.text()).toContain('Scratchpad on (Pos)');

        await app.get('[data-testid="scratchpad-edit-btn"]').trigger('click');
        await flushPromises();

        expect(app.get('[data-testid="workspace-scratchpad"]').attributes('style') ?? '')
            .not.toContain('display: none');
        expect(app.get('[data-testid="workspace-create"]').attributes('style') ?? '').toContain('display: none');
        expect(app.get('[data-testid="workspace-scratchpad"] [data-testid="scratchpad-pos-input"]').element)
            .toBeTruthy();

        // The summary is read-only: content survives and isOpen never toggles.
        expect(scratchpad.positiveText).toBe('golden hour');
        expect(scratchpad.isOpen).toBe(false);
    });

    it('shows merged draft and scratchpad tokens in the ControlPanel preview and unblocks pre-flight', async () => {
        const scratchpad = useScratchpadStore();
        const store = useGeneratorStore();
        const freellm = useFreellmStore();

        invokeMock.mockResolvedValue(TOKEN_READY);
        await freellm.saveToken('freellm-scratchpad-ui');

        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';
        store.config.provider = 'freellm';
        store.config.prompt = '';
        store.config.negative = 'blurry';
        store.config.artStyle = 'No Style';

        const panel = mount(ControlPanel, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { teleport: true },
            },
        });
        await flushPromises();

        // Positive scratchpad alone satisfies the prompt gate.
        expect(panel.find('[data-testid="freellm-block-banner"]').exists()).toBe(false);

        // Prompt rows are comfortable again and the ControlPanel no longer duplicates the
        // scratchpad trigger (the App header pill is the single affordance).
        expect(panel.get('[data-testid="positive-prompt-input"]').attributes('rows')).toBe('3');
        expect(panel.get('[data-testid="negative-prompt-input"]').attributes('rows')).toBe('2');
        expect(panel.find('[data-testid="control-scratchpad-btn"]').exists()).toBe(false);
        expect(panel.find('.scratchpad-trigger').exists()).toBe(false);

        scratchpad.positiveText = '';
        await nextTick();
        expect(panel.get('[data-testid="freellm-block-banner"]').text()).toContain('Prompt cannot be empty');

        // Restore context and open the expand dialog.
        scratchpad.positiveText = 'golden hour';
        store.config.prompt = 'portrait';
        await nextTick();

        await panel.get('[data-testid="expand-prompt-btn"]').trigger('click');
        await flushPromises();

        const previews = panel.findAll('.preview-box');
        expect(previews.length).toBeGreaterThanOrEqual(2);

        expect(previews[0].text()).toBe('portrait, golden hour');
        expect(previews[0].html()).toContain('<span class="highlight">portrait</span>');
        expect(previews[0].html()).toContain('<span class="highlight-scratchpad">golden hour</span>');

        expect(previews[1].text()).toBe('blurry, watermark');
        expect(previews[1].html()).toContain('<span class="highlight">blurry</span>');
        expect(previews[1].html()).toContain('<span class="highlight-scratchpad">watermark</span>');
    });

    it('renders scratchpad provenance in SavedPromptDock details without polluting Use as draft', async () => {
        const store = useGeneratorStore();
        const group = makeScratchpadGroup(store, 'portrait of a woman');
        store.promptGroups = [group];
        store.selectGroup(group);

        const dock = mount(SavedPromptDock, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { teleport: true },
            },
        });
        await flushPromises();

        expect(dock.get('[data-testid="saved-prompt-text"]').text()).toContain('portrait of a woman');

        await dock.get('[data-testid="toggle-details"]').trigger('click');
        await flushPromises();

        const details = dock.get('[data-testid="dock-details"]');
        expect(details.text()).toContain('Scratchpad (+)');
        expect(details.text()).toContain('Scratchpad (-)');
        expect(dock.get('[data-testid="dock-scratchpad-positive"]').text()).toBe('golden hour');
        expect(dock.get('[data-testid="dock-scratchpad-negative"]').text()).toBe('watermark');
        expect(dock.get('[data-testid="dock-resolved-negative"]').text()).toBe('blurry, watermark');

        await dock.get('[data-testid="use-as-draft"]').trigger('click');
        expect(confirmRequireMock).toHaveBeenCalledTimes(1);
        confirmRequireMock.mock.calls[0][0].accept();

        expect(store.config.prompt).toBe('portrait of a woman');
        expect(store.config.prompt).not.toContain('golden hour');
        // Prompt-only restore leaves the negative draft untouched (no scratchpad leakage either way).
        expect(store.config.negative).toBe('');
    });

    it('shows a compact scratchpad block in the BrowseImagesView inspector', async () => {
        const store = useGeneratorStore();
        const group = makeScratchpadGroup(store, 'portrait of a woman');
        store.promptGroups = [group];

        const browse = mount(BrowseImagesView, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        const block = browse.get('[data-testid="browse-scratchpad-block"]');
        expect(block.text()).toContain('golden hour');
        expect(block.text()).toContain('watermark');
        expect(block.text()).toContain('append');
    });
});
