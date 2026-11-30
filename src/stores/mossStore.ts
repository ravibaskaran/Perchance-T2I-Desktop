import { defineStore } from 'pinia';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauri } from '../utils/saveImage';
import type { MossMode } from '../utils/generationSnapshot';
import {
    MOSS_DEFAULT_BASE_URL,
    MOSS_SLEEP_SECONDS,
    applyModeCoupling,
    chargeLedger,
    clampCfgForMode,
    clampStepsForMode,
    computeReservationSeconds,
    evaluateReservationGuard,
    getLedgerRemaining,
    isLedgerLow,
    ledgerAdmits,
    normalizeMossSeed,
    parseMossErrorWire,
    resetLedgerIfExpired,
    snapMossDim,
    type QuotaLedgerState,
} from '../utils/mossLogic';

export type MossSpaceStatus = 'ready' | 'sleeping' | 'waking' | 'busy' | 'offline';
export type HfSpaceProfileKind = 'moss_9arg' | 'gradio_generic';

export interface GradioParamInfo {
    name: string;
    label: string;
    paramType: string;
    defaultValue: unknown;
}

export interface GradioEndpointInfo {
    apiName: string;
    parameters: GradioParamInfo[];
}

export interface MossSpaceInspectResponseWire {
    ok: boolean;
    endpoints: GradioEndpointInfo[];
}

export interface HfSpaceProfile {
    id: string;
    name: string;
    baseUrl: string;
    kind: HfSpaceProfileKind;
    apiName: string;
    discoveredEndpoints?: GradioEndpointInfo[];
}

export function createDefaultMossProfile(baseUrl = MOSS_DEFAULT_BASE_URL): HfSpaceProfile {
    return {
        id: 'moss-default',
        name: 'MOSS-Image-SFT (Default)',
        baseUrl: baseUrl.trim().replace(/\/+$/, '') || MOSS_DEFAULT_BASE_URL,
        kind: 'moss_9arg',
        apiName: 'generate',
        discoveredEndpoints: [],
    };
}

export interface GenericGradioInput {
    prompt: string;
    negative: string;
    seed: number;
    width: number;
    height: number;
    guidance: number;
    steps: number;
}

/**
 * Maps standard image generation parameters onto a discovered Gradio endpoint's
 * ordered `parameters` list, falling back to our 8-arg ZeroGPU Space signature
 * when `/gradio_api/info` has not been probed yet.
 */
export function mapGenericGradioArgs(
    parameters: GradioParamInfo[] | undefined,
    input: GenericGradioInput,
    fallbackRandomSeed?: number
): unknown[] {
    const randomize = input.seed < 0;
    const resolvedSeed = randomize
        ? (fallbackRandomSeed ?? Math.floor(Math.random() * 2147483647))
        : Math.trunc(input.seed);

    if (!parameters || parameters.length === 0) {
        return [
            input.prompt,
            input.negative,
            resolvedSeed,
            randomize,
            input.width,
            input.height,
            input.guidance,
            input.steps,
        ];
    }

    return parameters.map((param) => {
        const key = `${param.name} ${param.label}`.toLowerCase();
        if (key.includes('negative')) return input.negative;
        if (key.includes('prompt')) return input.prompt;
        if (key.includes('randomize')) return randomize;
        if (key.includes('seed')) return resolvedSeed;
        if (key.includes('width')) return input.width;
        if (key.includes('height')) return input.height;
        if (key.includes('guidance') || key.includes('cfg')) return input.guidance;
        if (key.includes('step')) return input.steps;
        return param.defaultValue ?? null;
    });
}

export interface MossTokenStatus {
    configured: boolean;
    source: string;
    keyringAvailable: boolean;
}

export interface MossProgressPayload {
    requestId: string;
    phase: string;
    message: string;
    attempt?: number | null;
    maxAttempts?: number | null;
    delaySeconds?: number | null;
    completed?: number | null;
    total?: number | null;
}

export interface MossGeneratedItemWire {
    base64: string;
    mimeType: string;
    seed: number;
}

export interface MossGenerateResponseWire {
    images: MossGeneratedItemWire[];
    elapsedSeconds: number;
    cancelled: boolean;
    reachedServer: boolean;
}

