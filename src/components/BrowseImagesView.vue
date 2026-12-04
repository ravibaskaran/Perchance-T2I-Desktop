<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import Button from 'primevue/button';
import { useConfirm } from 'primevue/useconfirm';
import { useToast } from 'primevue/usetoast';
import { useGeneratorStore, type PromptGroup, type GeneratedImage } from '../stores/generatorStore';
import { useModelsStore } from '../stores/modelsStore';
import { useNavigationStore } from '../stores/navigationStore';
import {
    buildInspectionRecord,
    formatMossModeLabel,
    type InspectedRecord,
    type ProviderId,
} from '../utils/generationSnapshot';
import { buildMetadataEntriesFromSnapshot } from '../utils/pngMetadata';
import { saveImageWithDialog } from '../utils/saveImage';

export type BrowseScope = 'all' | 'prior' | 'current' | 'favorites';
export type BrowseAspect = 'all' | 'portrait' | 'square' | 'landscape';
export type BrowseSort = 'newest' | 'oldest' | 'likes' | 'seed';
export type BrowseGroupBy = 'date' | 'prompt' | 'flat';
type ProviderFilterKey = ProviderId | 'unknown';

interface BrowseRecord {
    id: string;
    groupId: string;
    group: PromptGroup;
    image: GeneratedImage;
    inspected: InspectedRecord;
    isCurrentSession: boolean;
    createdAtTs: number;
    dateBucket: string;
    aspect: Exclude<BrowseAspect, 'all'>;
}

const emit = defineEmits<{
    (e: 'switch-to-create'): void;
}>();

const store = useGeneratorStore();
const modelsStore = useModelsStore();
const nav = useNavigationStore();
const confirm = useConfirm();
const toast = useToast();

const searchInputRef = ref<HTMLInputElement | null>(null);
const viewMode = ref<'grid' | 'loupe'>('grid');

const NARROW_QUERY = '(max-width: 1180px)';

const isNarrowViewport = (): boolean => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(NARROW_QUERY).matches;
};

// At 1024x720 the rail plus inspector leave too little stage, so both become bounded overlays.
const narrow = ref(isNarrowViewport());
const filtersOpen = ref(!narrow.value);
const inspectorOpen = ref(!narrow.value);
const multiSelectMode = ref(false);
const selectedIds = ref<Set<string>>(new Set());
const activeImageId = ref<string | null>(null);

const filtersToggleRef = ref<HTMLButtonElement | null>(null);
const inspectorToggleRef = ref<HTMLButtonElement | null>(null);
let narrowMediaQuery: MediaQueryList | null = null;

const syncNarrow = (matches: boolean) => {
    if (matches === narrow.value) return;
    narrow.value = matches;
    filtersOpen.value = !matches;
    inspectorOpen.value = !matches;
};

const onNarrowChange = (event: MediaQueryListEvent) => syncNarrow(event.matches);

const closeFilters = () => {
    filtersOpen.value = false;
    filtersToggleRef.value?.focus();
};

const closeInspector = () => {
    inspectorOpen.value = false;
    inspectorToggleRef.value?.focus();
};

const searchQuery = ref('');
const scope = ref<BrowseScope>('all');
const selectedProviders = ref<Set<ProviderFilterKey>>(new Set());
const selectedModels = ref<Set<string>>(new Set());
const aspectFilter = ref<BrowseAspect>('all');
const sortOrder = ref<BrowseSort>('newest');
const groupBy = ref<BrowseGroupBy>('date');
const showFailed = ref(true);
const tileSize = ref(210);
const loupeZoomed = ref(false);

const formatDateBucket = (dateVal: Date | string, isCurrentSession: boolean): string => {
    if (isCurrentSession) return 'Today · This Session';
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return 'Previous Sessions';

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const itemDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((todayStart - itemDayStart) / 86400000);

    if (diffDays <= 0) return 'Today · Prior Sessions';
    if (diffDays === 1) return 'Yesterday';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};

const formatDateTime = (dateVal: Date | string | number): string => {
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return 'Unknown time';
    return d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
};

const getAspectKind = (width: number, height: number): Exclude<BrowseAspect, 'all'> => {
    if (width === height) return 'square';
    return width > height ? 'landscape' : 'portrait';
};

/** Import provenance only; older images without it return an empty label and render as before. */
const provenanceLabel = (record: InspectedRecord): string => {
    switch (record.provenance) {
        case 'embedded':
            return 'Imported: values read from the file';
        case 'user_confirmed':
            return 'Imported: values you confirmed';
        case 'unknown':
            return 'Imported: values unknown';
        default:
            return '';
    }
};

const seedSourceLabel = (record: InspectedRecord): string => {
    if (!record.provenance) return '';
    switch (record.seedSource) {
        case 'embedded':
            return 'read from the file';
        case 'user_confirmed':
            return 'you confirmed';
        default:
            return 'unknown';
    }
};

const allRecords = computed<BrowseRecord[]>(() => {
    const out: BrowseRecord[] = [];
    for (const group of store.promptGroups) {
        const isCurrentSession = group.sessionId === store.currentSessionId;
        for (const image of group.images) {
            const inspected = buildInspectionRecord(group, image, (id) => modelsStore.getModelName(id));
            if (!inspected) continue;
            const d = new Date(image.createdAt || group.createdAt);
            const createdAtTs = Number.isNaN(d.getTime()) ? 0 : d.getTime();
            const width = inspected.width || group.config.width || 1024;
            const height = inspected.height || group.config.height || 1024;
            out.push({
                id: image.id,
                groupId: group.id,
                group,
                image,
                inspected,
                isCurrentSession,
                createdAtTs,
                dateBucket: formatDateBucket(image.createdAt || group.createdAt, isCurrentSession),
                aspect: getAspectKind(width, height),
            });
        }
    }
    return out;
});

const providerFacets = computed(() => {
    const counts = new Map<ProviderFilterKey, { id: ProviderFilterKey; label: string; count: number }>();
    const defaultLabels: Record<ProviderFilterKey, string> = {
        proxy: 'Community Proxy & Local',
        pollinations: 'Pollinations Direct',
        freellm: 'FreeLLMAPI',
        moss: 'HF Spaces',
        colab: 'Colab API',
        unknown: 'Unknown Provider',
    };
    for (const rec of allRecords.value) {
        const pid = rec.inspected.provider;
        const existing = counts.get(pid);
        if (existing) {
            existing.count += 1;
        } else {
            counts.set(pid, {
                id: pid,
                label: rec.inspected.providerLabel || defaultLabels[pid] || pid,
                count: 1,
            });
        }
    }
    return Array.from(counts.values());
});

