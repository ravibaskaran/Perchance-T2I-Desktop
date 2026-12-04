<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import {
    useModelsStore,
    MODEL_PRESETS,
    COLAB_PEPPER0_MODEL_ID,
    COLAB_MOSS_MODEL_ID,
    COLAB_PEPPER0_ORIGIN,
    COLAB_PEPPER0_PORT,
    getColabOrigin,
    isColabLocalUrl,
    type CustomModel,
    type ModelPreset,
    type ResponseOutputType,
} from '../stores/modelsStore';
import type { ColabExecutionMode } from '../utils/colabRegistry';
import { useMossStore, type HfSpaceProfileKind } from '../stores/mossStore';
import { usePollinationsStore } from '../stores/pollinationsStore';
import { useFreellmStore, DEFAULT_FREELLM_BASE_URL } from '../stores/freellmStore';
import { useGeneratorStore } from '../stores/generatorStore';
import { MOSS_DEFAULT_BASE_URL } from '../utils/mossLogic';
import Dialog from 'primevue/dialog';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import InputNumber from 'primevue/inputnumber';
import Textarea from 'primevue/textarea';
import DataTable from 'primevue/datatable';
import Column from 'primevue/column';
import Select from 'primevue/select';
import SelectButton from 'primevue/selectbutton';
import ToggleSwitch from 'primevue/toggleswitch';
import Tag from 'primevue/tag';
import { useConfirm } from 'primevue/useconfirm';
import { useToast } from 'primevue/usetoast';

export type ProviderSettingsSection = 'freellm' | 'pollinations' | 'moss' | 'colab' | 'builtin';

const props = defineProps<{
    visible: boolean;
    initialTab?: ProviderSettingsSection;
}>();

const emit = defineEmits<{
    (e: 'update:visible', value: boolean): void;
}>();

const modelsStore = useModelsStore();
const mossStore = useMossStore();
const pollinationsStore = usePollinationsStore();
const freellmStore = useFreellmStore();
const generatorStore = useGeneratorStore();
const confirm = useConfirm();
const toast = useToast();

const defaultSectionForActiveProvider = (): ProviderSettingsSection => {
    const provider = generatorStore.config.provider;
    if (provider === 'moss') return 'moss';
    if (provider === 'pollinations') return 'pollinations';
    if (provider === 'freellm') return 'freellm';
    const custom = modelsStore.getCustomModelById(generatorStore.config.model);
    return custom ? 'colab' : 'builtin';
};

const activeSection = ref<ProviderSettingsSection>(defaultSectionForActiveProvider());
const tokenInput = ref('');
const pollinationsTokenInput = ref('');
const freellmTokenInput = ref('');
const freellmUrlDraft = ref(freellmStore.baseUrl);
const freellmLoginEmail = ref('');
const freellmLoginPassword = ref('');
const freellmImportDraft = ref('');
const colabRepoDraft = ref(modelsStore.colabRepoPath);
const civitaiTokenInput = ref('');
const colabPreloading = ref(false);
const spaceUrlDraft = ref(mossStore.spaceBaseUrl);
const spaceNameDraft = ref(mossStore.activeProfile.name);
const spaceKindDraft = ref<HfSpaceProfileKind>(mossStore.activeProfile.kind);
const spaceApiNameDraft = ref(mossStore.activeProfile.apiName);

const providerNavItems: Array<{ id: ProviderSettingsSection; label: string; icon: string }> = [
    { id: 'freellm', label: 'FreeLLMAPI', icon: 'pi pi-globe' },
    { id: 'pollinations', label: 'Pollinations', icon: 'pi pi-sparkles' },
    { id: 'moss', label: 'HF Spaces', icon: 'pi pi-cloud' },
    { id: 'colab', label: 'Local Colab & Endpoints', icon: 'pi pi-server' },
    { id: 'builtin', label: 'Community Proxy', icon: 'pi pi-box' },
];

const spaceKindOptions = [
    { label: 'MOSS-Image-SFT (9-arg)', value: 'moss_9arg' as HfSpaceProfileKind },
    { label: 'Generic Gradio (Flux / SDXL / Custom)', value: 'gradio_generic' as HfSpaceProfileKind },
];

const syncSpaceDrafts = () => {
    mossStore.ensureProfilesInitialized();
    const prof = mossStore.activeProfile;
    spaceUrlDraft.value = prof.baseUrl;
    spaceNameDraft.value = prof.name;
    spaceKindDraft.value = prof.kind;
    spaceApiNameDraft.value = prof.apiName;
};

const syncInitialTab = () => {
    const valid: ProviderSettingsSection[] = ['freellm', 'pollinations', 'moss', 'colab', 'builtin'];
    activeSection.value = props.initialTab && valid.includes(props.initialTab)
        ? props.initialTab
        : defaultSectionForActiveProvider();
};

watch(
    () => props.visible,
    (isOpen) => {
        if (isOpen) {
            syncInitialTab();
            syncSpaceDrafts();
            colabRepoDraft.value = modelsStore.colabRepoPath;
            freellmUrlDraft.value = freellmStore.baseUrl;
            void mossStore.refreshTokenStatus();
            void pollinationsStore.refreshTokenStatus();
            void freellmStore.refreshTokenStatus();
            void modelsStore.initColabEnvironment().then(() => {
                if (props.visible) {
                    colabRepoDraft.value = modelsStore.colabRepoPath;
                }
            });
        } else {
            tokenInput.value = '';
            pollinationsTokenInput.value = '';
            freellmTokenInput.value = '';
            freellmLoginPassword.value = '';
            civitaiTokenInput.value = '';
        }
    }
);

const formatTokenSource = (source: string) => {
    switch (source) {
        case 'credential_manager':
            return 'Windows Credential Manager';
        case 'config_file':
            return 'Local fallback config file';
        case 'env_hf_token':
            return 'Env: HF_TOKEN';
        case 'env_moss_hf_token':
            return 'Env: MOSS_HF_TOKEN';
        case 'env_pollinations_api_key':
            return 'Env: POLLINATIONS_API_KEY';
        case 'env_freellm_api_key':
            return 'Env: FREELLM_API_KEY';
        case 'env_freellm_key':
            return 'Env: FREELLM_KEY';
        case 'env_civitai_api_token':
            return 'Env: CIVITAI_API_TOKEN';
        default:
            return 'Not configured';
    }
};

const tokenSourceLabel = computed(() => formatTokenSource(mossStore.tokenStatus.source));
const pollinationsTokenSourceLabel = computed(() => formatTokenSource(pollinationsStore.tokenStatus.source));
const freellmTokenSourceLabel = computed(() => formatTokenSource(freellmStore.tokenStatus.source));
const civitaiTokenSourceLabel = computed(() => formatTokenSource(modelsStore.civitaiTokenStatus.source));

const handleSaveFreellmUrl = () => {
    freellmStore.setBaseUrl(freellmUrlDraft.value);
    freellmUrlDraft.value = freellmStore.baseUrl;
    toast.add({ severity: 'success', summary: 'Saved', detail: 'FreeLLMAPI base URL updated.', life: 2000 });
};

const handleResetFreellmUrl = () => {
    freellmUrlDraft.value = DEFAULT_FREELLM_BASE_URL;
    freellmStore.setBaseUrl(DEFAULT_FREELLM_BASE_URL);
};

const handleSaveFreellmToken = async () => {
    const trimmed = freellmTokenInput.value.trim();
    if (!trimmed) {
        toast.add({ severity: 'error', summary: 'Error', detail: 'Enter your FreeLLMAPI unified key first.', life: 2500 });
        return;
    }
    try {
        const status = await freellmStore.saveToken(trimmed);
        freellmTokenInput.value = '';
        toast.add({
            severity: 'success',
            summary: 'API Key Saved',
            detail:
                status.source === 'credential_manager'
                    ? 'Stored securely in Windows Credential Manager.'
                    : 'Stored in local fallback credential file.',
            life: 2500,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Save Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3000,
        });
    }
};

