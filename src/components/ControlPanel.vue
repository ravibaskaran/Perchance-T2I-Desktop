<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { getModelSampleImageCapability, useGeneratorStore } from '../stores/generatorStore';
import {
    useModelsStore,
    COLAB_PEPPER0_MODEL_ID,
    COLAB_MOSS_MODEL_ID,
    COLAB_PEPPER0_PORT,
    getColabOrigin,
    getColabPortForUrl,
    isColabLocalUrl,
} from '../stores/modelsStore';
import {
    MOSS_COLAB_SAMPLERS,
    MOSS_COLAB_SCHEDULERS,
    COLAB_MOSS_DEFAULT_EDIT_LORA,
    isRegisteredColabModelId,
    normalizeMossLoraFilename,
    type ColabMossSampler,
    type ColabMossScheduler,
    type ColabMossVariant,
} from '../utils/colabRegistry';
import { useMossStore } from '../stores/mossStore';
import { usePollinationsStore } from '../stores/pollinationsStore';
import { useFreellmStore } from '../stores/freellmStore';
import { isTauri } from '../utils/saveImage';
import { resolvePromptStrings } from '../utils/textToImageApi';
import { normalizeScratchpadSegment, useScratchpadStore } from '../stores/scratchpadStore';
import * as components from '../constants/promptComponents';
import {
    MOSS_DIMENSION_PRESETS,
    MOSS_SEED_MAX,
    getStepsRange,
    isGuidanceLocked,
} from '../utils/mossLogic';
import type { MossMode, ProviderId } from '../utils/generationSnapshot';
import Textarea from 'primevue/textarea';
import Select from 'primevue/select';
import SelectButton from 'primevue/selectbutton';
import Slider from 'primevue/slider';
import InputNumber from 'primevue/inputnumber';
import Button from 'primevue/button';
import Tag from 'primevue/tag';
import Checkbox from 'primevue/checkbox';
import InputText from 'primevue/inputtext';
import Dialog from 'primevue/dialog';
import { useToast } from 'primevue/usetoast';
import StyleManager from './StyleManager.vue';
import ImprovePromptHost from './ImprovePromptHost.vue';
import ModelManager, { type ProviderSettingsSection } from './ModelManager.vue';
import StylePicker from './StylePicker.vue';
import Popover from 'primevue/popover';

const stylePickerPopover = ref();
const dialogStylePickerPopover = ref();
const languagePopover = ref();

const toggleLanguagePopover = (event: Event) => {
    languagePopover.value.toggle(event);
};

const selectLanguage = (lang: string) => {
    store.config.language = lang;
    languagePopover.value.hide();
};

const toggleStylePicker = (event: Event) => {
    stylePickerPopover.value.toggle(event);
};

const toggleDialogStylePicker = (event: Event) => {
    dialogStylePickerPopover.value.toggle(event);
};

const onStyleSelect = () => {
    stylePickerPopover.value.hide();
};

const onDialogStyleSelect = () => {
    dialogStylePickerPopover.value.hide();
};

const store = useGeneratorStore();
const modelsStore = useModelsStore();
const mossStore = useMossStore();
const pollinationsStore = usePollinationsStore();
const freellmStore = useFreellmStore();
const scratchpadStore = useScratchpadStore();
const toast = useToast();
const styleManagerVisible = ref(false);
const modelManagerVisible = ref(false);
const modelManagerTab = ref<ProviderSettingsSection>('builtin');
const promptDialogVisible = ref(false);
const isRandomizing = ref(false);

onMounted(() => {
    mossStore.initRuntimeState();
    pollinationsStore.initRuntimeState();
    freellmStore.initRuntimeState();
    void modelsStore.initColabEnvironment();
});

const providerOptions: { label: string; value: ProviderId; badge: string }[] = [
    { label: 'Community Proxy & Local', value: 'proxy', badge: 'Proxy / Colab' },
    { label: 'Pollinations Direct', value: 'pollinations', badge: 'API Key' },
    { label: 'FreeLLMAPI', value: 'freellm', badge: 'Self-Hosted' },
    { label: 'HF Spaces', value: 'moss', badge: 'Gradio ZeroGPU' },
];

const isMossProvider = computed(() => store.config.provider === 'moss');
const isPollinationsProvider = computed(() => store.config.provider === 'pollinations');
const isFreellmProvider = computed(() => store.config.provider === 'freellm');

const mossModeOptions: { label: string; value: MossMode }[] = [
    { label: 'Draft 3s', value: 'draft_3step' },
    { label: 'Fast 6s', value: 'fast_6step' },
    { label: 'Quality', value: 'quality_cfg' },
];

const mossStepsRange = computed(() => {
    if (mossStore.isGenericProfile) {
        return { min: 1, max: 80, locked: false };
    }
    return getStepsRange(mossStore.mode);
});
const mossCfgLocked = computed(() => !mossStore.isGenericProfile && isGuidanceLocked(mossStore.mode));
const mossBlockReason = computed(() =>
    isMossProvider.value ? mossStore.getPreFlightBlockReason(scratchpadStore.getEffectivePrompt(store.config.prompt)) : null
);
const pollinationsBlockReason = computed(() =>
    isPollinationsProvider.value
        ? pollinationsStore.getPreFlightBlockReason(scratchpadStore.getEffectivePrompt(store.config.prompt))
        : null
);
const freellmBlockReason = computed(() =>
    isFreellmProvider.value
        ? freellmStore.getPreFlightBlockReason(scratchpadStore.getEffectivePrompt(store.config.prompt))
        : null
);

const mossStatusSeverity = computed(() => {
    switch (mossStore.spaceStatus) {
        case 'ready':
            return 'success';
        case 'waking':
        case 'busy':
            return 'warn';
        case 'offline':
            return 'danger';
        default:
            return 'secondary';
    }
});

const openModelManager = (tab: ProviderSettingsSection) => {
    modelManagerTab.value = tab;
    modelManagerVisible.value = true;
};

const openActiveProviderSettings = () => {
    if (isMossProvider.value) {
        openModelManager('moss');
    } else if (isPollinationsProvider.value) {
        openModelManager('pollinations');
    } else if (isFreellmProvider.value) {
        openModelManager('freellm');
    } else if (selectedColabOrigin.value) {
        openModelManager('colab');
    } else if (selectedCustomModel.value) {
        openModelManager('colab');
    } else {
        openModelManager('builtin');
    }
};

const mossUseSeed = computed({
    get: () => mossStore.seed >= 0,
    set: (val: boolean) => {
        mossStore.setSeed(val ? 0 : -1);
    },
});

const mossSeedValue = computed({
    get: () => (mossStore.seed >= 0 ? mossStore.seed : 0),
    set: (val: number | null) => {
        mossStore.setSeed(val ?? -1);
    },
});

const selectedCustomModel = computed(() => modelsStore.getCustomModelById(store.config.model));
const selectedColabOrigin = computed(() => getColabOrigin(selectedCustomModel.value?.url));
const selectedColabPort = computed(() => getColabPortForUrl(selectedCustomModel.value?.url));
const isColabMoss = computed(
    () =>
        !isMossProvider.value &&
        !isPollinationsProvider.value &&
        !isFreellmProvider.value &&
        store.config.model === COLAB_MOSS_MODEL_ID
);
const isColabPepper0 = computed(
    () =>
        !isMossProvider.value &&
        !isPollinationsProvider.value &&
        !isFreellmProvider.value &&
        !isColabMoss.value &&
        (store.config.model === COLAB_PEPPER0_MODEL_ID || selectedColabPort.value === COLAB_PEPPER0_PORT)
);
const isAnyColabModel = computed(() => isColabPepper0.value || isColabMoss.value);
const isColabFreeTierMode = computed(
    () => isAnyColabModel.value && modelsStore.colabExecutionMode === 'free_tier_notebook'
);

const ensurePepper0FieldsInitialized = () => {
    if (store.config.steps === undefined) store.config.steps = 30;
    if (store.config.loraStrength === undefined) store.config.loraStrength = 0.7;
    if (store.config.autoTrigger === undefined) store.config.autoTrigger = true;
};

const ensureMossColabFieldsInitialized = () => {
    if (store.config.steps === undefined) store.config.steps = 30;
    if (store.config.mossVariant === undefined) store.config.mossVariant = 'sft';
    if (store.config.samplerName === undefined) store.config.samplerName = 'euler';
    if (store.config.scheduler === undefined) store.config.scheduler = 'simple';
    if (store.config.enableSlg === undefined) store.config.enableSlg = true;
    if (store.config.loraFilename === undefined) store.config.loraFilename = 'None';
    if (store.config.loraStrength === undefined) store.config.loraStrength = 1.0;
};

const onProxyModelChange = (event: { value?: string }) => {
    const nextModel = event?.value ?? store.config.model;
    store.selectProxyModel(nextModel);
    if (isRegisteredColabModelId(nextModel) && modelsStore.colabExecutionMode === 'free_tier_notebook') {
        modelsStore.colabActiveModelId = nextModel;
    }
};

const pepper0Steps = computed({
    get: () => store.config.steps ?? 30,
    set: (val: number) => {
        store.config.steps = val;
        if (isAnyColabModel.value) store.saveColabModelSettings(store.config.model);
    },
});

