import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import { createPinia, setActivePinia } from 'pinia';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';
import PromptReviewPanel from '../../components/PromptReviewPanel.vue';
import {
    buildSafeTargetContext,
    resolveActiveImageTarget,
    resolveImageTarget,
    sanitizeModelId,
    type ImageTarget,
    type ImageTargetSnapshot,
} from '../imageTarget';
import {
    PROMPT_PROFILES_VERSION,
    PROFILE_KEYS,
    genericPromptProfile,
    resolvePromptProfile,
} from '../promptProfiles';
import {
    IMPROVEMENT_SYSTEM_INSTRUCTION,
    buildImprovementMessages,
    createImprovementMachine,
    createRequestContext,
    currentContext,
    isStale,
    sanitizeImprovementError,
    sanitizeSuggestion,
    type ImproveTransport,
    type ImprovementChatRequest,
    type ImprovementResponse,
} from '../promptImprovement';
import { MOSS_DEFAULT_BASE_URL, MOSS_MODEL_ID } from '../mossLogic';
import { useGeneratorStore } from '../../stores/generatorStore';
import { useFreellmStore } from '../../stores/freellmStore';
import { useScratchpadStore } from '../../stores/scratchpadStore';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => () => {},
}));

declare const process: { cwd(): string };
const projectRoot = process.cwd();

const SECRET_TOKEN = 'sk-live-should-never-be-sent';
const PRIVATE_URL = 'https://user:hunter2@private.example.test/hook?token=sk-live-should-never-be-sent';
const SCRATCHPAD_MARKER = 'SCRATCHPAD-MARKER golden hour';
const NEGATIVE_MARKER = 'NEGATIVE-MARKER blurry, watermark';
const HISTORY_MARKER = 'HISTORY-MARKER an older prompt';
const IMAGE_MARKER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';

function snapshot(overrides: Partial<ImageTargetSnapshot> = {}): ImageTargetSnapshot {
    return {
        provider: 'proxy',
        generatorModel: 'zimage',
        customModels: [
            { id: 'colab-pepper0-janku', url: 'http://127.0.0.1:2504/api/generate' },
            { id: 'my-private-endpoint', url: PRIVATE_URL },
        ],
        builtInProxyModelIds: ['flux', 'zimage'],
        pollinations: {
            modelId: 'flux',
            customModelId: '',
            knownModelIds: ['flux', 'black-forest-labs/flux.2-klein-4b', 'tongyi-mai/z-image-turbo'],
        },
        freellm: { selectedModelId: 'auto', customModelId: '' },
        moss: { baseUrl: MOSS_DEFAULT_BASE_URL, profileKind: 'moss_9arg' },
        ...overrides,
    };
}

function colabTarget(): ImageTarget {
    return resolveImageTarget(snapshot({ generatorModel: 'colab-pepper0-janku' }));
}

function freeLlmTarget(): ImageTarget {
    return resolveImageTarget(
        snapshot({ provider: 'freellm', freellm: { selectedModelId: 'flux-1-schnell', customModelId: '' } }),
    );
}

function machineWith(transport: ImproveTransport) {
    return createImprovementMachine({
        transport,
        baseUrl: () => 'https://freellm.caliverse.com',
        textModel: () => 'auto',
    });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    invokeMock.mockReset();
});

