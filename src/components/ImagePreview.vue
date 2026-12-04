<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { useGeneratorStore } from '../stores/generatorStore';
import { useModelsStore } from '../stores/modelsStore';
import ProgressSpinner from 'primevue/progressspinner';
import Button from 'primevue/button';
import UpscaleDialog from './UpscaleDialog.vue';
import UpscaleDialogV2 from './UpscaleDialogV2.vue';
import { saveImageWithDialog, isTauri } from '../utils/saveImage';
import { buildMetadataEntriesFromSnapshot } from '../utils/pngMetadata';

const store = useGeneratorStore();
const modelsStore = useModelsStore();

const emit = defineEmits<{
    (e: 'open-browse'): void;
}>();

const isTauriApp = isTauri();

// Zoom and Pan State
const scale = ref(1);
const offset = ref({ x: 0, y: 0 });
const isDragging = ref(false);
const startPos = ref({ x: 0, y: 0 });

// Live preview stage measurement so every aspect ratio fits without scrollbars
const PREVIEW_INSET = 24;
const containerRef = ref<HTMLElement | null>(null);
const containerSize = ref({ width: 0, height: 0 });
const naturalSize = ref({ width: 0, height: 0 });
let resizeObserver: ResizeObserver | null = null;

const measureContainer = () => {
    const el = containerRef.value;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // jsdom and collapsed layouts report 0; the CSS 100% contain fallback covers those.
    containerSize.value = {
        width: Math.max(0, rect?.width || el.clientWidth || 0),
        height: Math.max(0, rect?.height || el.clientHeight || 0),
    };
};

const imageSize = computed(() => {
    if (naturalSize.value.width > 0 && naturalSize.value.height > 0) return naturalSize.value;
    const config = store.selectedGroup?.config;
    return {
        width: config?.width && config.width > 0 ? config.width : 1024,
        height: config?.height && config.height > 0 ? config.height : 1024,
    };
});

// Fit inside the measured stage while preserving aspect ratio; null means "let CSS contain do it".
const fittedSize = computed(() => {
    const availWidth = containerSize.value.width - PREVIEW_INSET * 2;
    const availHeight = containerSize.value.height - PREVIEW_INSET * 2;
    if (availWidth <= 0 || availHeight <= 0) return null;
    const ratio = Math.min(availWidth / imageSize.value.width, availHeight / imageSize.value.height);
    return {
        width: Math.max(1, Math.floor(imageSize.value.width * ratio)),
        height: Math.max(1, Math.floor(imageSize.value.height * ratio)),
    };
});

const imageStyle = computed(() => {
    const fit = fittedSize.value;
    if (!fit) {
        return { width: '100%', height: '100%', maxWidth: '100%', maxHeight: '100%' };
    }
    return { width: `${fit.width}px`, height: `${fit.height}px`, maxWidth: '100%', maxHeight: '100%' };
});

const handleImageLoad = (event: Event) => {
    const img = event.target as HTMLImageElement | null;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        naturalSize.value = { width: img.naturalWidth, height: img.naturalHeight };
    }
    measureContainer();
};

// Upscale Dialog State
const showUpscaleDialog = ref(false);
const showUpscaleDialogV2 = ref(false);

// Reset zoom when image changes
watch(() => store.selectedImage?.id, () => {
    naturalSize.value = { width: 0, height: 0 };
    resetZoom();
});

// Keep the fitted baseline centered when the stage is resized.
watch(containerSize, () => {
    if (scale.value === 1) offset.value = { x: 0, y: 0 };
});

onMounted(() => {
    measureContainer();
    if (typeof ResizeObserver !== 'undefined' && containerRef.value) {
        resizeObserver = new ResizeObserver(() => measureContainer());
        resizeObserver.observe(containerRef.value);
    }
});

onBeforeUnmount(() => {
    resizeObserver?.disconnect();
    resizeObserver = null;
});

const handleWheel = (e: WheelEvent) => {
    e.preventDefault();
    const container = e.currentTarget as HTMLElement;
    const rect = container.getBoundingClientRect();

    // Mouse position relative to the container (0,0 is top-left)
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    const delta = e.deltaY > 0 ? 0.9 : 1.1;
    // Limit between 1% (0.01) and 999% (9.99)
    const newScale = Math.min(Math.max(scale.value * delta, 0.01), 9.99);

    // world_pos = (mouse_pos - current_offset) / current_scale
    const worldX = (x - offset.value.x) / scale.value;
    const worldY = (y - offset.value.y) / scale.value;

    // new_offset = mouse_pos - (world_pos * new_scale)
    offset.value = {
        x: x - worldX * newScale,
        y: y - worldY * newScale
    };

    scale.value = newScale;
};