const pepper0LoraStrength = computed({
    get: () => store.config.loraStrength ?? (isColabMoss.value ? 1.0 : 0.7),
    set: (val: number) => {
        store.config.loraStrength = val;
        if (isAnyColabModel.value) store.saveColabModelSettings(store.config.model);
    },
});

const pepper0AutoTrigger = computed({
    get: () => store.config.autoTrigger ?? true,
    set: (val: boolean) => {
        store.config.autoTrigger = val;
        if (isColabPepper0.value) store.saveColabModelSettings(store.config.model);
    },
});

const mossVariantOptions: { label: string; value: ColabMossVariant }[] = [
    { label: 'SFT', value: 'sft' },
    { label: 'Base', value: 'base' },
];
const mossColabVariant = computed({
    get: (): ColabMossVariant => store.config.mossVariant ?? 'sft',
    set: (val: ColabMossVariant) => {
        store.config.mossVariant = val;
        store.saveColabModelSettings(COLAB_MOSS_MODEL_ID);
    },
});
const mossColabSampler = computed({
    get: (): ColabMossSampler => store.config.samplerName ?? 'euler',
    set: (val: ColabMossSampler) => {
        store.config.samplerName = val;
        store.saveColabModelSettings(COLAB_MOSS_MODEL_ID);
    },
});
const mossColabScheduler = computed({
    get: (): ColabMossScheduler => store.config.scheduler ?? 'simple',
    set: (val: ColabMossScheduler) => {
        store.config.scheduler = val;
        store.saveColabModelSettings(COLAB_MOSS_MODEL_ID);
    },
});
const mossColabEnableSlg = computed({
    get: () => store.config.enableSlg ?? true,
    set: (val: boolean) => {
        store.config.enableSlg = val;
        store.saveColabModelSettings(COLAB_MOSS_MODEL_ID);
    },
});
const mossColabLoraError = ref('');
const mossColabLoraFilename = computed({
    get: () => store.config.loraFilename ?? 'None',
    set: (val: string) => {
        store.config.loraFilename = val;
        const check = normalizeMossLoraFilename(val);
        mossColabLoraError.value = check.valid ? '' : (check.error || 'Invalid LoRA filename.');
        if (check.valid) {
            store.saveColabModelSettings(COLAB_MOSS_MODEL_ID);
        }
    },
});
const isMossColabEditMode = computed(
    () => isColabMoss.value && store.sampleFolderFiles.length > 0
);

watch(
    isColabPepper0,
    (active) => {
        if (active) {
            ensurePepper0FieldsInitialized();
        }
    },
    { immediate: true }
);
watch(
    isColabMoss,
    (active) => {
        if (active) {
            ensureMossColabFieldsInitialized();
        }
    },
    { immediate: true }
);

const selectedColabHealth = computed(() => {
    const origin = selectedColabOrigin.value;
    return origin ? (modelsStore.colabHealth[origin] || 'unknown') : 'unknown';
});
const anyColabActive = computed(() =>
    modelsStore.colabStartingAll
    || modelsStore.colabManagedPorts.length > 0
    || Object.values(modelsStore.colabHealth).some((s) => s === 'online' || s === 'checking' || s === 'standby')
);

const colabStatusSeverity = computed(() => {
    switch (selectedColabHealth.value) {
        case 'online':
            return 'success';
        case 'checking':
        case 'standby':
            return 'warn';
        case 'offline':
            return 'danger';
        default:
            return 'secondary';
    }
});

const checkSelectedColabHealth = async () => {
    await modelsStore.checkAllColabHealth();
};

const startColab = async () => {
    if (isColabFreeTierMode.value) {
        toast.add({
            severity: 'info',
            summary: 'Free-Tier Notebook Handoff',
            detail: 'Colab Free Tier runs manually in your browser notebook (use Prepare Params & Import PNG).',
            life: 3500,
        });
        return;
    }
    try {
        if (!modelsStore.colabRepoPath.trim() && isTauri()) {
            await modelsStore.initColabEnvironment();
        }
        const targetId = isRegisteredColabModelId(store.config.model)
            ? store.config.model
            : modelsStore.colabActiveModelId;
        const msg = await modelsStore.startColabServer({
            modelId: targetId,
            variant: store.config.mossVariant,
        });
        toast.add({ severity: 'success', summary: 'Colab Ready', detail: msg, life: 3500 });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Start Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3500,
        });
    }
};

const stopColab = async () => {
    await modelsStore.stopColabServer();
    toast.add({ severity: 'info', summary: 'Stopped', detail: 'Stopped Colab server on :2504.', life: 2500 });
};

const proxyEndpointHint = computed(() => {
    const custom = selectedCustomModel.value;
    if (custom) {
        try {
            return `Custom HTTP endpoint (${new URL(custom.url).host})`;
        } catch {
            return 'Custom HTTP endpoint';
        }
    }
    return 'Community Proxy (t2i.manh9011.workers.dev · Pollinations/CF AI, not perchance.org)';
});

const prepareHandoffAndCopy = async (copy = true) => {
    try {
        const bundle = await store.prepareColabHandoff();
        if (copy && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(bundle.parametersText);
            toast.add({
                severity: 'success',
                summary: 'Notebook Params Copied',
                detail: `Copied ${bundle.displayName} form parameters for Colab.`,
                life: 3000,
            });
        }
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Handoff Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3500,
        });
    }
};

const handleImportColabPng = async () => {
    if (isTauri()) {
        try {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const selected = await open({
                multiple: true,
                title: 'Import Colab Generated Image(s)',
                filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
            });
            const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
            if (paths.length === 0) return;
            const entries: Array<{ fileName: string; mimeType: string; bytes: Uint8Array }> = [];
            for (const filePath of paths) {
                const b64 = await invoke<string>('read_local_file_base64', { path: filePath });
                const bin = atob(b64);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
                const ext = filePath.split('.').pop()?.toLowerCase();
                const mimeType = ext === 'webp' ? 'image/webp' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png';
                const fileName = filePath.split(/[\\/]/).pop() || 'colab_output.png';
                entries.push({ fileName, mimeType, bytes });
            }
            const count = await store.importColabImages(entries);
            toast.add({ severity: 'success', summary: 'Imported', detail: `Added ${count} Colab image(s) to Library.`, life: 3000 });
            return;
        } catch (e) {
            toast.add({
                severity: 'error',
                summary: 'Import Failed',
                detail: e instanceof Error ? e.message : String(e),
                life: 3500,
            });
            return;
        }
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp';
    input.multiple = true;
    input.onchange = async () => {
        const files = Array.from(input.files || []);
        if (!files.length) return;
        const entries = await Promise.all(
            files.map(async (f) => ({
                fileName: f.name,
                mimeType: f.type || 'image/png',
                bytes: new Uint8Array(await f.arrayBuffer()),
            }))
        );
        const count = await store.importColabImages(entries);
        toast.add({ severity: 'success', summary: 'Imported', detail: `Added ${count} Colab image(s) to Library.`, life: 3000 });
    };
    input.click();
};

const modelOptions = computed(() => modelsStore.availableModels.map(m => ({
    label: m.name,
    value: m.id,
    isNew: m.isNew,
    isCustom: !m.isBuiltIn,
    deprecated: m.deprecated,
    sfwOnly: m.sfwOnly,
    supportsImageInput: m.id === COLAB_MOSS_MODEL_ID,
})));

// Sample images are only offered for verified image-input models (MiniMax H3 bridge, Pollinations edits).
const sampleImageCapability = computed(() =>
    getModelSampleImageCapability(store.config, modelsStore, pollinationsStore)
);

const sampleFolderName = computed(() => {
    const parts = store.sampleFolderPath.split(/[\\/]+/).filter(Boolean);
    return parts[parts.length - 1] || store.sampleFolderPath;
});

const sampleCountLabel = computed(() => {
    const count = store.sampleFolderFiles.length;
    return `${count} ${count === 1 ? 'img' : 'imgs'}`;
});

const sampleCapabilityLabel = computed(() => {
    const cap = sampleImageCapability.value.maxReferenceImages;
    return cap === 1 ? '1 ref/img' : `up to ${cap} refs`;
});

const samplePackCount = computed(() =>
    Math.min(store.sampleFolderFiles.length, sampleImageCapability.value.maxReferenceImages)
);

const showSampleFeedMode = computed(() =>
    sampleImageCapability.value.maxReferenceImages > 1 && store.sampleFolderFiles.length > 1
);

const sampleFeedHint = computed(() => {
    const count = store.sampleFolderFiles.length;
    if (isColabMoss.value) {
        return isColabFreeTierMode.value
            ? `Handoff hints ${store.sampleFolderFiles[0]?.fileName ?? '1 sample'} for Cell 4 Colab Edit`
            : `Feeds 1 reference image per MOSS Edit call (rotates ${count} ${count === 1 ? 'file' : 'files'})`;
    }
    if (showSampleFeedMode.value && store.sampleFeedMode === 'multi-ref') {
        return `Packs ${samplePackCount.value} sample refs per edit call (/v1/images/edits)`;
    }
    return `Feeds 1 sample per generated image (rotates ${count} ${count === 1 ? 'file' : 'files'})`;
});

const pickSampleFolder = async () => {
    if (!isTauri()) {
        toast.add({
            severity: 'info',
            summary: 'Desktop Only',
            detail: 'Sample folders are read by the desktop app.',
            life: 3000,
        });
        return;
    }
    try {
        const { open } = await import('@tauri-apps/plugin-dialog');
        const selected = await open({
            directory: true,
            multiple: false,
            title: 'Select Sample Images Folder',
        });
        if (typeof selected === 'string' && selected.trim()) {
            await store.loadSampleFolder(selected);
        }
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Folder Load Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 4000,
        });
    }
};

