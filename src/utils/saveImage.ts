import { insertPngTextChunks, isPngBytes, stripPngMetadata } from './pngMetadata';

export const isTauri = () => {
    return !!(window as any).__TAURI_INTERNALS__;
};

function dataUrlToUint8Array(dataUrl: string): Uint8Array {
    const [_, base64Data] = dataUrl.split(',');
    if (!base64Data) {
        throw new Error('Invalid data URL');
    }
    const binary = atob(base64Data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function arrayBufferToUint8Array(buffer: ArrayBuffer): Uint8Array {
    return new Uint8Array(buffer);
}

async function ensurePngBytes(rawBytes: Uint8Array): Promise<Uint8Array> {
    if (isPngBytes(rawBytes)) return rawBytes;
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
        return rawBytes;
    }
    const blob = new Blob([new Uint8Array(rawBytes)]);
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) { bmp.close?.(); throw new Error('PNG conversion is not available.'); }
    ctx.drawImage(bmp, 0, 0);
    bmp.close?.();
    const pngDataUrl = canvas.toDataURL('image/png');
    return dataUrlToUint8Array(pngDataUrl);
}

export async function prepareExportBytes(
    rawBytes: Uint8Array,
    metadataEntries?: [string, string][],
    stripMetadata: boolean = false
): Promise<Uint8Array> {
    const pngBytes = await ensurePngBytes(rawBytes);
    if (!isPngBytes(pngBytes)) throw new Error('PNG conversion failed.');
    if (stripMetadata) return stripPngMetadata(pngBytes);
    if (!metadataEntries || metadataEntries.length === 0) return pngBytes;
    return insertPngTextChunks(pngBytes, metadataEntries);
}

// Web fallback download
async function downloadWeb(url: string, filename: string) {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

export async function saveImageWithDialog(options: {
    dataUrl?: string | null;
    sourceUrl?: string | null;
    defaultFileName: string;
    metadataEntries?: [string, string][];
    stripMetadata?: boolean;
}) {
    let rawBytes: Uint8Array;
    if (options.dataUrl) {
        rawBytes = dataUrlToUint8Array(options.dataUrl);
    } else if (options.sourceUrl) {
        const response = await fetch(options.sourceUrl);
        const buffer = await response.arrayBuffer();
        rawBytes = arrayBufferToUint8Array(buffer);
    } else {
        throw new Error('No image data provided');
    }

    const finalBytes = await prepareExportBytes(
        rawBytes,
        options.metadataEntries,
        options.stripMetadata
    );

    if (!isTauri()) {
        const blob = new Blob([new Uint8Array(finalBytes)], { type: 'image/png' });
        const objectUrl = URL.createObjectURL(blob);
        try {
            await downloadWeb(objectUrl, options.defaultFileName);
        } finally {
            setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        }
        return;
    }

    try {
        const { save } = await import('@tauri-apps/plugin-dialog');
        const { writeFile } = await import('@tauri-apps/plugin-fs');

        const filePath = await save({
            defaultPath: options.defaultFileName,
            filters: [{ name: 'PNG Image', extensions: ['png'] }]
        });

        if (!filePath) return;

        const normalizedPath = filePath.replace(/^\\\?\\/, '');
        await writeFile(normalizedPath, finalBytes);
    } catch (e) {
        console.error('Tauri save failed:', e);
        throw e;
    }
}