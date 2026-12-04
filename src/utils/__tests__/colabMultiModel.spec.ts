import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import App from '../../App.vue';
import { useThemeStore } from '../../stores/themeStore';
import { localStoragePlugin } from '../persistencePlugin';
import {
    COLAB_JANKU_NOTEBOOK_URL,
    COLAB_MOSS_MODEL_ID,
    COLAB_MOSS_NOTEBOOK_URL,
    COLAB_NOTEBOOK_DEFAULT_MODEL_ID,
    COLAB_PEPPER0_MODEL_ID,
    COLAB_REGISTRY_VERSION,
    normalizeMossLoraFilename,
    validateColabDescriptor,
} from '../colabRegistry';
import { useModelsStore } from '../../stores/modelsStore';
import { getModelSampleImageCapability, useGeneratorStore } from '../../stores/generatorStore';
import { useScratchpadStore } from '../../stores/scratchpadStore';
import { resolveActiveImageTarget } from '../imageTarget';
import { resolvePromptProfile, PROFILE_KEYS } from '../promptProfiles';
import { buildMetadataEntriesFromSnapshot, entriesToInspectedRecord } from '../pngMetadata';
import { MOSS_CANONICAL_MODEL } from '../mossLogic';
import * as imageCache from '../imageCache';
import ControlPanel from '../../components/ControlPanel.vue';

const invokeMock = vi.fn();
const listenMock = vi.fn(async () => () => {});
const toastAdd = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: () => listenMock(),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: toastAdd }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

function setupDomEnv() {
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
}

function setViewport(width: number, height: number) {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
    Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
    window.dispatchEvent(new Event('resize'));
}

