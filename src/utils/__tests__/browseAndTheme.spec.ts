import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp } from 'vue';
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
});