describe('image target resolution', () => {
    it('resolves the proxy built-in worker model', () => {
        const target = resolveImageTarget(snapshot());
        expect(target).toMatchObject({
            provider: 'proxy',
            modelId: 'zimage',
            profileKey: PROFILE_KEYS.proxyWorker,
            kind: 'family',
            isVerified: true,
            isGeneric: false,
        });
        expect(target.safeLabel).toBe('Community proxy worker');
    });

    it('resolves real catalog ids containing slashes and at-signs instead of going generic', () => {
        const pollinationsFlux = resolveImageTarget(
            snapshot({ provider: 'pollinations', pollinations: { modelId: 'black-forest-labs/flux.2-klein-4b', customModelId: '', knownModelIds: ['black-forest-labs/flux.2-klein-4b'] } }),
        );
        expect(pollinationsFlux).toMatchObject({
            modelId: 'black-forest-labs/flux.2-klein-4b',
            profileKey: PROFILE_KEYS.pollinationsImage,
            kind: 'family',
            isGeneric: false,
        });

        const pollinationsZImage = resolveImageTarget(
            snapshot({ provider: 'pollinations', pollinations: { modelId: 'tongyi-mai/z-image-turbo', customModelId: '', knownModelIds: ['tongyi-mai/z-image-turbo'] } }),
        );
        expect(pollinationsZImage).toMatchObject({
            modelId: 'tongyi-mai/z-image-turbo',
            profileKey: PROFILE_KEYS.pollinationsImage,
            isGeneric: false,
        });

        const freeLlmCf = resolveImageTarget(
            snapshot({
                provider: 'freellm',
                freellm: { selectedModelId: '@cf/black-forest-labs/flux-1-schnell', customModelId: '' },
            }),
        );
        expect(freeLlmCf).toMatchObject({
            modelId: '@cf/black-forest-labs/flux-1-schnell',
            profileKey: PROFILE_KEYS.freeLlmImage,
            kind: 'family',
            isGeneric: false,
        });
    });

    it('resolves the JANKU manual notebook model as an exact profile', () => {
        const target = colabTarget();
        expect(target).toMatchObject({
            provider: 'proxy',
            modelId: 'colab-pepper0-janku',
            profileKey: PROFILE_KEYS.colabPepper0,
            kind: 'exact',
            isVerified: true,
            isGeneric: false,
        });
    });

    it('labels a custom endpoint on the local notebook port neutrally instead of as the JANKU bridge', () => {
        const target = resolveImageTarget(
            snapshot({
                generatorModel: 'my-local-rest',
                customModels: [{ id: 'my-local-rest', url: 'http://127.0.0.1:2504/api/generate' }],
            }),
        );
        expect(target).toMatchObject({
            provider: 'proxy',
            modelId: '',
            safeLabel: 'Local custom endpoint',
            kind: 'generic',
            isVerified: false,
            isGeneric: true,
        });
        expect(resolvePromptProfile(target).id).toBe(PROFILE_KEYS.generic);
        expect(JSON.stringify(target)).not.toContain('JANKU');
    });

    it('does not mistake a lookalike URL that merely contains the bridge host for the Colab bridge', () => {
        const lookalike = resolveImageTarget(
            snapshot({
                generatorModel: 'lookalike',
                customModels: [
                    { id: 'lookalike', url: 'https://example.test/redirect?to=http://127.0.0.1:2504/api/generate' },
                ],
            }),
        );
        expect(lookalike).toMatchObject({ kind: 'generic', modelId: '', isGeneric: true });

        const wrongPort = resolveImageTarget(
            snapshot({ generatorModel: 'nearby', customModels: [{ id: 'nearby', url: 'http://127.0.0.1:2505/api/generate' }] }),
        );
        expect(wrongPort).toMatchObject({ kind: 'generic', modelId: '' });
    });

    it('treats a custom HTTP endpoint as generic and omits its id, name and URL', () => {
        const target = resolveImageTarget(snapshot({ generatorModel: 'my-private-endpoint' }));
        expect(target).toMatchObject({ provider: 'proxy', modelId: '', kind: 'generic', isVerified: false, isGeneric: true });
        const serialized = JSON.stringify(target);
        for (const marker of ['hunter2', 'private.example.test', 'my-private-endpoint', SECRET_TOKEN]) {
            expect(serialized).not.toContain(marker);
        }
    });

    it('collapses URL, token and path shaped custom ids to generic', () => {
        const cases = [
            { id: 'https://evil.test/model', url: 'https://evil.test/model' },
            { id: 'sk-live-should-never-be-sent', url: 'https://evil.test/model' },
            { id: 'C:\\models\\local.safetensors', url: 'https://evil.test/model' },
        ];
        for (const customModel of cases) {
            const target = resolveImageTarget(
                snapshot({ generatorModel: customModel.id, customModels: [customModel] }),
            );
            expect(target).toMatchObject({ kind: 'generic', modelId: '', isGeneric: true });
            expect(JSON.stringify(target)).not.toContain(SECRET_TOKEN);
        }
    });

    it('resolves a known Pollinations model and falls back for custom or unlisted ones', () => {
        expect(resolveImageTarget(snapshot({ provider: 'pollinations' }))).toMatchObject({
            provider: 'pollinations',
            modelId: 'flux',
            profileKey: PROFILE_KEYS.pollinationsImage,
            kind: 'family',
            isGeneric: false,
        });

        expect(
            resolveImageTarget(
                snapshot({ provider: 'pollinations', pollinations: { modelId: 'flux', customModelId: '#custom-token', knownModelIds: ['flux'] } }),
            ),
        ).toMatchObject({ kind: 'generic', modelId: '', isGeneric: true });

        expect(
            resolveImageTarget(
                snapshot({ provider: 'pollinations', pollinations: { modelId: 'not-in-catalog', customModelId: '', knownModelIds: ['flux'] } }),
            ),
        ).toMatchObject({ kind: 'generic', modelId: '' });
    });

    it('treats the FreeLLMAPI auto router and custom image ids as generic', () => {
        expect(
            resolveImageTarget(snapshot({ provider: 'freellm', freellm: { selectedModelId: 'auto', customModelId: '' } })),
        ).toMatchObject({ provider: 'freellm', kind: 'generic', modelId: '', isGeneric: true });

        expect(
            resolveImageTarget(
                snapshot({ provider: 'freellm', freellm: { selectedModelId: 'auto', customModelId: 'https://x.test/a?b=1' } }),
            ),
        ).toMatchObject({ kind: 'generic', modelId: '' });
    });

    it('resolves a selected FreeLLMAPI image model as an adapter-verified family', () => {
        const target = freeLlmTarget();
        const otherModel = resolveImageTarget(
            snapshot({
                provider: 'freellm',
                freellm: { selectedModelId: 'another-model', customModelId: '' },
            }),
        );
        expect(target).toMatchObject({
            provider: 'freellm',
            modelId: 'flux-1-schnell',
            profileKey: PROFILE_KEYS.freeLlmImage,
            kind: 'family',
            isVerified: true,
            isGeneric: false,
        });
        expect(otherModel.modelId).toBe('another-model');
        expect(resolvePromptProfile(otherModel)).toEqual(resolvePromptProfile(target));
    });

    it('claims MOSS identity only for the default Space host, not any 9-argument Space', () => {
        expect(resolveImageTarget(snapshot({ provider: 'moss' }))).toMatchObject({
            provider: 'moss',
            modelId: MOSS_MODEL_ID,
            profileKey: PROFILE_KEYS.mossImage,
            kind: 'family',
            isGeneric: false,
        });

        expect(
            resolveImageTarget(
                snapshot({ provider: 'moss', moss: { baseUrl: 'https://someone-else-space.hf.space', profileKind: 'moss_9arg' } }),
            ),
        ).toMatchObject({ kind: 'generic', modelId: '', isGeneric: true });

        expect(
            resolveImageTarget(
                snapshot({ provider: 'moss', moss: { baseUrl: MOSS_DEFAULT_BASE_URL, profileKind: 'gradio_generic' } }),
            ),
        ).toMatchObject({ kind: 'generic', modelId: '' });
    });

    it('falls back for an unknown provider and an empty model, and sanitizes unsafe ids', () => {
        expect(resolveImageTarget(snapshot({ provider: 'unknown', generatorModel: 'zimage' }))).toMatchObject({
            provider: 'proxy',
            modelId: 'zimage',
        });
        expect(resolveImageTarget(snapshot({ generatorModel: '' }))).toMatchObject({ kind: 'generic', modelId: '' });
        expect(resolveImageTarget(snapshot({ generatorModel: 'not-a-built-in' }))).toMatchObject({ kind: 'generic' });

        expect(sanitizeModelId('flux-1-schnell')).toBe('flux-1-schnell');
        expect(sanitizeModelId('black-forest-labs/flux.2-klein-4b')).toBe('black-forest-labs/flux.2-klein-4b');
        expect(sanitizeModelId('@cf/black-forest-labs/flux-1-schnell')).toBe('@cf/black-forest-labs/flux-1-schnell');
        expect(sanitizeModelId('  flux  ')).toBe('flux');
        for (const unsafe of [
            'https://x.test/a',
            'C:\\models\\x',
            '../models/x',
            'user@example.test?token=abc',
            'model&key=abc',
            'two words',
            'bad\u0001id',
            'x'.repeat(121),
            '',
        ]) {
            expect(sanitizeModelId(unsafe)).toBe('');
        }
    });

    it('builds the safe target context from the label only', () => {
        expect(buildSafeTargetContext(colabTarget())).toBe(
            'provider: proxy; model: Colab JANKU v5 + Pepper0 notebook (manual, unverified)',
        );
    });

    it('reads the real stores through the adapter', () => {
        const generator = useGeneratorStore();
        const freellm = useFreellmStore();
        generator.config.provider = 'freellm';
        freellm.selectedModelId = 'auto';
        freellm.customModelId = '';

        expect(resolveActiveImageTarget()).toMatchObject({ provider: 'freellm', kind: 'generic', isGeneric: true });
    });
});

