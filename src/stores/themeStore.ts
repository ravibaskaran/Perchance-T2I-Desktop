import { defineStore } from 'pinia';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

let mediaListenerInitialized = false;

export function getSystemPrefersDark(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return true;
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function applyThemeToDom(resolved: ResolvedTheme): void {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.classList.toggle('p-dark', resolved === 'dark');
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
}

export const useThemeStore = defineStore('theme', {
    state: () => ({
        preference: 'system' as ThemePreference,
        systemPrefersDark: getSystemPrefersDark(),
    }),

    getters: {
        resolvedTheme(state): ResolvedTheme {
            if (state.preference === 'light') return 'light';
            if (state.preference === 'dark') return 'dark';
            return state.systemPrefersDark ? 'dark' : 'light';
        },
    },

    actions: {
        initThemeListener(): void {
            this.systemPrefersDark = getSystemPrefersDark();
            applyThemeToDom(this.resolvedTheme);

            if (mediaListenerInitialized || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
                return;
            }
            mediaListenerInitialized = true;
            const mq = window.matchMedia('(prefers-color-scheme: dark)');
            const onChange = (e: MediaQueryListEvent) => {
                this.systemPrefersDark = e.matches;
                applyThemeToDom(this.resolvedTheme);
            };
            if (typeof mq.addEventListener === 'function') {
                mq.addEventListener('change', onChange);
            }
        },

        setPreference(pref: ThemePreference): void {
            this.preference = pref;
            applyThemeToDom(this.resolvedTheme);
        },
    },
});
