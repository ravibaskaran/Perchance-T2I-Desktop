import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { localStoragePlugin } from '../persistencePlugin';
import {
    useColabApiStore,
    type ColabRuntimeSnapshot,
    type ColabRuntimeState,
} from '../../stores/colabApiStore';

const invokeMock = vi.fn();
const listenMock = vi.fn(async (_event: string, _cb: unknown) => () => {});

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: (event: string, cb: unknown) => listenMock(event, cb),
}));

function runtimeSnapshot(
    state: ColabRuntimeState,
    overrides: Partial<ColabRuntimeSnapshot> = {}
): ColabRuntimeSnapshot {
    return {
        state,
        phaseStartedAtMs: Date.now(),
        detailCode: null,
        detailMessage: null,
        runtimeId: null,
        requestId: null,
        cleanupPending: false,
        workerVersion: null,
        accountEmail: null,
        download: null,
        ...overrides,
    };
}

const OAUTH = {
    connected: true,
    accountEmail: 'tester@example.com',
    clientId: 'client-123',
    quotaProject: 'quota-123',
    scopes: ['https://www.googleapis.com/auth/colaboratory'],
    lastError: null,
};

function generateResponse(seed: number | null) {
    return {
        requestId: 'req-1',
        images: [{ base64: 'aGk=', mimeType: 'image/png' }],
        actual: {
            seed,
            steps: 30,
            cfg: 3,
            samplerName: 'euler',
            scheduler: 'simple',
            width: 1024,
            height: 1024,
            variant: 'sft' as const,
            enableSlg: true,
        },
        elapsedSeconds: 4,
        workerVersion: 'worker-1',
    };
}