interface MossPersistedState {
    spaceBaseUrl: string;
    profiles: HfSpaceProfile[];
    selectedProfileId: string;
    mode: MossMode;
    steps: number;
    cfg: number;
    qualitySteps: number;
    qualityCfg: number;
    width: number;
    height: number;
    batch: number;
    seed: number;
    coldStartTimeoutSeconds: number;
    quotaBudgetSeconds: number;
    ledger: QuotaLedgerState;
    lastSuccessMs: number | null;
    // Transient fields below are cleared/refreshed at runtime (no token ever stored here)
    spaceStatus: MossSpaceStatus;
    statusDetail: string;
    progressMessage: string;
    tokenStatus: MossTokenStatus;
    isPinging: boolean;
    isInspecting: boolean;
}

export const useMossStore = defineStore('moss', {
    state: (): MossPersistedState => ({
        spaceBaseUrl: MOSS_DEFAULT_BASE_URL,
        profiles: [createDefaultMossProfile()],
        selectedProfileId: 'moss-default',
        mode: 'fast_6step',
        steps: 6,
        cfg: 1.0,
        qualitySteps: 35,
        qualityCfg: 3.0,
        width: 1536,
        height: 864,
        batch: 1,
        seed: -1,
        coldStartTimeoutSeconds: 180,
        quotaBudgetSeconds: 300,
        ledger: { windowStartMs: null, usedSeconds: 0 },
        lastSuccessMs: null,
        spaceStatus: 'sleeping',
        statusDetail: '',
        progressMessage: '',
        tokenStatus: { configured: false, source: 'none', keyringAvailable: false },
        isPinging: false,
        isInspecting: false,
    }),

    getters: {
        activeProfile(state): HfSpaceProfile {
            if (!state.profiles || state.profiles.length === 0) {
                return createDefaultMossProfile(state.spaceBaseUrl);
            }
            return (
                state.profiles.find((p) => p.id === state.selectedProfileId)
                || state.profiles[0]
            );
        },

        isGenericProfile(): boolean {
            return this.activeProfile.kind === 'gradio_generic';
        },

        reservationSeconds(state): number {
            if (this.activeProfile.kind === 'gradio_generic') {
                return Math.max(8, Math.round(state.steps * 0.8 + 8));
            }
            return computeReservationSeconds(state.mode, state.width, state.height, state.steps, state.batch);
        },

        reservationGuard(state) {
            if (this.activeProfile.kind === 'gradio_generic') {
                return {
                    blocked: false,
                    message: undefined,
                    estimatedSeconds: Math.max(8, Math.round(state.steps * 0.8 + 8)),
                };
            }
            return evaluateReservationGuard(state.mode, state.width, state.height, state.steps, state.batch);
        },

        activeLedger(state): QuotaLedgerState {
            return resetLedgerIfExpired(state.ledger);
        },

        ledgerRemainingSeconds(state): number {
            return getLedgerRemaining(state.ledger, state.quotaBudgetSeconds);
        },

        ledgerLowWarning(state): boolean {
            return isLedgerLow(state.ledger, state.quotaBudgetSeconds);
        },

        endpointHost(): string {
            const url = this.activeProfile.baseUrl || this.spaceBaseUrl;
            try {
                return new URL(url).host || 'hf.space';
            } catch {
                return 'hf.space';
            }
        },
    },

    actions: {
        ensureProfilesInitialized() {
            if (!Array.isArray(this.profiles) || this.profiles.length === 0) {
                this.profiles = [createDefaultMossProfile(this.spaceBaseUrl)];
                this.selectedProfileId = 'moss-default';
            }
            if (!this.profiles.some((p) => p.id === this.selectedProfileId)) {
                this.selectedProfileId = this.profiles[0].id;
            }
            this.spaceBaseUrl = this.activeProfile.baseUrl;
        },

        initRuntimeState() {
            this.ensureProfilesInitialized();
            this.ledger = resetLedgerIfExpired(this.ledger);
            if (this.lastSuccessMs && (Date.now() - this.lastSuccessMs) / 1000 < MOSS_SLEEP_SECONDS) {
                this.spaceStatus = 'ready';
            } else {
                this.spaceStatus = 'sleeping';
            }
            this.progressMessage = '';
            this.statusDetail = '';
            void this.refreshTokenStatus();
        },

        selectProfile(id: string) {
            this.ensureProfilesInitialized();
            const found = this.profiles.find((p) => p.id === id);
            if (!found) return;
            this.selectedProfileId = found.id;
            this.spaceBaseUrl = found.baseUrl;
            this.statusDetail = '';
            if (found.kind === 'gradio_generic') {
                // Allow wider step/cfg ranges for custom Flux/SDXL Spaces
                this.batch = 1;
            }
        },

        addSpaceProfile(profile: Omit<HfSpaceProfile, 'id'> & { id?: string }): HfSpaceProfile {
            this.ensureProfilesInitialized();
            const created: HfSpaceProfile = {
                id: profile.id || `space-${crypto.randomUUID().slice(0, 8)}`,
                name: profile.name.trim() || 'Custom HF Space',
                baseUrl: profile.baseUrl.trim().replace(/\/+$/, ''),
                kind: profile.kind,
                apiName: profile.apiName.trim().replace(/^\/+/, '') || 'generate',
                discoveredEndpoints: profile.discoveredEndpoints || [],
            };
            this.profiles.push(created);
            this.selectedProfileId = created.id;
            this.spaceBaseUrl = created.baseUrl;
            return created;
        },

        updateActiveProfile(patch: Partial<Omit<HfSpaceProfile, 'id'>>) {
            this.ensureProfilesInitialized();
            const target = this.profiles.find((p) => p.id === this.selectedProfileId);
            if (!target) return;
            if (patch.name !== undefined) target.name = patch.name.trim() || target.name;
            if (patch.baseUrl !== undefined) {
                const cleaned = patch.baseUrl.trim().replace(/\/+$/, '') || MOSS_DEFAULT_BASE_URL;
                target.baseUrl = cleaned;
                this.spaceBaseUrl = cleaned;
            }
            if (patch.kind !== undefined) target.kind = patch.kind;
            if (patch.apiName !== undefined) {
                target.apiName = patch.apiName.trim().replace(/^\/+/, '') || 'generate';
            }
            if (patch.discoveredEndpoints !== undefined) {
                target.discoveredEndpoints = patch.discoveredEndpoints;
            }
        },

        deleteSpaceProfile(id: string) {
            this.ensureProfilesInitialized();
            if (this.profiles.length <= 1) return;
            this.profiles = this.profiles.filter((p) => p.id !== id);
            if (!this.profiles.some((p) => p.id === this.selectedProfileId)) {
                this.selectedProfileId = this.profiles[0].id;
            }
            this.spaceBaseUrl = this.activeProfile.baseUrl;
        },

        setMode(nextMode: MossMode) {
            const next = applyModeCoupling(
                {
                    mode: this.mode,
                    steps: this.steps,
                    cfg: this.cfg,
                    qualitySteps: this.qualitySteps,
                    qualityCfg: this.qualityCfg,
                },
                nextMode
            );
            this.mode = next.mode;
            this.steps = next.steps;
            this.cfg = next.cfg;
            this.qualitySteps = next.qualitySteps;
            this.qualityCfg = next.qualityCfg;
        },

        setSteps(steps: number) {
            if (this.isGenericProfile) {
                const val = Number.isFinite(steps) ? Math.round(steps) : 20;
                this.steps = Math.min(80, Math.max(1, val));
                return;
            }
            const clamped = clampStepsForMode(this.mode, steps);
            this.steps = clamped;
            if (this.mode === 'quality_cfg') {
                this.qualitySteps = clamped;
            }
        },

        setCfg(cfg: number) {
            if (this.isGenericProfile) {
                const val = Number.isFinite(cfg) ? Number(cfg.toFixed(1)) : 3.5;
                this.cfg = Math.min(20, Math.max(0, val));
                return;
            }
            const clamped = clampCfgForMode(this.mode, cfg);
            this.cfg = clamped;
            if (this.mode === 'quality_cfg') {
                this.qualityCfg = clamped;
            }
        },

        setDimensions(width: number, height: number) {
            this.width = snapMossDim(width);
            this.height = snapMossDim(height);
        },

        setBatch(batch: number) {
            if (this.isGenericProfile) {
                this.batch = 1;
                return;
            }
            const val = Number.isFinite(batch) ? Math.round(batch) : 1;
            this.batch = Math.min(4, Math.max(1, val));
        },

        setSeed(seed: number | null | undefined) {
            this.seed = normalizeMossSeed(seed);
        },

        setSpaceBaseUrl(url: string) {
            this.ensureProfilesInitialized();
            const cleaned = url.trim().replace(/\/+$/, '') || MOSS_DEFAULT_BASE_URL;
            this.spaceBaseUrl = cleaned;
            const target = this.profiles.find((p) => p.id === this.selectedProfileId);
            if (target) {
                target.baseUrl = cleaned;
            }
        },

        getPreFlightBlockReason(prompt: string): string | null {
            if (!isTauri()) {
                return 'HF Spaces requires the Tauri desktop app (to keep your token secure and stream Gradio SSE).';
            }
            if (!this.tokenStatus.configured) {
                return 'Hugging Face token is not configured. Open HF Spaces Settings to add it.';
            }
            if (!prompt.trim()) {
                return 'Prompt cannot be empty.';
            }
            const guard = this.reservationGuard;
            if (guard.blocked && guard.message) {
                return guard.message;
            }
            const est = guard.estimatedSeconds;
            if (!ledgerAdmits(this.ledger, this.quotaBudgetSeconds, est)) {
                const active = this.activeLedger;
                const rem = this.ledgerRemainingSeconds;
                return `${active.usedSeconds} / ${this.quotaBudgetSeconds} s used (client estimate). Generate needs ${est} s and the window has ${rem} s left.`;
            }
            return null;
        },

        async refreshTokenStatus(): Promise<MossTokenStatus> {
            if (!isTauri()) {
                this.tokenStatus = { configured: false, source: 'none', keyringAvailable: false };
                return this.tokenStatus;
            }
            try {
                const res = await invoke<MossTokenStatus>('moss_token_status');
                this.tokenStatus = res;
                return res;
            } catch {
                return this.tokenStatus;
            }
        },

        async saveToken(rawToken: string): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('moss_set_token', { token: rawToken });
            this.tokenStatus = res;
            return res;
        },

        async clearToken(): Promise<MossTokenStatus> {
            const res = await invoke<MossTokenStatus>('moss_clear_token');
            this.tokenStatus = res;
            return res;
        },

        resetLedger() {
            this.ledger = { windowStartMs: null, usedSeconds: 0 };
        },

        async pingSpace(): Promise<{ ok: boolean; detail: string }> {
            if (!isTauri()) {
                return { ok: false, detail: 'Desktop runtime required.' };
            }
            this.isPinging = true;
            const targetUrl = this.activeProfile.baseUrl || this.spaceBaseUrl;
            try {
                const res = await invoke<{ ok: boolean; status: number; detail: string }>('moss_ping', {
                    baseUrl: targetUrl,
                });
                this.spaceStatus = 'ready';
                this.statusDetail = res.detail;
                return { ok: res.ok, detail: res.detail };
            } catch (e) {
                const parsed = parseMossErrorWire(e);
                if (parsed.kind === 'NETWORK') {
                    this.spaceStatus = 'offline';
                }
                this.statusDetail = parsed.message;
                return { ok: false, detail: parsed.message };
            } finally {
                this.isPinging = false;
            }
        },

        async inspectSpaceApi(baseUrlOverride?: string): Promise<GradioEndpointInfo[]> {
            if (!isTauri()) {
                throw new Error('Desktop runtime required.');
            }
            this.isInspecting = true;
            const targetUrl = (baseUrlOverride || this.activeProfile.baseUrl || this.spaceBaseUrl).trim();
            try {
                const res = await invoke<MossSpaceInspectResponseWire>('moss_inspect_space', {
                    baseUrl: targetUrl,
                });
                const endpoints = res.endpoints || [];
                const target = this.profiles.find((p) => p.id === this.selectedProfileId);
                if (target) {
                    target.discoveredEndpoints = endpoints;
                    if (
                        target.kind === 'gradio_generic'
                        && endpoints.length > 0
                        && !endpoints.some((ep) => ep.apiName.replace(/^\/+/, '') === target.apiName)
                    ) {
                        target.apiName = endpoints[0].apiName.replace(/^\/+/, '') || 'generate';
                    }
                }
                this.statusDetail = endpoints.length
                    ? `Discovered ${endpoints.length} Gradio endpoint(s).`
                    : 'No named endpoints found in /gradio_api/info.';
                return endpoints;
            } catch (e) {
                const parsed = parseMossErrorWire(e);
                this.statusDetail = parsed.message;
                throw new Error(parsed.message);
            } finally {
                this.isInspecting = false;
            }
        },

        async cancelGeneration(): Promise<boolean> {
            if (!isTauri()) return false;
            try {
                this.progressMessage = 'Cancelling...';
                return await invoke<boolean>('moss_cancel');
            } catch {
                return false;
            }
        },

        async runGeneration(params: {
            requestId: string;
            prompt: string;
            negative: string;
            mode: MossMode;
            width: number;
            height: number;
            steps: number;
            guidance: number;
            seed: number;
            batch: number;
        }): Promise<MossGenerateResponseWire> {
            if (!isTauri()) {
                throw new Error('HF Spaces requires the desktop app.');
            }
            this.ensureProfilesInitialized();
            const profile = this.activeProfile;
            const prevStatus = this.spaceStatus;
            this.spaceStatus = 'busy';
            this.progressMessage = `Submitting to ${profile.name}...`;
            this.statusDetail = '';

            let apiPath: string | undefined;
            let dataOverride: unknown[] | undefined;

            if (profile.kind === 'gradio_generic') {
                const cleanName = profile.apiName.trim().replace(/^\/+/, '') || 'generate';
                apiPath = `gradio_api/call/${cleanName}`;
                const matchedEp = profile.discoveredEndpoints?.find(
                    (ep) => ep.apiName.replace(/^\/+/, '') === cleanName
                );
                dataOverride = mapGenericGradioArgs(matchedEp?.parameters, {
                    prompt: params.prompt,
                    negative: params.negative,
                    seed: params.seed,
                    width: params.width,
                    height: params.height,
                    guidance: params.guidance,
                    steps: params.steps,
                });
            }

            let unlisten: UnlistenFn | null = null;
            try {
                unlisten = await listen<MossProgressPayload>('moss-progress', (ev) => {
                    if (ev.payload.requestId !== params.requestId) return;
                    this.progressMessage = ev.payload.message;
                    if (ev.payload.phase === 'waking') {
                        this.spaceStatus = 'waking';
                    } else if (ev.payload.phase === 'generating' || ev.payload.phase === 'downloading') {
                        this.spaceStatus = 'busy';
                    }
                });

                const res = await invoke<MossGenerateResponseWire>('moss_generate', {
                    request: {
                        requestId: params.requestId,
                        baseUrl: profile.baseUrl || this.spaceBaseUrl,
                        apiPath,
                        dataOverride,
                        prompt: params.prompt,
                        negative: params.negative,
                        mode: params.mode,
                        width: params.width,
                        height: params.height,
                        steps: params.steps,
                        guidance: params.guidance,
                        seed: params.seed,
                        batch: profile.kind === 'gradio_generic' ? 1 : params.batch,
                        coldStartTimeoutSeconds: this.coldStartTimeoutSeconds,
                    },
                });

                if (res.reachedServer) {
                    this.ledger = chargeLedger(this.ledger, res.elapsedSeconds);
                }
                if (res.cancelled) {
                    this.spaceStatus = prevStatus;
                    this.progressMessage = `Cancelled at ${res.elapsedSeconds}s.`;
                } else {
                    this.spaceStatus = 'ready';
                    this.lastSuccessMs = Date.now();
                    this.progressMessage = '';
                }
                return res;
            } catch (e) {
                const parsed = parseMossErrorWire(e);
                this.statusDetail = parsed.message;
                this.progressMessage = '';
                if (parsed.kind === 'NETWORK') {
                    this.spaceStatus = 'offline';
                } else {
                    this.spaceStatus = prevStatus;
                }
                throw new Error(parsed.message);
            } finally {
                if (unlisten) {
                    unlisten();
                }
            }
        },
    },
});
