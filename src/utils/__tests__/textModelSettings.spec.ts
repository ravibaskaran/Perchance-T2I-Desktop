import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import SettingsWorkspace from '../../components/SettingsWorkspace.vue';
import { localStoragePlugin } from '../persistencePlugin';
import { resolveActiveImageTarget } from '../imageTarget';
import { useFreellmStore } from '../../stores/freellmStore';
import { useGeneratorStore } from '../../stores/generatorStore';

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

function createTestPinia() {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    return pinia;
}

describe('FreeLLM prompt-improvement text model settings', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.restoreAllMocks();
        invokeMock.mockReset();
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
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('defaults a fresh freellm store to the auto text model', () => {
        createTestPinia();
        const freellm = useFreellmStore();

        expect(freellm.improvementTextModel).toBe('auto');
        expect(freellm.effectiveImprovementTextModel).toBe('auto');
    });

    it('defaults the text model while hydrating a pre-upgrade persisted payload', () => {
        const legacyPayload = {
            baseUrl: 'https://freellm.example.test',
            selectedModelId: '@cf/black-forest-labs/flux-1-schnell',
            customModelId: 'custom-image-model',
            cachedModels: [
                {
                    id: 10,
                    platform: 'cloudflare',
                    modelId: '@cf/black-forest-labs/flux-1-schnell',
                    displayName: 'Flux 1 Schnell',
                    enabled: true,
                    quotaLabel: null,
                    keyCount: 2,
                    isCustom: false,
                },
            ],
            lastSyncedAt: '2026-01-02T03:04:05.000Z',
        };
        localStorage.setItem('freellm', JSON.stringify(legacyPayload));

        createTestPinia();
        const freellm = useFreellmStore();

        expect(freellm.improvementTextModel).toBe('auto');
        expect(freellm.effectiveImprovementTextModel).toBe('auto');
        expect(freellm.baseUrl).toBe(legacyPayload.baseUrl);
        expect(freellm.selectedModelId).toBe(legacyPayload.selectedModelId);
        expect(freellm.customModelId).toBe(legacyPayload.customModelId);
        expect(freellm.cachedModels).toEqual(legacyPayload.cachedModels);
        expect(freellm.lastSyncedAt).toBe(legacyPayload.lastSyncedAt);
        expect(freellm.tokenStatus.configured).toBe(false);
    });

    it('falls back to auto for malformed persisted text models without throwing', () => {
        const malformed: unknown[] = [
            '',
            '   ',
            'x'.repeat(300),
            'model\u0000name',
            'model\u001Fname',
            'model\u007Fname',
            12345,
            null,
        ];

        malformed.forEach((value, index) => {
            localStorage.clear();
            localStorage.setItem('freellm', JSON.stringify({ improvementTextModel: value }));

            createTestPinia();
            const freellm = useFreellmStore();

            expect(freellm.effectiveImprovementTextModel, `malformed case ${index}`).toBe('auto');
        });
    });

    it('preserves catalog ids containing slash, at sign, colon, dash, dot and underscore', () => {
        createTestPinia();
        const freellm = useFreellmStore();

        const ids = [
            '@cf/black-forest-labs/flux-1-schnell',
            'Qwen3.8-Flash-Next',
            'accounts/fireworks/models/llama-v3p1-8b-instruct:free',
            'deepseek_v3.1-flash',
        ];
        for (const id of ids) {
            freellm.setImprovementTextModel(id);
            expect(freellm.improvementTextModel).toBe(id);
            expect(freellm.effectiveImprovementTextModel).toBe(id);
        }

        freellm.setImprovementTextModel('  Qwen3.8-Flash-Next  ');
        expect(freellm.improvementTextModel).toBe('Qwen3.8-Flash-Next');
        expect(freellm.effectiveImprovementTextModel).toBe('Qwen3.8-Flash-Next');
    });

    it('falls back to auto for any internal whitespace, as the Rust adapter does', () => {
        createTestPinia();
        const freellm = useFreellmStore();

        for (const raw of ['two words', 'a\tb', 'a\nb', ' lead and trail ']) {
            freellm.improvementTextModel = raw;
            expect(freellm.effectiveImprovementTextModel, raw).toBe('auto');
        }

        // The same separators stay valid when nothing else separates the id.
        for (const id of [
            '@cf/black-forest-labs/flux-1-schnell',
            'accounts/fireworks/models/llama-v3p1-8b-instruct:free',
        ]) {
            freellm.improvementTextModel = id;
            expect(freellm.effectiveImprovementTextModel, id).toBe(id);
        }
    });

    it('round-trips the text model through the real localStorage plugin without leaking secrets', async () => {
        createTestPinia();
        const freellm = useFreellmStore();

        freellm.setImprovementTextModel('@cf/black-forest-labs/flux-1-schnell');
        const persisted = localStorage.getItem('freellm') || '';
        expect(persisted).toContain('@cf/black-forest-labs/flux-1-schnell');
        expect(JSON.parse(persisted).improvementTextModel).toBe('@cf/black-forest-labs/flux-1-schnell');

        // Fake transient values stand in for a credential and an auth header; neither may persist.
        freellm.tokenStatus = { configured: true, source: 'credential_manager', keyringAvailable: true };
        freellm.lastError = 'Authorization: Bearer fake-secret-token-value';
        await flushPromises();

        for (let index = 0; index < localStorage.length; index += 1) {
            const key = localStorage.key(index);
            const value = key ? localStorage.getItem(key) || '' : '';
            expect(value, `localStorage key ${key}`).not.toMatch(/authorization|bearer|fake-secret-token/i);
        }
    });

    it('does not change image model selection or generator configuration', () => {
        createTestPinia();
        const freellm = useFreellmStore();
        const generator = useGeneratorStore();

        freellm.selectedModelId = 'flux-image-model';
        freellm.customModelId = 'custom-image-model';
        generator.config.provider = 'freellm';
        generator.config.model = 'zimage';

        const before = {
            selectedModelId: freellm.selectedModelId,
            customModelId: freellm.customModelId,
            effectiveModelId: freellm.effectiveModelId,
            modelOptions: freellm.modelOptions.map((option) => option.modelId).join('|'),
            endpointHost: freellm.endpointHost,
            provider: generator.config.provider,
            model: generator.config.model,
        };
        const beforeTarget = resolveActiveImageTarget();

        freellm.setImprovementTextModel('@cf/black-forest-labs/flux-1-schnell');

        // The resolved image target is read directly before and after the text-model change.
        expect(resolveActiveImageTarget()).toEqual(beforeTarget);
        expect(beforeTarget.provider).toBe('freellm');
        expect(beforeTarget.safeLabel).not.toContain('@cf/black-forest-labs/flux-1-schnell');

        expect(freellm.selectedModelId).toBe(before.selectedModelId);
        expect(freellm.customModelId).toBe(before.customModelId);
        expect(freellm.effectiveModelId).toBe(before.effectiveModelId);
        expect(freellm.modelOptions.map((option) => option.modelId).join('|')).toBe(before.modelOptions);
        expect(freellm.endpointHost).toBe(before.endpointHost);
        expect(generator.config.provider).toBe(before.provider);
        expect(generator.config.model).toBe(before.model);
    });

    it('renders a labelled prompt-improvement input in Settings > Generation and stays in sync', async () => {
        createTestPinia();
        const freellm = useFreellmStore();
        const wrapper = mount(SettingsWorkspace, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
                stubs: { ModelManager: true },
            },
        });
        await flushPromises();

        await wrapper.get('[data-testid="settings-section-generation"]').trigger('click');
        await flushPromises();

        const input = wrapper.get('[data-testid="settings-improvement-text-model"]');
        expect(input.attributes('id')).toBe('settings-improvement-text-model');
        expect(input.attributes('aria-describedby')).toBe('settings-improvement-hint');
        expect(wrapper.get('label[for="settings-improvement-text-model"]').text())
            .toBe('Prompt improvement text model');
        expect(wrapper.get('#settings-improvement-hint').text())
            .toContain('does not change your image provider or image model');
        expect((input.element as HTMLInputElement).value).toBe('auto');
        expect(wrapper.get('[data-testid="settings-improvement-effective"]').text()).toContain('auto');

        (input.element as HTMLInputElement).value = 'Qwen3.8-Flash-Next';
        await input.trigger('change');
        await flushPromises();
        expect(freellm.improvementTextModel).toBe('Qwen3.8-Flash-Next');
        expect(wrapper.get('[data-testid="settings-improvement-effective"]').text())
            .toContain('Qwen3.8-Flash-Next');
        expect(localStorage.getItem('freellm') || '').toContain('Qwen3.8-Flash-Next');

        await wrapper.get('[data-testid="settings-improvement-reset"]').trigger('click');
        await flushPromises();
        expect(freellm.improvementTextModel).toBe('auto');
        expect(freellm.effectiveImprovementTextModel).toBe('auto');
        expect(wrapper.get('[data-testid="settings-improvement-effective"]').text()).toContain('auto');
        expect(wrapper.find('[data-testid="settings-open-create"]').exists()).toBe(true);
        expect(wrapper.find('.summary-grid').exists()).toBe(true);

        wrapper.unmount();
    });
});
