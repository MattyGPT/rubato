import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const repoRoot = path.resolve(__dirname, '../..');
const backendDir = path.join(repoRoot, 'backend');
const frontendDir = path.join(repoRoot, 'frontend');
const audioFixturePath = path.join(repoRoot, 'tests/fixtures/audio/c_major_a432_reverb.flac');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error('Could not determine free port')));
      }
    });
  });
}

async function waitForHttpOk(url: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

function ensureAudioFixtureExists(): void {
  if (fs.existsSync(audioFixturePath)) return;
  const pythonBin = path.join(backendDir, '.venv/bin/python');
  const res = spawnSync(
    pythonBin,
    [
      '-c',
      'from pathlib import Path; from tests.fixtures.audio.synth import generate_default_fixtures; generate_default_fixtures(Path("tests/fixtures/audio"))',
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, PYTHONPATH: `${repoRoot}:${backendDir}` },
      encoding: 'utf-8',
    },
  );
  if (res.status !== 0 || !fs.existsSync(audioFixturePath)) {
    throw new Error(`Failed to generate audio fixture: ${res.stderr || res.stdout}`);
  }
}

function stopChild(child: ChildProcess | null): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

test.describe('Rubato Full-Stack Live E2E (FastAPI + Vite + Chromium)', () => {
  test.setTimeout(90_000);

  test('runs live audio import -> transcribe & engrave -> requantize -> edit/save/reload persistence -> MusicXML/MIDI/PDF exports', async ({
    page,
  }) => {
    ensureAudioFixtureExists();

    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubato-live-e2e-'));
    const authToken = `rubato_e2e_${crypto.randomBytes(12).toString('hex')}`;
    const apiPort = await getFreePort();
    const uiPort = await getFreePort();

    let backendProc: ChildProcess | null = null;
    let viteProc: ChildProcess | null = null;
    const backendLogs: string[] = [];

    try {
      // 1. Launch REAL Python 3.12 FastAPI backend with ephemeral port, data dir & bearer token
      const uvicornBin = path.join(backendDir, '.venv/bin/uvicorn');
      backendProc = spawn(
        uvicornBin,
        ['rubato.api.app:app', '--host', '127.0.0.1', '--port', String(apiPort)],
        {
          cwd: backendDir,
          env: {
            ...process.env,
            RUBATO_DATA_DIR: tmpDataDir,
            RUBATO_AUTH_TOKEN: authToken,
            RUBATO_AUTH_ENABLED: 'true',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      backendProc.stdout?.on('data', (d) => backendLogs.push(String(d)));
      backendProc.stderr?.on('data', (d) => backendLogs.push(String(d)));

      await waitForHttpOk(`http://127.0.0.1:${apiPort}/api/health`);

      // 2. Launch REAL Vite dev server proxying /api and /ws to live FastAPI backend
      const viteBin = path.join(frontendDir, 'node_modules/.bin/vite');
      viteProc = spawn(
        viteBin,
        ['--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'],
        {
          cwd: frontendDir,
          env: {
            ...process.env,
            VITE_API_TARGET: `http://127.0.0.1:${apiPort}`,
            VITE_RUBATO_TOKEN: authToken,
            RUBATO_UI_PORT: String(uiPort),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      await waitForHttpOk(`http://127.0.0.1:${uiPort}/`);

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      // 3. Open live full-stack Rubato app & verify seeded Nocturne loaded from real FastAPI backend
      await page.goto(`http://127.0.0.1:${uiPort}/`);
      await expect(page.getByTestId('save-project-btn')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('score-page-1')).toBeVisible();
      await expect(page.getByTestId('project-selector')).toHaveValue('nocturne-c-minor-sample');

      // 4. Go to Studio -> import detuned A4=432 Hz + reverb piano recording -> click Transcribe & Engrave
      await page.getByTestId('mode-tab-studio').click();
      await expect(page.getByTestId('studio-record-view')).toBeVisible();

      await page.getByTestId('audio-file-input').setInputFiles(audioFixturePath);
      await expect(page.getByTestId('export-toast')).toContainText('Imported c_major_a432_reverb.flac', {
        timeout: 20_000,
      });

      await page.getByTestId('transcribe-engrave-button').click();

      // Should transition to Score & Edit displaying freshly transcribed & engraved Verovio SVG
      await expect(page.getByTestId('score-page-1')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('export-toast')).toContainText('Transcribed & engraved');

      const page1 = page.getByTestId('score-page-1');
      await expect
        .poll(async () => await page1.locator('g.note[id]').count(), { timeout: 15_000 })
        .toBeGreaterThan(0);

      // Verify detected detuned A4 ~432 Hz is surfaced in the live Canvas Toolbar & Inspector
      const toolbarText = await page.getByTestId('canvas-toolbar').innerText();
      expect(toolbarText).toMatch(/A4 43[0-4]\.\d Hz/);

      // Capture full-window 1440x900 live full-stack screenshot
      const liveScreenshotPath = process.env.RUBATO_LIVE_SCREENSHOT_PATH;
      if (liveScreenshotPath) {
        await page.screenshot({ path: liveScreenshotPath, fullPage: false });
      }

      // 5. Trigger live backend Layer 2 /requantize via Musicality Inspector
      await page.getByTestId('inspector-tab-musicality').click();
      await expect(page.getByTestId('musicality-inspector-panel')).toBeVisible();
      await page.getByTestId('requantize-unlocked-btn').click();
      await expect(page.getByTestId('export-toast')).toContainText('Re-quantized unlocked measures', {
        timeout: 15_000,
      });

      // 6. Edit a note -> persist to backend .pscribe storage -> reload browser -> confirm edit survived!
      await page.getByTestId('inspector-tab-note').click();
      await expect(page.getByTestId('inspected-note-id')).toBeVisible();

      const editedNoteId = await page.getByTestId('inspected-note-id').innerText();
      const pitchBeforeEdit = await page.getByTestId('inspected-pitch').innerText();

      await page.getByTestId('edit-pitch-up-btn').click();
      await expect(page.getByTestId('inspected-pitch')).not.toHaveText(pitchBeforeEdit);
      const pitchAfterEdit = await page.getByTestId('inspected-pitch').innerText();

      await page.getByTestId('save-project-btn').click();
      await expect(page.getByTestId('export-toast')).toContainText('Saved project to .pscribe storage', {
        timeout: 10_000,
      });

      // Full browser reload -> must reload persisted ScoreDocument from FastAPI .pscribe storage
      await page.reload();
      await expect(page.getByTestId('save-project-btn')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('score-page-1')).toBeVisible();
      await expect(page.getByTestId('inspected-note-id')).toHaveText(editedNoteId);
      await expect(page.getByTestId('inspected-pitch')).toHaveText(pitchAfterEdit);

      // 7. Export Hub: verify REAL backend MusicXML 4.0, REAL backend MIDI Type 1, and Vector PDF
      await page.getByTestId('open-export-hub-btn').click();
      await expect(page.getByTestId('export-hub-modal')).toBeVisible();

      // 7a. MusicXML 4.0
      const mxmlDlPromise = page.waitForEvent('download');
      await page.getByTestId('export-musicxml-btn').click();
      const mxmlDl = await mxmlDlPromise;
      const mxmlContent = fs.readFileSync((await mxmlDl.path())!, 'utf-8');
      expect(mxmlContent).toContain('<score-partwise version="4.0">');

      // 7b. Standard MIDI File Type 1
      const midiDlPromise = page.waitForEvent('download');
      await page.getByTestId('export-midi-btn').click();
      const midiDl = await midiDlPromise;
      const midiBytes = fs.readFileSync((await midiDl.path())!);
      expect(midiBytes.subarray(0, 4).toString('ascii')).toBe('MThd');

      await page.getByRole('button', { name: 'Close Export Hub' }).click();

      // 7c. Single-Engine Vector PDF
      const pdfDlPromise = page.waitForEvent('download');
      await page.getByTestId('export-pdf-button').click();
      const pdfDl = await pdfDlPromise;
      const pdfBytes = fs.readFileSync((await pdfDl.path())!);
      expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(pdfBytes.toString('latin1')).toContain('/MediaBox [0 0 612 792]');

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } catch (err) {
      if (backendLogs.length > 0) {
        console.error('--- Live Backend Logs ---\n' + backendLogs.slice(-30).join(''));
      }
      throw err;
    } finally {
      await stopChild(viteProc);
      await stopChild(backendProc);
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });
});
