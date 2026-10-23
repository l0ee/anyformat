import { deflateSync } from 'node:zlib';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function chunk(type: string, bytes: Buffer): Buffer {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length);
  result.write(type, 4);
  bytes.copy(result, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < result.length - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ result[i]) & 255];
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

/** Lossless RGB/RGBA pixels and their encoded PNG for PDF roundtrip tests. */
export function pngImage(width = 4, height = 4, transparent = false) {
  const channels = transparent ? 4 : 3;
  const stride = width * channels + 1;
  const rows = Buffer.alloc(stride * height);
  const rgb = Buffer.alloc(width * height * 3);
  const alpha = transparent ? Buffer.alloc(width * height) : undefined;
  for (let y = 0; y < height; y++) {
    let offset = y * stride + 1;
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      const colors = [(x * 53) & 255, (y * 71) & 255, ((x + y) * 37) & 255];
      for (let c = 0; c < 3; c++) rows[offset++] = rgb[pixel * 3 + c] = colors[c];
      if (alpha) rows[offset++] = alpha[pixel] = (pixel % 4) * 85;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = transparent ? 6 : 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
  return { png, rgb, alpha, width, height };
}
