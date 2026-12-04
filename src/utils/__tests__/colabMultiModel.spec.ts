import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import App from '../../App.vue';
import { useThemeStore } from '../../stores/themeStore';
import { localStoragePlugin } from '../persistencePlugin';
import {
    COLAB_MOSS_MODEL_ID,
    COLAB_PEPPER0_MODEL_ID,
    COLAB_REGISTRY_VERSION,
    buildColabNotebookHandoff,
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
import ModelManager from '../../components/ModelManager.vue';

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

describe('Colab multi-model registry, MOSS adapter controls, and Free-Tier handoff', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        listenMock.mockClear();
        setupDomEnv();
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
        if (!URL.createObjectURL) {
            URL.createObjectURL = vi.fn(() => 'blob:mock-imported');
        }
    });

    it('validates registry descriptors and rejects unsupported adapters, versions, and unsafe L2 LoRAs', () => {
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

        // Customize JANKU settings
        genStore.selectProxyModel(COLAB_PEPPER0_MODEL_ID);
        genStore.config.guidanceScale = 6.5;
        genStore.config.steps = 38;
        genStore.config.loraStrength = 0.85;
        genStore.saveColabModelSettings(COLAB_PEPPER0_MODEL_ID);

        // Switch to MOSS Colab -> gets MOSS defaults while keeping prompt/scratchpad intact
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

        // Customize MOSS settings
        genStore.config.mossVariant = 'base';
        genStore.config.guidanceScale = 4.0;
        genStore.config.samplerName = 'dpmpp_2m';
        genStore.saveColabModelSettings(COLAB_MOSS_MODEL_ID);

        // Switch back to JANKU -> restores custom JANKU tuning without touching prompt
        genStore.selectProxyModel(COLAB_PEPPER0_MODEL_ID);
        expect(genStore.config.guidanceScale).toBe(6.5);
        expect(genStore.config.steps).toBe(38);
        expect(genStore.config.loraStrength).toBe(0.85);
        expect(genStore.config.prompt).toBe('a quiet courtyard in rain');

        // Back to MOSS -> restores custom MOSS tuning
        genStore.selectProxyModel(COLAB_MOSS_MODEL_ID);
        expect(genStore.config.mossVariant).toBe('base');
        expect(genStore.config.guidanceScale).toBe(4.0);
        expect(genStore.config.samplerName).toBe('dpmpp_2m');
    });

    it('renders dynamic MOSS controls, Ref Img sample capability, L2 validation, and Free-Tier handoff in Create', async () => {
        const modelsStore = useModelsStore();
        await modelsStore.initColabEnvironment();
        const genStore = useGeneratorStore();
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'ceramic mug on wooden desk';

        expect(getModelSampleImageCapability(genStore.config).maxReferenceImages).toBe(1);

        const cp = mount(ControlPanel, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { teleport: true },
            },
        });
        await flushPromises();

        // Civitai hint is JANKU-only
        expect(cp.find('[data-testid="pepper0-civitai-hint"]').exists()).toBe(false);
        expect(cp.find('[data-testid="sample-folder-control"]').exists()).toBe(true);
        expect(cp.find('[data-testid="moss-colab-variant"]').exists()).toBe(true);
        expect(cp.find('[data-testid="moss-colab-sampler"]').exists()).toBe(true);
        expect(cp.find('[data-testid="moss-colab-scheduler"]').exists()).toBe(true);
        expect(cp.find('[data-testid="moss-colab-slg"]').exists()).toBe(true);
        expect(cp.find('[data-testid="moss-colab-lora-input"]').exists()).toBe(true);

        // Invalid L2 LoRA rejects URLs immediately
        const loraInput = cp.get('[data-testid="moss-colab-lora-input"]');
        await loraInput.setValue('https://bad.invalid/evil.ckpt');
        await flushPromises();
        expect(cp.get('[data-testid="moss-colab-lora-error"]').text()).toContain('.safetensors');

        // Prepare Free-Tier handoff bundle cleanly
        await cp.get('[data-testid="colab-handoff-btn"]').trigger('click');
        await flushPromises();
        expect(genStore.lastColabHandoff?.modelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(cp.get('[data-testid="colab-handoff-preview"]').text()).toContain('MODEL_CHOICE = "SFT (instruction-tuned)"');

        // Clicking Generate in Free-Tier mode routes to Notebook Handoff without headless :2504 HTTP requests
        invokeMock.mockClear();
        await cp.get('[data-testid="generate-btn"]').trigger('click');
        await flushPromises();
        expect(invokeMock).not.toHaveBeenCalledWith('custom_http_request', expect.anything());

        // Dropdown badge check: MOSS has Ref Img badge while JANKU does not
        const select = cp.getComponent('[data-testid="proxy-model-select"]');
        await select.find('.p-select-dropdown').trigger('click');
        await flushPromises();
        const mossOption = cp.findAll('.p-select-option').find((o) => o.text().includes('Colab MOSS-Image'));
        expect(mossOption?.text()).toContain('Ref Img');

        // Also ensure handoff edit builder formats Cell 4 properly when reference filename is supplied
        const editHandoff = buildColabNotebookHandoff({
            modelId: COLAB_MOSS_MODEL_ID,
            prompt: 'change cup to cobalt blue',
            negativePrompt: '',
            width: 1024,
            height: 1024,
            steps: 30,
            cfg: 4.0,
            seed: -1,
            loraStrength: 1.0,
            autoTrigger: false,
            variant: 'sft',
            samplerName: 'euler',
            scheduler: 'normal',
            enableSlg: false,
            loraFilename: 'None',
            referenceFileName: 'desk.png',
        });
        expect(editHandoff.workflow).toBe('edit');
        expect(editHandoff.parametersText).toContain('EDIT_INSTRUCTION');
        expect(editHandoff.parametersText).toContain('desk.png');
    });

    it('handles ownership 409 conflicts, free-tier 403 gating, stale status reset, and ModelManager controls', async () => {
        const modelsStore = useModelsStore();
        await modelsStore.initColabEnvironment();
        modelsStore.colabExecutionMode = 'eligible_bridge';
        modelsStore.colabHealth['http://127.0.0.1:2504'] = 'online';

        // 409 user-owned conflict keeps existing session untouched and surfaces conflict flag
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'custom_http_request') {
                return { ok: false, status: 409, bodyText: 'Colab session is user-owned.' };
            }
            return undefined;
        });

        const conflictRes = await modelsStore.switchColabModel(COLAB_MOSS_MODEL_ID);
        expect(conflictRes.ok).toBe(false);
        expect(conflictRes.conflict).toBe(true);
        expect(modelsStore.colabSwitchState).toBe('conflict_user_owned');

        // Health offline clears stale ownership and resets switchState
        invokeMock.mockRejectedValueOnce(new Error('tcp connect error'));
        const healthRes = await modelsStore.checkColabHealth('http://127.0.0.1:2504');
        expect(healthRes.ok).toBe(false);
        expect(modelsStore.colabHealth['http://127.0.0.1:2504']).toBe('offline');
        expect(modelsStore.colabSessionOwnership).toBe('unknown');

        // Standby / Free-Tier /health must NOT mark :2504 online, and Select must still switch locally & sync Create
        invokeMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
                status: 'free_tier_handoff_required',
                active_model_id: COLAB_PEPPER0_MODEL_ID,
                eligibility: {
                    tier: 'unknown',
                    has_compute_units: false,
                    headless_permitted: false,
                    detail: 'Free Tier',
                },
            }),
        });
        const standbyRes = await modelsStore.checkColabHealth('http://127.0.0.1:2504');
        expect(standbyRes.ok).toBe(false);
        expect(modelsStore.colabHealth['http://127.0.0.1:2504']).toBe('standby');

        const genStoreSync = useGeneratorStore();
        genStoreSync.config.model = COLAB_PEPPER0_MODEL_ID;
        const freeSwitchRes = await modelsStore.switchColabModel(COLAB_MOSS_MODEL_ID, { variant: 'base' });
        expect(freeSwitchRes.ok).toBe(true);
        expect(modelsStore.colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);

        // Eligible bridge startup forwards selected MOSS model/variant instead of hardcoding JANKU
        modelsStore.colabExecutionMode = 'eligible_bridge';
        modelsStore.colabRepoPath = 'E:\\tmp\\pepper0-colab-api';
        modelsStore.colabHealth['http://127.0.0.1:2504'] = 'offline';
        invokeMock.mockImplementation(async (cmd: string, args: any) => {
            if (cmd === 'colab_start_server') {
                expect(args.modelId).toBe(COLAB_MOSS_MODEL_ID);
                expect(args.variant).toBe('base');
                return { port: 2504, pid: 999, sharedSession: true, alreadyOnline: false, message: 'started' };
            }
            if (cmd === 'custom_http_request' && args?.request?.url?.includes('/health')) {
                return {
                    ok: true,
                    status: 200,
                    bodyText: JSON.stringify({
                        status: 'ready',
                        active_model_id: COLAB_MOSS_MODEL_ID,
                        active_variant: 'base',
                    }),
                };
            }
            return [];
        });
        const mossStartSummary = await modelsStore.startColabServer({ modelId: COLAB_MOSS_MODEL_ID, variant: 'base' });
        expect(mossStartSummary).toContain('MOSS-Image');
        expect(modelsStore.colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);

        // 403 policy block reverts execution mode cleanly to free_tier_notebook
        modelsStore.colabHealth['http://127.0.0.1:2504'] = 'online';
        invokeMock.mockResolvedValue({ ok: false, status: 403, bodyText: 'Colab Free Tier requires Notebook Handoff.' });
        const policyRes = await modelsStore.switchColabModel(COLAB_MOSS_MODEL_ID);
        expect(policyRes.policyBlocked).toBe(true);
        expect(modelsStore.colabExecutionMode).toBe('free_tier_notebook');

        modelsStore.colabActiveModelId = COLAB_PEPPER0_MODEL_ID;
        genStoreSync.config.model = COLAB_PEPPER0_MODEL_ID;

        const mm = mount(ModelManager, {
            props: { visible: false, initialTab: 'colab' },
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { teleport: true },
            },
        });
        await mm.setProps({ visible: true });
        await flushPromises();
        expect(mm.find('[data-testid="colab-execution-mode"]').exists()).toBe(true);
        expect(mm.get('[data-testid="colab-registry-table"]').text()).toContain('MOSS-Image');
        expect(mm.get('[data-testid="colab-registry-table"]').text()).toContain('Shared VM');

        // Start Server is disabled in Free-Tier mode, and Adapter Select switches to MOSS + syncs Create
        const startServerBtn = mm.findAll('button').find((b) => b.text().trim() === 'Start Server');
        expect((startServerBtn?.element as HTMLButtonElement | undefined)?.disabled).toBe(true);
        const selectAdapterBtn = mm.get('[data-testid="colab-registry-table"]').findAll('button').find((b) => b.text().trim() === 'Select');
        await selectAdapterBtn!.trigger('click');
        await flushPromises();
        expect(modelsStore.colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(genStoreSync.config.model).toBe(COLAB_MOSS_MODEL_ID);
    });

    it('resolves separate prompt profile and keeps Colab MOSS PNG metadata distinct from HF Space MOSS', async () => {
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

        const pngHeader = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
        const imported = await genStore.importColabImages([
            { fileName: 'moss_test.png', mimeType: 'image/png', bytes: pngHeader },
        ]);
        expect(imported).toBe(1);
        const img = genStore.selectedImage!;
        expect(img.snapshot?.modelId).toBe(COLAB_MOSS_MODEL_ID);

        const entries = buildMetadataEntriesFromSnapshot(img.snapshot, img);
        // Simulate external inspection when model name looks like MOSS: must stay provider='proxy'
        const entriesWithMossName: [string, string][] = entries.map(([k, v]) =>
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

    it('serializes concurrent Colab runs, supports MOSS cancel, and holds 1280x860 & 1024x720 themes/layout', async () => {
        const modelsStore = useModelsStore();
        await modelsStore.initColabEnvironment();
        modelsStore.colabExecutionMode = 'eligible_bridge';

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

        await Promise.all([job('janku'), job('moss')]);
        expect(maxActive).toBe(1);
        expect(events).toEqual(['janku:start', 'janku:end', 'moss:start', 'moss:end']);

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'test cancel prompt';
        genStore.config.count = 1;
        let resolveGenerate!: (value: unknown) => void;
        invokeMock.mockImplementation((cmd: string, args?: { request?: { url?: string } }) => {
            if (cmd === 'custom_http_request' && args?.request?.url?.includes('/api/cancel')) {
                resolveGenerate?.({ ok: false, status: 499, bodyText: 'Cancelled' });
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    bodyText: JSON.stringify({ cancelled: true, server_interrupted: true, mode: 'comfyui_interrupt' }),
                });
            }
            if (cmd === 'custom_http_request') {
                return new Promise((resolve) => {
                    resolveGenerate = resolve;
                });
            }
            return Promise.resolve('');
        });
        const inFlight = genStore.generate();
        await new Promise((r) => setTimeout(r, 10));
        await genStore.cancelActiveGeneration();
        await inFlight.catch(() => undefined);
        expect(genStore.isGenerating).toBe(false);
        expect(invokeMock).toHaveBeenCalledWith(
            'custom_http_request',
            expect.objectContaining({
                request: expect.objectContaining({ url: 'http://127.0.0.1:2504/api/cancel', method: 'POST' }),
            })
        );

        const themeStore = useThemeStore();
        for (const [w, h, pref] of [
            [1280, 860, 'light'] as const,
            [1024, 720, 'dark'] as const,
        ]) {
            Object.defineProperty(window, 'innerWidth', { value: w, configurable: true, writable: true });
            Object.defineProperty(window, 'innerHeight', { value: h, configurable: true, writable: true });
            window.dispatchEvent(new Event('resize'));
            themeStore.setPreference(pref);

            const appWrapper = mount(App, {
                global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
            });
            await flushPromises();
            const adv = appWrapper.get('[data-testid="advanced-settings"]').element as HTMLDetailsElement;
            expect(adv.open).toBe(false);
            expect(appWrapper.get('[data-testid="generate-btn"]').isVisible()).toBe(true);
            appWrapper.unmount();
        }
    });
});
