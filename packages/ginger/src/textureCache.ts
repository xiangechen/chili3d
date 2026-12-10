// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { GingerTextureImage, GingerTextureSlot } from "./types";

const MAX_TEXTURE_DIMENSION = 1024;

/// A decoded texture: RGBA8 pixels. `image` is the original image string (data URL / URL), used as the
/// cache key.
export interface DecodedTexture {
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
}

type Waiter = () => void;

/// Asynchronous rasterization cache for material textures.
///
/// chili3d's `Texture.image` is an image string (SVG or bitmap data URL / URL), and the browser must first
/// draw it to a canvas to obtain pixels; the adapter's scene build, however, is synchronous. This caches
/// decode results by image string: the build only takes already-finished textures, registers waiters for
/// unfinished ones, and once decoding completes notifies the visual context to rebuild once (the same
/// pattern as re-uploading annotations after the font arrives).
export class TextureCache {
    private readonly decoded = new Map<string, DecodedTexture>();
    private readonly failed = new Set<string>();
    private readonly pending = new Map<string, Promise<void>>();
    private readonly waiters = new Set<Waiter>();

    /// The decoded texture; undefined when unfinished or failed.
    get(image: string): DecodedTexture | undefined {
        return this.decoded.get(image);
    }

    /// Register an already-decoded texture directly (test or external pre-decode entry point).
    prime(image: string, texture: DecodedTexture): void {
        this.decoded.set(image, texture);
    }

    /// Subscribe to the "a texture finished decoding" event; returns an unsubscribe function.
    onDecoded(waiter: Waiter): () => void {
        this.waiters.add(waiter);
        return () => this.waiters.delete(waiter);
    }

    /// Request decoding a set of images; cached/failed/in-flight ones are skipped. Returns whether new
    /// decodes are underway.
    request(images: readonly string[]): boolean {
        let started = false;
        for (const image of images) {
            if (
                image.length === 0 ||
                this.decoded.has(image) ||
                this.failed.has(image) ||
                this.pending.has(image)
            ) {
                continue;
            }
            const task = rasterize(image)
                .then((texture) => {
                    if (texture !== undefined) this.decoded.set(image, texture);
                    else this.failed.add(image);
                })
                .catch(() => {
                    this.failed.add(image);
                })
                .finally(() => {
                    this.pending.delete(image);
                    for (const waiter of this.waiters) waiter();
                });
            this.pending.set(image, task);
            started = true;
        }
        return started;
    }

    /// Composite the roughness/metallic images into one (glTF convention: G = roughness, B = metallic,
    /// R kept at 255). Whichever is missing, its channel is 255 (multiplied by the material factor it
    /// becomes the original value); when sizes differ, nearest-neighbor sampling scales to the larger
    /// size. Returns undefined while a referenced image is not yet decoded.
    compositeMetallicRoughness(
        roughness: string,
        metalness: string,
    ): { key: string; texture: DecodedTexture } | undefined {
        const key = `mr\0${roughness}\0${metalness}`;
        const cached = this.decoded.get(key);
        if (cached) return { key, texture: cached };
        if ((roughness && !this.decoded.has(roughness)) || (metalness && !this.decoded.has(metalness))) {
            return undefined;
        }
        const roughnessTexture = roughness ? this.decoded.get(roughness) : undefined;
        const metalnessTexture = metalness ? this.decoded.get(metalness) : undefined;
        const width = Math.max(roughnessTexture?.width ?? 0, metalnessTexture?.width ?? 0);
        const height = Math.max(roughnessTexture?.height ?? 0, metalnessTexture?.height ?? 0);
        if (width === 0 || height === 0) return undefined;
        const rgba = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const target = (y * width + x) * 4;
                rgba[target] = 255;
                rgba[target + 1] = roughnessTexture ? sample(roughnessTexture, x, y, width, height, 1) : 255;
                rgba[target + 2] = metalnessTexture ? sample(metalnessTexture, x, y, width, height, 2) : 255;
                rgba[target + 3] = 255;
            }
        }
        const texture = { width, height, rgba };
        this.decoded.set(key, texture);
        return { key, texture };
    }

    /// Images needed for the metallic/roughness composite that are not yet decoded.
    missingMetallicRoughness(roughness: string, metalness: string): string[] {
        if (this.decoded.has(`mr\0${roughness}\0${metalness}`)) return [];
        const missing: string[] = [];
        if (roughness && !this.decoded.has(roughness)) missing.push(roughness);
        if (metalness && !this.decoded.has(metalness)) missing.push(metalness);
        return missing;
    }
}

