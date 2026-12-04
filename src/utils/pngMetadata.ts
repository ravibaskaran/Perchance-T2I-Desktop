import type { GeneratedImage } from '../stores/generatorStore';
import { COLAB_MOSS_MODEL_ID } from './colabRegistry';
import {
    formatProviderLabel,
    normalizeMossMode,
    type GenerationSnapshot,
    type InspectedRecord,
} from './generationSnapshot';
import { MOSS_CANONICAL_MODEL } from './mossLogic';

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
export const MAX_PNG_TEXT_BYTES = 16 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(typeBytes: Uint8Array, dataBytes: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < typeBytes.length; i++) {
        c = CRC_TABLE[(c ^ typeBytes[i]) & 0xff] ^ (c >>> 8);
    }
    for (let i = 0; i < dataBytes.length; i++) {
        c = CRC_TABLE[(c ^ dataBytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function readU32BE(buf: Uint8Array, offset: number): number {
    return (
        ((buf[offset] << 24) |
            (buf[offset + 1] << 16) |
            (buf[offset + 2] << 8) |
            buf[offset + 3]) >>>
        0
    );
}

function writeU32BE(val: number): Uint8Array {
    return new Uint8Array([(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff]);
}

function isAscii(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code > 0x7f || code === 0) return false;
    }
    return true;
}

export function isPngBytes(bytes: Uint8Array): boolean {
    if (bytes.length < 8) return false;
    for (let i = 0; i < 8; i++) {
        if (bytes[i] !== PNG_SIG[i]) return false;
    }
    return true;
}

// Retain rendering chunks while discarding text, EXIF and other ancillary metadata.
export function stripPngMetadata(bytes: Uint8Array): Uint8Array {
    if (!isPngBytes(bytes)) throw new Error('Not a valid PNG file.');
    const keep = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sRGB', 'sBIT']);
    const parts: Uint8Array[] = [bytes.subarray(0, 8)];
    let pos = 8;
    let ended = false;
    while (pos + 12 <= bytes.length) {
        const end = pos + 12 + readU32BE(bytes, pos);
        if (end > bytes.length) throw new Error('Truncated PNG chunk.');
        const type = textDecoder.decode(bytes.subarray(pos + 4, pos + 8));
        if (keep.has(type) || (bytes[pos + 4] & 32) === 0) parts.push(bytes.subarray(pos, end));
        pos = end;
        if (type === 'IEND') { ended = true; break; }
    }
    if (!ended) throw new Error('Missing PNG end chunk.');
    const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.length; }
    return result;
}

function encodeChunk(typeName: string, data: Uint8Array): Uint8Array {
    const typeBytes = textEncoder.encode(typeName);
    const lenBytes = writeU32BE(data.length);
    const crcBytes = writeU32BE(crc32(typeBytes, data));
    const chunk = new Uint8Array(12 + data.length);
    chunk.set(lenBytes, 0);
    chunk.set(typeBytes, 4);
    chunk.set(data, 8);
    chunk.set(crcBytes, 8 + data.length);
    return chunk;
}

function encodeTextChunk(key: string, value: string): Uint8Array {
    if (!key || key.includes('\0')) {
        throw new Error('Invalid PNG metadata key');
    }
    const keyBytes = textEncoder.encode(key);
    const valBytes = textEncoder.encode(value);
    if (valBytes.length > MAX_PNG_TEXT_BYTES) {
        throw new Error(`Metadata value for "${key}" exceeds 16 KiB cap`);
    }

    if (isAscii(value)) {
        const data = new Uint8Array(keyBytes.length + 1 + valBytes.length);
        data.set(keyBytes, 0);
        data[keyBytes.length] = 0;
        data.set(valBytes, keyBytes.length + 1);
        return encodeChunk('tEXt', data);
    }

    const data = new Uint8Array(keyBytes.length + 5 + valBytes.length);
    data.set(keyBytes, 0);
    let offset = keyBytes.length;
    data[offset++] = 0; // nul after key
    data[offset++] = 0; // compression flag (uncompressed)
    data[offset++] = 0; // compression method
    data[offset++] = 0; // empty language tag
    data[offset++] = 0; // empty translated keyword
    data.set(valBytes, offset);
    return encodeChunk('iTXt', data);
}

function decodeTextChunk(typeName: string, data: Uint8Array): [string, string] | null {
    const nul = data.indexOf(0);
    if (nul <= 0) return null;
    const key = textDecoder.decode(data.subarray(0, nul));
    const rest = data.subarray(nul + 1);

    if (typeName === 'tEXt') {
        if (rest.length > MAX_PNG_TEXT_BYTES) return null;
        return [key, textDecoder.decode(rest)];
    }

    if (typeName === 'iTXt') {
        if (rest.length < 2 || rest[0] !== 0) return null; // compressed iTXt not used
        const afterMethod = rest.subarray(2);
        const langEnd = afterMethod.indexOf(0);
        if (langEnd < 0) return null;
        const afterLang = afterMethod.subarray(langEnd + 1);
        const transEnd = afterLang.indexOf(0);
        if (transEnd < 0) return null;
        const textBytes = afterLang.subarray(transEnd + 1);
        if (textBytes.length > MAX_PNG_TEXT_BYTES) return null;
        return [key, textDecoder.decode(textBytes)];
    }

    return null;
}

export function readPngTextChunks(bytes: Uint8Array): [string, string][] {
    if (!isPngBytes(bytes)) {
        throw new Error('Not a valid PNG file.');
    }
    const entries: [string, string][] = [];
    let pos = 8;
    while (pos + 12 <= bytes.length) {
        const len = readU32BE(bytes, pos);
        const typeName = textDecoder.decode(bytes.subarray(pos + 4, pos + 8));
        const dataStart = pos + 8;
        const dataEnd = dataStart + len;
        const crcEnd = dataEnd + 4;
        if (crcEnd > bytes.length) {
            throw new Error('Truncated PNG chunk.');
        }
        if (typeName === 'tEXt' || typeName === 'iTXt') {
            const pair = decodeTextChunk(typeName, bytes.subarray(dataStart, dataEnd));
            if (pair) entries.push(pair);
        }
        pos = crcEnd;
        if (typeName === 'IEND') break;
    }
    return entries;
}

export interface ComfyUiPromptMetadata {
    seed?: number;
    steps?: number;
    cfg?: number;
    samplerName?: string;
    scheduler?: string;
    width?: number;
    height?: number;
    unetName?: string;
    loraName?: string;
    /** Present only when the graph has more than one candidate and cannot be resolved deterministically. */
    warnings?: string[];
}

export interface EmbeddedPngMetadata {
    kind: 'perchance' | 'comfyui';
    provenance: 'embedded';
    record: InspectedRecord | null;
    comfy: ComfyUiPromptMetadata | null;
}

type ComfyNodeEntry = {
    id: string;
    class_type?: unknown;
    inputs: Record<string, unknown>;
};

function asFiniteNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return undefined;
}

