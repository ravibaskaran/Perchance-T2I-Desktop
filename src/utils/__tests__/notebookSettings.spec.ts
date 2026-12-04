import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';
import App from '../../App.vue';
import ModelManager from '../../components/ModelManager.vue';
import SettingsWorkspace from '../../components/SettingsWorkspace.vue';
import ControlPanel from '../../components/ControlPanel.vue';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore } from '../../stores/generatorStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { useModelsStore, COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID } from '../../stores/modelsStore';
import { insertPngTextChunks } from '../pngMetadata';
import * as imageCache from '../imageCache';

declare const process: { cwd(): string };
const projectRoot = process.cwd();

const invokeMock = vi.fn();
const toastAdd = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => () => {},
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: toastAdd }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

const RETIRED_COMMANDS = [
    'colab_start_server',
    'colab_stop_server',
    'colab_stop_all',
    'colab_running_ports',
    'colab_default_repo_path',
    'civitai_token_status',
    'civitai_set_token',
    'civitai_clear_token',
];

const RETIRED_WORDING = /paid|compute[- ]?unit|\bfree[- ]tier\b|eligib|\bheadless\b|\bbridge\b|\bpro\b/i;

const SOURCES = ['ControlPanel.vue', 'ColabNotebookPanel.vue', 'ImportReviewDialog.vue', 'ModelManager.vue', 'SettingsWorkspace.vue'];
const COLAB_PANEL_SOURCE = readFileSync(`${projectRoot}/src/components/ColabNotebookPanel.vue`, 'utf8');
const IMPORT_DIALOG_SOURCE = readFileSync(`${projectRoot}/src/components/ImportReviewDialog.vue`, 'utf8');
const SETTINGS_SOURCE = readFileSync(`${projectRoot}/src/components/SettingsWorkspace.vue`, 'utf8');

function styleBlock(source: string): string {
    const start = source.indexOf('<style');
    return start === -1 ? '' : source.slice(start);
}

function ruleBody(source: string, selector: string): string {
    const start = source.indexOf(selector);
    if (start === -1) return '';
    const open = source.indexOf('{', start);
    const close = source.indexOf('}', open);
    return open >= 0 && close >= 0 ? source.slice(open + 1, close) : '';
}

function readComponent(name: string): string {
    return readFileSync(`${projectRoot}/src/components/${name}`, 'utf8');
}

function makeMinimalPng(): Uint8Array {
    const b64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
}

function pngWithText(entries: [string, string][]): Uint8Array {
    return insertPngTextChunks(makeMinimalPng(), entries);
}

