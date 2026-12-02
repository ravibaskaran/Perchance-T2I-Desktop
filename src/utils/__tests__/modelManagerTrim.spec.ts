import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore } from '../../stores/generatorStore';
import { useModelsStore } from '../../stores/modelsStore';
import ModelManager from '../../components/ModelManager.vue';

const invokeMock = vi.fn();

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
    useConfirm: () => ({ require: vi.fn() }),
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

describe('ModelManager trimmed navigation', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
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

    it('keeps custom endpoint CRUD reachable from the Local Colab & Endpoints section', async () => {
        const wrapper = await open({ initialTab: 'colab' });
        expect(wrapper.find('[data-testid="settings-nav-custom"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="settings-nav-colab"]').text()).toContain('Local Colab & Endpoints');
        const labels = wrapper.findAll('button').map((b) => b.text());
        expect(labels).toEqual(expect.arrayContaining(['New Model', 'Restore ColabImageAPI Models']));
        for (const name of ['Colab Z-Image-Turbo', 'Colab Qwen-Image-2.1', 'Colab MiniMax H3-Image']) {
            expect(wrapper.text()).toContain(name);
        }
        expect(wrapper.findAll('.pi-pencil').length).toBeGreaterThan(0);
        expect(wrapper.findAll('.pi-copy').length).toBeGreaterThan(0);
        expect(wrapper.findAll('.pi-trash').length).toBeGreaterThan(0);
    });

    it('defaults to the endpoints section for a custom model outside the Colab ports', async () => {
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
