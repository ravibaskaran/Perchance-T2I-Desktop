import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import { localStoragePlugin } from '../persistencePlugin';
import {
    applyModeCoupling,
    chargeLedger,
    computeReservationSeconds,
    evaluateReservationGuard,
    isLedgerLow,
    ledgerAdmits,
    resetLedgerIfExpired,
    snapMossDim,
    MOSS_LEDGER_WINDOW_SECONDS,
} from '../mossLogic';
import { useMossStore } from '../../stores/mossStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import ControlPanel from '../../components/ControlPanel.vue';
import * as api from '../textToImageApi';
import * as imageCache from '../imageCache';

const invokeMock = vi.fn();
const listenMock = vi.fn(async (_event: string, _cb: unknown) => () => {});

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: (event: string, cb: unknown) => listenMock(event, cb),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

describe('Phase 2: MOSS logic, token isolation, and Gradio provider workflow', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        setActivePinia(pinia);
        localStorage.clear();
        vi.restoreAllMocks();
        invokeMock.mockReset();
        listenMock.mockClear();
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
        vi.stubGlobal('ResizeObserver', class {
            observe() {}
            unobserve() {}
            disconnect() {}
        });
        vi.stubGlobal('URL', {
            createObjectURL: vi.fn(() => 'blob:moss-mock'),
            revokeObjectURL: vi.fn(),
        });
    });

    it('enforces MOSS mode coupling, dim snapping, 90s reservation guard, and 24h ledger', () => {
        expect(snapMossDim(100)).toBe(256);
        expect(snapMossDim(1032)).toBe(1040); // 1032 + 8 = 1040 -> ties round up
        expect(snapMossDim(3000)).toBe(2048);

        let params = applyModeCoupling(
            { mode: 'fast_6step', steps: 6, cfg: 1.0, qualitySteps: 35, qualityCfg: 3.0 },
            'quality_cfg'
        );
        expect(params.steps).toBe(35);
        expect(params.cfg).toBe(3.0);

        params.steps = 50;
        params.cfg = 4.5;
        const draft = applyModeCoupling(params, 'draft_3step');
        expect(draft.steps).toBe(3);
        expect(draft.cfg).toBe(1.0);

        const restoredQuality = applyModeCoupling(draft, 'quality_cfg');
        expect(restoredQuality.steps).toBe(50);
        expect(restoredQuality.cfg).toBe(4.5);

        // Reservation guard blocks quality mode over 90s, distilled modes never block
        expect(computeReservationSeconds('fast_6step', 1536, 864, 6, 1)).toBe(9);
        const ok = evaluateReservationGuard('quality_cfg', 1024, 1024, 35, 1);
        expect(ok.blocked).toBe(false);

        const over = evaluateReservationGuard('quality_cfg', 1536, 1536, 90, 2);
        expect(over.blocked).toBe(true);
        expect(over.estimatedSeconds).toBeGreaterThan(90);
        expect(over.message).toContain('ZeroGPU reservation limit');

        // Ledger window + warning
        const t0 = 1_700_000_000_000;
        let ledger = chargeLedger({ windowStartMs: null, usedSeconds: 0 }, 220, t0);
        expect(isLedgerLow(ledger, 300, t0)).toBe(true); // 80s left < 90s
        expect(ledgerAdmits(ledger, 300, 90, t0)).toBe(false);
        expect(ledgerAdmits(ledger, 300, 80, t0)).toBe(true);

        const expired = resetLedgerIfExpired(ledger, t0 + MOSS_LEDGER_WINDOW_SECONDS * 1000);
        expect(expired.usedSeconds).toBe(0);
        expect(expired.windowStartMs).toBeNull();
    });

    it('never persists HF tokens in localStorage and runs MOSS generation updating server seeds & ledger', async () => {
        const mossStore = useMossStore();
        const genStore = useGeneratorStore();

        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'moss_token_status') {
                return { configured: true, source: 'credential_manager', keyringAvailable: true };
            }
            if (cmd === 'moss_generate') {
                return {
                    images: [
                        {
                            base64: btoa('WEBPBYTES'),
                            mimeType: 'image/webp',
                            seed: 554433,
                        },
                    ],
                    elapsedSeconds: 14,
                    cancelled: false,
                    reachedServer: true,
                };
            }
            return null;
        });

        vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);
        const proxySpy = vi.spyOn(api, 'generateImage');

        await mossStore.refreshTokenStatus();
        genStore.config.provider = 'moss';
        genStore.config.prompt = 'mountain shrine at dawn';
        // Art styles now wrap MOSS prompts too; keep this case style-free to assert the raw prompt.
        genStore.config.artStyle = 'No Style';
        mossStore.setMode('fast_6step');
        mossStore.setSeed(-1);
        mossStore.setBatch(1);

        await genStore.generate();

        expect(proxySpy).not.toHaveBeenCalled();
        expect(invokeMock).toHaveBeenCalledWith(
            'moss_generate',
            expect.objectContaining({
                request: expect.objectContaining({
                    prompt: 'mountain shrine at dawn',
                    mode: 'fast_6step',
                    seed: -1,
                    batch: 1,
                }),
            })
        );

        const img = genStore.promptGroups[0].images[0];
        expect(img.status).toBe('completed');
        expect(img.seed).toBe(554433);
        expect(img.seedSource).toBe('server');
        expect(mossStore.ledger.usedSeconds).toBe(14);

        // Verify localStorage never contains any secret token fields
        for (const key of ['moss', 'generator', 'models', 'styles']) {
            const raw = localStorage.getItem(key) || '';
            expect(raw).not.toContain('hf_');
            expect(raw).not.toContain('Authorization');
        }
    });

    it('scopes ControlPanel controls per provider and labels Community Proxy accurately', async () => {
        invokeMock.mockResolvedValue({ configured: false, source: 'none', keyringAvailable: true });
        const wrapper = mount(ControlPanel, {
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
        await flushPromises();

        expect(wrapper.get('[data-testid="provider-subtitle"]').text()).toContain('t2i.manh9011.workers.dev');
        expect(wrapper.get('[data-testid="provider-subtitle"]').text()).toContain('not perchance.org');
        expect(wrapper.find('[data-testid="moss-controls"]').exists()).toBe(false);

        const genStore = useGeneratorStore();
        genStore.config.provider = 'moss';
        await flushPromises();

        expect(wrapper.get('[data-testid="provider-subtitle"]').text()).toContain('Private HF Gradio Space');
        expect(wrapper.find('[data-testid="moss-controls"]').exists()).toBe(true);
        // Missing token triggers pre-flight block banner and disables Generate
        expect(wrapper.get('[data-testid="moss-block-banner"]').text()).toContain('Hugging Face token is not configured');
        expect((wrapper.get('[data-testid="moss-generate-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    });
});