const handleClearFreellmToken = async () => {
    await freellmStore.clearToken();
    freellmTokenInput.value = '';
    toast.add({ severity: 'info', summary: 'Cleared', detail: 'Saved FreeLLMAPI key removed.', life: 2000 });
};

const handleSyncFreellmLogin = async () => {
    freellmStore.setBaseUrl(freellmUrlDraft.value);
    try {
        const list = await freellmStore.syncViaLogin(freellmLoginEmail.value, freellmLoginPassword.value);
        freellmLoginPassword.value = '';
        toast.add({
            severity: 'success',
            summary: 'Catalog Synced',
            detail: `Cached ${list.length} image model(s) from ${freellmStore.endpointHost}.`,
            life: 3000,
        });
    } catch (e) {
        freellmLoginPassword.value = '';
        toast.add({
            severity: 'error',
            summary: 'Sync Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 4500,
        });
    }
};

const handleImportFreellmCatalog = () => {
    try {
        const list = freellmStore.importMediaCatalog(freellmImportDraft.value);
        freellmImportDraft.value = '';
        toast.add({
            severity: 'success',
            summary: 'Catalog Cached',
            detail: `Imported and cached ${list.length} image model(s) locally.`,
            life: 3000,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Import Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3500,
        });
    }
};

const colabExecutionModeOptions: Array<{ label: string; value: ColabExecutionMode }> = [
    { label: 'Free-Tier Browser Notebook', value: 'free_tier_notebook' },
    { label: 'Paid Compute-Unit Bridge (:2504)', value: 'eligible_bridge' },
];

const colabServerRows = computed(() => [
    {
        id: COLAB_PEPPER0_MODEL_ID,
        port: COLAB_PEPPER0_PORT,
        name: 'JANKU v5 + Pepper0 Illustrious',
        engine: 'Diffusers',
        url: COLAB_PEPPER0_ORIGIN,
        active: modelsStore.colabActiveModelId === COLAB_PEPPER0_MODEL_ID,
        cacheState: modelsStore.colabCacheState[COLAB_PEPPER0_MODEL_ID] || 'unknown',
    },
    {
        id: COLAB_MOSS_MODEL_ID,
        port: COLAB_PEPPER0_PORT,
        name: `MOSS-Image (${modelsStore.colabActiveVariant.toUpperCase()})`,
        engine: 'ComfyUI',
        url: COLAB_PEPPER0_ORIGIN,
        active: modelsStore.colabActiveModelId === COLAB_MOSS_MODEL_ID,
        cacheState: modelsStore.colabCacheState[COLAB_MOSS_MODEL_ID] || 'unknown',
    },
]);

const isFreeTierColab = computed(() => modelsStore.colabExecutionMode === 'free_tier_notebook');

const handleSwitchColabAdapter = async (targetModelId: string) => {
    const res = await modelsStore.switchColabModel(targetModelId, {
        variant: modelsStore.colabActiveVariant,
        preload: modelsStore.colabPreloadWeights,
    });
    if (res.ok) {
        generatorStore.config.provider = 'proxy';
        generatorStore.selectProxyModel(targetModelId);
    }
    if (res.conflict) {
        confirm.require({
            header: 'User-Owned Colab Session Detected',
            message: `${res.detail} Switch using that session anyway? Cancelling leaves your browser session untouched.`,
            icon: 'pi pi-exclamation-triangle',
            acceptLabel: 'Adopt & Switch',
            rejectLabel: 'Keep Untouched',
            accept: async () => {
                const retry = await modelsStore.switchColabModel(targetModelId, {
                    variant: modelsStore.colabActiveVariant,
                    preload: modelsStore.colabPreloadWeights,
                    allowUserSessionTakeover: true,
                });
                if (retry.ok) {
                    generatorStore.config.provider = 'proxy';
                    generatorStore.selectProxyModel(targetModelId);
                }
                toast.add({
                    severity: retry.ok ? 'success' : 'error',
                    summary: retry.ok ? 'Switched Colab Model' : 'Switch Failed',
                    detail: retry.detail,
                    life: 3500,
                });
            },
        });
        return;
    }
    toast.add({
        severity: res.ok ? 'success' : res.policyBlocked ? 'warn' : 'error',
        summary: res.ok ? 'Colab Model Ready' : res.policyBlocked ? 'Free Tier Handoff Required' : 'Switch Failed',
        detail: res.detail,
        life: 3500,
    });
};

const handleStartColabServer = async () => {
    if (isFreeTierColab.value) {
        toast.add({
            severity: 'info',
            summary: 'Free-Tier Notebook Handoff',
            detail: 'Headless :2504 requires Paid Compute Units. Use Adapter > Select and Prepare Params in Create.',
            life: 3500,
        });
        return;
    }
    modelsStore.setColabRepoPath(colabRepoDraft.value);
    try {
        const msg = await modelsStore.startColabServer({
            modelId: modelsStore.colabActiveModelId,
            variant: modelsStore.colabActiveVariant,
        });
        toast.add({ severity: 'success', summary: 'Colab Server Ready', detail: msg, life: 3500 });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Start Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 4000,
        });
    }
};

const handleStopColabServer = async () => {
    await modelsStore.stopColabServer();
    toast.add({ severity: 'info', summary: 'Stopped', detail: 'Stopped Colab server on :2504.', life: 2500 });
};

const handlePreloadColabWeights = async () => {
    if (isFreeTierColab.value) {
        toast.add({
            severity: 'info',
            summary: 'Free-Tier Notebook Handoff',
            detail: 'Headless weight preloading requires Paid Compute Units.',
            life: 3000,
        });
        return;
    }
    modelsStore.setColabRepoPath(colabRepoDraft.value);
    colabPreloading.value = true;
    try {
        const res = await modelsStore.preloadColabWeights();
        toast.add({
            severity: res.ok ? 'success' : 'error',
            summary: res.ok ? 'Weights Preloaded' : 'Preload Failed',
            detail: res.detail,
            life: 3500,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Preload Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3500,
        });
    } finally {
        colabPreloading.value = false;
    }
};

const handleSaveCivitaiToken = async () => {
    const trimmed = civitaiTokenInput.value.trim();
    if (!trimmed) {
        toast.add({ severity: 'error', summary: 'Error', detail: 'Enter your Civitai API token first.', life: 2500 });
        return;
    }
    try {
        const status = await modelsStore.saveCivitaiToken(trimmed);
        civitaiTokenInput.value = '';
        toast.add({
            severity: 'success',
            summary: 'API Token Saved',
            detail:
                status.source === 'credential_manager'
                    ? 'Stored securely in Windows Credential Manager.'
                    : 'Stored in local fallback credential file.',
            life: 2500,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Save Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3000,
        });
    }
};

const handleClearCivitaiToken = async () => {
    await modelsStore.clearCivitaiToken();
    civitaiTokenInput.value = '';
    toast.add({ severity: 'info', summary: 'Cleared', detail: 'Saved Civitai API token removed.', life: 2000 });
};

const handleSavePollinationsToken = async () => {
    const trimmed = pollinationsTokenInput.value.trim();
    if (!trimmed) {
        toast.add({ severity: 'error', summary: 'Error', detail: 'Enter your Pollinations API key first.', life: 2500 });
        return;
    }
    try {
        const status = await pollinationsStore.saveToken(trimmed);
        pollinationsTokenInput.value = '';
        toast.add({
            severity: 'success',
            summary: 'API Key Saved',
            detail:
                status.source === 'credential_manager'
                    ? 'Stored securely in Windows Credential Manager.'
                    : 'Stored in local fallback credential file.',
            life: 2500,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Save Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3000,
        });
    }
};

