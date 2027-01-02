import { describe, expect, it } from 'vitest';
import { traceColorFromImageData } from './colorTracer';
import { traceMonochromeFromImageData } from './monochromeTracer';

function createMockImageData(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number, number]
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a] = pixelFn(x, y);
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = a;
    }
  }
  return {
    data,
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

describe('colorTracer', () => {
  it.each([8, 16, 32])('matches full palette search across RGB cell boundaries with %i colors', (numberOfColors) => {
    const base = createMockImageData(256, 20, (x, y) => [
      x, (x * 7 + 13 * y) % 256, (x * 17 + y) % 256, y % 5 === 0 ? 100 + y : 255,
    ]);
    // Both images use the same 5,120 K-means samples. Repeating each pixel
    // 16 times activates the cell lookup without changing expected coverage.
    const expanded = createMockImageData(256, 320, (x, y) => {
      const i = 4 * Math.floor((256 * y + x) / 16);
      return [base.data[i], base.data[i + 1], base.data[i + 2], base.data[i + 3]];
    });
    const options = { numberOfColors, minColorRatio: 1 };
    const reference = traceColorFromImageData(base, options);
    expect(reference.colors).toHaveLength(numberOfColors);
    expect(traceColorFromImageData(expanded, options).colors).toEqual(reference.colors);
  });

  it('matches independent masks in coverage order, including holes and skipped layers', () => {
    const image = createMockImageData(28, 15, (x, y) => {
      if ((x === 4 && y > 2 && y < 9) || x === 22) return [0, 0, 0, 0];
      return x < 10 && y !== 5 ? [255, 0, 0, 255] : [0, 0, 255, 255];
    });
    const options = { numberOfColors: 2, turdSize: 2, strokeWidth: 1.5 };
    const color = traceColorFromImageData(image, options);
    const groups = [...color.svg.matchAll(/<g id="layer-(\w+)"[^>]*>\n([\s\S]*?)\n\s*<\/g>/g)];
    expect(groups.map(group => group[1])).toEqual(['0000ff', 'ff0000']);
    let nodes = 0;
    let paths = 0;
    for (const [, hex, actual] of groups) {
      const channel = hex === 'ff0000' ? 0 : 2;
      const mask = createMockImageData(image.width, image.height, (x, y) => {
        const offset = (y * image.width + x) * 4;
        return [0, 0, 0, image.data[offset + channel]];
      });
      const mono = traceMonochromeFromImageData(mask, { turdSize: 2 });
      const expected = mono.svg.match(/<path [^>]+\/>/g)?.join('\n').replace(/currentColor/g, '#' + hex);
      expect(actual).toBe(expected);
      expect(color.svg).toContain(`stroke="#${hex}" stroke-width="1.5"`);
      nodes += mono.nodeCount;
      paths += mono.pathCount;
    }
    expect(color).toMatchObject({ nodeCount: nodes, pathCount: paths });
    const filtered = traceColorFromImageData(image, { ...options, minColorRatio: 0.5 });
    expect(filtered.svg).toContain(groups[0][2]);
    expect(filtered.svg).not.toContain('layer-ff0000');
    expect(filtered.colors).toEqual(color.colors);
  });

  it('preserves unaligned RGBA views and the bytes outside them', () => {
    const image = createMockImageData(17, 13, (x, y) => (
      x < 9 ? [0, 0, 0, y < 4 ? 127 : 128] : [255, 255, 255, 255]
    ));
    const bytes = new Uint8ClampedArray(image.data.length + 3).fill(83);
    bytes.set(image.data, 1);
    const before = bytes.slice();
    const view = { ...image, data: bytes.subarray(1, 1 + image.data.length) };
    expect(traceColorFromImageData(view)).toEqual(traceColorFromImageData(image));
    expect(traceMonochromeFromImageData(view)).toEqual(traceMonochromeFromImageData(image));
    expect(bytes).toEqual(before);
  });

  it('reports zero coverage and no layers for a fully transparent image', () => {
    const image = createMockImageData(4, 4, () => [255, 0, 17, 0]);
    const result = traceColorFromImageData(image);

    expect(result.colors).toMatchObject([{ a: 0, percentage: 0 }]);
    expect(result.pathCount).toBe(0);
    expect(result.svg).not.toContain('<g ');
  });

  it('keeps adjacent runs of the same RGB color in separate opacity layers', () => {
    const image = createMockImageData(10, 5, (x) => {
      if (x < 4) return [0, 200, 0, 255];
      if (x < 7) return [0, 200, 0, 80];
      return [0, 200, 0, x === 7 ? 30 : 29];
    });

    const result = traceColorFromImageData(image, { numberOfColors: 2 });
    // Alpha 30 contributes to the average of the second run, while 29 is transparent.
    expect(result.colors?.map(({ a, percentage }) => [a, percentage])).toEqual([[68, 40], [255, 40]]);
    expect(result.pathCount).toBe(2);
    expect(result.svg).toMatch(/fill-opacity="0\.27">\s*<path d="M 4\.00 /);
    expect(result.svg).toMatch(/fill="#00c800">\s*<path d="M 0\.00 /);
  });

  it('preserves semi-transparency in palette and applies fill-opacity in SVG layers', () => {
    // 20x20 image:
    // Left half: red with alpha 128 (semi-transparent)
    // Right half: blue with alpha 255 (opaque)
    const img = createMockImageData(20, 20, (x) => {
      if (x < 10) return [255, 0, 0, 128];
      return [0, 0, 255, 255];
    });

    const result = traceColorFromImageData(img, { numberOfColors: 2 });
    expect(result.colors).toHaveLength(2);

    const redColor = result.colors?.find((c) => c.r > 200);
    expect(redColor).toBeDefined();
    // Alpha should reflect the semi-transparent pixels (around 128)
    expect(redColor!.a).toBeCloseTo(128, -1);
    expect(redColor!.a).toBeLessThan(255);

    // SVG should contain fill-opacity for the semi-transparent layer
    expect(result.svg).toMatch(/fill-opacity="0\.\d+"/);
  });

  it('applies blur when blurRadius is specified', () => {
    // A single high-contrast noise pixel in the center
    const img = createMockImageData(10, 10, (x, y) => {
      if (x === 5 && y === 5) return [255, 255, 255, 255];
      return [0, 0, 0, 255];
    });

    const withoutBlur = traceColorFromImageData(img, { numberOfColors: 2, blurRadius: 0, turdSize: 0 });
    const withBlur = traceColorFromImageData(img, { numberOfColors: 2, blurRadius: 2, turdSize: 0 });

    // With blur radius 2, the single isolated pixel is smoothed into the background
    expect(withBlur.pathCount).toBeLessThanOrEqual(withoutBlur.pathCount);
  });

  it('adds stroke-width and stroke to SVG layers when strokeWidth is specified', () => {
    const img = createMockImageData(20, 20, (x) => {
      if (x < 10) return [255, 0, 0, 255];
      return [0, 0, 255, 255];
    });

    const result = traceColorFromImageData(img, { numberOfColors: 2, strokeWidth: 2 });
    expect(result.svg).toContain('stroke-width="2"');
  });

  it('clusters pixels based on both color and opacity (4D RGBA)', () => {
    // Left half: green with alpha 80
    // Right half: green with alpha 255
    const img = createMockImageData(20, 20, (x) => {
      if (x < 10) return [0, 200, 0, 80];
      return [0, 200, 0, 255];
    });

    const result = traceColorFromImageData(img, { numberOfColors: 2 });
    expect(result.colors).toHaveLength(2);
    const alphas = result.colors!.map(c => c.a).sort((a, b) => a - b);
    expect(alphas[0]).toBeLessThan(150);
    expect(alphas[1]).toBeGreaterThan(200);
  });
});

