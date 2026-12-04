import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';
import ImprovePromptHost from '../../components/ImprovePromptHost.vue';
import { resolveActiveImageTarget } from '../imageTarget';
import { resolvePromptProfile } from '../promptProfiles';
import { buildImprovementMessages } from '../promptImprovement';
import { useGeneratorStore } from '../../stores/generatorStore';
import { useFreellmStore } from '../../stores/freellmStore';
import { useScratchpadStore } from '../../stores/scratchpadStore';

declare const process: { cwd(): string };

const projectRoot = process.cwd();
const rustSource = readFileSync(`${projectRoot}/src-tauri/src/prompt_improve.rs`, 'utf8');

const SCRATCHPAD_MARKER = 'SCRATCHPAD-MARKER soft window light';
const NEGATIVE_MARKER = 'NEGATIVE-MARKER blurry, watermark';
const IMPROVED_DRAFT = 'a lighthouse on a cliff at dawn, calm sea';

interface WireRequest {
    baseUrl?: string;
    textModel: string;
    messages: Array<{ role: string; content: string }>;
    requestId: number;
}

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => () => {},
}));

let wrapper: VueWrapper | null = null;

function seed(draft: string): void {
    const generator = useGeneratorStore();
    const scratchpad = useScratchpadStore();
    const freellm = useFreellmStore();
    generator.config.prompt = draft;
    generator.config.negative = NEGATIVE_MARKER;
    generator.config.provider = 'proxy';
    generator.config.model = 'zimage';
    scratchpad.positiveText = SCRATCHPAD_MARKER;
    scratchpad.negativeText = 'watermark';
    freellm.baseUrl = 'https://freellm.internal.test';
    freellm.selectedModelId = 'flux-1-schnell';
}

function mountHost(): VueWrapper {
    wrapper = mount(ImprovePromptHost, {
        attachTo: document.body,
        global: { plugins: [PrimeVue] },
    });
    return wrapper;
}

function sentRequests(): WireRequest[] {
    return invokeMock.mock.calls
        .filter(([cmd]) => cmd === 'freellm_improve_prompt')
        .map(([, args]) => (args as { request: WireRequest }).request);
}

function normalizedText(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
}

beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string, args: unknown) => {
        if (cmd === 'freellm_improve_prompt') {
            const request = (args as { request: WireRequest }).request;
            return Promise.resolve({ suggestion: IMPROVED_DRAFT, model: 'auto', requestId: request.requestId });
        }
        return Promise.resolve(null);
    });
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

