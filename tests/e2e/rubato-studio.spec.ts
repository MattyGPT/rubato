import fs from 'node:fs';
import { expect, test } from '@playwright/test';

test.describe('Rubato Studio E2E — Tri-Linked Engraving, Direct Editing, Export Hub & Copilot', () => {
  test('verifies tri-linked Score/Waveform/PianoRoll, direct edit undo/redo, Confidence Audit, fonts, and Vector PDF', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('/api/projects') && !text.includes('status of 500')) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto('/');

    // 1. Wait for Verovio 6.x WASM multi-page SVG + Waveform + Piano Roll + Transport Bar
    const page1 = page.getByTestId('score-page-1');
    const page2 = page.getByTestId('score-page-2');
    await expect(page1).toBeVisible();
    await expect(page2).toBeVisible();
    await expect(page.getByTestId('transport-bar')).toBeVisible();
    await expect(page.getByTestId('waveform-strip')).toBeVisible();
    await expect(page.getByTestId('piano-roll-drawer')).toBeVisible();

    const page1Svg = page1.locator('svg').first();
    expect(await page1.locator('g.note[id]').count()).toBeGreaterThan(80);
    expect(await page1.locator('defs path').count()).toBeGreaterThan(10);

    const telemetryText = await page.getByTestId('verovio-telemetry').innerText();
    expect(telemetryText).toContain('Verovio 6.');

    // Verify canonical note inspection & brass selection halo
    await expect(page.getByTestId('inspected-note-id')).toHaveText('n_0001');
    await expect(page1.locator('g.selection-halo[data-selected-note="n_0001"]')).toBeVisible();
    await expect(page.getByTestId('inspected-onset-ms')).toContainText('ms');
    await expect(page.getByTestId('inspected-velocity')).toContainText('/ 127');

    // Capture full-window 1440x900 screenshot of Tri-Linked Score & Edit Studio
    const screenshotPath = process.env.RUBATO_SCREENSHOT_PATH;
    if (screenshotPath) {
      await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    // 2. Click engraved note n_0006 -> verify canonical linkage updates
    const targetNote = page1.locator('rect[data-note-id="n_0006"]');
    await expect(targetNote).toBeVisible();
    await targetNote.click();
    await expect(page.getByTestId('inspected-note-id')).toHaveText('n_0006');
    await expect(page1.locator('g.selection-halo[data-selected-note="n_0006"]')).toBeVisible();

    // 3. Direct Editing + Undo / Redo (nudge pitch up -> undo -> redo -> undo)
    const originalPitch = await page.getByTestId('inspected-pitch').innerText();
    await page.getByTestId('edit-pitch-up-btn').click();
    await expect(page.getByTestId('inspected-pitch')).not.toHaveText(originalPitch);
    const nudgedPitch = await page.getByTestId('inspected-pitch').innerText();

    await page.getByTestId('undo-btn').click();
    await expect(page.getByTestId('inspected-pitch')).toHaveText(originalPitch);

    await page.getByTestId('redo-btn').click();
    await expect(page.getByTestId('inspected-pitch')).toHaveText(nudgedPitch);

    await page.getByTestId('undo-btn').click();
    await expect(page.getByTestId('inspected-pitch')).toHaveText(originalPitch);

    // Wait for Verovio post-undo re-engrave to settle before clicking directly on Bar 2
    await page.waitForTimeout(300);

    // 3b. Click directly inside Bar 2 on the sheet music -> playhead seeks to Bar 2:1.0,
    //     then use Transport "Jump to Bar #" input (Enter) to jump straight to Bar 4!
    const bar2El = page1.locator('g.measure[id="m_02"]');
    await expect(bar2El).toBeVisible();
    await bar2El.scrollIntoViewIfNeeded();
    const bar2Box = await bar2El.boundingBox();
    expect(bar2Box).toBeTruthy();
    // Click inside empty upper area of Bar 2 (clear of noteheads)
    await page.mouse.click(bar2Box!.x + bar2Box!.width * 0.25, bar2Box!.y + 12);
    await expect(page.getByTestId('transport-bar-beat')).toContainText('Bar 2:');
    await expect(page.getByTestId('transport-timecode')).not.toHaveText('00:00.0');

    // Quick "Jump to Bar #" input in TransportBar
    await page.getByTestId('transport-bar-beat').click();
    const jumpInput = page.getByTestId('jump-to-bar-input');
    await expect(jumpInput).toBeVisible();
    await jumpInput.fill('4');
    await jumpInput.press('Enter');
    await expect(page.getByTestId('transport-bar-beat')).toContainText('Bar 4:');

    // 4. Guided Confidence Audit (jump to low-confidence note) & Tri-linked View toggles
    await page.getByTestId('audit-uncertain-button').click();
    const auditedId = await page.getByTestId('inspected-note-id').innerText();
    expect(auditedId).not.toBe('n_0006');

    await page.getByTestId('toggle-spectrogram-btn').click();
    await page.getByTestId('toggle-beatwarp-btn').click();
    await page.getByTestId('ab-flip-btn').click();
    await page.getByTestId('toggle-beatwarp-btn').click();

    // 5. Non-destructive Musicality Inspector
    await page.getByTestId('inspector-tab-musicality').click();
    await expect(page.getByTestId('musicality-inspector-panel')).toBeVisible();
    await page.getByTestId('requantize-unlocked-btn').click();
    await expect(page.getByTestId('export-toast')).toContainText('Re-quantized');

    // 6. Switch SMuFL fonts (Leland -> Bravura -> Petaluma -> Leland) & Paper (Letter -> A4 -> Letter)
    const beforeBravuraSvg = await page1Svg.innerHTML();
    await page.getByTestId('smufl-font-select').selectOption('Bravura');
    await expect
      .poll(async () => (await page1Svg.innerHTML()) !== beforeBravuraSvg, { timeout: 10_000 })
      .toBe(true);
    await page.getByTestId('smufl-font-select').selectOption('Petaluma');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();
    await page.getByTestId('smufl-font-select').selectOption('Leland');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();

    await page.getByTestId('paper-size-select').selectOption('a4');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();
    await page.getByTestId('paper-size-select').selectOption('letter');
    await expect(page1.locator('g.note[id="n_0001"]')).toBeVisible();

    // 7. Export Single-Engine Vector PDF & validate downloaded PDF binary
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

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('verifies Export Hub, Copilot/Tailscale Settings modal, Engrave & Print inline edit, Studio calibration, and Library', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('/api/projects') && !text.includes('status of 500')) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto('/');
    await expect(page.getByTestId('score-page-1')).toBeVisible();

    // 1. Export & Import Hub modal
    await page.getByTestId('open-export-hub-btn').click();
    await expect(page.getByTestId('export-hub-modal')).toBeVisible();
    const meiDownloadPromise = page.waitForEvent('download');
    await page.getByTestId('export-mei-btn').click();
    const meiDl = await meiDownloadPromise;
    expect(meiDl.suggestedFilename()).toBe('nocturne-in-c-minor.mei');
    await page.getByRole('button', { name: 'Close Export Hub' }).click();
    await expect(page.getByTestId('export-hub-modal')).toBeHidden();

    // 2. Settings Modal: verify Copilot OFF by default -> configure Local LLM Server (localhost) & Tailscale preset -> test connection -> polish & accept diff
    await page.getByTestId('open-settings-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
    await expect(page.getByTestId('copilot-status-badge')).toContainText('Off by Default');

    await page.getByTestId('copilot-preset-local-llm').click();
    await expect(page.getByTestId('copilot-endpoint-input')).toHaveValue('http://127.0.0.1:11434');
    await page.getByTestId('copilot-test-conn-btn').click();
    await expect(page.getByTestId('copilot-test-result')).toBeVisible();
    await page.getByTestId('settings-save-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeHidden();

    await page.getByTestId('inspector-tab-copilot').click();
    await expect(page.getByTestId('copilot-inspector-panel')).toBeVisible();
    await expect(page.getByTestId('copilot-range-controls')).toBeVisible();
    await page.getByTestId('copilot-start-measure-input').fill('2');
    await page.getByTestId('copilot-end-measure-input').fill('8');
    await expect(page.getByTestId('copilot-range-reset-btn')).toBeVisible();
    await page.getByTestId('copilot-range-reset-btn').click();
    await expect(page.getByTestId('copilot-start-measure-input')).toHaveValue('');

    await page.getByTestId('copilot-polish-btn').click();
    await expect(page.getByTestId('copilot-accept-all-btn')).toBeVisible();
    await page.getByTestId('copilot-accept-all-btn').click();
    await expect(page.getByTestId('copilot-suggestion-accepted')).toHaveCount(2);
    await expect(page.getByTestId('copilot-clear-all-btn')).toBeVisible();
    await page.getByTestId('copilot-clear-all-btn').click();
    await expect(page.getByTestId('copilot-suggestion-accepted')).toHaveCount(0);

    // 3. Engrave & Print mode: inline metadata editing & Fit-to-N-Pages
    await page.getByTestId('mode-tab-engrave').click();
    await expect(page.getByTestId('engraving-inspector-panel')).toBeVisible();
    await expect(page.getByTestId('inline-metadata-bar')).toBeVisible();
    await page.getByTestId('inline-edit-title-btn').click();
    await page.getByTestId('inline-metadata-input').fill('Nocturne in C Minor (Concert Ed.)');
    await page.getByTestId('inline-metadata-save').click();
    await expect(page.getByTestId('metadata-title')).toHaveValue(
      'Nocturne in C Minor (Concert Ed.)',
    );

    const engraveShot = process.env.RUBATO_ENGRAVE_SCREENSHOT_PATH;
    if (engraveShot) {
      await page.screenshot({ path: engraveShot, fullPage: false });
    }

    // 3b. Wave 18 Print Score Dialog via Ctrl+P (Destination, Pages, Copies, Duplex, Save as PDF)
    await page.keyboard.press('Control+p');
    await expect(page.getByTestId('print-score-modal')).toBeVisible();
    await expect(page.getByTestId('print-destination-select')).toContainText('Save as Vector PDF');
    await page.getByTestId('print-pages-custom-btn').click();
    await expect(page.getByTestId('print-page-range-input')).toBeVisible();
    await expect(page.getByTestId('print-copies-input')).toBeVisible();
    await expect(page.getByTestId('print-duplex-select')).toBeVisible();
    await expect(page.getByTestId('print-save-pdf-btn')).toBeVisible();
    await expect(page.getByTestId('print-submit-btn')).toBeVisible();
    await page.getByTestId('print-modal-close-btn').click();
    await expect(page.getByTestId('print-score-modal')).toBeHidden();

    // 4. Studio mode: mic selector + room calibration
    await page.getByTestId('mode-tab-studio').click();
    await expect(page.getByTestId('studio-record-view')).toBeVisible();
    await expect(page.getByTestId('mic-device-select')).toBeVisible();
    await page.getByTestId('calibrate-room-button').click();
    await expect(page.getByTestId('export-toast')).toContainText('calibration complete');

    // 5. Library mode: search + create new score + quick-edit title/composer from Top Bar & Library
    await page.getByTestId('mode-tab-library').click();
    await expect(page.getByTestId('library-view')).toBeVisible();
    await page.getByTestId('library-search-input').fill('Nocturne');
    await page.getByTestId('library-new-project-btn').click();
    await page.getByTestId('new-project-title-input').fill('Evening Etude');
    await page.getByTestId('create-project-submit').click();
    await expect(page.getByTestId('score-page-1')).toBeVisible();

    // 5b. Top Bar quick-edit Song Title & Composer popover
    await page.getByTestId('edit-song-info-btn').click();
    await expect(page.getByTestId('edit-song-info-popover')).toBeVisible();
    await page.getByTestId('edit-song-title-input').fill('Evening Etude Revised');
    await page.getByTestId('edit-song-composer-input').fill('F. Chopin');
    await page.getByTestId('edit-song-info-save-btn').click();
    await expect(page.getByTestId('edit-song-info-popover')).toBeHidden();
    await expect(page.getByTestId('project-selector')).toContainText('Evening Etude Revised');

    // 5c. Library card inline Title & Composer edit
    await page.getByTestId('mode-tab-library').click();
    await expect(page.getByTestId('library-view')).toBeVisible();
    await page.getByTestId('library-search-input').fill('Evening Etude Revised');
    const firstEditBtn = page.locator('[data-testid^="library-edit-"]').first();
    await expect(firstEditBtn).toBeVisible();
    await firstEditBtn.click();
    const inlineTitleInput = page.locator('[data-testid^="library-edit-title-"]').first();
    await expect(inlineTitleInput).toBeVisible();
    await inlineTitleInput.fill('Evening Etude Final');
    await page.locator('[data-testid^="library-edit-save-"]').first().click();
    await page.getByTestId('library-search-input').fill('Evening Etude Final');
    await expect(page.getByTestId('library-view')).toContainText('Evening Etude Final');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
