import { expect, Locator, Page, test } from '@playwright/test';

async function createImage(page: Page, name = 'resize.png') {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    return canvas.toDataURL().split(',')[1];
  });
  return { name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') };
}

async function tabTo(page: Page, target: Locator, direction = 'Tab') {
  for (let count = 0; count < 60; count++) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press(direction);
  }
  await expect(target).toBeFocused();
}

async function expectKeyboardFocusUnobscured(target: Locator) {
  await expect(target).toBeFocused();
  await expect.poll(() => target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const uncovered = [0.15, 0.5, 0.85].every((x) => [0.15, 0.5, 0.85].every((y) => {
      const pointX = rect.left + rect.width * x;
      const pointY = rect.top + rect.height * y;
      // Native focus scrolling may clip an edge; off-screen points cannot be occluded.
      if (pointX < 0 || pointX >= innerWidth || pointY < 0 || pointY >= innerHeight) return true;
      const hit = document.elementFromPoint(pointX, pointY);
      return hit === element || element.contains(hit);
    }));
    return {
      focusVisible: element.matches(':focus-visible'),
      centerInViewport: centerX >= 0 && centerX < innerWidth && centerY >= 0 && centerY < innerHeight,
      uncovered,
    };
  })).toEqual({ focusVisible: true, centerInViewport: true, uncovered: true });
}

async function expectLiveNotificationClearOfFocus(page: Page, target: Locator, scrollable = false) {
  const toast = page.locator('.app-toast');
  await expect(toast).toBeVisible();
  await expect(target).toBeFocused();
  // Check painted rectangles too: pointer-events alone must not mask overlap.
  const geometry = await target.evaluate((element, allowScrolling) => {
    const notification = document.querySelector('.app-toast > div')!;
    const message = notification.querySelector('span')!;
    const focus = element.getBoundingClientRect();
    const banner = notification.getBoundingClientRect();
    const text = message.getBoundingClientRect();
    const centerX = focus.left + focus.width / 2;
    const centerY = focus.top + focus.height / 2;
    return {
      focused: element === document.activeElement && element.matches(':focus-visible'),
      centerInViewport: centerX >= 0 && centerX < innerWidth && centerY >= 0 && centerY < innerHeight,
      uncovered: [0.15, 0.5, 0.85].every((x) => [0.15, 0.5, 0.85].every((y) => {
        const px = focus.left + focus.width * x;
        const py = focus.top + focus.height * y;
        if (px < 0 || px >= innerWidth || py < 0 || py >= innerHeight) return true;
        const hit = document.elementFromPoint(px, py);
        return hit === element || element.contains(hit);
      })),
      separated: focus.right + 6 <= banner.left || focus.left - 6 >= banner.right
        || focus.bottom + 6 <= banner.top || focus.top - 6 >= banner.bottom,
      bannerInViewport: banner.top >= 0 && banner.bottom <= innerHeight && banner.left >= 0 && banner.right <= innerWidth,
      messageInViewport: text.left >= 0 && text.right <= innerWidth
        && (allowScrolling || (text.top >= 0 && text.bottom <= innerHeight)),
      messageUnclipped: allowScrolling || (text.top >= banner.top && text.bottom <= banner.bottom),
      painted: getComputedStyle(notification).visibility === 'visible' && getComputedStyle(notification).opacity === '1',
    };
  }, scrollable);
  expect(geometry).toEqual({
    focused: true, centerInViewport: true, uncovered: true, separated: true,
    bannerInViewport: true, messageInViewport: true, messageUnclipped: true, painted: true,
  });
  await expect(toast).toBeVisible();
}

