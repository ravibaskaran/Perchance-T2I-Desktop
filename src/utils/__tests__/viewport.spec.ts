import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error Node typings are not part of the browser app tsconfig; Vitest runs this test in Node.
import { readFileSync } from 'node:fs';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import PrimeVue from 'primevue/config';
import Tooltip from 'primevue/tooltip';
import App from '../../App.vue';
import { localStoragePlugin } from '../persistencePlugin';
import { useGeneratorStore } from '../../stores/generatorStore';

declare const process: { cwd(): string };

const projectRoot = process.cwd();
const appSource = readFileSync(`${projectRoot}/src/App.vue`, 'utf8');
const globalStyles = readFileSync(`${projectRoot}/src/style.css`, 'utf8');
const settingsSource = readFileSync(`${projectRoot}/src/components/SettingsWorkspace.vue`, 'utf8');
const scratchpadSource = readFileSync(`${projectRoot}/src/components/ScratchpadWorkspace.vue`, 'utf8');

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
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

function ruleBody(source: string, selector: string): string {
    const start = source.indexOf(selector);
    if (start === -1) return '';
    const open = source.indexOf('{', start);
    const close = source.indexOf('}', open);
    return open >= 0 && close >= 0 ? source.slice(open + 1, close) : '';
}

function styleBlock(source: string): string {
    const start = source.indexOf('<style');
    return start === -1 ? '' : source.slice(start);
}

function setViewport(width: number, height: number) {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
    Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
    window.dispatchEvent(new Event('resize'));
}

function mountApp() {
    return mount(App, {
        global: {
            plugins: [PrimeVue],
            directives: { tooltip: Tooltip },
        },
    });
}

describe('Viewport containment and reachable controls', () => {
    beforeEach(() => {
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
        localStorage.clear();
        invokeMock.mockReset();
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
            createObjectURL: vi.fn(() => 'blob:viewport-mock'),
            revokeObjectURL: vi.fn(),
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each([
        [1280, 860],
        [1024, 720],
    ])('keeps the shell inside %ix%i with only inner panes scrolling', async (width, height) => {
        setViewport(width, height);
        const wrapper = mountApp();
        await flushPromises();

        expect(window.innerWidth).toBe(width);
        expect(window.innerHeight).toBe(height);
        expect(wrapper.find('.shell-root').exists()).toBe(true);
        expect(wrapper.findAll('.workspace')).toHaveLength(4);

        // jsdom performs no layout, so these two checks only prove no explicit oversized
        // element exists. They cannot prove native geometry; see the source checks below.
        expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(document.documentElement.clientHeight);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth);

        // Shell scroll is blocked at the source level because jsdom has no CSS layout.
        expect(ruleBody(globalStyles, 'html,')).toContain('overflow: hidden');
        expect(ruleBody(styleBlock(appSource), '.shell-root')).toContain('overflow: hidden');
        expect(ruleBody(styleBlock(appSource), '.workspace-host')).toContain('overflow: hidden');
        expect(ruleBody(styleBlock(appSource), '.workspace {')).toContain('overflow: hidden');

        // Inner panes are bounded scrollers rather than hidden overflow.
        expect(ruleBody(styleBlock(appSource), '.control-section')).toContain('overflow-y: auto');
        expect(ruleBody(styleBlock(appSource), '.left-sidebar')).toContain('min-height: 0');
        expect(ruleBody(globalStyles, '* {')).toContain('scrollbar-width: thin');
        expect(globalStyles).not.toContain('scrollbar-width: none');
        expect(ruleBody(styleBlock(settingsSource), '.settings-pane')).toContain('overflow-y: auto');
        expect(ruleBody(styleBlock(scratchpadSource), '.ws-scroll')).toContain('overflow-y: auto');
    });

    it('keeps Generate rendered and reachable inside the bounded control pane at 1024x720', async () => {
        setViewport(1024, 720);
        const wrapper = mountApp();
        await flushPromises();

        const createWorkspace = wrapper.get('[data-testid="workspace-create"]');
        const generate = createWorkspace.findAll('button').find((button) => button.text().includes('Generate'));
        expect(generate, 'Generate button should stay rendered').toBeTruthy();

        const controlPane = createWorkspace.get('.control-section');
        expect(controlPane.element.contains(generate!.element)).toBe(true);
        expect(controlPane.attributes('style') ?? '').not.toContain('display: none');
        // The pane scrolls so a long control column is reachable, not clipped by the shell.
        expect(ruleBody(styleBlock(appSource), '.control-section')).toContain('overflow-y: auto');
        expect(globalStyles).not.toContain('scrollbar-width: none');
    });

    it('collapses the empty prompt-list row instead of leaving a sidebar gap', async () => {
        setViewport(1024, 720);
        const wrapper = mountApp();
        await flushPromises();

        const sidebar = wrapper.get('.left-sidebar');
        expect(sidebar.classes()).toContain('prompt-list-hidden');
        expect(wrapper.get('.prompt-section').attributes('style')).toContain('display: none');

        // The second grid row is removed at source level; the sidebar still owns its scroll bounds.
        const sidebarHiddenRule = ruleBody(styleBlock(appSource), '.left-sidebar.prompt-list-hidden');
        expect(sidebarHiddenRule).toContain('grid-template-rows: minmax(0, 1fr)');
        expect(ruleBody(styleBlock(appSource), '.left-sidebar')).toContain('min-height: 0');
    });

    it('keeps a long prompt inside bounded panes instead of growing the shell', async () => {
        setViewport(1024, 720);
        const store = useGeneratorStore();
        const wrapper = mountApp();
        await flushPromises();

        store.config.prompt = `${'wide panoramic courtyard with detailed stonework and soft light '.repeat(12)}`.trim();
        await flushPromises();

        const input = wrapper.get('[data-testid="positive-prompt-input"]');
        expect(input.element.closest('.control-section')).toBeTruthy();
        expect(ruleBody(globalStyles, '.preview-area')).toContain('overflow: hidden');
        expect(ruleBody(styleBlock(settingsSource), '.settings-pane')).toContain('overflow-y: auto');
        expect(ruleBody(styleBlock(scratchpadSource), '.preview-box')).toContain('max-height');
    });

    it('keeps controls reachable when root text is enlarged (125% simulation)', async () => {
        setViewport(1024, 720);
        document.documentElement.style.fontSize = '125%';
        try {
            const wrapper = mountApp();
            await flushPromises();

            for (const id of ['create', 'library', 'scratchpad', 'settings']) {
                expect(wrapper.find(`[data-testid="workspace-${id}-btn"]`).exists()).toBe(true);
            }
            const generate = wrapper.get('[data-testid="workspace-create"]')
                .findAll('button')
                .find((button) => button.text().includes('Generate'));
            expect(generate).toBeTruthy();

            // rem sizing is what keeps the enlarged-text path honest; jsdom cannot measure it.
            expect(ruleBody(styleBlock(appSource), '.app-header')).toContain('2.75rem');
            expect(ruleBody(styleBlock(appSource), '.mode-btn,')).toContain('font-size: 0.75rem');
        } finally {
            document.documentElement.style.fontSize = '';
        }
    });
});