function asText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function asInputLink(value: unknown): string | null {
    if (!Array.isArray(value) || value.length < 2) return null;
    const [rawId, rawOutput] = value;
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return null;
    if (asFiniteNumber(rawOutput) === undefined) return null;
    return String(rawId);
}

function isSamplerNode(node: ComfyNodeEntry): boolean {
    return typeof node.class_type === 'string' && /^KSampler/i.test(node.class_type);
}

function isImageOutputNode(node: ComfyNodeEntry): boolean {
    return typeof node.class_type === 'string' && /^(SaveImage|PreviewImage)$/i.test(node.class_type);
}

/**
 * Walk upstream from the saved-image nodes and return the nearest KSampler pass only.
 * A base pass behind the nearest (hires) sampler is intentionally not reached.
 */
function findNearestSamplers(
    nodesById: Map<string, ComfyNodeEntry>,
    startIds: string[]
): ComfyNodeEntry[] {
    const visited = new Set<string>();
    let frontier = [...startIds];
    while (frontier.length) {
        const next: string[] = [];
        const found: ComfyNodeEntry[] = [];
        for (const id of frontier) {
            if (visited.has(id)) continue;
            visited.add(id);
            const node = nodesById.get(id);
            if (!node) continue;
            if (isSamplerNode(node)) {
                found.push(node);
                continue;
            }
            for (const value of Object.values(node.inputs)) {
                const link = asInputLink(value);
                if (link && nodesById.has(link)) next.push(link);
            }
        }
        if (found.length) return found;
        frontier = next;
    }
    return [];
}