/// Map (x,y) back to the source pixel by target size and take `channel` (glTF puts roughness in G and
/// metallic in B, so one ORM image supplies both).
function sample(
    texture: DecodedTexture,
    x: number,
    y: number,
    width: number,
    height: number,
    channel: number,
): number {
    const sx = Math.min(texture.width - 1, Math.floor((x / width) * texture.width));
    const sy = Math.min(texture.height - 1, Math.floor((y / height) * texture.height));
    return texture.rgba[(sy * texture.width + sx) * 4 + channel] ?? 255;
}

/// Draw the image string to a canvas and read back RGBA pixels; scales down proportionally when the size
/// exceeds the engine limit.
async function rasterize(image: string): Promise<DecodedTexture | undefined> {
    const element = await loadImage(image);
    if (!element) return undefined;
    const width = element.width;
    const height = element.height;
    if (width <= 0 || height <= 0) return undefined;
    const scale = Math.min(1, MAX_TEXTURE_DIMENSION / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const canvas = createCanvas(targetWidth, targetHeight);
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return undefined;
    context.drawImage(element.source, 0, 0, targetWidth, targetHeight);
    const data = context.getImageData(0, 0, targetWidth, targetHeight).data;
    return { width: targetWidth, height: targetHeight, rgba: new Uint8Array(data) };
}

interface LoadedImage {
    readonly width: number;
    readonly height: number;
    readonly source: HTMLImageElement;
}

async function loadImage(image: string): Promise<LoadedImage | undefined> {
    if (typeof Image === "undefined") return undefined;
    const element = new Image();
    element.src = image;
    try {
        if (typeof element.decode === "function") await element.decode();
    } catch {
        return undefined;
    }
    return {
        width: element.naturalWidth || element.width,
        height: element.naturalHeight || element.height,
        source: element,
    };
}

function createCanvas(width: number, height: number): HTMLCanvasElement | undefined {
    if (typeof document === "undefined") return undefined;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

/// Texture payload builder: deduplicates the images referenced by materials into indexes and generates the
/// engine's texture JSON and byte buffer.
export class TexturePayloadBuilder {
    private readonly images: GingerTextureImage[] = [];
    /// Decoded RGBA buffers in image order. They are kept as chunks instead of one `number[]` so a
    /// normal-size image (256×256 is already a quarter of a million bytes) is not spread as call
    /// arguments — `push(...rgba)` overflows the stack above roughly 124 KB.
    private readonly chunks: Uint8Array[] = [];
    private byteLength = 0;
    private readonly indexes = new Map<string, number>();
    private readonly materials: {
        baseColor?: GingerTextureSlot;
        metallicRoughness?: GingerTextureSlot;
        emissive?: GingerTextureSlot;
        normal?: GingerTextureSlot;
    }[] = [];

    /// Whether any texture is still undecoded (a document built before completion omits that texture and
    /// must be rebuilt after decoding).
    missing = false;

    slotKey(texture: DecodedTexture, url: string): string {
        return `${url}\0${texture.width}x${texture.height}`;
    }

    /// Register an already-decoded texture and return the image index. The texture is RGBA8 pixels
    /// rasterized by the browser; the engine reads it directly by width and height and no longer decodes
    /// the image file.
    addImage(key: string, texture: DecodedTexture): number {
        const existing = this.indexes.get(key);
        if (existing !== undefined) return existing;
        const index = this.images.length;
        const offset = this.byteLength;
        this.chunks.push(texture.rgba);
        this.byteLength += texture.rgba.length;
        this.images.push({
            offset,
            length: texture.rgba.length,
            width: texture.width,
            height: texture.height,
        });
        this.indexes.set(key, index);
        return index;
    }

    material(index: number) {
        while (this.materials.length <= index) this.materials.push({});
        return this.materials[index];
    }

    isEmpty(): boolean {
        return this.images.length === 0;
    }

    build(): { json: string; bytes: Uint8Array } | undefined {
        if (this.images.length === 0) return undefined;
        const materials = this.materials.map((entry) => ({
            ...(entry.baseColor ? { baseColor: entry.baseColor } : {}),
            ...(entry.metallicRoughness ? { metallicRoughness: entry.metallicRoughness } : {}),
            ...(entry.emissive ? { emissive: entry.emissive } : {}),
            ...(entry.normal ? { normal: entry.normal } : {}),
        }));
        return {
            json: JSON.stringify({ images: this.images, materials }),
            bytes: concatChunks(this.chunks, this.byteLength),
        };
    }
}

function concatChunks(chunks: readonly Uint8Array[], byteLength: number): Uint8Array {
    if (chunks.length === 1) return chunks[0].slice();
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

/// chili3d's wrap constants (Three): 1000 repeat, 1001 clamp, 1002 mirrored repeat.
/// The engine texture slot's bit encoding: 0 repeat, 1 mirrored repeat, 2 clamp.
export function wrapBits(wrap: number): number {
    if (wrap === 1001) return 2;
    if (wrap === 1002) return 1;
    return 0;
}
