import { defineStore } from 'pinia';

export type ScratchpadPlacement = 'prepend' | 'append';

/** Freeform staging context merged into the user's prompt drafts at generation time. */
export interface ScratchpadContextInput {
    positiveText?: string;
    negativeText?: string;
    positiveEnabled?: boolean;
    negativeEnabled?: boolean;
    placement?: ScratchpadPlacement;
}

/** Scratchpad provenance recorded on snapshots and PNG metadata. */
export interface ScratchpadRequestedFields {
    scratchpadPositive?: string;
    scratchpadNegative?: string;
    scratchpadPlacement?: ScratchpadPlacement;
}

const stripTrailingComma = (value: string): string => value.replace(/[\s,]+$/, '');

/**
 * Flatten a freeform scratchpad box into one prompt segment: newlines become
 * ", ", runs of spaces collapse and empty comma slots (",,") are removed.
 */
export function normalizeScratchpadSegment(raw: string): string {
    if (!raw) return '';
    const flattened = raw
        .replace(/\r\n?|\n/g, ', ')
        .replace(/\s+/g, ' ')
        .replace(/(?:\s*,\s*)+/g, ', ')
        .replace(/^[\s,]+/, '')
        .trim();
    return stripTrailingComma(flattened);
}

export function mergePromptSegment(
    draft: string,
    scratchpad: string,
    enabled: boolean,
    placement: ScratchpadPlacement = 'append'
): string {
    const primary = stripTrailingComma((draft || '').trim());
    const context = enabled ? normalizeScratchpadSegment(scratchpad) : '';
    if (!context) return primary;
    if (!primary) return context;
    return placement === 'prepend' ? `${context}, ${primary}` : `${primary}, ${context}`;
}

/**
 * Provenance fields for GenerationSnapshot.requested / PromptGroupConfig.
 * placement is only meaningful when there is positive scratchpad text.
 */
export function scratchpadRequestedFields(
    input: ScratchpadContextInput | null | undefined
): ScratchpadRequestedFields {
    const positive = (input?.positiveText ?? '').trim();
    return {
        scratchpadPositive: positive || undefined,
        scratchpadNegative: (input?.negativeText ?? '').trim() || undefined,
        scratchpadPlacement: positive ? input?.placement ?? 'append' : undefined,
    };
}

export const useScratchpadStore = defineStore('scratchpad', {
    state: () => ({
        positiveText: '',
        negativeText: '',
        positiveEnabled: true,
        negativeEnabled: true,
        placement: 'append' as ScratchpadPlacement,
        isOpen: false,
    }),
    getters: {
        activePositiveText: (state): string => (state.positiveEnabled ? state.positiveText.trim() : ''),
        activeNegativeText: (state): string => (state.negativeEnabled ? state.negativeText.trim() : ''),
        hasActivePositive: (state): boolean => state.positiveEnabled && state.positiveText.trim().length > 0,
        hasActiveNegative: (state): boolean => state.negativeEnabled && state.negativeText.trim().length > 0,
        hasAnyActive: (state): boolean =>
            (state.positiveEnabled && state.positiveText.trim().length > 0) ||
            (state.negativeEnabled && state.negativeText.trim().length > 0),
        /** Badge token for the header pill: "Pos+Neg" | "Pos" | "Neg" | "Off". */
        activeSummaryLabel: (state): string => {
            const pos = state.positiveEnabled && state.positiveText.trim().length > 0;
            const neg = state.negativeEnabled && state.negativeText.trim().length > 0;
            if (pos && neg) return 'Pos+Neg';
            if (pos) return 'Pos';
            if (neg) return 'Neg';
            return 'Off';
        },
    },
    actions: {
        toggleOpen() {
            this.isOpen = !this.isOpen;
        },

        setOpen(val: boolean) {
            this.isOpen = val;
        },

        clearPositive() {
            this.positiveText = '';
        },

        clearNegative() {
            this.negativeText = '';
        },

        clearAll() {
            this.positiveText = '';
            this.negativeText = '';
        },

        applyToPrompts(prompt: string, negative: string): { prompt: string; negative: string } {
            return {
                prompt: mergePromptSegment(prompt, this.positiveText, this.positiveEnabled, this.placement),
                // Negative context always appends so the user's negative draft keeps its weight ordering.
                negative: mergePromptSegment(negative, this.negativeText, this.negativeEnabled, 'append'),
            };
        },

        getEffectivePrompt(draftPrompt: string): string {
            return mergePromptSegment(draftPrompt, this.positiveText, this.positiveEnabled, this.placement);
        },
    },
});
