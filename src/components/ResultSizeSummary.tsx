import { formatFileSize } from '../utils/formatFileSize';
interface ResultSizeSummaryProps {
  sourceBytes: number;
  resultBytes: number;
}

export function ResultSizeSummary({ sourceBytes, resultBytes }: ResultSizeSummaryProps) {
  const delta = sourceBytes > 0 ? Math.round(((resultBytes - sourceBytes) / sourceBytes) * 100) : null;
  return (
    <p className="result-size-summary">
      <span>Original: {formatFileSize(sourceBytes)} → Output: {formatFileSize(resultBytes)}</span>
      {delta !== null && <strong className={delta < 0 ? 'size-smaller' : ''}>{delta < 0 ? `${Math.abs(delta)}% smaller` : delta > 0 ? `${delta}% larger` : 'Same size'}</strong>}
    </p>
  );
}