async function mountControlPanel(modelId: string) {
    const genStore = useGeneratorStore();
    genStore.config.provider = 'proxy';
    genStore.config.model = modelId;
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

async function prepare(wrapper: ReturnType<typeof mount>) {
    await wrapper.get('[data-testid="colab-handoff-btn"]').trigger('click');
    await flushPromises();
    // A Vietnamese draft also awaits the dynamically imported translation module.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flushPromises();
}

function fieldValue(wrapper: ReturnType<typeof mount>, key: string): string {
    return wrapper.get(`[data-testid="colab-field-${key}"] .field-value`).attributes('title') ?? '';
}

describe('manual Colab notebook workflow', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        invokeMock.mockReset();
        listenMock.mockClear();
        toastAdd.mockReset();
        setupDomEnv();
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
        if (!URL.createObjectURL) {
            URL.createObjectURL = vi.fn(() => 'blob:mock-imported');
        }
    });

    afterEach(() => {
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('keeps the built-in model as the fresh app default and MOSS as the notebook default', () => {
        const generator = useGeneratorStore();
        const models = useModelsStore();

        expect(generator.config.model).toBe('zimage');
        expect(models.colabActiveModelId).toBe(COLAB_NOTEBOOK_DEFAULT_MODEL_ID);
        expect(COLAB_NOTEBOOK_DEFAULT_MODEL_ID).toBe(COLAB_MOSS_MODEL_ID);
    });

    it('validates notebook descriptors and rejects unsupported adapters, versions, and unsafe L2 LoRAs', () => {
        expect(COLAB_REGISTRY_VERSION).toBe(1);
        const valid = validateColabDescriptor({
            schemaVersion: 1,
            id: COLAB_MOSS_MODEL_ID,
            adapterId: 'comfy_moss_image',
        });
        expect(valid.id).toBe(COLAB_MOSS_MODEL_ID);
        expect(valid.referenceImage.maxReferenceImages).toBe(1);

        expect(() => validateColabDescriptor({ schemaVersion: 2, id: COLAB_MOSS_MODEL_ID })).toThrow();
        expect(() => validateColabDescriptor({ schemaVersion: 1, id: 'evil-model', adapterId: 'comfy_moss_image' })).toThrow();
        expect(() => validateColabDescriptor({ schemaVersion: 1, id: COLAB_MOSS_MODEL_ID, adapterId: 'eval_code' })).toThrow();

        expect(normalizeMossLoraFilename('custom_character_v1.safetensors')).toEqual({
            valid: true,
            normalized: 'custom_character_v1.safetensors',
        });
        expect(normalizeMossLoraFilename('https://example.com/a.safetensors').valid).toBe(false);
        expect(normalizeMossLoraFilename('../escape.safetensors').valid).toBe(false);
        expect(normalizeMossLoraFilename('model.ckpt').valid).toBe(false);
    });

    it('preserves user prompts, scratchpad, and independent per-model settings across JANKU <-> MOSS switches', async () => {
        const modelsStore = useModelsStore();
        await modelsStore.initColabEnvironment();
        const genStore = useGeneratorStore();
        const scratchpad = useScratchpadStore();

        genStore.config.prompt = 'a quiet courtyard in rain';
        genStore.config.negative = 'watermark';
        genStore.config.artStyle = 'Watercolor';
        scratchpad.positiveText = 'soft natural light';

        genStore.selectProxyModel(COLAB_PEPPER0_MODEL_ID);
        genStore.config.guidanceScale = 6.5;
        genStore.config.steps = 38;
        genStore.config.loraStrength = 0.85;
        genStore.saveColabModelSettings(COLAB_PEPPER0_MODEL_ID);

        genStore.selectProxyModel(COLAB_MOSS_MODEL_ID);
        expect(genStore.config.prompt).toBe('a quiet courtyard in rain');
        expect(genStore.config.negative).toBe('watermark');
        expect(genStore.config.artStyle).toBe('Watercolor');
        expect(scratchpad.positiveText).toBe('soft natural light');
        expect(genStore.config.guidanceScale).toBe(3.0);
        expect(genStore.config.mossVariant).toBe('sft');
        expect(genStore.config.samplerName).toBe('euler');
        expect(genStore.config.scheduler).toBe('simple');
        expect(genStore.config.enableSlg).toBe(true);

        genStore.config.mossVariant = 'base';
        genStore.config.guidanceScale = 4.0;
        genStore.config.samplerName = 'dpmpp_2m';
        genStore.saveColabModelSettings(COLAB_MOSS_MODEL_ID);

        genStore.selectProxyModel(COLAB_PEPPER0_MODEL_ID);
        expect(genStore.config.guidanceScale).toBe(6.5);
        expect(genStore.config.steps).toBe(38);
        expect(genStore.config.loraStrength).toBe(0.85);
        expect(genStore.config.prompt).toBe('a quiet courtyard in rain');

        genStore.selectProxyModel(COLAB_MOSS_MODEL_ID);
        expect(genStore.config.mossVariant).toBe('base');
        expect(genStore.config.guidanceScale).toBe(4.0);
        expect(genStore.config.samplerName).toBe('dpmpp_2m');
    });

    it('renders the MOSS text-to-image notebook fields with the exact contract keys and the L2 LoRA guard', async () => {
        const genStore = useGeneratorStore();
        genStore.config.prompt = 'ceramic mug on wooden desk';
        genStore.config.negative = 'blurry';
        genStore.config.artStyle = 'No Style';
        const cp = await mountControlPanel(COLAB_MOSS_MODEL_ID);

        expect(getModelSampleImageCapability(genStore.config).maxReferenceImages).toBe(1);
        expect(cp.find('[data-testid="colab-notebook-panel"]').exists()).toBe(true);
        expect(cp.get('[data-testid="colab-notebook-panel"]').text()).toContain('Colab notebook');
        expect(cp.text()).toContain('Colab MOSS-Image');
        expect(cp.get('[data-testid="colab-manual-badge"]').text()).toContain('Manual');
        expect(cp.get('[data-testid="colab-notebook-steps"]').findAll('li')).toHaveLength(6);
        expect(cp.get('[data-testid="colab-open-notebook"]').attributes('href')).toBe(COLAB_MOSS_NOTEBOOK_URL);

        // The retired bridge controls never render for a notebook model.
        expect(cp.find('[data-testid="colab-status-bar"]').exists()).toBe(false);
        expect(cp.find('[data-testid="pepper0-civitai-hint"]').exists()).toBe(false);
        expect(cp.find('[data-testid="colab-import-btn"]').exists()).toBe(true);

        await prepare(cp);
        expect(genStore.lastColabHandoff?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(genStore.lastColabHandoff?.workflow).toBe('moss_t2i');
        expect(genStore.lastColabHandoff?.verified).toBe(true);

        const expectedKeys = [
            'MODEL_CHOICE',
            'PROMPT',
            'NEGATIVE_PROMPT',
            'WIDTH',
            'HEIGHT',
            'LORA_FILENAME',
            'LORA_STRENGTH',
            'STEPS',
            'CFG',
            'SAMPLER_NAME',
            'SCHEDULER',
            'SEED',
            'ENABLE_SLG',
            'AUTO_DOWNLOAD',
        ];
        for (const key of expectedKeys) {
            expect(cp.find(`[data-testid="colab-field-${key}"]`).exists(), key).toBe(true);
        }
        expect(cp.find('[data-testid="colab-parameters-block"]').exists()).toBe(false);
        expect(fieldValue(cp, 'MODEL_CHOICE')).toBe('SFT (instruction-tuned)');
        expect(fieldValue(cp, 'AUTO_DOWNLOAD')).toBe('True');
        expect(fieldValue(cp, 'PROMPT')).toBe('ceramic mug on wooden desk');

        const loraInput = cp.get('[data-testid="moss-colab-lora-input"]');
        await loraInput.setValue('https://bad.invalid/evil.ckpt');
        await flushPromises();
        expect(cp.get('[data-testid="moss-colab-lora-error"]').text()).toContain('.safetensors');
    });

    it('renders the MOSS edit notebook fields without size, sampler, scheduler or SLG', async () => {
        const genStore = useGeneratorStore();
        genStore.config.prompt = 'change the cup to cobalt blue';
        genStore.config.artStyle = 'No Style';
        genStore.sampleFolderFiles = [
            { path: 'C:\\samples\\desk.png', fileName: 'desk.png', mimeType: 'image/png', sizeBytes: 10 },
        ];
        const cp = await mountControlPanel(COLAB_MOSS_MODEL_ID);

        await prepare(cp);
        const bundle = genStore.lastColabHandoff;
        expect(bundle?.workflow).toBe('moss_edit');
        expect(bundle?.notes.join(' ')).toContain('desk.png');
        expect(bundle?.fields.map((field) => field.key)).toEqual([
            'UPLOAD_SOURCE_IMAGE',
            'MODEL_CHOICE',
            'EDIT_INSTRUCTION',
            'NEGATIVE_PROMPT',
            'LORA_FILENAME',
            'LORA_STRENGTH',
            'STEPS',
            'CFG',
            'SEED',
            'AUTO_DOWNLOAD',
        ]);
        for (const key of ['WIDTH', 'HEIGHT', 'SAMPLER_NAME', 'SCHEDULER', 'ENABLE_SLG']) {
            expect(cp.find(`[data-testid="colab-field-${key}"]`).exists(), key).toBe(false);
        }
        expect(fieldValue(cp, 'UPLOAD_SOURCE_IMAGE')).toBe('True');
        expect(fieldValue(cp, 'EDIT_INSTRUCTION')).toBe('change the cup to cobalt blue');
    });

    it('marks JANKU as unverified with its note and a full parameter block', async () => {
        const genStore = useGeneratorStore();
        genStore.config.prompt = 'a paper lantern';
        const cp = await mountControlPanel(COLAB_PEPPER0_MODEL_ID);

        expect(cp.get('[data-testid="colab-unverified-badge"]').text()).toContain('Unverified');
        expect(cp.get('[data-testid="colab-open-notebook"]').attributes('href')).toBe(COLAB_JANKU_NOTEBOOK_URL);

        await prepare(cp);
        expect(genStore.lastColabHandoff?.verified).toBe(false);
        expect(cp.get('[data-testid="colab-handoff-notes"]').text()).toContain(
            'These field names have not been checked against the JANKU notebook.'
        );
        expect(cp.find('[data-testid="colab-field-positive_prompt"]').exists()).toBe(true);
        expect(cp.find('[data-testid="colab-field-MODEL_CHOICE"]').exists()).toBe(false);

        const block = cp.get('[data-testid="colab-parameters-block"]');
        expect(block.text()).toContain('positive_prompt');
        expect(block.text()).toContain('seed = 0');
        expect(block.find('[data-testid="colab-copy-block"]').exists()).toBe(true);
    });

    it('sends SEED 0 as random with its warning and keeps a positive fixed seed unchanged', async () => {
        const genStore = useGeneratorStore();
        genStore.config.useSeed = true;
        genStore.config.seed = 0;
        const cp = await mountControlPanel(COLAB_MOSS_MODEL_ID);

        await prepare(cp);
        expect(fieldValue(cp, 'SEED')).toBe('0');
        expect(genStore.lastColabHandoff?.seedMode).toBe('random');
        expect(cp.get('[data-testid="colab-handoff-warnings"]').text()).toContain('0 means random');
        expect(cp.get('[data-testid="colab-field-SEED"]').text()).toContain('cannot know the effective seed');

        genStore.config.seed = 1234;
        await prepare(cp);
        expect(fieldValue(cp, 'SEED')).toBe('1234');
        expect(genStore.lastColabHandoff?.seedMode).toBe('fixed');
        expect(cp.find('[data-testid="colab-handoff-warnings"]').exists()).toBe(false);
    });

    it('warns about out-of-range steps without silently changing the value', async () => {
        const genStore = useGeneratorStore();
        genStore.config.steps = 75;
        const cp = await mountControlPanel(COLAB_MOSS_MODEL_ID);

        await prepare(cp);
        expect(fieldValue(cp, 'STEPS')).toBe('75');
        expect(cp.get('[data-testid="colab-handoff-warnings"]').text()).toContain('10 to 50');
        expect(cp.get('[data-testid="colab-field-STEPS"]').text()).toContain('10 to 50');
        expect(genStore.lastColabHandoff?.fields.find((field) => field.key === 'STEPS')?.value).toBe('75');
    });

    it('keeps multiline prompts with newlines and offers a single-line copy value', async () => {
        const genStore = useGeneratorStore();
        genStore.config.prompt = 'line one\nline two';
        genStore.config.artStyle = 'No Style';
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        const cp = await mountControlPanel(COLAB_MOSS_MODEL_ID);

        await prepare(cp);
        expect(fieldValue(cp, 'PROMPT')).toBe('line one\nline two');
        const singleLine = cp.get('[data-testid="colab-copy-single-PROMPT"]');
        await singleLine.trigger('click');
        await flushPromises();
        expect(writeText).toHaveBeenCalledWith('line one, line two');
    });

    it('passes a Unicode prompt through unchanged', async () => {
        const genStore = useGeneratorStore();
        const prompt = 'Привет, 世界, Tiếng Việt, Emoji 🎨';
        genStore.config.prompt = prompt;
        genStore.config.artStyle = 'No Style';
        const cp = await mountControlPanel(COLAB_MOSS_MODEL_ID);

        await prepare(cp);
        expect(fieldValue(cp, 'PROMPT')).toBe(prompt);
        expect(genStore.lastColabHandoff?.fields.find((field) => field.key === 'PROMPT')?.value).toBe(prompt);
    });

    it('preserves the draft, translation, scratchpad, style and per-model settings when preparing a handoff', async () => {
        const fetchMock = vi.fn(async () => ({
            ok: true,
            json: async () => [[['translated text']]],
        }));
        vi.stubGlobal('fetch', fetchMock);
        const genStore = useGeneratorStore();
        const scratchpad = useScratchpadStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        genStore.config.prompt = 'đèn lồng';
        genStore.config.negative = 'mờ';
        genStore.config.language = 'vi';
        genStore.config.artStyle = 'Watercolor';
        genStore.config.guidanceScale = 6.5;
        genStore.config.steps = 38;
        scratchpad.positiveText = 'soft light';
        genStore.saveColabModelSettings(COLAB_PEPPER0_MODEL_ID);

        const cp = await mountControlPanel(COLAB_PEPPER0_MODEL_ID);
        const prepareSpy = vi.spyOn(genStore, 'prepareColabHandoff');
        await prepare(cp);
        expect(prepareSpy).toHaveBeenCalled();
        const actionResult = prepareSpy.mock.results[0]?.value as Promise<unknown> | undefined;
        await expect(actionResult).resolves.toBeTruthy();

        const bundle = genStore.lastColabHandoff;
        expect(bundle).not.toBeNull();
        expect(bundle?.fields.find((field) => field.key === 'positive_prompt')?.value).toContain('translated text');
        expect(bundle?.fields.find((field) => field.key === 'negative_prompt')?.value).toContain('translated text');
        expect(fetchMock).toHaveBeenCalled();
        expect(genStore.config.prompt).toBe('đèn lồng');
        expect(genStore.config.negative).toBe('mờ');
        expect(genStore.config.language).toBe('vi');
        expect(genStore.config.artStyle).toBe('Watercolor');
        expect(genStore.config.guidanceScale).toBe(6.5);
        expect(genStore.config.steps).toBe(38);
        expect(genStore.colabModelSettings[COLAB_PEPPER0_MODEL_ID].guidanceScale).toBe(6.5);
        expect(scratchpad.positiveText).toBe('soft light');
        vi.unstubAllGlobals();
    });

    it('prepares the handoff on Generate without a prompt group, HTTP call or error toast', async () => {
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
        const originalScroll = (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
        const scrollSpy = vi.fn();
        (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = scrollSpy;
        const genStore = useGeneratorStore();
        const cp = await mountControlPanel(COLAB_MOSS_MODEL_ID);
        genStore.config.prompt = 'a small test lantern';
        genStore.config.count = 1;
        invokeMock.mockClear();
        toastAdd.mockClear();

        await cp.get('[data-testid="generate-btn"]').trigger('click');
        await flushPromises();

        expect(genStore.promptGroups).toHaveLength(0);
        expect(genStore.lastColabHandoff?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(genStore.lastGenerationError).toBe('');
        expect(invokeMock).not.toHaveBeenCalledWith('custom_http_request', expect.anything());
        const invokedCommands = invokeMock.mock.calls.map(([cmd]) => cmd);
        expect(invokedCommands).not.toContain('colab_start_server');
        expect(invokedCommands).not.toContain('colab_stop_server');
        expect(toastAdd.mock.calls.some(([options]) => options?.severity === 'error')).toBe(false);
        const info = toastAdd.mock.calls.find(([options]) => options?.severity === 'info');
        expect(info?.[0]?.summary).toBe('Notebook values prepared');
        expect(info?.[0]?.detail).toContain('Nothing was sent to Colab');
        expect(scrollSpy).toHaveBeenCalled();

        if (originalScroll === undefined) {
            delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
        } else {
            (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = originalScroll;
        }
    });

    it('resolves a separate prompt profile and keeps notebook MOSS PNG metadata distinct from HF Space MOSS', async () => {
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);
        const modelsStore = useModelsStore();
        await modelsStore.initColabEnvironment();
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.mossVariant = 'base';
        genStore.config.samplerName = 'dpmpp_2m';
        genStore.config.scheduler = 'karras';
        genStore.config.enableSlg = false;

        const target = resolveActiveImageTarget();
        expect(target.profileKey).toBe(PROFILE_KEYS.colabMoss);
        expect(resolvePromptProfile(target).id).toBe(PROFILE_KEYS.colabMoss);

        const bundle = await genStore.prepareColabHandoff();
        const pngHeader = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
        const imported = await genStore.importExternalImages(
            [{ name: 'moss_test.png', mimeType: 'image/png', base64: btoa(String.fromCharCode(...pngHeader)) }],
            { handoff: bundle, confirmHandoff: true, seed: null }
        );
        expect(imported).toBe(1);
        const img = genStore.selectedImage!;
        expect(img.snapshot?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(img.snapshot?.provenance).toBe('user_confirmed');

        const entries = buildMetadataEntriesFromSnapshot(img.snapshot, img);
        // Imported provenance must not be laundered into app-authored export metadata.
        expect(entries).toEqual([]);

        // A generated notebook snapshot has no provenance and still embeds its metadata.
        const generatedSnapshot = { ...img.snapshot!, provenance: undefined, metadataNote: undefined };
        const generatedEntries = buildMetadataEntriesFromSnapshot(generatedSnapshot, img);
        // Simulate external inspection when model name looks like MOSS: must stay provider='proxy'
        const entriesWithMossName: [string, string][] = generatedEntries.map(([k, v]) =>
            k === 'MOSS_Model' ? [k, MOSS_CANONICAL_MODEL] : [k, v]
        );
        const inspected = entriesToInspectedRecord(entriesWithMossName, 'moss_test.png');
        expect(inspected?.provider).toBe('proxy');
        expect(inspected?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(inspected?.colabVariant).toBe('base');
        expect(inspected?.samplerName).toBe('dpmpp_2m');
        expect(inspected?.scheduler).toBe('karras');
        expect(inspected?.enableSlg).toBe(false);
    });

    it('serializes shared GPU work and holds the 1280x860 and 1024x720 bounded-pane layout', async () => {
        const modelsStore = useModelsStore();
        await modelsStore.initColabEnvironment();

        const events: string[] = [];
        let activeCount = 0;
        let maxActive = 0;
        const job = (name: string) =>
            modelsStore.runWithColabLock(async () => {
                activeCount += 1;
                maxActive = Math.max(maxActive, activeCount);
                events.push(`${name}:start`);
                await new Promise((r) => setTimeout(r, 15));
                events.push(`${name}:end`);
                activeCount -= 1;
            });

        await Promise.all([job('first'), job('second')]);
        expect(maxActive).toBe(1);
        expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'test notebook layout prompt';
        genStore.config.count = 1;

        const themeStore = useThemeStore();
        for (const [w, h, pref] of [
            [1280, 860, 'light'] as const,
            [1024, 720, 'dark'] as const,
        ]) {
            setViewport(w, h);
            themeStore.setPreference(pref);

            const appWrapper = mount(App, {
                global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
            });
            await flushPromises();
            const adv = appWrapper.get('[data-testid="advanced-settings"]').element as HTMLDetailsElement;
            expect(adv.open).toBe(false);
            expect(appWrapper.get('[data-testid="generate-btn"]').isVisible()).toBe(true);
            const panel = appWrapper.get('[data-testid="colab-notebook-panel"]');
            expect(panel.element.closest('.control-section')).toBeTruthy();
            expect(appWrapper.get('[data-testid="colab-handoff-btn"]').isVisible()).toBe(true);
            appWrapper.unmount();
        }
    });
});
