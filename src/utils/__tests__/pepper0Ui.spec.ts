import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import { useModelsStore, COLAB_PEPPER0_MODEL_ID } from '../../stores/modelsStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import ControlPanel from '../../components/ControlPanel.vue';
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

async function mountControlPanel() {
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

describe('Pepper0 Colab UI & ImagePreview', () => {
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
    });

    it('shows idle and indeterminate generation labels on the provider control', async () => {
        const genStore = useGeneratorStore();
        const cp = await mountControlPanel();
        const findGenerationButton = () => cp.findAll('button').find((button) =>
            button.text().includes(genStore.isGenerating ? 'Generating…' : 'Generate'),
        );

        expect(findGenerationButton()?.text()).toContain('Generate');
        expect(findGenerationButton()?.text()).not.toContain('Generating…');

        genStore.isGenerating = true;
        await nextTick();
        expect(findGenerationButton()?.text()).toContain('Generating…');

    });

    it('renders single-server Start / Stop / Check controls, Civitai hint, and no Ref Img badge on Colab model', async () => {
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'colab_default_repo_path') return 'E:\\tmp\\pepper0-colab-api';
            if (cmd === 'civitai_token_status') {
                return { configured: false, source: 'none', keyringAvailable: true };
            }
            if (cmd === 'colab_running_ports') return [2504];
            if (cmd === 'colab_start_server') {
                return {
                    port: 2504,
                    pid: 4321,
                    sharedSession: true,
                    alreadyOnline: true,
                    message: 'Colab server on :2504 is online.',
                };
            }
            if (cmd === 'custom_http_request') {
                return { ok: true, status: 200, bodyText: '{"status":"ok"}' };
            }
            if (cmd === 'colab_stop_all') return undefined;
            return { configured: false, source: 'none', keyringAvailable: true };
        });

        const modelsStore = useModelsStore();
        const genStore = useGeneratorStore();
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        modelsStore.colabManagedPorts = [2504];

        const cp = await mountControlPanel();

        // initColabEnvironment runs on mount and detects default repo path
        expect(invokeMock).toHaveBeenCalledWith('colab_default_repo_path', undefined);
        expect(invokeMock).toHaveBeenCalledWith('civitai_token_status', undefined);
        expect(modelsStore.colabRepoPath).toBe('E:\\tmp\\pepper0-colab-api');

        const strip = cp.get('[data-testid="colab-status-bar"]');
        const buttonLabels = strip.findAll('button').map((b) => b.text().trim());
        expect(buttonLabels).toEqual(['Check', 'Start', 'Stop']);
        expect(strip.text()).not.toContain('Start All');
        expect(strip.text()).not.toContain('Stop All');

        // Civitai token missing hint appears and opens Local Colab settings tab on click
        const civitaiHint = cp.find('[data-testid="pepper0-civitai-hint"]');
        expect(civitaiHint.exists()).toBe(true);
        await civitaiHint.trigger('click');
        await flushPromises();
        const mm = cp.findComponent({ name: 'ModelManager' });
        expect(mm.props('visible')).toBe(true);
        expect(mm.props('initialTab')).toBe('colab');

        modelsStore.civitaiTokenStatus = { configured: true, source: 'credential_manager', keyringAvailable: true };
        await flushPromises();
        expect(cp.find('[data-testid="pepper0-civitai-hint"]').exists()).toBe(false);

        // Switch to Paid Bridge mode to exercise Check / Start / Stop server wiring
        modelsStore.colabExecutionMode = 'eligible_bridge';
        await flushPromises();

        // Button actions wire to single-server store actions
        const checkBtn = strip.findAll('button').find((b) => b.text().trim() === 'Check')!;
        await checkBtn.trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith(
            'custom_http_request',
            expect.objectContaining({
                request: expect.objectContaining({ url: 'http://127.0.0.1:2504/health' }),
            })
        );

        const startBtn = strip.findAll('button').find((b) => b.text().trim() === 'Start')!;
        await startBtn.trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith(
            'colab_start_server',
            expect.objectContaining({
                repoPath: 'E:\\tmp\\pepper0-colab-api',
                scriptName: 'run_pepper0_colab_api.bat',
            })
        );

        const stopBtn = strip.findAll('button').find((b) => b.text().trim() === 'Stop')!;
        await stopBtn.trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledWith('colab_stop_all', undefined);

        // Proxy dropdown does not tag Colab model with Ref Img
        const select = cp.getComponent('[data-testid="proxy-model-select"]');
        await select.find('.p-select-dropdown').trigger('click');
        await flushPromises();
        const pepperOption = cp
            .findAll('.p-select-option')
            .find((opt) => opt.text().includes('Colab JANKU v5 + Pepper0'));
        expect(pepperOption).toBeDefined();
        expect(pepperOption!.text()).not.toContain('Ref Img');
    });

    it('renders CFG, Steps, LoRA, and Auto pepper0 trigger for colab-pepper0-janku and binds to generatorStore.config', async () => {
        invokeMock.mockResolvedValue({ configured: true, source: 'credential_manager', keyringAvailable: true });

        const genStore = useGeneratorStore();
        genStore.config.model = 'zimage';

        const cp = await mountControlPanel();

        // Hidden for non-Pepper0 built-in models
        expect(cp.find('[data-testid="pepper0-steps-slider"]').exists()).toBe(false);
        expect(cp.find('[data-testid="pepper0-lora-slider"]').exists()).toBe(false);
        expect(cp.find('[data-testid="pepper0-auto-trigger"]').exists()).toBe(false);

        // Switching to colab-pepper0-janku with undefined fields safely initializes defaults
        genStore.config.steps = undefined;
        genStore.config.loraStrength = undefined;
        genStore.config.autoTrigger = undefined;
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        await flushPromises();

        expect(genStore.config.steps).toBe(30);
        expect(genStore.config.loraStrength).toBe(0.7);
        expect(genStore.config.autoTrigger).toBe(true);

        expect(cp.text()).toContain('Steps 30');
        expect(cp.text()).toContain('LoRA 0.70');
        expect(cp.text()).toContain('Auto pepper0 trigger');

        const cfgSlider = cp.getComponent('[data-testid="pepper0-cfg-slider"]') as any;
        const stepsSlider = cp.getComponent('[data-testid="pepper0-steps-slider"]') as any;
        const loraSlider = cp.getComponent('[data-testid="pepper0-lora-slider"]') as any;
        const autoTrigger = cp.getComponent('[data-testid="pepper0-auto-trigger"]') as any;

        cfgSlider.vm.$emit('update:modelValue', 6.5);
        stepsSlider.vm.$emit('update:modelValue', 40);
        loraSlider.vm.$emit('update:modelValue', 0.95);
        autoTrigger.vm.$emit('update:modelValue', false);
        await flushPromises();

        expect(genStore.config.guidanceScale).toBe(6.5);
        expect(genStore.config.steps).toBe(40);
        expect(genStore.config.loraStrength).toBe(0.95);
        expect(genStore.config.autoTrigger).toBe(false);
        expect(cp.text()).toContain('CFG 6.5');
        expect(cp.text()).toContain('Steps 40');
        expect(cp.text()).toContain('LoRA 0.95');
    });

    it('applies recommended Pepper0 defaults on user dropdown switch without clobbering restored configs', async () => {
        invokeMock.mockResolvedValue({ configured: true, source: 'credential_manager', keyringAvailable: true });

        const genStore = useGeneratorStore();
        genStore.updateConfig({
            model: 'zimage',
            guidanceScale: 8,
            width: 768,
            height: 1024,
            steps: 22,
            loraStrength: 0.45,
            autoTrigger: false,
        });

        const cp = await mountControlPanel();

        // Programmatic model change (e.g. inspector restore) keeps custom values intact
        genStore.updateConfig({
            model: COLAB_PEPPER0_MODEL_ID,
            guidanceScale: 6,
            width: 768,
            height: 1024,
            steps: 24,
            loraStrength: 0.55,
            autoTrigger: false,
        });
        await flushPromises();
        expect(genStore.config.guidanceScale).toBe(6);
        expect(genStore.config.width).toBe(768);
        expect(genStore.config.steps).toBe(24);
        expect(genStore.config.loraStrength).toBe(0.55);
        expect(genStore.config.autoTrigger).toBe(false);

        // User switching via dropdown @change applies recommended Pepper0 defaults
        genStore.config.model = 'zimage';
        await flushPromises();

        const select = cp.getComponent('[data-testid="proxy-model-select"]') as any;
        select.vm.$emit('change', { originalEvent: new Event('change'), value: COLAB_PEPPER0_MODEL_ID });
        await flushPromises();

        expect(genStore.config.model).toBe(COLAB_PEPPER0_MODEL_ID);
        expect(genStore.config.guidanceScale).toBe(5);
        expect(genStore.config.width).toBe(1024);
        expect(genStore.config.height).toBe(1024);
        expect(genStore.config.steps).toBe(30);
        expect(genStore.config.loraStrength).toBe(0.7);
        expect(genStore.config.autoTrigger).toBe(true);
    });

    it('mentions port 2504 cleanly in ImagePreview on :2504 connection errors', () => {
        const genStore = useGeneratorStore();
        const group = genStore.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'pepper0 portrait',
            negative: '',
            artStyle: 'No Style',
            model: COLAB_PEPPER0_MODEL_ID,
            guidanceScale: 5,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        const img = {
            id: 'failed-pepper0-2504',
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

        const text = wrapper.text();
        expect(text).toContain('port 2504');
        expect(text).toContain('ColabImageAPI');
        expect(text).not.toContain('2506');
        expect(text).not.toContain('ports 2504 to 2506');
    });

    it('keeps the trailing lines of long generation errors available for inspection', () => {
        const genStore = useGeneratorStore();
        const group = {
            id: 'failed-long-traceback',
            prompt: 'test',
            images: [],
            createdAt: new Date(),
        } as any;
        const traceback = Array.from({ length: 80 }, (_, index) => `traceback line ${index + 1}`).join('\n');
        const img = {
            id: 'failed-long-error',
            seed: 42,
            path: '',
            createdAt: new Date(),
            status: 'failed' as const,
            errorMessage: `${traceback}\nRoot cause: import failure at the end`,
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

        const detail = wrapper.get('[data-testid="failed-detail"]');
        expect(detail.text()).toContain('traceback line 1');
        expect(detail.text()).toContain('Root cause: import failure at the end');
        expect(detail.classes()).toContain('failed-detail');
    });
});
