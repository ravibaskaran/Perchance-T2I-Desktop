import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import { useThemeStore } from '../../stores/themeStore';
import { useGeneratorStore, type PromptGroup } from '../../stores/generatorStore';
import * as imageCache from '../imageCache';
import PromptList from '../../components/PromptList.vue';
import BrowseImagesView from '../../components/BrowseImagesView.vue';
import ImagePreview from '../../components/ImagePreview.vue';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async () => () => {}),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

function makeGroup(overrides: Partial<PromptGroup> & { id: string; promptText?: string }): PromptGroup {
    const promptText = overrides.promptText ?? 'architectural courtyard';
    return {
        id: overrides.id,
        sessionId: overrides.sessionId,
        createdAt: overrides.createdAt ?? new Date('2026-11-29T12:00:00Z'),
        config: {
            provider: 'proxy',
            prompt: promptText,
            negative: 'blurry',
            artStyle: 'Architectural',
            model: 'zimage',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
            ...(overrides.config || {}),
        },
        images: overrides.images ?? [
            {
                id: `${overrides.id}-img-1`,
                seed: 12345,
                path: 'blob:test-1',
                createdAt: new Date('2026-11-29T12:00:00Z'),
                status: 'completed',
                likes: 0,
            },
        ],
    };
}

describe('Dark/Light/System theming, session isolation, and Browse Images UI', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        document.documentElement.className = '';
        delete document.documentElement.dataset.theme;
        vi.restoreAllMocks();
    });

    it('supports system, light, and dark theme modes and persists preference cleanly', () => {
        const matchMock = vi.fn().mockImplementation(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }));
        Object.defineProperty(window, 'matchMedia', { value: matchMock, configurable: true });

        const themeStore = useThemeStore();
        themeStore.initThemeListener();

        expect(themeStore.preference).toBe('system');
        expect(themeStore.resolvedTheme).toBe('light');
        expect(document.documentElement.classList.contains('p-dark')).toBe(false);
        expect(document.documentElement.dataset.theme).toBe('light');

        themeStore.setPreference('dark');
        expect(themeStore.resolvedTheme).toBe('dark');
        expect(document.documentElement.classList.contains('p-dark')).toBe(true);
        expect(document.documentElement.dataset.theme).toBe('dark');

        themeStore.setPreference('light');
        expect(themeStore.resolvedTheme).toBe('light');
        expect(document.documentElement.classList.contains('p-dark')).toBe(false);
    });

    it('keeps Create workspace empty of prior-session images on startup while preserving them for Browse Images', async () => {
        const store = useGeneratorStore();
        store.promptGroups = [
            makeGroup({ id: 'old-1', sessionId: 'prior-session-uuid', promptText: 'yesterday neon alley' }),
        ];

        vi.spyOn(imageCache, 'loadFromCache').mockResolvedValue('blob:restored-old');
        const deleteCacheSpy = vi.spyOn(imageCache, 'deleteFromCache').mockResolvedValue();

        await store.loadHistoryImages();
        store.startFreshCreateSession();

        expect(store.currentSessionGroups).toHaveLength(0);
        expect(store.priorSessionGroups).toHaveLength(1);
        expect(store.selectedGroup).toBeNull();
        expect(store.selectedImage).toBeNull();

        const promptList = mount(PromptList, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();
        expect(promptList.text()).toContain('No prompts in this session');
        expect(promptList.find('[data-testid="prompt-list-open-browse"]').exists()).toBe(true);

        // Adding a new prompt in the active session shows only the current session item in Create
        const currentGroup = store.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'fresh session sunbeams',
            negative: '',
            artStyle: 'No Style',
            model: 'zimage',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        store.addImageToGroup(currentGroup.id, {
            id: 'cur-img-1',
            seed: 999,
            path: 'blob:cur-1',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });
        await flushPromises();

        expect(store.currentSessionGroups).toHaveLength(1);
        expect(promptList.text()).toContain('fresh session sunbeams');
        expect(promptList.text()).not.toContain('yesterday neon alley');

        // Clearing prior sessions removes old blobs without touching current session
        const removed = await store.clearPriorSessions();
        expect(removed).toBe(1);
        expect(deleteCacheSpy).toHaveBeenCalledWith('old-1-img-1');
        expect(store.promptGroups).toHaveLength(1);
        expect(store.currentSessionGroups).toHaveLength(1);
    });

    it('filters prior/current/favorite images, toggles Loupe view, and restores settings back to Create', async () => {
        const store = useGeneratorStore();
        const priorGroup = makeGroup({
            id: 'prior-g',
            sessionId: 'older-run',
            promptText: 'misty mountain lake',
            config: {
                provider: 'proxy',
                prompt: 'misty mountain lake',
                negative: 'crowds',
                artStyle: 'Pencil',
                model: 'flux',
                guidanceScale: 5,
                width: 1344,
                height: 768,
                language: 'en',
            },
            images: [
                {
                    id: 'prior-img-1',
                    seed: 777111,
                    path: 'blob:prior-lake',
                    createdAt: new Date('2026-11-28T10:00:00Z'),
                    status: 'completed',
                    likes: 2,
                },
            ],
        });
        const currentGroup = makeGroup({
            id: 'cur-g',
            sessionId: store.currentSessionId,
            promptText: 'indoor cozy café',
            images: [
                {
                    id: 'cur-img-1',
                    seed: 555222,
                    path: 'blob:cur-cafe',
                    createdAt: new Date(),
                    status: 'completed',
                    likes: 0,
                },
            ],
        });
        store.promptGroups = [currentGroup, priorGroup];

        const browse = mount(BrowseImagesView, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        expect(browse.get('[data-testid="browse-results-count"]').text()).toContain('Showing 2 of 2 images');

        await browse.get('[data-testid="browse-scope-prior"]').trigger('click');
        expect(browse.get('[data-testid="browse-results-count"]').text()).toContain('Showing 1 of 2 images');
        expect(browse.find('[data-testid="browse-tile-prior-img-1"]').exists()).toBe(true);
        expect(browse.find('[data-testid="browse-tile-cur-img-1"]').exists()).toBe(false);

        await browse.get('[data-testid="browse-scope-current"]').trigger('click');
        expect(browse.find('[data-testid="browse-tile-cur-img-1"]').exists()).toBe(true);

        await browse.get('[data-testid="browse-scope-favorites"]').trigger('click');
        expect(browse.find('[data-testid="browse-tile-prior-img-1"]').exists()).toBe(true);

        await browse.get('[data-testid="browse-loupe-btn"]').trigger('click');
        expect(browse.find('[data-testid="browse-loupe-viewport"]').exists()).toBe(true);

        await browse.get('[data-testid="browse-restore-all-btn"]').trigger('click');
        expect(store.config.prompt).toBe('misty mountain lake');
        expect(store.config.model).toBe('flux');
        expect(store.config.width).toBe(1344);
        expect(store.config.seed).toBe(777111);
        expect(browse.emitted('switch-to-create')).toBeTruthy();
    });

    it('exposes browse image cards as named, keyboard-focusable actions', async () => {
        const store = useGeneratorStore();
        store.promptGroups = [makeGroup({
            id: 'accessible-card',
            sessionId: store.currentSessionId,
            promptText: 'misty garden path',
        })];

        const browse = mount(BrowseImagesView, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        const tile = browse.get('[data-testid="browse-tile-accessible-card-img-1"]');
        const action = tile.get('button.tile-main-action');
        expect(action.element.tagName).toBe('BUTTON');
        expect((action.element as HTMLButtonElement).tabIndex).toBe(0);
        expect(action.attributes('aria-label')).toBe('Open image details: misty garden path');
        expect(tile.findAll('.tile-overlay button').map((button) => button.attributes('aria-label'))).toEqual([
            'Select image',
            'Open image in Loupe',
            'Add image to favorites',
        ]);

        await action.trigger('click');
        expect(browse.find('.inspector-drawer').exists()).toBe(true);
    });

    describe('ImagePreview stage auto-fit', () => {
        const stageRect = (width: number, height: number): DOMRect => ({
            width,
            height,
            top: 0,
            left: 0,
            right: width,
            bottom: height,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        } as DOMRect);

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

        const makeFitGroup = (label: string, width: number, height: number) =>
            makeGroup({
                id: `fit-${label}`,
                promptText: `fit ${label}`,
                config: {
                    provider: 'proxy',
                    prompt: `fit ${label}`,
                    negative: '',
                    artStyle: 'No Style',
                    model: 'zimage',
                    guidanceScale: 7,
                    width,
                    height,
                    language: 'en',
                },
            });

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        it('shows a concise empty stage with Open library and no fabricated counts', async () => {
            const store = useGeneratorStore();
            store.promptGroups = [makeGroup({ id: 'prior-empty', sessionId: 'previous-session' })];

            const wrapper = mount(ImagePreview, {
                global: {
                    plugins: [PrimeVue],
                    directives: { tooltip: Tooltip },
                },
            });
            await nextTick();

            expect(wrapper.find('[data-testid="preview-image"]').exists()).toBe(false);
            expect(wrapper.get('.empty-title').text()).toBe('Your next image will appear here');
            expect(wrapper.text()).not.toMatch(/\d/);
            expect(wrapper.text()).not.toContain('Browse Previous Sessions');

            const open = wrapper.get('[data-testid="preview-open-browse"]');
            expect(open.text()).toBe('Open library');
            await open.trigger('click');
            expect(wrapper.emitted('open-browse')).toHaveLength(1);

            wrapper.unmount();
        });

        it('fits portrait, square, and landscape images to the live stage, then zoom resets to the fitted baseline', async () => {
            vi.stubGlobal('ResizeObserver', ResizeObserverStub);
            ResizeObserverStub.instances = [];

            const store = useGeneratorStore();
            const cases = [
                { label: 'portrait', width: 768, height: 1024 },
                { label: 'square', width: 1024, height: 1024 },
                { label: 'landscape', width: 1920, height: 1088 },
            ];
            const groups = cases.map((c) => makeFitGroup(c.label, c.width, c.height));

            let stageWidth = 900;
            let stageHeight = 640;
            const inset = 24;

            store.promptGroups = groups;
            store.selectedGroup = groups[0];
            store.selectedImage = groups[0].images[0];

            const wrapper = mount(ImagePreview, {
                global: {
                    plugins: [PrimeVue],
                    directives: { tooltip: Tooltip },
                },
            });
            await nextTick();

            const container = wrapper.get('[data-testid="preview-container"]');
            const imageWrapper = wrapper.get('[data-testid="preview-image"]');
            const imageEl = imageWrapper.element as HTMLImageElement;

            // jsdom reports a zero-sized stage, so the component keeps the CSS contain fallback.
            expect(imageEl.style.width).toBe('100%');
            expect(imageEl.style.height).toBe('100%');
            expect(imageEl.style.maxWidth).toBe('100%');
            expect(imageEl.style.maxHeight).toBe('100%');

            Object.defineProperty(container.element, 'getBoundingClientRect', {
                configurable: true,
                value: () => stageRect(stageWidth, stageHeight),
            });

            for (let i = 0; i < cases.length; i += 1) {
                const c = cases[i];
                store.selectedGroup = groups[i];
                store.selectedImage = groups[i].images[0];
                await nextTick();

                Object.defineProperty(imageEl, 'naturalWidth', { configurable: true, value: c.width });
                Object.defineProperty(imageEl, 'naturalHeight', { configurable: true, value: c.height });
                await imageWrapper.trigger('load');
                await nextTick();

                const availWidth = stageWidth - inset * 2;
                const availHeight = stageHeight - inset * 2;
                const fittedWidth = Number.parseFloat(imageEl.style.width);
                const fittedHeight = Number.parseFloat(imageEl.style.height);

                expect(Number.isFinite(fittedWidth) && Number.isFinite(fittedHeight)).toBe(true);
                expect(fittedWidth).toBeLessThanOrEqual(availWidth + 1);
                expect(fittedHeight).toBeLessThanOrEqual(availHeight + 1);
                // Aspect ratio is preserved and one axis fills the stage, so the image never overflows.
                expect(Math.abs(fittedWidth / fittedHeight - c.width / c.height)).toBeLessThan(0.01);
                expect(Math.min(availWidth - fittedWidth, availHeight - fittedHeight)).toBeLessThan(1.5);
                expect(imageEl.style.maxWidth).toBe('100%');
                expect(imageEl.style.maxHeight).toBe('100%');
            }

            // Wheel zoom works on top of the fitted baseline.
            await container.trigger('wheel', { deltaY: -100, clientX: 450, clientY: 320 });
            expect(wrapper.get('.zoom-level').text()).toBe('110%');
            const layer = wrapper.get('.zoom-layer');
            expect(layer.attributes('style')).toContain('scale(1.1)');

            // Click-drag panning still moves the zoomed image.
            await container.trigger('mousedown', { clientX: 450, clientY: 320 });
            await container.trigger('mousemove', { clientX: 490, clientY: 350 });
            await container.trigger('mouseup');
            expect(layer.attributes('style')).toContain('translate(-5px, -2px)');

            // Double-click returns to the fitted baseline (100%).
            await container.trigger('dblclick');
            await nextTick();
            expect(wrapper.find('.zoom-level').exists()).toBe(false);
            const layerTransform = () => (wrapper.get('.zoom-layer').element as HTMLElement).style.transform;
            expect(layerTransform()).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)/);

            // Panning at the fitted baseline, then resizing the window, re-centers the image.
            await container.trigger('mousedown', { clientX: 100, clientY: 100 });
            await container.trigger('mousemove', { clientX: 130, clientY: 120 });
            await container.trigger('mouseup');
            expect(layer.attributes('style')).toContain('translate(30px, 20px)');

            stageWidth = 600;
            stageHeight = 400;
            ResizeObserverStub.instances.forEach((observer) => observer.resize());
            await nextTick();

            expect(layerTransform()).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)/);
            expect(layerTransform()).not.toContain('translate(30px');
            expect(Number.parseFloat(imageEl.style.width)).toBeLessThanOrEqual(600 - inset * 2 + 1);
            expect(Number.parseFloat(imageEl.style.height)).toBeLessThanOrEqual(400 - inset * 2 + 1);

            wrapper.unmount();
        });
    });
});