/** Nearest node upstream of the chosen sampler that carries both width and height. */
function findNearestDimensions(
    nodesById: Map<string, ComfyNodeEntry>,
    startId: string
): { width?: number; height?: number; warning?: string } {
    const visited = new Set<string>();
    let frontier = [startId];
    while (frontier.length) {
        const next: string[] = [];
        const matches: { width: number; height: number }[] = [];
        for (const id of frontier) {
            if (visited.has(id)) continue;
            visited.add(id);
            const node = nodesById.get(id);
            if (!node) continue;
            const width = asFiniteNumber(node.inputs.width);
            const height = asFiniteNumber(node.inputs.height);
            if (width !== undefined && height !== undefined) {
                matches.push({ width, height });
                continue;
            }
            if (isSamplerNode(node) && id !== startId) continue;
            for (const value of Object.values(node.inputs)) {
                const link = asInputLink(value);
                if (link && nodesById.has(link)) next.push(link);
            }
        }
        if (matches.length) {
            const distinct = new Set(matches.map((match) => `${match.width}x${match.height}`));
            if (distinct.size === 1) return matches[0];
            return {
                warning:
                    'More than one width and height pair is reachable from the final sampler; the image size was left unset.',
            };
        }
        frontier = next;
    }
    return {};
}

/**
 * Read the ComfyUI `prompt` graph stored in a PNG text chunk. Returns null when
 * the JSON is malformed, there is no KSampler node, or no usable value is found.
 */
export function parseComfyUiPromptChunk(raw: string): ComfyUiPromptMetadata | null {
    if (textEncoder.encode(raw).length > MAX_PNG_TEXT_BYTES) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const nodesById = new Map<string, ComfyNodeEntry>();
    for (const [id, rawNode] of Object.entries(parsed as Record<string, unknown>)) {
        if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
        const candidate = rawNode as Record<string, unknown>;
        const inputs =
            candidate.inputs && typeof candidate.inputs === 'object' && !Array.isArray(candidate.inputs)
                ? (candidate.inputs as Record<string, unknown>)
                : {};
        nodesById.set(id, { id, class_type: candidate.class_type, inputs });
    }
    const nodes = [...nodesById.values()];

    const warnings: string[] = [];
    const outputNodes = nodes.filter(isImageOutputNode);
    let candidates = outputNodes.length
        ? findNearestSamplers(
              nodesById,
              outputNodes.map((node) => node.id)
          )
        : [];
    if (!candidates.length) {
        candidates = nodes.filter(isSamplerNode);
    }
    if (!candidates.length) return null;

    const sampler = candidates[0];
    if (candidates.length > 1) {
        warnings.push(
            'More than one KSampler pass could produce the saved image; values were taken from the first candidate.'
        );
    }

    const inputs = sampler.inputs;
    const metadata: ComfyUiPromptMetadata = {};
    const seed = asFiniteNumber(inputs.seed) ?? asFiniteNumber(inputs.noise_seed);
    if (seed !== undefined) metadata.seed = seed;
    const steps = asFiniteNumber(inputs.steps);
    if (steps !== undefined) metadata.steps = steps;
    const cfg = asFiniteNumber(inputs.cfg);
    if (cfg !== undefined) metadata.cfg = cfg;
    const samplerName = asText(inputs.sampler_name);
    if (samplerName) metadata.samplerName = samplerName;
    const scheduler = asText(inputs.scheduler);
    if (scheduler) metadata.scheduler = scheduler;

    const dimensions = findNearestDimensions(nodesById, sampler.id);
    if (dimensions.width !== undefined && dimensions.height !== undefined) {
        metadata.width = dimensions.width;
        metadata.height = dimensions.height;
    } else if (dimensions.warning) {
        warnings.push(dimensions.warning);
    }
    if (metadata.width === undefined || metadata.height === undefined) {
        for (const node of nodes) {
            const width = asFiniteNumber(node.inputs.width);
            const height = asFiniteNumber(node.inputs.height);
            if (width !== undefined && height !== undefined) {
                metadata.width = width;
                metadata.height = height;
                break;
            }
        }
    }

    for (const node of nodes) {
        if (metadata.unetName === undefined) {
            const unetName = asText(node.inputs.unet_name);
            if (unetName) metadata.unetName = unetName;
        }
        if (metadata.loraName === undefined) {
            const loraName = asText(node.inputs.lora_name);
            if (loraName) metadata.loraName = loraName;
        }
    }

    if (warnings.length) metadata.warnings = warnings;
    const hasUsableValue = Object.entries(metadata).some(
        ([key, value]) => key !== 'warnings' && value !== undefined
    );
    return hasUsableValue ? metadata : null;
}

