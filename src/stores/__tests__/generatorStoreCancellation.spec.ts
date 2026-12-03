import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useGeneratorStore } from '../generatorStore';
import * as imageCache from '../../utils/imageCache';
import * as textToImageApi from '../../utils/textToImageApi';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

describe('generator cancellation', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        vi.restoreAllMocks();
    });

    it('ignores a late completion after cancellation without clearing a newer run', async () => {
        const store = useGeneratorStore();
        store.config = {
            ...store.config,
            prompt: 'first prompt',
            language: 'en',
            count: 1,
            useSeed: false,
        };

        const firstResponse = deferred<Blob>();
        const secondResponse = deferred<Blob>();
        const generateImage = vi.spyOn(textToImageApi, 'generateImage')
            .mockReturnValueOnce(firstResponse.promise)
            .mockReturnValueOnce(secondResponse.promise);
        const saveToCache = vi.spyOn(imageCache, 'saveToCache').mockResolvedValue(undefined);
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:generated-image');

        const firstRun = store.generate();
        await vi.waitFor(() => expect(generateImage).toHaveBeenCalledTimes(1));
        const cancelledGroup = store.selectedGroup!;
        const cancelledImageId = cancelledGroup.images[0].id;

        await store.cancelActiveGeneration();
        expect(store.isGenerating).toBe(false);
        expect(cancelledGroup.images.find((image) => image.id === cancelledImageId)).toMatchObject({
            status: 'failed',
            errorMessage: 'Cancelled by user.',
        });

        store.config = { ...store.config, prompt: 'second prompt' };
        const secondRun = store.generate();
        await vi.waitFor(() => expect(generateImage).toHaveBeenCalledTimes(2));
        const activeGroup = store.selectedGroup!;
        const activeImageId = activeGroup.images[0].id;
        expect(store.isGenerating).toBe(true);

        firstResponse.resolve(new Blob(['stale image'], { type: 'image/png' }));
        await firstRun;

        expect(store.isGenerating).toBe(true);
        expect(cancelledGroup.images.find((image) => image.id === cancelledImageId)).toMatchObject({
            status: 'failed',
            errorMessage: 'Cancelled by user.',
        });
        expect(activeGroup.images.find((image) => image.id === activeImageId)?.status).toBe('pending');
        expect(saveToCache).not.toHaveBeenCalled();

        secondResponse.resolve(new Blob(['current image'], { type: 'image/png' }));
        await secondRun;

        expect(store.isGenerating).toBe(false);
        expect(cancelledGroup.images.find((image) => image.id === cancelledImageId)?.status).toBe('failed');
        expect(activeGroup.images.find((image) => image.id === activeImageId)?.status).toBe('completed');
        expect(saveToCache).toHaveBeenCalledTimes(1);
    });
});
