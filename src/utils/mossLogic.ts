import type { MossMode } from './generationSnapshot';

export const MOSS_DEFAULT_BASE_URL = 'https://zephyr0-moss-image-heretic-zerogpu.hf.space';
export const MOSS_MODEL_ID = 'moss-image-sft';
export const MOSS_MODEL_NAME = 'MOSS-Image-SFT (HF Space)';
export const MOSS_CANONICAL_MODEL = 'OpenMOSS-Team/MOSS-Image-SFT';

export const MOSS_MIN_DIM = 256;
export const MOSS_MAX_DIM = 2048;
export const MOSS_DIM_GRID = 16;
export const MOSS_SEED_MAX = 2_147_483_647;
export const MOSS_RESERVATION_CEILING = 90;
export const MOSS_LEDGER_WINDOW_SECONDS = 24 * 60 * 60;
export const MOSS_LOW_WATER_SECONDS = 90;
export const MOSS_SLEEP_SECONDS = 48 * 60 * 60;

export interface MossDimensionPreset {
    label: string;
    width: number;
    height: number;
}

export const MOSS_DIMENSION_PRESETS: MossDimensionPreset[] = [
    { label: 'Landscape', width: 1536, height: 864 },
    { label: 'Square', width: 1536, height: 1536 },
    { label: 'Small', width: 1024, height: 1024 },
    { label: 'Portrait', width: 864, height: 1536 },
];

export interface MossParamState {
    mode: MossMode;
    steps: number;
    cfg: number;
    qualitySteps: number;
    qualityCfg: number;
}

export interface ReservationBlock {
    blocked: boolean;
    estimatedSeconds: number;
    fixKind?: 'steps' | 'batch';
    maxSafeValue?: number;
    message?: string;
}

export interface QuotaLedgerState {
    windowStartMs: number | null;
    usedSeconds: number;
}

export function snapMossDim(value: number): number {
    const safe = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 1024;
    const snapped = Math.floor((safe + MOSS_DIM_GRID / 2) / MOSS_DIM_GRID) * MOSS_DIM_GRID;
    return Math.min(MOSS_MAX_DIM, Math.max(MOSS_MIN_DIM, snapped));
}

export function normalizeMossSeed(value: number | null | undefined): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return -1;
    }
    return Math.min(MOSS_SEED_MAX, Math.floor(value));
}

export function getStepsRange(mode: MossMode): { min: number; max: number; locked: boolean } {
    switch (mode) {
        case 'draft_3step':
            return { min: 3, max: 3, locked: true };
        case 'fast_6step':
            return { min: 4, max: 8, locked: false };
        case 'quality_cfg':
            return { min: 1, max: 100, locked: false };
    }
}

export function isGuidanceLocked(mode: MossMode): boolean {
    return mode !== 'quality_cfg';
}

export function clampStepsForMode(mode: MossMode, steps: number): number {
    const range = getStepsRange(mode);
    const val = Number.isFinite(steps) ? Math.round(steps) : range.min;
    return Math.min(range.max, Math.max(range.min, val));
}

export function clampCfgForMode(mode: MossMode, cfg: number): number {
    if (isGuidanceLocked(mode)) return 1.0;
    const val = Number.isFinite(cfg) ? cfg : 3.0;
    return Math.round(Math.min(15.0, Math.max(1.0, val)) * 10) / 10;
}

export function applyModeCoupling(state: MossParamState, nextMode: MossMode): MossParamState {
    const prevWasQuality = state.mode === 'quality_cfg';
    const qualitySteps = prevWasQuality ? clampStepsForMode('quality_cfg', state.steps) : state.qualitySteps;
    const qualityCfg = prevWasQuality ? clampCfgForMode('quality_cfg', state.cfg) : state.qualityCfg;

    if (nextMode === 'draft_3step') {
        return { mode: nextMode, steps: 3, cfg: 1.0, qualitySteps, qualityCfg };
    }
    if (nextMode === 'fast_6step') {
        const clamped = state.mode === 'fast_6step' ? clampStepsForMode('fast_6step', state.steps) : 6;
        return { mode: nextMode, steps: clamped, cfg: 1.0, qualitySteps, qualityCfg };
    }
    return {
        mode: 'quality_cfg',
        steps: clampStepsForMode('quality_cfg', qualitySteps || 35),
        cfg: clampCfgForMode('quality_cfg', qualityCfg || 3.0),
        qualitySteps: clampStepsForMode('quality_cfg', qualitySteps || 35),
        qualityCfg: clampCfgForMode('quality_cfg', qualityCfg || 3.0),
    };
}