const handleMouseDown = (e: MouseEvent) => {
    // Allow panning if zoomed in or even at 1x if user wants to move standard view
    if (scale.value > 1 || true) {
        isDragging.value = true;
        startPos.value = { x: e.clientX - offset.value.x, y: e.clientY - offset.value.y };
    }
};

const handleMouseMove = (e: MouseEvent) => {
    if (isDragging.value) {
        offset.value = {
            x: e.clientX - startPos.value.x,
            y: e.clientY - startPos.value.y
        };
    }
};

const handleMouseUp = () => {
    isDragging.value = false;
};

const resetZoom = () => {
    scale.value = 1;
    offset.value = { x: 0, y: 0 };
};

const layerStyle = computed(() => ({
    transform: `translate(${offset.value.x}px, ${offset.value.y}px) scale(${scale.value})`,
    cursor: isDragging.value ? 'grabbing' : 'grab',
    transition: isDragging.value ? 'none' : 'transform 0.1s ease-out',
    transformOrigin: '0 0',
    width: '100%',
    height: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center'
}));

// Get dimensions from selected group's config
const dimensions = computed(() => {
    if (store.selectedGroup) {
        return `${store.selectedGroup.config.width}x${store.selectedGroup.config.height}`;
    }
    return '';
});

const currentMetadataEntries = computed(() =>
    buildMetadataEntriesFromSnapshot(store.selectedImage?.snapshot, store.selectedImage)
);

const showCustomEndpointFailureHint = computed(() => {
    const modelId = store.selectedGroup?.config?.model;
    const errorMessage = store.selectedImage?.errorMessage || '';
    return Boolean(
        modelId &&
        modelsStore.getCustomModelById(modelId) &&
        /(?:connect|connection|network|timed out|timeout)/i.test(errorMessage)
    );
});

const handleDownload = async () => {
    if (!store.selectedImage) return;
    try {
        await saveImageWithDialog({
            sourceUrl: store.selectedImage.path,
            defaultFileName: `perchance-${store.selectedImage.seed}.png`,
            metadataEntries: currentMetadataEntries.value,
            stripMetadata: store.stripMetadataOnExport,
        });
    } catch (error) {
        console.error('Failed to save image', error);
    }
};
</script>

<template>
    <div ref="containerRef" class="preview-container" data-testid="preview-container" role="group"
        aria-label="Image stage" @wheel="handleWheel" @mousedown="handleMouseDown" @mousemove="handleMouseMove"
        @mouseup="handleMouseUp" @mouseleave="handleMouseUp" @dblclick="resetZoom">
        <div v-if="store.selectedImage" class="viewport">

            <div v-if="store.selectedImage.status === 'pending'" class="centered-content" role="status"
                aria-live="polite">
                <ProgressSpinner />
                <p>Generating...</p>
            </div>

            <div v-else-if="store.selectedImage.status === 'failed'" class="centered-content failed-box" role="alert">
                <i class="pi pi-exclamation-triangle failed-icon" aria-hidden="true"></i>
                <p class="failed-title">Generation Failed</p>
                <div v-if="store.selectedImage.errorMessage" class="failed-detail" data-testid="failed-detail"
                    @wheel.stop>
                    {{ store.selectedImage.errorMessage }}
                </div>
                <div v-if="showCustomEndpointFailureHint" class="failed-hint">
                    The configured custom endpoint did not respond. Check its URL in Endpoints and Colab Notebooks,
                    or choose another provider.
                </div>
            </div>

            <template v-else>
                <!-- Zoom Layer Wrapper -->
                <div class="zoom-layer" :style="layerStyle">
                    <img :src="store.selectedImage.path" alt="Generated Image" class="preview-image"
                        data-testid="preview-image" :style="imageStyle" @load="handleImageLoad" @dragstart.prevent />
                </div>

                <!-- Corner Overlays -->
                <div class="overlay top-left" :style="{ opacity: store.selectedImage.likes > 0 ? 1 : 0.85 }">
                    <i class="pi pi-heart-fill" :class="{ liked: store.selectedImage.likes > 0 }" aria-hidden="true"></i>
                    <span class="sr-only">Likes:</span>
                    {{ store.selectedImage.likes || 0 }}
                </div>

                <div class="overlay bottom-left">
                    {{ dimensions }}
                </div>

                <div class="overlay bottom-right">
                    Seed: {{ String(store.selectedImage.seed) }}
                </div>

                <div class="action-controls" v-if="store.selectedImage.status === 'completed'">
                    <Button v-if="!isTauriApp" icon="pi pi-bolt" severity="primary" rounded size="small"
                        @click="showUpscaleDialog = true" v-tooltip.left="'Upscale Image (WebSR)'"
                        aria-label="Upscale image with WebSR" />
                    <Button v-if="isTauriApp" icon="pi pi-arrow-up" severity="info" rounded size="small"
                        @click="showUpscaleDialogV2 = true" v-tooltip.left="'Upscale Image (RealESRGAN)'"
                        aria-label="Upscale image with RealESRGAN" />
                    <Button icon="pi pi-download" severity="secondary" rounded size="small" @click="handleDownload"
                        v-tooltip.left="'Download Image'" aria-label="Download image" />
                    <Button v-if="scale !== 1" icon="pi pi-refresh" severity="secondary" rounded size="small"
                        @click="resetZoom" v-tooltip.left="'Reset Zoom'" aria-label="Reset zoom" />
                    <span v-if="scale !== 1" class="zoom-level" aria-live="polite">{{ Math.round(scale * 100) }}%</span>
                </div>
            </template>
        </div>
        <div v-else class="centered-content empty-stage" role="status">
            <i class="pi pi-image empty-icon" aria-hidden="true"></i>
            <p class="empty-title" aria-live="polite">Your next image will appear here</p>
            <button type="button" class="open-library-btn" data-testid="preview-open-browse"
                @click="emit('open-browse')">
                Open library
            </button>
        </div>

        <UpscaleDialog v-model:visible="showUpscaleDialog" :imageSrc="store.selectedImage?.path || null"
            :metadataEntries="currentMetadataEntries" :stripMetadata="store.stripMetadataOnExport"
            :seed="store.selectedImage?.seed" />
        <UpscaleDialogV2 v-model:visible="showUpscaleDialogV2" :imageSrc="store.selectedImage?.path || null"
            :metadataEntries="currentMetadataEntries" :stripMetadata="store.stripMetadataOnExport"
            :seed="store.selectedImage?.seed" />
    </div>