watch(
    () => store.config.model,
    (newModelId) => {
        if (!isTauri() || isMossProvider.value || isPollinationsProvider.value || isFreellmProvider.value) return;
        const custom = modelsStore.getCustomModelById(newModelId);
        if (custom && isColabLocalUrl(custom.url)) {
            void modelsStore.checkColabHealth(custom.url);
        }
    }
);

watch(
    () => modelsStore.availableModels,
    (options) => {
        if (options.length > 0 && !options.some(o => o.id === store.config.model)) {
            store.config.model = options[0].id;
        }
    },
    { immediate: true }
);

const languageOptions = [
    { label: 'English', code: 'en', flag: 'us' },
    { label: 'Vietnamese', code: 'vi', flag: 'vn' },
    { label: 'Chinese', code: 'zh-CN', flag: 'cn' },
    { label: 'Spanish', code: 'es', flag: 'es' },
    { label: 'French', code: 'fr', flag: 'fr' },
    { label: 'German', code: 'de', flag: 'de' },
    { label: 'Japanese', code: 'ja', flag: 'jp' },
    { label: 'Korean', code: 'ko', flag: 'kr' },
    { label: 'Russian', code: 'ru', flag: 'ru' },
    { label: 'Portuguese', code: 'pt', flag: 'pt' },
    { label: 'Italian', code: 'it', flag: 'it' },
    { label: 'Thai', code: 'th', flag: 'th' }
];

const currentLanguage = computed(() => {
    return languageOptions.find(l => l.code === store.config.language) || languageOptions[0];
});

const generate = async () => {
    if (isColabFreeTierMode.value) {
        await prepareHandoffAndCopy(true);
        return;
    }
    try {
        await store.generate();
        if (store.lastGenerationError) {
            toast.add({
                severity: 'error',
                summary: 'Generation Failed',
                detail: store.lastGenerationError,
                life: 5000,
            });
        }
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Generation Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 4000,
        });
    }
};

const cancelGeneration = async () => {
    await store.cancelActiveGeneration();
};

const generateRandomPrompt = async () => {
    if (isRandomizing.value) return;
    isRandomizing.value = true;
    try {
        const { promptSubjects, promptActions, promptSettings, promptMoods, promptLighting, promptStyles } = components;

        const subject = promptSubjects[Math.floor(Math.random() * promptSubjects.length)];
        const action = promptActions[Math.floor(Math.random() * promptActions.length)];
        const setting = promptSettings[Math.floor(Math.random() * promptSettings.length)];
        const mood = promptMoods[Math.floor(Math.random() * promptMoods.length)];
        const lighting = promptLighting[Math.floor(Math.random() * promptLighting.length)];
        const style = promptStyles[Math.floor(Math.random() * promptStyles.length)];

        const topic = `${subject} ${action} ${setting}, ${mood}, ${lighting}, ${style}`;

        let query = '';
        if (store.config.language !== 'en') {
            const langName = currentLanguage.value.label;
            query = `Tạo một mô tả prompt stable diffusion chi tiết dựa trên các yếu tố sau: Chủ thể "${subject}", Hành động "${action}", Bối cảnh "${setting}", Tâm trạng "${mood}", Ánh sáng "${lighting}", Phong cách "${style}". Chỉ trả về nội dung prompt bằng ${langName}, tuyệt đối không bao gồm lời dẫn, giải thích hay câu hỏi nào thêm. Thêm một chút chi tiết ngẫu nhiên để tạo sự khác biệt.`;
        } else {
            query = `Generate a detailed stable diffusion prompt based on: ${topic}. Be creative and add some unique details. Provide only the prompt text and nothing else. Do not ask questions.`;
        }

        // Cache buster to avoid output caching by the API
        const cacheBuster = Date.now();
        const response = await fetch(`https://t2t.manh9011.workers.dev/?prompt=${encodeURIComponent(query)}&_t=${cacheBuster}`);
        if (!response.ok) throw new Error('API request failed');

        let text = await response.text();

        text = text.split('\n')
            .filter(line => !line.toLowerCase().includes('hint image') && !line.toLowerCase().includes('pollen'))
            .join(' ')
            .trim();

        if (text) {
            store.config.prompt = text;
            await generate();
        }
    } catch (e) {
        console.error("Failed to generate random prompt", e);
    } finally {
        isRandomizing.value = false;
    }
};

const promptInputRef = ref();
const negativeInputRef = ref();
const focusTarget = ref<'prompt' | 'negative'>('prompt');

const openPromptDialog = (target: 'prompt' | 'negative') => {
    focusTarget.value = target;
    promptDialogVisible.value = true;
};

const onDialogShow = () => {
    setTimeout(() => {
        if (focusTarget.value === 'prompt' && promptInputRef.value?.$el) {
            const textarea = promptInputRef.value.$el;
            textarea.focus();
            // Try to set cursor to end
            const len = textarea.value.length;
            textarea.setSelectionRange(len, len);
        } else if (focusTarget.value === 'negative' && negativeInputRef.value?.$el) {
            const textarea = negativeInputRef.value.$el;
            textarea.focus();
            const len = textarea.value.length;
            textarea.setSelectionRange(len, len);
        }
    }, 100);
};

const previewPrompt = computed(() => resolvePromptStrings(store.config).prompt);

const previewNegative = computed(() => resolvePromptStrings(store.config).negative);