const handleClearPollinationsToken = async () => {
    await pollinationsStore.clearToken();
    pollinationsTokenInput.value = '';
    toast.add({ severity: 'info', summary: 'Cleared', detail: 'Saved Pollinations API key removed.', life: 2000 });
};

const handleRefreshPollinationsModels = async () => {
    try {
        const list = await pollinationsStore.refreshModels();
        toast.add({
            severity: 'success',
            summary: 'Models Updated',
            detail: `${list.length} Pollinations image model(s) available.`,
            life: 2500,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Refresh Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3000,
        });
    }
};

const handleSelectSpaceProfile = (profileId: string) => {
    mossStore.selectProfile(profileId);
    syncSpaceDrafts();
};

const handleAddSpaceProfile = () => {
    mossStore.addSpaceProfile({
        name: 'Custom Flux / SDXL Space',
        baseUrl: '',
        kind: 'gradio_generic',
        apiName: 'generate',
    });
    syncSpaceDrafts();
};

const handleDeleteSpaceProfile = () => {
    if (mossStore.profiles.length <= 1 || mossStore.selectedProfileId === 'moss-default') return;
    mossStore.deleteSpaceProfile(mossStore.selectedProfileId);
    syncSpaceDrafts();
    toast.add({ severity: 'info', summary: 'Deleted', detail: 'HF Space profile removed.', life: 2000 });
};

const handleSaveSpaceProfile = () => {
    mossStore.updateActiveProfile({
        name: spaceNameDraft.value,
        baseUrl: spaceUrlDraft.value,
        kind: spaceKindDraft.value,
        apiName: spaceApiNameDraft.value,
    });
    syncSpaceDrafts();
    toast.add({ severity: 'success', summary: 'Saved', detail: 'HF Space profile updated.', life: 2000 });
};

const handleResetMossUrl = () => {
    spaceUrlDraft.value = MOSS_DEFAULT_BASE_URL;
    mossStore.updateActiveProfile({ baseUrl: MOSS_DEFAULT_BASE_URL });
};

const handleInspectSpaceApi = async () => {
    mossStore.updateActiveProfile({
        name: spaceNameDraft.value,
        baseUrl: spaceUrlDraft.value,
        kind: spaceKindDraft.value,
        apiName: spaceApiNameDraft.value,
    });
    try {
        const endpoints = await mossStore.inspectSpaceApi(spaceUrlDraft.value);
        syncSpaceDrafts();
        toast.add({
            severity: endpoints.length > 0 ? 'success' : 'warn',
            summary: 'Space API Inspected',
            detail:
                endpoints.length > 0
                    ? `Found ${endpoints.length} endpoint(s): ${endpoints.map((ep) => ep.apiName).join(', ')}`
                    : 'Connected, but no named Gradio endpoints were listed.',
            life: 3500,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Inspect Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3500,
        });
    }
};

const handleSaveColabPath = () => {
    modelsStore.setColabRepoPath(colabRepoDraft.value);
    colabRepoDraft.value = modelsStore.colabRepoPath;
    toast.add({ severity: 'success', summary: 'Saved', detail: 'ColabImageAPI folder saved.', life: 2000 });
};

const handleCheckAllColabHealth = async () => {
    await modelsStore.checkAllColabHealth();
};

const getColabHealthTag = (url: string) => {
    const origin = getColabOrigin(url);
    if (!origin) return null;
    return modelsStore.colabHealth[origin] || 'unknown';
};

const getColabHealthSeverity = (url: string): 'success' | 'warn' | 'danger' | 'secondary' => {
    switch (getColabHealthTag(url)) {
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
};

const handleSaveMossToken = async () => {
    const trimmed = tokenInput.value.trim();
    if (!trimmed) {
        toast.add({ severity: 'error', summary: 'Error', detail: 'Enter a Hugging Face token first.', life: 2500 });
        return;
    }
    try {
        const status = await mossStore.saveToken(trimmed);
        tokenInput.value = '';
        toast.add({
            severity: 'success',
            summary: 'Token Saved',
            detail:
                status.source === 'credential_manager'
                    ? 'Stored securely in Windows Credential Manager.'
                    : 'Stored in local fallback credential file.',
            life: 2500,
        });
    } catch (e) {
        toast.add({
            severity: 'error',
            summary: 'Save Failed',
            detail: e instanceof Error ? e.message : String(e),
            life: 3000,
        });
    }
};

const handleClearMossToken = async () => {
    await mossStore.clearToken();
    tokenInput.value = '';
    toast.add({ severity: 'info', summary: 'Cleared', detail: 'Saved Hugging Face token removed.', life: 2000 });
};

const handlePingMoss = async () => {
    mossStore.setSpaceBaseUrl(spaceUrlDraft.value);
    const res = await mossStore.pingSpace();
    toast.add({
        severity: res.ok ? 'success' : 'error',
        summary: res.ok ? 'Space Reachable' : 'Ping Failed',
        detail: res.detail,
        life: 3000,
    });
};

const handleResetLedger = () => {
    mossStore.resetLedger();
    toast.add({ severity: 'info', summary: 'Reset', detail: 'Client quota estimate reset to 0s.', life: 2000 });
};

const createEmptyEditingModel = (): Partial<CustomModel> => ({
    name: '',
    url: '',
    method: 'POST',
    headers: '',
    payload: '',
    responseType: 'json',
    imageField: '',
    errorField: '',
    cfgMultiplier: 1,
    enabled: true,
});

const editDialogVisible = ref(false);
const editingModel = ref<Partial<CustomModel>>(createEmptyEditingModel());
const isNewModel = ref(false);
const payloadTextareaRef = ref<any>(null);

const customModels = computed(() => modelsStore.customModels);
const builtInModels = computed(() => modelsStore.builtInModels);

const methodOptions: ('POST' | 'GET')[] = ['POST', 'GET'];
const responseTypeOptions: { label: string; value: ResponseOutputType }[] = [
    { label: 'JSON', value: 'json' },
    { label: 'Direct Image', value: 'image' },
];

const placeholderTokens = [
    '{prompt}',
    '{negative}',
    '{cfg}',
    '{steps}',
    '{seed}',
    '{lora_strength}',
    '{auto_trigger}',
    '{ratio}',
    '{width}',
    '{height}',
    '{size}',
];

const openAddDialog = () => {
    const defaultPreset = (
        MODEL_PRESETS.find((p) => p.id === 'openai-images-preset') ?? MODEL_PRESETS[0]
    ).model; // OpenAI Image Gen preset as clean starter
    editingModel.value = {
        ...defaultPreset,
        id: undefined,
        name: '',
        cfgMultiplier: 1,
    };
    isNewModel.value = true;
    editDialogVisible.value = true;
};

const openEditDialog = (model: CustomModel) => {
    editingModel.value = {
        ...model,
        cfgMultiplier: model.cfgMultiplier ?? 1,
    };
    isNewModel.value = false;
    editDialogVisible.value = true;
};

const applyPreset = (preset: ModelPreset) => {
    if (!editingModel.value) return;
    const preservedId = isNewModel.value ? undefined : editingModel.value.id;
    editingModel.value = {
        ...preset.model,
        id: preservedId,
    };
};

const insertPlaceholder = (token: string) => {
    if (!editingModel.value) return;
    const el: HTMLTextAreaElement | undefined = payloadTextareaRef.value?.$el;
    const current = editingModel.value.payload || '';
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
        const start = el.selectionStart;
        const end = el.selectionEnd;
        editingModel.value.payload = current.slice(0, start) + token + current.slice(end);
        requestAnimationFrame(() => {
            el.focus();
            el.setSelectionRange(start + token.length, start + token.length);
        });
    } else {
        editingModel.value.payload = current + token;
    }
};

