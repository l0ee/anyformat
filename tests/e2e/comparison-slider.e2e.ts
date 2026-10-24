import { expect, test, type Page } from '@playwright/test';

const onePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

interface PreviewUrlTracking {
  created: string[];
  revoked: string[];
}

declare global {
  interface Window {
    __comparisonSliderPreviewUrls?: PreviewUrlTracking;
  }
}

test('keeps the comparison slider accessible and cleans up SVG preview URLs', async ({ page }) => {
  await page.addInitScript(() => {
    const tracking: PreviewUrlTracking = { created: [], revoked: [] };
    window.__comparisonSliderPreviewUrls = tracking;

    const urlApi = URL as typeof URL & {
      createObjectURL: (object: Blob | MediaSource) => string;
      revokeObjectURL: (url: string) => void;
    };
    const nativeCreateObjectURL = urlApi.createObjectURL.bind(urlApi);
    const nativeRevokeObjectURL = urlApi.revokeObjectURL.bind(urlApi);

    urlApi.createObjectURL = (object) => {
      const url = nativeCreateObjectURL(object);
      if (object instanceof Blob && object.type === 'image/svg+xml') {
        tracking.created.push(url);
      }
      return url;
    };
    urlApi.revokeObjectURL = (url) => {
      tracking.revoked.push(url);
      nativeRevokeObjectURL(url);
    };
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Create SVG', exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'comparison.png',
    mimeType: 'image/png',
    buffer: onePixelPng,
  });

  const comparison = page.locator('figure[aria-label="Original and vector image comparison"]');
  await expect(comparison).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('img[alt="Vector SVG preview"]')).toHaveAttribute('src', /^blob:/, { timeout: 60_000 });

  const slider = page.getByRole('slider', { name: 'Comparison position' });
  await expect(slider).toHaveValue('50');

  await slider.focus();
  await slider.press('ArrowRight');
  await expect(slider).toHaveValue('51');
  await expect(slider).toHaveAttribute('aria-valuetext', '51% original, 49% vector');
  await slider.press('End');
  await expect(slider).toHaveValue('100');
  await slider.press('Home');
  await expect(slider).toHaveValue('0');

  await comparison.scrollIntoViewIfNeeded();
  const box = await comparison.boundingBox();
  expect(box).not.toBeNull();
  const targetX = box!.x + box!.width * 0.75;
  const targetY = box!.y + box!.height / 2;
  await page.mouse.move(box!.x + box!.width / 2, targetY);
  await page.mouse.down();
  await page.mouse.move(targetX, targetY);
  await page.mouse.up();
  await expect(slider).toHaveValue(String(Math.round(((targetX - box!.x) / box!.width) * 100)));

  const createdUrls = await page.evaluate(() => window.__comparisonSliderPreviewUrls?.created ?? []);
  expect(createdUrls.length).toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Change File' }).click();
  await expect(comparison).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => {
    const tracking = window.__comparisonSliderPreviewUrls;
    return Boolean(tracking && tracking.created.every((url) => tracking.revoked.includes(url)));
  })).toBe(true);
});

async function openComparison(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create SVG', exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'comparison.png', mimeType: 'image/png', buffer: onePixelPng,
  });
  const comparison = page.getByRole('figure', { name: 'Original and vector image comparison' });
  await expect(comparison.getByAltText('Vector SVG preview')).toHaveAttribute('src', /^blob:/);
  return comparison;
}

type FullscreenFailure = 'none' | 'rejected' | 'thrown' | 'exit';

async function mockFullscreen(page: Page, failure: FullscreenFailure = 'none') {
  await page.addInitScript((failure) => {
    const state: { active: Element | null } = { active: null };
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => state.active });
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', { configurable: true, value: function (this: HTMLElement) {
      if (failure === 'thrown') throw new Error('Fullscreen request failed');
      if (failure === 'rejected') return Promise.reject(new Error('Fullscreen request denied'));
      state.active = this;
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    } });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: () => {
      if (failure === 'exit') return Promise.reject(new Error('Fullscreen exit denied'));
      state.active = null;
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    } });
  }, failure);
}

