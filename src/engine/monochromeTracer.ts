import { Point, MonochromeOptions, TraceResult, TurnPolicy } from './types';
import { restoreTraceDimensions } from '../workers/traceWorkerUtils';
import { assertImageDecodeDimensions, assertRasterDecodeBudget } from '../utils/imageDecodeLimits';

class BitMap {
  w: number;
  h: number;
  data: Uint8Array;

  constructor(w: number, h: number, mask: Uint8Array, readonly foreground: number) {
    this.w = w;
    this.h = h;
    this.data = mask;
  }

  get(x: number, y: number): boolean {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h) return false;
    return this.data[y * this.w + x] === this.foreground;
  }
}

interface Path {
  area: number;
  pt: Point[];
}

export async function loadImageData(file: File, maxDimension: number = 1024): Promise<{ imageData: ImageData; origWidth: number; origHeight: number }> {
  await assertRasterDecodeBudget(file);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const origWidth = img.width;
      const origHeight = img.height;
      try {
        assertImageDecodeDimensions(origWidth, origHeight);
      } catch (error) {
        URL.revokeObjectURL(url);
        reject(error);
        return;
      }

      let width = origWidth;
      let height = origHeight;

      // Downscale ONLY if maxDimension > 0 and width/height exceeds maxDimension
      if (maxDimension > 0 && (width > maxDimension || height > maxDimension)) {
        if (width > height) {
          height = Math.round((height * maxDimension) / width);
          width = maxDimension;
        } else {
          width = Math.round((width * maxDimension) / height);
          height = maxDimension;
        }
      }

      // Ensure width and height are at least 1 pixel to prevent IndexSizeError
      width = Math.max(1, width);
      height = Math.max(1, height);

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(url);
        reject(new Error('Failed to get 2D canvas context'));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      URL.revokeObjectURL(url);
      resolve({ imageData, origWidth, origHeight });
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err instanceof Error ? err : new Error('Failed to load image file'));
    };
    img.src = url;
  });
}

export function traceMonochromeFromImageData(
  imageData: ImageData,
  options: MonochromeOptions = {},
  compactPaths = false
): TraceResult {
  const threshold = options.threshold ?? 128;
  const invert = options.invert ?? false;
  const width = imageData.width;
  const height = imageData.height;

  // Adjacent identical pixels have the same luminance and alpha.
  const mask = new Uint8Array(width * height);
  const data = imageData.data;
  const pixels = data.byteOffset % 4 === 0
    ? new Uint32Array(data.buffer, data.byteOffset, mask.length)
    : undefined;
  for (let i = 0; i < mask.length;) {
    const offset = i * 4;
    const luminance = 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2];
    const foreground = data[offset + 3] >= 128 && (luminance < threshold) !== invert ? 1 : 0;
    mask[i++] = foreground;
    if (pixels) {
      const pixel = pixels[i - 1];
      while (i < mask.length && pixels[i] === pixel) mask[i++] = foreground;
    }
  }

  const fill = options.blackOnWhite ? '#000000' : 'currentColor';
  const layer = traceLayers(mask, width, height, [undefined, fill], options, compactPaths)[1]!;
  const svgPathsStr = layer.paths.join('\n') + (layer.paths.length ? '\n' : '');

  const svg = `<!-- Generator: AnyFormat (https://github.com/l0ee/anyformat) by l0ee -->
<svg xmlns="http://www.w3.org/2000/svg" data-generator="AnyFormat" data-author="l0ee" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
  <desc>Converted by AnyFormat (https://github.com/l0ee/anyformat) by l0ee</desc>
${svgPathsStr}</svg>`;

  return {
    svg,
    width,
    height,
    pathCount: layer.pathCount,
    nodeCount: layer.nodeCount
  };
}

export async function traceMonochrome(
  fileOrData: File | ImageData,
  options: MonochromeOptions = {}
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

  const result = traceMonochromeFromImageData(imageData, options);

  // Restore SVG width/height to match original dimensions without distorting viewBox coordinate system
  if (origWidth !== result.width || origHeight !== result.height) {
    return restoreTraceDimensions(result, origWidth, origHeight);
  }

  return result;
}