const modelFacets = computed(() => {
    const seen = new Set<string>();
    for (const rec of allRecords.value) {
        if (rec.inspected.modelName) seen.add(rec.inspected.modelName);
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
});

const scopeCounts = computed(() => {
    let prior = 0;
    let current = 0;
    let favorites = 0;
    for (const rec of allRecords.value) {
        if (rec.isCurrentSession) current += 1;
        else prior += 1;
        if ((rec.image.likes || 0) > 0) favorites += 1;
    }
    return {
        all: allRecords.value.length,
        prior,
        current,
        favorites,
    };
});

const filteredRecords = computed<BrowseRecord[]>(() => {
    const q = searchQuery.value.trim().toLowerCase();
    const list = allRecords.value.filter((rec) => {
        if (!showFailed.value && rec.image.status === 'failed') return false;
        if (scope.value === 'prior' && rec.isCurrentSession) return false;
        if (scope.value === 'current' && !rec.isCurrentSession) return false;
        if (scope.value === 'favorites' && (rec.image.likes || 0) <= 0) return false;
        if (selectedProviders.value.size > 0 && !selectedProviders.value.has(rec.inspected.provider)) {
            return false;
        }
        if (selectedModels.value.size > 0 && !selectedModels.value.has(rec.inspected.modelName)) {
            return false;
        }
        if (aspectFilter.value !== 'all' && rec.aspect !== aspectFilter.value) return false;
        if (q) {
            const hay = [
                rec.inspected.displayPrompt,
                rec.inspected.resolvedPrompt,
                rec.inspected.negativePrompt,
                rec.inspected.modelName,
                rec.inspected.providerLabel,
                rec.inspected.artStyle,
                String(rec.image.seed),
            ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
        if (sortOrder.value === 'oldest') return a.createdAtTs - b.createdAtTs;
        if (sortOrder.value === 'likes') {
            return (b.image.likes || 0) - (a.image.likes || 0) || b.createdAtTs - a.createdAtTs;
        }
        if (sortOrder.value === 'seed') return (a.image.seed || 0) - (b.image.seed || 0);
        return b.createdAtTs - a.createdAtTs;
    });

    return sorted;
});

const groupedSections = computed(() => {
    if (groupBy.value === 'flat') {
        return [{ key: 'all', title: 'Timeline', items: filteredRecords.value }];
    }
    const map = new Map<string, { key: string; title: string; items: BrowseRecord[] }>();
    for (const rec of filteredRecords.value) {
        const key = groupBy.value === 'prompt' ? rec.groupId : rec.dateBucket;
        const title =
            groupBy.value === 'prompt'
                ? rec.inspected.displayPrompt.slice(0, 76) +
                  (rec.inspected.displayPrompt.length > 76 ? '...' : '')
                : rec.dateBucket;
        const existing = map.get(key);
        if (existing) {
            existing.items.push(rec);
        } else {
            map.set(key, { key, title, items: [rec] });
        }
    }
    return Array.from(map.values());
});

watch(
    filteredRecords,
    (list) => {
        if (list.length === 0) {
            activeImageId.value = null;
            return;
        }
        if (!activeImageId.value || !list.some((r) => r.id === activeImageId.value)) {
            activeImageId.value = list[0].id;
        }
    },
    { immediate: true }
);

const activeRecord = computed<BrowseRecord | null>(() => {
    if (!activeImageId.value) return filteredRecords.value[0] || null;
    return (
        filteredRecords.value.find((r) => r.id === activeImageId.value) ||
        allRecords.value.find((r) => r.id === activeImageId.value) ||
        filteredRecords.value[0] ||
        null
    );
});

const activeLoupeIndex = computed(() => {
    if (!activeRecord.value) return -1;
    return filteredRecords.value.findIndex((r) => r.id === activeRecord.value?.id);
});

const hasActiveFilters = computed(() => {
    return (
        searchQuery.value.trim() !== '' ||
        scope.value !== 'all' ||
        selectedProviders.value.size > 0 ||
        selectedModels.value.size > 0 ||
        aspectFilter.value !== 'all' ||
        !showFailed.value
    );
});

const activeFilterPills = computed(() => {
    const pills: { key: string; label: string }[] = [];
    if (scope.value !== 'all') pills.push({ key: 'scope', label: `Scope: ${scope.value}` });
    selectedProviders.value.forEach((p) => {
        const match = providerFacets.value.find((f) => f.id === p);
        pills.push({ key: `provider:${p}`, label: match?.label || p });
    });
    selectedModels.value.forEach((m) => pills.push({ key: `model:${m}`, label: m }));
    if (aspectFilter.value !== 'all') pills.push({ key: 'aspect', label: `Aspect: ${aspectFilter.value}` });
    if (searchQuery.value.trim()) pills.push({ key: 'search', label: `"${searchQuery.value.trim()}"` });
    if (!showFailed.value) pills.push({ key: 'failed', label: 'Hiding failed' });
    return pills;
});

const clearFilterPill = (key: string) => {
    if (key === 'scope') scope.value = 'all';
    else if (key === 'aspect') aspectFilter.value = 'all';
    else if (key === 'search') searchQuery.value = '';
    else if (key === 'failed') showFailed.value = true;
    else if (key.startsWith('provider:')) {
        const next = new Set(selectedProviders.value);
        next.delete(key.slice(9) as ProviderFilterKey);
        selectedProviders.value = next;
    } else if (key.startsWith('model:')) {
        const next = new Set(selectedModels.value);
        next.delete(key.slice(6));
        selectedModels.value = next;
    }
};

const resetAllFilters = () => {
    searchQuery.value = '';
    scope.value = 'all';
    selectedProviders.value = new Set();
    selectedModels.value = new Set();
    aspectFilter.value = 'all';
    showFailed.value = true;
};

const toggleProvider = (provider: ProviderFilterKey) => {
    const next = new Set(selectedProviders.value);
    if (next.has(provider)) next.delete(provider);
    else next.add(provider);
    selectedProviders.value = next;
};

const toggleModel = (model: string) => {
    const next = new Set(selectedModels.value);
    if (next.has(model)) next.delete(model);
    else next.add(model);
    selectedModels.value = next;
};

const toggleSelectId = (id: string) => {
    const next = new Set(selectedIds.value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selectedIds.value = next;
};

const toggleMultiSelectMode = () => {
    multiSelectMode.value = !multiSelectMode.value;
    if (!multiSelectMode.value) selectedIds.value = new Set();
};

const selectAllVisible = () => {
    selectedIds.value = new Set(filteredRecords.value.map((r) => r.id));
};

const clearSelection = () => {
    selectedIds.value = new Set();
};

const handleTileClick = (rec: BrowseRecord) => {
    if (multiSelectMode.value) {
        toggleSelectId(rec.id);
    } else {
        activeImageId.value = rec.id;
    }
};

const openLoupe = (rec: BrowseRecord) => {
    activeImageId.value = rec.id;
    loupeZoomed.value = false;
    viewMode.value = 'loupe';
};

const stepLoupe = (delta: number) => {
    const list = filteredRecords.value;
    if (list.length === 0) return;
    const idx = list.findIndex((r) => r.id === activeImageId.value);
    const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
    activeImageId.value = list[nextIdx].id;
    loupeZoomed.value = false;
};

const favoriteSelected = () => {
    for (const id of selectedIds.value) {
        const rec = allRecords.value.find((r) => r.id === id);
        if (rec && (rec.image.likes || 0) === 0) {
            store.likeImage(id);
        }
    }
    toast.add({
        severity: 'success',
        summary: 'Favorited',
        detail: `Updated ${selectedIds.value.size} image(s).`,
        life: 2000,
    });
};

const deleteIdsWithConfirm = (ids: string[]) => {
    if (ids.length === 0) return;
    confirm.require({
        header: ids.length === 1 ? 'Delete Image?' : `Delete ${ids.length} Images?`,
        message: `Remove ${ids.length} ${ids.length === 1 ? 'image' : 'images'} permanently from local history cache?`,
        icon: 'pi pi-exclamation-triangle',
        acceptClass: 'p-button-danger',
        acceptLabel: 'Delete',
        rejectLabel: 'Cancel',
        accept: async () => {
            await store.deleteImagesByIds(ids);
            const next = new Set(selectedIds.value);
            ids.forEach((id) => next.delete(id));
            selectedIds.value = next;
            toast.add({
                severity: 'success',
                summary: 'Deleted',
                detail: `Removed ${ids.length} ${ids.length === 1 ? 'image' : 'images'}.`,
                life: 2200,
            });
        },
    });
};

const handleClearPriorSessions = () => {
    const priorCount = scopeCounts.value.prior;
    if (priorCount === 0) return;
    confirm.require({
        header: 'Clear All Prior Sessions?',
        message: `This permanently deletes ${priorCount} image(s) from earlier app sessions while keeping current session images.`,
        icon: 'pi pi-exclamation-triangle',
        acceptClass: 'p-button-danger',
        acceptLabel: 'Clear Prior Sessions',
        rejectLabel: 'Cancel',
        accept: async () => {
            const removed = await store.clearPriorSessions();
            selectedIds.value = new Set();
            toast.add({
                severity: 'success',
                summary: 'Cleared Prior Sessions',
                detail: `Removed ${removed} image(s) from earlier sessions.`,
                life: 2400,
            });
        },
    });
};

const handleCopyText = async (text: string, label: string) => {
    if (!text) return;
    try {
        await navigator.clipboard.writeText(text);
        toast.add({ severity: 'success', summary: 'Copied', detail: `${label} copied.`, life: 1800 });
    } catch {
        toast.add({ severity: 'error', summary: 'Copy Failed', detail: 'Clipboard access denied.', life: 2200 });
    }
};

const handleRestoreAll = (rec: BrowseRecord) => {
    store.applyInspectorSettings(rec.inspected);
    toast.add({
        severity: 'success',
        summary: 'Settings Restored',
        detail: `${rec.inspected.modelName} settings loaded into Create.`,
        life: 2200,
    });
    emit('switch-to-create');
};

const handleUsePromptOnly = (rec: BrowseRecord) => {
    store.applyInspectorPrompt(rec.inspected.displayPrompt);
    toast.add({
        severity: 'success',
        summary: 'Prompt Loaded',
        detail: 'Prompt copied into Create draft.',
        life: 2000,
    });
    emit('switch-to-create');
};

const handleExportPng = async (rec: BrowseRecord) => {
    if (!rec.image.path || rec.image.status !== 'completed') return;
    try {
        const entries = buildMetadataEntriesFromSnapshot(rec.image.snapshot, rec.image);
        await saveImageWithDialog({
            sourceUrl: rec.image.path,
            defaultFileName: `perchance-${rec.image.seed}.png`,
            metadataEntries: entries,
            stripMetadata: store.stripMetadataOnExport,
        });
    } catch (error) {
        toast.add({
            severity: 'error',
            summary: 'Export Failed',
            detail: error instanceof Error ? error.message : String(error),
            life: 2500,
        });
    }
};

const onKeyDown = (e: KeyboardEvent) => {
    // Library stays mounted while hidden, so its shortcuts must never act in another workspace.
    if (nav.workspace !== 'library') return;

    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true;
    if (isEditable) {
        if (e.key === 'Escape') target?.blur();
        return;
    }
    if (e.key === '/') {
        e.preventDefault();
        searchInputRef.value?.focus();
    } else if (e.key.toLowerCase() === 'g') {
        viewMode.value = 'grid';
    } else if (e.key.toLowerCase() === 'e' && filteredRecords.value.length > 0) {
        viewMode.value = 'loupe';
    } else if (e.key.toLowerCase() === 'i') {
        inspectorOpen.value = !inspectorOpen.value;
    } else if (e.key.toLowerCase() === 'l' && activeRecord.value) {
        store.toggleFavoriteImage(activeRecord.value.id);
    } else if (e.key === 'ArrowLeft') {
        stepLoupe(-1);
    } else if (e.key === 'ArrowRight') {
        stepLoupe(1);
    } else if (e.key === 'Escape') {
        if (viewMode.value === 'loupe') viewMode.value = 'grid';
        else if (narrow.value && inspectorOpen.value) inspectorOpen.value = false;
        else if (narrow.value && filtersOpen.value) filtersOpen.value = false;
    }
};

onMounted(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener('keydown', onKeyDown);
    if (typeof window.matchMedia === 'function') {
        narrowMediaQuery = window.matchMedia(NARROW_QUERY);
        syncNarrow(narrowMediaQuery.matches);
        if (typeof narrowMediaQuery.addEventListener === 'function') {
            narrowMediaQuery.addEventListener('change', onNarrowChange);
        }
    }
});

onBeforeUnmount(() => {
    if (typeof window === 'undefined') return;
    window.removeEventListener('keydown', onKeyDown);
    if (narrowMediaQuery && typeof narrowMediaQuery.removeEventListener === 'function') {
        narrowMediaQuery.removeEventListener('change', onNarrowChange);
    }
    narrowMediaQuery = null;
});
</script>

<template>
    <section class="browse-root" data-testid="browse-images-view">
        <!-- Left Faceted Filter Rail (a bounded overlay at narrow widths) -->
        <aside v-show="filtersOpen" id="library-filters" class="filter-rail" :class="{ overlay: narrow }"
            aria-label="Image filters">
            <div class="rail-header">
                <div class="rail-title-row">
                    <h2>Library Filters</h2>
                    <div class="rail-title-actions">
                        <button v-if="hasActiveFilters" type="button" class="link-btn" @click="resetAllFilters"
                            data-testid="browse-reset-filters">
                            Reset all
                        </button>
                        <button v-if="narrow" type="button" class="link-btn" @click="closeFilters"
                            aria-label="Close filters" data-testid="browse-close-filters">
                            <i class="pi pi-times" aria-hidden="true"></i>
                        </button>
                    </div>
                </div>
                <div class="search-box">
                    <i class="pi pi-search search-icon"></i>
                    <input ref="searchInputRef" v-model="searchQuery" type="search"
                        placeholder="Search prompt, seed, model..." class="search-input"
                        data-testid="browse-search-input" />
                    <span class="kbd">/</span>
                </div>
            </div>

            <div class="rail-scroll">
                <div class="facet-group">
                    <div class="facet-heading">Session Scope</div>
                    <button v-for="item in [
                        { id: 'all', label: 'All History', count: scopeCounts.all },
                        { id: 'prior', label: 'Prior Sessions', count: scopeCounts.prior },
                        { id: 'current', label: 'This Session', count: scopeCounts.current },
                        { id: 'favorites', label: 'Favorites', count: scopeCounts.favorites },
                    ]" :key="item.id" type="button" class="scope-row" :class="{ active: scope === item.id }"
                        :data-testid="`browse-scope-${item.id}`" @click="scope = item.id as BrowseScope">
                        <span>{{ item.label }}</span>
                        <span class="tabular count-pill">{{ item.count }}</span>
                    </button>
                </div>

                <div v-if="providerFacets.length > 0" class="facet-group">
                    <div class="facet-heading">Provider</div>
                    <label v-for="p in providerFacets" :key="p.id" class="check-row">
                        <span class="check-label">
                            <input type="checkbox" :checked="selectedProviders.has(p.id)"
                                @change="toggleProvider(p.id)" />
                            <span>{{ p.label }}</span>
                        </span>
                        <span class="tabular muted">{{ p.count }}</span>
                    </label>
                </div>

                <div v-if="modelFacets.length > 0" class="facet-group">
                    <div class="facet-heading">Model</div>
                    <div class="chip-wrap">
                        <button v-for="m in modelFacets" :key="m" type="button" class="chip-btn"
                            :class="{ active: selectedModels.has(m) }" @click="toggleModel(m)">
                            {{ m }}
                        </button>
                    </div>
                </div>

                <div class="facet-group">
                    <div class="facet-heading">Aspect Ratio</div>
                    <div class="aspect-grid">
                        <button v-for="a in [
                            { id: 'all', label: 'All' },
                            { id: 'portrait', label: 'Portrait' },
                            { id: 'square', label: 'Square' },
                            { id: 'landscape', label: 'Landscape' },
                        ]" :key="a.id" type="button" class="chip-btn" :class="{ active: aspectFilter === a.id }"
                            @click="aspectFilter = a.id as BrowseAspect">
                            {{ a.label }}
                        </button>
                    </div>
                </div>

                <div class="facet-group divider-top">
                    <label class="field-label" for="browse-sort-select">Sort Order</label>
                    <select id="browse-sort-select" v-model="sortOrder" class="native-select">
                        <option value="newest">Newest first</option>
                        <option value="oldest">Oldest first</option>
                        <option value="likes">Most liked</option>
                        <option value="seed">Seed number</option>
                    </select>

                    <label class="field-label" for="browse-group-select" style="margin-top: 0.65rem;">Group By</label>
                    <select id="browse-group-select" v-model="groupBy" class="native-select">
                        <option value="date">Date &amp; Session</option>
                        <option value="prompt">Prompt Run</option>
                        <option value="flat">Flat Timeline</option>
                    </select>

                    <label class="switch-row">
                        <span class="muted">Show failed runs</span>
                        <input v-model="showFailed" type="checkbox" />
                    </label>
                </div>

                <div v-if="scopeCounts.prior > 0" class="facet-group divider-top">
                    <Button label="Clear Prior Sessions" icon="pi pi-trash" severity="danger" outlined size="small"
                        fluid @click="handleClearPriorSessions" data-testid="clear-prior-sessions-btn" />
                </div>
            </div>

            <div class="rail-footer">
                <span><span class="kbd">G</span> Grid</span>
                <span><span class="kbd">E</span> Loupe</span>
                <span><span class="kbd">←</span><span class="kbd">→</span> Step</span>
                <span><span class="kbd">L</span> Like</span>
            </div>
        </aside>

        <!-- Center Stage -->
        <div class="stage">
            <div class="utility-bar">
                <div class="utility-left">
                    <span class="results-count tabular" data-testid="browse-results-count" role="status"
                        aria-live="polite">
                        Showing {{ filteredRecords.length }} of {{ allRecords.length }} images
                    </span>
                    <div class="pills-row">
                        <button v-for="pill in activeFilterPills" :key="pill.key" type="button" class="active-pill"
                            @click="clearFilterPill(pill.key)">
                            <span>{{ pill.label }}</span>
                            <span aria-hidden="true">×</span>
                        </button>
                    </div>
                </div>

                <div class="utility-right">
                    <button ref="filtersToggleRef" type="button" class="tool-btn" :class="{ active: filtersOpen }"
                        :aria-expanded="filtersOpen" aria-controls="library-filters" title="Toggle Filters (F)"
                        data-testid="browse-filters-btn" @click="filtersOpen = !filtersOpen">
                        <i class="pi pi-filter" aria-hidden="true"></i> Filters
                    </button>

                    <div class="segmented">
                        <button type="button" class="seg-btn" :class="{ active: viewMode === 'grid' }"
                            @click="viewMode = 'grid'" data-testid="browse-grid-btn">
                            <i class="pi pi-th-large"></i> Grid
                        </button>
                        <button type="button" class="seg-btn" :class="{ active: viewMode === 'loupe' }"
                            :disabled="filteredRecords.length === 0" @click="viewMode = 'loupe'"
                            data-testid="browse-loupe-btn">
                            <i class="pi pi-expand"></i> Loupe
                        </button>
                    </div>

                    <div v-if="viewMode === 'grid'" class="slider-wrap" title="Thumbnail size">
                        <i class="pi pi-image muted"></i>
                        <input v-model.number="tileSize" type="range" min="150" max="300" aria-label="Thumbnail size" />
                    </div>

                    <button type="button" class="tool-btn" :class="{ active: multiSelectMode }"
                        @click="toggleMultiSelectMode">
                        {{ multiSelectMode ? 'Done Selecting' : 'Multi-Select' }}
                    </button>

                    <button ref="inspectorToggleRef" type="button" class="tool-btn" :class="{ active: inspectorOpen }"
                        :aria-expanded="inspectorOpen" aria-controls="library-inspector"
                        @click="inspectorOpen = !inspectorOpen" title="Toggle Inspector (I)">
                        <i class="pi pi-info-circle" aria-hidden="true"></i> Inspector
                    </button>
                </div>
            </div>

            <!-- Bulk Actions Bar -->
            <div v-if="selectedIds.size > 0" class="bulk-bar">
                <div class="bulk-left tabular">
                    <span>{{ selectedIds.size }} selected</span>
                    <button type="button" class="link-btn" @click="selectAllVisible">Select visible</button>
                    <button type="button" class="link-btn" @click="clearSelection">Clear</button>
                </div>
                <div class="bulk-right">
                    <Button label="Favorite" icon="pi pi-heart" size="small" severity="secondary" outlined
                        @click="favoriteSelected" />
                    <Button label="Delete Selected" icon="pi pi-trash" size="small" severity="danger"
                        @click="deleteIdsWithConfirm(Array.from(selectedIds))" />
                </div>
            </div>

            <!-- Grid Viewport -->
            <div v-if="viewMode === 'grid'" class="grid-viewport" :style="{ '--tile-size': `${tileSize}px` }">
                <div v-if="filteredRecords.length === 0" class="empty-wrap">
                    <i class="pi pi-images empty-icon"></i>
                    <h3>{{ allRecords.length === 0 ? 'No saved images yet' : 'No images match your filters' }}</h3>
                    <p class="muted">
                        {{
                            allRecords.length === 0
                                ? 'Generate images in Create mode and they will appear here across sessions.'
                                : 'Adjust or clear your active filters to view older generations.'
                        }}
                    </p>
                    <Button v-if="hasActiveFilters" label="Reset filters" size="small" @click="resetAllFilters" />
                    <Button v-else label="Go to Create" size="small" @click="emit('switch-to-create')" />
                </div>

                <template v-else>
                    <section v-for="section in groupedSections" :key="section.key" class="date-section">
                        <div v-if="groupBy !== 'flat'" class="section-header">
                            <h3>{{ section.title }}</h3>
                            <span class="tabular muted">{{ section.items.length }}</span>
                        </div>
                        <div class="masonry-grid">
                            <article v-for="rec in section.items" :key="rec.id" class="tile-card" :class="{
                                inspected: activeRecord?.id === rec.id,
                                checked: selectedIds.has(rec.id),
                            }" :data-testid="`browse-tile-${rec.id}`" @dblclick="openLoupe(rec)">
                                <button type="button" class="tile-main-action"
                                    :aria-label="'Open image details: ' + (rec.inspected.displayPrompt || 'Untitled image')"
                                    @click="handleTileClick(rec)">
                                    <div class="tile-media">
                                        <div v-if="rec.image.status === 'failed'" class="failed-tile">
                                            <i class="pi pi-exclamation-triangle"></i>
                                            <span>Failed Run</span>
                                            <small>{{ rec.image.errorMessage || 'Generation interrupted' }}</small>
                                        </div>
                                        <div v-else-if="rec.image.status === 'pending'" class="failed-tile">
                                            <i class="pi pi-spinner pi-spin" aria-hidden="true"></i>
                                            <span>Generating...</span>
                                        </div>
                                        <div v-else-if="!rec.image.path" class="failed-tile unavailable-tile">
                                            <i class="pi pi-image" aria-hidden="true"></i>
                                            <span>Image unavailable</span>
                                            <small>The cached file is missing. Delete this entry to tidy the library.</small>
                                        </div>
                                        <img v-else :src="rec.image.path" :alt="rec.inspected.displayPrompt"
                                            loading="lazy" />

                                        <span v-if="rec.isCurrentSession" class="session-badge">This session</span>
                                    </div>
                                    <div class="tile-meta">
                                        <div class="tile-top-meta">
                                            <span class="tile-model">{{ rec.inspected.modelName }}</span>
                                            <span class="tile-dims tabular">{{ rec.inspected.width }}×{{ rec.inspected.height }}</span>
                                        </div>
                                        <div class="tile-prompt">{{ rec.inspected.displayPrompt }}</div>
                                    </div>
                                </button>
                                <div class="tile-overlay">
                                    <button type="button" class="overlay-btn" :class="{ checked: selectedIds.has(rec.id) }"
                                        :aria-label="selectedIds.has(rec.id) ? 'Deselect image' : 'Select image'"
                                        :aria-pressed="selectedIds.has(rec.id)" @click.stop="toggleSelectId(rec.id)">
                                        <i v-if="selectedIds.has(rec.id)" class="pi pi-check"></i>
                                    </button>
                                    <div class="overlay-right">
                                        <button type="button" class="overlay-btn" title="Open Loupe"
                                            aria-label="Open image in Loupe" @click.stop="openLoupe(rec)">
                                            <i class="pi pi-expand"></i>
                                        </button>
                                        <button type="button" class="overlay-btn" title="Favorite (L)"
                                            :aria-label="rec.image.likes > 0 ? 'Remove image from favorites' : 'Add image to favorites'"
                                            :aria-pressed="rec.image.likes > 0"
                                            @click.stop="store.toggleFavoriteImage(rec.id)">
                                            <i class="pi pi-heart-fill" :class="{ 'is-liked': rec.image.likes > 0 }"
                                                aria-hidden="true"></i>
                                            <span v-if="rec.image.likes > 0" class="tabular">{{ rec.image.likes }}</span>
                                        </button>
                                    </div>
                                </div>
                            </article>
                        </div>
                    </section>
                </template>
            </div>

            <!-- Loupe Viewport -->
            <div v-else class="loupe-viewport" data-testid="browse-loupe-viewport">
                <div class="loupe-canvas">
                    <button type="button" class="nav-arrow left" aria-label="Previous image" @click="stepLoupe(-1)">
                        <i class="pi pi-chevron-left"></i>
                    </button>

                    <div v-if="activeRecord" class="loupe-frame">
                        <div v-if="activeRecord.image.status === 'failed'" class="failed-loupe">
                            <i class="pi pi-exclamation-triangle"></i>
                            <div class="failed-title">Generation Failed / Interrupted</div>
                            <p>{{ activeRecord.image.errorMessage || 'Generation did not finish.' }}</p>
                        </div>
                        <img v-else-if="activeRecord.image.path" :src="activeRecord.image.path"
                            :alt="activeRecord.inspected.displayPrompt" class="loupe-img"
                            :class="{ zoomed: loupeZoomed }" @click="loupeZoomed = !loupeZoomed" />
                    </div>

                    <button type="button" class="nav-arrow right" aria-label="Next image" @click="stepLoupe(1)">
                        <i class="pi pi-chevron-right"></i>
                    </button>

                    <div v-if="activeRecord" class="loupe-hud tabular">
                        <span>{{ activeLoupeIndex + 1 }} / {{ filteredRecords.length }}</span>
                        <span>{{ activeRecord.inspected.width }}×{{ activeRecord.inspected.height }}</span>
                        <button type="button" class="hud-link" @click="loupeZoomed = !loupeZoomed">
                            {{ loupeZoomed ? '138%' : 'Fit' }}
                        </button>
                        <button type="button" class="hud-accent" @click="viewMode = 'grid'">
                            Back to Grid
                        </button>
                    </div>
                </div>

                <div class="filmstrip">
                    <button v-for="rec in filteredRecords" :key="rec.id" type="button" class="film-thumb"
                        :class="{ active: activeRecord?.id === rec.id }" @click="activeImageId = rec.id">
                        <span v-if="rec.image.status === 'failed'" class="film-err">ERR</span>
                        <img v-else-if="rec.image.path" :src="rec.image.path" alt="" />
                    </button>
                </div>
            </div>
        </div>

        <!-- Right Metadata Inspector Drawer (a bounded overlay at narrow widths) -->
        <aside v-if="inspectorOpen" id="library-inspector" class="inspector-drawer" :class="{ overlay: narrow }"
            aria-label="Image inspector">
            <template v-if="activeRecord">
                <div class="inspector-scroll">
                    <div class="insp-header">
                        <div>
                            <div class="insp-title">{{ activeRecord.inspected.modelName }}</div>
                            <div class="insp-time tabular">{{ formatDateTime(activeRecord.createdAtTs) }}</div>
                        </div>
                        <span class="origin-pill" :class="{ current: activeRecord.isCurrentSession }">
                            {{ activeRecord.isCurrentSession ? 'This session' : 'Prior session' }}
                        </span>
                        <button v-if="narrow" type="button" class="mini-btn insp-close" @click="closeInspector"
                            aria-label="Close inspector" data-testid="browse-inspector-close">
                            <i class="pi pi-times" aria-hidden="true"></i>
                        </button>
                    </div>

                    <div class="insp-preview">
                        <div v-if="activeRecord.image.status === 'failed'" class="failed-tile">
                            <i class="pi pi-exclamation-triangle"></i>
                            <small>{{ activeRecord.image.errorMessage || 'Generation failed' }}</small>
                        </div>
                        <img v-else-if="activeRecord.image.path" :src="activeRecord.image.path" alt="" />
                    </div>

                    <div class="insp-block">
                        <div class="block-head">
                            <span>Prompt</span>
                            <button type="button" class="link-btn"
                                @click="handleCopyText(activeRecord.inspected.displayPrompt, 'Prompt')">
                                Copy
                            </button>
                        </div>
                        <p class="prompt-box">{{ activeRecord.inspected.displayPrompt }}</p>
                    </div>

                    <div v-if="activeRecord.inspected.resolvedPrompt && activeRecord.inspected.resolvedPrompt.trim() !== activeRecord.inspected.displayPrompt.trim()"
                        class="insp-block">
                        <div class="block-head">
                            <span>Resolved Prompt</span>
                            <button type="button" class="link-btn"
                                @click="handleCopyText(activeRecord.inspected.resolvedPrompt || '', 'Resolved prompt')">
                                Copy
                            </button>
                        </div>
                        <p class="prompt-box muted">{{ activeRecord.inspected.resolvedPrompt }}</p>
                    </div>

                    <div class="insp-block">
                        <div class="block-head"><span>Negative Prompt</span></div>
                        <p class="prompt-box muted">{{ activeRecord.inspected.negativePrompt || 'None' }}</p>
                    </div>

                    <div v-if="activeRecord.inspected.scratchpadPositive || activeRecord.inspected.scratchpadNegative"
                        class="insp-block" data-testid="browse-scratchpad-block">
                        <div class="block-head">
                            <span>Scratchpad Context</span>
                            <span v-if="activeRecord.inspected.scratchpadPlacement" class="origin-pill">
                                {{ activeRecord.inspected.scratchpadPlacement }}
                            </span>
                        </div>
                        <p v-if="activeRecord.inspected.scratchpadPositive" class="prompt-box muted">
                            <span class="sp-tag">+</span>{{ activeRecord.inspected.scratchpadPositive }}
                        </p>
                        <p v-if="activeRecord.inspected.scratchpadNegative" class="prompt-box muted">
                            <span class="sp-tag">-</span>{{ activeRecord.inspected.scratchpadNegative }}
                        </p>
                    </div>

                    <div class="insp-block">
                        <div class="block-head">
                            <span>Generation Parameters</span>
                            <span v-if="activeRecord.inspected.actual" class="origin-pill">Requested</span>
                        </div>
                        <dl class="meta-grid tabular">
                            <div>
                                <dt>Provider</dt>
                                <dd>{{ activeRecord.inspected.providerLabel }}</dd>
                            </div>
                            <div v-if="provenanceLabel(activeRecord.inspected)">
                                <dt>Values</dt>
                                <dd data-testid="browse-import-provenance">{{ provenanceLabel(activeRecord.inspected) }}</dd>
                            </div>
                            <div>
                                <dt>Style</dt>
                                <dd>{{ activeRecord.inspected.artStyle || 'No Style' }}</dd>
                            </div>
                            <div>
                                <dt>Dimensions</dt>
                                <dd>{{ activeRecord.inspected.width }}×{{ activeRecord.inspected.height }}</dd>
                            </div>
                            <div>
                                <dt>{{ activeRecord.inspected.mode ? 'Mode / Steps' : 'CFG Scale' }}</dt>
                                <dd>
                                    {{
                                        activeRecord.inspected.mode
                                            ? `${formatMossModeLabel(activeRecord.inspected.mode)} / ${activeRecord.inspected.steps ?? '-'}`
                                            : activeRecord.inspected.guidanceScale
                                    }}
                                </dd>
                            </div>
                            <div class="seed-row">
                                <div>
                                    <dt>Seed</dt>
                                    <dd>
                                        {{ activeRecord.image.seed }}
                                        <span v-if="seedSourceLabel(activeRecord.inspected)"
                                            class="seed-source">({{ seedSourceLabel(activeRecord.inspected) }})</span>
                                    </dd>
                                </div>
                                <button type="button" class="mini-btn"
                                    @click="handleCopyText(String(activeRecord.image.seed), 'Seed')">
                                    Copy seed
                                </button>
                            </div>
                        </dl>
                    </div>

                    <div v-if="activeRecord.inspected.actual" class="insp-block"
                        data-testid="browse-actual-parameters">
                        <div class="block-head"><span>Actual (reported by runtime)</span></div>
                        <dl class="meta-grid tabular">
                            <div>
                                <dt>Steps</dt>
                                <dd>{{ activeRecord.inspected.actual.steps }}</dd>
                            </div>
                            <div>
                                <dt>CFG</dt>
                                <dd>{{ activeRecord.inspected.actual.cfg }}</dd>
                            </div>
                            <div>
                                <dt>Sampler</dt>
                                <dd>{{ activeRecord.inspected.actual.samplerName }}</dd>
                            </div>
                            <div>
                                <dt>Scheduler</dt>
                                <dd>{{ activeRecord.inspected.actual.scheduler }}</dd>
                            </div>
                            <div>
                                <dt>Size</dt>
                                <dd>{{ activeRecord.inspected.actual.width }}×{{ activeRecord.inspected.actual.height }}</dd>
                            </div>
                            <div class="seed-row">
                                <div>
                                    <dt>Seed</dt>
                                    <dd data-testid="browse-actual-seed">{{
                                        activeRecord.inspected.actual.seed === null
                                            ? 'Not reported'
                                            : activeRecord.inspected.actual.seed
                                    }}</dd>
                                </div>
                            </div>
                        </dl>
                    </div>
                </div>

                <div class="inspector-footer">
                    <Button label="Restore All Settings & Open Create" icon="pi pi-history" size="small" fluid
                        @click="handleRestoreAll(activeRecord)" data-testid="browse-restore-all-btn" />
                    <div class="footer-btn-row">
                        <Button label="Use Prompt" size="small" severity="secondary" outlined
                            @click="handleUsePromptOnly(activeRecord)" data-testid="browse-use-prompt-btn" />
                        <Button label="Export" icon="pi pi-download" size="small" severity="secondary" outlined
                            :disabled="activeRecord.image.status !== 'completed'"
                            @click="handleExportPng(activeRecord)" />
                        <Button icon="pi pi-trash" size="small" severity="danger" outlined aria-label="Delete image"
                            @click="deleteIdsWithConfirm([activeRecord.id])" />
                    </div>
                </div>
            </template>
            <div v-else class="insp-empty muted" role="status">Select an image to inspect its metadata.</div>
        </aside>
    </section>