const escapeHtml = (text: string) => {
    if (!text) return '';
    const map: Record<string, string> = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return text.toString().replace(/[&<>"']/g, (m) => map[m]);
};

// Escape-safe single pass: picks the earliest remaining token and never re-scans inserted markup.
const highlightSegments = (fullText: string, segments: { text: string; className: string }[]) => {
    let rest = fullText;
    let html = '';
    while (rest) {
        let bestIndex = -1;
        let bestSegment: { text: string; className: string } | null = null;
        for (const segment of segments) {
            if (!segment.text) continue;
            const index = rest.indexOf(segment.text);
            if (index !== -1 && (bestIndex === -1 || index < bestIndex)) {
                bestIndex = index;
                bestSegment = segment;
            }
        }
        if (!bestSegment) {
            html += escapeHtml(rest);
            break;
        }
        html += escapeHtml(rest.slice(0, bestIndex));
        html += `<span class="${bestSegment.className}">${escapeHtml(bestSegment.text)}</span>`;
        rest = rest.slice(bestIndex + bestSegment.text.length);
    }
    return html;
};

const activePositiveContext = computed(() =>
    scratchpadStore.hasActivePositive ? normalizeScratchpadSegment(scratchpadStore.activePositiveText) : ''
);

const activeNegativeContext = computed(() =>
    scratchpadStore.hasActiveNegative ? normalizeScratchpadSegment(scratchpadStore.activeNegativeText) : ''
);

const formattedPreviewPrompt = computed(() =>
    highlightSegments(previewPrompt.value, [
        { text: activePositiveContext.value, className: 'highlight-scratchpad' },
        { text: store.config.prompt, className: 'highlight' },
    ])
);

const formattedPreviewNegative = computed(() =>
    highlightSegments(previewNegative.value, [
        { text: activeNegativeContext.value, className: 'highlight-scratchpad' },
        { text: store.config.negative, className: 'highlight' },
    ])
);
</script>

<template>
    <div class="control-panel-content">
        <!-- Cascading Provider + Settings Shell (Scales to N backends inside 20rem) -->
        <div class="provider-block">
            <label for="image-provider" class="field-label">Image provider</label>
            <div class="row">
                <Select v-model="store.config.provider" :options="providerOptions" optionLabel="label"
                    optionValue="value" inputId="image-provider" class="flex-1" data-testid="provider-switcher">
                    <template #option="slotProps">
                        <div class="model-option">
                            <span>{{ slotProps.option.label }}</span>
                            <span class="hint">{{ slotProps.option.badge }}</span>
                        </div>
                    </template>
                </Select>
                <Button icon="pi pi-cog" v-tooltip.top="'Manage Providers & Models'" severity="secondary" size="small"
                    @click="openActiveProviderSettings" data-testid="open-provider-settings"
                    aria-label="Manage providers and models" />
            </div>
            <div class="provider-subtitle" data-testid="provider-subtitle">
                <template v-if="isMossProvider">
                    Private HF Gradio Space · {{ mossStore.activeProfile.name }} ({{ mossStore.endpointHost }})
                </template>
                <template v-else-if="isPollinationsProvider">
                    Pollinations Direct (gen.pollinations.ai · {{ pollinationsStore.effectiveModelId }})
                </template>
                <template v-else-if="isFreellmProvider">
                    FreeLLMAPI ({{ freellmStore.endpointHost }} · {{ freellmStore.effectiveModelId }})
                </template>
                <template v-else>
                    {{ proxyEndpointHint }}
                </template>
            </div>
        </div>

        <!-- Scoped Model Selector + Language / Ping -->
        <template v-if="!isMossProvider && !isPollinationsProvider && !isFreellmProvider">
            <div class="row">
                <Select v-model="store.config.model" :options="modelOptions" optionLabel="label" optionValue="value"
                    :filter="modelOptions.length > 6" placeholder="Model" class="flex-1"
                    data-testid="proxy-model-select" @change="onProxyModelChange">
                    <template #option="slotProps">
                        <div class="model-option">
                            <span>{{ slotProps.option.label }}</span>
                            <div class="model-meta">
                                <Tag v-if="slotProps.option.supportsImageInput" value="Ref Img" severity="info"
                                    class="new-tag" />
                                <Tag v-if="slotProps.option.sfwOnly" value="SFW" severity="warn" class="new-tag" />
                                <Tag v-else-if="slotProps.option.isNew" value="NEW" severity="success" class="new-tag" />
                                <Tag v-if="slotProps.option.isCustom" value="CUSTOM" severity="info" class="new-tag" />
                            </div>
                        </div>
                    </template>
                </Select>
                <Button @click="toggleLanguagePopover" severity="secondary" text class="language-trigger-btn"
                    v-tooltip.top="'Prompt language'">
                    <img :src="`https://flagcdn.com/w40/${currentLanguage.flag}.png`" :alt="currentLanguage.label"
                        class="current-flag-icon" />
                </Button>
            </div>

            <div v-if="selectedColabOrigin" class="status-strip" data-testid="colab-status-bar">
                <Tag :value="`COLAB: ${selectedColabHealth.toUpperCase()}`" :severity="colabStatusSeverity" class="new-tag" />
                <div class="flex-1"></div>
                <Button icon="pi pi-heart" label="Check" size="small" severity="secondary" text
                    :loading="selectedColabHealth === 'checking'" @click="checkSelectedColabHealth" />
                <Button v-if="selectedColabOrigin" icon="pi pi-play" label="Start" size="small"
                    severity="secondary" outlined :disabled="isColabFreeTierMode || modelsStore.colabStartingAll"
                    :loading="modelsStore.colabStartingAll"
                    v-tooltip.top="isColabFreeTierMode ? 'Disabled on Colab Free Tier (use Notebook Handoff below)' : 'Start Colab :2504 bridge'"
                    @click="startColab" />
                <Button v-if="anyColabActive" icon="pi pi-stop" label="Stop" size="small" severity="danger" text
                    @click="stopColab" />
            </div>
            <div v-if="selectedColabOrigin && anyColabActive || isColabFreeTierMode" class="colab-handoff-strip"
                data-testid="colab-handoff-strip">
                <template v-if="isColabFreeTierMode">
                    <div class="handoff-row">
                        <Tag value="FREE TIER: NOTEBOOK" severity="info" class="new-tag" />
                        <div class="flex-1"></div>
                        <Button icon="pi pi-copy" label="Prepare Params" size="small" severity="secondary" outlined
                            data-testid="colab-handoff-btn" @click="prepareHandoffAndCopy(true)" />
                        <Button icon="pi pi-upload" label="Import PNG" size="small" severity="secondary" text
                            data-testid="colab-import-btn" @click="handleImportColabPng" />
                    </div>
                    <details v-if="store.lastColabHandoff && store.lastColabHandoff.modelId === store.config.model"
                        class="handoff-preview" data-testid="colab-handoff-preview" open>
                        <summary class="hint">{{ store.lastColabHandoff.cellTitle }}</summary>
                        <pre class="handoff-code">{{ store.lastColabHandoff.parametersText }}</pre>
                        <div class="handoff-notes">
                            <a :href="store.lastColabHandoff.notebookUrl" target="_blank" rel="noopener noreferrer"
                                class="handoff-link">Open Colab Notebook</a>
                            <span class="hint">{{ store.lastColabHandoff.notes[0] }}</span>
                        </div>
                    </details>
                </template>
            </div>
            <div v-if="selectedColabPort && modelsStore.colabLogs[selectedColabPort]" class="hint mono-status-line">
                {{ modelsStore.colabLogs[selectedColabPort] }}
            </div>
            <button
                v-if="isColabPepper0 && !modelsStore.civitaiTokenStatus.configured && isTauri()"
                type="button"
                class="colab-token-hint"
                data-testid="pepper0-civitai-hint"
                v-tooltip.top="'Configure CIVITAI_API_TOKEN in Local Colab settings'"
                @click="openModelManager('colab')"
            >
                <i class="pi pi-exclamation-triangle"></i>
                <span>Civitai token missing. Set in Local Colab settings</span>
            </button>
        </template>

        <!-- Pollinations Direct Model & Status -->
        <template v-else-if="isPollinationsProvider">
            <div class="row" data-testid="pollinations-model-row">
                <Select v-model="pollinationsStore.modelId" :options="pollinationsStore.availableModels"
                    optionLabel="name" optionValue="id" :filter="pollinationsStore.availableModels.length > 6"
                    placeholder="Pollinations Model" class="flex-1" data-testid="pollinations-model-select">
                    <template #option="slotProps">
                        <div class="model-option">
                            <span>{{ slotProps.option.name }}</span>
                            <Tag v-if="slotProps.option.supportsImageInput" value="Ref Img" severity="info"
                                class="new-tag" />
                        </div>
                    </template>
                </Select>
                <Button @click="toggleLanguagePopover" severity="secondary" text class="language-trigger-btn"
                    v-tooltip.top="'Prompt language'">
                    <img :src="`https://flagcdn.com/w40/${currentLanguage.flag}.png`" :alt="currentLanguage.label"
                        class="current-flag-icon" />
                </Button>
            </div>
            <div class="status-strip" data-testid="pollinations-status-bar">
                <Tag :value="pollinationsStore.tokenStatus.configured ? 'Key OK' : 'No Key'"
                    :severity="pollinationsStore.tokenStatus.configured ? 'success' : 'warn'" class="new-tag" />
                <Tag :value="pollinationsStore.safeMode ? 'safe=true' : 'safe=false'"
                    :severity="pollinationsStore.safeMode ? 'warn' : 'info'" class="new-tag" />
                <div class="flex-1"></div>
                <Button :label="pollinationsStore.safeMode ? 'Strict' : 'Unfiltered'" size="small" severity="secondary"
                    text @click="pollinationsStore.safeMode = !pollinationsStore.safeMode"
                    v-tooltip.top="'Toggle Pollinations safe parameter'" />
                <Button icon="pi pi-refresh" size="small" severity="secondary" text
                    :loading="pollinationsStore.isRefreshingModels"
                    v-tooltip.top="'Refresh Pollinations Models'" @click="pollinationsStore.refreshModels()" />
            </div>
        </template>

        <!-- FreeLLMAPI Model & Cached Catalog Status -->
        <template v-else-if="isFreellmProvider">
            <div class="row" data-testid="freellm-model-row">
                <Select v-model="freellmStore.selectedModelId" :options="freellmStore.modelOptions"
                    optionLabel="displayName" optionValue="modelId"
                    :filter="freellmStore.modelOptions.length > 6" placeholder="FreeLLMAPI Model" class="flex-1">
                    <template #option="slotProps">
                        <div class="model-option">
                            <span>{{ slotProps.option.displayName }}</span>
                            <Tag :value="slotProps.option.platform" severity="info" class="new-tag" />
                        </div>
                    </template>
                </Select>
                <Button @click="toggleLanguagePopover" severity="secondary" text class="language-trigger-btn"
                    v-tooltip.top="'Prompt language'">
                    <img :src="`https://flagcdn.com/w40/${currentLanguage.flag}.png`" :alt="currentLanguage.label"
                        class="current-flag-icon" />
                </Button>
            </div>
            <div class="status-strip" data-testid="freellm-status-bar">
                <Tag :value="freellmStore.tokenStatus.configured ? 'Key OK' : 'No Key'"
                    :severity="freellmStore.tokenStatus.configured ? 'success' : 'warn'" class="new-tag" />
                <span class="hint">{{ freellmStore.cachedModels.length }} cached</span>
                <div class="flex-1"></div>
                <Button label="Sync / Keys" size="small" severity="secondary" text
                    @click="openModelManager('freellm')" />
            </div>
        </template>

        <!-- HF Spaces Profile & Status -->
        <template v-else>
            <div class="row" data-testid="hf-profile-picker-row">
                <Select :modelValue="mossStore.selectedProfileId"
                    @update:modelValue="(id: string) => mossStore.selectProfile(id)" :options="mossStore.profiles"
                    optionLabel="name" optionValue="id" class="flex-1" />
                <Button icon="pi pi-wifi" size="small" severity="secondary" text :loading="mossStore.isPinging"
                    v-tooltip.top="'Ping HF Space'" @click="mossStore.pingSpace()" />
            </div>
            <div class="status-strip" data-testid="moss-status-bar">
                <Tag :value="mossStore.spaceStatus.toUpperCase()" :severity="mossStatusSeverity" class="new-tag" />
                <Tag :value="mossStore.tokenStatus.configured ? 'Token OK' : 'No Token'"
                    :severity="mossStore.tokenStatus.configured ? 'success' : 'warn'" class="new-tag" />
                <div class="flex-1"></div>
                <Button label="HF Settings" size="small" severity="secondary" text
                    @click="openModelManager('moss')" data-testid="open-moss-settings" />
            </div>
        </template>

        <!-- Shared Language Popover -->
        <Popover ref="languagePopover">
            <div class="language-options-grid">
                <button v-for="lang in languageOptions" :key="lang.code" type="button" class="lang-option"
                    :class="{ active: store.config.language === lang.code }" :aria-pressed="store.config.language === lang.code"
                    @click="selectLanguage(lang.code)">
                    <img :src="`https://flagcdn.com/w20/${lang.flag}.png`" :alt="lang.label"
                        class="flag-icon-small" />
                    <span>{{ lang.label }}</span>
                </button>
            </div>
        </Popover>

        <!-- Prompts -->
        <div class="prompt-row">
            <Textarea v-model="store.config.prompt" rows="3" fluid class="prompt-input prompt-positive"
                data-testid="positive-prompt-input"
                :maxlength="isMossProvider ? 2000 : undefined"
                :placeholder="!isMossProvider && store.config.language !== 'en' ? `Prompt (auto translate ${currentLanguage.label} to EN)` : 'Prompt'" />
            <div class="side-actions">
                <Button icon="pi pi-expand" severity="secondary" size="small" v-tooltip.top="'Expand'"
                    @click="openPromptDialog('prompt')" class="action-btn" data-testid="expand-prompt-btn"
                    aria-label="Expand prompt" />
                <Button v-if="store.config.prompt" icon="pi pi-times" severity="secondary" text size="small"
                    class="action-btn clear-btn" @click="store.config.prompt = ''" aria-label="Clear prompt"
                    data-testid="clear-prompt-btn" />
            </div>
        </div>

        <!-- Prompt improvement: optional, explicit, and independent of the image model selector. -->
        <ImprovePromptHost />

        <!-- Negative: collapsed by default so the Create column stays short. -->
        <details class="collapsible-section">
            <summary class="collapsible-summary">
                <i class="pi pi-chevron-right collapsible-chevron" aria-hidden="true"></i>
                <span>Negative prompt</span>
            </summary>
            <div class="collapsible-body">
                <div class="prompt-row" :class="{ 'dimmed-field': (isMossProvider && mossCfgLocked) || isFreellmProvider }">
                    <Textarea v-model="store.config.negative" rows="2" fluid class="prompt-input"
                        data-testid="negative-prompt-input"
                        :maxlength="isMossProvider ? 2000 : undefined"
                        :placeholder="isMossProvider && mossCfgLocked ? 'Negative (ignored in Draft/Fast mode)' : isFreellmProvider ? 'Negative (ignored by FreeLLMAPI)' : 'Negative'" />
                    <div class="side-actions">
                        <Button icon="pi pi-expand" severity="secondary" size="small" v-tooltip.top="'Expand'"
                            @click="openPromptDialog('negative')" class="action-btn"
                            aria-label="Expand negative prompt" data-testid="expand-negative-prompt-btn" />
                        <Button v-if="store.config.negative" icon="pi pi-times" severity="secondary" text size="small"
                            class="action-btn clear-btn" @click="store.config.negative = ''"
                            aria-label="Clear negative prompt" data-testid="clear-negative-prompt-btn" />
                    </div>
                </div>
            </div>
        </details>

        <!-- Sample images folder: shown only for models that accept reference images -->
        <div v-if="sampleImageCapability.supported" class="sample-block" data-testid="sample-folder-control">
            <div class="sample-line">
                <Button icon="pi pi-folder-open" severity="secondary" text size="small" class="sample-icon-btn"
                    aria-label="Select sample images folder" v-tooltip.top="'Select a folder of reference images'"
                    :loading="store.sampleFolderLoading" data-testid="sample-folder-pick-btn"
                    @click="pickSampleFolder" />
                <span class="sample-summary" :class="{ empty: !store.sampleFolderPath }"
                    :title="store.sampleFolderPath || 'No folder selected'" data-testid="sample-folder-summary">
                    <template v-if="store.sampleFolderPath">
                        <span class="sample-name">{{ sampleFolderName }}</span>
                        <span class="sample-count tabular" data-testid="sample-folder-count">{{ sampleCountLabel }}</span>
                    </template>
                    <template v-else>Sample Folder (Optional)</template>
                </span>
                <span class="sample-cap tabular" data-testid="sample-folder-cap-badge">{{ sampleCapabilityLabel }}</span>
                <Button v-if="store.sampleFolderPath" icon="pi pi-times" severity="secondary" text size="small"
                    class="sample-icon-btn clear-btn" aria-label="Clear sample folder"
                    v-tooltip.top="'Clear sample folder'" data-testid="sample-folder-clear-btn"
                    @click="store.clearSampleFolder()" />
            </div>

            <div v-if="store.sampleFolderFiles.length > 0" class="sample-sub">
                <div v-if="showSampleFeedMode" class="sample-segmented" role="group" aria-label="Sample feed mode"
                    data-testid="sample-feed-mode">
                    <button type="button" :class="{ active: store.sampleFeedMode === 'round-robin' }"
                        :aria-pressed="store.sampleFeedMode === 'round-robin'"
                        @click="store.setSampleFeedMode('round-robin')">Rotate (1/img)</button>
                    <button type="button" :class="{ active: store.sampleFeedMode === 'multi-ref' }"
                        :aria-pressed="store.sampleFeedMode === 'multi-ref'"
                        @click="store.setSampleFeedMode('multi-ref')">Pack ({{ samplePackCount }}/call)</button>
                </div>
                <span class="sample-hint" data-testid="sample-folder-feed-hint">{{ sampleFeedHint }}</span>
            </div>

            <div v-if="store.sampleFolderError" class="sample-error" role="alert"
                data-testid="sample-folder-error">
                {{ store.sampleFolderError }}
            </div>
        </div>

        <!-- Art Style: a client-side prompt template, so every provider can use it -->
        <details class="collapsible-section">
            <summary class="collapsible-summary">
                <i class="pi pi-chevron-right collapsible-chevron" aria-hidden="true"></i>
                <span>Style</span>
            </summary>
            <div class="collapsible-body">
                <div class="row">
                    <Button :label="store.config.artStyle" icon="pi pi-palette" severity="secondary"
                        class="flex-1 style-trigger-btn" @click="toggleStylePicker" />
                    <Popover ref="stylePickerPopover">
                        <div class="style-picker-container">
                            <StylePicker v-model="store.config.artStyle" @select="onStyleSelect" />
                        </div>
                    </Popover>
                    <Button icon="pi pi-cog" v-tooltip.top="'Manage Styles'" severity="secondary" size="small"
                        @click="styleManagerVisible = true" />
                </div>
            </div>
        </details>

        <!-- Community Proxy / Pollinations / FreeLLMAPI Parameters -->
        <template v-if="!isMossProvider">
            <!-- Progressive disclosure keeps the Generate dock in view at 1024x720. -->
            <details class="advanced-settings" data-testid="advanced-settings">
                <summary class="advanced-summary">
                    <i class="pi pi-chevron-right adv-chevron" aria-hidden="true"></i>
                    <span>Advanced settings</span>
                </summary>
                <div class="advanced-body">
                    <!-- CFG (Community Proxy / Custom only) -->
                    <div class="row" v-if="!isPollinationsProvider && !isFreellmProvider">
                        <span class="hint param-label">CFG {{ store.config.guidanceScale }}</span>
                        <Slider v-model="store.config.guidanceScale" :min="1" :max="isColabMoss ? 10 : 20" :step="0.5" class="flex-1"
                            data-testid="pepper0-cfg-slider" />
                    </div>

                    <!-- Pepper0 / Colab JANKU v5 Parameters -->
                    <template v-if="isColabPepper0">
                        <div class="row">
                            <span class="hint param-label">Steps {{ store.config.steps ?? 30 }}</span>
                            <Slider v-model="pepper0Steps" :min="10" :max="50" :step="1" class="flex-1"
                                data-testid="pepper0-steps-slider" />
                        </div>

                        <div class="row">
                            <span class="hint param-label">LoRA {{ (store.config.loraStrength ?? 0.7).toFixed(2) }}</span>
                            <Slider v-model="pepper0LoraStrength" :min="0" :max="1.2" :step="0.05" class="flex-1"
                                data-testid="pepper0-lora-slider" />
                        </div>
                    </template>

                    <!-- MOSS-Image Colab Parameters (ComfyUI workflow capabilities) -->
                    <template v-else-if="isColabMoss">
                        <div class="row">
                            <span class="hint param-label">Variant</span>
                            <SelectButton v-model="mossColabVariant" :options="mossVariantOptions"
                                optionLabel="label" optionValue="value" :allowEmpty="false" size="small" fluid
                                aria-label="MOSS variant" data-testid="moss-colab-variant" />
                        </div>

                        <div class="row">
                            <span class="hint param-label">Steps {{ store.config.steps ?? 30 }}</span>
                            <Slider v-model="pepper0Steps" :min="10" :max="50" :step="1" class="flex-1"
                                data-testid="moss-colab-steps-slider" />
                        </div>

                        <div class="row">
                            <span class="hint param-label">Sampler</span>
                            <Select v-model="mossColabSampler" :options="[...MOSS_COLAB_SAMPLERS]" fluid
                                aria-label="MOSS sampler" data-testid="moss-colab-sampler" />
                        </div>

                        <div class="row">
                            <span class="hint param-label">Scheduler</span>
                            <Select v-model="mossColabScheduler" :options="[...MOSS_COLAB_SCHEDULERS]" fluid
                                aria-label="MOSS scheduler" data-testid="moss-colab-scheduler" />
                        </div>

                        <div class="row pepper0-trigger-row">
                            <Checkbox v-model="mossColabEnableSlg" :binary="true" inputId="mossColabSlg"
                                :disabled="isMossColabEditMode" data-testid="moss-colab-slg" />
                            <label for="mossColabSlg" class="hint pepper0-trigger-label">
                                Skip Layer Guidance (L22)
                                <template v-if="isMossColabEditMode"> · off in Edit</template>
                            </label>
                        </div>

                        <div class="moss-colab-lora-box" data-testid="moss-colab-lora-box">
                            <div class="row">
                                <span class="hint param-label">Colab LoRA</span>
                                <InputText v-model="mossColabLoraFilename" class="flex-1 mono-status-line"
                                    placeholder="None or filename.safetensors on Colab"
                                    aria-label="MOSS Colab LoRA filename" data-testid="moss-colab-lora-input" />
                                <Button size="small" severity="secondary" text
                                    :label="mossColabLoraFilename === COLAB_MOSS_DEFAULT_EDIT_LORA ? 'None' : 'Edit LoRA'"
                                    data-testid="moss-colab-lora-preset-btn"
                                    @click="mossColabLoraFilename = mossColabLoraFilename === COLAB_MOSS_DEFAULT_EDIT_LORA ? 'None' : COLAB_MOSS_DEFAULT_EDIT_LORA" />
                            </div>
                            <div v-if="mossColabLoraError" class="sample-error" role="alert" data-testid="moss-colab-lora-error">
                                {{ mossColabLoraError }}
                            </div>
                            <div class="row">
                                <span class="hint param-label">LoRA {{ (store.config.loraStrength ?? 1.0).toFixed(2) }}</span>
                                <Slider v-model="pepper0LoraStrength" :min="0" :max="2.0" :step="0.05" class="flex-1"
                                    data-testid="moss-colab-lora-strength" />
                            </div>
                        </div>
                    </template>

                    <!-- Count -->
                    <div class="row">
                        <label for="count" class="hint param-label" style="cursor: pointer;">Count {{
                            store.config.count }}</label>
                        <Slider v-model="store.config.count" :min="1" :max="isPollinationsProvider || isFreellmProvider ? 8 : 30"
                            :step="1" class="flex-1" />
                    </div>

                    <!-- Seed -->
                    <div class="row" v-if="!isFreellmProvider">
                        <Checkbox v-model="store.config.useSeed" :binary="true" inputId="useSeed" />
                        <label for="useSeed" class="hint" style="cursor: pointer; min-width: 2rem;">Seed</label>
                        <InputNumber v-model="store.config.seed" :disabled="!store.config.useSeed" :useGrouping="false"
                            :placeholder="store.config.useSeed ? '' : 'Random'" class="flex-1" />
                    </div>

                    <!-- Auto pepper0 trigger -->
                    <div v-if="isColabPepper0" class="row pepper0-trigger-row">
                        <Checkbox v-model="pepper0AutoTrigger" :binary="true" inputId="pepper0AutoTrigger"
                            data-testid="pepper0-auto-trigger" />
                        <label for="pepper0AutoTrigger" class="hint pepper0-trigger-label">
                            Auto <code>pepper0</code> trigger
                        </label>
                    </div>
                </div>
            </details>

            <div v-if="isPollinationsProvider && pollinationsBlockReason" class="moss-block-text" role="alert"
                data-testid="pollinations-block-banner">
                <i class="pi pi-exclamation-triangle" aria-hidden="true"></i>
                <span>{{ pollinationsBlockReason }}</span>
            </div>
            <div v-if="isFreellmProvider && freellmBlockReason" class="moss-block-text" role="alert"
                data-testid="freellm-block-banner">
                <i class="pi pi-exclamation-triangle" aria-hidden="true"></i>
                <span>{{ freellmBlockReason }}</span>
            </div>

            <!-- Dimensions & Generate: docked so the primary action stays in view. -->
            <div class="action-dock">
                <div class="row">
                    <div class="button-group" role="group" aria-label="Aspect ratio">
                        <Button icon="pi pi-mobile" @click="store.config.width = 768; store.config.height = 1024"
                            v-tooltip.top="'Portrait'" severity="secondary" size="small" aria-label="Portrait"
                            :outlined="!(store.config.width === 768 && store.config.height === 1024)" />
                        <Button icon="pi pi-stop" @click="store.config.width = 1024; store.config.height = 1024"
                            v-tooltip.top="'Square'" severity="secondary" size="small" aria-label="Square"
                            :outlined="!(store.config.width === 1024 && store.config.height === 1024)" />
                        <Button icon="pi pi-tablet" @click="store.config.width = 1024; store.config.height = 768"
                            v-tooltip.top="'Landscape'" severity="secondary" size="small" aria-label="Landscape"
                            :outlined="!(store.config.width === 1024 && store.config.height === 768)" />
                    </div>
                    <div class="flex-1" style="display: flex; gap: 0.5rem">
                        <Button icon="pi pi-lightbulb" severity="warn" v-tooltip.top="'Random Prompt'"
                            aria-label="Random prompt" :loading="isRandomizing" @click="generateRandomPrompt" />
                        <Button :label="store.isGenerating ? 'Generating…' : 'Generate'" icon="pi pi-bolt" @click="generate" :loading="store.isGenerating"
                            :disabled="!store.isGenerating && ((isPollinationsProvider && pollinationsBlockReason !== null) || (isFreellmProvider && freellmBlockReason !== null))"
                            fluid class="flex-1" data-testid="generate-btn" />
                        <Button v-if="store.isGenerating" icon="pi pi-times" severity="danger" outlined
                            v-tooltip.top="'Stop / Reset Generation'" aria-label="Cancel generation"
                            @click="cancelGeneration" />
                    </div>
                </div>
            </div>
        </template>

        <!-- HF Spaces Parameters -->
        <template v-else>
            <details class="advanced-settings" data-testid="advanced-settings-moss">
                <summary class="advanced-summary">
                    <i class="pi pi-chevron-right adv-chevron" aria-hidden="true"></i>
                    <span>Advanced settings</span>
                </summary>
                <div class="advanced-body">
                    <div class="row" v-if="!mossStore.isGenericProfile" data-testid="moss-controls">
                        <SelectButton :modelValue="mossStore.mode" @update:modelValue="mossStore.setMode"
                            :options="mossModeOptions" optionLabel="label" optionValue="value" :allowEmpty="false"
                            size="small" fluid />
                    </div>

                    <div class="row">
                        <span class="hint param-label">Steps {{ mossStore.steps }}</span>
                        <Slider :modelValue="mossStore.steps" @update:modelValue="(v: number | number[]) => mossStore.setSteps(Array.isArray(v) ? v[0] : v)"
                            :min="mossStepsRange.min" :max="mossStepsRange.max" :step="1" :disabled="mossStepsRange.locked"
                            class="flex-1" />
                    </div>

                    <div class="row">
                        <span class="hint param-label">CFG {{ mossStore.cfg.toFixed(1) }}</span>
                        <Slider :modelValue="mossStore.cfg" @update:modelValue="(v: number | number[]) => mossStore.setCfg(Array.isArray(v) ? v[0] : v)"
                            :min="mossStore.isGenericProfile ? 0 : 1" :max="mossStore.isGenericProfile ? 20 : 15"
                            :step="mossStore.isGenericProfile ? 0.5 : 0.1" :disabled="mossCfgLocked" class="flex-1" />
                    </div>

                    <div class="row" v-if="!mossStore.isGenericProfile">
                        <span class="hint param-label">Batch {{ mossStore.batch }}</span>
                        <Slider :modelValue="mossStore.batch" @update:modelValue="(v: number | number[]) => mossStore.setBatch(Array.isArray(v) ? v[0] : v)"
                            :min="1" :max="4" :step="1" class="flex-1" />
                    </div>

                    <div class="row">
                        <div class="button-group" role="group" aria-label="Image size presets">
                            <Button v-for="preset in MOSS_DIMENSION_PRESETS" :key="preset.label"
                                :label="`${preset.width}x${preset.height}`" size="small" severity="secondary"
                                :outlined="!(mossStore.width === preset.width && mossStore.height === preset.height)"
                                class="moss-dim-btn"
                                @click="mossStore.setDimensions(preset.width, preset.height)" />
                        </div>
                    </div>

                    <div class="row">
                        <InputNumber :modelValue="mossStore.width"
                            @update:modelValue="(v: number | null) => mossStore.setDimensions(v ?? mossStore.width, mossStore.height)"
                            :min="256" :max="2048" :step="16" :useGrouping="false" size="small" fluid
                            aria-label="Width" />
                        <span class="hint">x</span>
                        <InputNumber :modelValue="mossStore.height"
                            @update:modelValue="(v: number | null) => mossStore.setDimensions(mossStore.width, v ?? mossStore.height)"
                            :min="256" :max="2048" :step="16" :useGrouping="false" size="small" fluid
                            aria-label="Height" />
                    </div>

                    <div class="row">
                        <Checkbox v-model="mossUseSeed" :binary="true" inputId="mossUseSeed" />
                        <label for="mossUseSeed" class="hint" style="cursor: pointer; min-width: 2rem;">Seed</label>
                        <InputNumber v-model="mossSeedValue" :disabled="!mossUseSeed" :min="0" :max="MOSS_SEED_MAX"
                            :useGrouping="false" :placeholder="mossUseSeed ? '' : 'Random (-1)'" size="small"
                            class="flex-1" aria-label="Seed" />
                    </div>

                    <div class="moss-estimate-box" data-testid="moss-estimate-box">
                        <div class="hint">
                            Client estimate: ~{{ mossStore.reservationSeconds }}s GPU · Quota:
                            {{ mossStore.activeLedger.usedSeconds }}/{{ mossStore.quotaBudgetSeconds }}s
                        </div>
                        <div v-if="mossStore.ledgerLowWarning" class="moss-warn-text" role="status">
                            <i class="pi pi-exclamation-triangle" aria-hidden="true"></i>
                            <span>Low local estimate remaining ({{ mossStore.ledgerRemainingSeconds }}s left).</span>
                        </div>
                        <div v-if="mossStore.progressMessage" class="moss-progress-text" role="status" aria-live="polite">
                            {{ mossStore.progressMessage }}
                        </div>
                    </div>
                </div>
            </details>

            <div v-if="mossBlockReason" class="moss-block-text" role="alert" data-testid="moss-block-banner">
                <i class="pi pi-exclamation-triangle" aria-hidden="true"></i>
                <span>{{ mossBlockReason }}</span>
            </div>

            <div class="action-dock">
                <div class="row">
                    <Button :label="store.isGenerating ? 'Generating…' : 'Generate'" icon="pi pi-bolt" @click="generate" :loading="store.isGenerating"
                        :disabled="!store.isGenerating && mossBlockReason !== null" fluid class="flex-1"
                        data-testid="moss-generate-btn" />
                    <Button v-if="store.isGenerating" label="Cancel" icon="pi pi-times" severity="danger" outlined
                        @click="cancelGeneration" data-testid="moss-cancel-btn" />
                </div>
            </div>
        </template>

        <!-- Style Manager Dialog -->
        <StyleManager v-model:visible="styleManagerVisible" />

        <!-- Model Manager Dialog -->
        <ModelManager v-model:visible="modelManagerVisible" :initialTab="modelManagerTab" />

        <!-- Prompt Expand Dialog -->
        <Dialog v-model:visible="promptDialogVisible" header="Edit Prompt & Preview" modal maximizable
            class="prompt-edit-dialog" @show="onDialogShow"
            :contentStyle="{ width: '80vw', height: '80vh', display: 'flex', flexDirection: 'column' }">
            <template #header>
                <div class="dialog-header-content">
                    <span class="p-dialog-title">Edit Prompt & Preview</span>
                    <div class="header-style-selector">
                        <Button :label="store.config.artStyle" icon="pi pi-palette" severity="secondary" size="small"
                            class="style-trigger-btn header-btn" @click="toggleDialogStylePicker" />
                        <Popover ref="dialogStylePickerPopover">
                            <div class="style-picker-container">
                                <StylePicker v-model="store.config.artStyle" @select="onDialogStyleSelect" />
                            </div>
                        </Popover>
                    </div>
                </div>
            </template>

            <div class="dialog-grid">
                <!-- Row 1: Headers -->
                <div class="grid-col-left dialog-label">Prompt</div>
                <div class="grid-col-right dialog-label preview-label-text">Final Prompt Preview</div>

                <!-- Row 2: Prompt Content -->
                <div class="grid-col-left">
                    <Textarea ref="promptInputRef" v-model="store.config.prompt" class="expanded-textarea" fluid
                        :placeholder="store.config.language !== 'en' ? `Prompt (tự dịch từ ${currentLanguage.label} sang EN)` : 'Enter your prompt here...'" />
                </div>
                <div class="grid-col-right">
                    <div class="preview-box" v-html="formattedPreviewPrompt"></div>
                </div>

                <!-- Row 3: Headers -->
                <div class="grid-col-left dialog-label">Negative</div>
                <div class="grid-col-right dialog-label preview-label-text">Final Negative Preview</div>

                <!-- Row 4: Negative Content -->
                <div class="grid-col-left">
                    <Textarea ref="negativeInputRef" v-model="store.config.negative" class="expanded-textarea small"
                        fluid placeholder="Negative prompt..." />
                </div>
                <div class="grid-col-right">
                    <div class="preview-box small" v-html="formattedPreviewNegative"></div>
                </div>
            </div>

            <template #footer>
                <Button label="Done" icon="pi pi-check" @click="promptDialogVisible = false" />
            </template>
        </Dialog>
    </div>
</template>

<style scoped>
.control-panel-content {
    display: flex;
    flex-direction: column;
    gap: 0.38rem;
    min-width: 0;
    width: 100%;
    overflow-x: hidden;
}

.row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
}

.flex-1 {
    flex: 1;
    min-width: 0;
}

.hint {
    font-size: 0.75rem;
    color: var(--app-text-subtle);
}

.model-option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
}

