import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import App from '../../App.vue';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore } from '../../stores/generatorStore';
import { useScratchpadStore } from '../../stores/scratchpadStore';
import { useThemeStore } from '../../stores/themeStore';
import { useNavigationStore } from '../../stores/navigationStore';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => () => {},
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

function setupEnvironment() {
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
    vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
    });
    vi.stubGlobal('URL', {
        createObjectURL: vi.fn(() => 'blob:navigation-mock'),
        revokeObjectURL: vi.fn(),
    });
}

function mountApp() {
    return mount(App, {
        global: {
            plugins: [PrimeVue],
            directives: { tooltip: Tooltip },
        },
    });
}

describe('Shell navigation across the four workspaces', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        document.documentElement.className = '';
        delete document.documentElement.dataset.theme;
        invokeMock.mockReset();
        setupEnvironment();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('renders Create, Library, Scratchpad and Settings with the legacy browse alias', async () => {
        const wrapper = mountApp();
        await flushPromises();

        expect(wrapper.get('[data-testid="workspace-create-btn"]').text()).toContain('Create');
        expect(wrapper.get('[data-testid="workspace-library-btn"]').text()).toContain('Library');
        expect(wrapper.get('[data-testid="workspace-scratchpad-btn"]').text()).toContain('Scratchpad');
        expect(wrapper.get('[data-testid="workspace-settings-btn"]').text()).toContain('Settings');

        const alias = wrapper.get('[data-testid="workspace-browse-btn"]');
        expect(alias.element.closest('button')).toBe(wrapper.get('[data-testid="workspace-library-btn"]').element);

        await alias.trigger('click');
        await flushPromises();
        expect(useNavigationStore().workspace).toBe('library');
        // Navigation is transient UI state and must not reach localStorage.
        expect(localStorage.getItem('navigation')).toBeNull();
    });

    it('keeps every workspace mounted and only hides the inactive ones', async () => {
        const nav = useNavigationStore();
        const wrapper = mountApp();
        await flushPromises();

        const createSection = wrapper.get('[data-testid="workspace-create"]');
        expect(createSection.attributes('style') ?? '').not.toContain('display: none');
        const createElement = createSection.element;
        const libraryElement = wrapper.get('[data-testid="workspace-library"]').element;

        await wrapper.get('[data-testid="workspace-library-btn"]').trigger('click');
        await flushPromises();

        // Create is hidden with v-show, so the same mounted element stays alive.
        expect(nav.workspace).toBe('library');
        expect(wrapper.get('[data-testid="workspace-create"]').element).toBe(createElement);
        expect(wrapper.get('[data-testid="workspace-create"]').attributes('style') ?? '').toContain('display: none');
        expect(wrapper.get('[data-testid="workspace-library"]').attributes('style') ?? '').not.toContain('display: none');

        await wrapper.get('[data-testid="workspace-scratchpad-btn"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="workspace-library"]').element).toBe(libraryElement);
        expect(wrapper.get('[data-testid="workspace-library"]').attributes('style') ?? '').toContain('display: none');
        expect(wrapper.get('[data-testid="workspace-scratchpad"]').attributes('style') ?? '').not.toContain('display: none');
        const scratchpadElement = wrapper.get('[data-testid="workspace-scratchpad"]').element;

        await wrapper.get('[data-testid="workspace-settings-btn"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="workspace-scratchpad"]').element).toBe(scratchpadElement);
        expect(wrapper.get('[data-testid="workspace-settings"]').attributes('style') ?? '').not.toContain('display: none');
    });

    it('survives navigation with the Create draft, scratchpad toggles, Library filters and theme intact', async () => {
        const store = useGeneratorStore();
        const scratchpad = useScratchpadStore();
        const theme = useThemeStore();
        const wrapper = mountApp();
        await flushPromises();

        const draftInput = wrapper.get('[data-testid="workspace-create"] [data-testid="positive-prompt-input"]');
        await draftInput.setValue('draft kept across workspaces');
        expect(store.config.prompt).toBe('draft kept across workspaces');

        const posToggle = wrapper.get('[data-testid="workspace-scratchpad"] [data-testid="scratchpad-pos-toggle"]');
        await posToggle.setValue(false);
        scratchpad.positiveText = 'persistent rim light';
        await nextTick();
        expect(scratchpad.positiveEnabled).toBe(false);

        const search = wrapper.get('[data-testid="workspace-library"] [data-testid="browse-search-input"]');
        await search.setValue('courtyard');
        await wrapper.get('[data-testid="workspace-library"] [data-testid="browse-scope-prior"]').trigger('click');

        await wrapper.get('[data-testid="workspace-settings-btn"]').trigger('click');
        await flushPromises();
        await wrapper.get('[data-testid="theme-btn-dark"]').trigger('click');
        expect(theme.preference).toBe('dark');
        expect(document.documentElement.classList.contains('p-dark')).toBe(true);

        await wrapper.get('[data-testid="workspace-create-btn"]').trigger('click');
        await flushPromises();

        // Same DOM nodes, same values: nothing was unmounted and rebuilt.
        expect((wrapper.get('[data-testid="workspace-create"] [data-testid="positive-prompt-input"]').element as HTMLTextAreaElement).value)
            .toBe('draft kept across workspaces');
        expect((wrapper.get('[data-testid="workspace-scratchpad"] [data-testid="scratchpad-pos-toggle"]').element as HTMLInputElement).checked)
            .toBe(false);
        expect(scratchpad.positiveText).toBe('persistent rim light');

        await wrapper.get('[data-testid="workspace-library-btn"]').trigger('click');
        await flushPromises();
        expect((wrapper.get('[data-testid="workspace-library"] [data-testid="browse-search-input"]').element as HTMLInputElement).value)
            .toBe('courtyard');
        expect(wrapper.get('[data-testid="workspace-library"] [data-testid="browse-scope-prior"]').classes())
            .toContain('active');
    });

    it('keeps the header theme switcher working from inside every workspace', async () => {
        const theme = useThemeStore();
        const wrapper = mountApp();
        await flushPromises();

        for (const workspace of ['create', 'library', 'scratchpad', 'settings']) {
            await wrapper.get(`[data-testid="workspace-${workspace}-btn"]`).trigger('click');
            await flushPromises();

            await wrapper.get('[data-testid="theme-btn-dark"]').trigger('click');
            expect(theme.preference).toBe('dark');
            expect(wrapper.get('[data-testid="theme-btn-dark"]').classes()).toContain('active');

            await wrapper.get('[data-testid="theme-btn-light"]').trigger('click');
            expect(theme.preference).toBe('light');
            expect(wrapper.get('[data-testid="theme-btn-light"]').classes()).toContain('active');
        }

        await wrapper.get('[data-testid="theme-btn-system"]').trigger('click');
        expect(theme.preference).toBe('system');
    });

    it('keeps the header scratchpad pill toggling the Create tray with Off/Pos/active states', async () => {
        const scratchpad = useScratchpadStore();
        const wrapper = mountApp();
        await flushPromises();

        const pill = wrapper.get('[data-testid="header-scratchpad-btn"]');
        expect(pill.text()).toContain('Off');
        expect(pill.classes()).not.toContain('active');

        await pill.trigger('click');
        await flushPromises();
        expect(scratchpad.isOpen).toBe(true);

        // The tray still sits inside the Create main area, above the preview stage.
        const mainArea = wrapper.get('.main-area');
        const posInput = mainArea.get('[data-testid="scratchpad-pos-input"]');
        const preview = mainArea.get('.preview-area');
        expect(posInput.element.compareDocumentPosition(preview.element) & Node.DOCUMENT_POSITION_FOLLOWING)
            .toBeTruthy();

        scratchpad.positiveText = 'golden hour';
        await flushPromises();
        const activePill = wrapper.get('[data-testid="header-scratchpad-btn"]');
        expect(activePill.classes()).toContain('active');
        expect(activePill.text()).toContain('Pos');
    });

    it('never starts a generation when navigating between workspaces', async () => {
        const store = useGeneratorStore();
        const generateSpy = vi.spyOn(store, 'generate');
        const wrapper = mountApp();
        await flushPromises();

        for (const workspace of ['library', 'scratchpad', 'settings', 'create']) {
            await wrapper.get(`[data-testid="workspace-${workspace}-btn"]`).trigger('click');
            await flushPromises();
        }

        expect(generateSpy).not.toHaveBeenCalled();
        expect(store.isGenerating).toBe(false);
    });

    it('opens the existing provider settings dialog from the Settings connections', async () => {
        const wrapper = mountApp();
        await flushPromises();

        await wrapper.get('[data-testid="workspace-settings-btn"]').trigger('click');
        await flushPromises();

        // All five existing provider sections stay reachable from this workspace.
        for (const id of ['builtin', 'colab', 'pollinations', 'freellm', 'moss']) {
            expect(wrapper.find(`[data-testid="settings-provider-${id}"]`).exists()).toBe(true);
            expect(wrapper.find(`[data-testid="settings-open-${id}"]`).exists()).toBe(true);
        }

        await wrapper.get('[data-testid="settings-open-colab"]').trigger('click');
        await flushPromises();

        expect(document.body.textContent).toContain('Manage Providers & Models');
        expect(document.body.querySelector('[data-testid="settings-nav-colab"]')?.className).toContain('active');
    });
});
