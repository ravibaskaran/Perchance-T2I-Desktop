import { describe, it, expect, beforeEach } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { localStoragePlugin } from '../persistencePlugin';
import {
    COLAB_MOSS_MODEL_ID,
    COLAB_PEPPER0_MODEL_ID,
    COLAB_PRESET_IDS,
    MODEL_PRESETS,
    useModelsStore,
} from '../../stores/modelsStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import {
    COLAB_MOSS_NOTEBOOK_URL,
    COLAB_NOTEBOOK_DEFAULT_MODEL_ID,
    buildColabNotebookHandoff,
    type ColabHandoffInput,
    type NotebookField,
} from '../colabRegistry';

function input(overrides: Partial<ColabHandoffInput> = {}): ColabHandoffInput {
    return {
        modelId: COLAB_MOSS_MODEL_ID,
        prompt: 'a quiet courtyard',
        negativePrompt: 'watermark',
        width: 1024,
        height: 1024,
        steps: 30,
        cfg: 3,
        seed: 42,
        loraStrength: 1,
        autoTrigger: false,
        variant: 'sft',
        samplerName: 'er_sde',
        scheduler: 'simple',
        enableSlg: true,
        loraFilename: 'None',
        ...overrides,
    };
}

function field(bundle: ReturnType<typeof buildColabNotebookHandoff>, key: string): NotebookField {
    const found = bundle.fields.find((entry) => entry.key === key);
    if (!found) throw new Error(`Missing field ${key}`);
    return found;
}

function setupPinia() {
    const pinia = createPinia();
    pinia.use(localStoragePlugin);
    createApp({}).use(pinia);
    setActivePinia(pinia);
    localStorage.clear();
}

