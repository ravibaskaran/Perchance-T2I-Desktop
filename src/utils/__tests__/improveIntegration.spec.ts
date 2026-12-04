import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore, type PromptGroup } from '../../stores/generatorStore';
import { useFreellmStore } from '../../stores/freellmStore';
import { useScratchpadStore } from '../../stores/scratchpadStore';
import ControlPanel from '../../components/ControlPanel.vue';

declare const process: { cwd(): string };

const projectRoot = process.cwd();
const hostSource = readFileSync(`${projectRoot}/src/components/ImprovePromptHost.vue`, 'utf8');

const FAKE_TOKEN = 'sk-live-FAKE-integration-token';
const FAKE_ENDPOINT = 'https://secret.endpoint.test/hook?token=sk-live-FAKE-integration-token';
const SCRATCHPAD_MARKER = 'SCRATCHPAD-MARKER soft window light';
const NEGATIVE_MARKER = 'NEGATIVE-MARKER blurry, watermark';
const STYLE_MARKER = 'STYLE-MARKER watercolour wash';
const HISTORY_MARKER = 'HISTORY-MARKER an older prompt';
const IMAGE_MARKER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';

interface WireRequest {
    baseUrl?: string;
    textModel: string;
    messages: Array<{ role: string; content: string }>;
    requestId: number;
}

const invokeMock = vi.fn();
let improveHandler: (request: WireRequest) => Promise<unknown> | unknown;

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

let wrapper: VueWrapper | null = null;

function mountPanel(): VueWrapper {
    wrapper = mount(ControlPanel, {
        attachTo: document.body,
        global: {
            plugins: [PrimeVue],
            directives: { tooltip: Tooltip },
            stubs: { teleport: true },
        },
    });
    return wrapper;
}

function improveRequests(): WireRequest[] {
    return invokeMock.mock.calls
        .filter(([cmd]) => cmd === 'freellm_improve_prompt')
        .map(([, args]) => (args as { request: WireRequest }).request);
}

function lastRequest(): WireRequest {
    const requests = improveRequests();
    return requests[requests.length - 1];
}

function joinedMessages(request: WireRequest): string {
    return request.messages.map((message) => message.content).join('\n---\n');
}

function normalizedText(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
}

/** First click on Improve prompt: it must only open the disclosure, never send. */
async function openFirstUseGate(panel: VueWrapper): Promise<void> {
    await panel.get('[data-testid="improve-prompt-btn"]').trigger('click');
    await flushPromises();
}

/** Accept the first-use disclosure so the deferred request runs. */
async function confirmFirstUseGate(panel: VueWrapper): Promise<void> {
    await panel.get('[data-testid="improve-continue-btn"]').trigger('click');
    await flushPromises();
}

