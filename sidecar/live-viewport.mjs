import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const helper = fileURLToPath(new URL('../scripts/hide-workspace-window.ps1', import.meta.url));

export class LiveViewport {
  async fit(workspace, viewport, measure) {
    const { hwnd, windowMarker, processId, processStartTimeUtc, visible } = workspace;
    const identity = [hwnd, windowMarker, processId, processStartTimeUtc].join('/');
    if (!viewport || visible || !processId || !processStartTimeUtc) return this.restore();
    const { width, height } = viewport;
    if (!Number.isInteger(width) || !Number.isInteger(height) ||
        width < 320 || width > 1024 || height < 240 || height > 1600) throw new Error('Invalid viewport');
    if (this.worker && identity !== this.identity) await this.restore();
    const key = width + ' ' + height;
    if (this.worker && key === this.size) return;
    const [innerWidth, innerHeight, ratio] = await measure();
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 10 || ![innerWidth, innerHeight].every(n => Number.isInteger(n) && n > 0 && n < 100000)) {
      throw new Error('Invalid window metrics');
    }
    if (!this.worker) {
      const worker = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helper,
        '-TargetHwnd', String(hwnd), '-WindowMarker', String(windowMarker),
        '-LiveViewport', '-ExpectedProcessId', String(processId), '-ExpectedStart', processStartTimeUtc,
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      this.identity = identity;
      this.worker = worker;
      worker.stdin.on('error', () => {});
      this.closed = new Promise(resolve => {
        worker.once('error', () => resolve(false));
        worker.once('close', code => {
          if (this.worker === worker) this.worker = null;
          resolve(code === 0);
        });
      });
    }
    const worker = this.worker;
    const resize = async (w, h, currentWidth, currentHeight) => {
      const reply = once(worker.stdout, 'data', { signal: AbortSignal.timeout(7000) });
      worker.stdin.write([w, h, currentWidth, currentHeight, Math.round(ratio * 1000)].join(' ') + '\n');
      const result = await Promise.race([reply, this.closed]);
      if (!Array.isArray(result) || String(result[0]).trim() !== 'sized') throw new Error('Viewport sizing failed');
      await new Promise(resolve => setTimeout(resolve, 180));
    };
    await resize(width, height, innerWidth, innerHeight);
    // Edge enforces a minimum window width. Fit its actual CSS viewport to the panel.
    const [actualWidth, actualHeight] = await measure();
    const fittedHeight = Math.min(2600, Math.round(actualWidth * height / width));
    if (Math.abs(fittedHeight - actualHeight) > 3) {
      await resize(actualWidth, fittedHeight, actualWidth, actualHeight);
    }
    this.size = key;
  }

  async restore() {
    if (!this.worker) return;
    this.worker.stdin.end();
    if (!await this.closed) throw new Error('Viewport restoration failed');
    this.size = null;
  }
}