describe('prompt profiles', () => {
    it('uses the generic profile for unverified targets and unknown profile keys', () => {
        const generic = resolveImageTarget(snapshot({ generatorModel: 'my-private-endpoint' }));
        const profile = resolvePromptProfile(generic);
        expect(profile).toEqual(genericPromptProfile());
        expect(profile.label).toContain('model-unverified');
        expect(profile.kind).toBe('generic');

        expect(
            resolvePromptProfile({ profileKey: 'missing:profile', kind: 'exact', isVerified: true }).id,
        ).toBe(PROFILE_KEYS.generic);
    });

    it('produces different bounded instructions from two verified profiles for the same draft', () => {
        const colabProfile = resolvePromptProfile(colabTarget());
        const freeLlmProfile = resolvePromptProfile(freeLlmTarget());
        expect(colabProfile.kind).toBe('exact');
        expect(freeLlmProfile.kind).toBe('family');
        expect(colabProfile.guidance).not.toBe(freeLlmProfile.guidance);
        expect(colabProfile.guidance).toContain('negative prompt');
        expect(freeLlmProfile.guidance).toContain('does not add a negative prompt');
        expect(freeLlmProfile.guidance).toContain('including syntax-like text');
        expect(freeLlmProfile.guidance).toContain('selected model may interpret it');
        expect(freeLlmProfile.guidance).toContain('exact downstream image model');
        expect(freeLlmProfile.guidance).not.toContain('no negative prompt, trigger words or weight syntax reach');

        const draft = 'a lighthouse on a cliff';
        const colabMessages = buildImprovementMessages(draft, colabTarget(), colabProfile);
        const freeLlmMessages = buildImprovementMessages(draft, freeLlmTarget(), freeLlmProfile);
        expect(colabMessages[1].content).not.toBe(freeLlmMessages[1].content);

        const syntaxLikeDraft = '(lighthouse:1.2), <trigger-token>';
        const syntaxLikeMessages = buildImprovementMessages(
            syntaxLikeDraft,
            freeLlmTarget(),
            freeLlmProfile,
        );
        expect(syntaxLikeMessages[1].content).toContain(syntaxLikeDraft);
    });

    it('records source, capture date, own version and cited evidence for every profile', () => {
        expect(PROMPT_PROFILES_VERSION).toBe(1);
        for (const target of [
            colabTarget(),
            freeLlmTarget(),
            resolveImageTarget(snapshot({ provider: 'pollinations' })),
            resolveImageTarget(snapshot({ provider: 'moss' })),
        ]) {
            const profile = resolvePromptProfile(target);
            expect(typeof profile.version).toBe('number');
            expect(profile.version).toBeGreaterThanOrEqual(1);
            expect(profile.source.length).toBeGreaterThan(0);
            expect(profile.capturedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            expect(profile.evidence.length).toBeGreaterThan(0);
            for (const citation of profile.evidence) {
                expect(citation).toMatch(/^(src|src-tauri|colabimageapi|docs)\//);
            }
        }
        expect(genericPromptProfile().evidence[0]).toContain('docs/');

        // The retired bridge adapter files are cited as historical evidence only.
        const mossColabProfile = resolvePromptProfile(
            resolveImageTarget(
                snapshot({
                    generatorModel: 'colab-moss-image',
                    customModels: [{ id: 'colab-moss-image', url: '' }],
                })
            )
        );
        const jankuEvidence = resolvePromptProfile(colabTarget()).evidence.join(' ');
        expect(jankuEvidence).toContain('retired');
        expect(jankuEvidence).toContain('no longer exists');
        expect(jankuEvidence).not.toContain('is used by');
        expect(mossColabProfile.evidence.join(' ')).toContain('MOSS notebook revision 7041db27');
    });

    it('keeps per-profile versions independent of the registry schema version', () => {
        const mossProfile = resolvePromptProfile(resolveImageTarget(snapshot({ provider: 'moss' })));
        expect(mossProfile.evidence.join(' ')).toContain('width, height');
        const bumped = { ...mossProfile, version: mossProfile.version + 1 };
        expect(bumped.version).not.toBe(mossProfile.version);
        expect(PROMPT_PROFILES_VERSION).toBe(1);
    });
});

describe('improvement payload', () => {
    it('sends exactly a system instruction and one user message with only the allowed parts', () => {
        const target = resolveImageTarget(snapshot({ generatorModel: 'my-private-endpoint' }));
        const profile = resolvePromptProfile(target);
        const draft = 'a quiet harbour at dawn';
        const messages = buildImprovementMessages(draft, target, profile);

        expect(messages).toHaveLength(2);
        expect(messages[0]).toEqual({ role: 'system', content: IMPROVEMENT_SYSTEM_INSTRUCTION });
        expect(Object.keys(messages[0])).toEqual(['role', 'content']);
        expect(Object.keys(messages[1])).toEqual(['role', 'content']);
        expect(messages[1].role).toBe('user');
        expect(messages[1].content).toBe(
            [
                `Image target: ${buildSafeTargetContext(target)}`,
                'Verified profile guidance:',
                profile.guidance,
                'Positive draft:',
                draft,
            ].join('\n'),
        );
    });

    it('cannot leak a credential, endpoint, scratchpad, negative prompt, image or history fixture', () => {
        const target = resolveImageTarget(snapshot({ generatorModel: 'my-private-endpoint' }));
        const profile = resolvePromptProfile(target);
        const wire = JSON.stringify(buildImprovementMessages('a quiet harbour at dawn', target, profile));
        for (const marker of [
            SECRET_TOKEN,
            'hunter2',
            'private.example.test',
            '127.0.0.1',
            SCRATCHPAD_MARKER,
            NEGATIVE_MARKER,
            HISTORY_MARKER,
            IMAGE_MARKER,
            'base64',
        ]) {
            expect(wire).not.toContain(marker);
        }
        expect(wire).not.toMatch(/https?:\/\//);
    });
});

describe('improvement state machine', () => {
    it('reviews a suggestion with a monotonic request id and the frozen context', async () => {
        const calls: ImprovementChatRequest[] = [];
        const transport: ImproveTransport = async (request) => {
            calls.push(request);
            return { suggestion: '  A quiet harbour at dawn, soft mist.  ', model: 'Qwen3.8-Flash-Next', requestId: request.requestId };
        };
        const machine = machineWith(transport);

        await machine.request('harbour at dawn', colabTarget(), resolvePromptProfile(colabTarget()));

        expect(calls).toHaveLength(1);
        expect(calls[0].requestId).toBe(1);
        expect(calls[0].baseUrl).toBe('https://freellm.caliverse.com');
        expect(calls[0].textModel).toBe('auto');
        expect(machine.getSnapshot()).toMatchObject({
            state: 'review',
            suggestion: 'A quiet harbour at dawn, soft mist.',
            model: 'Qwen3.8-Flash-Next',
        });
        expect(machine.getSnapshot().frozen?.requestId).toBe(1);
    });

    it('passes the configured base URL through instead of falling back to the default', async () => {
        const calls: ImprovementChatRequest[] = [];
        const machine = createImprovementMachine({
            transport: async (request) => {
                calls.push(request);
                return { suggestion: 'ok', model: 'm', requestId: request.requestId };
            },
            baseUrl: () => 'https://freellm.internal.test',
            textModel: () => 'custom-text-model',
        });
        await machine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
        expect(calls[0].baseUrl).toBe('https://freellm.internal.test');
        expect(calls[0].textModel).toBe('custom-text-model');
    });

    it('returns to idle with the draft untouched on transport errors and empty content', async () => {
        const statuses = [400, 401, 403, 429, 502];
        for (const status of statuses) {
            const machine = machineWith(async () => {
                throw new Error(`FreeLLMAPI prompt improvement failed (HTTP ${status}).`);
            });
            await machine.request('unchanged draft', colabTarget(), resolvePromptProfile(colabTarget()));
            const snapshotAfter = machine.getSnapshot();
            expect(snapshotAfter.state).toBe('idle');
            expect(snapshotAfter.suggestion).toBe('');
            expect(snapshotAfter.error).toContain(String(status));
            expect(machine.accept('anything')).toBeNull();
        }

        for (const raw of ['', '   ', null]) {
            const machine = machineWith(async (request) => ({
                suggestion: raw as unknown as string,
                model: 'm',
                requestId: request.requestId,
            }));
            await machine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
            expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '' });
            expect(machine.getSnapshot().error).toContain('no suggestion text');
        }

        for (const message of [
            'FreeLLMAPI returned an invalid JSON response.',
            'FreeLLMAPI returned a non-text response.',
            'FreeLLMAPI response was too large.',
        ]) {
            const machine = machineWith(async () => {
                throw new Error(message);
            });
            await machine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
            expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '', error: message });
        }

        const timeoutMachine = machineWith(async () => {
            throw new Error('FreeLLMAPI did not respond in time. Try again.');
        });
        await timeoutMachine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
        expect(timeoutMachine.getSnapshot()).toMatchObject({
            state: 'idle',
            error: 'FreeLLMAPI did not respond in time. Try again.',
        });
    });

    it('ignores a late response after cancel or close', async () => {
        for (const stop of ['cancel', 'close'] as const) {
            const pending = deferred<ImprovementResponse>();
            const machine = machineWith(() => pending.promise);
            const run = machine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
            expect(machine.getSnapshot().state).toBe('requesting');

            machine[stop]();
            expect(machine.getSnapshot().state).toBe('idle');

            pending.resolve({ suggestion: 'late text', model: 'm', requestId: machine.getSnapshot().requestId });
            await run;
            expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '' });
        }
    });

    it('ignores out of order responses and keeps the newest result', async () => {
        const first = deferred<ImprovementResponse>();
        const second = deferred<ImprovementResponse>();
        const queue = [first, second];
        const machine = machineWith(() => queue.shift()!.promise);

        const firstRun = machine.request('first draft', colabTarget(), resolvePromptProfile(colabTarget()));
        const secondRun = machine.request('second draft', colabTarget(), resolvePromptProfile(colabTarget()));
        expect(machine.getSnapshot().requestId).toBe(2);

        second.resolve({ suggestion: 'second suggestion', model: 'm', requestId: 2 });
        await secondRun;
        expect(machine.getSnapshot()).toMatchObject({ state: 'review', suggestion: 'second suggestion' });

        first.resolve({ suggestion: 'first suggestion', model: 'm', requestId: 1 });
        await firstRun;
        expect(machine.getSnapshot()).toMatchObject({ requestId: 2, suggestion: 'second suggestion' });
    });

    it('discards a response whose request id does not match the frozen request', async () => {
        const machine = machineWith(async () => ({ suggestion: 'wrong request', model: 'm', requestId: 99 }));
        await machine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
        expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '' });
        expect(machine.getSnapshot().error).toContain('discarded');
    });

    it('invalidates a completed review when the draft, image target or profile changes', async () => {
        const target = colabTarget();
        const profile = resolvePromptProfile(target);
        const machine = machineWith(async (request) => ({
            suggestion: 'candidate',
            model: 'm',
            requestId: request.requestId,
        }));

        await machine.request('draft', target, profile);
        expect(machine.invalidate(currentContext('draft', target, profile))).toBe(false);
        expect(machine.getSnapshot().state).toBe('review');

        expect(machine.invalidate(currentContext('changed draft', target, profile))).toBe(true);
        expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '' });
        expect(machine.getSnapshot().error).toContain('changed');
        expect(machine.accept('candidate')).toBeNull();

        await machine.request('draft', target, profile);
        const otherTarget = resolveImageTarget(snapshot({ provider: 'pollinations' }));
        expect(machine.invalidate(currentContext('draft', otherTarget, resolvePromptProfile(otherTarget)))).toBe(true);

        await machine.request('draft', target, profile);
        expect(machine.invalidate(currentContext('draft', target, { ...profile, version: profile.version + 1 }))).toBe(true);

        await machine.request('draft', target, profile);
        expect(
            machine.invalidate(currentContext('draft', target, { ...profile, id: PROFILE_KEYS.freeLlmImage })),
        ).toBe(true);

        for (const action of ['keep', 'cancel', 'close'] as const) {
            machine[action]();
            expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '', error: '' });
            expect(machine.accept('candidate')).toBeNull();
        }
    });

    it('invalidates an in-flight request and ignores its late response', async () => {
        const pending = deferred<ImprovementResponse>();
        const machine = machineWith(() => pending.promise);
        const target = colabTarget();
        const profile = resolvePromptProfile(target);
        const run = machine.request('draft', target, profile);
        expect(machine.getSnapshot().state).toBe('requesting');

        expect(machine.invalidate(currentContext('changed draft', target, profile))).toBe(true);
        expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '' });

        pending.resolve({ suggestion: 'late text', model: 'm', requestId: 1 });
        await run;
        expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '' });
    });

    it('accepts only the suggestion text; keep, cancel and close change nothing', async () => {
        const transport = async (request: ImprovementChatRequest): Promise<ImprovementResponse> => ({
            suggestion: 'edited candidate',
            model: 'm',
            requestId: request.requestId,
        });
        const machine = machineWith(transport);

        await machine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
        expect(machine.accept('  edited candidate  ')).toBe('edited candidate');
        expect(machine.getSnapshot().state).toBe('idle');
        expect(machine.accept('again')).toBeNull();

        for (const action of ['keep', 'cancel', 'close'] as const) {
            await machine.request('draft', colabTarget(), resolvePromptProfile(colabTarget()));
            machine[action]();
            expect(machine.getSnapshot()).toMatchObject({ state: 'idle', suggestion: '' });
        }
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it('leaves provider, model, negative prompt, scratchpad and generation state untouched', async () => {
        const generator = useGeneratorStore();
        const scratchpad = useScratchpadStore();
        generator.config.provider = 'proxy';
        generator.config.model = 'zimage';
        generator.config.negative = NEGATIVE_MARKER;
        generator.config.prompt = 'original draft';
        scratchpad.positiveText = SCRATCHPAD_MARKER;
        scratchpad.negativeText = NEGATIVE_MARKER;

        const machine = machineWith(async (request) => ({
            suggestion: 'suggestion',
            model: 'm',
            requestId: request.requestId,
        }));
        const target = colabTarget();
        const profile = resolvePromptProfile(target);

        await machine.request('original draft', target, profile);
        expect(machine.accept('suggestion')).toBe('suggestion');

        await machine.request('original draft', target, profile);
        machine.keep();

        expect(generator.config).toMatchObject({
            provider: 'proxy',
            model: 'zimage',
            negative: NEGATIVE_MARKER,
            prompt: 'original draft',
        });
        expect(scratchpad.positiveText).toBe(SCRATCHPAD_MARKER);
        expect(scratchpad.negativeText).toBe(NEGATIVE_MARKER);
        expect(generator.isGenerating).toBe(false);
        expect(generator.promptGroups).toHaveLength(0);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it('detects staleness from request id, draft, provider, model id, profile key, kind and version', () => {
        const target = colabTarget();
        const profile = resolvePromptProfile(target);
        const frozen = createRequestContext(5, 'draft', target, profile);

        expect(isStale({ requestId: 5 }, frozen, frozen)).toBe(false);
        expect(isStale({ requestId: 5 }, frozen, currentContext('draft', target, profile))).toBe(false);
        expect(isStale({ requestId: 6 }, frozen, frozen)).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, requestId: 4 })).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, draft: 'changed' })).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, provider: 'freellm' })).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, modelId: 'other' })).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, profileKey: PROFILE_KEYS.freeLlmImage })).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, profileKind: 'generic' })).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, profileVersion: frozen.profileVersion + 1 })).toBe(true);
        expect(isStale({ requestId: 5 }, frozen, { ...frozen, registryVersion: PROMPT_PROFILES_VERSION + 1 })).toBe(true);
        expect(currentContext('draft', target, profile).registryVersion).toBe(PROMPT_PROFILES_VERSION);
    });

    it('sanitizes suggestions and errors and strips URLs', () => {
        expect(sanitizeSuggestion('  plain \u0007text  ')).toBe('plain text');
        expect(sanitizeSuggestion('\u202eabc\u2066 \u200bdef')).toBe('abc def');
        expect(sanitizeSuggestion('```text\nhello world\n```')).toBe('hello world');
        expect(sanitizeSuggestion('```\nhello world\n```')).toBe('hello world');
        expect(sanitizeSuggestion('a\n```\nb\n```')).toBe('a\n```\nb\n```');
        expect(sanitizeSuggestion(undefined)).toBe('');
        expect(sanitizeSuggestion('x'.repeat(5000))).toHaveLength(4000);
        expect(sanitizeImprovementError(new Error('Invalid base URL https://user:pass@host/v1'))).toBe(
            'Invalid base URL [url]',
        );
        expect(sanitizeImprovementError(new Error('x'.repeat(400)))).toBe(
            'The prompt improvement request failed. Try again.',
        );
    });
});

