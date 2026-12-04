import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore, type PromptGroup, type GeneratedImage } from '../../stores/generatorStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { mergePromptSegment, useScratchpadStore } from '../../stores/scratchpadStore';
import { resolvePromptStrings } from '../textToImageApi';
import { buildInspectionRecord } from '../generationSnapshot';
import App from '../../App.vue';
import ControlPanel from '../../components/ControlPanel.vue';
import ImagePreview from '../../components/ImagePreview.vue';
import BrowseImagesView from '../../components/BrowseImagesView.vue';
import SavedPromptDock from '../../components/SavedPromptDock.vue';

declare const process: { cwd(): string };

const projectRoot = process.cwd();
const ownedComponents = [
    'ControlPanel.vue',
    'ImagePreview.vue',
    'HistoryPanel.vue',
    'PromptList.vue',
    'SavedPromptDock.vue',
    'BrowseImagesView.vue',
    'StylePicker.vue',
];
const componentSource = (name: string) => readFileSync(`${projectRoot}/src/components/${name}`, 'utf8');
const globalStyles = readFileSync(`${projectRoot}/src/style.css`, 'utf8');

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => () => {},
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

function stubMatchMedia(matches: boolean) {
    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
            matches,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })),
    });
}

function setupDomEnv() {
    (window as any).__TAURI_INTERNALS__ = {};
    stubMatchMedia(false);
    if (!globalThis.ResizeObserver) {
        globalThis.ResizeObserver = class ResizeObserver {
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver;
    }
}

function mountWithPrime(component: unknown, options: Record<string, unknown> = {}) {
    return mount(component as any, {
        ...options,
        global: {
            plugins: [PrimeVue],
            directives: { tooltip: Tooltip },
            stubs: { teleport: true },
            ...(options.global as Record<string, unknown> | undefined),
        },
    });
}

function makeGroup(id: string, overrides: Partial<PromptGroup> = {}): PromptGroup {
    return {
        id,
        sessionId: 'session-redesign',
        createdAt: new Date('2026-12-01T10:00:00Z'),
        config: {
            provider: 'proxy',
            prompt: 'quiet harbour at dawn',
            negative: 'blurry',
            artStyle: 'No Style',
            model: 'zimage',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
            ...(overrides.config || {}),
        },
        images: overrides.images ?? [
            {
                id: `${id}-img-1`,
                seed: 1234,
                path: 'blob:redesign-1',
                createdAt: new Date('2026-12-01T10:00:00Z'),
                status: 'completed',
                likes: 0,
            } as GeneratedImage,
        ],
    } as PromptGroup;
}

const snapshotImage = (): GeneratedImage => ({
    id: 'snap-img-1',
    seed: 1234,
    path: 'blob:snap-1',
    createdAt: new Date('2026-12-01T10:00:00Z'),
    status: 'completed',
    likes: 0,
    seedSource: 'client',
    snapshot: {
        version: 1,
        provider: 'proxy',
        modelId: 'zimage',
        modelName: 'Z-Image',
        endpointLabel: 'community',
        requested: {
            prompt: 'portrait of a woman',
            negative: 'blurry',
            artStyle: 'No Style',
            language: 'en',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            useSeed: true,
            requestedSeed: 1234,
            count: 1,
            scratchpadPositive: 'golden hour',
            scratchpadNegative: 'watermark',
            scratchpadPlacement: 'append',
        },
        resolved: {
            prompt: 'portrait of a woman, golden hour',
            negative: 'blurry, watermark',
            effectiveGuidanceScale: 7,
        },
        capturedAt: '2026-12-01T10:00:00.000Z',
    },
} as GeneratedImage);

beforeEach(() => {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    localStorage.clear();
    document.documentElement.className = '';
    delete document.documentElement.dataset.theme;
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
    setupDomEnv();
});

afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
});