.model-meta {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

.new-tag {
    font-size: 0.5rem;
    padding: 0.1rem 0.3rem;
}

.price-hint {
    font-size: 0.7rem;
    color: var(--app-text-subtle);
}

.cfg-control {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 5rem;
}

.cfg-slider {
    width: 100%;
}

.dim-text {
    font-size: 0.875rem;
    color: var(--app-text-subtle);
}

.count-input {
    width: 4rem;
}

.prompt-row {
    display: flex;
    gap: 0.25rem;
    align-items: flex-start;
}

.prompt-input {
    flex: 1;
    min-width: 0;
    /* 2 rows at 0.8rem/1.3 with 0.35rem padding and a 1px border */
    max-height: 3rem;
    overflow-y: auto;
    scrollbar-width: none;
    resize: none !important;
    font-size: 0.8rem;
    line-height: 1.3;
    padding: 0.35rem 0.5rem;
}

/* Positive prompt breathes at 3 rows; negative stays a 2-row strip. */
.prompt-input.prompt-positive {
    max-height: 4rem;
}

.prompt-input::-webkit-scrollbar {
    display: none;
}

.side-actions {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    flex-shrink: 0;
}

.action-btn {
    width: 2rem !important;
    height: 1.5rem !important;
    min-width: 0 !important;
    padding: 0 !important;
}

.clear-btn {
    color: var(--app-text-subtle) !important;
}

.clear-btn:hover {
    color: var(--app-danger) !important;
    background: transparent !important;
}

.language-selector {
    flex-shrink: 0;
}

.current-flag-icon {
    width: 1.75rem;
    height: auto;
    display: block;
    border-radius: 2px;
}

.language-trigger-btn {
    padding: 0.25rem 0.5rem !important;
}

.language-options-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 0.25rem;
    padding: 0.25rem;
    min-width: 250px;
}

