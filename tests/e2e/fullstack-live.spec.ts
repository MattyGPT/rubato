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

test.describe.serial('Rubato Full-Stack Live E2E (FastAPI + Transkun V2 + Vite + Chromium)', () => {
  test.setTimeout(90_000);

  let tmpDataDir = '';
  let authToken = '';
  let apiPort = 0;
  let uiPort = 0;
  let backendProc: ChildProcess | null = null;
  let viteProc: ChildProcess | null = null;
  const backendLogs: string[] = [];

  test.beforeAll(async () => {
    ensureAudioFixtureExists();
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubato-live-e2e-'));
    authToken = `rubato_e2e_${crypto.randomBytes(12).toString('hex')}`;
    apiPort = await getFreePort();
    uiPort = await getFreePort();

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
  });

  test.afterEach(async ({ page }, testInfo) => {
    if (testInfo.status !== 'passed') {
      const hudLoc = page.getByTestId('live-hud-status');
      const hudText = (await hudLoc.count()) > 0 ? await hudLoc.innerText() : '<none>';
      const errLoc = page.getByTestId('studio-error-banner');
      const errBanner = (await errLoc.count()) > 0 ? await errLoc.innerText() : '<none>';
      const devLoc = page.getByTestId('mic-device-select');
      const devVal = (await devLoc.count()) > 0 ? await devLoc.inputValue() : '<none>';
      let recStatus = '<fetch-err>';
      try {
        const r = await fetch(`http://127.0.0.1:${apiPort}/api/audio/recorder/status`, {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        recStatus = await r.text();
      } catch {
        // ignore
      }
      console.error(
        `[E2E Failure Diagnostics] hud="${hudText}" devVal="${devVal}" errBanner="${errBanner}"\n` +
          `[Recorder Status]: ${recStatus}\n` +
          `[Backend Logs tail]:\n${backendLogs.slice(-30).join('')}`,
      );
    }
  });

  test.afterAll(async () => {
    await stopChild(viteProc);
    await stopChild(backendProc);
    if (tmpDataDir) {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });

  test('runs live mic monitor -> WS telemetry -> record -> stop -> auto-transcribe -> FLAC & peaks streaming -> Verovio SVG', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const locUrl = msg.location().url || '';
        const t = msg.text();
        // Ignore expected 404 on seeded metadata-only Nocturne take_01 FLAC before first real capture
        if (
          !locUrl.includes('/audio/take_01') &&
          !locUrl.includes('/peaks/take_01') &&
          !t.includes('/audio/take_01') &&
          !t.includes('/peaks/take_01')
        ) {
          consoleErrors.push(`${t} (${locUrl})`);
        }
      }
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`http://127.0.0.1:${uiPort}/`);
    await expect(page.getByTestId('save-project-btn')).toBeVisible({ timeout: 15_000 });

    // 1. Open Studio Mode & verify real AMT engine status (Transkun V2 Ready)
    await page.getByTestId('mode-tab-studio').click();
    await expect(page.getByTestId('studio-record-view')).toBeVisible();
    await expect(page.getByTestId('amt-engine-status-badge')).toHaveText('Ready', {
      timeout: 10_000,
    });
    const providerSelectText = await page.getByTestId('studio-amt-select').innerText();
    expect(providerSelectText).toContain('Transkun V2');

    // 2. Wait for backend audio device enumeration, then select Virtual Test Piano for deterministic ~30fps telemetry
    const deviceSelect = page.getByTestId('mic-device-select');
    await expect(deviceSelect).toHaveAttribute('data-devices-loaded', 'true', {
      timeout: 10_000,
    });
    const virtualValue = await deviceSelect.evaluate((el) => {
      const sel = el as HTMLSelectElement;
      const opt = Array.from(sel.options).find((o) => o.text.toLowerCase().includes('virtual'));
      return opt?.value ?? null;
    });
    expect(virtualValue).not.toBeNull();
    await deviceSelect.selectOption(virtualValue!);

    // Wait for real WebSocket telemetry frames to stream into the Live Studio HUD
    await expect(page.getByTestId('live-hud-status')).toContainText('LIVE INPUT MONITOR', {
      timeout: 12_000,
    });
    await expect
      .poll(
        async () => {
          const text = await page.getByTestId('live-hud-status').innerText();
          const m = text.match(/(\d+)\s+frames/);
          return m ? Number(m[1]) : 0;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(24);

    // Capture full-window 1440x900 Studio Live Mic screenshot
    const studioShot = process.env.RUBATO_STUDIO_SCREENSHOT_PATH;
    if (studioShot) {
      await page.screenshot({ path: studioShot, fullPage: false });
    }

    // 2b. Verify Pianist Countdown button (Off -> 3s -> Start -> Cancel -> Off)
    const countdownBtn = page.getByTestId('studio-countdown-btn');
    await expect(countdownBtn).toContainText('Countdown: Off');
    await countdownBtn.click();
    await expect(countdownBtn).toContainText('Countdown: 3s');
    await page.getByTestId('studio-record-button').click();
    await expect(page.getByTestId('visual-countdown-banner')).toBeVisible();
    await page.getByTestId('studio-countdown-cancel-btn').click();
    await expect(page.getByTestId('visual-countdown-banner')).toBeHidden();
    // Cycle back to Off for immediate live recording capture below
    await countdownBtn.click(); // 5s
    await countdownBtn.click(); // 10s
    await countdownBtn.click(); // Off
    await expect(countdownBtn).toContainText('Countdown: Off');

    // 3. Record live simulated piano for ~1.5s -> Stop -> Auto-Transcribe & Engrave (real Transkun V2!)
    await expect(page.getByTestId('auto-transcribe-toggle')).toBeChecked();
    await page.getByTestId('studio-record-button').click();
    await expect(page.getByTestId('live-hud-status')).toContainText('RECORDING', {
      timeout: 8_000,
    });

    await page.waitForTimeout(1500);
    await page.getByTestId('studio-record-button').click();

    // Auto-Transcribe transitions directly to Score & Edit with newly engraved Verovio SVG
    await expect(page.getByTestId('score-page-1')).toBeVisible({ timeout: 45_000 });
    await expect(page.getByTestId('export-toast')).toContainText('Transcribed & engraved', {
      timeout: 45_000,
    });

    const page1 = page.getByTestId('score-page-1');
    await expect
      .poll(async () => await page1.locator('g.note[id]').count(), { timeout: 15_000 })
      .toBeGreaterThan(0);

    // 3b. Verify Transport Play/Pause/Stop & Spacebar under React 19 <StrictMode> on transcribed score
    const playBtn = page.getByTestId('transport-play-btn');
    const stopBtn = page.getByTestId('transport-stop-btn');
    const timecodeEl = page.getByTestId('transport-timecode');
    await expect(playBtn).toHaveAttribute('data-playing', 'false');

    await playBtn.click();
    await expect(playBtn).toHaveAttribute('data-playing', 'true');
    await page.waitForTimeout(650);

    const timecodeStr = (await timecodeEl.innerText()).trim();
    const tcMatch = timecodeStr.match(/^(\d+):(\d+)\.(\d+)$/);
    expect(tcMatch).not.toBeNull();
    const elapsedSec =
      Number(tcMatch![1]) * 60 + Number(tcMatch![2]) + Number(tcMatch![3]) / 10;
    expect(elapsedSec).toBeGreaterThan(0.3);

    await stopBtn.click();
    await expect(playBtn).toHaveAttribute('data-playing', 'false');
    await expect(timecodeEl).toHaveText('00:00.0');

    // Verify Space shortcut toggles playback cleanly as well
    await page.keyboard.press('Space');
    await expect(playBtn).toHaveAttribute('data-playing', 'true');
    await page.keyboard.press('Space');
    await expect(playBtn).toHaveAttribute('data-playing', 'false');
    await stopBtn.click();
    await expect(timecodeEl).toHaveText('00:00.0');

    // 4. Verify real FLAC audio streaming & RBPK peaks endpoints on the newly attached Layer 0 take
    const projRes = await fetch(`http://127.0.0.1:${apiPort}/api/projects/nocturne-c-minor-sample`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    expect(projRes.ok).toBe(true);
    const projJson = (await projRes.json()) as {
      audioMeta: { activeTakeId: string };
    };
    const capturedTakeId = projJson.audioMeta.activeTakeId;
    expect(capturedTakeId).toBeTruthy();
    expect(capturedTakeId).not.toBe('take_01');

    const audioRes = await fetch(
      `http://127.0.0.1:${apiPort}/api/projects/nocturne-c-minor-sample/audio/${encodeURIComponent(capturedTakeId)}?token=${encodeURIComponent(authToken)}`,
    );
    expect(audioRes.status).toBe(200);
    expect(audioRes.headers.get('content-type')).toContain('audio/flac');
    const flacBytes = await audioRes.arrayBuffer();
    expect(flacBytes.byteLength).toBeGreaterThan(2000);

    const peaksRes = await fetch(
      `http://127.0.0.1:${apiPort}/api/projects/nocturne-c-minor-sample/peaks/${encodeURIComponent(capturedTakeId)}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    expect(peaksRes.status).toBe(200);
    const peaksJson = (await peaksRes.json()) as { binCount: number; maxs: number[] };
    expect(peaksJson.binCount).toBeGreaterThan(0);
    expect(peaksJson.maxs.length).toBe(peaksJson.binCount);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('runs live audio import -> Transkun V2 transcribe & engrave -> requantize -> edit/save/reload persistence -> MusicXML/MIDI/PDF exports', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const locUrl = msg.location().url || '';
        const t = msg.text();
        if (
          !locUrl.includes('/audio/take_01') &&
          !locUrl.includes('/peaks/take_01') &&
          !t.includes('/audio/take_01') &&
          !t.includes('/peaks/take_01')
        ) {
          consoleErrors.push(`${t} (${locUrl})`);
        }
      }
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`http://127.0.0.1:${uiPort}/`);
    await expect(page.getByTestId('save-project-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('score-page-1')).toBeVisible();

    // 1. Go to Studio -> import detuned A4=432 Hz + reverb piano recording -> Transcribe & Engrave
    await page.getByTestId('mode-tab-studio').click();
    await expect(page.getByTestId('studio-record-view')).toBeVisible();

    await page.getByTestId('audio-file-input').setInputFiles(audioFixturePath);
    await expect(page.getByTestId('export-toast')).toContainText('Imported c_major_a432_reverb.flac', {
      timeout: 20_000,
    });

    await page.getByTestId('transcribe-engrave-button').click();

    await expect(page.getByTestId('score-page-1')).toBeVisible({ timeout: 45_000 });
    await expect(page.getByTestId('export-toast')).toContainText('Transcribed & engraved', {
      timeout: 45_000,
    });

    const page1 = page.getByTestId('score-page-1');
    await expect
      .poll(async () => await page1.locator('g.note[id]').count(), { timeout: 15_000 })
      .toBeGreaterThan(0);

    // Confirm real Transkun V2 + A4 432 Hz detection surfaced in toolbar
    const toolbarText = await page.getByTestId('canvas-toolbar').innerText();
    expect(toolbarText).toMatch(/A4 43[0-4]\.\d Hz/);

    // 1b. Change Key Signature (G Major) & Time Signature (3/4 preset + custom odd 11/16) right from Canvas Toolbar
    await page.getByTestId('toolbar-key-btn').click();
    await expect(page.getByTestId('toolbar-key-popover')).toBeVisible();
    await page.getByTestId('toolbar-key-select').selectOption('1:major');
    await expect(page.getByTestId('export-toast')).toContainText('Key signature: G Major', {
      timeout: 15_000,
    });
    await expect
      .poll(async () => await page1.locator('g.keySig').count(), { timeout: 10_000 })
      .toBeGreaterThan(0);

    // Preset 3/4 via Time Signature popover
    await page.getByTestId('toolbar-meter-select').click();
    await expect(page.getByTestId('toolbar-meter-popover')).toBeVisible();
    await page.getByTestId('toolbar-meter-preset-3-4').click();
    await expect(page.getByTestId('toolbar-meter-select')).toContainText('3/4');
    await expect(page.getByTestId('export-toast')).toContainText('Time signature: 3/4', {
      timeout: 15_000,
    });

    // Custom odd meter 11/16 via independent top/bottom controls
    await page.getByTestId('toolbar-meter-select').click();
    await expect(page.getByTestId('toolbar-meter-popover')).toBeVisible();
    await page.getByTestId('toolbar-meter-num-input').fill('11');
    await page.getByTestId('toolbar-meter-den-select').selectOption('16');
    await page.getByTestId('toolbar-meter-apply-btn').click();
    await expect(page.getByTestId('toolbar-meter-select')).toContainText('11/16');
    await expect(page.getByTestId('export-toast')).toContainText('Time signature: 11/16', {
      timeout: 15_000,
    });
    await expect
      .poll(async () => await page1.locator('g.meterSig').count(), { timeout: 10_000 })
      .toBeGreaterThan(0);
    await expect
      .poll(async () => await page1.locator('g.note[id]').count(), { timeout: 10_000 })
      .toBeGreaterThan(0);

    // 1c. Mid-song Key Change (Bar 2 -> D Major) & Custom Odd Meter Change (Bar 2 -> 7/8) via Canvas Toolbar "From Bar" scope
    await page.getByTestId('toolbar-key-btn').click();
    await page.getByTestId('toolbar-key-scope-bar').click();
    await page.getByTestId('toolbar-key-bar-input').fill('2');
    await page.getByTestId('toolbar-key-select').selectOption('2:major');
    await expect(page.getByTestId('export-toast')).toContainText('Key change at Bar 2: D Major', {
      timeout: 10_000,
    });

    await page.getByTestId('toolbar-meter-select').click();
    await page.getByTestId('toolbar-meter-scope-bar').click();
    await page.getByTestId('toolbar-meter-bar-input').fill('2');
    await page.getByTestId('toolbar-meter-num-input').fill('7');
    await page.getByTestId('toolbar-meter-den-select').selectOption('8');
    await page.getByTestId('toolbar-meter-apply-btn').click();
    await expect(page.getByTestId('export-toast')).toContainText('Time signature at Bar 2: 7/8', {
      timeout: 10_000,
    });
    // Mid-song changes render additional keySig & meterSig elements in Verovio SVG
    await expect
      .poll(async () => await page1.locator('g.meterSig').count(), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(4);

    // 1c-ii. Verify interactive Tempo Popover (BPM update -> toolbar pill -> Undo restores cleanly)
    const tempoBtn = page.getByTestId('toolbar-tempo-select');
    const tempoBeforeText = await tempoBtn.innerText();
    await tempoBtn.click();
    await expect(page.getByTestId('toolbar-tempo-popover')).toBeVisible();
    await page.getByTestId('toolbar-tempo-bpm-input').fill('116');
    await page.getByTestId('toolbar-tempo-marking-allegro').click();
    await page.getByTestId('toolbar-tempo-bpm-input').fill('116');
    await page.getByTestId('toolbar-tempo-apply-btn').click();
    await expect(tempoBtn).toContainText('♩ = 116');
    await page.getByTestId('undo-btn').click();
    await expect(tempoBtn).toHaveText(tempoBeforeText);

    // 1d. Verify Synth Volume boost slider, Follow-Playhead toggle, Preserve Played Pitches toggle, Local LLM Server & Model Weights panel
    await expect(page.getByTestId('synth-volume-slider')).toBeVisible();
    const followBtn = page.getByTestId('follow-playhead-btn');
    await expect(followBtn).toHaveAttribute('data-active', 'true');
    await followBtn.click();
    await expect(followBtn).toHaveAttribute('data-active', 'false');
    await followBtn.click();
    await expect(followBtn).toHaveAttribute('data-active', 'true');

    // Verify '?' opens Keyboard Shortcuts Cheat Sheet Modal and Escape closes it
    await page.keyboard.press('?');
    await expect(page.getByTestId('shortcuts-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('shortcuts-modal')).toBeHidden();

    // Verify Named Version Snapshots modal (create -> listed -> delete -> close)
    await page.getByTestId('open-snapshots-btn').click();
    await expect(page.getByTestId('snapshots-modal')).toBeVisible();
    await page.getByTestId('snapshot-label-input').fill('Wave 8 Checkpoint');
    await page.getByTestId('create-snapshot-btn').click();
    await expect(page.getByTestId('snapshot-item').first()).toContainText('Wave 8 Checkpoint', {
      timeout: 10_000,
    });
    await page.getByTestId('delete-snapshot-btn').first().click();
    await page.getByRole('button', { name: 'Close Snapshots' }).click();
    await expect(page.getByTestId('snapshots-modal')).toBeHidden();

    await page.getByTestId('inspector-tab-copilot').click();
    await expect(page.getByTestId('copilot-preserve-pitches-toggle')).toBeChecked();
    await expect(page.getByTestId('copilot-configure-btn')).toContainText(
      'Configure & Enable AI Refinement',
    );
    await page.getByTestId('copilot-configure-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
    await expect(page.getByTestId('settings-model-weights-panel')).toBeVisible();
    await page.getByTestId('copilot-preset-local-llm').click();
    await expect(page.getByTestId('copilot-endpoint-input')).toHaveValue('http://127.0.0.1:11434');
    await page.getByTestId('copilot-preset-tailscale-ollama').click();
    await expect(page.getByTestId('copilot-fetch-models-btn')).toBeVisible();
    await page.getByTestId('copilot-preset-gemini').click();
    await expect(page.getByTestId('copilot-api-key-input')).toBeVisible();
    await page.getByTestId('copilot-api-key-input').fill('test-memory-only-key-123');
    await page.getByTestId('settings-save-btn').click();
    await expect(page.getByTestId('export-toast')).toContainText('Studio settings saved', {
      timeout: 10_000,
    });
    // Reset copilot back to disabled so we leave clean offline state
    await page.getByTestId('copilot-configure-btn').click();
    await page.getByTestId('copilot-preset-disabled').click();
    await page.getByTestId('settings-save-btn').click();

    // 1e. Verify Built-In 100% Offline Musical Command Mode ("add a pedal symbol at the beginning") -> Accept -> real Verovio Ped. glyph (#E650)
    await expect(page.getByTestId('copilot-mode-label')).toContainText('Offline Command Mode');
    await page
      .getByTestId('copilot-prompt-input')
      .fill('add a pedal symbol at the beginning');
    await page.getByTestId('copilot-ask-submit-btn').click();
    await expect(page.getByTestId('copilot-accept-btn').first()).toBeVisible();
    await page.getByTestId('copilot-accept-btn').first().click();
    await expect
      .poll(async () => await page1.locator('g.pedal').count(), { timeout: 10_000 })
      .toBeGreaterThan(0);
    await expect
      .poll(
        async () => {
          const html = await page1.innerHTML();
          return html.includes('#E650-');
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    const liveScreenshotPath = process.env.RUBATO_LIVE_SCREENSHOT_PATH;
    if (liveScreenshotPath) {
      await page.screenshot({ path: liveScreenshotPath, fullPage: false });
    }

    // 2. Live backend Layer 2 /requantize + verify Musicality Inspector mirrors Key & custom 11/16 Meter
    await page.getByTestId('inspector-tab-musicality').click();
    await expect(page.getByTestId('musicality-inspector-panel')).toBeVisible();
    await expect(page.getByTestId('inspector-key-select')).toHaveValue('1:major');
    await expect(page.getByTestId('inspector-meter-num-input')).toHaveValue('11');
    await expect(page.getByTestId('inspector-meter-den-select')).toHaveValue('16');
    await page.getByTestId('requantize-unlocked-btn').click();
    await expect(page.getByTestId('export-toast')).toContainText('Re-quantized unlocked measures', {
      timeout: 15_000,
    });

    // 3. Verify Wave 8 Note tab controls (Play-from-Here, Dynamics, Articulations, Slur) + edit/save/reload persistence
    await page.getByTestId('inspector-tab-note').click();
    await expect(page.getByTestId('inspected-note-id')).toBeVisible();
    await expect(page.getByTestId('play-from-note-btn')).toBeVisible();
    await page.getByTestId('note-dynamic-mf-btn').click();
    await page.getByTestId('note-artic-staccato-btn').click();
    await page.getByTestId('note-slur-btn').click();

    const editedNoteId = await page.getByTestId('inspected-note-id').innerText();
    const pitchBeforeEdit = await page.getByTestId('inspected-pitch').innerText();

    await page.getByTestId('edit-pitch-up-btn').click();
    await expect(page.getByTestId('inspected-pitch')).not.toHaveText(pitchBeforeEdit);
    const pitchAfterEdit = await page.getByTestId('inspected-pitch').innerText();

    await page.getByTestId('save-project-btn').click();
    await expect(page.getByTestId('export-toast')).toContainText('Saved project to .pscribe storage', {
      timeout: 10_000,
    });

    await page.reload();
    await expect(page.getByTestId('save-project-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('score-page-1')).toBeVisible();
    await expect(page.getByTestId('inspected-note-id')).toHaveText(editedNoteId);
    await expect(page.getByTestId('inspected-pitch')).toHaveText(pitchAfterEdit);

    // 3b. Verify Insert Measure After & Delete Measure + Undo
    await page.getByTestId('measure-insert-after-btn').click();
    await expect(page.getByTestId('export-toast')).toContainText('Insert bar after Bar', {
      timeout: 10_000,
    });
    await page.getByTestId('measure-delete-btn').click();
    await expect(page.getByTestId('export-toast')).toContainText('Delete Bar', {
      timeout: 10_000,
    });
    await page.getByTestId('undo-btn').click();
    await page.getByTestId('undo-btn').click();

    // 4. Real backend MusicXML 4.0, MIDI Type 1, and client Vector PDF exports
    await page.getByTestId('open-export-hub-btn').click();
    await expect(page.getByTestId('export-hub-modal')).toBeVisible();

    const mxmlDlPromise = page.waitForEvent('download');
    await page.getByTestId('export-musicxml-btn').click();
    const mxmlDl = await mxmlDlPromise;
    const mxmlContent = fs.readFileSync((await mxmlDl.path())!, 'utf-8');
    expect(mxmlContent).toContain('<score-partwise version="4.0">');

    const midiDlPromise = page.waitForEvent('download');
    await page.getByTestId('export-midi-btn').click();
    const midiDl = await midiDlPromise;
    const midiBytes = fs.readFileSync((await midiDl.path())!);
    expect(midiBytes.subarray(0, 4).toString('ascii')).toBe('MThd');

    await page.getByRole('button', { name: 'Close Export Hub' }).click();

    const pdfDlPromise = page.waitForEvent('download');
    await page.getByTestId('export-pdf-button').click();
    const pdfDl = await pdfDlPromise;
    const pdfBytes = fs.readFileSync((await pdfDl.path())!);
    expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfBytes.toString('latin1')).toContain('/MediaBox [0 0 612 792]');

    // 5. Verify Safe Dependency Setup Wizard auto-prompt & Approve-and-Install progress UI when a recommended dependency is missing
    await page.route('**/api/system/dependencies', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          allRecommendedReady: false,
          dependencies: [
            {
              id: 'basic_pitch_onnx',
              name: 'Basic Pitch ONNX',
              category: 'transcription',
              recommended: true,
              installed: false,
              canAutoInstall: true,
              approxSizeMb: 2,
              license: 'Apache-2.0',
              description: 'Lightweight commercial-clean ONNX piano transcription model.',
              statusText: 'Model weights not downloaded',
            },
          ],
        }),
      });
    });
    await page.route('**/api/system/dependencies/install', async (route) => {
      const body = route.request().postDataJSON() as { approve?: boolean; dependencyId?: string };
      expect(body.approve).toBe(true);
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          jobId: 'job_mock_bp',
          dependencyId: body.dependencyId ?? 'basic_pitch_onnx',
          status: 'running',
          progressPct: 45,
          stage: 'Downloading Basic Pitch ONNX…',
          logs: ['Downloading nmp.onnx (45%)'],
        }),
      });
    });
    await page.route('**/api/system/dependencies/jobs/job_mock_bp', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jobId: 'job_mock_bp',
          dependencyId: 'basic_pitch_onnx',
          status: 'succeeded',
          progressPct: 100,
          stage: 'Installed & verified SHA-256',
          logs: ['Downloading nmp.onnx (100%)', 'SHA-256 verified OK'],
        }),
      });
    });

    await page.reload();
    await expect(page.getByTestId('setup-wizard-modal')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('dep-install-basic_pitch_onnx-btn').click();
    await expect(page.getByTestId('dep-install-progress')).toContainText('100%', {
      timeout: 10_000,
    });
    await page.getByTestId('setup-close-btn').click();
    await expect(page.getByTestId('setup-wizard-modal')).toBeHidden();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