const validatePayloadTemplate = (payload: string): string | null => {
    const trimmed = payload.trim();
    if (!trimmed) return null;
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;

    const sampleReplaced = trimmed
        .replace(
            /\{(cfg|guidance_scale)\s*([+\-*/]\s*\d+(?:\.\d+)?(?:\s*[+\-*/]\s*\d+(?:\.\d+)?)*)\}/gi,
            '7'
        )
        .replace(
            /\{(prompt|positive_prompt|negative|negative_prompt|cfg|guidance_scale|seed|steps|lora_strength|auto_trigger|ratio|aspect_ratio|width|height|size)\}/gi,
            (_, key: string) => {
                const k = key.toLowerCase();
                if (k === 'cfg' || k === 'guidance_scale') return '7';
                if (k === 'steps') return '30';
                if (k === 'seed') return '42';
                if (k === 'lora_strength') return '0.7';
                if (k === 'auto_trigger') return 'true';
                if (k === 'width' || k === 'height') return '1024';
                if (k === 'ratio' || k === 'aspect_ratio') return '1:1';
                if (k === 'size') return '1024x1024';
                return 'sample';
            }
        );

    try {
        JSON.parse(sampleReplaced);
        return null;
    } catch (e: any) {
        return e?.message || 'Invalid JSON syntax';
    }
};

const validateHeadersTemplate = (headers: string): string | null => {
    const trimmed = headers.trim();
    if (!trimmed || !trimmed.startsWith('{')) return null;

    const sampleReplaced = trimmed.replace(
        /\{(prompt|positive_prompt|negative|negative_prompt|cfg|guidance_scale|seed|steps|lora_strength|auto_trigger|ratio|aspect_ratio|width|height|size)\}/gi,
        'sample'
    );
    try {
        const parsed = JSON.parse(sampleReplaced);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return 'Headers JSON must be a key-value object';
        }
        return null;
    } catch (e: any) {
        return e?.message || 'Invalid Headers JSON syntax';
    }
};

const saveModel = () => {
    const m = editingModel.value;
    if (!m?.name?.trim()) {
        toast.add({ severity: 'error', summary: 'Error', detail: 'Model name is required', life: 2500 });
        return;
    }
    if (!m?.url?.trim()) {
        toast.add({ severity: 'error', summary: 'Error', detail: 'Endpoint URL is required', life: 2500 });
        return;
    }

    const headerErr = validateHeadersTemplate(m.headers || '');
    if (headerErr) {
        toast.add({ severity: 'error', summary: 'Invalid Headers', detail: headerErr, life: 3000 });
        return;
    }

    if ((m.method || 'POST') !== 'GET') {
        const payloadErr = validatePayloadTemplate(m.payload || '');
        if (payloadErr) {
            toast.add({ severity: 'error', summary: 'Invalid Payload JSON', detail: payloadErr, life: 3500 });
            return;
        }
    }

    if (isNewModel.value) {
        modelsStore.addCustomModel({
            name: m.name.trim(),
            url: m.url.trim(),
            method: m.method || 'POST',
            headers: m.headers || '',
            payload: m.payload || '',
            responseType: m.responseType || 'json',
            imageField: (m.imageField || '').trim(),
            errorField: (m.errorField || '').trim(),
            cfgMultiplier: typeof m.cfgMultiplier === 'number' && m.cfgMultiplier > 0 ? m.cfgMultiplier : 1,
            enabled: m.enabled ?? true,
        });
        toast.add({ severity: 'success', summary: 'Created', detail: 'Custom model added', life: 2000 });
    } else if (m.id) {
        modelsStore.updateCustomModel(m.id, {
            name: m.name.trim(),
            url: m.url.trim(),
            method: m.method || 'POST',
            headers: m.headers || '',
            payload: m.payload || '',
            responseType: m.responseType || 'json',
            imageField: (m.imageField || '').trim(),
            errorField: (m.errorField || '').trim(),
            cfgMultiplier: typeof m.cfgMultiplier === 'number' && m.cfgMultiplier > 0 ? m.cfgMultiplier : 1,
            enabled: m.enabled ?? true,
        });
        toast.add({ severity: 'success', summary: 'Updated', detail: 'Custom model updated', life: 2000 });
    }

    editDialogVisible.value = false;
    editingModel.value = createEmptyEditingModel();
};

const duplicateModel = (model: CustomModel) => {
    modelsStore.duplicateCustomModel(model);
    toast.add({ severity: 'success', summary: 'Duplicated', detail: `Copied "${model.name}"`, life: 2000 });
};

const deleteModel = (model: CustomModel) => {
    confirm.require({
        message: `Delete model "${model.name}"?`,
        header: 'Confirm Delete',
        icon: 'pi pi-exclamation-triangle',
        acceptClass: 'p-button-danger',
        accept: () => {
            modelsStore.deleteCustomModel(model.id);
            toast.add({ severity: 'success', summary: 'Deleted', detail: 'Model deleted', life: 2000 });
        },
    });
};

const toggleCustomModel = (model: CustomModel, enabled: boolean) => {
    modelsStore.updateCustomModel(model.id, { enabled });
};

const toggleBuiltInModel = (id: string, enabled: boolean) => {
    modelsStore.setBuiltInEnabled(id, enabled);
};

const restoreColabModels = () => {
    const added = modelsStore.restoreColabPresets();
    if (added > 0) {
        toast.add({
            severity: 'success',
            summary: 'Restored',
            detail: 'Restored Colab JANKU v5 + Pepper0 preset',
            life: 2500,
        });
    } else {
        toast.add({
            severity: 'info',
            summary: 'Already Present',
            detail: 'Colab JANKU v5 + Pepper0 is already configured',
            life: 2500,
        });
    }
};
</script>