for (const viewport of [{ width: 1280, height: 1024 }, { width: 390, height: 844 }, { width: 640, height: 512 }, { width: 320, height: 256 }]) {
  test(`keeps live notifications clear of changing keyboard focus at ${viewport.width}×${viewport.height}`, async ({ page }) => {
    await page.clock.install();
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles([
      await createImage(page, 'first.png'), await createImage(page, 'second.png'),
    ]);
    const target = page.getByLabel('Convert all to', { exact: true });
    await tabTo(page, target);
    await target.selectOption('webp');
    await expect(target).toBeFocused();
    const first = page.locator('.queue-row').first();
    await tabTo(page, first.locator('.image-export-settings > summary'));
    await page.keyboard.press('Space');
    const width = first.getByRole('spinbutton', { name: /^Width \(px\)/ });
    await tabTo(page, width);
    await expectLiveNotificationClearOfFocus(page, width);
    await page.keyboard.type('0');
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('.app-toast')).toHaveAttribute('role', 'alert');
    await expect(page.locator('.app-toast')).toHaveAttribute('aria-live', 'assertive');
    await expectLiveNotificationClearOfFocus(page, width);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expectLiveNotificationClearOfFocus(page, width);
    await page.keyboard.press('Control+A');
    await page.keyboard.type('80');
    const aspect = first.getByLabel('Keep aspect ratio (fit within dimensions)', { exact: true });
    await tabTo(page, aspect);
    await expectLiveNotificationClearOfFocus(page, aspect);
    await page.keyboard.press('Space');
    await expect(aspect).not.toBeChecked();
    const apply = first.getByRole('button', { name: 'Apply to compatible files', exact: true });
    await tabTo(page, apply);
    await page.keyboard.press('Space');
    await expectLiveNotificationClearOfFocus(page, apply);
    const convert = page.getByRole('button', { name: 'Convert all files', exact: true });
    await tabTo(page, convert);
    await expectLiveNotificationClearOfFocus(page, convert);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Download first.webp', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download second.webp', exact: true })).toBeVisible();
    await expect(page.locator('.app-toast')).toHaveAttribute('role', 'status');
    await expect(page.locator('.app-toast')).toHaveAttribute('aria-live', 'polite');
    // Freeze the 3s auto-dismiss timer while tabbing across all header/footer controls on slower CI runners.
    await page.clock.pauseAt(Date.now());
    const feedback = page.getByRole('link', { name: 'Feedback', exact: true });
    await tabTo(page, feedback);
    await expectLiveNotificationClearOfFocus(page, feedback);
    // Stay within the page rather than tabbing through browser chrome on wrap.
    const convertMode = page.getByRole('button', { name: 'Convert files', exact: true });
    await tabTo(page, convertMode, 'Shift+Tab');
    for (const control of [
      page.getByRole('button', { name: 'Convert files', exact: true }),
      page.getByRole('button', { name: 'Create SVG', exact: true }),
      page.getByRole('link', { name: 'View AnyFormat on GitHub', exact: true }),
    ]) {
      await tabTo(page, control);
      await expectLiveNotificationClearOfFocus(page, control);
    }
    await tabTo(page, page.getByRole('button', { name: 'Keyboard shortcuts', exact: true }));
    await expectLiveNotificationClearOfFocus(page, page.getByRole('button', { name: 'Keyboard shortcuts', exact: true }));
    await page.keyboard.press('Space');
    await expect(page.getByRole('dialog', { name: 'Keyboard Shortcuts', exact: true })).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Close dialog', exact: true })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByRole('button', { name: 'Close dialog', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Keyboard shortcuts', exact: true })).toBeFocused();
    const theme = page.getByRole('button', { name: 'Toggle theme', exact: true });
    await tabTo(page, theme);
    await expectLiveNotificationClearOfFocus(page, theme);
    const dismiss = page.getByRole('button', { name: 'Dismiss notification', exact: true });
    await tabTo(page, dismiss);
    await expectKeyboardFocusUnobscured(dismiss);
    await page.keyboard.press('Space');
    await expect(page.locator('.app-toast')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Download first.webp', exact: true })).toBeVisible();
  });
}

