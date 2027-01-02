import { ColorTracerOptions, PaletteColor, TraceResult } from './types';
import { traceLayers, loadImageData } from './monochromeTracer';

function createImageDataSafe(data: Uint8ClampedArray, width: number, height: number): ImageData {
  if (typeof ImageData !== 'undefined') {
    const ImageDataCtor = ImageData as unknown as new (
      swOrData: Uint8ClampedArray,
      shOrWidth: number,
      settingsOrHeight?: number
    ) => ImageData;
    return new ImageDataCtor(data, width, height);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

// Separable 2-pass box blur for image smoothing prior to quantization
function applyBlur(imageData: ImageData, radius: number): ImageData {
  if (radius <= 0) return imageData;
  const r = Math.min(Math.floor(radius), 10);
  const w = imageData.width;
  const h = imageData.height;
  if (w <= 0 || h <= 0) return imageData;
  const src = imageData.data;
  const target = new Uint8ClampedArray(src.length);

  // Horizontal pass
  const temp = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    const rowOffset = y * w;
    for (let x = 0; x < w; x++) {
      let rSum = 0, gSum = 0, bSum = 0, aSum = 0, count = 0;
      const minX = Math.max(0, x - r);
      const maxX = Math.min(w - 1, x + r);
      for (let k = minX; k <= maxX; k++) {
        const idx = (rowOffset + k) * 4;
        rSum += src[idx];
        gSum += src[idx + 1];
        bSum += src[idx + 2];
        aSum += src[idx + 3];
        count++;
      }
      const outIdx = (rowOffset + x) * 4;
      temp[outIdx] = Math.round(rSum / count);
      temp[outIdx + 1] = Math.round(gSum / count);
      temp[outIdx + 2] = Math.round(bSum / count);
      temp[outIdx + 3] = Math.round(aSum / count);
    }
  }

  // Vertical pass
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let rSum = 0, gSum = 0, bSum = 0, aSum = 0, count = 0;
      const minY = Math.max(0, y - r);
      const maxY = Math.min(h - 1, y + r);
      for (let k = minY; k <= maxY; k++) {
        const idx = (k * w + x) * 4;
        rSum += temp[idx];
        gSum += temp[idx + 1];
        bSum += temp[idx + 2];
        aSum += temp[idx + 3];
        count++;
      }
      const outIdx = (y * w + x) * 4;
      target[outIdx] = Math.round(rSum / count);
      target[outIdx + 1] = Math.round(gSum / count);
      target[outIdx + 2] = Math.round(bSum / count);
      target[outIdx + 3] = Math.round(aSum / count);
    }
  }

  return createImageDataSafe(target, w, h);
}

export function traceColorFromImageData(
  imageData: ImageData,
  options: ColorTracerOptions = {},
  origWidth?: number,
  origHeight?: number,
  compactPaths = false
): TraceResult {
  const oWidth = origWidth ?? imageData.width;
  const oHeight = origHeight ?? imageData.height;

  const numberOfColors = Math.max(2, Math.min(32, options.numberOfColors ?? 8));
  const turdSize = options.turdSize ?? 4;
  const alphaMax = options.alphaMax ?? 1.0;
  const optTolerance = options.optTolerance ?? 0.2;
  const minColorRatio = options.minColorRatio ?? 0.005;

  const width = imageData.width;
  const height = imageData.height;

  if (width === 0 || height === 0) {
    return {
      svg: `<!-- Generator: AnyFormat (https://github.com/l0ee/anyformat) by l0ee -->\n<svg xmlns="http://www.w3.org/2000/svg" data-generator="AnyFormat" data-author="l0ee" viewBox="0 0 0 0" width="0" height="0"></svg>`,
      width: 0,
      height: 0,
      pathCount: 0,
      nodeCount: 0,
      colors: []
    };
  }

  const effectiveImageData = options.blurRadius && options.blurRadius > 0
    ? applyBlur(imageData, options.blurRadius)
    : imageData;

  const { palette, pixelAssignments } = quantizeKMeans(effectiveImageData, numberOfColors);

  // 2. Use the final cluster counts, including transparent pixels only in the total.
  const totalPixels = width * height;
  const paletteColors = palette.map((col, idx) => {
    const percentage = Number(((col.count / totalPixels) * 100).toFixed(2));
    const hex = rgbToHex(col.r, col.g, col.b);
    return {
      r: col.r,
      g: col.g,
      b: col.b,
      a: col.a,
      hex,
      percentage,
      origIdx: idx
    };
  });

  // Trace all eligible colors together before sorting the output by coverage.
  const fills = paletteColors.map(color =>
    color.percentage / 100 < minColorRatio || color.a < 10 ? undefined : color.hex
  );
  const layers = traceLayers(pixelAssignments, width, height, fills, { turdSize, alphaMax, optTolerance }, compactPaths);
  paletteColors.sort((a, b) => b.percentage - a.percentage);

  let totalPaths = 0;
  let totalNodes = 0;
  let svgLayersStr = '';
  for (const color of paletteColors) {
    const layer = layers[color.origIdx];
    if (!layer) continue;
    totalPaths += layer.pathCount;
    totalNodes += layer.nodeCount;
    if (!layer.paths.length) continue;

    const opacityAttr = color.a < 255 ? ` fill-opacity="${Number((color.a / 255).toFixed(2))}"` : '';
    const strokeAttr = (options.strokeWidth !== undefined && options.strokeWidth > 0)
      ? ` stroke="${color.hex}" stroke-width="${options.strokeWidth}"`
      : '';
    svgLayersStr += `  <g id="layer-${color.hex.slice(1)}" fill="${color.hex}"${opacityAttr}${strokeAttr}>\n${layer.paths.join('\n')}\n  </g>\n`;
  }

  const svg = `<!-- Generator: AnyFormat (https://github.com/l0ee/anyformat) by l0ee -->
<svg xmlns="http://www.w3.org/2000/svg" data-generator="AnyFormat" data-author="l0ee" viewBox="0 0 ${width} ${height}" width="${oWidth}" height="${oHeight}">
  <desc>Converted by AnyFormat (https://github.com/l0ee/anyformat) by l0ee</desc>
${svgLayersStr}</svg>`;

  return {
    svg,
    width: oWidth,
    height: oHeight,
    pathCount: totalPaths,
    nodeCount: totalNodes,
    colors: paletteColors.map((col): PaletteColor => ({
      r: col.r,
      g: col.g,
      b: col.b,
      a: col.a,
      hex: col.hex,
      percentage: col.percentage,
    })),
  };
}

