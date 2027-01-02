import { describe, expect, it } from 'vitest';
import { optimizeSvg } from './svgOptimizer';

describe('optimizeSvg', () => {
  const source = `<?xml version="1.0"?>
    <!-- remove me -->
    <svg xmlns="http://www.w3.org/2000/svg">
      <title>Example</title><desc>Description</desc><metadata>metadata</metadata>
      <path id="" stroke="#ff0000" stroke-width="1" d="M 0.126, -2.555 L 10.000 20.999" />
    </svg>`;

  it('applies the documented cleanup operations', () => {
    const result = optimizeSvg(source, { precision: 2, minify: true });

    expect(result.svg).not.toContain('<?xml');
    expect(result.svg).not.toContain('remove me');
    expect(result.svg).not.toContain('<metadata>');
    expect(result.svg).not.toContain('<title>');
    expect(result.svg).not.toContain('<desc>');
    expect(result.svg).toContain('stroke="#f00"');
    expect(result.svg).toContain('d="M0.13, -2.56L10 21"');
    expect(result.svg).not.toContain('stroke-width="1"');
    expect(result.optimizedSize).toBeLessThan(result.originalSize);
    expect(result.savingsPercentage).toBeGreaterThan(0);
  });

  it('compacts generated lines and cubic curves without changing coordinate separators', () => {
    const path = 'M 0.00 12.30 L 1.01 5.00 C -0.17 4.50, 1.80 -0.33, 12.00 2.50 Z';
    const input = `<svg><path d="${path}" data-name="café"/></svg>`;
    const result = optimizeSvg(input);
    expect(result.svg).toBe('<svg><path d="M0 12.3L1.01 5C-0.17 4.5, 1.8 -0.33, 12 2.5Z" data-name="café"/></svg>');
    expect(result.originalSize).toBe(new TextEncoder().encode(input).length);
    expect(result.optimizedSize).toBe(new TextEncoder().encode(result.svg).length);
    expect(optimizeSvg(input, { precision: 0 }).svg).toContain('d="M0 12L1 5C0 5, 2 0, 12 3Z"');
  });

  it('keeps general rounding for nonstandard paths and negative zero', () => {
    const input = '<svg><path d="M -0.00 5.00 L 0.00 2.00 Z"/><path d="m 03.000,-2.678 t 1.00 8.000 z"/></svg>';
    expect(optimizeSvg(input).svg).toBe('<svg><path d="M0 5L0 2Z"/><path d="m3-2.68t1 8z"/></svg>');
  });

  it('preserves optional content when cleanup options are disabled', () => {
    const result = optimizeSvg(source, {
      removeComments: false,
      removeMetadata: false,
      removeTitle: false,
      convertColors: false,
      minify: false,
      precision: -1,
    });

    expect(result.svg).toContain('remove me');
    expect(result.svg).toContain('<metadata>');
    expect(result.svg).toContain('<title>');
    expect(result.svg).toContain('#ff0000');
    expect(result.svg).toContain('0.126');
  });

  it('handles empty SVG input without invalid savings values', () => {
    const result = optimizeSvg('');
    expect(result.originalSize).toBe(0);
    expect(result.optimizedSize).toBe(0);
    expect(result.savingsPercentage).toBe(0);
  });

  it('preserves AnyFormat generator comment during comment removal', () => {
    const input = '<!-- remove this -->\n<!-- Generator: AnyFormat (https://github.com/l0ee/anyformat) by l0ee -->\n<svg data-generator="AnyFormat"><path d="M0 0" /></svg>';
    const result = optimizeSvg(input, { removeComments: true });

    expect(result.svg).not.toContain('remove this');
    expect(result.svg).toContain('<!-- Generator: AnyFormat (https://github.com/l0ee/anyformat) by l0ee -->');
    expect(result.svg).toContain('data-generator="AnyFormat"');
  });
});