.lang-option {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    padding: 0.5rem 0.75rem;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--app-text);
    text-align: left;
    cursor: pointer;
    transition: background-color 0.15s, color 0.15s;
    font-size: 0.9rem;
}

.lang-option:hover {
    background: var(--app-elevated);
}

.lang-option.active {
    background: var(--app-accent-soft);
    color: var(--app-accent);
}

.flag-icon-small {
    width: 1.25rem;
    height: auto;
    border-radius: 2px;
}

.prompt-edit-dialog {
    width: 80vw;
    max-width: 1400px;
    height: 80vh;
}

/* Dialog Header Customization */
.dialog-header-content {
    display: flex;
    align-items: center;
    width: 100%;
    position: relative;
    padding-right: 2rem;
    /* Make space for close button which is absolute usually, or just to be safe */
}

.header-style-selector {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    z-index: 10;
}

.header-btn {
    font-size: 0.85rem;
    padding: 0.25rem 0.75rem !important;
}

/* Dialog Grid Layout */
.dialog-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: auto 1fr auto auto;
    /* Removed the first 'auto' row */
    gap: 0.5rem 1rem;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-right: 0.5rem;
}

.grid-full-width {
    grid-column: 1 / -1;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin-bottom: 1rem;
}

.style-select-row {
    max-width: 400px;
}

