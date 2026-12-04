import { describe, expect, it, beforeEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import Select from 'primevue/select';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore } from '../../stores/generatorStore';
import { COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID } from '../../stores/modelsStore';
import ControlPanel from '../../components/ControlPanel.vue';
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

function resetPinia() {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    localStorage.clear();
    invokeMock.mockReset().mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });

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

const globalOptions = {
    plugins: [PrimeVue],
    directives: { tooltip: Tooltip },
    stubs: { teleport: true },
};

describe('notebook selection UI', () => {
    beforeEach(() => {
        resetPinia();
    });

    it('restores each notebook CFG through the real selector event order', async () => {
        const store = useGeneratorStore();
        store.config.provider = 'proxy';
        store.selectProxyModel(COLAB_PEPPER0_MODEL_ID);
        store.config.guidanceScale = 6.5;
        store.config.steps = 38;

        const wrapper = mount(ControlPanel, { global: globalOptions });
        await flushPromises();
        const selector = wrapper.findAllComponents(Select).find((candidate) =>
            candidate.attributes('data-testid') === 'proxy-model-select',
        );
        if (!selector) throw new Error('Proxy model selector was not mounted.');

        const choose = async (modelId: string) => {
            // PrimeVue emits update:modelValue before change. With a one-way
            // binding, the store still has the previous ID when change runs.
            selector.vm.$emit('update:modelValue', modelId);
            selector.vm.$emit('change', { value: modelId, originalEvent: new Event('change') });
            await nextTick();
        };

        await choose(COLAB_MOSS_MODEL_ID);
        expect(store.config.model).toBe(COLAB_MOSS_MODEL_ID);
        expect(store.config.guidanceScale).toBe(3);

        store.config.guidanceScale = 4.25;
        await choose(COLAB_PEPPER0_MODEL_ID);
        expect(store.config.guidanceScale).toBe(6.5);

        await choose(COLAB_MOSS_MODEL_ID);
        expect(store.config.guidanceScale).toBe(4.25);
        wrapper.unmount();
    });

    it('does not announce a notebook as selected under another provider', async () => {
        const store = useGeneratorStore();
        store.config.provider = 'freellm';
        store.config.model = COLAB_MOSS_MODEL_ID;

        const wrapper = mount(ModelManager, {
            props: { visible: false, initialTab: 'colab' },
            global: globalOptions,
        });
        await wrapper.setProps({ visible: true });
        await flushPromises();

        const button = wrapper.get('[data-testid="colab-notebook-select-moss"]');
        expect(button.text()).toBe('Select');
        expect(button.attributes('aria-pressed')).toBe('false');
        wrapper.unmount();
    });
});
