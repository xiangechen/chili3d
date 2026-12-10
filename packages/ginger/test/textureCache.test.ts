// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type DecodedTexture, TextureCache, TexturePayloadBuilder } from "../src/textureCache";

function texture(width: number, height: number, fill: (index: number) => number[]): DecodedTexture {
    const rgba = new Uint8Array(width * height * 4);
    for (let index = 0; index < width * height; index++) {
        rgba.set(fill(index), index * 4);
    }
    return { width, height, rgba };
}

describe("TexturePayloadBuilder", () => {
    test("registers a 256×256 image without spreading the RGBA buffer as call arguments", () => {
        const builder = new TexturePayloadBuilder();
        const source = texture(256, 256, (index) => [index & 0xff, (index >> 8) & 0xff, 7, 255]);

        // Without the chunked copy `bytes.push(...rgba)` throws
        // "RangeError: Maximum call stack size exceeded" at this size.
        const index = builder.addImage("normal-size", source);
        expect(index).toBe(0);

        const payload = builder.build();
        expect(payload).toBeDefined();
        expect(payload!.bytes.length).toBe(256 * 256 * 4);
        // The whole buffer is copied in order, not truncated or reordered.
        expect(payload!.bytes.slice(0, 16)).toEqual(source.rgba.slice(0, 16));
        expect(payload!.bytes.slice(-16)).toEqual(source.rgba.slice(-16));
        const image = JSON.parse(payload!.json).images[0];
        expect(image).toEqual({ offset: 0, length: 256 * 256 * 4, width: 256, height: 256 });
    });

    test("concatenates several images at their recorded offsets", () => {
        const builder = new TexturePayloadBuilder();
        const first = texture(4, 4, () => [1, 2, 3, 4]);
        const second = texture(2, 2, () => [5, 6, 7, 8]);
        expect(builder.addImage("a", first)).toBe(0);
        expect(builder.addImage("b", second)).toBe(1);
        // The same key reuses the image.
        expect(builder.addImage("a", first)).toBe(0);

        const payload = builder.build()!;
        const images = JSON.parse(payload.json).images;
        expect(images).toEqual([
            { offset: 0, length: first.rgba.length, width: 4, height: 4 },
            { offset: first.rgba.length, length: second.rgba.length, width: 2, height: 2 },
        ]);
        expect(payload.bytes.length).toBe(first.rgba.length + second.rgba.length);
        expect(payload.bytes.slice(first.rgba.length, first.rgba.length + 4)).toEqual(
            new Uint8Array([5, 6, 7, 8]),
        );
    });
});

describe("TextureCache.compositeMetallicRoughness", () => {
    test("reads roughness from G and metalness from B", () => {
        const cache = new TextureCache();
        // glTF ORM: G = roughness, B = metallic. The two channels carry distinct values.
        cache.prime(
            "rough",
            texture(1, 1, () => [255, 100, 1, 255]),
        );
        cache.prime(
            "metal",
            texture(1, 1, () => [255, 2, 200, 255]),
        );

        const composite = cache.compositeMetallicRoughness("rough", "metal");
        expect(composite).toBeDefined();
        const [red, green, blue, alpha] = composite!.texture.rgba;
        expect(red).toBe(255);
        expect(green).toBe(100);
        expect(blue).toBe(200);
        expect(alpha).toBe(255);
    });

    test("a single ORM image supplies both channels", () => {
        const cache = new TextureCache();
        cache.prime(
            "orm",
            texture(1, 1, () => [10, 40, 220, 255]),
        );

        const composite = cache.compositeMetallicRoughness("orm", "orm");
        const [, green, blue] = composite!.texture.rgba;
        expect([green, blue]).toEqual([40, 220]);
    });

    test("a missing map leaves its channel at the neutral 255", () => {
        const cache = new TextureCache();
        cache.prime(
            "rough",
            texture(1, 1, () => [0, 90, 0, 255]),
        );

        const composite = cache.compositeMetallicRoughness("rough", "");
        const [, green, blue] = composite!.texture.rgba;
        expect([green, blue]).toEqual([90, 255]);
    });
});