describe('manual Colab notebook handoff', () => {
    beforeEach(() => {
        setupPinia();
    });

    it('emits the exact MOSS text-to-image fields in order', () => {
        const bundle = buildColabNotebookHandoff(input());
        const expected = [
            'MODEL_CHOICE',
            'PROMPT',
            'NEGATIVE_PROMPT',
            'WIDTH',
            'HEIGHT',
            'LORA_FILENAME',
            'LORA_STRENGTH',
            'STEPS',
            'CFG',
            'SAMPLER_NAME',
            'SCHEDULER',
            'SEED',
            'ENABLE_SLG',
            'AUTO_DOWNLOAD',
        ];
        expect(bundle.workflow).toBe('moss_t2i');
        expect(bundle.cellTitle).toBe('3. MOSS-Image Text-to-Image Generation');
        expect(bundle.verified).toBe(true);
        expect(bundle.notebookUrl).toBe(COLAB_MOSS_NOTEBOOK_URL);
        expect(bundle.fields.map((entry) => entry.key)).toEqual(expected);
        expect(bundle.fields.map((entry) => entry.label)).toEqual(expected);
        expect(field(bundle, 'MODEL_CHOICE').value).toBe('SFT (instruction-tuned)');
        expect(field(bundle, 'MODEL_CHOICE').allowed).toEqual(['SFT (instruction-tuned)', 'Base (raw)']);
        expect(field(bundle, 'AUTO_DOWNLOAD').value).toBe('True');
        expect(field(bundle, 'ENABLE_SLG').value).toBe('True');
    });

    it('emits the MOSS edit fields without size, sampler, scheduler or SLG', () => {
        const bundle = buildColabNotebookHandoff(
            input({ workflow: 'edit', prompt: 'make it blue', referenceFileName: 'source.png' })
        );
        expect(bundle.workflow).toBe('moss_edit');
        expect(bundle.cellTitle).toBe('4. MOSS-Image Edit');
        expect(bundle.verified).toBe(true);
        expect(bundle.fields.map((entry) => entry.key)).toEqual([
            'UPLOAD_SOURCE_IMAGE',
            'MODEL_CHOICE',
            'EDIT_INSTRUCTION',
            'NEGATIVE_PROMPT',
            'LORA_FILENAME',
            'LORA_STRENGTH',
            'STEPS',
            'CFG',
            'SEED',
            'AUTO_DOWNLOAD',
        ]);
        expect(bundle.fields.some((entry) => ['WIDTH', 'HEIGHT', 'SAMPLER_NAME', 'SCHEDULER', 'ENABLE_SLG'].includes(entry.key))).toBe(false);
        expect(field(bundle, 'UPLOAD_SOURCE_IMAGE').value).toBe('True');
        expect(bundle.notes.join(' ')).toContain('source.png');
        expect(bundle.notes.join(' ')).toContain('CFG 4.0');
    });

    it('maps the app MOSS variant to MODEL_CHOICE', () => {
        expect(field(buildColabNotebookHandoff(input({ variant: 'sft' })), 'MODEL_CHOICE').value).toBe(
            'SFT (instruction-tuned)'
        );
        expect(field(buildColabNotebookHandoff(input({ variant: 'base' })), 'MODEL_CHOICE').value).toBe('Base (raw)');
    });

    it('rounds and clamps MOSS dimensions with a warning naming old and new values', () => {
        const bundle = buildColabNotebookHandoff(input({ width: 1000, height: 5000 }));
        expect(field(bundle, 'WIDTH').value).toBe('1008');
        expect(field(bundle, 'HEIGHT').value).toBe('2048');
        expect(bundle.warnings.some((warning) => warning.includes('1000') && warning.includes('1008'))).toBe(true);
        expect(bundle.warnings.some((warning) => warning.includes('5000') && warning.includes('2048'))).toBe(true);
        expect(field(bundle, 'WIDTH').warning).toContain('1008');
        expect(field(bundle, 'HEIGHT').warning).toContain('2048');
    });

    it('warns about out-of-range steps without changing the value', () => {
        const bundle = buildColabNotebookHandoff(input({ steps: 75 }));
        expect(field(bundle, 'STEPS').value).toBe('75');
        expect(bundle.warnings.some((warning) => /10 to 50/.test(warning))).toBe(true);
        expect(field(bundle, 'STEPS').warning).toMatch(/10 to 50/);
    });

    it('warns about unsupported persisted sampler, scheduler, LoRA strength and variant without silent substitution', () => {
        const bundle = buildColabNotebookHandoff(
            input({
                samplerName: 'not_a_sampler' as never,
                scheduler: 'not_a_scheduler' as never,
                loraStrength: 3.5,
                variant: 'turbo' as never,
            })
        );
        expect(field(bundle, 'SAMPLER_NAME').value).toBe('not_a_sampler');
        expect(field(bundle, 'SAMPLER_NAME').warning).toContain('not in the notebook sampler list');
        expect(field(bundle, 'SCHEDULER').value).toBe('not_a_scheduler');
        expect(field(bundle, 'SCHEDULER').warning).toContain('not in the notebook scheduler list');
        expect(field(bundle, 'LORA_STRENGTH').value).toBe('3.5');
        expect(field(bundle, 'LORA_STRENGTH').warning).toContain('outside 0 to 2');
        expect(field(bundle, 'MODEL_CHOICE').value).toBe('SFT (instruction-tuned)');
        expect(bundle.warnings.some((warning) => warning.includes('not a recognized variant'))).toBe(true);
        expect(bundle.warnings.some((warning) => warning.includes('SAMPLER_NAME'))).toBe(true);
        expect(bundle.warnings.some((warning) => warning.includes('SCHEDULER'))).toBe(true);
        expect(bundle.warnings.some((warning) => warning.includes('LORA_STRENGTH'))).toBe(true);
    });

    it('reads the Edit sampler and scheduler note from notebook revision 7041db27', () => {
        const bundle = buildColabNotebookHandoff(input({ workflow: 'edit' }));
        expect(bundle.notes.some((note) => note.startsWith(
            'As read from notebook revision 7041db27, the Edit cell fixes the sampler to euler and scheduler to normal'
        ))).toBe(true);
    });

    it('rejects unsafe LoRA filenames and keeps safe or auto choices', () => {
        const unsafePath = buildColabNotebookHandoff(input({ loraFilename: '../../evil.safetensors' }));
        expect(field(unsafePath, 'LORA_FILENAME').value).toBe('None');
        expect(unsafePath.warnings.some((warning) => warning.includes('LORA_FILENAME'))).toBe(true);
        expect(field(unsafePath, 'LORA_FILENAME').warning).toContain('LORA_FILENAME');

        expect(field(buildColabNotebookHandoff(input({ loraFilename: 'https://example.com/a.safetensors' })), 'LORA_FILENAME').value).toBe('None');
        expect(field(buildColabNotebookHandoff(input({ loraFilename: 'model.ckpt' })), 'LORA_FILENAME').value).toBe('None');
        expect(field(buildColabNotebookHandoff(input({ loraFilename: 'auto' })), 'LORA_FILENAME').value).toBe('auto');
        expect(field(buildColabNotebookHandoff(input({ loraFilename: 'my_lora.safetensors' })), 'LORA_FILENAME').value).toBe(
            'my_lora.safetensors'
        );
    });

    it('uses SEED 0 for random and warns without claiming a verified notebook report', () => {
        for (const seed of [0, -7]) {
            const bundle = buildColabNotebookHandoff(input({ seed }));
            expect(field(bundle, 'SEED').value).toBe('0');
            expect(bundle.seedMode).toBe('random');
            expect(bundle.warnings.some((warning) => warning.includes('0 means random'))).toBe(true);
            expect(bundle.warnings.some((warning) => warning.includes('effective seed'))).toBe(true);
            expect(bundle.warnings.some((warning) => warning.includes('Details'))).toBe(false);
            expect(field(bundle, 'SEED').warning).toContain('0 means random');
        }
    });

    it('keeps a positive fixed seed', () => {
        const bundle = buildColabNotebookHandoff(input({ seed: 1234 }));
        expect(field(bundle, 'SEED').value).toBe('1234');
        expect(bundle.seedMode).toBe('fixed');
        expect(bundle.warnings.some((warning) => warning.includes('0 means random'))).toBe(false);
    });

    it('keeps multiline prompts and adds a single-line copy with a warning', () => {
        const prompt = 'line one\nline two 日本語 🏮';
        const bundle = buildColabNotebookHandoff(input({ prompt }));
        const promptField = field(bundle, 'PROMPT');
        expect(promptField.value).toBe(prompt);
        expect(promptField.singleLineValue).toBe('line one, line two 日本語 🏮');
        expect(promptField.warning).toContain('single-line');
        expect(bundle.warnings.some((warning) => warning.includes('single-line'))).toBe(true);
    });

    it('passes Unicode through unchanged', () => {
        const prompt = 'Привет, 世界, Tiếng Việt, Emoji 🎨';
        expect(field(buildColabNotebookHandoff(input({ prompt })), 'PROMPT').value).toBe(prompt);
    });

    it('keeps JANKU unverified with its own settings and full block field', () => {
        const bundle = buildColabNotebookHandoff(
            input({
                modelId: COLAB_PEPPER0_MODEL_ID,
                prompt: 'a lantern',
                negativePrompt: 'blur',
                width: 768,
                height: 512,
                steps: 22,
                cfg: 5,
                seed: 0,
                loraStrength: 0.7,
                autoTrigger: true,
            })
        );
        expect(bundle.workflow).toBe('janku');
        expect(bundle.cellTitle).toBe('JANKU v5 + Pepper0');
        expect(bundle.verified).toBe(false);
        expect(bundle.notes).toContain('These field names have not been checked against the JANKU notebook.');
        expect(bundle.fields.map((entry) => entry.key)).toEqual([
            'positive_prompt',
            'negative_prompt',
            'width',
            'height',
            'steps',
            'cfg',
            'seed',
            'lora_strength',
            'auto_trigger',
            'parameters_block',
        ]);
        expect(field(bundle, 'positive_prompt').value).toBe('a lantern');
        expect(field(bundle, 'width').value).toBe('768');
        expect(field(bundle, 'seed').value).toBe('0');
        expect(field(bundle, 'auto_trigger').value).toBe('True');
        expect(field(bundle, 'parameters_block').value).toContain('seed = 0  # 0 = random');
        expect(bundle.fields.map((entry) => entry.key)).not.toContain('MODEL_CHOICE');
    });

    it('keeps sourceDigest stable for equal input and changes it with the draft', () => {
        const first = buildColabNotebookHandoff(input());
        const second = buildColabNotebookHandoff(input());
        const changed = buildColabNotebookHandoff(input({ prompt: 'a different prompt' }));
        expect(first.sourceDigest).toBe(second.sourceDigest);
        expect(changed.sourceDigest).not.toBe(first.sourceDigest);
    });

    it('contains no paid, compute-unit or eligibility wording', () => {
        const text = JSON.stringify([
            buildColabNotebookHandoff(input()),
            buildColabNotebookHandoff(input({ workflow: 'edit' })),
            buildColabNotebookHandoff(input({ modelId: COLAB_PEPPER0_MODEL_ID })),
        ]);
        expect(text).not.toMatch(/paid|compute[- ]?unit|eligib|free tier|headless/i);
    });
});