test('keeps error notifications for six seconds and clears dismissed replacement timers', async ({ page }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles(await createImage(page));
  await page.getByLabel('Output for resize.png').selectOption('png');
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByLabel('Width (px)').fill('0');
  await page.keyboard.press('Control+Enter');
  const toast = page.locator('.app-toast');
  await expect(toast).toHaveAttribute('role', 'alert');
  await expect(toast).toHaveAttribute('aria-live', 'assertive');
  await page.clock.runFor(5999);
  await expect(toast).toContainText('Fix image settings for resize.png before converting.');
  await page.clock.runFor(1);
  await expect(toast).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await page.clock.runFor(2000);
  await page.getByRole('button', { name: 'Dismiss notification', exact: true }).press('Enter');
  await expect(toast).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await page.clock.runFor(4000);
  await expect(toast).toHaveAttribute('aria-atomic', 'true');
  await page.clock.runFor(1999);
  await expect(toast).toBeVisible();
  await page.clock.runFor(1);
  await expect(toast).toHaveCount(0);
});

test('keeps concatenated intake errors readable without covering focused controls', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 256 });
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles(await createImage(page));
  await page.getByLabel('Output for resize.png').selectOption('png');
  const settings = page.locator('.image-export-settings');
  await tabTo(page, settings.locator(':scope > summary'));
  await page.keyboard.press('Space');
  const width = page.getByLabel('Width (px)', { exact: true });
  await tabTo(page, width);
  const bytes = Buffer.alloc(24);
  bytes.writeUInt32BE(0x89504e47, 0);
  bytes.writeUInt32BE(0x0d0a1a0a, 4);
  bytes.writeUInt32BE(20000, 16);
  bytes.writeUInt32BE(20000, 20);
  const names = ['first-oversized-image.png', 'second-oversized-image.png', 'third-oversized-image.png'];
  await page.locator('input[type="file"]').setInputFiles(names.map((name) => ({ name, mimeType: 'image/png', buffer: bytes })));
  const toast = page.locator('.app-toast');
  for (const name of names) await expect(toast).toContainText(name);
  await expectLiveNotificationClearOfFocus(page, width, true);
  const header = page.getByRole('button', { name: 'Convert files', exact: true });
  await tabTo(page, header, 'Shift+Tab');
  await expectLiveNotificationClearOfFocus(page, header, true);
  const dismiss = page.getByRole('button', { name: 'Dismiss notification', exact: true });
  await tabTo(page, dismiss);
  await expectKeyboardFocusUnobscured(dismiss);
  const panel = toast.locator(':scope > div');
  // Long feedback remains available through native keyboard scrolling.
  await page.keyboard.press('End');
  await expect.poll(() => panel.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1)).toBe(true);
  await expectKeyboardFocusUnobscured(dismiss);
  await page.keyboard.press('Home');
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(toast).toBeVisible();
  await page.keyboard.press('Space');
  await expect(toast).toHaveCount(0);
  await expect(page.locator('.queue-row')).toHaveCount(1);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 640, height: 512 }, { width: 320, height: 256 }]) {
  test(`keeps native keyboard focus unobscured at ${viewport.width}×${viewport.height} reflow viewport`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.locator('input[type="file"]').setInputFiles([
      await createImage(page, 'first.png'), await createImage(page, 'second.png'),
    ]);
    await page.getByLabel('Convert all to', { exact: true }).selectOption('webp');
    await expect(page.getByRole('status', { name: 'Format conversion status' })).toContainText('2 ready · 0 processing · 0 completed · 0 failed');
    await expect(page.locator('.app-toast')).toHaveCount(0);

    const first = page.locator('.queue-row').first();
    await tabTo(page, first.locator('.image-export-settings > summary'));
    await page.keyboard.press('Space');
    await expect(first.locator('.image-export-settings')).toHaveAttribute('open', '');
    await expect(first.getByLabel('Width (px)', { exact: true })).toBeVisible();
    await tabTo(page, first.getByLabel('Width (px)', { exact: true }));
    await expectKeyboardFocusUnobscured(first.getByLabel('Width (px)', { exact: true }));
    await tabTo(page, first.getByLabel('Keep aspect ratio (fit within dimensions)', { exact: true }));
    await expectKeyboardFocusUnobscured(first.getByLabel('Keep aspect ratio (fit within dimensions)', { exact: true }));
    await tabTo(page, first.getByRole('button', { name: 'Apply to compatible files', exact: true }));
    await expectKeyboardFocusUnobscured(first.getByRole('button', { name: 'Apply to compatible files', exact: true }));
    const convert = page.getByRole('button', { name: 'Convert all files', exact: true });
    await tabTo(page, convert);
    await expect(convert).toBeEnabled();
    await expectKeyboardFocusUnobscured(convert);
  });
}

