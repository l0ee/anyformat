/** Match the decimal KB and MB used for target-size compression. */
export function formatFileSize(bytes: number, precision = 1): string {
  return bytes >= 1_000_000
    ? `${(bytes / 1_000_000).toFixed(precision)} MB`
    : `${(bytes / 1000).toFixed(precision)} KB`;
}