</template>

<style scoped>
.browse-root {
    display: flex;
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    position: relative;
    background: var(--app-bg);
    color: var(--app-text);
}

.tabular {
    font-variant-numeric: tabular-nums;
}

.muted {
    color: var(--app-text-muted);
}

/* Left Filter Rail */
.filter-rail {
    width: 17rem;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    background: var(--app-sidebar);
    border-right: 1px solid var(--app-border);
}

.rail-header {
    padding: 0.75rem;
    border-bottom: 1px solid var(--app-border);
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
}

.rail-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
}

.rail-title-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

.rail-title-row h2 {
    margin: 0;
    font-size: 0.85rem;
    font-weight: 600;
}

.search-box {
    position: relative;
    display: flex;
    align-items: center;
}

.search-icon {
    position: absolute;
    left: 0.55rem;
    font-size: 0.75rem;
    color: var(--app-text-muted);
    pointer-events: none;
}

.search-input {
    width: 100%;
    padding: 0.4rem 1.8rem 0.4rem 1.75rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
    color: var(--app-text);
    font-size: 0.78rem;
}

.search-input:focus {
    outline: 2px solid var(--app-accent);
    outline-offset: -1px;
}

.kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    border-radius: 4px;
    font-size: 0.68rem;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: var(--app-elevated);
    border: 1px solid var(--app-border);
    color: var(--app-text-muted);
}