/** Reach a request on a fresh mount: pass the transient gate, then send. */
async function improveOnce(panel: VueWrapper): Promise<void> {
    await openFirstUseGate(panel);
    await confirmFirstUseGate(panel);
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

beforeEach(() => {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    localStorage.clear();
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
    stubMatchMedia(false);
    if (!globalThis.ResizeObserver) {
        globalThis.ResizeObserver = class ResizeObserver {
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver;
    }

    improveHandler = (request) => ({
        suggestion: `Improved: ${request.messages[1].content.split('Positive draft:\n')[1]}`,
        model: 'auto',
        requestId: request.requestId,
    });
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string, args: unknown) => {
        if (cmd === 'freellm_improve_prompt') {
            return Promise.resolve(improveHandler((args as { request: WireRequest }).request));
        }
        return Promise.resolve({ configured: false, source: 'none', keyringAvailable: true });
    });
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

function seedSensitiveFixtures(): void {
    const store = useGeneratorStore();
    const scratchpad = useScratchpadStore();
    const freellm = useFreellmStore();

    store.config.prompt = 'a lighthouse on a cliff at dusk';
    store.config.negative = NEGATIVE_MARKER;
    store.config.artStyle = STYLE_MARKER;
    store.config.model = 'zimage';
    store.config.provider = 'proxy';
    store.promptGroups = [
        {
            id: 'group-1',
            sessionId: 'session-1',
            createdAt: new Date('2026-12-01T10:00:00Z'),
            config: { prompt: HISTORY_MARKER, provider: 'proxy', model: 'zimage', artStyle: 'No Style' },
            images: [],
        } as unknown as PromptGroup,
    ];
    scratchpad.positiveText = SCRATCHPAD_MARKER;
    scratchpad.negativeText = 'watermark';
    freellm.baseUrl = 'https://freellm.internal.test';
    freellm.selectedModelId = 'flux-1-schnell';
    localStorage.setItem('fixture', JSON.stringify({ token: FAKE_TOKEN, endpoint: FAKE_ENDPOINT, image: IMAGE_MARKER }));
}

describe('Improve prompt: first-use disclosure gate', () => {
    it('sends nothing on the first click and exactly one request from Continue', async () => {
        seedSensitiveFixtures();
        const panel = mountPanel();
        await flushPromises();

        await openFirstUseGate(panel);

        expect(improveRequests()).toHaveLength(0);
        expect(panel.find('[data-testid="prompt-review-panel"]').exists()).toBe(false);

        const region = panel.get('[data-testid="improve-ai-info"]');
        expect(region.attributes('role')).toBe('region');
        expect(region.attributes('aria-label')).toBe('AI information');
        expect(panel.get('[data-testid="improve-continue-btn"]').text()).toContain('Continue and improve');

        await confirmFirstUseGate(panel);

        expect(improveRequests()).toHaveLength(1);
        // Closed now, but still mounted so the toggle's aria-controls keeps resolving.
        expect(panel.find('[data-testid="improve-ai-info"]').exists()).toBe(true);
        expect(panel.get('[data-testid="improve-ai-info"]').isVisible()).toBe(false);
        expect(panel.find('[data-testid="prompt-review-panel"]').exists()).toBe(true);
    });

    it('keeps AI info available before, during and after the first request', async () => {
        seedSensitiveFixtures();
        const panel = mountPanel();
        await flushPromises();

        const toggle = panel.get('[data-testid="improve-ai-info-btn"]');
        expect(toggle.attributes('aria-expanded')).toBe('false');
        expect(toggle.attributes('aria-controls')).toBe('iph-ai-info');
        // Mounted but hidden, so the controlled id always resolves.
        expect(panel.find('#iph-ai-info').exists()).toBe(true);
        expect(panel.get('[data-testid="improve-ai-info"]').isVisible()).toBe(false);

        await toggle.trigger('click');
        await flushPromises();
        expect(toggle.attributes('aria-expanded')).toBe('true');
        expect(panel.find('[data-testid="improve-ai-info"]').exists()).toBe(true);
        expect(panel.get('[data-testid="improve-ai-info"]').isVisible()).toBe(true);
        expect(improveRequests()).toHaveLength(0);

        await panel.get('[data-testid="improve-ai-info-close"]').trigger('click');
        await flushPromises();
        expect(toggle.attributes('aria-expanded')).toBe('false');
        expect(panel.find('[data-testid="improve-ai-info"]').exists()).toBe(true);
        expect(panel.get('[data-testid="improve-ai-info"]').isVisible()).toBe(false);
        expect(improveRequests()).toHaveLength(0);

        await improveOnce(panel);
        expect(improveRequests()).toHaveLength(1);

        await toggle.trigger('click');
        await flushPromises();
        expect(panel.find('[data-testid="improve-ai-info"]').exists()).toBe(true);
        expect(panel.find('[data-testid="improve-continue-btn"]').exists()).toBe(false);
        expect(improveRequests()).toHaveLength(1);

        await panel.get('[data-testid="improve-ai-info"]').trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(panel.find('[data-testid="improve-ai-info"]').exists()).toBe(true);
        expect(panel.get('[data-testid="improve-ai-info"]').isVisible()).toBe(false);
        expect(toggle.attributes('aria-expanded')).toBe('false');
        expect(improveRequests()).toHaveLength(1);
    });

    it('cancels on close or Escape without sending and leaves the draft intact', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const draft = store.config.prompt;
        const panel = mountPanel();
        await flushPromises();

        await openFirstUseGate(panel);
        await panel.get('[data-testid="improve-ai-info-close"]').trigger('click');
        await flushPromises();
        expect(improveRequests()).toHaveLength(0);
        expect(store.config.prompt).toBe(draft);

        await openFirstUseGate(panel);
        expect(panel.find('[data-testid="improve-continue-btn"]').exists()).toBe(true);
        await panel.get('[data-testid="improve-ai-info"]').trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(improveRequests()).toHaveLength(0);
        expect(store.config.prompt).toBe(draft);

        await openFirstUseGate(panel);
        await confirmFirstUseGate(panel);
        expect(improveRequests()).toHaveLength(1);
        expect(store.config.prompt).toBe(draft);
    });
});

describe('Improve prompt: outbound request', () => {
    it('sends exactly one request carrying only baseUrl, textModel, two messages and requestId', async () => {
        seedSensitiveFixtures();
        const panel = mountPanel();
        await flushPromises();

        await improveOnce(panel);

        const requests = improveRequests();
        expect(requests).toHaveLength(1);
        const request = requests[0];
        expect(Object.keys(request).sort()).toEqual(['baseUrl', 'messages', 'requestId', 'textModel']);
        expect(request.messages.map((message) => message.role)).toEqual(['system', 'user']);
        expect(request.messages).toHaveLength(2);
        expect(request.textModel).toBe('auto');
        expect(request.requestId).toBe(1);

        const payload = JSON.stringify(request);
        for (const marker of [
            FAKE_TOKEN,
            'secret.endpoint.test',
            SCRATCHPAD_MARKER,
            NEGATIVE_MARKER,
            STYLE_MARKER,
            HISTORY_MARKER,
            'data:image/png',
        ]) {
            expect(payload).not.toContain(marker);
        }
        expect(joinedMessages(request)).not.toContain('freellm.internal.test');
        expect(joinedMessages(request)).toContain('a lighthouse on a cliff at dusk');
        expect(joinedMessages(request)).toContain('provider: proxy');
    });

    it('shows the configured host in AI info and in the review, never the default', async () => {
        seedSensitiveFixtures();
        const freellm = useFreellmStore();
        const panel = mountPanel();
        await flushPromises();

        expect(freellm.endpointHost).toBe('freellm.internal.test');

        await panel.get('[data-testid="improve-ai-info-btn"]').trigger('click');
        await flushPromises();
        const info = normalizedText(panel.get('[data-testid="improve-ai-info-text"]').text());
        expect(info).toContain('freellm.internal.test');
        expect(info).toContain('/v1/chat/completions');
        expect(info).not.toContain('freellm.internal.test/v1/chat/completions');
        expect(info).not.toContain('caliverse.com');

        await improveOnce(panel);

        expect(lastRequest().baseUrl).toBe('https://freellm.internal.test');
        expect(normalizedText(panel.get('[data-testid="prompt-review-disclosure"]').text())).toContain(
            'freellm.internal.test',
        );
    });

    it('states the destination, transmitted fields, Authorization header and the limits', async () => {
        seedSensitiveFixtures();
        const panel = mountPanel();
        await flushPromises();
        await panel.get('[data-testid="improve-ai-info-btn"]').trigger('click');
        await flushPromises();

        const info = normalizedText(panel.get('[data-testid="improve-ai-info-text"]').text());
        for (const claim of [
            'freellm.internal.test',
            '/v1/chat/completions',
            'Authorization header',
            'fixed system instruction',
            'positive draft',
            "image-target label (provider and model family, or 'unknown')",
            'prompt-profile guidance',
            'model, stream and max_tokens',
            'scratchpad',
            'negative prompt',
            'endpoint URLs are not included',
            'does not change the image provider or model',
            'does not generate an image',
        ]) {
            expect(info).toContain(claim);
        }
        expect(info).not.toContain('holds only');

        const lowered = info.toLowerCase();
        for (const falseClaim of [
            'credentials are not sent',
            'secrets are not sent',
            'secrets are never transmitted',
            'key is not sent',
            'key never leaves',
            'never leaves your device',
            'no data leaves',
            'no secrets',
            'nothing is sent',
        ]) {
            expect(lowered).not.toContain(falseClaim);
        }

        await confirmFirstUseGate(panel);
        const wire = joinedMessages(lastRequest());
        expect(wire).toContain('Positive draft:\na lighthouse on a cliff at dusk');
        expect(wire).toContain('Verified profile guidance:');
        expect(wire).toContain('Image target: provider: proxy; model: Community proxy worker');
        for (const excluded of [
            SCRATCHPAD_MARKER,
            NEGATIVE_MARKER,
            STYLE_MARKER,
            HISTORY_MARKER,
            'data:image/png',
            'freellm.internal.test',
        ]) {
            expect(wire).not.toContain(excluded);
        }
    });

    it('sends the effective Settings text model, including ids with / and @, without touching image state', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const freellm = useFreellmStore();
        const scratchpad = useScratchpadStore();
        const generateSpy = vi.spyOn(store, 'generate');
        const before = {
            provider: store.config.provider,
            model: store.config.model,
            negative: store.config.negative,
            scratchpad: scratchpad.positiveText,
            effectiveModelId: freellm.effectiveModelId,
        };

        freellm.setImprovementTextModel('meta-llama/Llama-3.1-8B-Instruct@2026-11');
        const panel = mountPanel();
        await flushPromises();
        await improveOnce(panel);

        expect(lastRequest().textModel).toBe('meta-llama/Llama-3.1-8B-Instruct@2026-11');
        expect(lastRequest().textModel).toBe(freellm.effectiveImprovementTextModel);
        expect(store.config.provider).toBe(before.provider);
        expect(store.config.model).toBe(before.model);
        expect(store.config.negative).toBe(before.negative);
        expect(scratchpad.positiveText).toBe(before.scratchpad);
        expect(freellm.effectiveModelId).toBe(before.effectiveModelId);
        expect(generateSpy).not.toHaveBeenCalled();
        expect(invokeMock.mock.calls.filter(([cmd]) => /generate/i.test(String(cmd)))).toHaveLength(0);

        // Product decision: the Settings value persists; secrets, bearer tokens and auth headers never do.
        localStorage.removeItem('fixture');
        expect(localStorage.getItem('freellm')).toContain(
            '"improvementTextModel":"meta-llama/Llama-3.1-8B-Instruct@2026-11"',
        );
        for (let index = 0; index < localStorage.length; index += 1) {
            const key = localStorage.key(index) ?? '';
            const value = String(localStorage.getItem(key) ?? '');
            expect(value).not.toMatch(/authorization/i);
            expect(value).not.toMatch(/bearer\s/i);
            expect(value).not.toContain(FAKE_TOKEN);
            expect(value).not.toMatch(/sk-[A-Za-z0-9]/);
        }

        // A control character makes the getter fall back; the wiring follows the getter, not the raw field.
        freellm.improvementTextModel = 'bad\nmodel';
        expect(freellm.effectiveImprovementTextModel).toBe('auto');
        await panel.get('[data-testid="improve-prompt-btn"]').trigger('click');
        await flushPromises();
        expect(improveRequests()).toHaveLength(2);
        expect(lastRequest().textModel).toBe('auto');
    });
});