// A contour only visits pixels with its starting label. All layers can therefore
// share one scan and visited map, preserving row-major order inside each layer.
export function traceLayers(
  labels: Uint8Array,
  w: number,
  h: number,
  fills: (string | undefined)[],
  options: MonochromeOptions,
  compactPaths = false
) {
  const { turdSize = 2, turnPolicy, alphaMax = 1, optTolerance = 0.2, strokeWidth } = options;
  const layers = fills.map((fill, index) => {
    if (!fill) return undefined;
    const stroke = strokeWidth !== undefined && strokeWidth > 0
      ? ` stroke="${fill}" stroke-width="${strokeWidth}"`
      : '';
    return {
      bitmap: new BitMap(w, h, labels, index),
      attributes: `fill="${fill}" fill-rule="evenodd"${stroke}`,
      paths: [] as string[],
      pathCount: 0,
      nodeCount: 0,
    };
  });
  if (!layers.some(Boolean)) return layers;
  const visited = new Uint8Array(w * h);
  const labelWords = new DataView(labels.buffer, labels.byteOffset, labels.byteLength);
  const visitedWords = new DataView(visited.buffer);
  const enabled = new Uint8Array(256);
  layers.forEach((layer, index) => { if (layer) enabled[index] = 1; });
  const skipUnitLoops = turdSize > 1 && (turnPolicy === undefined || turnPolicy === 'minority');

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const label = labels[idx];
      if (!enabled[label] || visited[idx]) continue;

      // These six pixels guarantee four right turns around a unit square,
      // which fails the area filter. Only the two pixels below are still ahead.
      if (
        skipUnitLoops && x > 0 && y > 0 && y + 2 < h &&
        labels[idx - 1] === label && labels[idx + w] === label && labels[idx + w - 1] === label &&
        labels[idx - w] === label && labels[idx + 2 * w] === label
      ) {
        visited[idx + w] = visited[idx + w - 1] = 1;
        // Extend the run four squares at a time. A square shares its left
        // column with its predecessor, so check only the new right column.
        const packed = label * 0x01010101;
        let next = idx + 1;
        while (x + 4 < w && visitedWords.getUint32(next) === 0 &&
          labelWords.getUint32(next) === packed && labelWords.getUint32(next - w) === packed &&
          labelWords.getUint32(next + w) === packed && labelWords.getUint32(next + 2 * w) === packed) {
          visitedWords.setUint32(next + w, 0x01010101);
          next += 4;
          x += 4;
        }
        continue;
      }

      const layer = layers[label]!;
      const path = findContour(layer.bitmap, x, y, visited, turnPolicy);
      if (path && Math.abs(path.area) >= turdSize) {
        layer.pathCount++;
        const points = simplifyPolygon(path.pt, alphaMax);
        const d = curveToSvgPath(points, optTolerance, compactPaths);
        layer.nodeCount += points.length;
        layer.paths.push(`<path d="${d}" ${layer.attributes}/>`);
      }
    }
  }

  return layers;
}

function hasMajority(bm: BitMap, x: number, y: number): boolean {
  // The current pixel belongs to the contour. Four of its eight neighbors
  // must match to reach the five-pixel majority, including at image edges.
  const { data, foreground, w, h } = bm;
  const left = Math.max(0, x - 1);
  const right = Math.min(w - 1, x + 1);
  const bottom = Math.min(h - 1, y + 1);
  let count = 0;
  for (let row = Math.max(0, y - 1); row <= bottom; row++) {
    const end = row * w + right;
    for (let i = row * w + left; i <= end; i++) {
      if (data[i] === foreground && ++count === 5) return true;
    }
  }
  return false;
}