for (const unavailable of ['request', 'exit', 'policy']) {
  test(`does not offer fullscreen when ${unavailable} capability is unavailable`, async ({ page }) => {
    await page.addInitScript((unavailable) => {
      if (unavailable === 'request') Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', { configurable: true, value: undefined });
      else if (unavailable === 'exit') Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: undefined });
      else Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
    }, unavailable);
    const comparison = await openComparison(page);
    await expect(comparison.getByRole('button', { name: /fullscreen/ })).toHaveCount(0);
    const slider = comparison.getByRole('slider', { name: 'Comparison position' });
    await slider.focus();
    await slider.press('ArrowRight');
    await expect(slider).toHaveValue('51');
  });
}

for (const failure of ['rejected', 'thrown'] as const) {
  test(`reports fullscreen ${failure} requests without breaking comparison controls`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockFullscreen(page, failure);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const comparison = await openComparison(page);
    const button = comparison.getByRole('button', { name: 'Enter fullscreen', exact: true });
    await button.focus();
    await button.press('Enter');
    await expect(comparison.getByRole('status')).toContainText('Fullscreen could not be opened');
    await expect(button).toBeFocused();
    await expect(button).toBeEnabled();
    const slider = comparison.getByRole('slider', { name: 'Comparison position' });
    await slider.focus();
    await slider.press('End');
    await expect(slider).toHaveValue('100');
    expect(errors).toEqual([]);
  });
}

test('tracks fullscreen entry and exit without moving the comparison divider', async ({ page }) => {
  await mockFullscreen(page);
  const comparison = await openComparison(page);
  const slider = comparison.getByRole('slider', { name: 'Comparison position' });
  await comparison.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  await expect.poll(() => comparison.evaluate((element) => document.fullscreenElement === element)).toBe(true);
  await expect(slider).toHaveValue('50');
  await comparison.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(comparison.getByRole('button', { name: 'Enter fullscreen', exact: true })).toBeEnabled();
  await expect(slider).toHaveValue('50');
});

test('reports fullscreen exit failures while retaining the exit control', async ({ page }) => {
  await mockFullscreen(page, 'exit');
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const comparison = await openComparison(page);
  await comparison.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  const exit = comparison.getByRole('button', { name: 'Exit fullscreen', exact: true });
  await exit.click();
  await expect(comparison.getByRole('status')).toContainText('Fullscreen could not be closed');
  await expect(exit).toBeEnabled();
  await expect.poll(() => comparison.evaluate((element) => document.fullscreenElement === element)).toBe(true);
  expect(errors).toEqual([]);
});

for (const unavailable of ['request', 'exit']) {
  test(`handles ${unavailable} fullscreen capability disappearing after render`, async ({ page }) => {
    await mockFullscreen(page);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const comparison = await openComparison(page);
    if (unavailable === 'exit') {
      await comparison.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
      await page.evaluate(() => Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: undefined }));
    } else {
      await comparison.evaluate((element) => Object.defineProperty(element, 'requestFullscreen', { configurable: true, value: undefined }));
    }
    await comparison.getByRole('button', { name: unavailable === 'exit' ? 'Exit fullscreen' : 'Enter fullscreen', exact: true }).click();
    await expect(comparison.getByRole('status')).toContainText(unavailable === 'exit'
      ? 'Fullscreen could not be closed' : 'Fullscreen could not be opened');
    expect(errors).toEqual([]);
  });
}

test('does not treat another fullscreen element as the comparison', async ({ page }) => {
  await mockFullscreen(page);
  const comparison = await openComparison(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.body });
    document.dispatchEvent(new Event('fullscreenchange'));
  });
  await expect(comparison.getByRole('button', { name: 'Enter fullscreen', exact: true })).toBeVisible();
  await expect(comparison).not.toHaveClass(/h-screen/);
});

test('enters and exits native fullscreen when the browser supports it', async ({ page }) => {
  const comparison = await openComparison(page);
  const supported = await comparison.evaluate((element) => document.fullscreenEnabled !== false
    && typeof element.requestFullscreen === 'function' && typeof document.exitFullscreen === 'function');
  test.skip(!supported, 'This browser environment does not expose native fullscreen.');
  await comparison.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  await expect.poll(() => comparison.evaluate((element) => document.fullscreenElement === element)).toBe(true);
  await comparison.getByRole('button', { name: 'Exit fullscreen', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(comparison.getByRole('slider', { name: 'Comparison position' })).toHaveValue('50');
});
