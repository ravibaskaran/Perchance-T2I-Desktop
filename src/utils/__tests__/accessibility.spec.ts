import { describe, expect, it } from 'vitest';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';

declare const process: { cwd(): string };

const projectRoot = process.cwd();
const controlPanelSource = readFileSync(`${projectRoot}/src/components/ControlPanel.vue`, 'utf8');
const globalStyles = readFileSync(`${projectRoot}/src/style.css`, 'utf8');

function controlMarkup(testId: string): string {
    const escapedId = testId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const markup = controlPanelSource.match(
        new RegExp(`<Button\\b(?=[^>]*data-testid="${escapedId}")[^>]*\\/>`, 's'),
    );
    return markup?.[0] ?? '';
}

function cssToken(selector: string, token: string): string {
    const selectorStart = globalStyles.indexOf(selector);
    const ruleStart = globalStyles.indexOf('{', selectorStart);
    const ruleEnd = globalStyles.indexOf('}', ruleStart);
    const declarations = ruleStart >= 0 && ruleEnd >= 0 ? globalStyles.slice(ruleStart + 1, ruleEnd) : '';
    const value = declarations.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})`));
    return value?.[1] ?? '';
}

function luminance(hex: string): number {
    const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
    const [red, green, blue] = channels.map((channel) => (
        channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    ));

    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(foreground: string, background: string): number {
    const foregroundLuminance = luminance(foreground);
    const backgroundLuminance = luminance(background);
    return (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
        / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
}

describe('UI accessibility regressions', () => {
    it.each([
        ['open-provider-settings', 'Manage providers and models'],
        ['expand-prompt-btn', 'Expand prompt'],
        ['clear-prompt-btn', 'Clear prompt'],
        ['expand-negative-prompt-btn', 'Expand negative prompt'],
        ['clear-negative-prompt-btn', 'Clear negative prompt'],
    ])('gives the %s control an accessible name', (testId, label) => {
        expect(controlMarkup(testId)).toContain(`aria-label="${label}"`);
    });

    it('keeps the active mode switch label at WCAG AA contrast in light and dark themes', () => {
        expect(globalStyles).toContain('--app-accent-fg');
        const pairs = [
            ['light', cssToken(':root', '--app-accent-fg'), cssToken(':root', '--app-accent')],
            ['dark', cssToken('html.p-dark', '--app-accent-fg'), cssToken('html.p-dark', '--app-accent')],
        ];

        for (const [theme, foreground, background] of pairs) {
            expect(foreground, `${theme} active foreground token`).not.toBe('');
            expect(background, `${theme} accent token`).not.toBe('');
            expect(contrastRatio(foreground, background), `${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
        }
    });
});