.search-box .kbd {
    position: absolute;
    right: 0.4rem;
    pointer-events: none;
}

.rail-scroll {
    flex: 1;
    overflow-y: auto;
    /* Keep the rail chrome-free on every platform; content still scrolls. */
    scrollbar-width: none;
    -ms-overflow-style: none;
    padding: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
    font-size: 0.78rem;
}

.rail-scroll::-webkit-scrollbar {
    display: none;
}

.facet-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
}

.divider-top {
    padding-top: 0.75rem;
    border-top: 1px solid var(--app-border);
}

.facet-heading {
    font-weight: 600;
    font-size: 0.76rem;
    margin-bottom: 0.15rem;
}

.scope-row {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.38rem 0.55rem;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--app-text-muted);
    cursor: pointer;
    font-size: 0.78rem;
    text-align: left;
}

.scope-row:hover {
    background: var(--app-elevated);
    color: var(--app-text);
}

.scope-row.active {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
    font-weight: 600;
}

.count-pill {
    font-size: 0.7rem;
}

.check-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.25rem 0.35rem;
    border-radius: 6px;
    cursor: pointer;
}

.check-row:hover {
    background: var(--app-elevated);
}

.check-label {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
}

.chip-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
}

.aspect-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.35rem;
}

.chip-btn {
    padding: 0.3rem 0.5rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
    color: var(--app-text-muted);
    font-size: 0.72rem;
    cursor: pointer;
    text-align: center;
}