test('resizes same-format images and invalidates output when settings change', async ({ page }) => {
  await page.goto('/');
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    return canvas.toDataURL().split(',')[1];
  });
  await page.locator('input[type="file"]').setInputFiles({ name: 'resize.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') });
  await page.getByLabel('Output for resize.png').selectOption('png');
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByLabel('Width (px)').fill('160');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const downloadButton = page.getByRole('button', { name: 'Download resize.png', exact: true });
  await expect(downloadButton).toBeVisible();
  const pending = page.waitForEvent('download');
  await downloadButton.click();
  const stream = await (await pending).createReadStream();
  if (!stream) throw new Error('Missing download stream');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const output = Buffer.concat(chunks);
  expect(output.readUInt32BE(16)).toBe(160);
  expect(output.readUInt32BE(20)).toBe(120);
  await page.getByLabel('Width (px)').fill('80');
  await expect(downloadButton).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Convert all files' })).toBeEnabled();
  await page.getByLabel('Output for resize.png').selectOption('jpg');
  await page.getByLabel('JPEG background').fill('#ff0000');
  await page.getByRole('slider', { name: /Quality/ }).fill('75');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  const jpegDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download resize.jpg', exact: true }).click();
  const jpegStream = await (await jpegDownload).createReadStream();
  if (!jpegStream) throw new Error('Missing JPEG stream');
  const jpegChunks: Buffer[] = [];
  for await (const chunk of jpegStream) jpegChunks.push(Buffer.from(chunk));
  const pixel = await page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/jpeg;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }, Buffer.concat(jpegChunks).toString('base64'));
  expect(pixel[0]).toBeGreaterThan(240);
  expect(pixel[1]).toBeLessThan(10);
  expect(pixel[2]).toBeLessThan(10);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const resultUrl = await page.getByAltText('Converted preview for resize.png').getAttribute('src');
  await page.evaluate(() => {
    const revoke = URL.revokeObjectURL.bind(URL);
    Object.assign(window, { revokedUrls: [] as string[] });
    URL.revokeObjectURL = (url) => {
      (window as unknown as { revokedUrls: string[] }).revokedUrls.push(url);
      revoke(url);
    };
  });
  await page.getByRole('button', { name: 'Reset image settings' }).click();
  await expect(page.getByLabel('Width (px)')).toHaveValue('');
  await expect(page.getByLabel('Height (px)')).toHaveValue('');
  await expect(page.getByRole('slider', { name: /Quality/ })).toHaveValue('92');
  await expect(page.getByLabel('JPEG background')).toHaveValue('#ffffff');
  await expect(page.getByAltText('Converted preview for resize.png')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { revokedUrls: string[] }).revokedUrls)).toContain(resultUrl);
  await page.getByRole('button', { name: 'Convert all files' }).click();
  await expect(page.getByText('Output: 400 × 300 px', { exact: true })).toBeVisible();
});