describe('AI info disclosure', () => {
    it('calls invoke only after Continue, never on the first Improve click', async () => {
        seed('a lighthouse on a cliff at dusk');
        const host = mountHost();
        await flushPromises();

        await host.get('[data-testid="improve-prompt-btn"]').trigger('click');
        await flushPromises();

        expect(invokeMock).not.toHaveBeenCalled();
        expect(host.find('[data-testid="improve-ai-info"]').exists()).toBe(true);
        expect(host.find('[data-testid="improve-continue-btn"]').exists()).toBe(true);
        expect(host.find('[data-testid="prompt-review-panel"]').exists()).toBe(false);
        expect(document.activeElement).toBe(host.get('[data-testid="improve-continue-btn"]').element);

        await host.get('[data-testid="improve-continue-btn"]').trigger('click');
        await flushPromises();

        expect(invokeMock).toHaveBeenCalledTimes(1);
        expect(invokeMock.mock.calls[0][0]).toBe('freellm_improve_prompt');
        expect(sentRequests()).toHaveLength(1);
        expect(host.find('[data-testid="prompt-review-panel"]').exists()).toBe(true);
    });

    it('describes the real payload builder, the destination host and the Authorization header', async () => {
        seed('a lighthouse on a cliff at dusk');
        const freellm = useFreellmStore();
        expect(freellm.endpointHost).toBe('freellm.internal.test');

        const host = mountHost();
        await flushPromises();
        await host.get('[data-testid="improve-ai-info-btn"]').trigger('click');
        await flushPromises();

        const info = normalizedText(host.get('[data-testid="improve-ai-info-text"]').text());
        expect(info).toContain('/v1/chat/completions');
        expect(info).toContain(`endpoint on ${freellm.endpointHost}`);
        expect(info).not.toContain(`${freellm.endpointHost}/v1/chat/completions`);
        expect(info).toContain('Authorization header');
        expect(info).toContain('fixed system instruction');
        expect(info).toContain('positive draft');
        expect(info).toContain("safe image-target label (provider and model family, or 'unknown')");
        expect(info).toContain('prompt-profile guidance');
        expect(info).toContain('model, stream and max_tokens');
        expect(info).toContain('scratchpad, negative prompt, style, images, history and endpoint URLs are not included');
        expect(info).toContain('does not change the image provider or model and does not generate an image');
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
        ]) {
            expect(lowered).not.toContain(falseClaim);
        }

        await host.get('[data-testid="improve-continue-btn"]').trigger('click');
        await flushPromises();

        // The sent messages are exactly the real builder output for the live draft, target and profile.
        const request = sentRequests()[0];
        const target = resolveActiveImageTarget();
        const profile = resolvePromptProfile(target);
        expect(request.messages).toEqual(
            buildImprovementMessages('a lighthouse on a cliff at dusk', target, profile),
        );

        const wire = JSON.stringify(request.messages);
        expect(wire).toContain('Positive draft:');
        expect(wire).toContain('Verified profile guidance:');
        expect(wire).toContain('provider: proxy; model: Community proxy worker');
        expect(wire).not.toContain(SCRATCHPAD_MARKER);
        expect(wire).not.toContain(NEGATIVE_MARKER);
        expect(wire).not.toContain('freellm.internal.test');
        expect(wire).not.toMatch(/https?:\/\//);

        // The Rust command is what adds the bearer header and the control fields the disclosure names.
        expect(rustSource).toContain('/v1/chat/completions');
        expect(rustSource).toContain('.bearer_auth(token.expose())');
        expect(rustSource).toContain('"model": model');
        expect(rustSource).toContain('"stream": false');
        expect(rustSource).toContain('"max_tokens": IMPROVE_MAX_TOKENS');
    });

    it('review disclosure names the host, the fixed system instruction and the Authorization header', async () => {
        seed('a lighthouse on a cliff at dusk');
        const host = mountHost();
        await flushPromises();
        await host.get('[data-testid="improve-prompt-btn"]').trigger('click');
        await flushPromises();
        await host.get('[data-testid="improve-continue-btn"]').trigger('click');
        await flushPromises();

        const disclosure = normalizedText(host.get('[data-testid="prompt-review-disclosure"]').text());
        expect(disclosure).toContain('freellm.internal.test');
        expect(disclosure).toContain('/v1/chat/completions');
        expect(disclosure).not.toContain('freellm.internal.test/v1/chat/completions');
        expect(disclosure).toContain('Authorization header');
        expect(disclosure).toContain('fixed system instruction');
        expect(disclosure).toContain("safe image-target label (provider and model family, or 'unknown')");
        expect(disclosure).toContain('does not generate an image');

        const lowered = disclosure.toLowerCase();
        for (const falseClaim of ['credentials are not sent', 'secrets are never transmitted', 'holds only']) {
            expect(lowered).not.toContain(falseClaim);
        }
    });

    it('stays discoverable and openable after the first use', async () => {
        seed('a lighthouse on a cliff at dusk');
        const host = mountHost();
        await flushPromises();

        await host.get('[data-testid="improve-prompt-btn"]').trigger('click');
        await flushPromises();
        await host.get('[data-testid="improve-continue-btn"]').trigger('click');
        await flushPromises();
        expect(invokeMock).toHaveBeenCalledTimes(1);

        const toggle = host.get('[data-testid="improve-ai-info-btn"]');
        expect(toggle.attributes('aria-expanded')).toBe('false');
        await toggle.trigger('click');
        await flushPromises();

        expect(toggle.attributes('aria-expanded')).toBe('true');
        expect(host.find('[data-testid="improve-ai-info"]').exists()).toBe(true);
        expect(host.find('[data-testid="improve-continue-btn"]').exists()).toBe(false);
        const reopened = normalizedText(host.get('[data-testid="improve-ai-info-text"]').text());
        expect(reopened).toContain('freellm.internal.test');
        expect(reopened).toContain('/v1/chat/completions');
        expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    it('keeps the AI info region mounted so aria-controls resolves while collapsed', async () => {
        seed('a lighthouse on a cliff at dusk');
        const host = mountHost();
        await flushPromises();

        const toggle = host.get('[data-testid="improve-ai-info-btn"]');
        expect(toggle.attributes('aria-controls')).toBe('iph-ai-info');

        // Closed: the id exists but the region is hidden, never absent.
        const collapsed = host.get('[data-testid="improve-ai-info"]');
        expect(collapsed.attributes('id')).toBe('iph-ai-info');
        expect(collapsed.isVisible()).toBe(false);
        expect(host.find('#iph-ai-info').exists()).toBe(true);

        await toggle.trigger('click');
        await flushPromises();

        // Open: the same mounted element becomes visible.
        const expanded = host.get('[data-testid="improve-ai-info"]');
        expect(expanded.element).toBe(collapsed.element);
        expect(expanded.isVisible()).toBe(true);
        expect(toggle.attributes('aria-expanded')).toBe('true');

        await host.get('[data-testid="improve-ai-info-close"]').trigger('click');
        await flushPromises();
        expect(host.find('#iph-ai-info').exists()).toBe(true);
        expect(host.get('[data-testid="improve-ai-info"]').isVisible()).toBe(false);
        expect(toggle.attributes('aria-expanded')).toBe('false');
    });

    it('does not persist the acknowledged first-use flag across a remount', async () => {
        seed('a lighthouse on a cliff at dusk');
        const first = mountHost();
        await flushPromises();
        await first.get('[data-testid="improve-prompt-btn"]').trigger('click');
        await flushPromises();
        await first.get('[data-testid="improve-continue-btn"]').trigger('click');
        await flushPromises();
        expect(sentRequests()).toHaveLength(1);

        first.unmount();
        wrapper = null;
        invokeMock.mockClear();

        const second = mountHost();
        await flushPromises();
        await second.get('[data-testid="improve-prompt-btn"]').trigger('click');
        await flushPromises();

        expect(invokeMock).not.toHaveBeenCalled();
        expect(second.find('[data-testid="improve-continue-btn"]').exists()).toBe(true);
    });

    it('accepting a suggestion never generates and never changes provider, model, negative or scratchpad', async () => {
        seed('a lighthouse on a cliff at dusk');
        const generator = useGeneratorStore();
        const scratchpad = useScratchpadStore();
        const freellm = useFreellmStore();
        const generateSpy = vi.spyOn(generator, 'generate');
        const before = {
            provider: generator.config.provider,
            model: generator.config.model,
            negative: generator.config.negative,
            scratchpadPositive: scratchpad.positiveText,
            scratchpadNegative: scratchpad.negativeText,
            effectiveModelId: freellm.effectiveModelId,
        };

        const host = mountHost();
        await flushPromises();
        await host.get('[data-testid="improve-prompt-btn"]').trigger('click');
        await flushPromises();
        await host.get('[data-testid="improve-continue-btn"]').trigger('click');
        await flushPromises();

        await host.get('[data-testid="prompt-review-suggestion"]').setValue(IMPROVED_DRAFT);
        await host.get('[data-testid="prompt-review-use"]').trigger('click');
        await flushPromises();

        expect(generator.config.prompt).toBe(IMPROVED_DRAFT);
        expect(generator.config.provider).toBe(before.provider);
        expect(generator.config.model).toBe(before.model);
        expect(generator.config.negative).toBe(before.negative);
        expect(scratchpad.positiveText).toBe(before.scratchpadPositive);
        expect(scratchpad.negativeText).toBe(before.scratchpadNegative);
        expect(freellm.effectiveModelId).toBe(before.effectiveModelId);
        expect(generator.isGenerating).toBe(false);
        expect(generateSpy).not.toHaveBeenCalled();
        expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(['freellm_improve_prompt']);
    });
});
