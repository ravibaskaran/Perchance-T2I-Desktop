import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import App from '../../App.vue';
import HistoryPanel from '../../components/HistoryPanel.vue';
import ConfirmDialog from 'primevue/confirmdialog';
import Toast from 'primevue/toast';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore, type PromptGroup } from '../../stores/generatorStore';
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

    it('keeps the Create surface uncluttered on a fresh session', async () => {
        const store = useGeneratorStore();
        const wrapper = mountApp();
        await flushPromises();

        // The concept nav has four destinations; the header pill is gone.
        expect(wrapper.find('[data-testid="header-scratchpad-btn"]').exists()).toBe(false);

        const summary = wrapper.get('[data-testid="scratchpad-summary"]');
        expect(summary.attributes('role')).toBe('group');
        expect(summary.attributes('aria-label')).toBe('Scratchpad status');
        expect(summary.text()).toContain('Scratchpad off (Off)');

        const toggle = wrapper.get('[data-testid="saved-prompt-toggle"]');
        expect(toggle.attributes('aria-expanded')).toBe('false');
        expect(toggle.attributes('aria-controls')).toBe('saved-prompt-dock');

        // Empty panels stay mounted (v-show) so their store subscriptions survive, but are hidden.
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style')).toContain('display: none');
        expect(wrapper.get('.prompt-section').attributes('style')).toContain('display: none');
        expect(wrapper.get('.history-area').attributes('style')).toContain('display: none');
        expect(wrapper.get('.left-sidebar').classes()).toContain('prompt-list-hidden');

        // The scratchpad tray now lives only in the Scratchpad workspace.
        expect(wrapper.get('.main-area').find('[data-testid="scratchpad-pos-input"]').exists()).toBe(false);
        expect(store.promptGroups).toHaveLength(0);
    });

    it('hides every empty panel on a fresh Create even when prior sessions have images', async () => {
        const store = useGeneratorStore();
        const priorGroup: PromptGroup = {
            id: 'prior-session-group',
            sessionId: 'prior-session-uuid',
            createdAt: new Date('2026-12-01T10:00:00Z'),
            config: {
                provider: 'proxy',
                prompt: 'prior session harbour',
                negative: '',
                artStyle: 'No Style',
                model: 'zimage',
                guidanceScale: 7,
                width: 1024,
                height: 1024,
                language: 'en',
            },
            images: [{
                id: 'prior-session-image',
                seed: 1234,
                path: 'blob:prior-session',
                createdAt: new Date('2026-12-01T10:00:00Z'),
                status: 'completed',
                likes: 0,
            }],
        };
        store.promptGroups = [priorGroup];

        const wrapper = mountApp();
        await flushPromises();

        expect(store.priorSessionGroups).toHaveLength(1);
        expect(store.currentSessionGroups).toHaveLength(0);
        expect(store.selectedGroup).toBeNull();

        // The three empty panels stay mounted for their subscriptions but render nothing visible.
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style')).toContain('display: none');
        expect(wrapper.get('.prompt-section').attributes('style')).toContain('display: none');
        expect(wrapper.get('.history-area').attributes('style')).toContain('display: none');
        expect(wrapper.get('.left-sidebar').classes()).toContain('prompt-list-hidden');

        const mainArea = wrapper.get('.main-area');
        expect(mainArea.find('.create-topbar').exists()).toBe(true);
        expect(mainArea.find('[data-testid="preview-open-browse"]').exists()).toBe(true);

        // HistoryPanel still hosts the app's only ConfirmDialog and one Toast while hidden.
        const history = wrapper.findComponent(HistoryPanel);
        expect(history.exists()).toBe(true);
        expect((history.element as HTMLElement).style.display).toBe('none');
        expect(wrapper.findComponent(ConfirmDialog).exists()).toBe(true);
        expect(wrapper.findComponent(Toast).exists()).toBe(true);

        // Selecting a group reveals the history panel and the dock.
        store.selectGroup(store.priorSessionGroups[0]);
        await flushPromises();
        expect(wrapper.get('.history-area').attributes('style') ?? '').not.toContain('display: none');
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style') ?? '')
            .not.toContain('display: none');

        // Clearing the selection hides them again.
        store.startFreshCreateSession();
        await flushPromises();
        expect(wrapper.get('.history-area').attributes('style')).toContain('display: none');
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style')).toContain('display: none');

        // The top-bar toggle still opens the external-file inspector with no selection.
        await wrapper.get('[data-testid="saved-prompt-toggle"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style') ?? '')
            .not.toContain('display: none');
        expect(wrapper.get('[data-testid="inspect-file-btn"]').isVisible()).toBe(true);

        // The strip-on-export toggle is reachable once a saved prompt is inspected.
        store.selectGroup(store.priorSessionGroups[0]);
        await flushPromises();
        await wrapper.get('[data-testid="toggle-details"]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="dock-details"]').text()).toContain('Strip metadata on export');
        expect(wrapper.find('#stripMetaExport').exists()).toBe(true);
    });

    it('opens the saved prompt dock from the top bar and auto-shows it for a selected image', async () => {
        const store = useGeneratorStore();
        const wrapper = mountApp();
        await flushPromises();

        const toggle = wrapper.get('[data-testid="saved-prompt-toggle"]');
        await toggle.trigger('click');
        await flushPromises();
        expect(toggle.attributes('aria-expanded')).toBe('true');
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').isVisible()).toBe(true);
        expect(wrapper.find('[data-testid="inspect-file-btn"]').exists()).toBe(true);

        await toggle.trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style')).toContain('display: none');

        const group = store.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'selected image prompt',
            negative: '',
            artStyle: 'No Style',
            model: 'zimage',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        store.addImageToGroup(group.id, {
            id: 'selection-img-1',
            seed: 4242,
            path: 'blob:selection-1',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });
        store.selectGroup(group);
        await flushPromises();

        expect(wrapper.get('[data-testid="saved-prompt-dock"]').isVisible()).toBe(true);
        expect(wrapper.get('[data-testid="saved-prompt-toggle"]').attributes('aria-expanded')).toBe('true');
    });

    it('toggles the saved prompt dock with a selection and resets the override on selection change', async () => {
        const store = useGeneratorStore();
        const wrapper = mountApp();
        await flushPromises();

        const group = store.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'selected dock prompt',
            negative: '',
            artStyle: 'No Style',
            model: 'zimage',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        store.addImageToGroup(group.id, {
            id: 'dock-toggle-img-1',
            seed: 5150,
            path: 'blob:dock-toggle-1',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });
        store.selectGroup(group);
        await flushPromises();

        const toggle = wrapper.get('[data-testid="saved-prompt-toggle"]');
        const dock = () => wrapper.get('[data-testid="saved-prompt-dock"]');
        expect(dock().isVisible()).toBe(true);
        expect(toggle.attributes('aria-expanded')).toBe('true');
        expect(toggle.text()).toContain('Hide saved prompt');

        // With a selection the toggle now genuinely hides the dock, not just a flag.
        // Detached mounts make jsdom's computed style ignore v-show, so assert the rendered style
        // exactly as the existing hidden-panel tests in this file do.
        await toggle.trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style')).toContain('display: none');
        expect(toggle.attributes('aria-expanded')).toBe('false');
        expect(toggle.text()).toContain('Show saved prompt');

        await toggle.trigger('click');
        await flushPromises();
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style') ?? '')
            .not.toContain('display: none');
        expect(toggle.attributes('aria-expanded')).toBe('true');

        // Clearing the selection drops the explicit override and returns to automatic (hidden).
        store.startFreshCreateSession();
        await flushPromises();
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style')).toContain('display: none');
        expect(toggle.attributes('aria-expanded')).toBe('false');

        // A later selection auto-shows it again: no stale override survived the reset.
        store.selectGroup(group);
        await flushPromises();
        expect(wrapper.get('[data-testid="saved-prompt-dock"]').attributes('style') ?? '')
            .not.toContain('display: none');
        expect(toggle.attributes('aria-expanded')).toBe('true');
    });

    it('summarises the scratchpad and sends Edit to the Scratchpad workspace without changing it', async () => {
        const scratchpad = useScratchpadStore();
        const nav = useNavigationStore();
        const wrapper = mountApp();
        await flushPromises();

        const summary = wrapper.get('[data-testid="scratchpad-summary"]');
        expect(summary.text()).toContain('Scratchpad off (Off)');

        scratchpad.positiveText = 'golden hour';
        scratchpad.negativeText = 'watermark';
        await flushPromises();
        expect(summary.text()).toContain('Scratchpad on (Pos+Neg)');
        expect(scratchpad.isOpen).toBe(false);

        await wrapper.get('[data-testid="scratchpad-edit-btn"]').trigger('click');
        await flushPromises();
        expect(nav.workspace).toBe('scratchpad');

        // Reading and navigating never mutate the stored context.
        expect(scratchpad.positiveText).toBe('golden hour');
        expect(scratchpad.negativeText).toBe('watermark');
        expect(scratchpad.positiveEnabled).toBe(true);
        expect(scratchpad.negativeEnabled).toBe(true);
        expect(scratchpad.placement).toBe('append');
        expect(scratchpad.isOpen).toBe(false);
    });

    it('shows the prompt list and previous outputs once the session has groups, restoring the split grid', async () => {
        const store = useGeneratorStore();
        const wrapper = mountApp();
        await flushPromises();

        const group = store.findOrCreateGroup({
            provider: 'proxy',
            prompt: 'quiet harbour at dawn',
            negative: 'blurry',
            artStyle: 'No Style',
            model: 'zimage',
            guidanceScale: 7,
            width: 1024,
            height: 1024,
            language: 'en',
        });
        store.addImageToGroup(group.id, {
            id: 'history-img-1',
            seed: 777,
            path: 'blob:history-1',
            createdAt: new Date(),
            status: 'completed',
            likes: 0,
        });
        await flushPromises();

        expect(wrapper.get('.left-sidebar').classes()).not.toContain('prompt-list-hidden');
        expect(wrapper.get('.prompt-section').attributes('style') ?? '').not.toContain('display: none');
        expect(wrapper.get('.prompt-section').text()).toContain('quiet harbour at dawn');
        expect(wrapper.get('.history-area').attributes('style') ?? '').not.toContain('display: none');
        expect(wrapper.get('.history-area').text()).toContain('Previous outputs');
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
        expect(wrapper.get('[data-testid="settings-provider-colab"]').text()).toContain(
            'Endpoints & Colab Notebooks'
        );

        await wrapper.get('[data-testid="settings-open-colab"]').trigger('click');
        await flushPromises();

        expect(document.body.textContent).toContain('Manage Providers & Models');
        expect(document.body.querySelector('[data-testid="settings-nav-colab"]')?.className).toContain('active');
        expect(document.body.querySelector('[data-testid="colab-notebooks"]')).not.toBeNull();
    });

    it('points Storage at the Library and Advanced at the notebook endpoints without bridge diagnostics', async () => {
        const nav = useNavigationStore();
        const wrapper = mountApp();
        await flushPromises();

        await wrapper.get('[data-testid="workspace-settings-btn"]').trigger('click');
        await flushPromises();

        await wrapper.get('[data-testid="settings-section-storage"]').trigger('click');
        await flushPromises();
        const openLibrary = wrapper.get('[data-testid="settings-open-history"]');
        expect(openLibrary.text()).toBe('Open Library');
        await openLibrary.trigger('click');
        expect(nav.workspace).toBe('library');

        await wrapper.get('[data-testid="workspace-settings-btn"]').trigger('click');
        await flushPromises();
        await wrapper.get('[data-testid="settings-section-advanced"]').trigger('click');
        await flushPromises();
        expect(wrapper.find('[data-testid="settings-open-import"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="settings-open-endpoints"]').text()).toContain(
            'Custom endpoints and Colab notebooks'
        );
        expect(wrapper.find('[data-testid="settings-open-diagnostics"]').exists()).toBe(false);
        expect(wrapper.text()).not.toContain('Bridge diagnostics');
        expect(wrapper.text()).not.toContain('Colab repo configured');
    });
});