.dialog-style-btn {
    width: 100%;
}

.style-picker-container {
    width: 600px;
    padding: 0.5rem;
}

.style-trigger-btn {
    justify-content: flex-start;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    border: 1px solid var(--app-border) !important;
    background: var(--app-card) !important;
    color: var(--app-text) !important;
    padding: 0.5rem 0.75rem !important;
}

.style-trigger-btn:hover {
    border-color: var(--app-accent) !important;
}

.grid-col-left {
    grid-column: 1;
}

.grid-col-right {
    grid-column: 2;
}

.dialog-label {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--app-text-muted);
    margin-bottom: 0.25rem;
}

.preview-label-text {
    color: var(--app-accent);
}

/* Textareas and Boxes */
.expanded-textarea {
    height: 100% !important;
    resize: none;
    font-family: monospace;
}

.expanded-textarea.small {
    min-height: 8rem;
    height: auto !important;
}

.preview-box {
    background: var(--app-panel);
    color: var(--app-text);
    border: 1px solid var(--app-border);
    padding: 0.75rem;
    border-radius: 6px;
    font-family: monospace;
    font-size: 0.85rem;
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
    height: 100%;
    min-height: 100px;
    overflow-y: auto;
}

.preview-box.small {
    min-height: 8rem;
    height: auto;
}

