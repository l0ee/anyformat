// Synthetic 80×40 JPEG: red/green upper quadrants, blue/yellow lower quadrants.
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCAAoAFADAREAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAsKCf/EABsQAQABBQEAAAAAAAAAAAAAAADmGBlmZ6an/8QAGAEBAQEBAQAAAAAAAAAAAAAAAAsJCgj/xAAeEQEAAQMFAQAAAAAAAAAAAAAAaBqn5xgZZqao5v/aAAwDAQACEQMRAD8A4vsp3fwAAAA0oMt0K8AAABmvakLqAAAADSgy3QrwAAAGPOqrA+ojrvwpl5sebs9qgFQzEO/2FCqrA+ojpTLzY83Z7KhmId/sKFVWB9RHSmXmx5uz2VDMQ7/YUKqsD6iOlMvNjzdnsqGYh3+woVVYH1EdKZebHm7PZUMxDv8AYUUPLde4fPpumv6oOD9l+fcf+xfKOyWXC3XuHz6bmqDg/ZfnzYvlHZLLhbr3D59NzVBwfsvz5sXyjsllwt17h8+m5qg4P2X582L5R2Sy4W69w+fTc1QcH7L8+bF8o7JZcTB10h6wAAAAWKEAdqgAAAAjrr/DK8AAABYoQB2qAAAAD//Z';

export function jpegExifSegment(orientation: number, littleEndian = true): Buffer {
  const segment = Buffer.alloc(36);
  segment.writeUInt16BE(0xffe1, 0);
  segment.writeUInt16BE(34, 2);
  segment.write('Exif\0\0', 4, 'ascii');
  const tiff = new DataView(segment.buffer, segment.byteOffset + 10, 26);
  tiff.setUint16(0, littleEndian ? 0x4949 : 0x4d4d);
  tiff.setUint16(2, 42, littleEndian);
  tiff.setUint32(4, 8, littleEndian);
  tiff.setUint16(8, 1, littleEndian);
  tiff.setUint16(10, 0x0112, littleEndian);
  tiff.setUint16(12, 3, littleEndian);
  tiff.setUint32(14, 1, littleEndian);
  tiff.setUint16(18, orientation, littleEndian);
  return segment;
}

export function jpegImage(orientation?: number, littleEndian = true): Buffer {
  const bytes = Buffer.from(jpeg, 'base64');
  return orientation === undefined ? bytes : Buffer.concat([
    bytes.subarray(0, 2), jpegExifSegment(orientation, littleEndian), bytes.subarray(2),
  ]);
}
