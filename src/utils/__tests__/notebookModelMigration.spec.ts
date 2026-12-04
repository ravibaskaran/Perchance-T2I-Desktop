import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { localStoragePlugin } from '../persistencePlugin';
import { COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID, useModelsStore, type CustomModel } from '../../stores/modelsStore';
import { useGeneratorStore } from '../../stores/generatorStore';
import { generateImage } from '../textToImageApi';

function customModel(id: string, values: Partial<CustomModel> = {}): CustomModel {
    return {
        id,
        name: `Saved ${id}`,
        url: 'http://127.0.0.1:2504/api/generate',
        method: 'POST',
        headers: '{"X-Legacy":"value"}',
        payload: '{"prompt":"{prompt}"}',
        responseType: 'json',
        imageField: 'b64_json',
        errorField: 'detail',
        enabled: false,
        isBuiltIn: false,
        ...values,
    };
}

describe('registered notebook model migration', () => {
    beforeEach(() => {
        localStorage.clear();
        const pinia = createPinia();
        pinia.use(localStoragePlugin);
        createApp({}).use(pinia);
        setActivePinia(pinia);
    });

    it('preserves saved endpoint settings while keeping registered notebooks selectable', async () => {
        const savedMoss = customModel(COLAB_MOSS_MODEL_ID, { name: 'My MOSS Notebook', url: 'http://127.0.0.1:2504/api/v2/generate' });
        const savedJanku = customModel(COLAB_PEPPER0_MODEL_ID);
        const userEndpoint = customModel('my-local-service', {
            name: 'My Local Service',
            enabled: false,
            url: 'http://localhost:2504/api/generate',
            headers: '{"X-Custom-Header":"preserve"}',
            payload: '{"input":"{prompt}"}',
        });
        localStorage.setItem('models', JSON.stringify({
            customModels: [
                savedMoss,
                savedJanku,
                userEndpoint,
            ],
        }));

        const models = useModelsStore();
        await models.initColabEnvironment();

        const moss = models.getCustomModelById(COLAB_MOSS_MODEL_ID)!;
        const janku = models.getCustomModelById(COLAB_PEPPER0_MODEL_ID)!;
        expect(moss).toEqual(savedMoss);
        expect(janku).toEqual(savedJanku);
        expect(models.availableModels.map((model) => model.id)).toContain(COLAB_MOSS_MODEL_ID);
        expect(models.availableModels.map((model) => model.id)).toContain(COLAB_PEPPER0_MODEL_ID);

        expect(models.getCustomModelById('my-local-service')).toEqual(userEndpoint);
        expect(models.availableModels.map((model) => model.id)).not.toContain('my-local-service');
    });

    it('blocks HTTP generation for saved notebook IDs even when legacy URLs remain configured', async () => {
        const models = useModelsStore();
        models.customModels = [
            customModel(COLAB_MOSS_MODEL_ID),
            customModel(COLAB_PEPPER0_MODEL_ID),
        ];
        const generator = useGeneratorStore();
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        try {
            for (const modelId of [COLAB_MOSS_MODEL_ID, COLAB_PEPPER0_MODEL_ID]) {
                generator.config.model = modelId;
                await expect(generateImage(generator.config, { throwOnError: true }))
                    .rejects.toThrow('Notebook models require the manual browser handoff');
            }
            expect(fetchMock).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