function setupEnvironment() {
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
    if (typeof URL.createObjectURL !== 'function') {
        (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(() => 'blob:import');
    }
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:import');
}

function mountControlPanel(attachTo?: HTMLElement) {
    return mount(ControlPanel, {
        attachTo,
        global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
    });
}

async function chooseFiles(wrapper: ReturnType<typeof mount>, files: File[]) {
    const input = wrapper.get('[data-testid="colab-import-file-input"]');
    Object.defineProperty(input.element, 'files', { value: files, configurable: true, writable: false });
    await input.trigger('change');
    await flushPromises();
}

describe('Notebook UI invariants', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
        toastAdd.mockReset();
        setupEnvironment();
        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue();
    });

    afterEach(() => {
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('keeps paid, compute-unit, eligibility and bridge-start wording out of the notebook surfaces', async () => {
        for (const name of SOURCES) {
            const source = readComponent(name);
            expect(source, name).not.toMatch(RETIRED_WORDING);
            expect(source, name).not.toContain('Start Server');
            expect(source, name).not.toContain('Check Health');
            expect(source, name).not.toContain('Preload Weights');
            expect(source, name).not.toContain('Execution Policy');
            expect(source, name).not.toContain('civitai');
        }

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        const cp = mountControlPanel();
        await flushPromises();
        expect(cp.text()).not.toMatch(RETIRED_WORDING);
        const labels = cp.findAll('button').map((button) => button.text().trim());
        expect(labels).not.toContain('Start Server');
        expect(labels).not.toContain('Check Health');
        expect(labels).not.toContain('Preload Weights');
    });

    it('never invokes a retired command after mounting each workspace and using the notebook actions', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'keep it manual';

        const cp = mountControlPanel();
        await flushPromises();
        await cp.get('[data-testid="colab-handoff-btn"]').trigger('click');
        await flushPromises();
        await cp.get('[data-testid="colab-import-btn"]').trigger('click');
        await flushPromises();
        await cp.get('[data-testid="colab-import-close"]').trigger('click');
        await flushPromises();
        cp.unmount();

        const mm = mount(ModelManager, {
            props: { visible: true, initialTab: 'colab' },
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();
        await mm.get('[data-testid="colab-notebook-select-moss"]').trigger('click');
        await flushPromises();
        await mm.get('[data-testid="colab-notebook-open-moss"]').trigger('click');
        await flushPromises();
        await mm.get('[data-testid="restore-notebook-models"]').trigger('click');
        await flushPromises();
        mm.unmount();

        const sw = mount(SettingsWorkspace, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();
        for (const section of ['connections', 'generation', 'appearance', 'storage', 'advanced']) {
            await sw.get(`[data-testid="settings-section-${section}"]`).trigger('click');
            await flushPromises();
        }
        await sw.get('[data-testid="settings-open-endpoints"]').trigger('click');
        await flushPromises();
        await sw.get('[data-testid="settings-section-connections"]').trigger('click');
        await flushPromises();
        await sw.get('[data-testid="settings-open-colab"]').trigger('click');
        await flushPromises();
        sw.unmount();

        const invokedCommands = invokeMock.mock.calls.map(([cmd]) => cmd);
        for (const retired of RETIRED_COMMANDS) {
            expect(invokedCommands, retired).not.toContain(retired);
        }
    });

    it('shows MOSS first as the default notebook and keeps JANKU selectable', async () => {
        const modelsStore = useModelsStore();
        expect(modelsStore.colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(modelsStore.customModels[0].id).toBe(COLAB_MOSS_MODEL_ID);

        const mm = mount(ModelManager, {
            props: { visible: false, initialTab: 'colab' },
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await mm.setProps({ visible: true });
        await flushPromises();
        const rows = mm.get('[data-testid="colab-notebooks"]').findAll('.notebook-row');
        expect(rows[0].text()).toContain('Colab MOSS-Image');
        expect(rows[0].text()).toContain('Default');
        expect(rows[1].text()).toContain('Colab JANKU v5 + Pepper0');

        await mm.get('[data-testid="colab-notebook-select-janku"]').trigger('click');
        await flushPromises();
        expect(useGeneratorStore().config.model).toBe(COLAB_PEPPER0_MODEL_ID);
        expect(modelsStore.colabActiveModelId).toBe(COLAB_PEPPER0_MODEL_ID);
    });

    it('labels an embedded PNG as values read from the file and imports it as embedded', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'notebook prompt';
        const cp = mountControlPanel();
        await flushPromises();
        await cp.get('[data-testid="colab-handoff-btn"]').trigger('click');
        await flushPromises();
        await cp.get('[data-testid="colab-import-btn"]').trigger('click');
        await flushPromises();

        const bytes = pngWithText([
            ['MOSS_Prompt', 'embedded lantern'],
            ['MOSS_Seed', '777'],
        ]);
        await chooseFiles(cp, [new File([bytes], 'embedded.png', { type: 'image/png' })]);

        const entries = cp.get('[data-testid="colab-import-entries"]');
        expect(entries.text()).toContain('embedded.png');
        expect(entries.text()).toContain('values read from file');

        await cp.get('[data-testid="colab-import-confirm"]').trigger('click');
        await flushPromises();

        const image = genStore.selectedImage!;
        expect(image.snapshot?.provenance).toBe('embedded');
        expect(image.seedSource).toBe('embedded');
        expect(image.snapshot?.requested.prompt).toBe('embedded lantern');
        expect(cp.get('[data-testid="colab-import-result"]').text()).toContain('Added 1 image');
        expect(cp.get('[data-testid="colab-import-result"]').text()).toContain('values read from the file');
    });

    it('imports a file without values as unknown unless the prepared values are confirmed', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'notebook prompt';
        genStore.config.artStyle = 'No Style';
        genStore.config.useSeed = true;
        genStore.config.seed = 4242;
        const cp = mountControlPanel();
        await flushPromises();
        await cp.get('[data-testid="colab-handoff-btn"]').trigger('click');
        await flushPromises();
        await cp.get('[data-testid="colab-import-btn"]').trigger('click');
        await flushPromises();

        const bare = new File([makeMinimalPng()], 'bare.png', { type: 'image/png' });
        await chooseFiles(cp, [bare]);
        expect(cp.get('[data-testid="colab-import-entries"]').text()).toContain('no embedded values');
        // A current bundle is offered and checked by default.
        const checkbox = cp.get('[data-testid="colab-import-confirm-handoff"] input');
        expect((checkbox.element as HTMLInputElement).checked).toBe(true);

        // Unchecking it imports unknown values.
        await checkbox.setValue(false);
        await cp.get('[data-testid="colab-import-confirm"]').trigger('click');
        await flushPromises();
        expect(genStore.selectedImage?.snapshot?.provenance).toBe('unknown');
        expect(genStore.selectedImage?.snapshot?.requested.prompt).toBe('');
        expect(genStore.selectedImage?.seedSource).toBe('unknown');
        expect(genStore.selectedImage?.seed).toBe(-1);

        // With confirmation and a typed seed, both become user confirmed.
        await cp.get('[data-testid="colab-import-close"]').trigger('click');
        await flushPromises();
        await cp.get('[data-testid="colab-import-btn"]').trigger('click');
        await flushPromises();
        await chooseFiles(cp, [new File([makeMinimalPng()], 'confirmed.png', { type: 'image/png' })]);
        await cp.get('[data-testid="colab-import-confirm-handoff"] input').setValue(true);
        (cp.getComponent('[data-testid="colab-import-seed"]') as any).vm.$emit('update:modelValue', 777);
        await nextTick();
        await cp.get('[data-testid="colab-import-confirm"]').trigger('click');
        await flushPromises();

        const newest = genStore.selectedGroup!.images[0];
        expect(newest.snapshot?.provenance).toBe('user_confirmed');
        expect(newest.snapshot?.requested.prompt).toBe('notebook prompt');
        expect(newest.seed).toBe(777);
        expect(newest.seedSource).toBe('user_confirmed');
    });

    it('does not offer confirmation for a stale or different-model bundle', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'original prompt';
        const cp = mountControlPanel();
        await flushPromises();
        await cp.get('[data-testid="colab-handoff-btn"]').trigger('click');
        await flushPromises();

        // Stale: the draft changed after the bundle was prepared.
        genStore.config.prompt = 'changed prompt';
        await new Promise((resolve) => setTimeout(resolve, 260));
        await flushPromises();
        expect(cp.find('[data-testid="colab-handoff-stale"]').exists()).toBe(true);
        await cp.get('[data-testid="colab-import-btn"]').trigger('click');
        await flushPromises();
        expect(cp.find('[data-testid="colab-import-confirm-handoff"]').exists()).toBe(false);
        expect(cp.get('[data-testid="colab-import-no-handoff"]').text()).toContain('No current prepared values');
        await cp.get('[data-testid="colab-import-close"]').trigger('click');
        await flushPromises();

        // Different model: the panel drops a bundle prepared for another model.
        genStore.config.model = COLAB_PEPPER0_MODEL_ID;
        await flushPromises();
        expect(cp.find('[data-testid="colab-handoff-fields"]').exists()).toBe(false);
        await cp.get('[data-testid="colab-import-btn"]').trigger('click');
        await flushPromises();
        expect(cp.find('[data-testid="colab-import-confirm-handoff"]').exists()).toBe(false);
    });

    it('has no unreachable Colab v2 override path in the image API', () => {
        const source = readFileSync(`${projectRoot}/src/utils/textToImageApi.ts`, 'utf8');
        expect(source).not.toContain('colabV2Override');
        expect(source).not.toContain('Colab v2 response');
    });

    it('focuses the visible Choose images button, wraps Tab and returns focus on Escape', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'focus prompt';
        const cp = mountControlPanel(document.body);
        await flushPromises();
        await cp.get('[data-testid="colab-handoff-btn"]').trigger('click');
        await flushPromises();

        const importButton = cp.get('[data-testid="colab-import-btn"]');
        (importButton.element as HTMLElement).focus();
        await importButton.trigger('click');
        await flushPromises();

        const choose = cp.get('[data-testid="colab-import-choose"]').element as HTMLElement;
        expect(document.activeElement).toBe(choose);

        const dialog = cp.get('[data-testid="colab-import-dialog"]').element as HTMLElement;
        const focusables = Array.from(
            dialog.querySelectorAll<HTMLElement>(
                'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
            )
        );
        const last = focusables[focusables.length - 1];
        last.focus();
        await cp.get('[data-testid="colab-import-dialog"]').trigger('keydown', { key: 'Tab' });
        expect(document.activeElement).toBe(focusables[0]);

        await cp.get('[data-testid="colab-import-dialog"]').trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(cp.find('[data-testid="colab-import-dialog"]').exists()).toBe(false);
        expect(document.activeElement).toBe(importButton.element);
        cp.unmount();
        cp.element.remove();
    });

    it('accepts JPEG and WebP without embedded values and keeps them unknown', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = COLAB_MOSS_MODEL_ID;
        genStore.config.prompt = 'notebook prompt';
        const cp = mountControlPanel();
        await flushPromises();
        await cp.get('[data-testid="colab-import-btn"]').trigger('click');
        await flushPromises();

        await chooseFiles(cp, [
            new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'photo.jpg', { type: 'image/jpeg' }),
            new File(
                [new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])],
                'photo.webp',
                { type: 'image/webp' }
            ),
        ]);
        const entries = cp.get('[data-testid="colab-import-entries"]');
        expect(entries.text()).toContain('photo.jpg');
        expect(entries.text()).toContain('photo.webp');
        expect(entries.text()).not.toContain('values read from file');

        await cp.get('[data-testid="colab-import-confirm"]').trigger('click');
        await flushPromises();

        const images = genStore.selectedGroup!.images;
        expect(images).toHaveLength(2);
        expect(images.every((image) => image.snapshot?.provenance === 'unknown')).toBe(true);
        expect(images.map((image) => image.format).sort()).toEqual(['jpg', 'webp']);
    });

    it('uses only app tokens for colours in the new notebook components and keeps the shell bounded', () => {
        for (const [name, source] of [
            ['ColabNotebookPanel.vue', COLAB_PANEL_SOURCE] as const,
            ['ImportReviewDialog.vue', IMPORT_DIALOG_SOURCE] as const,
        ]) {
            const styles = styleBlock(source);
            expect(styles, name).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
            expect(styles, name).toContain('var(--app-');
        }

        expect(ruleBody(styleBlock(IMPORT_DIALOG_SOURCE), '.import-overlay')).toContain('position: fixed');
        expect(ruleBody(styleBlock(IMPORT_DIALOG_SOURCE), '.import-overlay')).toContain('inset: 0');
        expect(ruleBody(styleBlock(COLAB_PANEL_SOURCE), '.notebook-panel')).not.toContain('position: fixed');
        expect(ruleBody(styleBlock(SETTINGS_SOURCE), '.settings-pane')).toContain('overflow-y: auto');
    });

    it.each([
        [1280, 860],
        [1024, 720],
    ])('keeps the notebook panel structurally inside the bounded control pane at %ix%i', async (width, height) => {
        // jsdom cannot measure layout. This only checks DOM placement and mounted visibility;
        // real geometry and clipping are checked natively over CDP, not by this test.
        Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
        Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
        window.dispatchEvent(new Event('resize'));

        useGeneratorStore().config.provider = 'proxy';
        useGeneratorStore().config.model = COLAB_MOSS_MODEL_ID;

        const wrapper = mount(App, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();

        const panel = wrapper.get('[data-testid="colab-notebook-panel"]');
        expect(panel.element.closest('.control-section')).toBeTruthy();
        expect(panel.element.closest('.control-panel-content')).toBeTruthy();
        expect(wrapper.get('[data-testid="generate-btn"]').isVisible()).toBe(true);
        expect(wrapper.get('[data-testid="colab-handoff-btn"]').isVisible()).toBe(true);
        expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(document.documentElement.clientHeight);
        wrapper.unmount();
    });

    it('switches Storage to the Library workspace from Settings', async () => {
        const nav = useNavigationStore();
        const sw = mount(SettingsWorkspace, {
            global: { plugins: [PrimeVue], directives: { tooltip: Tooltip }, stubs: { teleport: true } },
        });
        await flushPromises();
        await sw.get('[data-testid="settings-section-storage"]').trigger('click');
        await flushPromises();
        await sw.get('[data-testid="settings-open-history"]').trigger('click');
        await nextTick();
        expect(nav.workspace).toBe('library');
    });
});