describe('colabApiStore', () => {
    beforeEach(() => {
        localStorage.clear();
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        invokeMock.mockReset();
        listenMock.mockClear();
        listenMock.mockImplementation(async (_event: string, _cb: unknown) => () => {});
        (window as any).__TAURI_INTERNALS__ = {};
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('describes every runtime state with a distinctive phrase', () => {
        const store = useColabApiStore();
        const now = Date.now();
        const expectations: Array<[ColabRuntimeState, string]> = [
            ['signed_out', 'Not signed in to Google'],
            ['idle', 'Colab runtime is idle'],
            ['waiting_for_t4', 'Waiting for a free T4 runtime'],
            ['runtime_starting', 'The Colab runtime is starting'],
            ['moss_setup', 'Setting up the MOSS worker on the Colab runtime'],
            ['model_loading', 'Loading the MOSS-Image model on the Colab runtime'],
            ['ready', 'Colab runtime is ready'],
            ['generating', 'Generating an image on the Colab runtime'],
            ['stopping', 'Stopping the Colab runtime'],
            ['stopped', 'Colab runtime is stopped'],
            ['recovery_required', 'Recovery required. An app-created runtime may still exist'],
            ['error', 'Colab reported an error'],
        ];

        for (const [state, expected] of expectations) {
            store.runtime = runtimeSnapshot(state, { phaseStartedAtMs: now - 30_000 });
            store.nowMs = now;
            expect(store.statusText, state).toContain(expected);
        }

        store.runtime = runtimeSnapshot('model_loading', {
            download: { bytesDone: 5 * 1048576, bytesTotal: 10 * 1048576, step: 'weights' },
        });
        expect(store.statusText).toContain('5 / 10 MB');
        expect(store.statusText).toContain('weights');

        store.runtime = runtimeSnapshot('error', { detailMessage: 'quota exhausted' });
        expect(store.statusText).toContain('quota exhausted');
    });

    it('reports a long T4 wait as incomplete startup, never as unavailable hardware', () => {
        const store = useColabApiStore();
        const now = Date.now();
        store.runtime = runtimeSnapshot('waiting_for_t4', { phaseStartedAtMs: now - 600_000 });
        store.nowMs = now;

        expect(store.phaseElapsedSeconds).toBe(600);
        expect(store.statusText).toContain('has not completed yet after 10 minutes');
        expect(store.statusText).not.toMatch(/unavailable/i);
    });

    it('shows the runtime id and says the app-created runtime still exists when recovery is required', () => {
        const store = useColabApiStore();
        store.runtime = runtimeSnapshot('recovery_required', {
            runtimeId: 'runtime-42',
            cleanupPending: false,
        });
        expect(store.statusText).toContain('Recovery required for runtime runtime-42');
        expect(store.statusText).toContain('The app-created runtime still exists');

        store.runtime = runtimeSnapshot('recovery_required', {
            runtimeId: 'runtime-42',
            cleanupPending: true,
        });
        expect(store.statusText).toContain('Recovery required for runtime runtime-42');
        expect(store.statusText).toContain('The app-created runtime still exists');
        expect(store.statusText).toContain('Cleanup is still pending');
    });

    it('includes the safe runtime detail for an owned runtime found during recovery', () => {
        const store = useColabApiStore();
        store.runtime = runtimeSnapshot('recovery_required', {
            runtimeId: 'runtime-42',
            cleanupPending: true,
            detailCode: 'owned_runtime_found',
            detailMessage: 'An app-owned Colab runtime from a previous session is available. Start reuses it.',
        });

        expect(store.statusText).toContain('Recovery required for runtime runtime-42');
        expect(store.statusText).toContain('The app-created runtime still exists');
        expect(store.statusText).toContain('Start reuses it');
    });

    it('reports cleanup that is still pending while the runtime state is stopped', () => {
        const store = useColabApiStore();
        store.runtime = runtimeSnapshot('stopped', {
            runtimeId: 'runtime-9',
            cleanupPending: true,
            detailCode: 'cleanup_pending',
            detailMessage: 'Colab did not confirm that the app-owned runtime was removed.',
        });

        expect(store.statusText).toContain('Colab runtime is stopped');
        expect(store.statusText).toContain('The app-created runtime runtime-9 still exists');
        expect(store.statusText).toContain('Cleanup is still pending');
        expect(store.statusText).toContain('Colab did not confirm that the app-owned runtime was removed');
        expect(store.statusText).not.toBe('Colab runtime is stopped.');
    });

    it('counts elapsed seconds from the phase start and keeps ticking', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-04T10:00:00.000Z'));
        const store = useColabApiStore();
        store.runtime = runtimeSnapshot('runtime_starting', { phaseStartedAtMs: 1_000_000 });
        store.nowMs = 1_065_500;
        expect(store.phaseElapsedSeconds).toBe(65);

        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'colab_runtime_get_state') {
                return runtimeSnapshot('runtime_starting', {
                    phaseStartedAtMs: Date.now() - 90_000,
                });
            }
            if (cmd === 'colab_oauth_status') return OAUTH;
            return null;
        });
        await store.initRuntimeState();
        expect(store.phaseElapsedSeconds).toBe(90);

        vi.advanceTimersByTime(2000);
        expect(store.phaseElapsedSeconds).toBe(92);
    });

    it('loads the snapshot, subscribes to events and reads the account status', async () => {
        let listener: ((event: { payload: ColabRuntimeSnapshot }) => void) | null = null;
        listenMock.mockImplementation(async (_event: string, cb: unknown) => {
            listener = cb as (event: { payload: ColabRuntimeSnapshot }) => void;
            return () => {};
        });
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === 'colab_runtime_get_state') return runtimeSnapshot('ready');
            if (cmd === 'colab_oauth_status') return OAUTH;
            return null;
        });

        const store = useColabApiStore();
        await store.initRuntimeState();

        expect(listenMock).toHaveBeenCalledWith('colab-runtime-state', expect.any(Function));
        expect(invokeMock).toHaveBeenCalledWith('colab_runtime_get_state', undefined);
        expect(invokeMock).toHaveBeenCalledWith('colab_oauth_status', undefined);
        expect(store.runtime?.state).toBe('ready');
        expect(store.account.connected).toBe(true);

        expect(listener).not.toBeNull();
        listener!({ payload: runtimeSnapshot('generating') });
        expect(store.runtime?.state).toBe('generating');
    });

    it('builds the exact contract request and forwards shell-like prompt text unchanged', async () => {
        const store = useColabApiStore();
        Object.assign(store, {
            variant: 'base',
            width: 1536,
            height: 864,
            steps: 42,
            cfg: 4.5,
            samplerName: 'dpmpp_2m_sde',
            scheduler: 'karras',
            seed: 12345,
            enableSlg: false,
        });
        invokeMock.mockResolvedValue(generateResponse(12345));

        const prompt = 'print("hello"); rm -rf / # $(id) `uname` && echo "still text"';
        const negativePrompt = 'low quality; $(rm -rf ~)';
        await store.generate({ prompt, negativePrompt });

        expect(invokeMock).toHaveBeenCalledWith('colab_runtime_generate', {
            request: {
                requestId: expect.any(String),
                prompt,
                negativePrompt,
                variant: 'base',
                width: 1536,
                height: 864,
                steps: 42,
                cfg: 4.5,
                samplerName: 'dpmpp_2m_sde',
                scheduler: 'karras',
                seed: 12345,
                enableSlg: false,
            },
        });
    });

    it('clamps settings into the Rust-validated bounds before invoking', async () => {
        const store = useColabApiStore();
        Object.assign(store, {
            variant: 'bogus',
            width: 1000,
            height: 5000,
            steps: 99,
            cfg: -4,
            samplerName: 'not-a-sampler',
            scheduler: 'not-a-scheduler',
            seed: 9_999_999_999,
        });
        invokeMock.mockResolvedValue(generateResponse(null));

        await store.generate({ prompt: 'clamped placeholder' });

        const calls = invokeMock.mock.calls;
        const request = (calls[calls.length - 1]?.[1] as { request: Record<string, unknown> }).request;
        expect(request).toMatchObject({
            prompt: 'clamped placeholder',
            negativePrompt: '',
            variant: 'sft',
            width: 1008,
            height: 2048,
            steps: 50,
            cfg: 0,
            samplerName: 'euler',
            scheduler: 'simple',
            seed: 2147483647,
        });
    });

    it('persists only settings and never transient state or token-like text', () => {
        const store = useColabApiStore();
        store.steps = 25;
        store.runtime = runtimeSnapshot('ready');
        store.account = { ...OAUTH, lastError: 'sk-live-secret' };
        store.isStarting = true;
        store.lastError = 'ya29.token-like-value';
        store.nowMs = 99;

        const raw = localStorage.getItem('colabApi') || '';
        const parsed = JSON.parse(raw);
        expect(parsed.steps).toBe(25);
        expect(parsed.variant).toBe('sft');
        expect(parsed.width).toBe(1024);
        expect(parsed.runtime).toBeUndefined();
        expect(parsed.account).toBeUndefined();
        expect(parsed.isStarting).toBeUndefined();
        expect(parsed.lastError).toBeUndefined();
        expect(parsed.nowMs).toBeUndefined();
        expect(parsed.prompt).toBeUndefined();
        expect(raw).not.toContain('sk-live-secret');
        expect(raw).not.toContain('ya29.');
        expect(raw).not.toContain('tester@example.com');
    });
});
