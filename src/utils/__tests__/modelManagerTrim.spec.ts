import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore } from '../../stores/generatorStore';
import { useModelsStore, COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID } from '../../stores/modelsStore';
import {
    COLAB_JANKU_NOTEBOOK_URL,
    COLAB_MOSS_NOTEBOOK_URL,
} from '../colabRegistry';
import ModelManager from '../../components/ModelManager.vue';

const invokeMock = vi.fn();
const confirmMock = vi.hoisted(() => ({ options: null as any }));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async () => () => {}),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({
        require: (options: any) => {
            confirmMock.options = options;
        },
    }),
}));

const mountManager = (props: { visible?: boolean; initialTab?: 'builtin' | 'colab' } = {}) =>
    mount(ModelManager, {
        props: { visible: false, ...props },
        global: {
            plugins: [PrimeVue],
            directives: { tooltip: Tooltip },
            stubs: { teleport: true },
        },
    });

describe('ModelManager settings navigation', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
        confirmMock.options = null;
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
        if (!globalThis.ResizeObserver) {
            globalThis.ResizeObserver = class ResizeObserver {
                observe() {}
                unobserve() {}
                disconnect() {}
            } as unknown as typeof ResizeObserver;
        }
    });

    const open = async (props: { visible?: boolean; initialTab?: 'builtin' | 'colab' } = {}) => {
        const wrapper = mountManager(props);
        await wrapper.setProps({ visible: true });
        await flushPromises();
        return wrapper;
    };

    it('honours initialTab builtin and renders the Community Proxy built-in models table', async () => {
        const wrapper = await open({ initialTab: 'builtin' });
        expect(wrapper.find('[data-testid="settings-nav-builtin"]').classes()).toContain('active');
        expect(wrapper.text()).toContain('Community Proxy Built-in Models');
        expect(wrapper.find('table').exists()).toBe(true);
        expect(wrapper.find('[data-testid="settings-nav-custom"]').exists()).toBe(false);
    });

    it('defaults to HF Spaces when the active provider is moss', async () => {
        useGeneratorStore().config.provider = 'moss';
        const wrapper = await open();
        expect(wrapper.find('[data-testid="settings-nav-moss"]').classes()).toContain('active');
        expect(wrapper.text()).toContain('Space Profile');
        expect(wrapper.text()).toContain('Shared Hugging Face Token');
    });

    it('defaults to built-in models for a Community Proxy built-in model', async () => {
        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = 'zimage';
        const wrapper = await open();
        expect(wrapper.find('[data-testid="settings-nav-builtin"]').classes()).toContain('active');
        expect(wrapper.text()).toContain('Community Proxy Built-in Models');
    });

    it('lists MOSS first as the default notebook with JANKU unverified and working Select and Open notebook actions', async () => {
        const wrapper = await open({ initialTab: 'colab' });
        expect(wrapper.find('[data-testid="settings-nav-custom"]').exists()).toBe(false);
        const colabNav = wrapper.get('[data-testid="settings-nav-colab"]');
        expect(colabNav.text()).toContain('Endpoints & Colab Notebooks');

        const group = wrapper.get('[data-testid="colab-notebooks"]');
        expect(group.text()).toContain('Colab notebooks');
        const rows = group.findAll('.notebook-row');
        expect(rows).toHaveLength(2);
        expect(rows[0].text()).toContain('Colab MOSS-Image');
        expect(rows[0].text()).toContain('Default');
        expect(rows[1].text()).toContain('Colab JANKU v5 + Pepper0');
        expect(rows[1].text()).toContain('Unverified');
        expect(rows[1].text()).toContain('field names were not checked');

        const mossLink = rows[0].get('[data-testid="colab-notebook-open-moss"]');
        expect(mossLink.attributes('href')).toBe(COLAB_MOSS_NOTEBOOK_URL);
        expect(mossLink.attributes('target')).toBe('_blank');
        expect(mossLink.attributes('rel')).toContain('noopener');
        expect(rows[1].get('[data-testid="colab-notebook-open-janku"]').attributes('href')).toBe(
            COLAB_JANKU_NOTEBOOK_URL
        );

        // Select switches the proxy provider and the notebook model without touching other settings.
        const genStore = useGeneratorStore();
        genStore.config.provider = 'pollinations';
        genStore.config.prompt = 'keep this draft';
        await nextTick();
        await wrapper.get('[data-testid="colab-notebook-select-janku"]').trigger('click');
        await flushPromises();
        expect(genStore.config.provider).toBe('proxy');
        expect(genStore.config.model).toBe(COLAB_PEPPER0_MODEL_ID);
        expect(genStore.config.prompt).toBe('keep this draft');

        await wrapper.get('[data-testid="colab-notebook-select-moss"]').trigger('click');
        await flushPromises();
        expect(genStore.config.model).toBe(COLAB_MOSS_MODEL_ID);
        expect(useModelsStore().colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);
    });

    it('restores the notebook models, and lists only real custom endpoints', async () => {
        const modelsStore = useModelsStore();
        const wrapper = await open({ initialTab: 'colab' });
        modelsStore.customModels = [];
        await nextTick();
        expect(wrapper.text()).toContain('No custom endpoints yet');

        expect(wrapper.findAll('button').map((b) => b.text())).toContain('Restore notebook models');
        await wrapper.get('[data-testid="restore-notebook-models"]').trigger('click');
        await flushPromises();
        const ids = modelsStore.customModels.map((model) => model.id);
        expect(ids).toEqual([COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID]);
        // Notebook entries stay out of the HTTP endpoint table.
        expect(wrapper.text()).toContain('No custom endpoints yet');
    });

    it('creates, edits, duplicates and deletes a custom endpoint', async () => {
        const wrapper = await open({ initialTab: 'colab' });
        const modelsStore = useModelsStore();

        const newModelBtn = wrapper.findAll('button').find((b) => b.text() === 'New Model');
        expect(newModelBtn).toBeDefined();
        await newModelBtn!.trigger('click');
        await flushPromises();

        expect(wrapper.text()).toContain('New Custom Model');
        expect(wrapper.text()).toContain('{steps}');
        expect(wrapper.text()).toContain('{lora_strength}');
        expect(wrapper.text()).toContain('{auto_trigger}');

        await wrapper.get('[data-testid="custom-model-name"]').setValue('My REST API');
        await wrapper.get('[data-testid="custom-model-url"]').setValue('https://api.example.com/generate');
        await wrapper.get('[data-testid="custom-model-payload"]').setValue('{"prompt":"{prompt}"}');
        await wrapper.get('[data-testid="custom-model-save"]').trigger('click');
        await flushPromises();

        const created = modelsStore.customModels.find((model) => model.name === 'My REST API');
        expect(created).toBeDefined();
        expect(wrapper.text()).toContain('My REST API');

        // Edit
        await wrapper.get(`[aria-label="Edit My REST API"]`).trigger('click');
        await flushPromises();
        await wrapper.get('[data-testid="custom-model-name"]').setValue('Renamed REST API');
        await wrapper.get('[data-testid="custom-model-save"]').trigger('click');
        await flushPromises();
        expect(modelsStore.getCustomModelById(created!.id)?.name).toBe('Renamed REST API');

        // Duplicate
        await wrapper.get('[aria-label="Duplicate Renamed REST API"]').trigger('click');
        await flushPromises();
        expect(modelsStore.customModels.some((model) => model.name === 'Renamed REST API (Copy)')).toBe(true);

        // Delete goes through the confirm action
        await wrapper.get('[aria-label="Delete Renamed REST API"]').trigger('click');
        expect(confirmMock.options?.message).toContain('Renamed REST API');
        confirmMock.options.accept();
        await flushPromises();
        expect(modelsStore.customModels.some((model) => model.name === 'Renamed REST API')).toBe(false);
    });

    it('exposes labelled controls in a keyboard-reachable rail order', async () => {
        const wrapper = await open({ initialTab: 'colab' });
        const rail = wrapper.get('nav.settings-rail');
        expect(rail.attributes('aria-label')).toBe('Image Providers');

        const railButtons = wrapper.findAll('.rail-item');
        expect(railButtons.map((button) => button.element.tagName)).toEqual([
            'BUTTON',
            'BUTTON',
            'BUTTON',
            'BUTTON',
            'BUTTON',
        ]);
        expect(railButtons.map((button) => button.attributes('data-testid'))).toEqual([
            'settings-nav-freellm',
            'settings-nav-pollinations',
            'settings-nav-moss',
            'settings-nav-colab',
            'settings-nav-builtin',
        ]);
        for (const button of railButtons) {
            expect(button.attributes('disabled')).toBeUndefined();
            expect(button.text().trim().length).toBeGreaterThan(0);
        }

        expect(wrapper.get('[data-testid="colab-notebook-select-moss"]').text()).toBe('Select');
        expect(wrapper.get('[data-testid="colab-notebook-open-moss"]').text()).toContain('Open notebook');
    });

    it('defaults to the endpoints section for a custom model outside the notebook ids', async () => {
        const modelsStore = useModelsStore();
        const model = modelsStore.addCustomModel({
            id: 'custom-rest-api',
            name: 'My REST API',
            url: 'https://my-api.example/generate',
            method: 'POST',
            headers: '',
            payload: '{"prompt":"{prompt}"}',
            responseType: 'json',
            imageField: 'data[0].url',
            errorField: '',
            enabled: true,
        });

        const genStore = useGeneratorStore();
        genStore.config.provider = 'proxy';
        genStore.config.model = model.id;

        const wrapper = await open();
        expect(wrapper.find('[data-testid="settings-nav-colab"]').classes()).toContain('active');
        expect(wrapper.text()).toContain('My REST API');
    });
});