/**
 * Classify which embedded values a PNG carries. Perchance/MOSS text chunks win
 * over the ComfyUI prompt graph; files with neither return null.
 */
export function readEmbeddedPngMetadata(bytes: Uint8Array, filePath?: string): EmbeddedPngMetadata | null {
    let entries: [string, string][];
    try {
        entries = readPngTextChunks(bytes);
    } catch {
        return null;
    }
    const record = entriesToInspectedRecord(entries, filePath);
    if (record) {
        return { kind: 'perchance', provenance: 'embedded', record, comfy: null };
    }
    const promptChunk = entries.find(([key]) => key === 'prompt');
    if (!promptChunk) return null;
    const comfy = parseComfyUiPromptChunk(promptChunk[1]);
    if (!comfy) return null;
    return { kind: 'comfyui', provenance: 'embedded', record: null, comfy };
}

export function insertPngTextChunks(bytes: Uint8Array, entries: [string, string][]): Uint8Array {
    if (!isPngBytes(bytes)) {
        throw new Error('Not a valid PNG file.');
    }
    if (entries.length === 0) return bytes;

    const replaceSet = new Set(entries.map(([k]) => k));
    const newChunks = entries.map(([k, v]) => encodeTextChunk(k, v));

    const parts: Uint8Array[] = [PNG_SIG];
    let pos = 8;
    let inserted = false;

    while (pos + 12 <= bytes.length) {
        const len = readU32BE(bytes, pos);
        const typeName = textDecoder.decode(bytes.subarray(pos + 4, pos + 8));
        const dataStart = pos + 8;
        const dataEnd = dataStart + len;
        const crcEnd = dataEnd + 4;
        if (crcEnd > bytes.length) {
            throw new Error('Truncated PNG chunk.');
        }

        if (typeName === 'tEXt' || typeName === 'iTXt') {
            const pair = decodeTextChunk(typeName, bytes.subarray(dataStart, dataEnd));
            if (pair && replaceSet.has(pair[0])) {
                pos = crcEnd;
                continue;
            }
        }

        if (typeName === 'IEND' && !inserted) {
            parts.push(...newChunks);
            inserted = true;
        }

        parts.push(bytes.subarray(pos, crcEnd));
        pos = crcEnd;
        if (typeName === 'IEND') break;
    }

    if (!inserted) {
        throw new Error('PNG missing IEND chunk.');
    }

    const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
    const result = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}