function findContour(bm: BitMap, startX: number, startY: number, visited: Uint8Array, turnPolicy?: TurnPolicy): Path | null {
  const pts: Point[] = [];
  let area = 0;

  let x = startX;
  let y = startY;
  let dir = 0; // 0: Right, 1: Down, 2: Left, 3: Up

  // Directions dx, dy
  const dx = [1, 0, -1, 0];
  const dy = [0, 1, 0, -1];

  const maxSteps = bm.w * bm.h * 2;
  let steps = 0;

  pts.push({ x, y });

  while (steps < maxSteps) {
    steps++;

    // Mark current pixel visited
    if (x >= 0 && x < bm.w && y >= 0 && y < bm.h) {
      visited[y * bm.w + x] = 1;
    }

    let preferRight: boolean;
    if (turnPolicy === 'right' || turnPolicy === 'white') {
      preferRight = true;
    } else if (turnPolicy === 'left' || turnPolicy === 'black') {
      preferRight = false;
    } else if (turnPolicy === 'majority') {
      preferRight = !hasMajority(bm, x, y);
    } else {
      // 'minority' or default
      preferRight = hasMajority(bm, x, y);
    }

    if (preferRight) {
      const turnRightDir = (dir + 1) % 4;
      const rx = x + dx[turnRightDir];
      const ry = y + dy[turnRightDir];

      if (bm.get(rx, ry)) {
        dir = turnRightDir;
        x = rx;
        y = ry;
      } else {
        const fx = x + dx[dir];
        const fy = y + dy[dir];
        if (bm.get(fx, fy)) {
          x = fx;
          y = fy;
        } else {
          dir = (dir + 3) % 4;
        }
      }
    } else {
      // Check pixel to left relative to current direction
      const turnLeftDir = (dir + 3) % 4;
      const lx = x + dx[turnLeftDir];
      const ly = y + dy[turnLeftDir];

      if (bm.get(lx, ly)) {
        dir = turnLeftDir;
        x = lx;
        y = ly;
      } else {
        // Check forward
        const fx = x + dx[dir];
        const fy = y + dy[dir];
        if (bm.get(fx, fy)) {
          x = fx;
          y = fy;
        } else {
          // Turn right
          dir = (dir + 1) % 4;
        }
      }
    }

    pts.push({ x, y });
    area += x * dy[dir];

    // Loop completed
    if (x === startX && y === startY) {
      break;
    }
  }

  if (pts.length < 3) return null;

  return { pt: pts, area };
}

function simplifyPolygon(pts: Point[], alphaMax: number): Point[] {
  const n = pts.length;
  if (n <= 4) return pts;

  const result: Point[] = [pts[0]];
  let prev = pts[0];

  for (let i = 1; i < n - 1; i++) {
    const curr = pts[i];
    const next = pts[i + 1];

    // Compute angle or corner roughness
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;

    const dot = v1x * v2x + v1y * v2y;
    // Each step is horizontal, vertical or a turn in place. Nonzero
    // steps have length one, so only the accumulated segment needs hypot.
    if ((v2x === 0 && v2y === 0) || (v1x === 0 && v1y === 0)) continue;
    const len1 = Math.hypot(v1x, v1y);

    const cosAngle = dot / len1;
    // If direction changed noticeably, keep corner
    if (cosAngle < 0.95 * alphaMax) {
      result.push(curr);
      prev = curr;
    }
  }
  result.push(pts[n - 1]);
  return result;
}

function coordinate(value: number): string {
  return Number.isInteger(value) ? value + '.00' : value.toFixed(2);
}

function compactCoordinate(value: number): string {
  // Vertices are integers and control points lie on sixths. None can fall
  // halfway between two hundredths, so this agrees with toFixed(2).
  return String(Math.round(value * 100) / 100);
}

// Fit and write each segment once without retaining an intermediate curve list.
function curveToSvgPath(pts: Point[], optTolerance: number, compact: boolean): string {
  const format = compact ? compactCoordinate : coordinate;
  const line = compact ? 'L' : ' L ';
  const cubic = compact ? 'C' : ' C ';
  const n = pts.length;
  let d = compact ? 'M' : 'M ';
  for (let i = 0; i < n; i++) {
    const p0 = pts[i];
    const p1 = pts[(i + 1) % n];
    const p2 = pts[(i + 2) % n];
    const cross = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
    if (Math.abs(cross) < optTolerance * 10) {
      if (i === 0) d += format(p0.x) + ' ' + format(p0.y);
      d += line + format(p1.x) + ' ' + format(p1.y);
    } else {
      // Catmull-Rom to Bézier. The initial move uses the first control point.
      const prev = pts[(i - 1 + n) % n];
      const start = format(p0.x + (p1.x - prev.x) / 6) + ' ' + format(p0.y + (p1.y - prev.y) / 6);
      const end = format(p1.x - (p2.x - p0.x) / 6) + ' ' + format(p1.y - (p2.y - p0.y) / 6);
      if (i === 0) d += start;
      d += cubic + start + ', ' + end + ', ' + format(p1.x) + ' ' + format(p1.y);
    }
  }
  return d + (compact ? 'Z' : ' Z');
}
