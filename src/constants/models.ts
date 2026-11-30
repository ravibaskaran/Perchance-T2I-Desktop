export interface ModelInfo {
    id: string;
    name: string;
    pollenPerImage: number; // approximate pollen cost per image
    isNew?: boolean;
    deprecated?: boolean;
    sfwOnly?: boolean;
    note?: string;
}

export const models: ModelInfo[] = [
    {
        id: 'flux',
        name: 'Flux Schnell',
        pollenPerImage: 0.0002,
        sfwOnly: true,
        note: 'Cloudflare Workers AI via manh9011 worker (blocks NSFW prompts)',
    },
    {
        id: 'zimage',
        name: 'Z-Image Turbo',
        pollenPerImage: 0.0002,
        note: 'Pollinations via manh9011 worker',
    },
    {
        id: 'turbo',
        name: 'SDXL Turbo',
        pollenPerImage: 0.0003,
        deprecated: true,
        note: 'Deprecated by Cloudflare on 2026-11-20 (HTTP 410)',
    },
];

export const defaultModel = 'zimage';

export const getModelById = (id: string): ModelInfo | undefined => {
    return models.find(m => m.id === id);
};