describe('Colab notebook defaults and migration', () => {
    beforeEach(() => {
        setupPinia();
    });

    it('defaults a new install to MOSS before JANKU', () => {
        expect(COLAB_NOTEBOOK_DEFAULT_MODEL_ID).toBe(COLAB_MOSS_MODEL_ID);
        expect(COLAB_PRESET_IDS).toEqual([COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID]);
        expect(MODEL_PRESETS[0].id).toBe(COLAB_MOSS_MODEL_ID);
        expect(MODEL_PRESETS[1].id).toBe(COLAB_PEPPER0_MODEL_ID);

        const models = useModelsStore();
        expect(models.colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);
        expect(models.customModels.map((model) => model.id)).toEqual([COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID]);
    });

    it('preserves an explicit saved JANKU selection', async () => {
        localStorage.setItem(
            'generator',
            JSON.stringify({ config: { provider: 'proxy', model: COLAB_PEPPER0_MODEL_ID } })
        );
        const models = useModelsStore();
        const generator = useGeneratorStore();
        await generator.loadHistoryImages();
        await models.initColabEnvironment();
        expect(generator.config.model).toBe(COLAB_PEPPER0_MODEL_ID);
        expect(models.colabActiveModelId).toBe(COLAB_PEPPER0_MODEL_ID);
    });

    it('never turns a saved non-notebook model into a Colab model', async () => {
        localStorage.setItem('generator', JSON.stringify({ config: { provider: 'proxy', model: 'zimage' } }));
        const models = useModelsStore();
        const generator = useGeneratorStore();
        await generator.loadHistoryImages();
        await models.initColabEnvironment();
        expect(generator.config.model).toBe('zimage');
        expect(models.colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);
    });

    it('migrates legacy Colab custom models and draft ids to MOSS without rewriting history', async () => {
        localStorage.setItem(
            'generator',
            JSON.stringify({
                config: { provider: 'proxy', model: 'colab-zimage-turbo' },
                promptGroups: [
                    {
                        id: 'historic',
                        createdAt: 1700000000000,
                        config: {
                            provider: 'proxy',
                            prompt: 'old prompt',
                            negative: '',
                            artStyle: 'No Style',
                            model: 'colab-zimage-turbo',
                            guidanceScale: 7,
                            width: 1024,
                            height: 1024,
                            language: 'en',
                        },
                        images: [],
                    },
                ],
            })
        );
        const models = useModelsStore();
        models.customModels = [
            {
                id: 'colab-zimage-turbo',
                name: 'Legacy',
                url: 'http://127.0.0.1:2504/api/generate',
                method: 'POST',
                headers: '',
                payload: '{}',
                responseType: 'json',
                imageField: 'b64_json',
                errorField: 'detail',
                enabled: true,
                isBuiltIn: false,
            },
            {
                id: 'user-custom-rest',
                name: 'My Custom REST',
                url: 'https://example.com/gen',
                method: 'POST',
                headers: '',
                payload: '{}',
                responseType: 'json',
                imageField: 'b64_json',
                errorField: 'detail',
                enabled: true,
                isBuiltIn: false,
            },
        ];

        const generator = useGeneratorStore();
        await generator.loadHistoryImages();
        await models.initColabEnvironment();

        expect(models.customModels.map((model) => model.id)).toContain(COLAB_MOSS_MODEL_ID);
        expect(models.customModels.map((model) => model.id)).toContain('user-custom-rest');
        expect(models.customModels.map((model) => model.id)).not.toContain('colab-zimage-turbo');
        expect(generator.config.model).toBe(COLAB_MOSS_MODEL_ID);
        expect(generator.promptGroups[0].config.model).toBe('colab-zimage-turbo');
    });

    it('reports MOSS from the active-notebook getter before generator sync when the draft is not a notebook model', () => {
        localStorage.setItem('models', JSON.stringify({ colabActiveModelId: COLAB_PEPPER0_MODEL_ID }));
        localStorage.setItem('generator', JSON.stringify({ config: { provider: 'proxy', model: 'zimage' } }));
        const models = useModelsStore();
        expect(models.activeNotebookModelId).toBe(COLAB_MOSS_MODEL_ID);
    });

    it('treats a stale persisted JANKU active model as MOSS when the draft is not a notebook model', async () => {
        localStorage.setItem('models', JSON.stringify({ colabActiveModelId: COLAB_PEPPER0_MODEL_ID }));
        localStorage.setItem('generator', JSON.stringify({ config: { provider: 'proxy', model: 'zimage' } }));
        const models = useModelsStore();
        const generator = useGeneratorStore();
        await generator.loadHistoryImages();
        await models.initColabEnvironment();
        expect(generator.config.model).toBe('zimage');
        expect(models.colabActiveModelId).toBe(COLAB_MOSS_MODEL_ID);
    });
});