.chip-btn:hover {
    color: var(--app-text);
    background: var(--app-elevated);
}

.chip-btn.active {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
    font-weight: 600;
}

.field-label {
    font-weight: 600;
    font-size: 0.75rem;
}

.native-select {
    width: 100%;
    padding: 0.38rem 0.5rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
    color: var(--app-text);
    font-size: 0.76rem;
}

.switch-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 0.4rem;
    cursor: pointer;
}

.rail-footer {
    padding: 0.55rem 0.75rem;
    border-top: 1px solid var(--app-border);
    background: var(--app-panel);
    font-size: 0.7rem;
    color: var(--app-text-muted);
    display: flex;
    flex-wrap: wrap;
    gap: 0.55rem;
}

.rail-footer > span {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
}

/* Center Stage */
.stage {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: var(--app-panel);
}

.utility-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    padding: 0.6rem 1rem;
    border-bottom: 1px solid var(--app-border);
    background: var(--app-sidebar);
}

.utility-left {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex-wrap: wrap;
}

.results-count {
    font-size: 0.8rem;
    font-weight: 600;
}

.pills-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
}

.active-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.18rem 0.55rem;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    color: var(--app-text);
    font-size: 0.72rem;
    cursor: pointer;
}

.utility-right {
    display: flex;
    align-items: center;
    gap: 0.65rem;
}