describe('Create reskin keeps every provider control', () => {
    it('renders the provider switcher and each provider-specific control', async () => {
        const store = useGeneratorStore();
        const panel = mountWithPrime(ControlPanel);
        await flushPromises();

        for (const id of ['provider-switcher', 'open-provider-settings', 'provider-subtitle', 'proxy-model-select']) {
            expect(panel.find(`[data-testid="${id}"]`).exists(), id).toBe(true);
        }

        store.config.provider = 'pollinations';
        await nextTick();
        expect(panel.find('[data-testid="pollinations-model-row"]').exists()).toBe(true);
        expect(panel.find('[data-testid="pollinations-status-bar"]').exists()).toBe(true);

        store.config.provider = 'freellm';
        await nextTick();
        expect(panel.find('[data-testid="freellm-model-row"]').exists()).toBe(true);
        expect(panel.find('[data-testid="freellm-status-bar"]').exists()).toBe(true);

        store.config.provider = 'moss';
        await nextTick();
        expect(panel.find('[data-testid="hf-profile-picker-row"]').exists()).toBe(true);
        expect(panel.find('[data-testid="moss-status-bar"]').exists()).toBe(true);
        expect(panel.find('[data-testid="moss-controls"]').exists()).toBe(true);
        expect(panel.find('[data-testid="moss-generate-btn"]').exists()).toBe(true);

        // Prompt, negative, sample folder gate and advanced disclosure survive the reskin.
        expect(panel.get('[data-testid="positive-prompt-input"]').attributes('rows')).toBe('3');
        expect(panel.get('[data-testid="negative-prompt-input"]').attributes('rows')).toBe('2');
        expect(panel.find('[data-testid="advanced-settings-moss"]').exists()).toBe(true);
        expect(panel.find('[data-testid="expand-prompt-btn"]').exists()).toBe(true);
        expect(panel.find('[data-testid="expand-negative-prompt-btn"]').exists()).toBe(true);
    });

    it('keeps the pre-existing Generating… / Generate label bindings for both branches', async () => {
        const store = useGeneratorStore();
        const proxyPanel = mountWithPrime(ControlPanel);
        await flushPromises();

        const findButton = (wrapper: VueWrapper, text: string) =>
            wrapper.findAll('button').find((button) => button.text().includes(text));
        expect(findButton(proxyPanel, 'Generate')?.text()).toContain('Generate');
        expect(findButton(proxyPanel, 'Generating…')).toBeUndefined();

        store.isGenerating = true;
        await nextTick();
        expect(findButton(proxyPanel, 'Generating…')?.text()).toContain('Generating…');
        proxyPanel.unmount();

        store.isGenerating = false;
        store.config.provider = 'moss';
        const mossPanel = mountWithPrime(ControlPanel);
        await flushPromises();

        const mossButton = mossPanel.get('[data-testid="moss-generate-btn"]');
        expect(mossButton.text()).toContain('Generate');
        store.isGenerating = true;
        await nextTick();
        expect(mossPanel.get('[data-testid="moss-generate-btn"]').text()).toContain('Generating…');
    });
});

