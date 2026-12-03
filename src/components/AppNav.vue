<script setup lang="ts">
import { WORKSPACE_LABELS, type WorkspaceId } from '../stores/navigationStore';

const props = defineProps<{
    modelValue: WorkspaceId;
    libraryCount: number;
}>();

const emit = defineEmits<{
    (e: 'update:modelValue', value: WorkspaceId): void;
}>();

interface NavItem {
    id: WorkspaceId;
    icon: string;
    testId: string;
    /** Legacy id kept so older selectors still resolve to the Library workspace. */
    alias?: string;
}

const items: NavItem[] = [
    { id: 'create', icon: 'pi pi-bolt', testId: 'workspace-create-btn' },
    { id: 'library', icon: 'pi pi-images', testId: 'workspace-library-btn', alias: 'workspace-browse-btn' },
    { id: 'scratchpad', icon: 'pi pi-bookmark', testId: 'workspace-scratchpad-btn' },
    { id: 'settings', icon: 'pi pi-cog', testId: 'workspace-settings-btn' },
];
</script>

<template>
    <nav class="mode-switcher" aria-label="Workspaces" data-testid="workspace-nav">
        <button v-for="item in items" :key="item.id" type="button" class="mode-btn"
            :class="{ active: props.modelValue === item.id }"
            :aria-current="props.modelValue === item.id ? 'page' : undefined" :data-testid="item.testId"
            @click="emit('update:modelValue', item.id)">
            <i :class="item.icon" aria-hidden="true"></i>
            <span>{{ WORKSPACE_LABELS[item.id] }}</span>
            <span v-if="item.id === 'library' && props.libraryCount > 0" class="mode-badge tabular">
                {{ props.libraryCount }}
            </span>
            <span v-if="item.alias" class="nav-alias" :data-testid="item.alias" aria-hidden="true"></span>
        </button>
    </nav>
</template>