.segmented {
    display: inline-flex;
    padding: 2px;
    border-radius: 7px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
}

.seg-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.28rem 0.6rem;
    border-radius: 5px;
    border: none;
    background: transparent;
    color: var(--app-text-muted);
    font-size: 0.75rem;
    font-weight: 500;
    cursor: pointer;
}

.seg-btn.active {
    background: var(--app-card);
    color: var(--app-text);
    box-shadow: 0 1px 2px color-mix(in srgb, var(--app-text), transparent 88%);
}

.seg-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
}

.slider-wrap {
    display: flex;
    align-items: center;
    gap: 0.4rem;
}

.slider-wrap input[type='range'] {
    width: 5.5rem;
    accent-color: var(--app-accent);
}

.tool-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.32rem 0.65rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    color: var(--app-text);
    font-size: 0.75rem;
    font-weight: 500;
    cursor: pointer;
}

.tool-btn.active {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
}

.bulk-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.5rem 1rem;
    background: var(--app-accent-soft);
    border-bottom: 1px solid var(--app-accent-border);
    font-size: 0.78rem;
}

.bulk-left,
.bulk-right {
    display: flex;
    align-items: center;
    gap: 0.75rem;
}

.link-btn {
    border: none;
    background: transparent;
    color: var(--app-accent);
    font-size: 0.74rem;
    font-weight: 500;
    cursor: pointer;
    padding: 0;
}