describe('Image stage gestures survive the reskin', () => {
    it('keeps wheel zoom, drag pan, double-click reset and ResizeObserver refit', async () => {
        class ResizeObserverStub {
            static instances: ResizeObserverStub[] = [];
            callback: ResizeObserverCallback;
            constructor(callback: ResizeObserverCallback) {
                this.callback = callback;
                ResizeObserverStub.instances.push(this);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
            resize() {
                this.callback([], this as unknown as ResizeObserver);
            }
        }
        vi.stubGlobal('ResizeObserver', ResizeObserverStub);

        const store = useGeneratorStore();
        const group = makeGroup('stage');
        store.promptGroups = [group];
        store.selectedGroup = group;
        store.selectedImage = group.images[0];

        const wrapper = mountWithPrime(ImagePreview);
        await nextTick();

        const container = wrapper.get('[data-testid="preview-container"]');
        const imageEl = wrapper.get('[data-testid="preview-image"]').element as HTMLImageElement;

        Object.defineProperty(container.element, 'getBoundingClientRect', {
            configurable: true,
            value: () => ({ width: 900, height: 640, top: 0, left: 0, right: 900, bottom: 640, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
        });

        Object.defineProperty(imageEl, 'naturalWidth', { configurable: true, value: 1024 });
        Object.defineProperty(imageEl, 'naturalHeight', { configurable: true, value: 1024 });
        await wrapper.get('[data-testid="preview-image"]').trigger('load');
        await nextTick();

        await container.trigger('wheel', { deltaY: -100, clientX: 450, clientY: 320 });
        expect(wrapper.get('.zoom-level').text()).toBe('110%');
        expect(wrapper.get('.zoom-layer').attributes('style')).toContain('scale(1.1)');

        await container.trigger('mousedown', { clientX: 450, clientY: 320 });
        await container.trigger('mousemove', { clientX: 490, clientY: 350 });
        await container.trigger('mouseup');
        expect(wrapper.get('.zoom-layer').attributes('style')).toContain('translate(-5px, -2px)');

        await container.trigger('dblclick');
        await nextTick();
        expect(wrapper.find('.zoom-level').exists()).toBe(false);
        const layerTransform = () => (wrapper.get('.zoom-layer').element as HTMLElement).style.transform;
        expect(layerTransform()).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)/);

        await container.trigger('mousedown', { clientX: 100, clientY: 100 });
        await container.trigger('mousemove', { clientX: 130, clientY: 120 });
        await container.trigger('mouseup');
        expect(layerTransform()).toContain('translate(30px, 20px)');

        ResizeObserverStub.instances.forEach((observer) => observer.resize());
        await nextTick();
        expect(layerTransform()).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)/);
        expect(Number.parseFloat(imageEl.style.width)).toBeLessThanOrEqual(900 - 48 + 1);

        wrapper.unmount();
    });
});

describe('Scratchpad merge and restore semantics are unchanged', () => {
    it('merges draft then scratchpad then style, with negative appended once', () => {
        expect(mergePromptSegment('portrait', 'golden hour', true, 'append')).toBe('portrait, golden hour');
        expect(mergePromptSegment('portrait', 'golden hour', true, 'prepend')).toBe('golden hour, portrait');

        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';
        scratchpad.positiveEnabled = true;
        scratchpad.negativeEnabled = true;
        scratchpad.placement = 'append';

        const store = useGeneratorStore();
        const config = { ...store.config, prompt: 'portrait', negative: 'blurry', artStyle: 'Cinematic' };
        const resolved = resolvePromptStrings(config);
        expect(resolved.prompt.startsWith('portrait, golden hour, cinematic shot')).toBe(true);
        expect(resolved.negative.startsWith('blurry, watermark, bad lighting')).toBe(true);
    });

    it('restores the standalone draft without duplicating scratchpad context', () => {
        const scratchpad = useScratchpadStore();
        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';
        scratchpad.placement = 'append';

        const store = useGeneratorStore();
        const group = makeGroup('restore');
        group.images = [snapshotImage()];
        store.promptGroups = [group];

        const record = buildInspectionRecord(group, group.images[0], (id) => id);
        expect(record?.displayPrompt).toBe('portrait of a woman');

        store.config.prompt = 'unrelated draft';
        store.applyInspectorPrompt(record!.displayPrompt);
        expect(store.config.prompt).toBe('portrait of a woman');
        expect(store.config.prompt).not.toContain('golden hour');

        // Resolving once adds the context exactly once; the style then wraps that merged text.
        store.config.artStyle = 'No Style';
        expect(resolvePromptStrings(store.config).prompt).toBe('portrait of a woman, golden hour');
    });
});

describe('Saved prompt metadata toggle is unchanged', () => {
    it('renders the strip-on-export toggle and binds it to the store', async () => {
        const store = useGeneratorStore();
        const group = makeGroup('dock');
        group.images = [snapshotImage()];
        store.promptGroups = [group];
        store.selectGroup(group);
        store.selectedImage = group.images[0];

        const dock = mountWithPrime(SavedPromptDock);
        await flushPromises();
        await dock.get('[data-testid="toggle-details"]').trigger('click');
        await flushPromises();

        expect(dock.text()).toContain('Strip metadata on export');
        const checkbox = dock.get('#stripMetaExport');
        expect(store.stripMetadataOnExport).toBe(false);
        await checkbox.setValue(true);
        expect(store.stripMetadataOnExport).toBe(true);
    });
});