</template>


<style scoped>
.preview-container {
    width: 100%;
    height: 100%;
    position: relative;
    background: var(--app-panel);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
}

.viewport {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    position: relative;
}

.centered-content {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 1rem;
}

.zoom-layer {
    /* Layer managed by inline styles */
}

.preview-image {
    /* Fitted pixel size comes from inline styles; these clamp it inside the stage. */
    width: 100%;
    height: 100%;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    display: block;
    user-select: none;
    -webkit-user-drag: none;
}

.overlay {
    position: absolute;
    background: var(--app-overlay-bg);
    padding: 0.25rem 0.65rem;
    border-radius: 1rem;
    font-size: 0.75rem;
    color: var(--app-overlay-text);
    pointer-events: none;
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 0.35rem;
}

.top-left {
    top: 0.75rem;
    left: 0.75rem;
    font-weight: 600;
}

.bottom-left {
    bottom: 0.75rem;
    left: 0.75rem;
}

.bottom-right {
    bottom: 0.75rem;
    right: 0.75rem;
}

.action-controls {
    position: absolute;
    top: 0.75rem;
    right: 0.75rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    z-index: 5;
}

.zoom-level {
    background: var(--app-overlay-bg);
    color: var(--app-overlay-text);
    padding: 0.15rem 0.5rem;
    border-radius: 0.5rem;
    font-size: 0.7rem;
    font-weight: 600;
    min-width: 3.5em;
    /* Fixed width to prevent layout shift */
    display: inline-block;
    text-align: center;
}

.overlay .pi-heart-fill {
    color: var(--app-overlay-text);
}

.overlay .pi-heart-fill.liked {
    color: var(--app-danger);
}

.empty-icon {
    font-size: 3rem;
    color: var(--app-text-muted);
}

.empty-title {
    font-size: 1.15rem;
    margin: 0;
    color: var(--app-text-muted);
}

.open-library-btn {
    border: none;
    background: transparent;
    color: var(--app-accent);
    font: inherit;
    font-size: 0.9rem;
    font-weight: 600;
    padding: 0.3rem 0.5rem;
    border-radius: 6px;
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 0.15rem;
}

.open-library-btn:hover {
    background: var(--app-accent-soft);
}

.open-library-btn:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
}

.failed-icon {
    font-size: 3rem;
    color: var(--app-danger);
}

.failed-title {
    font-size: 1.25rem;
    margin: 0;
    color: var(--app-danger);
}

.failed-box {
    box-sizing: border-box;
    width: min(100%, 38.5rem);
    max-width: 36rem;
    max-height: 100%;
    padding: 1.25rem;
    overflow: hidden;
}

.failed-detail {
    box-sizing: border-box;
    width: 100%;
    max-height: min(45vh, 24rem);
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    font-size: 0.85rem;
    line-height: 1.4;
    color: var(--app-text);
    background: var(--app-danger-soft);
    border: 1px solid var(--app-danger-border);
    border-radius: 8px;
    padding: 0.65rem 0.85rem;
    text-align: left;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
}

.failed-hint {
    font-size: 0.78rem;
    color: var(--app-text-muted);
}
</style>