.link-btn:hover {
    text-decoration: underline;
}

/* Grid */
.grid-viewport {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-width: none;
    -ms-overflow-style: none;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 1.4rem;
}

.grid-viewport::-webkit-scrollbar {
    display: none;
}

.date-section {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
}

.section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid var(--app-border);
    padding-bottom: 0.35rem;
}

.section-header h3 {
    margin: 0;
    font-size: 0.8rem;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.masonry-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(var(--tile-size, 210px), 1fr));
    gap: 0.85rem;
}

.tile-card {
    position: relative;
    border-radius: 8px;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    cursor: pointer;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.tile-main-action {
    display: flex;
    flex-direction: column;
    width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
}

.tile-main-action:focus-visible {
    outline: 3px solid var(--app-accent);
    outline-offset: -4px;
}

.tile-card:hover {
    border-color: var(--app-border-strong);
}

.tile-card.inspected {
    border-color: var(--app-selected-border);
    box-shadow: 0 0 0 1px var(--app-selected-border);
}

.tile-media {
    position: relative;
    aspect-ratio: 1 / 1;
    background: var(--app-bg);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
}

.tile-media img {
    width: 100%;
    height: 100%;
    object-fit: cover;
}

.failed-tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 0.85rem;
    gap: 0.35rem;
    color: var(--app-danger);
    font-size: 0.75rem;
}

.failed-tile small {
    color: var(--app-text-muted);
    font-size: 0.68rem;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
}

.unavailable-tile {
    color: var(--app-text-muted);
}

.unavailable-tile i {
    font-size: 1.1rem;
}

.tile-overlay {
    position: absolute;
    inset: 0 0 auto 0;
    z-index: 1;
    padding: 0.45rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: linear-gradient(to bottom, var(--app-overlay-bg), transparent);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.15s ease;
}

.tile-card:hover .tile-overlay,
.tile-card:focus-within .tile-overlay,
.tile-card.checked .tile-overlay {
    opacity: 1;
    pointer-events: auto;
}

.overlay-right {
    display: flex;
    align-items: center;
    gap: 0.3rem;
}