<template>
    <Dialog :visible="props.visible" @update:visible="emit('update:visible', $event)" header="Manage Providers & Models" modal
        maximizable :style="{ width: '920px', maxWidth: '100vw' }">
        <div class="settings-shell">
            <!-- Left Navigation Rail -->
            <nav class="settings-rail" aria-label="Image Providers">
                <button
                    v-for="item in providerNavItems"
                    :key="item.id"
                    type="button"
                    class="rail-item"
                    :class="{ active: activeSection === item.id }"
                    @click="activeSection = item.id"
                    :data-testid="`settings-nav-${item.id}`"
                >
                    <i :class="item.icon"></i>
                    <span>{{ item.label }}</span>
                </button>
            </nav>

            <!-- Right Content Pane -->
            <div class="settings-content">
                <!-- Section: FreeLLMAPI -->
                <section v-if="activeSection === 'freellm'" class="moss-settings">
                    <div class="section-header">
                        <h3>FreeLLMAPI</h3>
                        <p class="builtin-intro">
                            Connect to your self-hosted FreeLLMAPI gateway (default <code>freellm.caliverse.com</code>).
                            Image generation uses your unified <code>/v1</code> Bearer key stored in Windows Credential Manager,
                            while available image models are cached locally.
                        </p>
                    </div>

                    <div class="form-field">
                        <label>Server Base URL</label>
                        <div class="moss-inline-row">
                            <InputText v-model="freellmUrlDraft" class="flex-1 mono-input"
                                placeholder="https://freellm.caliverse.com" />
                            <Button label="Save URL" size="small" severity="secondary" @click="handleSaveFreellmUrl" />
                            <Button label="Default" size="small" severity="secondary" text @click="handleResetFreellmUrl" />
                        </div>
                    </div>

                    <div class="form-field">
                        <div class="label-with-tools">
                            <label>Unified API Key</label>
                            <Tag :value="freellmTokenSourceLabel"
                                :severity="freellmStore.tokenStatus.configured ? 'success' : 'warn'" />
                        </div>
                        <div class="moss-inline-row">
                            <InputText v-model="freellmTokenInput" type="password" autocomplete="off"
                                class="flex-1 mono-input" placeholder="freellmapi-... or sk-cp-..." />
                            <Button label="Save Key" icon="pi pi-key" size="small" @click="handleSaveFreellmToken" />
                            <Button label="Clear" icon="pi pi-trash" size="small" severity="danger" outlined
                                :disabled="!freellmStore.tokenStatus.configured" @click="handleClearFreellmToken" />
                        </div>
                    </div>

                    <div class="form-field">
                        <label>Custom Model ID Override (optional)</label>
                        <InputText v-model="freellmStore.customModelId" class="mono-input"
                            placeholder="Leave blank to use Auto or cached model selection" fluid />
                    </div>

                    <div class="section-divider"></div>

                    <div class="label-with-tools">
                        <div>
                            <label style="font-weight: 600;">Cached Image Models ({{ freellmStore.cachedModels.length }})</label>
                            <span class="hint" style="margin-left: 0.5rem;" v-if="freellmStore.lastSyncedAt">
                                Synced {{ new Date(freellmStore.lastSyncedAt).toLocaleString() }}
                            </span>
                        </div>
                        <Button label="Clear Cache" size="small" severity="secondary" text
                            :disabled="freellmStore.cachedModels.length === 0" @click="freellmStore.clearCachedModels()" />
                    </div>

                    <DataTable v-if="freellmStore.cachedModels.length > 0" :value="freellmStore.cachedModels"
                        size="small" scrollable scrollHeight="180px">
                        <Column header="Model ID" style="min-width: 12rem;">
                            <template #body="{ data }">
                                <code class="url-text">{{ data.modelId }}</code>
                            </template>
                        </Column>
                        <Column field="displayName" header="Name" style="min-width: 10rem;" />
                        <Column header="Platform" style="width: 7rem;">
                            <template #body="{ data }">
                                <Tag :value="data.platform" severity="info" class="mini-tag" />
                            </template>
                        </Column>
                        <Column header="Status" style="width: 6.5rem;">
                            <template #body="{ data }">
                                <Tag :value="data.enabled ? (data.keyCount > 0 || data.platform === 'pollinations' || data.platform === 'aihorde' ? 'Ready' : 'No Key') : 'Disabled'"
                                    :severity="data.enabled ? 'success' : 'secondary'" class="mini-tag" />
                            </template>
                        </Column>
                    </DataTable>
                    <p v-else class="hint" style="margin: 0;">
                        No catalog cached yet. <code>auto</code> already routes across enabled image models on generation.
                    </p>

                    <div class="section-divider"></div>

                    <div class="form-field">
                        <label>Sync Image Models via Dashboard Login (<code>/api/media</code>)</label>
                        <div class="moss-inline-row">
                            <InputText v-model="freellmLoginEmail" placeholder="Dashboard email" class="flex-1" />
                            <InputText v-model="freellmLoginPassword" type="password" autocomplete="off"
                                placeholder="Dashboard password (never stored)" class="flex-1" />
                            <Button label="Sync Models" icon="pi pi-refresh" size="small"
                                :loading="freellmStore.isSyncing" @click="handleSyncFreellmLogin" />
                        </div>
                    </div>

                    <div class="form-field">
                        <label>Or Import <code>/api/media</code> JSON / Model IDs (for OIDC / SSO dashboards)</label>
                        <div class="moss-inline-row" style="align-items: flex-start;">
                            <Textarea v-model="freellmImportDraft" rows="2" class="flex-1 mono-input"
                                placeholder='Paste JSON from /api/media or comma/newline model IDs (e.g. flux, sdxl)' />
                            <Button label="Import" icon="pi pi-download" size="small" severity="secondary"
                                @click="handleImportFreellmCatalog" />
                        </div>
                    </div>
                </section>

                <!-- Section: Pollinations Direct -->
                <section v-else-if="activeSection === 'pollinations'" class="moss-settings">
                    <div class="section-header">
                        <h3>Pollinations Direct</h3>
                        <p class="builtin-intro">
                            Connect directly to <code>gen.pollinations.ai</code> using your personal API key from
                            <code>enter.pollinations.ai</code>. Keys are stored in Windows Credential Manager (never in
                            <code>localStorage</code>) and unlock <code>flux</code>, <code>flux.2-klein-4b</code>,
                            <code>z-image-turbo</code>, negative prompts, and <code>safe=false</code>.
                        </p>
                    </div>

                    <div class="form-field">
                        <div class="label-with-tools">
                            <label>Pollinations API Key</label>
                            <Tag :value="pollinationsTokenSourceLabel"
                                :severity="pollinationsStore.tokenStatus.configured ? 'success' : 'warn'" />
                        </div>
                        <div class="moss-inline-row">
                            <InputText v-model="pollinationsTokenInput" type="password" autocomplete="off"
                                class="flex-1 mono-input" placeholder="Paste API key from enter.pollinations.ai" />
                            <Button label="Save Key" icon="pi pi-key" size="small" @click="handleSavePollinationsToken" />
                            <Button label="Clear" icon="pi pi-trash" size="small" severity="danger" outlined
                                :disabled="!pollinationsStore.tokenStatus.configured"
                                @click="handleClearPollinationsToken" />
                        </div>
                        <small class="hint">
                            Env variable <code>POLLINATIONS_API_KEY</code> is also read in Rust when no saved credential is present.
                        </small>
                    </div>

                    <div class="form-grid-2">
                        <div class="form-field">
                            <div class="label-with-tools">
                                <label>Active Pollinations Model</label>
                                <Button label="Refresh Models" icon="pi pi-refresh" size="small" severity="secondary"
                                    text :loading="pollinationsStore.isRefreshingModels"
                                    @click="handleRefreshPollinationsModels" />
                            </div>
                            <Select v-model="pollinationsStore.modelId" :options="pollinationsStore.availableModels"
                                optionLabel="name" optionValue="id" fluid />
                        </div>
                        <div class="form-field">
                            <label>Custom Model ID Override (optional)</label>
                            <InputText v-model="pollinationsStore.customModelId" class="mono-input"
                                placeholder="e.g. gptimage or seedream" fluid />
                            <small class="hint">Leave empty to use the dropdown selection above.</small>
                        </div>
                    </div>

                    <div class="moss-footer-actions">
                        <div class="moss-inline-row">
                            <ToggleSwitch v-model="pollinationsStore.safeMode" />
                            <span class="hint">Strict Safe Filter (<code>safe={{ pollinationsStore.safeMode }}</code>)</span>
                        </div>
                        <div class="moss-inline-row">
                            <ToggleSwitch v-model="pollinationsStore.nologo" />
                            <span class="hint">No Logo</span>
                        </div>
                        <div class="moss-inline-row">
                            <ToggleSwitch v-model="pollinationsStore.enhance" />
                            <span class="hint">Prompt Enhance</span>
                        </div>
                    </div>
                </section>

                <!-- Section: HF Spaces -->
                <section v-else-if="activeSection === 'moss'" class="moss-settings">
                    <div class="section-header">
                        <h3>HF Spaces</h3>
                        <p class="builtin-intro">
                            Connect to your private <code>MOSS-Image-SFT</code> Space or any custom Hugging Face Gradio
                            Flux / SDXL ZeroGPU Space using your shared Hugging Face token. See
                            <code>docs/HF_FLUX_SPACE_TEMPLATE.md</code> to deploy your own open Flux Space.
                        </p>
                    </div>

                    <div class="form-field">
                        <label>Space Profile</label>
                        <div class="moss-inline-row">
                            <Select :modelValue="mossStore.selectedProfileId"
                                @update:modelValue="handleSelectSpaceProfile" :options="mossStore.profiles"
                                optionLabel="name" optionValue="id" class="flex-1" />
                            <Button label="New Space" icon="pi pi-plus" size="small" severity="secondary"
                                @click="handleAddSpaceProfile" />
                            <Button icon="pi pi-trash" size="small" severity="danger" outlined
                                :disabled="mossStore.selectedProfileId === 'moss-default' || mossStore.profiles.length <= 1"
                                @click="handleDeleteSpaceProfile" v-tooltip.top="'Delete Profile'" />
                        </div>
                    </div>

                    <div class="form-grid-2">
                        <div class="form-field">
                            <label>Profile Name</label>
                            <InputText v-model="spaceNameDraft" placeholder="e.g. My ZeroGPU Flux Space" fluid />
                        </div>
                        <div class="form-field">
                            <label>Gradio Protocol</label>
                            <SelectButton v-model="spaceKindDraft" :options="spaceKindOptions" optionLabel="label"
                                optionValue="value" fluid />
                        </div>
                    </div>

                    <div class="form-field">
                        <label>Space Base URL</label>
                        <div class="moss-inline-row">
                            <InputText v-model="spaceUrlDraft" class="flex-1 mono-input"
                                placeholder="https://username-my-flux-space.hf.space" />
                            <Button label="Probe API" icon="pi pi-search" size="small" severity="secondary"
                                :loading="mossStore.isInspecting" @click="handleInspectSpaceApi" />
                            <Button label="Save Profile" size="small" @click="handleSaveSpaceProfile" />
                            <Button v-if="mossStore.selectedProfileId === 'moss-default'" label="Default" size="small"
                                severity="secondary" text @click="handleResetMossUrl" />
                        </div>
                    </div>

                    <div class="form-field" v-if="spaceKindDraft === 'gradio_generic'">
                        <label>Gradio Endpoint Name (<code>gradio_api/call/&lt;name&gt;</code>)</label>
                        <div class="moss-inline-row">
                            <InputText v-model="spaceApiNameDraft" class="flex-1 mono-input" placeholder="generate or infer" />
                            <Select v-if="mossStore.activeProfile.discoveredEndpoints?.length"
                                :modelValue="spaceApiNameDraft"
                                @update:modelValue="(v: string) => { spaceApiNameDraft = v.replace(/^\/+/, ''); }"
                                :options="mossStore.activeProfile.discoveredEndpoints" optionLabel="apiName"
                                optionValue="apiName" placeholder="Discovered endpoints" style="min-width: 12rem;" />
                        </div>
                        <small class="hint" v-if="mossStore.activeProfile.discoveredEndpoints?.length">
                            Mapped inputs for <code>{{ spaceApiNameDraft }}</code> from <code>/gradio_api/info</code>.
                        </small>
                    </div>

                    <div class="form-field">
                        <div class="label-with-tools">
                            <label>Shared Hugging Face Token</label>
                            <Tag :value="tokenSourceLabel"
                                :severity="mossStore.tokenStatus.configured ? 'success' : 'warn'" />
                        </div>
                        <div class="moss-inline-row">
                            <InputText v-model="tokenInput" type="password" autocomplete="off" class="flex-1 mono-input"
                                placeholder="hf_... (leave blank to keep existing)" />
                            <Button label="Save Token" icon="pi pi-key" size="small" @click="handleSaveMossToken" />
                            <Button label="Clear" icon="pi pi-trash" size="small" severity="danger" outlined
                                :disabled="!mossStore.tokenStatus.configured" @click="handleClearMossToken" />
                        </div>
                        <small class="hint">
                            Env variables <code>HF_TOKEN</code> or <code>MOSS_HF_TOKEN</code> are also read in Rust when
                            no stored credential is present.
                        </small>
                    </div>

                    <div class="form-grid-2">
                        <div class="form-field">
                            <label>Cold-Start Timeout (seconds)</label>
                            <InputNumber v-model="mossStore.coldStartTimeoutSeconds" :min="30" :max="600"
                                :useGrouping="false" fluid />
                            <small class="hint">30 to 600s (default 180s for ZeroGPU wake-up).</small>
                        </div>
                        <div class="form-field">
                            <label>Client Quota Budget (seconds / 24h)</label>
                            <InputNumber v-model="mossStore.quotaBudgetSeconds" :min="60" :max="3600"
                                :useGrouping="false" fluid />
                            <small class="hint">Local client estimate only; does not query Hugging Face.</small>
                        </div>
                    </div>

                    <div class="moss-footer-actions">
                        <Button label="Ping Space" icon="pi pi-wifi" size="small" severity="secondary"
                            :loading="mossStore.isPinging" @click="handlePingMoss" />
                        <Button label="Reset Quota Estimate" icon="pi pi-refresh" size="small" severity="secondary"
                            text @click="handleResetLedger" />
                        <span class="hint" v-if="mossStore.statusDetail">{{ mossStore.statusDetail }}</span>
                    </div>
                </section>

                <!-- Section: Local ColabImageAPI -->
                <section v-else-if="activeSection === 'colab'" class="moss-settings">
                    <div class="section-header">
                        <h3>Local ColabImageAPI (:2504)</h3>
                        <p class="builtin-intro">
                            Registered Colab workflows (<code>JANKU v5 + Pepper0</code> and <code>MOSS-Image SFT/Base</code>).
                            Colab Free Tier defaults to browser Notebook Handoff &amp; PNG Import to comply with Google Colab
                            terms. Eligible Compute-Unit plans can also run the local bridge on <code>:2504</code> with lazy
                            NVMe caching (eager preload fallback).
                        </p>
                    </div>

                    <div class="form-field">
                        <label>Colab Execution Policy</label>
                        <SelectButton :modelValue="modelsStore.colabExecutionMode"
                            @update:modelValue="(val: ColabExecutionMode) => modelsStore.setColabExecutionMode(val)"
                            :options="colabExecutionModeOptions" optionLabel="label" optionValue="value"
                            :allowEmpty="false" size="small" data-testid="colab-execution-mode" />
                    </div>

                    <div class="form-field">
                        <label>ColabImageAPI Repository Folder</label>
                        <div class="moss-inline-row">
                            <InputText v-model="colabRepoDraft" class="flex-1 mono-input"
                                placeholder="e.g. e:\tmp\perchance-t2i-desktop-fork\colabimageapi" />
                            <Button label="Save Folder" size="small" severity="secondary" @click="handleSaveColabPath" />
                        </div>
                    </div>

                    <div class="moss-inline-row">
                        <ToggleSwitch v-model="modelsStore.colabSharedSession" />
                        <span class="hint">
                            Reuse one shared Google Colab T4 VM (<code>--session shared-colab-gpu --keep-session</code>)
                        </span>
                    </div>

                    <div class="moss-inline-row">
                        <ToggleSwitch v-model="modelsStore.colabPreloadWeights" />
                        <span class="hint">
                            Eager preload weights on startup (fallback; lazy by default)
                        </span>
                    </div>

                    <div class="toolbar">
                        <Button label="Start Server" icon="pi pi-play" size="small"
                            :disabled="isFreeTierColab || modelsStore.colabStartingAll"
                            :loading="modelsStore.colabStartingAll"
                            v-tooltip.top="isFreeTierColab ? 'Disabled on Free-Tier Browser Notebook (use Adapter > Select & Create Prepare Params)' : 'Start Colab :2504 bridge'"
                            @click="handleStartColabServer" />
                        <Button label="Stop" icon="pi pi-stop" size="small" severity="danger" outlined
                            @click="handleStopColabServer" />
                        <Button label="Check Health" icon="pi pi-heart" size="small" severity="secondary" outlined
                            @click="handleCheckAllColabHealth" />
                        <Button label="Preload Weights" icon="pi pi-bolt" size="small" severity="secondary" outlined
                            :disabled="isFreeTierColab || colabPreloading"
                            :loading="colabPreloading" @click="handlePreloadColabWeights" />
                    </div>

                    <DataTable :value="colabServerRows" size="small" data-testid="colab-registry-table">
                        <Column field="name" header="Model Server" style="min-width: 11rem;" />
                        <Column field="engine" header="Engine" style="width: 6rem;" />
                        <Column header="Port" style="width: 5rem;">
                            <template #body="{ data }">
                                <code>:{{ data.port }}</code>
                            </template>
                        </Column>
                        <Column header="Health" style="width: 7rem;">
                            <template #body="{ data }">
                                <Tag :value="getColabHealthTag(data.url) || 'unknown'"
                                    :severity="getColabHealthSeverity(data.url)" />
                            </template>
                        </Column>
                        <Column header="Session Mode" style="width: 7rem;">
                            <template #body>
                                <span>{{ modelsStore.colabSharedSession ? 'Shared VM' : 'Isolated VM' }}</span>
                            </template>
                        </Column>
                        <Column header="Cache" style="width: 6rem;">
                            <template #body="{ data }">
                                <Tag :value="data.cacheState"
                                    :severity="data.cacheState === 'warm' ? 'success' : 'secondary'" />
                            </template>
                        </Column>
                        <Column header="Adapter" style="width: 7.5rem;">
                            <template #body="{ data }">
                                <Tag v-if="data.active" value="Active" severity="success" />
                                <Button v-else label="Select" size="small" severity="secondary" text
                                    :disabled="modelsStore.colabSwitchInFlight"
                                    @click="handleSwitchColabAdapter(data.id)" />
                            </template>
                        </Column>
                    </DataTable>

                    <div v-if="Object.keys(modelsStore.colabLogs).length > 0" class="colab-tail-box">
                        <div v-for="(line, port) in modelsStore.colabLogs" :key="port" class="hint mono-input">
                            [:{{ port }}] {{ line }}
                        </div>
                    </div>
                    <small class="hint" v-if="modelsStore.colabStatusDetail">
                        {{ modelsStore.colabStatusDetail }}
                    </small>

                    <div class="section-divider"></div>

                    <div class="form-field">
                        <div class="label-with-tools">
                            <label>Civitai API Token (<code>CIVITAI_API_TOKEN</code>)</label>
                            <Tag :value="civitaiTokenSourceLabel"
                                :severity="modelsStore.civitaiTokenStatus.configured ? 'success' : 'warn'"
                                data-testid="civitai-token-status" />
                        </div>
                        <div class="moss-inline-row">
                            <InputText v-model="civitaiTokenInput" type="password" autocomplete="off"
                                class="flex-1 mono-input" data-testid="civitai-token-input"
                                placeholder="Paste Civitai API token (optional if CIVITAI_API_TOKEN env is set)" />
                            <Button label="Save Key" icon="pi pi-key" size="small" @click="handleSaveCivitaiToken" />
                            <Button label="Clear" icon="pi pi-trash" size="small" severity="danger" outlined
                                :disabled="!modelsStore.civitaiTokenStatus.configured"
                                @click="handleClearCivitaiToken" />
                        </div>
                        <small class="hint">
                            Headless Colab (<code>google-colab-cli</code>) cannot read browser
                            <code>google.colab.userdata</code> secrets directly, so the token is passed ephemerally from
                            Windows Credential Manager and cleared after LoRA verification.
                        </small>
                    </div>

                    <div class="section-divider"></div>
                    <div class="custom-endpoints-subsection">
                        <div class="subsection-heading">Custom HTTP endpoints (ColabImageAPI presets &amp; REST APIs)</div>
                        <div class="toolbar">
                            <Button label="New Model" icon="pi pi-plus" size="small" @click="openAddDialog" />
                            <Button label="Restore Colab Preset" icon="pi pi-refresh" size="small" severity="secondary"
                                outlined @click="restoreColabModels" />
                        </div>

                        <DataTable :value="customModels" size="small" v-if="customModels.length > 0" scrollable>
                            <Column header="Active" style="width: 4.5rem;">
                                <template #body="{ data }">
                                    <ToggleSwitch :modelValue="data.enabled"
                                        @update:modelValue="(val: boolean) => toggleCustomModel(data, val)" />
                                </template>
                            </Column>
                            <Column field="name" header="Name" style="min-width: 10rem;">
                                <template #body="{ data }">
                                    <span class="model-name-cell">{{ data.name }}</span>
                                </template>
                            </Column>
                            <Column header="Endpoint" style="min-width: 13rem;">
                                <template #body="{ data }">
                                    <div class="endpoint-cell">
                                        <Tag :value="data.method" severity="info" class="mini-tag" />
                                        <Tag v-if="isColabLocalUrl(data.url)"
                                            :value="getColabHealthTag(data.url) || 'local'"
                                            :severity="getColabHealthSeverity(data.url)"
                                            class="mini-tag" />
                                        <span class="url-text" :title="data.url">{{ data.url }}</span>
                                    </div>
                                </template>
                            </Column>
                            <Column header="Output" style="min-width: 9rem;">
                                <template #body="{ data }">
                                    <div class="output-cell">
                                        <Tag :value="data.responseType === 'image' ? 'Direct Image' : 'JSON'"
                                            :severity="data.responseType === 'image' ? 'warn' : 'success'" class="mini-tag" />
                                    </div>
                                </template>
                            </Column>
                            <Column header="Actions" style="width: 7.5rem;">
                                <template #body="{ data }">
                                    <div class="action-buttons">
                                        <Button icon="pi pi-copy" size="small" severity="secondary" text
                                            @click="duplicateModel(data)" v-tooltip.top="'Duplicate'" />
                                        <Button icon="pi pi-pencil" size="small" severity="secondary" text
                                            @click="openEditDialog(data)" v-tooltip.top="'Edit'" />
                                        <Button icon="pi pi-trash" size="small" severity="danger" text
                                            @click="deleteModel(data)" v-tooltip.top="'Delete'" />
                                    </div>
                                </template>
                            </Column>
                        </DataTable>

                        <div v-else class="empty-state">
                            <i class="pi pi-server"></i>
                            <p>No custom models yet. Create one or restore the Colab JANKU v5 + Pepper0 preset.</p>
                        </div>
                    </div>
                </section>

                <!-- Section: Community Proxy Built-in Models -->
                <section v-else-if="activeSection === 'builtin'" class="moss-settings">
                    <div class="section-header">
                        <h3>Community Proxy Built-in Models</h3>
                        <p class="builtin-intro">
                            Enable or disable the 2 Community Proxy built-in models. Models with provider restrictions are marked below.
                        </p>
                    </div>

                    <DataTable :value="builtInModels" size="small">
                        <Column header="Active" style="width: 4.5rem;">
                            <template #body="{ data }">
                                <ToggleSwitch :modelValue="data.enabled"
                                    @update:modelValue="(val: boolean) => toggleBuiltInModel(data.id, val)" />
                            </template>
                        </Column>
                        <Column header="Model Name" style="min-width: 11rem;">
                            <template #body="{ data }">
                                <div class="endpoint-cell">
                                    <span>{{ data.name }}</span>
                                    <Tag v-if="data.sfwOnly" value="SFW Only" severity="warn" class="mini-tag" />
                                </div>
                            </template>
                        </Column>
                        <Column header="ID" style="width: 5.5rem;">
                            <template #body="{ data }">
                                <code>{{ data.id }}</code>
                            </template>
                        </Column>
                        <Column header="Notes" style="min-width: 12rem;">
                            <template #body="{ data }">
                                <span class="hint">{{ data.note || 'Working via Community Proxy.' }}</span>
                            </template>
                        </Column>
                        <Column header="Status" style="width: 6.5rem;">
                            <template #body="{ data }">
                                <Tag :value="data.enabled ? 'Enabled' : 'Disabled'"
                                    :severity="data.enabled ? 'success' : 'secondary'" />
                            </template>
                        </Column>
                    </DataTable>
                </section>
            </div>
        </div>
    </Dialog>

    <!-- Edit/Add Custom Model Dialog -->
    <Dialog v-model:visible="editDialogVisible" :header="isNewModel ? 'New Custom Model' : 'Edit Custom Model'" modal
        maximizable class="model-edit-dialog">
        <div class="edit-form">
            <div class="form-field">
                <label>Quick Presets (ColabImageAPI &amp; OpenAI Compatible)</label>
                <div class="preset-chips">
                    <Button v-for="preset in MODEL_PRESETS" :key="preset.id" :label="preset.label" size="small"
                        severity="secondary" outlined class="preset-btn" @click="applyPreset(preset)" />
                </div>
            </div>

            <div class="form-row">
                <div class="form-field flex-1">
                    <label>Model Name</label>
                    <InputText v-model="editingModel.name" fluid placeholder="e.g. Colab JANKU v5 + Pepper0" />
                </div>
                <div class="form-field cfg-mult-field">
                    <label>CFG Multiplier</label>
                    <InputNumber v-model="editingModel.cfgMultiplier" :min="0.001" :max="100" :step="0.1"
                        :minFractionDigits="0" :maxFractionDigits="4" fluid />
                    <small class="hint">
                        UI 1–20 → {{ Math.round(1 * (editingModel.cfgMultiplier || 1) * 100) / 100 }}–{{
                            Math.round(20 * (editingModel.cfgMultiplier || 1) * 100) / 100 }}
                    </small>
                </div>
                <div class="form-field enabled-field">
                    <label>Enabled</label>
                    <ToggleSwitch v-model="editingModel.enabled" />
                </div>
            </div>

            <div class="form-row">
                <div class="form-field method-field">
                    <label>Method</label>
                    <Select v-model="editingModel.method" :options="methodOptions" fluid />
                </div>
                <div class="form-field flex-1">
                    <label>Endpoint URL</label>
                    <InputText v-model="editingModel.url" fluid
                        placeholder="http://127.0.0.1:2504/api/generate or /v1/images/generations" />
                </div>
            </div>

            <div class="form-field">
                <label>HTTP Headers (JSON object or Key: Value lines)</label>
                <Textarea v-model="editingModel.headers" rows="3" fluid class="mono-input"
                    placeholder='{"Content-Type": "application/json", "Authorization": "Bearer ..."}' />
            </div>

            <div class="form-field">
                <div class="label-with-tools">
                    <label>Request Payload Template (JSON)</label>
                    <div class="token-list">
                        <span v-for="token in placeholderTokens" :key="token" class="token-chip"
                            @click="insertPlaceholder(token)" title="Click to insert into payload">
                            {{ token }}
                        </span>
                    </div>
                </div>
                <Textarea ref="payloadTextareaRef" v-model="editingModel.payload" rows="7" fluid class="mono-input"
                    :disabled="editingModel.method === 'GET'"
                    placeholder='{"positive_prompt": "{prompt}", "negative_prompt": "{negative}", "steps": {steps}, "cfg": {cfg}, "seed": {seed}, "lora_strength": {lora_strength}, "auto_trigger": {auto_trigger}}' />
                <small class="hint">
                    Supported variables: {prompt}, {negative}, {cfg}, {steps}, {seed}, {lora_strength}, {auto_trigger},
                    {ratio} (1:1, 16:9, 9:16), {width}, {height}, {size}
                </small>
            </div>

            <div class="form-row">
                <div class="form-field">
                    <label>Output Format</label>
                    <SelectButton v-model="editingModel.responseType" :options="responseTypeOptions"
                        optionLabel="label" optionValue="value" :allowEmpty="false" size="small" />
                </div>
                <div class="form-field flex-1">
                    <label>Image Field (JSON Path)</label>
                    <InputText v-model="editingModel.imageField" fluid
                        :disabled="editingModel.responseType === 'image'"
                        placeholder="b64_json, data[0].b64_json, data[0].url, local_path" />
                    <small class="hint">Supports URL (auto-download), Base64, Data URL, or local file path</small>
                </div>
                <div class="form-field flex-1">
                    <label>Error Message Field (JSON Path)</label>
                    <InputText v-model="editingModel.errorField" fluid placeholder="detail, error.message, message" />
                    <small class="hint">Extracted into an error SVG card if generation fails</small>
                </div>
            </div>
        </div>

        <template #footer>
            <Button label="Cancel" severity="secondary" @click="editDialogVisible = false" />
            <Button label="Save" icon="pi pi-check" @click="saveModel" />
        </template>
    </Dialog>