function rawReservation(mode: MossMode, width: number, height: number, steps: number, batch: number): number {
    const areaMib = (width * height) / (1024 * 1024);
    const coeff = mode === 'quality_cfg' ? 0.45 : 0.25;
    const base = mode === 'quality_cfg' ? 10.0 : 8.0;
    return base + steps * coeff * areaMib * batch;
}

export function computeReservationSeconds(
    mode: MossMode,
    width: number,
    height: number,
    steps: number,
    batch: number
): number {
    return Math.floor(rawReservation(mode, width, height, steps, batch));
}

export function evaluateReservationGuard(
    mode: MossMode,
    width: number,
    height: number,
    steps: number,
    batch: number
): ReservationBlock {
    const estimatedSeconds = computeReservationSeconds(mode, width, height, steps, batch);
    if (mode !== 'quality_cfg' || estimatedSeconds <= MOSS_RESERVATION_CEILING) {
        return { blocked: false, estimatedSeconds };
    }

    let maxSafeSteps = 0;
    for (let s = 1; s <= steps; s++) {
        if (rawReservation(mode, width, height, s, batch) < 91.0) {
            maxSafeSteps = s;
        }
    }

    let maxSafeBatch = 0;
    for (let b = 1; b <= batch; b++) {
        if (rawReservation(mode, width, height, steps, b) < 91.0) {
            maxSafeBatch = b;
        }
    }

    if (maxSafeBatch >= 1 && maxSafeBatch < batch && (batch - maxSafeBatch) < (steps - maxSafeSteps)) {
        return {
            blocked: true,
            estimatedSeconds,
            fixKind: 'batch',
            maxSafeValue: maxSafeBatch,
            message: `Estimated ${estimatedSeconds}s exceeds the ${MOSS_RESERVATION_CEILING}s ZeroGPU reservation limit for this Space. Maximum safe batch at these steps: ${maxSafeBatch}.`,
        };
    }

    return {
        blocked: true,
        estimatedSeconds,
        fixKind: 'steps',
        maxSafeValue: Math.max(1, maxSafeSteps),
        message: `Estimated ${estimatedSeconds}s exceeds the ${MOSS_RESERVATION_CEILING}s ZeroGPU reservation limit for this Space. Maximum safe steps at this size and batch: ${Math.max(1, maxSafeSteps)}.`,
    };
}

export function resetLedgerIfExpired(ledger: QuotaLedgerState, nowMs: number = Date.now()): QuotaLedgerState {
    if (ledger.windowStartMs === null) {
        return { windowStartMs: null, usedSeconds: 0 };
    }
    const elapsedSec = (nowMs - ledger.windowStartMs) / 1000;
    if (elapsedSec >= MOSS_LEDGER_WINDOW_SECONDS) {
        return { windowStartMs: null, usedSeconds: 0 };
    }
    return { ...ledger };
}

export function getLedgerRemaining(
    ledger: QuotaLedgerState,
    budgetSeconds: number,
    nowMs: number = Date.now()
): number {
    const active = resetLedgerIfExpired(ledger, nowMs);
    return Math.max(0, budgetSeconds - active.usedSeconds);
}

export function ledgerAdmits(
    ledger: QuotaLedgerState,
    budgetSeconds: number,
    reservationSeconds: number,
    nowMs: number = Date.now()
): boolean {
    const active = resetLedgerIfExpired(ledger, nowMs);
    return active.usedSeconds + reservationSeconds <= budgetSeconds;
}

export function chargeLedger(
    ledger: QuotaLedgerState,
    seconds: number,
    nowMs: number = Date.now()
): QuotaLedgerState {
    const active = resetLedgerIfExpired(ledger, nowMs);
    const delta = Math.max(0, Math.round(seconds));
    return {
        windowStartMs: active.windowStartMs ?? nowMs,
        usedSeconds: active.usedSeconds + delta,
    };
}

export function isLedgerLow(
    ledger: QuotaLedgerState,
    budgetSeconds: number,
    nowMs: number = Date.now()
): boolean {
    return getLedgerRemaining(ledger, budgetSeconds, nowMs) < MOSS_LOW_WATER_SECONDS;
}

export function parseMossErrorWire(raw: unknown): { kind: string; message: string } {
    const text = raw instanceof Error ? raw.message : String(raw || 'Unknown error');
    const match = text.match(/^\[([A-Z_]+)\]\s*(.*)$/s);
    if (!match) {
        return { kind: 'UNKNOWN', message: text };
    }
    return { kind: match[1], message: match[2] || text };
}
