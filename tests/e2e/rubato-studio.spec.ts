import fs from 'node:fs';
import { expect, test } from '@playwright/test';

test.describe('Rubato M0 Studio — Grand-Staff Engraving, Canonical Linkage & Vector PDF', () => {
  test('renders multi-page Nocturne SVG, inspects clicked notes, switches fonts/paper, and exports Vector PDF', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Ignore expected offline proxy 500/ECONNREFUSED when optional backend is not running
        if (!text.includes('/api/projects') && !text.includes('status of 500')) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto('/');

    // 1. Wait for Verovio 6.x WASM Web Worker to render Page 1 & Page 2+ grand-staff SVGs
    const page1 = page.getByTestId('score-page-1');
    const page2 = page.getByTestId('score-page-2');
    await expect(page1).toBeVisible();
    await expect(page2).toBeVisible();

    const page1Svg = page1.locator('svg').first();
    await expect(page1Svg).toBeVisible();

    // Confirm real SMuFL vector engraving (hundreds of engraved notes + defs paths + grand staff brace)
    const noteCountPage1 = await page1.locator('g.note[id]').count();
    expect(noteCountPage1).toBeGreaterThan(80);
    const defsPathCount = await page1.locator('defs path').count();
    expect(defsPathCount).toBeGreaterThan(10);

    // Verify Verovio telemetry badge shows 6.x and multi-page count
    const telemetryText = await page.getByTestId('verovio-telemetry').innerText();
    expect(telemetryText).toContain('Verovio 6.');
    expect(telemetryText).toMatch(/\d+p/);

    // Verify initial canonical note inspection (n_0001) and visible brass selection halo on the notehead
    await expect(page.getByTestId('inspected-note-id')).toHaveText('n_0001');
    await expect(page1.locator('g.selection-halo[data-selected-note="n_0001"]')).toBeVisible();
    await expect(page.getByTestId('inspected-onset-ms')).toContainText('ms');
    await expect(page.getByTestId('inspected-velocity')).toContainText('/ 127');

    // Capture full-window 1440x900 visual verification screenshot when path is provided
    const screenshotPath = process.env.RUBATO_SCREENSHOT_PATH;
    if (screenshotPath) {
      await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    // 2. Click a different engraved note directly via the interactive studio overlay and verify canonical linkage updates
    const targetNote = page1.locator('rect[data-note-id="n_0006"]');
    await expect(targetNote).toBeVisible();
    await targetNote.click();
    await expect(page.getByTestId('inspected-note-id')).toHaveText('n_0006');
    await expect(page1.locator('g.selection-halo[data-selected-note="n_0006"]')).toBeVisible();
    const updatedOnset = await page.getByTestId('inspected-onset-ms').innerText();
    expect(updatedOnset).toMatch(/\d+\.\d+\s*ms/);

    // 3. Switch SMuFL music font (Leland -> Bravura -> Petaluma -> Leland)
    const beforeBravuraSvg = await page1Svg.innerHTML();
    await page.getByTestId('smufl-font-select').selectOption('Bravura');
    await expect
      .poll(async () => (await page1Svg.innerHTML()) !== beforeBravuraSvg, { timeout: 10_000 })
      .toBe(true);

    await page.getByTestId('smufl-font-select').selectOption('Petaluma');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();
    await page.getByTestId('smufl-font-select').selectOption('Leland');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();

    // 4. Switch Paper size preset (Letter -> A4 -> Letter)
    await page.getByTestId('paper-size-select').selectOption('a4');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();
    await page.getByTestId('paper-size-select').selectOption('letter');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();

    // 5. Verify all 4 studio workspace modes navigate cleanly
    await page.getByTestId('mode-tab-engrave').click();
    await expect(page.getByTestId('engraving-inspector-panel')).toBeVisible();

    await page.getByTestId('mode-tab-library').click();
    await expect(page.getByTestId('library-view')).toBeVisible();

    await page.getByTestId('mode-tab-studio').click();
    await expect(page.getByTestId('studio-record-view')).toBeVisible();

    await page.getByTestId('mode-tab-score').click();
    await expect(page.getByTestId('score-page-1')).toBeVisible();

    // 6. Export Single-Engine Vector PDF and verify real downloaded multi-page PDF binary
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('export-pdf-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('nocturne-in-c-minor.pdf');

    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const pdfBytes = fs.readFileSync(downloadedPath!);
    expect(pdfBytes.byteLength).toBeGreaterThan(25_000);

    const pdfLatin = pdfBytes.toString('latin1');
    expect(pdfLatin.startsWith('%PDF-1.')).toBe(true);
    expect(pdfLatin).toContain('/MediaBox [0 0 612 792]');
    expect(pdfLatin).toContain('/FontDescriptor');

    const savePdfPath = process.env.RUBATO_SAVE_PDF_PATH;
    if (savePdfPath) {
      fs.writeFileSync(savePdfPath, pdfBytes);
    }

    await expect(page.getByTestId('export-toast')).toContainText('Vector PDF exported');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