describe('Library actions remain rendered and keyboard reachable', () => {
    it('keeps filters, favourites, bulk actions, loupe and inspector controls operable', async () => {
        const store = useGeneratorStore();
        store.promptGroups = [makeGroup('library')];

        const browse = mountWithPrime(BrowseImagesView);
        await flushPromises();

        for (const id of [
            'browse-filters-btn',
            'browse-search-input',
            'browse-scope-all',
            'browse-scope-prior',
            'browse-scope-current',
            'browse-scope-favorites',
            'browse-grid-btn',
            'browse-loupe-btn',
            'browse-results-count',
        ]) {
            expect(browse.find(`[data-testid="${id}"]`).exists(), id).toBe(true);
        }

        // Sort, group and failed-run visibility filters stay reachable.
        expect(browse.find('#browse-sort-select').element.tagName).toBe('SELECT');
        expect(browse.find('#browse-group-select').element.tagName).toBe('SELECT');
        expect(browse.findAll('input[type="checkbox"]').length).toBeGreaterThan(0);

        // Favourite control is a button with a pressed state.
        const favorite = browse.get('[aria-label="Add image to favorites"]');
        expect(favorite.element.tagName).toBe('BUTTON');
        expect(favorite.attributes('aria-pressed')).toBe('false');
        await favorite.trigger('click');
        expect(store.promptGroups[0].images[0].likes).toBe(1);
        expect(browse.get('[aria-label="Remove image from favorites"]').attributes('aria-pressed')).toBe('true');

        // Bulk actions after selecting a tile.
        await browse.get('[aria-label="Select image"]').trigger('click');
        expect(browse.text()).toContain('1 selected');
        expect(browse.findAll('button').some((button) => button.text().includes('Favorite'))).toBe(true);
        expect(browse.findAll('button').some((button) => button.text().includes('Delete Selected'))).toBe(true);
        await browse.get('[aria-label="Deselect image"]').trigger('click');

        // Loupe keeps its arrows and filmstrip.
        await browse.get('[data-testid="browse-loupe-btn"]').trigger('click');
        expect(browse.find('[data-testid="browse-loupe-viewport"]').exists()).toBe(true);
        expect(browse.find('[aria-label="Previous image"]').exists()).toBe(true);
        expect(browse.find('[aria-label="Next image"]').exists()).toBe(true);
        expect(browse.find('.filmstrip').exists()).toBe(true);

        // Inspector actions.
        expect(browse.find('[data-testid="browse-restore-all-btn"]').exists()).toBe(true);
        expect(browse.find('[data-testid="browse-use-prompt-btn"]').exists()).toBe(true);
        expect(browse.find('[aria-label="Delete image"]').exists()).toBe(true);
        expect(browse.find('[data-testid="browse-scratchpad-block"]').exists()).toBe(false);
    });

    it('collapses the rail and inspector into bounded overlays at narrow widths', async () => {
        stubMatchMedia(true);
        const store = useGeneratorStore();
        store.promptGroups = [makeGroup('narrow')];

        const browse = mountWithPrime(BrowseImagesView, { attachTo: document.body });
        await flushPromises();

        const rail = () => browse.get('.filter-rail');
        const filtersToggle = browse.get('[data-testid="browse-filters-btn"]');
        expect(rail().isVisible()).toBe(false);
        expect(filtersToggle.attributes('aria-expanded')).toBe('false');

        await filtersToggle.trigger('click');
        expect(rail().isVisible()).toBe(true);
        expect(rail().classes()).toContain('overlay');
        await browse.get('[data-testid="browse-close-filters"]').trigger('click');
        expect(rail().isVisible()).toBe(false);
        expect(document.activeElement).toBe(filtersToggle.element);

        expect(browse.find('.inspector-drawer').exists()).toBe(false);
        const toggle = browse.get('[aria-controls="library-inspector"]');
        await toggle.trigger('click');
        expect(browse.get('.inspector-drawer').classes()).toContain('overlay');
        const close = browse.get('[data-testid="browse-inspector-close"]');
        expect(close.attributes('aria-label')).toBe('Close inspector');
        await close.trigger('click');
        expect(browse.find('.inspector-drawer').exists()).toBe(false);
        expect(document.activeElement).toBe(toggle.element);

        // Source-level proof of the bounded overlay geometry jsdom cannot lay out.
        const source = componentSource('BrowseImagesView.vue');
        expect(source).toContain('@media (max-width: 1180px)');
        expect(source).toContain('.inspector-drawer.overlay');
        expect(source).toContain('position: absolute');

        browse.unmount();
    });
});

