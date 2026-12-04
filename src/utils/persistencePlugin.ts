import { PiniaPluginContext } from 'pinia';

/**
 * Custom Pinia plugin to persist store state to localStorage.
 * Replaces pinia-plugin-persistedstate.
 */
export function localStoragePlugin(context: PiniaPluginContext) {
    const { store } = context;

    // List of store IDs that should be persisted (tokens are NEVER stored here)
    const persistedStores = ['styles', 'generator', 'models', 'moss', 'pollinations', 'freellm', 'colabApi', 'theme', 'scratchpad'];

    if (!persistedStores.includes(store.$id)) {
        return;
    }

    // Transient runtime keys that must never survive app restarts.
    const transientKeysByStore: Record<string, string[]> = {
        generator: [
            'isGenerating',
            'lastGenerationError',
            'currentSessionId',
            'sampleFolderPath',
            'sampleFolderFiles',
            'sampleFeedMode',
            'sampleFolderLoading',
            'sampleFolderError',
        ],
        theme: ['systemPrefersDark'],
        models: [
            'colabExecutionMode',
            'colabEligibility',
            'colabHealth',
            'colabStatusDetail',
            'colabLogs',
            'colabManagedPorts',
            'colabStartingAll',
            'colabStartAllCancelled',
            'colabSwitchInFlight',
            'colabSwitchState',
            'colabSessionOwnership',
            'colabCacheState',
            'colabRegisteredCapabilities',
            'colabRepoPath',
            'colabSharedSession',
            'colabPreloadWeights',
            'civitaiTokenStatus',
        ],
        moss: ['spaceStatus', 'statusDetail', 'progressMessage', 'tokenStatus', 'isPinging', 'isInspecting'],
        colabApi: ['runtime', 'account', 'isStarting', 'isStopping', 'isGenerating', 'lastError', 'nowMs'],
        pollinations: ['tokenStatus', 'isRefreshingModels', 'lastError'],
        freellm: ['tokenStatus', 'isSyncing', 'lastError'],
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sanitizeState = (id: string, raw: Record<string, any>): Record<string, any> => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const copy: Record<string, any> = { ...raw };
        const excluded = transientKeysByStore[id];
        if (excluded) {
            for (const k of excluded) {
                delete copy[k];
            }
        }
        if (id === 'generator' && 'lastColabHandoff' in copy) {
            const handoff = copy.lastColabHandoff;
            if (handoff != null && (typeof handoff !== 'object' || !Array.isArray(handoff.fields))) {
                copy.lastColabHandoff = null;
            }
        }
        return copy;
    };

    // Load state from localStorage on initialization
    const savedState = localStorage.getItem(store.$id);
    if (savedState) {
        try {
            const parsed = JSON.parse(savedState);
            if (parsed && typeof parsed === 'object') {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                store.$patch(sanitizeState(store.$id, parsed as Record<string, any>));
            }
        } catch (error) {
            console.error(`Failed to load state for store ${store.$id}:`, error);
        }
    }

    // Subscribe to store changes and save immediately to localStorage
    store.$subscribe(
        (_mutation, state) => {
            try {
                // specifically for generator store, we might want to ensure we don't save excessive data
                // but the previous plugin saved everything, so we'll stick to that for now to maintain behavior
                localStorage.setItem(
                    store.$id,
                    JSON.stringify(sanitizeState(store.$id, state as Record<string, unknown>))
                );
            } catch (error) {
                console.error(`Failed to save state for store ${store.$id}:`, error);
            }
        },
        { flush: 'sync' }
    );
}
