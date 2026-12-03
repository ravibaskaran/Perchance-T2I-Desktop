import { defineStore } from 'pinia';

/** Shell workspaces. Navigation is transient UI state and is never persisted. */
export type WorkspaceId = 'create' | 'library' | 'scratchpad' | 'settings';

export const WORKSPACE_LABELS: Record<WorkspaceId, string> = {
    create: 'Create',
    library: 'Library',
    scratchpad: 'Scratchpad',
    settings: 'Settings',
};

export const useNavigationStore = defineStore('navigation', {
    state: () => ({
        workspace: 'create' as WorkspaceId,
    }),
    actions: {
        setWorkspace(workspace: WorkspaceId): void {
            this.workspace = workspace;
        },
    },
});
