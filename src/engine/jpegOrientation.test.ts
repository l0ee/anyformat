import { describe, expect, it } from 'vitest';
import { readJpegOrientation } from './jpegOrientation';
import { jpegExifSegment, jpegImage } from '../../tests/fixtures/jpegImage';

function read(bytes: Buffer): number {
  return readJpegOrientation(new Uint8Array(bytes).buffer);
}

function jpegWithSegments(...segments: Buffer[]): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, jpegImage().subarray(2)]);
}

describe('JPEG EXIF orientation', () => {
  for (const littleEndian of [true, false]) {
    const order = littleEndian ? 'little' : 'big';
    it.each([1, 2, 3, 4, 5, 6, 7, 8])(`reads an inline SHORT orientation %i (${order} endian)`, (orientation) => {
      expect(read(jpegImage(orientation, littleEndian))).toBe(orientation);
    });

    it.each([
      ['zero orientation', 28, 0, 2], ['unknown orientation', 28, 9, 2], ['large orientation', 28, 65535, 2],
      ['unrelated tag', 20, 0x0100, 2], ['LONG type', 22, 4, 2], ['BYTE type', 22, 1, 2],
      ['empty value count', 24, 0, 4], ['multiple values', 24, 2, 4], ['large value count', 24, 0xffffffff, 4],
      ['bad TIFF magic', 12, 43, 2], ['header IFD offset', 14, 4, 4], ['zero IFD offset', 14, 0, 4],
      ['outside IFD offset', 14, 0xffffffff, 4], ['incomplete IFD offset', 14, 24, 4],
      ['overlong IFD table', 18, 65535, 2], ['empty IFD table', 18, 0, 2],
    ] as const)(`ignores %s metadata (${order} endian)`, (_name, offset, value, size) => {
      const segment = jpegExifSegment(6, littleEndian);
      const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength);
      if (size === 2) view.setUint16(offset, value, littleEndian);
      else view.setUint32(offset, value, littleEndian);
      expect(read(jpegWithSegments(segment))).toBe(1);
    });

    it(`honors a padded IFD0 offset and never follows next-IFD pointers (${order} endian)`, () => {
      const original = jpegExifSegment(8, littleEndian);
      const segment = Buffer.concat([original.subarray(0, 18), Buffer.alloc(8), original.subarray(18)]);
      segment.writeUInt16BE(segment.length - 2, 2);
      const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength);
      view.setUint32(14, 16, littleEndian);
      view.setUint32(40, 0xffffffff, littleEndian);
      expect(read(jpegWithSegments(segment))).toBe(8);
    });

    it(`finds orientation after an unrelated IFD0 entry (${order} endian)`, () => {
      const original = jpegExifSegment(7, littleEndian);
      const segment = Buffer.alloc(48);
      original.copy(segment, 0, 0, 20);
      original.copy(segment, 32, 20, 32);
      segment.writeUInt16BE(segment.length - 2, 2);
      const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength);
      view.setUint16(18, 2, littleEndian);
      view.setUint16(20, 0x0100, littleEndian);
      expect(read(jpegWithSegments(segment))).toBe(7);
    });
  }

  it('returns identity for every truncated EXIF prefix without reading beyond the input', () => {
    const bytes = jpegWithSegments(jpegExifSegment(6)).subarray(0, 38);
    for (let length = 0; length < bytes.length; length++) expect(read(bytes.subarray(0, length))).toBe(1);
    expect(read(bytes)).toBe(6);
  });

  it.each([0, 1, 8, 14, 26, 33])('does not read beyond a declared APP1 length of %i', (length) => {
    const segment = jpegExifSegment(6);
    segment.writeUInt16BE(length, 2);
    expect(read(jpegWithSegments(segment))).toBe(1);
  });

  it('ignores bad byte order, EXIF signatures and non-JPEG data', () => {
    const byteOrder = jpegExifSegment(6);
    byteOrder.writeUInt16BE(0x494d, 10);
    const signature = jpegExifSegment(6);
    signature[8] = 1;
    for (const source of [jpegWithSegments(byteOrder), jpegWithSegments(signature), Buffer.alloc(80), jpegImage()]) {
      expect(read(source)).toBe(1);
    }
  });

  it('skips non-EXIF APP1, APP2 and comment segments before valid EXIF', () => {
    expect(read(jpegWithSegments(
      Buffer.from([0xff, 0xe1, 0, 4, 1, 2]),
      Buffer.from([0xff, 0xe2, 0, 4, 3, 4]),
      Buffer.from([0xff, 0xfe, 0, 4, 5, 6]), jpegExifSegment(5),
    ))).toBe(5);
  });

  it('handles marker fill bytes and standalone markers without following arbitrary data', () => {
    expect(read(jpegWithSegments(Buffer.from([0xff, 0xff, 0x01, 0xff, 0xd0]), jpegExifSegment(4)))).toBe(4);
    expect(read(Buffer.from([0xff, 0xd8, 0xff]))).toBe(1);
    for (const marker of [Buffer.from([0xff, 0x00]), Buffer.from([0x12, 0x34])]) {
      expect(read(jpegWithSegments(marker, jpegExifSegment(6)))).toBe(1);
    }
  });

  it.each([0xda, 0xd9])('never treats data after marker %i as metadata', (marker) => {
    expect(read(jpegWithSegments(Buffer.from([0xff, marker]), jpegExifSegment(6)))).toBe(1);
  });

  it('never follows a thumbnail IFD chain to choose primary image orientation', () => {
    const original = jpegExifSegment(6);
    const segment = Buffer.concat([original.subarray(0, 18), Buffer.alloc(6), original.subarray(18)]);
    segment.writeUInt16BE(segment.length - 2, 2);
    segment.writeUInt32LE(14, 20); // Empty IFD0 points to the later thumbnail IFD.
    expect(read(jpegWithSegments(segment))).toBe(1);
  });
});
