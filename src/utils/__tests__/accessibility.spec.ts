import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import App from '../../App.vue';
import { useScratchpadStore } from '../../stores/scratchpadStore';
import { useNavigationStore } from '../../stores/navigationStore';

declare const process: { cwd(): string };

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: async () => () => {},
}));

vi.mock('primevue/useconfirm', () => ({
    useConfirm: () => ({ require: vi.fn() }),
}));

vi.mock('primevue/usetoast', () => ({
    useToast: () => ({ add: vi.fn() }),
}));

const projectRoot = process.cwd();
const controlPanelSource = readFileSync(`${projectRoot}/src/components/ControlPanel.vue`, 'utf8');
const globalStyles = readFileSync(`${projectRoot}/src/style.css`, 'utf8');
const appSource = readFileSync(`${projectRoot}/src/App.vue`, 'utf8');
const scratchpadWorkspaceSource = readFileSync(`${projectRoot}/src/components/ScratchpadWorkspace.vue`, 'utf8');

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

    it('keeps small subtle text and danger text at WCAG AA contrast on every surface in both themes', () => {
        const themes = [
            [':root', 'light'],
            ['html.p-dark', 'dark'],
        ] as const;
        const surfaces = ['--app-bg', '--app-panel', '--app-card'];

        for (const [selector, theme] of themes) {
            for (const token of ['--app-text-subtle', '--app-danger']) {
                const foreground = cssToken(selector, token);
                expect(foreground, `${theme} ${token}`).not.toBe('');
                for (const surface of surfaces) {
                    const background = cssToken(selector, surface);
                    expect(background, `${theme} ${surface}`).not.toBe('');
                    expect(contrastRatio(foreground, background), `${theme} ${token} on ${surface}`)
                        .toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });
});

describe('Mounted shell accessibility', () => {
    let wrapper: VueWrapper | null = null;

    beforeEach(() => {
        const pinia = createPinia();
        createApp({}).use(pinia);
        setActivePinia(pinia);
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
            createObjectURL: vi.fn(() => 'blob:a11y-mock'),
            revokeObjectURL: vi.fn(),
        });
        wrapper = mount(App, {
            attachTo: document.body,
            global: {
                plugins: [PrimeVue],
                directives: { tooltip: Tooltip },
            },
        });
    });

    afterEach(() => {
        wrapper?.unmount();
        wrapper = null;
        document.body.innerHTML = '';
        vi.unstubAllGlobals();
    });

    it('gives every interactive control a focus-visible ring', () => {
        expect(globalStyles).toContain(':focus-visible');
        expect(globalStyles).toContain('outline: 2px solid var(--app-selected-border)');
        expect(appSource).toContain(':focus-visible');
    });

    it('moves keyboard focus onto each workspace navigation item', async () => {
        await flushPromises();
        for (const id of ['create', 'library', 'scratchpad', 'settings']) {
            const button = wrapper!.get(`[data-testid="workspace-${id}-btn"]`).element as HTMLElement;
            button.focus();
            expect(document.activeElement).toBe(button);
            expect(button.tabIndex).toBe(0);
        }
    });

    it('keeps the four workspace items in a logical tab order', async () => {
        await flushPromises();
        const nav = wrapper!.get('[data-testid="workspace-nav"]').element;
        const ids = Array.from(nav.querySelectorAll('button')).map((button) => button.getAttribute('data-testid'));
        expect(ids).toEqual([
            'workspace-create-btn',
            'workspace-library-btn',
            'workspace-scratchpad-btn',
            'workspace-settings-btn',
        ]);
    });

    it('announces workspace changes through an aria-live status region', async () => {
        await flushPromises();
        const status = wrapper!.get('[data-testid="workspace-status"]');
        expect(status.attributes('aria-live')).toBe('polite');
        expect(status.attributes('role')).toBe('status');
        expect(status.text()).toContain('Workspace: Create');

        await wrapper!.get('[data-testid="workspace-library-btn"]').trigger('click');
        await flushPromises();
        expect(wrapper!.get('[data-testid="workspace-status"]').text()).toContain('Workspace: Library');
    });

    it('labels every workspace region and the settings section navigation', async () => {
        await flushPromises();
        const labels = wrapper!.findAll('.workspace').map((section) => section.attributes('aria-label'));
        expect(labels).toEqual([
            'Create workspace',
            'Library workspace',
            'Scratchpad workspace',
            'Settings workspace',
        ]);
        expect(wrapper!.get('[data-testid="settings-sections"]').attributes('aria-label')).toBe('Settings sections');
        expect(wrapper!.get('[data-testid="workspace-scratchpad"] [aria-label="Persistent scratchpad"]')
            .attributes('aria-label')).toBe('Persistent scratchpad');
    });

    it('announces the scratchpad state in the Create top bar with an Edit action', async () => {
        await flushPromises();
        const summary = wrapper!.get('[data-testid="scratchpad-summary"]');
        expect(summary.attributes('role')).toBe('group');
        expect(summary.attributes('aria-label')).toBe('Scratchpad status');
        expect(summary.get('.summary-label').attributes('aria-live')).toBe('polite');
        expect(summary.get('.summary-label').text()).toBe('Scratchpad off (Off)');

        useScratchpadStore().positiveText = 'golden hour';
        await flushPromises();
        expect(summary.get('.summary-label').text()).toBe('Scratchpad on (Pos)');

        const edit = wrapper!.get('[data-testid="scratchpad-edit-btn"]');
        expect(edit.element.tagName).toBe('BUTTON');
        expect((edit.element as HTMLButtonElement).tabIndex).toBe(0);
        await edit.trigger('click');
        await flushPromises();
        expect(useNavigationStore().workspace).toBe('scratchpad');
    });

    it('exposes the saved-prompt toggle with expanded state and a visible focus ring', async () => {
        await flushPromises();
        const toggle = wrapper!.get('[data-testid="saved-prompt-toggle"]');
        expect(toggle.element.tagName).toBe('BUTTON');
        expect(toggle.attributes('aria-expanded')).toBe('false');
        expect(toggle.attributes('aria-controls')).toBe('saved-prompt-dock');
        expect(appSource).toContain('.topbar-btn:focus-visible');

        await toggle.trigger('click');
        await flushPromises();
        expect(toggle.attributes('aria-expanded')).toBe('true');
        expect(wrapper!.get('#saved-prompt-dock').isVisible()).toBe(true);
    });

    it('associates the Image provider label with the provider combobox', async () => {
        await flushPromises();
        const label = wrapper!.get('label[for="image-provider"]');
        expect(label.text()).toBe('Image provider');

        const block = wrapper!.get('[data-testid="provider-switcher"]').element.closest('.provider-block');
        expect(block).not.toBeNull();
        const combo = block!.querySelector('#image-provider') as HTMLElement | null;
        expect(combo).not.toBeNull();
        expect(combo!.getAttribute('role')).toBe('combobox');

        // The old "Image model" caption described the wrong control and is gone.
        expect(block!.querySelector('span.field-label')).toBeNull();
    });

    it('collapses negative, style and advanced controls while keeping their ids mounted', async () => {
        await flushPromises();
        const create = wrapper!.get('[data-testid="workspace-create"]');
        const disclosures = create.findAll('details');
        const summaryTexts = disclosures.map((details) => details.get('summary').text());
        expect(summaryTexts).toContain('Negative prompt');
        expect(summaryTexts).toContain('Style');
        expect(summaryTexts).toContain('Advanced settings');

        // Closed by default keeps the Create column short; native details keeps them in the DOM.
        for (const details of disclosures) {
            expect((details.element as HTMLDetailsElement).open).toBe(false);
        }

        for (const id of ['negative-prompt-input', 'expand-negative-prompt-btn', 'advanced-settings']) {
            expect(create.find(`[data-testid="${id}"]`).exists(), id).toBe(true);
        }
        expect(create.find('button.style-trigger-btn').exists()).toBe(true);

        const advancedSummary = create.findAll('summary')
            .find((summary) => summary.text().includes('Advanced settings'))!;
        advancedSummary.element.focus();
        expect(document.activeElement).toBe(advancedSummary.element);
    });

    it('ships a reduced-motion media query', () => {
        expect(globalStyles).toContain('@media (prefers-reduced-motion: reduce)');
        expect(scratchpadWorkspaceSource).toContain('prefers-reduced-motion');
    });
});