describe('review panel', () => {
    function mountPanel(overrides: Partial<{
        originalDraft: string;
        suggestion: string;
        targetLabel: string;
        profileLabel: string;
        state: 'idle' | 'requesting' | 'review';
        error: string;
        hostLabel: string;
        stale: boolean;
    }> = {}) {
        return mount(PromptReviewPanel, {
            props: {
                originalDraft: 'original prompt',
                suggestion: 'better prompt',
                targetLabel: 'Community proxy worker',
                profileLabel: 'Community proxy worker (adapter-verified)',
                state: 'review',
                error: '',
                hostLabel: 'freellm.caliverse.com',
                ...overrides,
            },
            global: { plugins: [PrimeVue] },
        });
    }

    it('shows the original, the editable suggestion, target, profile and disclosure', () => {
        const wrapper = mountPanel();
        expect(wrapper.get('[data-testid="prompt-review-original"]').text()).toBe('original prompt');
        expect((wrapper.get('[data-testid="prompt-review-suggestion"]').element as HTMLTextAreaElement).value).toBe(
            'better prompt',
        );
        expect(wrapper.get('[data-testid="prompt-review-target"]').text()).toBe('Community proxy worker');
        expect(wrapper.get('[data-testid="prompt-review-profile"]').text()).toContain('adapter-verified');
        expect(wrapper.get('[data-testid="prompt-review-disclosure"]').text()).toContain('freellm.caliverse.com');
        expect(wrapper.find('[aria-live="polite"]').exists()).toBe(true);
        expect(wrapper.find('[role="region"]').exists()).toBe(true);
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });

    it('announces errors in their own assertive alert region', () => {
        const wrapper = mountPanel({ state: 'idle', error: 'FreeLLMAPI did not respond in time. Try again.' });
        expect(wrapper.get('[role="alert"]').text()).toContain('did not respond in time');
        expect(wrapper.find('[data-testid="prompt-review-error"]').exists()).toBe(true);
    });

    it('emits use with the edited text, and keep, cancel and close without text', async () => {
        const wrapper = mountPanel();
        await wrapper.get('[data-testid="prompt-review-suggestion"]').setValue('my edited prompt');
        await wrapper.get('[data-testid="prompt-review-use"]').trigger('click');
        expect(wrapper.emitted('use')?.[0]).toEqual(['my edited prompt']);

        await wrapper.get('[data-testid="prompt-review-keep"]').trigger('click');
        await wrapper.get('[data-testid="prompt-review-cancel"]').trigger('click');
        await wrapper.get('[data-testid="prompt-review-close"]').trigger('click');
        expect(wrapper.emitted('keep')).toHaveLength(1);
        expect(wrapper.emitted('cancel')).toHaveLength(1);
        expect(wrapper.emitted('close')?.length).toBeGreaterThanOrEqual(1);
    });

    it('disables use when stale or empty, and closes on Escape without applying', async () => {
        const stale = mountPanel({ stale: true });
        expect(stale.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeDefined();
        await stale.get('[data-testid="prompt-review-panel"]').trigger('keydown', { key: 'Escape' });
        expect(stale.emitted('close')).toHaveLength(1);
        expect(stale.emitted('use')).toBeUndefined();

        const blank = mountPanel({ suggestion: '   ' });
        expect(blank.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeDefined();
    });

    it('labels the suggestion input and keeps requesting state non-editable', () => {
        const wrapper = mountPanel({ state: 'requesting', suggestion: '' });
        const textarea = wrapper.get('#prp-suggestion');
        expect(wrapper.find('label[for="prp-suggestion"]').exists()).toBe(true);
        expect(textarea.attributes('aria-describedby')).toBe('prp-suggestion-hint');
        expect(textarea.attributes('disabled')).toBeDefined();
        expect(wrapper.get('[data-testid="prompt-review-use"]').attributes('disabled')).toBeDefined();
    });
});

describe('slice boundaries', () => {
    const improvementSource = readFileSync(`${projectRoot}/src/utils/promptImprovement.ts`, 'utf8');
    const profilesSource = readFileSync(`${projectRoot}/src/utils/promptProfiles.ts`, 'utf8');
    const targetSource = readFileSync(`${projectRoot}/src/utils/imageTarget.ts`, 'utf8');
    const panelSource = readFileSync(`${projectRoot}/src/components/PromptReviewPanel.vue`, 'utf8');

    it('never touches snapshots, cache, metadata, stores or image generation from the improvement module', () => {
        for (const source of [improvementSource, profilesSource]) {
            expect(source).not.toMatch(
                /^import\s[^\n]*(generationSnapshot|pngMetadata|imageCache|scratchpadStore|textToImageApi|generatorStore|modelsStore|mossStore|pollinationsStore|freellmStore)/m,
            );
            expect(source).not.toMatch(/generateImage|invoke<.*(generate|images)/);
        }
        expect(targetSource).not.toMatch(/^import\s[^\n]*(generationSnapshot|pngMetadata|imageCache)/m);
        expect(improvementSource).toContain("invoke<ImprovementResponse>('freellm_improve_prompt'");
        expect(improvementSource).not.toContain('custom_http_request');
    });

    it('keeps the panel accessible, token-driven and narrow-safe', () => {
        expect(panelSource).toContain('role="region"');
        expect(panelSource).not.toContain('role="dialog"');
        expect(panelSource).toContain('role="alert"');
        expect(panelSource).toContain('aria-labelledby="prp-title"');
        expect(panelSource).toContain('aria-live="polite"');
        expect(panelSource).toContain('@keydown.esc.stop');
        expect(panelSource).toContain('var(--app-');
        expect(panelSource).toContain('prefers-reduced-motion');
        expect(panelSource).toContain('focus-visible');
        expect(panelSource).not.toMatch(/position:\s*fixed/);
        expect(panelSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

        const pixelWidths = [...panelSource.matchAll(/min-width:\s*(\d+)px/g)].map((match) => Number(match[1]));
        expect(pixelWidths.every((value) => value <= 1024)).toBe(true);
    });
});