test('validates dimensions inline and blocks invalid bulk settings and keyboard conversion', async ({ page }) => {
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles(await createImage(page));
  await page.getByLabel('Output for resize.png').selectOption('png');
  await page.getByText('Image settings', { exact: true }).click();
  for (const value of ['0', '-10', '1.5']) {
    await page.getByLabel('Width (px)').fill(value);
    await expect(page.getByLabel('Width (px)')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Width must be a positive whole number.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Convert all files' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Apply to compatible files' })).toBeDisabled();
  }
  await page.keyboard.press('Control+Enter');
  await expect(page.getByText('Fix image settings for resize.png before converting.', { exact: true })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Format conversion status' })).toContainText('Ready to convert');
  await page.getByRole('button', { name: 'Reset image settings' }).click();
  await expect(page.getByLabel('Width (px)')).toHaveAttribute('aria-invalid', 'false');
  await expect(page.getByRole('button', { name: 'Convert all files' })).toBeEnabled();
  await page.keyboard.press('Control+Enter');
  await expect(page.getByRole('button', { name: 'Download resize.png', exact: true })).toBeVisible();
});

test('downloads the exact requested pixel width after proportional resizing', async ({ page }) => {
  await page.goto('/');
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 100;
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('input[type="file"]').setInputFiles({ name: 'exact-size.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') });
  await page.getByLabel('Output for exact-size.png').selectOption('png');
  await page.getByText('Image settings', { exact: true }).click();
  await page.getByLabel('Width (px)').fill('29');
  await page.getByRole('button', { name: 'Convert all files', exact: true }).click();
  const button = page.getByRole('button', { name: 'Download exact-size.png', exact: true });
  await expect(button).toBeVisible();
  const pending = page.waitForEvent('download');
  await button.click();
  const stream = await (await pending).createReadStream();
  if (!stream) throw new Error('Missing download stream');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const output = Buffer.concat(chunks);
  expect(output.readUInt32BE(16)).toBe(29);
  expect(output.readUInt32BE(20)).toBe(29);
  await expect(page.getByText('Output: 29 × 29 px', { exact: true })).toBeVisible();
});

test('applies image settings only to compatible jobs and clears their completed results', async ({ page }) => {
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles([
    await createImage(page, 'first.png'), await createImage(page, 'second.png'),
    { name: 'vector.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>') },
  ]);
  await page.getByLabel('Convert all to').selectOption('png');
  const first = page.locator('li').filter({ has: page.getByRole('heading', { name: 'first.png', exact: true }) });
  const second = page.locator('li').filter({ has: page.getByRole('heading', { name: 'second.png', exact: true }) });
  await first.getByText('Image settings', { exact: true }).click();
  await first.getByLabel('Width (px)').fill('80');
  await first.getByRole('button', { name: 'Apply to compatible files' }).click();
  await second.getByText('Image settings', { exact: true }).click();
  await expect(second.getByLabel('Width (px)')).toHaveValue('80');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  await expect(page.getByRole('button', { name: /^Download / })).toHaveCount(3);
  await first.getByLabel('Width (px)').fill('40');
  await first.getByRole('button', { name: 'Apply to compatible files' }).click();
  await expect(page.getByRole('button', { name: 'Download first.png', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download second.png', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download vector.png', exact: true })).toBeVisible();
  await expect(second.getByLabel('Width (px)')).toHaveValue('40');
  await page.getByRole('button', { name: 'Convert remaining (2)' }).click();
  await expect(first.getByText('Output: 40 × 30 px', { exact: true })).toBeVisible();
  await expect(second.getByText('Output: 40 × 30 px', { exact: true })).toBeVisible();
});

test('single-file primary action retries an encoder failure', async ({ page }) => {
  await page.goto('/');
  await page.locator('input[type="file"]').setInputFiles(await createImage(page));
  await page.getByLabel('Output for resize.png').selectOption('png');
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    let failed = false;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (!failed) {
        failed = true;
        callback(null);
      } else encode.call(this, callback, type, quality);
    };
  });
  await page.getByRole('button', { name: 'Convert all files' }).click();
  await expect(page.getByRole('status', { name: 'Format conversion status' })).toContainText('Conversion failed');
  await page.getByRole('button', { name: 'Convert all files' }).click();
  await expect(page.getByRole('button', { name: 'Download resize.png', exact: true })).toBeVisible();
});