</template>

<style scoped>
.model-edit-dialog {
    width: 48rem;
    max-width: 95vw;
}

.toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
}

.mb-3 {
    margin-bottom: 1rem;
}

.builtin-intro {
    font-size: 0.875rem;
    color: var(--p-surface-400);
    margin: 0 0 0.75rem 0;
}

.model-name-cell {
    font-weight: 600;
}

.endpoint-cell {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    max-width: 17rem;
}

.url-text {
    font-family: monospace;
    font-size: 0.75rem;
    color: var(--p-surface-300);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.output-cell {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    align-items: flex-start;
}

.field-hint {
    font-size: 0.7rem;
    color: var(--p-surface-400);
}

.mini-tag {
    font-size: 0.65rem;
    padding: 0.1rem 0.4rem;
}

.action-buttons {
    display: flex;
    gap: 0.2rem;
}

.empty-state {
    text-align: center;
    padding: 2rem;
    color: var(--p-surface-400);
}

.empty-state i {
    font-size: 2rem;
    margin-bottom: 0.5rem;
}

.edit-form {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
}

.form-row {
    display: flex;
    gap: 0.75rem;
    align-items: flex-start;
    flex-wrap: wrap;
}

.flex-1 {
    flex: 1;
    min-width: 12rem;
}

.method-field {
    width: 7rem;
}

.enabled-field {
    align-items: center;
    min-width: 4.5rem;
}

.cfg-mult-field {
    width: 9.5rem;
}

.form-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
}