.overlay-btn {
    min-width: 24px;
    height: 24px;
    padding: 0 5px;
    border-radius: 5px;
    border: 1px solid color-mix(in srgb, var(--app-overlay-text), transparent 70%);
    background: var(--app-overlay-bg);
    color: var(--app-overlay-text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    font-size: 0.7rem;
    cursor: pointer;
}

.overlay-btn:focus-visible {
    outline: 2px solid var(--app-overlay-text);
    outline-offset: 2px;
    box-shadow: 0 0 0 4px var(--app-overlay-bg);
}

.overlay-btn.checked {
    background: var(--app-accent);
    border-color: var(--app-accent);
    color: var(--app-accent-fg);
}

.overlay-btn .pi-heart-fill {
    color: var(--app-overlay-text);
}

.overlay-btn .pi-heart-fill.is-liked {
    color: var(--app-danger);
}

.session-badge {
    position: absolute;
    bottom: 0.4rem;
    left: 0.4rem;
    padding: 0.12rem 0.4rem;
    border-radius: 4px;
    font-size: 0.65rem;
    font-weight: 600;
    background: var(--app-overlay-bg);
    color: var(--app-overlay-text);
    border: 1px solid var(--app-accent-border);
    box-shadow: 0 1px 3px color-mix(in srgb, var(--app-text), transparent 85%);
}

.tile-meta {
    padding: 0.55rem 0.65rem;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
}

.tile-top-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.35rem;
}

.tile-model {
    font-size: 0.72rem;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.tile-dims {
    font-size: 0.66rem;
    color: var(--app-text-muted);
    flex-shrink: 0;
}

.tile-prompt {
    font-size: 0.7rem;
    color: var(--app-text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.empty-wrap {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 3rem 1rem;
    gap: 0.55rem;
}

.empty-icon {
    font-size: 2.2rem;
    color: var(--app-text-muted);
}

.empty-wrap h3 {
    margin: 0;
    font-size: 0.95rem;
}

.empty-wrap p {
    margin: 0 0 0.4rem;
    font-size: 0.78rem;
}

/* Loupe */
.loupe-viewport {
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
}

.loupe-canvas {
    flex: 1;
    min-height: 0;
    min-width: 0;
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem 3.5rem 3rem;
    background: var(--app-bg);
    overflow: hidden;
}

.loupe-frame {
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
}

.loupe-img {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    object-fit: contain;
    display: block;
    border-radius: 8px;
    border: 1px solid var(--app-border);
    cursor: zoom-in;
    transition: transform 0.15s ease;
}

.loupe-img.zoomed {
    transform: scale(1.38);
    cursor: zoom-out;
}

.failed-loupe {
    padding: 1.5rem;
    border-radius: 8px;
    border: 1px solid var(--app-danger-border);
    background: var(--app-danger-soft);
    color: var(--app-danger);
    text-align: center;
    max-width: 26rem;
}

.failed-title {
    font-weight: 600;
    margin-top: 0.4rem;
}

.nav-arrow {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    color: var(--app-text);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    z-index: 4;
}

.nav-arrow.left {
    left: 0.85rem;
}

.nav-arrow.right {
    right: 0.85rem;
}

.loupe-hud {
    position: absolute;
    bottom: 0.75rem;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 0.8rem;
    padding: 0.35rem 0.85rem;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    font-size: 0.74rem;
}

.hud-link,
.hud-accent {
    border: none;
    background: transparent;
    cursor: pointer;
    font-size: 0.74rem;
    padding: 0;
}

.hud-link {
    color: var(--app-text-muted);
}

.hud-accent {
    color: var(--app-accent);
    font-weight: 600;
}

.filmstrip {
    height: 4.8rem;
    flex-shrink: 0;
    border-top: 1px solid var(--app-border);
    background: var(--app-sidebar);
    padding: 0 0.75rem;
    display: flex;
    align-items: center;
    gap: 0.45rem;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    -ms-overflow-style: none;
}

.filmstrip::-webkit-scrollbar {
    display: none;
}

.film-thumb {
    width: 3.4rem;
    height: 3.4rem;
    flex-shrink: 0;
    padding: 0;
    border-radius: 6px;
    overflow: hidden;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    opacity: 0.65;
    cursor: pointer;
}

.film-thumb.active {
    opacity: 1;
    border-color: var(--app-selected-border);
    box-shadow: 0 0 0 1px var(--app-selected-border);
}

.film-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
}

.film-err {
    font-size: 0.65rem;
    color: var(--app-danger);
    font-weight: 600;
}

/* Right Inspector Drawer */
.inspector-drawer {
    width: 21rem;
    flex-shrink: 0;
    border-left: 1px solid var(--app-border);
    background: var(--app-sidebar);
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
}

.inspector-scroll {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-width: none;
    -ms-overflow-style: none;
    padding: 0.9rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
}

.inspector-scroll::-webkit-scrollbar {
    display: none;
}

.insp-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.5rem;
}

.insp-close {
    flex-shrink: 0;
}

.insp-title {
    font-size: 0.84rem;
    font-weight: 600;
}

.insp-time {
    font-size: 0.7rem;
    color: var(--app-text-muted);
}

.origin-pill {
    padding: 0.15rem 0.55rem;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
    color: var(--app-text-muted);
    font-size: 0.68rem;
    white-space: nowrap;
}

.origin-pill.current {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
}

.insp-preview {
    border-radius: 8px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
    aspect-ratio: 16 / 10;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
}

.insp-preview img {
    width: 100%;
    height: 100%;
    object-fit: contain;
}

.insp-block {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
}

.block-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.74rem;
    font-weight: 600;
}

.prompt-box {
    margin: 0;
    padding: 0.55rem 0.65rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
    font-size: 0.74rem;
    line-height: 1.45;
    word-break: break-word;
    user-select: text;
}

.sp-tag {
    display: inline-block;
    min-width: 0.9rem;
    margin-right: 0.3rem;
    text-align: center;
    font-weight: 700;
    color: var(--app-accent);
}

.meta-grid {
    margin: 0;
    padding: 0.6rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-bg);
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.55rem 0.75rem;
    font-size: 0.74rem;
}

.meta-grid dt {
    font-size: 0.65rem;
    color: var(--app-text-muted);
}

.seed-source {
    font-size: 0.66rem;
    color: var(--app-text-subtle);
}

.meta-grid dd {
    margin: 0.1rem 0 0;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.seed-row {
    grid-column: span 2;
    padding-top: 0.45rem;
    border-top: 1px solid var(--app-border);
    display: flex;
    align-items: center;
    justify-content: space-between;
}

.mini-btn {
    padding: 0.2rem 0.5rem;
    border-radius: 5px;
    border: 1px solid var(--app-border);
    background: var(--app-card);
    color: var(--app-text-muted);
    font-size: 0.68rem;
    cursor: pointer;
}

.mini-btn:hover {
    color: var(--app-text);
}

.inspector-footer {
    padding: 0.75rem;
    border-top: 1px solid var(--app-border);
    background: var(--app-panel);
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
}

.footer-btn-row {
    display: grid;
    grid-template-columns: 1fr 1fr auto;
    gap: 0.4rem;
}

.insp-empty {
    padding: 3rem 1rem;
    text-align: center;
    font-size: 0.78rem;
}

/* Narrow widths: rail and inspector become bounded overlays so the stage keeps usable width. */
@media (max-width: 1180px) {
    .filter-rail.overlay,
    .inspector-drawer.overlay {
        position: absolute;
        top: 0;
        bottom: 0;
        z-index: 20;
        box-shadow: 0 8px 24px color-mix(in srgb, var(--app-text), transparent 80%);
    }

    .filter-rail.overlay {
        left: 0;
        width: min(17rem, 88%);
        border-right: 1px solid var(--app-border-strong);
    }

    .inspector-drawer.overlay {
        right: 0;
        width: min(21rem, 88%);
        border-left: 1px solid var(--app-border-strong);
    }
}
</style>