export async function traceColor(
  fileOrData: File | ImageData,
  options: ColorTracerOptions = {}
): Promise<TraceResult> {
  let imageData: ImageData;
  let origWidth: number;
  let origHeight: number;

  if (fileOrData instanceof File) {
    const loaded = await loadImageData(fileOrData, options.maxResolution ?? 1024);
    imageData = loaded.imageData;
    origWidth = loaded.origWidth;
    origHeight = loaded.origHeight;
  } else {
    imageData = fileOrData;
    origWidth = imageData.width;
    origHeight = imageData.height;
  }

  return traceColorFromImageData(imageData, options, origWidth, origHeight);
}

interface ColorCluster {
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

function quantizeKMeans(
  imageData: ImageData,
  k: number
): { palette: ColorCluster[]; pixelAssignments: Uint8Array } {
  const data = imageData.data;
  const pixelCount = imageData.width * imageData.height;
  const pixelAssignments = new Uint8Array(pixelCount);

  // Subsample RGBA into flat Uint8Array (4 bytes per sample: R, G, B, A)
  const targetSamples = 5000;
  const step = Math.max(1, Math.floor(pixelCount / targetSamples));
  const maxSampleCount = Math.ceil(pixelCount / step);
  const samplesBuffer = new Uint8Array(maxSampleCount * 4);
  let sampleCount = 0;

  for (let i = 0; i < data.length; i += 4 * step) {
    const a = data[i + 3];
    if (a > 30) {
      const idx = sampleCount * 4;
      samplesBuffer[idx] = data[i];
      samplesBuffer[idx + 1] = data[i + 1];
      samplesBuffer[idx + 2] = data[i + 2];
      samplesBuffer[idx + 3] = a;
      sampleCount++;
    }
  }

  if (sampleCount === 0) {
    pixelAssignments.fill(255);
    return {
      palette: [{ r: 0, g: 0, b: 0, a: 0, count: 0 }],
      pixelAssignments
    };
  }

  // Initialize centroids from flat buffer
  const actualK = Math.min(k, sampleCount);
  const centroidsR = new Uint8Array(actualK);
  const centroidsG = new Uint8Array(actualK);
  const centroidsB = new Uint8Array(actualK);
  const centroidsA = new Uint8Array(actualK);

  const stepSize = Math.max(1, Math.floor(sampleCount / actualK));
  for (let c = 0; c < actualK; c++) {
    const sIdx = ((c * stepSize) % sampleCount) * 4;
    centroidsR[c] = samplesBuffer[sIdx];
    centroidsG[c] = samplesBuffer[sIdx + 1];
    centroidsB[c] = samplesBuffer[sIdx + 2];
    centroidsA[c] = samplesBuffer[sIdx + 3];
  }

  // K-Means iterations in 4D (RGBA)
  const maxIter = 8;
  const sumR = new Float64Array(actualK);
  const sumG = new Float64Array(actualK);
  const sumB = new Float64Array(actualK);
  const sumA = new Float64Array(actualK);
  const counts = new Uint32Array(actualK);

  for (let iter = 0; iter < maxIter; iter++) {
    sumR.fill(0);
    sumG.fill(0);
    sumB.fill(0);
    sumA.fill(0);
    counts.fill(0);

    for (let i = 0; i < sampleCount; i++) {
      const sOffset = i * 4;
      const sr = samplesBuffer[sOffset];
      const sg = samplesBuffer[sOffset + 1];
      const sb = samplesBuffer[sOffset + 2];
      const sa = samplesBuffer[sOffset + 3];

      let minDist = Infinity;
      let closest = 0;

      for (let c = 0; c < actualK; c++) {
        const dr = sr - centroidsR[c];
        const dg = sg - centroidsG[c];
        const db = sb - centroidsB[c];
        const da = sa - centroidsA[c];
        const dist = dr * dr + dg * dg + db * db + da * da;
        if (dist < minDist) {
          minDist = dist;
          closest = c;
        }
      }

      sumR[closest] += sr;
      sumG[closest] += sg;
      sumB[closest] += sb;
      sumA[closest] += sa;
      counts[closest]++;
    }

    let moved = false;
    for (let c = 0; c < actualK; c++) {
      if (counts[c] > 0) {
        const nr = Math.round(sumR[c] / counts[c]);
        const ng = Math.round(sumG[c] / counts[c]);
        const nb = Math.round(sumB[c] / counts[c]);
        const na = Math.round(sumA[c] / counts[c]);

        if (nr !== centroidsR[c] || ng !== centroidsG[c] || nb !== centroidsB[c] || na !== centroidsA[c]) {
          centroidsR[c] = nr;
          centroidsG[c] = ng;
          centroidsB[c] = nb;
          centroidsA[c] = na;
          moved = true;
        }
      }
    }

    if (!moved) break;
  }

  // Assign every pixel to nearest centroid using 4D distance
  const finalSumA = new Float64Array(actualK);
  const clusterCounts = new Uint32Array(actualK);

  // For large palettes, group opaque RGB values into 16 x 16 x 16 cells.
  // Each cell stores a count and ordered candidate indices. Slot zero holds
  // the full palette for translucent pixels, small images and small palettes.
  const useCells = actualK >= 8 && pixelCount >= 65_536;
  const stride = actualK + 1;
  const cells = new Uint8Array((useCells ? 4097 : 1) * stride);
  cells[0] = actualK;
  for (let i = 0; i < actualK; i++) cells[i + 1] = i;
  const distances = new Uint32Array(actualK);

  function opaqueCandidates(r: number, g: number, b: number): number {
    const cell = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const slot = (cell + 1) * stride;
    if (cells[slot]) return slot;
    const x = (r & 240) + 8;
    const y = (g & 240) + 8;
    const z = (b & 240) + 8;
    let best = 0;
    for (let c = 0; c < actualK; c++) {
      const dr = x - centroidsR[c];
      const dg = y - centroidsG[c];
      const db = z - centroidsB[c];
      const da = 255 - centroidsA[c];
      distances[c] = dr * dr + dg * dg + db * db + da * da;
      if (distances[c] < distances[best]) best = c;
    }

    // A difference of squared distances is linear in RGB. Within 8 units of
    // the cell center on each axis, it can change by at most 16 * delta.
    // Keep every possible winner, including ties in original palette order.
    let count = 0;
    for (let c = 0; c < actualK; c++) {
      const delta = Math.abs(centroidsR[c] - centroidsR[best]) +
        Math.abs(centroidsG[c] - centroidsG[best]) + Math.abs(centroidsB[c] - centroidsB[best]);
      if (distances[c] - distances[best] <= 16 * delta) {
        count++;
        cells[slot + count] = c;
      }
    }
    cells[slot] = count;
    return slot;
  }

  // Compare whole RGBA pixels for equality only (independent of byte order).
  // Unaligned input views still take the ordinary per-pixel path.
  const pixels = data.byteOffset % 4 === 0
    ? new Uint32Array(data.buffer, data.byteOffset, pixelCount)
    : undefined;
  for (let i = 0; i < pixelCount;) {
    const offset = i * 4;
    const a = data[offset + 3];
    if (a < 30) {
      pixelAssignments[i++] = 255;
      continue;
    }

    const r = data[offset];
    const g = data[offset + 1];
    const b = data[offset + 2];
    const slot = a === 255 && useCells ? opaqueCandidates(r, g, b) : 0;
    const count = cells[slot];
    let closest = cells[slot + 1];
    if (count > 1) {
      let minDist = Infinity;
      for (let j = 1; j <= count; j++) {
        const c = cells[slot + j];
        const dr = r - centroidsR[c];
        const dg = g - centroidsG[c];
        const db = b - centroidsB[c];
        const da = a - centroidsA[c];
        const dist = dr * dr + dg * dg + db * db + da * da;
        if (dist < minDist) {
          minDist = dist;
          closest = c;
          if (dist === 0) break;
        }
      }
    }

    const start = i;
    pixelAssignments[i++] = closest;
    if (pixels) {
      const pixel = pixels[start];
      while (i < pixelCount && pixels[i] === pixel) pixelAssignments[i++] = closest;
    }
    finalSumA[closest] += a * (i - start);
    clusterCounts[closest] += i - start;
  }

  const palette: ColorCluster[] = [];
  for (let c = 0; c < actualK; c++) {
    const avgA = clusterCounts[c] > 0 ? Math.round(finalSumA[c] / clusterCounts[c]) : centroidsA[c];
    palette.push({
      r: centroidsR[c],
      g: centroidsG[c],
      b: centroidsB[c],
      a: avgA,
      count: clusterCounts[c]
    });
  }

  return { palette, pixelAssignments };
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}
