export type JpegOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

function readExifOrientation(tiff: DataView): JpegOrientation | undefined {
  if (tiff.byteLength < 8) return;
  const byteOrder = tiff.getUint16(0);
  if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return;
  const littleEndian = byteOrder === 0x4949;
  if (tiff.getUint16(2, littleEndian) !== 42) return;
  const directory = tiff.getUint32(4, littleEndian);
  if (directory < 8 || directory > tiff.byteLength - 6) return;
  const entries = tiff.getUint16(directory, littleEndian);
  // Require the entire IFD0 table and its next-IFD field inside this APP1.
  if (entries > Math.floor((tiff.byteLength - directory - 6) / 12)) return;
  for (let index = 0; index < entries; index++) {
    const entry = directory + 2 + index * 12;
    if (tiff.getUint16(entry, littleEndian) !== 0x0112) continue;
    // Orientation is one inline SHORT, never an offset or a sub-IFD value.
    if (tiff.getUint16(entry + 2, littleEndian) !== 3 || tiff.getUint32(entry + 4, littleEndian) !== 1) return;
    const orientation = tiff.getUint16(entry + 8, littleEndian);
    return orientation >= 1 && orientation <= 8 ? orientation as JpegOrientation : undefined;
  }
}

/** Reads only primary EXIF orientation; malformed or missing metadata is identity. */
export function readJpegOrientation(buffer: ArrayBuffer): JpegOrientation {
  const view = new DataView(buffer);
  if (view.byteLength < 2 || view.getUint16(0) !== 0xffd8) return 1;
  let offset = 2;
  while (offset < view.byteLength) {
    if (view.getUint8(offset++) !== 0xff) return 1;
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++;
    if (offset === view.byteLength) return 1;
    const marker = view.getUint8(offset++);
    if (marker === 0xda || marker === 0xd9) break; // Never scan compressed pixels.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0x00 || marker === 0xd8 || offset > view.byteLength - 2) return 1;
    const length = view.getUint16(offset);
    if (length < 2 || length > view.byteLength - offset) return 1;
    const end = offset + length;
    const payload = offset + 2;
    if (marker === 0xe1 && length >= 16
      && view.getUint32(payload) === 0x45786966 && view.getUint16(payload + 4) === 0) {
      // A segment-local view prevents TIFF offsets from reaching later JPEG data.
      const orientation = readExifOrientation(new DataView(buffer, payload + 6, end - payload - 6));
      if (orientation !== undefined) return orientation;
    }
    offset = end;
  }
  return 1;
}