describe('Improve prompt: applying and dismissing', () => {
    it('Use suggestion replaces only the positive draft and never starts generation', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const freellm = useFreellmStore();
        const scratchpad = useScratchpadStore();
        const generateSpy = vi.spyOn(store, 'generate');
        const groupsBefore = store.promptGroups;
        const panel = mountPanel();
        await flushPromises();

        await improveOnce(panel);

        const use = panel.get('[data-testid="prompt-review-use"]');
        expect(use.attributes('disabled')).toBeUndefined();
        await panel.get('[data-testid="prompt-review-suggestion"]').setValue('a lighthouse on a cliff at dawn, calm sea');
        await use.trigger('click');
        await flushPromises();

        expect(store.config.prompt).toBe('a lighthouse on a cliff at dawn, calm sea');
        expect(store.config.provider).toBe('proxy');
        expect(store.config.model).toBe('zimage');
        expect(store.config.negative).toBe(NEGATIVE_MARKER);
        expect(store.config.artStyle).toBe(STYLE_MARKER);
        expect(store.promptGroups).toBe(groupsBefore);
        expect(scratchpad.positiveText).toBe(SCRATCHPAD_MARKER);
        expect(freellm.effectiveModelId).toBe('flux-1-schnell');
        expect(generateSpy).not.toHaveBeenCalled();
        expect(panel.find('[data-testid="prompt-review-panel"]').exists()).toBe(false);
    });

    it.each(['prompt-review-keep', 'prompt-review-cancel', 'prompt-review-close-text'])(
        '%s leaves the draft unchanged and does not generate',
        async (testId) => {
            seedSensitiveFixtures();
            const store = useGeneratorStore();
            const generateSpy = vi.spyOn(store, 'generate');
            const draft = store.config.prompt;
            const panel = mountPanel();
            await flushPromises();

            await improveOnce(panel);
            await panel.get(`[data-testid="${testId}"]`).trigger('click');
            await flushPromises();

            expect(store.config.prompt).toBe(draft);
            expect(generateSpy).not.toHaveBeenCalled();
            expect(panel.find('[data-testid="prompt-review-panel"]').exists()).toBe(false);
        },
    );

    it('shows a sanitized error and keeps the draft on failure', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const draft = store.config.prompt;
        improveHandler = () => {
            throw new Error(`Upstream rejected ${FAKE_TOKEN} at https://freellm.internal.test/v1/chat`);
        };
        const panel = mountPanel();
        await flushPromises();

        await improveOnce(panel);

        const alert = panel.get('[data-testid="prompt-review-error"]');
        expect(alert.attributes('role')).toBe('alert');
        expect(alert.text()).toContain('[url]');
        expect(alert.text()).not.toContain('freellm.internal.test');
        expect(store.config.prompt).toBe(draft);
        expect(panel.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeDefined();
    });

    it('treats an empty suggestion and a timeout as errors that keep the draft', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const draft = store.config.prompt;
        improveHandler = (request) => ({ suggestion: '   ', model: 'auto', requestId: request.requestId });
        const panel = mountPanel();
        await flushPromises();

        await improveOnce(panel);
        expect(panel.get('[data-testid="prompt-review-error"]').text()).toContain('no suggestion');
        wrapper?.unmount();

        improveHandler = () => {
            throw new Error('The FreeLLM text request timed out after 30s.');
        };
        const second = mountPanel();
        await flushPromises();
        await improveOnce(second);

        expect(second.get('[data-testid="prompt-review-error"]').text()).toContain('timed out');
        expect(store.config.prompt).toBe(draft);
    });
});

