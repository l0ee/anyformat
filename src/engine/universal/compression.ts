/** Search integer quality levels, retaining only a measured result within budget. */
export async function compressToSize(limit: number, encode: (quality: number) => Promise<Blob>) {
  let low = 1;
  let high = 100;
  let best: Blob | undefined;
  while (low <= high) {
    const quality = Math.floor((low + high) / 2);
    const blob = await encode(quality / 100);
    if (blob.size <= limit) {
      best = blob;
      low = quality + 1;
    } else {
      high = quality - 1;
    }
  }
  if (!best) throw new Error('Even the lowest quality exceeds the target. Reduce the width or height, or increase the file size limit.');
  return best;
}