function formatIsoLocal(isoOrDate: string | Date): string {
    const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
    if (Number.isNaN(d.getTime())) return String(isoOrDate);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function buildMetadataEntriesFromSnapshot(
    snapshot: GenerationSnapshot | undefined,
    image: GeneratedImage | null
): [string, string][] {
    if (!snapshot) return [];

    // An imported snapshot keeps the bytes' original chunks. Writing them again would turn an
    // embedded, user-confirmed or unknown value into fresh app-authored metadata.
    if (snapshot.provenance) return [];

    const isColabApi = snapshot.provider === 'colab';
    const seedVal = typeof image?.seed === 'number' ? image.seed : snapshot.requested.requestedSeed;
    // A Colab API seed is written only when the runtime reported it; an unknown seed stays omitted.
    const writeSeed = !isColabApi || (typeof image?.seed === 'number' && image.seedSource === 'server');
    const created = formatIsoLocal(snapshot.capturedAt || new Date());
    const resolution = `${snapshot.requested.width}x${snapshot.requested.height}`;

    if (snapshot.provider === 'moss') {
        const mode = snapshot.resolved.effectiveMode ?? snapshot.requested.mode ?? 'fast_6step';
        const steps = snapshot.resolved.effectiveSteps ?? snapshot.requested.steps ?? 6;
        const cfg = snapshot.resolved.effectiveGuidanceScale.toFixed(1);
        return [
            ['MOSS_Prompt', snapshot.requested.prompt],
            ['MOSS_Negative', snapshot.requested.negative],
            ['MOSS_Mode', mode],
            ['MOSS_Steps', String(steps)],
            ['MOSS_CFG', cfg],
            ['MOSS_Seed', String(seedVal)],
            ['MOSS_Resolution', resolution],
            ['MOSS_Model', MOSS_CANONICAL_MODEL],
            ['MOSS_Created', created],
        ];
    }

    const entries: [string, string][] = [
        ['MOSS_Prompt', snapshot.requested.prompt],
        ['MOSS_Negative', snapshot.requested.negative],
        ['MOSS_CFG', String(snapshot.resolved.effectiveGuidanceScale)],
    ];
    if (writeSeed) entries.push(['MOSS_Seed', String(seedVal)]);
    entries.push(
        ['MOSS_Resolution', resolution],
        ['MOSS_Model', snapshot.modelName],
        ['MOSS_Created', created],
        ['Perchance_Provider', isColabApi ? 'colab' : snapshot.endpointLabel],
        ['Perchance_ModelId', snapshot.modelId]
    );
    if (isColabApi) entries.push(['Perchance_Source', 'colab-api']);
    const stepsVal = snapshot.resolved.effectiveSteps ?? snapshot.requested.steps;
    if (typeof stepsVal === 'number' && Number.isFinite(stepsVal)) {
        entries.push(['MOSS_Steps', String(stepsVal)]);
    }
    if (typeof snapshot.requested.loraStrength === 'number' && Number.isFinite(snapshot.requested.loraStrength)) {
        entries.push(['Perchance_LoraStrength', String(snapshot.requested.loraStrength)]);
    }
    if (typeof snapshot.requested.autoTrigger === 'boolean') {
        entries.push(['Perchance_AutoTrigger', String(snapshot.requested.autoTrigger)]);
    }
    if (snapshot.requested.colabVariant) {
        entries.push(['Perchance_Variant', snapshot.requested.colabVariant]);
    }
    if (snapshot.requested.samplerName) {
        entries.push(['Perchance_Sampler', snapshot.requested.samplerName]);
    }
    if (snapshot.requested.scheduler) {
        entries.push(['Perchance_Scheduler', snapshot.requested.scheduler]);
    }
    if (typeof snapshot.requested.enableSlg === 'boolean') {
        entries.push(['Perchance_SLG', String(snapshot.requested.enableSlg)]);
    }
    if (snapshot.requested.loraFilename && snapshot.requested.loraFilename !== 'None') {
        entries.push(['Perchance_LoraFilename', snapshot.requested.loraFilename]);
    }
    if (snapshot.requested.workflowMode) {
        entries.push(['Perchance_Workflow', snapshot.requested.workflowMode]);
    }
    if (snapshot.requested.artStyle) {
        entries.push(['Perchance_Style', snapshot.requested.artStyle]);
    }
    if (snapshot.requested.language) {
        entries.push(['Perchance_Language', snapshot.requested.language]);
    }
    if (snapshot.resolved.prompt && snapshot.resolved.prompt !== snapshot.requested.prompt) {
        entries.push(['Perchance_ResolvedPrompt', snapshot.resolved.prompt]);
    }
    if (snapshot.requested.scratchpadPositive) {
        entries.push(['Perchance_ScratchpadPositive', snapshot.requested.scratchpadPositive]);
    }
    if (snapshot.requested.scratchpadNegative) {
        entries.push(['Perchance_ScratchpadNegative', snapshot.requested.scratchpadNegative]);
    }
    if (snapshot.requested.scratchpadPlacement) {
        entries.push(['Perchance_ScratchpadPlacement', snapshot.requested.scratchpadPlacement]);
    }
    if (snapshot.resolved.negative && snapshot.resolved.negative !== snapshot.requested.negative) {
        entries.push(['Perchance_ResolvedNegative', snapshot.resolved.negative]);
    }
    return entries;
}

export function entriesToInspectedRecord(
    entries: [string, string][],
    filePath?: string
): InspectedRecord | null {
    if (entries.length === 0) return null;
    const map = new Map<string, string>(entries);

    const prompt = map.get('MOSS_Prompt') ?? map.get('Prompt');
    if (prompt === undefined) return null;

    const modelRaw = map.get('MOSS_Model') || 'Unknown Model';
    const modeRaw = map.get('MOSS_Mode');
    const providerEndpoint = map.get('Perchance_Provider');
    const modelIdRaw = map.get('Perchance_ModelId');
    const isColabApi = map.get('Perchance_Source') === 'colab-api';
    const isExplicitProxyColab = Boolean(
        providerEndpoint || modelIdRaw === COLAB_MOSS_MODEL_ID || (modelIdRaw && modelIdRaw.startsWith('colab-'))
    );
    const isMoss = !isColabApi && !isExplicitProxyColab && (modeRaw !== undefined || modelRaw === MOSS_CANONICAL_MODEL);

    const resRaw = map.get('MOSS_Resolution') || '';
    const resMatch = resRaw.match(/^(\d+)x(\d+)$/i);
    const width = resMatch ? parseInt(resMatch[1], 10) : undefined;
    const height = resMatch ? parseInt(resMatch[2], 10) : undefined;

    const stepsRaw = map.get('MOSS_Steps');
    const cfgRaw = map.get('MOSS_CFG');
    const seedRaw = map.get('MOSS_Seed');

    const seed = seedRaw !== undefined && /^-?\d+$/.test(seedRaw.trim()) ? parseInt(seedRaw.trim(), 10) : undefined;
    const steps = stepsRaw !== undefined && /^\d+$/.test(stepsRaw.trim()) ? parseInt(stepsRaw.trim(), 10) : undefined;
    const loraRaw = map.get('Perchance_LoraStrength');
    const loraStrength = loraRaw !== undefined && loraRaw.trim() !== '' && Number.isFinite(Number(loraRaw)) ? Number(loraRaw) : undefined;
    const autoTriggerRaw = map.get('Perchance_AutoTrigger');
    const autoTrigger = autoTriggerRaw === 'true' ? true : autoTriggerRaw === 'false' ? false : undefined;
    const guidanceScale = cfgRaw !== undefined && !Number.isNaN(Number(cfgRaw)) ? Number(cfgRaw) : undefined;
    const placementRaw = map.get('Perchance_ScratchpadPlacement');
    const variantRaw = map.get('Perchance_Variant');
    const slgRaw = map.get('Perchance_SLG');
    const workflowRaw = map.get('Perchance_Workflow');

    return {
        sourceKind: 'file',
        recordId: filePath || `file-${Date.now()}`,
        filePath,
        displayPrompt: prompt,
        resolvedPrompt: map.get('Perchance_ResolvedPrompt'),
        negativePrompt: map.get('MOSS_Negative') ?? '',
        resolvedNegative: map.get('Perchance_ResolvedNegative'),
        provider: isColabApi ? 'colab' : isMoss ? 'moss' : (providerEndpoint || modelIdRaw) ? 'proxy' : 'unknown',
        providerLabel: isColabApi
            ? formatProviderLabel('colab')
            : isMoss
              ? formatProviderLabel('moss')
              : providerEndpoint
                ? formatProviderLabel('proxy', providerEndpoint)
                : 'Imported File Metadata',
        endpointLabel: providerEndpoint,
        modelId: modelIdRaw,
        modelName: modelRaw,
        artStyle: map.get('Perchance_Style'),
        language: map.get('Perchance_Language'),
        mode: modeRaw ? normalizeMossMode(modeRaw) : undefined,
        steps,
        loraStrength,
        autoTrigger,
        colabVariant: variantRaw === 'sft' || variantRaw === 'base' ? variantRaw : undefined,
        samplerName: map.get('Perchance_Sampler'),
        scheduler: map.get('Perchance_Scheduler'),
        enableSlg: slgRaw === 'true' ? true : slgRaw === 'false' ? false : undefined,
        loraFilename: map.get('Perchance_LoraFilename'),
        workflowMode: workflowRaw === 't2i' || workflowRaw === 'edit' ? workflowRaw : undefined,
        guidanceScale,
        width,
        height,
        seed,
        // Imported metadata is evidence embedded in the file, not a response
        // from a server in this app session.
        seedSource: seed !== undefined ? 'embedded' : 'unknown',
        createdAt: map.get('MOSS_Created'),
        scratchpadPositive: map.get('Perchance_ScratchpadPositive'),
        scratchpadNegative: map.get('Perchance_ScratchpadNegative'),
        scratchpadPlacement:
            placementRaw === 'prepend' || placementRaw === 'append' ? placementRaw : undefined,
    };
}