.form-field label {
    font-weight: 500;
    font-size: 0.85rem;
}

.mono-input {
    font-family: monospace;
    font-size: 0.82rem;
}

.hint {
    font-size: 0.73rem;
    color: var(--p-surface-400);
}

.preset-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
}

.preset-btn {
    font-size: 0.75rem !important;
    padding: 0.25rem 0.55rem !important;
}

.label-with-tools {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
}

.token-list {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
}

.token-chip {
    font-family: monospace;
    font-size: 0.72rem;
    padding: 0.1rem 0.4rem;
    border-radius: 4px;
    background: var(--app-elevated);
    color: var(--app-accent);
    cursor: pointer;
    user-select: none;
    transition: background-color 0.15s;
}

.token-chip:hover {
    background: var(--app-hover);
}

.moss-settings {
    display: flex;
    flex-direction: column;
    gap: 1rem;
}

.moss-inline-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
}

.moss-footer-actions {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
}

.settings-shell {
    display: flex;
    gap: 1rem;
    min-height: 430px;
}

.settings-rail {
    width: 176px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding-right: 0.75rem;
    border-right: 1px solid var(--app-border);
}

.rail-item {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.55rem 0.7rem;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--app-text-muted);
    font-size: 0.84rem;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
    transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.rail-item:hover {
    background: var(--app-elevated);
    color: var(--app-text);
}

.rail-item:focus-visible {
    outline: 2px solid var(--app-accent);
    outline-offset: 1px;
}

.rail-item.active {
    background: var(--app-accent-soft);
    border-color: var(--app-accent-border);
    color: var(--app-accent);
    font-weight: 600;
}

.settings-content {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    padding-right: 0.25rem;
}

.section-header h3 {
    margin: 0 0 0.35rem 0;
    font-size: 1rem;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--app-text);
}

.section-divider {
    height: 1px;
    background: var(--app-border);
    margin: 0.15rem 0;
}

.colab-tail-box {
    padding: 0.55rem 0.7rem;
    border-radius: 6px;
    background: var(--app-panel);
    border: 1px solid var(--app-border);
}

.custom-endpoints-subsection {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
}

.subsection-heading {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--app-text-muted);
}

.custom-endpoints-subsection .empty-state {
    padding: 0.75rem;
}
</style>