describe('Library keyboard shortcuts only run in the Library workspace', () => {
    it('ignores /, l and e outside Library and honours them inside it', async () => {
        const store = useGeneratorStore();
        const nav = useNavigationStore();
        store.promptGroups = [makeGroup('keys')];

        const input = document.createElement('input');
        document.body.appendChild(input);

        const browse = mountWithPrime(BrowseImagesView, { attachTo: document.body });
        await flushPromises();

        nav.setWorkspace('create');
        input.focus();
        expect(document.activeElement).toBe(input);

        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', cancelable: true }));
        await nextTick();

        expect(document.activeElement).toBe(input);
        expect(store.promptGroups[0].images[0].likes).toBe(0);
        expect(browse.find('[data-testid="browse-loupe-viewport"]').exists()).toBe(false);
        expect(document.activeElement).not.toBe(browse.get('[data-testid="browse-search-input"]').element);

        nav.setWorkspace('library');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', cancelable: true }));
        await nextTick();
        expect(store.promptGroups[0].images[0].likes).toBe(1);

        window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', cancelable: true }));
        await nextTick();
        expect(document.activeElement).toBe(browse.get('[data-testid="browse-search-input"]').element);

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', cancelable: true }));
        await nextTick();
        expect(browse.find('[data-testid="browse-loupe-viewport"]').exists()).toBe(true);

        browse.unmount();
        input.remove();
    });
});

describe('Create declutter keeps secondary controls reachable', () => {
    it('labels the provider selector as the image provider and never invents connection status', async () => {
        const panel = mountWithPrime(ControlPanel);
        await flushPromises();

        expect(panel.get('label[for="image-provider"]').text()).toBe('Image provider');
        expect(panel.text()).not.toMatch(/connected|latency|\b\d+\s*ms\b/i);
    });

    it('collapses negative, style and advanced controls while keeping every id mounted', async () => {
        const store = useGeneratorStore();
        store.config.negative = 'blurry';
        const panel = mountWithPrime(ControlPanel);
        await flushPromises();

        const disclosures = panel.findAll('details');
        const summaryTexts = disclosures.map((details) => details.get('summary').text());
        expect(summaryTexts).toEqual(expect.arrayContaining(['Negative prompt', 'Style', 'Advanced settings']));
        for (const details of disclosures) {
            expect((details.element as HTMLDetailsElement).open).toBe(false);
        }

        for (const id of [
            'negative-prompt-input',
            'expand-negative-prompt-btn',
            'clear-negative-prompt-btn',
            'advanced-settings',
        ]) {
            expect(panel.find(`[data-testid="${id}"]`).exists(), id).toBe(true);
        }
        expect(panel.find('button.style-trigger-btn').exists()).toBe(true);
        expect((panel.get('[data-testid="advanced-settings"]').element as HTMLDetailsElement).tagName).toBe('DETAILS');
        expect(panel.find('[data-testid="improve-prompt-btn"]').exists()).toBe(true);
    });

    it('reveals the external-file inspector and strip-metadata toggle through the top-bar toggle', async () => {
        const store = useGeneratorStore();
        const group = makeGroup('declutter-dock');
        group.images = [snapshotImage()];

        const wrapper = mountWithPrime(App, { attachTo: document.body });
        await flushPromises();

        expect(wrapper.get('[data-testid="saved-prompt-dock"]').isVisible()).toBe(false);

        const toggle = wrapper.get('[data-testid="saved-prompt-toggle"]');
        await toggle.trigger('click');
        await flushPromises();

        expect(wrapper.get('[data-testid="saved-prompt-dock"]').isVisible()).toBe(true);
        expect(wrapper.get('[data-testid="inspect-file-btn"]').isVisible()).toBe(true);

        store.promptGroups = [group];
        store.selectGroup(group);
        store.selectedImage = group.images[0];
        await flushPromises();

        expect(wrapper.get('[data-testid="saved-prompt-dock"]').isVisible()).toBe(true);
        expect(wrapper.get('[data-testid="saved-prompt-text"]').text()).toContain('portrait of a woman');

        await wrapper.get('[data-testid="toggle-details"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="dock-details"]').text()).toContain('Strip metadata on export');
        expect(wrapper.find('#stripMetaExport').exists()).toBe(true);

        wrapper.unmount();
    });
});