@media (max-width: 768px) {
    .dialog-grid {
        grid-template-columns: 1fr;
        grid-template-rows: auto;
        display: flex;
        flex-direction: column;
        gap: 1rem;
    }

    .grid-col-left,
    .grid-col-right {
        grid-column: 1;
    }

    .expanded-textarea {
        height: 15rem !important;
    }

    .header-style-selector {
        position: static;
        transform: none;
        margin-left: auto;
    }
}

:deep(.highlight) {
    color: var(--app-accent);
    font-weight: bold;
    background-color: var(--app-accent-soft);
    border-radius: 4px;
    padding: 0 4px;
}

:deep(.highlight-scratchpad) {
    color: var(--app-accent);
    font-weight: 600;
    background-color: var(--app-accent-soft);
    border-radius: 4px;
    padding: 0 4px;
    box-shadow: inset 0 0 0 1px var(--app-accent-border);
}

/* Sample images folder: capability-gated reference feed */
.sample-block {
    display: flex;
    flex-direction: column;
    gap: 0.22rem;
    min-width: 0;
    padding: 0.28rem 0.4rem;
    border: 1px solid var(--app-border);
    border-radius: 6px;
    background: var(--app-panel);
}

.sample-line {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
}

.sample-icon-btn {
    width: 1.6rem !important;
    height: 1.35rem !important;
    min-width: 0 !important;
    padding: 0 !important;
    flex-shrink: 0;
}

.sample-summary {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    flex: 1;
    min-width: 0;
    font-size: 0.72rem;
    color: var(--app-text-muted);
    white-space: nowrap;
    overflow: hidden;
}

.sample-summary.empty {
    opacity: 0.8;
}

.sample-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.sample-count {
    flex-shrink: 0;
    padding: 0 0.3rem;
    border-radius: 999px;
    border: 1px solid var(--app-border);
    background: var(--app-elevated);
    font-size: 0.62rem;
    font-weight: 700;
    color: var(--app-text-muted);
}

.sample-cap {
    flex-shrink: 0;
    padding: 0.05rem 0.34rem;
    border-radius: 999px;
    border: 1px solid var(--app-accent-border);
    background: var(--app-accent-soft);
    font-size: 0.6rem;
    font-weight: 700;
    letter-spacing: 0.02em;
    color: var(--app-accent);
    white-space: nowrap;
}

.sample-sub {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.3rem 0.4rem;
    min-width: 0;
}

.sample-segmented {
    display: inline-flex;
    flex-shrink: 0;
    border: 1px solid var(--app-border);
    border-radius: 6px;
    overflow: hidden;
}

.sample-segmented button {
    padding: 0.1rem 0.4rem;
    border: none;
    background: transparent;
    color: var(--app-text-muted);
    font-size: 0.63rem;
    cursor: pointer;
}

.sample-segmented button:hover {
    background: var(--app-hover);
    color: var(--app-text);
}

.sample-segmented button.active {
    background: var(--app-accent);
    color: var(--app-accent-fg);
    font-weight: 600;
}

.sample-hint {
    min-width: 0;
    font-size: 0.64rem;
    line-height: 1.25;
    color: var(--app-text-muted);
}

.sample-error {
    font-size: 0.68rem;
    line-height: 1.3;
    color: var(--app-danger);
    background: var(--app-danger-soft);
    border: 1px solid var(--app-danger-border);
    border-radius: 6px;
    padding: 0.25rem 0.4rem;
}

.provider-block {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
}

.field-label {
    font-size: 0.7rem;
    font-weight: 700;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    color: var(--app-text-muted);
}

/* Secondary prompt/style controls stay collapsed until asked for. */
.collapsible-section {
    border-top: 1px solid var(--app-border);
    min-width: 0;
}

.collapsible-summary {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.45rem 0.1rem;
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--app-text);
    cursor: pointer;
    list-style: none;
}

.collapsible-summary::-webkit-details-marker {
    display: none;
}

.collapsible-summary:hover {
    color: var(--app-accent);
}

.collapsible-summary:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
    border-radius: 4px;
}

.collapsible-chevron {
    font-size: 0.62rem;
    transition: transform 0.15s ease;
}

.collapsible-section[open] .collapsible-chevron {
    transform: rotate(90deg);
}

.collapsible-body {
    padding: 0 0.1rem 0.4rem;
    min-width: 0;
}

.provider-subtitle {
    font-size: 0.7rem;
    color: var(--app-text-muted);
    line-height: 1.25;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.moss-status-row,
.status-strip {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.35rem;
    row-gap: 0.25rem;
    column-gap: 0.3rem;
    padding: 0.15rem 0.1rem;
    min-height: 1.65rem;
    min-width: 0;
}

.status-strip :deep(.p-button) {
    padding: 0.15rem 0.38rem !important;
    font-size: 0.72rem !important;
}

.mono-status-line {
    font-family: monospace;
    font-size: 0.68rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.dimmed-field {
    opacity: 0.72;
}

.moss-dim-btn {
    font-size: 0.7rem !important;
    padding: 0.2rem 0.38rem !important;
}

.moss-estimate-box {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    padding: 0.2rem 0.3rem;
    font-size: 0.68rem;
    line-height: 1.3;
    font-variant-numeric: tabular-nums;
    min-width: 0;
}

.button-group {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.25rem;
    min-width: 0;
}

.moss-warn-text {
    display: flex;
    align-items: flex-start;
    gap: 0.3rem;
    font-size: 0.72rem;
    color: var(--app-text);
}

.moss-warn-text i {
    color: var(--app-danger);
    font-size: 0.72rem;
    margin-top: 0.12rem;
}

.moss-block-text {
    display: flex;
    align-items: flex-start;
    gap: 0.35rem;
    font-size: 0.74rem;
    color: var(--app-danger);
    background: var(--app-danger-soft);
    border: 1px solid var(--app-danger-border);
    border-radius: 6px;
    padding: 0.3rem 0.45rem;
}

.moss-block-text i {
    margin-top: 0.1rem;
}

.moss-progress-text {
    font-size: 0.73rem;
    color: var(--app-accent);
}

.param-label {
    min-width: 4.5rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.pepper0-trigger-row {
    gap: 0.4rem;
}

.pepper0-trigger-label {
    cursor: pointer;
    color: var(--app-text-muted);
    user-select: none;
}

.pepper0-trigger-label code {
    font-size: 0.72rem;
    color: var(--app-accent);
}

.colab-token-hint {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    width: 100%;
    padding: 0.22rem 0.45rem;
    border-radius: 6px;
    border: 1px solid var(--app-border);
    background: var(--app-panel);
    color: var(--app-text-muted);
    font-size: 0.7rem;
    line-height: 1.25;
    text-align: left;
    cursor: pointer;
    min-width: 0;
}

.colab-token-hint i {
    color: var(--app-danger);
    flex-shrink: 0;
}

.colab-token-hint span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.colab-token-hint:hover {
    background: var(--app-hover);
    border-color: var(--app-border-strong);
}

/* Progressive disclosure for numeric/provider parameters. */
.advanced-settings {
    border: 1px solid var(--app-border);
    border-radius: 6px;
    background: var(--app-panel);
    min-width: 0;
}

.advanced-summary {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.38rem 0.55rem;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--app-text-muted);
    cursor: pointer;
    list-style: none;
}

.advanced-summary::-webkit-details-marker {
    display: none;
}

.advanced-summary:hover {
    color: var(--app-text);
}

.advanced-summary:focus-visible {
    outline: 2px solid var(--app-selected-border);
    outline-offset: 2px;
    border-radius: 6px;
}

.adv-chevron {
    font-size: 0.62rem;
    transition: transform 0.15s ease;
}

.advanced-settings[open] .adv-chevron {
    transform: rotate(90deg);
}

.advanced-body {
    display: flex;
    flex-direction: column;
    gap: 0.38rem;
    padding: 0.1rem 0.55rem 0.55rem;
    min-width: 0;
}

.colab-handoff-strip {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
}

.handoff-row {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
}

.handoff-preview {
    border: 1px solid var(--app-border);
    border-radius: 6px;
    background: var(--app-panel);
    padding: 0.35rem 0.45rem;
}

.handoff-code {
    margin: 0.3rem 0;
    max-height: 7.5rem;
    overflow: auto;
    font-size: 0.68rem;
    line-height: 1.35;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--app-text);
}

.handoff-notes {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
}

.handoff-link {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--app-accent);
}

.moss-colab-lora-box {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
}

/* Primary action stays visible while the control column scrolls. */
.action-dock {
    position: sticky;
    bottom: 0;
    z-index: 3;
    margin: 0 -0.75rem;
    padding: 0.45rem 0.75rem;
    background: var(--app-sidebar);
    border-top: 1px solid var(--app-border);
    box-shadow: 0 -4px 10px color-mix(in srgb, var(--app-text), transparent 90%);
}
</style>
