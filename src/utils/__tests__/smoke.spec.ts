import { describe, it, expect } from 'vitest';
import { getStyleThumbSlug } from '../styleThumbnails';

describe('test harness baseline', () => {
    it('runs Vitest with TypeScript modules', () => {
        expect(getStyleThumbSlug('Painted Anime')).toBe('painted-anime');
    });
});