describe('Improve prompt: staleness and late responses', () => {
    async function reachReview(panel: VueWrapper): Promise<void> {
        await improveOnce(panel);
    }

    it('invalidates a completed suggestion when the draft changes', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const panel = mountPanel();
        await flushPromises();
        await reachReview(panel);
        expect(panel.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeUndefined();

        store.config.prompt = 'a completely different draft';
        await flushPromises();
        await nextTick();

        expect(panel.find('[data-testid="improve-stale"]').exists()).toBe(true);
        expect(panel.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeDefined();
        expect((panel.get('[data-testid="prompt-review-suggestion"]').element as HTMLTextAreaElement).value).toBe('');

        await panel.get('[data-testid="improve-fresh-btn"]').trigger('click');
        await flushPromises();
        expect(improveRequests()).toHaveLength(2);
        expect(panel.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeUndefined();
        expect(panel.find('[data-testid="improve-stale"]').exists()).toBe(false);
    });

    it('invalidates when the effective image target changes', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const panel = mountPanel();
        await flushPromises();
        await reachReview(panel);

        store.config.model = 'flux';
        await flushPromises();
        await nextTick();

        expect(panel.find('[data-testid="improve-stale"]').exists()).toBe(true);
        expect(panel.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeDefined();
    });

    it('invalidates when the prompt profile changes', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const panel = mountPanel();
        await flushPromises();
        await reachReview(panel);
        expect(panel.get('[data-testid="prompt-review-profile"]').text()).toContain('proxy worker');

        store.config.provider = 'pollinations';
        await flushPromises();
        await nextTick();

        expect(panel.find('[data-testid="improve-stale"]').exists()).toBe(true);
        expect(panel.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeDefined();
    });

    it('ignores a late response after the draft changed and numbers requests monotonically', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const first = deferred<unknown>();
        const second = deferred<unknown>();
        const pending = [first, second];
        improveHandler = () => pending.shift()!.promise;

        const panel = mountPanel();
        await flushPromises();
        await improveOnce(panel);
        await nextTick();
        const requestIdOne = lastRequest().requestId;

        store.config.prompt = 'a changed draft';
        await flushPromises();
        await nextTick();

        await panel.get('[data-testid="improve-fresh-btn"]').trigger('click');
        await nextTick();
        const requestIdTwo = lastRequest().requestId;
        expect(requestIdTwo).toBeGreaterThan(requestIdOne);

        // The newer request lands first; the older response arrives afterwards and is dropped.
        second.resolve({ suggestion: 'fresh suggestion for the changed draft', model: 'auto', requestId: requestIdTwo });
        await flushPromises();
        expect(panel.get('[data-testid="prompt-review-suggestion"]').element).toHaveProperty(
            'value',
            'fresh suggestion for the changed draft',
        );

        first.resolve({ suggestion: 'stale suggestion from the first request', model: 'auto', requestId: requestIdOne });
        await flushPromises();
        expect((panel.get('[data-testid="prompt-review-suggestion"]').element as HTMLTextAreaElement).value).toBe(
            'fresh suggestion for the changed draft',
        );
    });

    it('drops an in-flight response when the panel is closed', async () => {
        seedSensitiveFixtures();
        const store = useGeneratorStore();
        const draft = store.config.prompt;
        const pending = deferred<unknown>();
        improveHandler = () => pending.promise;

        const panel = mountPanel();
        await flushPromises();
        await improveOnce(panel);
        await nextTick();
        const requestId = lastRequest().requestId;

        await panel.get('[data-testid="prompt-review-panel"]').trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(panel.find('[data-testid="prompt-review-panel"]').exists()).toBe(false);

        pending.resolve({ suggestion: 'late suggestion', model: 'auto', requestId });
        await flushPromises();
        expect(panel.find('[data-testid="prompt-review-panel"]').exists()).toBe(false);
        expect(store.config.prompt).toBe(draft);
    });
});

describe('Improve prompt: accessibility and geometry', () => {
    it('exposes a compact AI info toggle instead of a text-model field or a permanent disclosure', async () => {
        seedSensitiveFixtures();
        const panel = mountPanel();
        await flushPromises();

        const button = panel.get('[data-testid="improve-prompt-btn"]');
        expect(button.text()).toContain('Improve prompt');
        expect(button.attributes('type')).toBe('button');

        expect(panel.find('[data-testid="improve-text-model"]').exists()).toBe(false);
        expect(panel.find('#iph-text-model').exists()).toBe(false);
        expect(panel.find('label[for="iph-text-model"]').exists()).toBe(false);
        expect(panel.find('#iph-model-hint').exists()).toBe(false);
        expect(panel.find('[data-testid="improve-disclosure"]').exists()).toBe(false);
        expect(hostSource).not.toContain('improve-text-model');
        expect(hostSource).not.toContain('iph-model-hint');

        const infoButton = panel.get('[data-testid="improve-ai-info-btn"]');
        expect(infoButton.text()).toContain('AI info');
        expect(infoButton.attributes('type')).toBe('button');
        expect(infoButton.attributes('aria-expanded')).toBe('false');
        expect(infoButton.attributes('aria-controls')).toBe('iph-ai-info');

        await infoButton.trigger('click');
        await flushPromises();

        const region = panel.get('[data-testid="improve-ai-info"]');
        expect(region.attributes('id')).toBe('iph-ai-info');
        expect(region.attributes('role')).toBe('region');
        expect(region.attributes('aria-label')).toBe('AI information');
        expect(infoButton.attributes('aria-expanded')).toBe('true');

        expect(hostSource).not.toContain('role="dialog"');
        expect(hostSource).not.toContain('aria-modal');
        expect(hostSource).not.toContain('v-html');
        expect(hostSource).not.toContain('innerHTML');
    });

    it('moves focus into the review and back to Improve on Escape', async () => {
        seedSensitiveFixtures();
        const panel = mountPanel();
        await flushPromises();
        const button = panel.get('[data-testid="improve-prompt-btn"]');
        (button.element as HTMLButtonElement).focus();

        await openFirstUseGate(panel);
        await nextTick();
        expect(document.activeElement).toBe(panel.get('[data-testid="improve-continue-btn"]').element);

        await confirmFirstUseGate(panel);
        await nextTick();

        const region = panel.get('[data-testid="prompt-review-panel"]');
        expect(region.attributes('role')).toBe('region');
        expect(document.activeElement).toBe(region.element);
        expect(panel.get('[data-testid="prompt-review-status"]').attributes('aria-live')).toBe('polite');
        expect(panel.get('[data-testid="prompt-review-suggestion"]').attributes('aria-describedby')).toBe(
            'prp-suggestion-hint',
        );

        await region.trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(panel.find('[data-testid="prompt-review-panel"]').exists()).toBe(false);
        expect(document.activeElement).toBe(button.element);
    });

    it('renders model output as plain text without HTML injection', async () => {
        seedSensitiveFixtures();
        improveHandler = (request) => ({
            suggestion: '<img src=x onerror="alert(1)"> plain suggestion',
            model: 'auto',
            requestId: request.requestId,
        });
        const panel = mountPanel();
        await flushPromises();
        await improveOnce(panel);

        const textarea = panel.get('[data-testid="prompt-review-suggestion"]').element as HTMLTextAreaElement;
        expect(textarea.value).toContain('<img src=x');
        expect(panel.find('[data-testid="prompt-review-suggestion"] img').exists()).toBe(false);
        expect(hostSource).not.toContain('v-html');
        expect(hostSource).not.toContain('innerHTML');
    });

    it('keeps the review bounded and leaves the sticky Generate dock rendered at 1024x720', async () => {
        Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true, writable: true });
        Object.defineProperty(window, 'innerHeight', { value: 720, configurable: true, writable: true });
        seedSensitiveFixtures();
        const panel = mountPanel();
        await flushPromises();
        await improveOnce(panel);

        expect(panel.find('[data-testid="generate-btn"]').exists()).toBe(true);
        expect(panel.get('.action-dock').element.contains(panel.get('[data-testid="generate-btn"]').element)).toBe(true);
        expect(hostSource).not.toContain('position: fixed');
        expect(hostSource).toContain('max-height');
        expect(hostSource).toContain('overflow-y: auto');
        expect(hostSource).not.toMatch(/min-width:\s*([2-9]\d|\d{3,})rem/);
    });

    it('uses only theme tokens so both themes render without a light-only palette', () => {
        expect(hostSource).toMatch(/var\(--app-/);
        expect(hostSource).not.toMatch(/var\(--p-/);
        expect(hostSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
        expect(hostSource).toContain('prefers-reduced-motion');
    });
});
