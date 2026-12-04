import { describe, expect, it } from 'vitest';
import {
    COLAB_MOSS_MODEL_ID,
    COLAB_CAPABILITY_REGISTRY,
    buildColabNotebookHandoff,
    type ColabHandoffInput,
} from '../colabRegistry';

const baseInput: ColabHandoffInput = {
    modelId: COLAB_MOSS_MODEL_ID,
    prompt: 'a quiet courtyard',
    negativePrompt: '',
    width: 1024,
    height: 1024,
    steps: 30,
    cfg: 3,
    seed: 0,
    loraStrength: 1,
    autoTrigger: false,
    variant: 'sft',
    samplerName: 'euler',
    scheduler: 'simple',
    enableSlg: true,
    loraFilename: 'None',
};

describe('MOSS notebook CFG handoff', () => {
    it('represents the notebook CFG as unbounded and passes numeric values through', () => {
        expect(COLAB_CAPABILITY_REGISTRY[COLAB_MOSS_MODEL_ID].limits).toMatchObject({
            cfgMin: null,
            cfgMax: null,
            cfgStep: null,
        });

        const bundle = buildColabNotebookHandoff({ ...baseInput, cfg: 12.75 });
        expect(bundle.fields.find((field) => field.key === 'CFG')?.value).toBe('12.75');
        expect(bundle.warnings.some((warning) => /CFG/i.test(warning))).toBe(false);
    });

    it('falls back to the notebook workflow default for a non-finite CFG', () => {
        const t2i = buildColabNotebookHandoff({ ...baseInput, cfg: Number.NaN });
        expect(t2i.fields.find((field) => field.key === 'CFG')?.value).toBe('3');
        expect(t2i.warnings.some((warning) => warning.includes('CFG was not a finite number'))).toBe(true);

        const edit = buildColabNotebookHandoff({
            ...baseInput,
            cfg: Number.NaN,
            workflow: 'edit',
        });
        expect(edit.fields.find((field) => field.key === 'CFG')?.value).toBe('4');
    });
});
