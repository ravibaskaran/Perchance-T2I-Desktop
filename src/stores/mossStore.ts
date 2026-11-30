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
}

export const useMossStore = defineStore('moss', {
    state: (): MossPersistedState => ({
        spaceBaseUrl: MOSS_DEFAULT_BASE_URL,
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
    }),

    getters: {
        reservationSeconds(state): number {
            return computeReservationSeconds(state.mode, state.width, state.height, state.steps, state.batch);
        },

        reservationGuard(state) {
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

        endpointHost(state): string {
            try {
                return new URL(state.spaceBaseUrl).host || 'hf.space';
            } catch {
                return 'hf.space';
            }
        },
    },

    actions: {
        initRuntimeState() {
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
            const clamped = clampStepsForMode(this.mode, steps);
            this.steps = clamped;
            if (this.mode === 'quality_cfg') {
                this.qualitySteps = clamped;
            }
        },

        setCfg(cfg: number) {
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
            const val = Number.isFinite(batch) ? Math.round(batch) : 1;
            this.batch = Math.min(4, Math.max(1, val));
        },

        setSeed(seed: number | null | undefined) {
            this.seed = normalizeMossSeed(seed);
        },

        setSpaceBaseUrl(url: string) {
            this.spaceBaseUrl = url.trim().replace(/\/+$/, '') || MOSS_DEFAULT_BASE_URL;
        },

        getPreFlightBlockReason(prompt: string): string | null {
            if (!isTauri()) {
                return 'HF MOSS Space requires the Tauri desktop app (to keep your token secure and stream Gradio SSE).';
            }
            if (!this.tokenStatus.configured) {
                return 'Hugging Face token is not configured. Open HF MOSS Settings to add it.';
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
            try {
                const res = await invoke<{ ok: boolean; status: number; detail: string }>('moss_ping', {
                    baseUrl: this.spaceBaseUrl,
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
                throw new Error('HF MOSS Space requires the desktop app.');
            }

            const prevStatus = this.spaceStatus;
            this.spaceStatus = 'busy';
            this.progressMessage = 'Submitting to HF MOSS Space...';
            this.statusDetail = '';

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
                        baseUrl: this.spaceBaseUrl,
                        prompt: params.prompt,
                        negative: params.negative,
                        mode: params.mode,
                        width: params.width,
                        height: params.height,
                        steps: params.steps,
                        guidance: params.guidance,
                        seed: params.seed,
                        batch: params.batch,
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