describe('Shell containment at the supported window sizes', () => {
    it.each([
        [1280, 860],
        [1024, 720],
    ])('keeps Create and Library inside %ix%i without shell overflow', async (width, height) => {
        Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
        Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
        window.dispatchEvent(new Event('resize'));

        const wrapper = mountWithPrime(App, { attachTo: document.body });
        await flushPromises();

        expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(document.documentElement.clientHeight);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth);

        const create = wrapper.get('[data-testid="workspace-create"]');
        const generate = create.findAll('button').find((button) => button.text().includes('Generate'));
        expect(generate, 'Generate must stay rendered').toBeTruthy();
        expect(create.get('.control-section').element.contains(generate!.element)).toBe(true);

        // The dock is sticky inside the bounded control pane, so it cannot be clipped by the shell.
        expect(create.get('.action-dock').element.contains(generate!.element)).toBe(true);
        const controlSource = componentSource('ControlPanel.vue');
        expect(controlSource).toContain('position: sticky');
        expect(controlSource).toContain('.action-dock');

        expect(wrapper.get('[data-testid="workspace-library"]').find('.browse-root').exists()).toBe(true);

        wrapper.unmount();
    });
});

describe('Reskinned surfaces use semantic theme tokens only', () => {
    it('has no PrimeVue palette or light-only literals in the owned components', () => {
        for (const name of ownedComponents) {
            const source = componentSource(name);
            expect(source, `${name} should not use --p-* palette values`).not.toMatch(/var\(--p-/);
            expect(source, `${name} should not hard-code the old danger red`).not.toContain('#ef4444');
            expect(source, `${name} should use --app-* tokens`).toMatch(/var\(--app-/);
        }

        // Both themes define the tokens the reskin relies on.
        for (const block of [':root', 'html.p-dark']) {
            const start = globalStyles.indexOf(`${block} {`);
            const end = globalStyles.indexOf('}', start);
            const declarations = globalStyles.slice(start, end);
            for (const token of ['--app-text', '--app-panel', '--app-border', '--app-accent', '--app-accent-fg']) {
                expect(declarations, `${block} ${token}`).toContain(`${token}:`);
            }
        }
    });

    it('renders the Create column under both theme classes', async () => {
        const darkPanel = mountWithPrime(ControlPanel);
        await flushPromises();
        document.documentElement.classList.add('p-dark');
        await nextTick();
        expect(darkPanel.find('[data-testid="provider-switcher"]').exists()).toBe(true);
        expect(darkPanel.find('[data-testid="advanced-settings"]').exists()).toBe(true);

        document.documentElement.classList.remove('p-dark');
        await nextTick();
        expect(darkPanel.find('[data-testid="provider-switcher"]').exists()).toBe(true);
    });
});
