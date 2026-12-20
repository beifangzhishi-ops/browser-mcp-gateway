import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LiveViewport } from './live-viewport.mjs';
import path from 'node:path';

const page = readFileSync(new URL('./live.html', import.meta.url));
const script = readFileSync(new URL('./live.js', import.meta.url));
const token = () => randomBytes(32).toString('base64url');
const keys = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'ctrl+a']);

function check(ok, status = 400) {
  if (!ok) throw Object.assign(new Error('Live request rejected'), { status });
}

export function computerInput(input, width, height) {
  function point(p) {
    const valid = n => Number.isFinite(n) && n >= 0 && n <= 1;
    check(valid(p?.x) && valid(p?.y));
    return { x: Math.min(width - 1, Math.floor(p.x * width)), y: Math.min(height - 1, Math.floor(p.y * height)) };
  }
  const { action, text } = input;
  if (action === 'type' || action === 'key') {
    check(action === 'key' ? keys.has(text) : typeof text === 'string' && text.length > 0 && text.length <= 4096);
    return { action, text };
  }
  check(['left_click', 'right_click', 'left_click_drag', 'scroll'].includes(action));
  const args = { action, coordinates: point(input) };
  if (action === 'left_click_drag') args.startCoordinates = point(input.start);
  if (action === 'scroll') {
    check(['up', 'down', 'left', 'right'].includes(input.direction));
    check(Number.isInteger(input.amount) && input.amount >= 1 && input.amount <= 10);
    args.scrollDirection = input.direction;
    args.scrollAmount = input.amount;
  }
  return args;
}

function unpack(result) {
  check(result && !result.isError, 502);
  const data = JSON.parse(result.content[0].text);
  check(data && data.success !== false && !data.isError, 502);
  return data.data?.content ? unpack(data.data) : data;
}

export async function videoSignal(runtime, session, op, offer) {
  const { channel, tabId, windowId } = session;
  const payload = JSON.stringify({ channel, tabId, windowId, op, offer, nonce: token(), expires: Date.now() + 10000 });
  const key = readFileSync(path.join(runtime.config.rootDir, 'extension', 'bmg-video.key'), 'utf8');
  check(/^[0-9a-f]{64}$/.test(key), 503);
  const signature = createHmac('sha256', key).update(payload).digest('base64');
  let stage = 'dispatch';
  try {
    const reply = await runtime.upstreamSession.callTool('bmg_video_signal', { payload, signature });
    stage = reply.result?.isError ? 'bridge' : 'extension';
    const result = unpack(reply.result);
    check(result.success === true, 502);
    return result;
  } catch (error) {
    runtime.diagnostics?.record('live_video_failed', { op, stage });
    throw error;
  }
}

export class LiveView {
  constructor(runtime, now = Date.now) {
    this.runtime = runtime;
    this.now = now;
    this.automations = 0;
    this.viewport = new LiveViewport();
    this.signal = videoSignal;
  }

  async closeSession(session = this.session) {
    if (!session) return;
    if (session === this.session) this.session = null;
    session.lease = 0;
    await this.pending;
    if (session.started) await this.signal(this.runtime, session, 'stop').catch(() => {});
    if (!this.session) await this.restoreViewport();
  }

  async restoreViewport() {
    clearTimeout(this.restoreTimer);
    if (!this.restoring) {
      this.restoring = this.viewport.restore().finally(() => { this.restoring = null; });
    }
    return this.restoring;
  }

  issue() {
    this.ticket = token();
    this.deadline = this.now() + 60000;
    return this.ticket;
  }

  get controlling() {
    return this.session?.lease > this.now() && this.session.expires > this.now();
  }

  async automate(response, operation) {
    if (this.controlling || this.inputPending) {
      response.writeHead(409, { 'Content-Type': 'application/json' });
      response.end('{"error":"manual_control_active"}');
      return;
    }
    this.automations++;
    try {
      await this.pending;
      await this.restoreViewport();
      return await operation();
    } finally {
      this.automations--;
    }
  }

  async operate(body, bearer) {
    const now = this.now();
    if (body.op === 'connect') {
      check(this.ticket && bearer === this.ticket && now < this.deadline, 403);
      check(!this.pending && !this.controlling && !this.restoring, 409);
      this.ticket = null;
      if (this.session) await this.closeSession();
      const { tabId, windowId } = this.runtime.workspace;
      this.session = { id: token(), tabId, windowId, channel: token(), expires: now + 1800000, lease: 0 };
      return { id: this.session.id };
    }
    const session = this.session;
    check(session && bearer === session.id && now < session.expires, 403);
    if (body.op === 'release' || body.op === 'close') {
      session.lease = 0;
      session.frame = null;
      if (body.op === 'close') await this.closeSession(session);
      return {};
    }
    check(!this.automations && !this.pending && !this.restoring, 409);
    check(['start', 'take', 'sync', 'input'].includes(body.op));
    if (body.op === 'start') {
      check(!session.started && typeof body.offer === 'string' && body.offer.startsWith('v=0') && body.offer.length < 65536);
    } else check(session.started, 412);
    if (body.op === 'take' || this.controlling) session.lease = now + 15000;
    this.inputPending = body.op === 'input';
    clearTimeout(this.restoreTimer);
    const work = this.dispatch(body, session);
    this.pending = work.catch(() => {});
    try {
      return await work;
    } catch (error) {
      session.lease = 0;
      session.frame = null;
      await this.restoreViewport();
      throw error;
    } finally {
      this.pending = null;
      this.inputPending = false;
      if (this.viewport.worker) {
        this.restoreTimer = setTimeout(() => {
          this.restoreViewport().catch(() => this.runtime.logger?.error?.('Live viewport restore failed.'));
        }, 15000);
        this.restoreTimer.unref();
      }
    }
  }

  async dispatch(body, session) {
    const { workspace, upstreamSession } = this.runtime;
    const { tabId, windowId } = workspace;
    check(session.tabId === tabId && session.windowId === windowId, 412);
    const target = { tabId, windowId, background: true };
    const call = async (name, args) => {
      check(workspace.validated && workspace.tabId === tabId && workspace.windowId === windowId &&
        tabId && windowId && workspace.hwnd && workspace.windowMarker && !workspace.idleCleanup, 409);
      const start = this.now();
      let ok = false;
      try {
        const data = unpack((await upstreamSession.callTool(name, args)).result);
        ok = true;
        return data;
      } finally {
        const duration = this.now() - start;
        if (!ok || duration >= 1000 || name === 'chrome_computer') {
          this.runtime.diagnostics?.record('live_tool_result', {
            tool: name, duration_ms: duration, outcome: ok ? 'ok' : 'error',
          });
        }
      }
    };
    const { windows } = await call('get_windows_and_tabs', {});
    const tab = windows.find(w => w.windowId === windowId)?.tabs.find(t => t.tabId === tabId);
    check(tab, 412);
    if (body.op !== 'input') {
      // Inactive Edge tabs can retain their old renderer size after the HWND changes.
      if (body.viewport && workspace.visible === false && tab.active === false) {
        const selected = await call('chrome_switch_tab', target);
        check(selected.success === true && selected.tabId === tabId && selected.windowId === windowId, 412);
      }
      await this.viewport.fit(workspace, body.viewport, async () => {
        const metrics = await call('chrome_javascript', {
          ...target, code: 'return [window.innerWidth,window.innerHeight,window.devicePixelRatio];',
        });
        return JSON.parse(metrics.result);
      });
    }
    const manual = this.controlling;
    let stamp, size;
    if (manual || body.op !== 'input') {
      const metrics = await call('chrome_javascript', {
        ...target, code: 'return [window.innerWidth,window.innerHeight,performance.timeOrigin / 1000];',
      });
      size = JSON.parse(metrics.result);
      check(Array.isArray(size) && size.length === 3 && size.every(n => Number.isFinite(n) && n > 0), 502);
      if (manual) stamp = JSON.stringify([tabId, windowId, tab.url, size]);
      if (body.op === 'input') {
        check(session === this.session && this.controlling && session.frame === stamp && body.frame === session.version, 412);
        const input = computerInput(body, ...size);
        session.frame = null;
        const result = await call('chrome_computer', { ...target, ...input });
        check(result.success === true, 502);
        workspace.markActivity();
        return {};
      }
    }
    check(body.op !== 'input', 403);
    let answer;
    if (body.op === 'start') {
      const result = await this.signal(this.runtime, session, 'start', body.offer);
      session.started = true;
      answer = result.answer;
      check(typeof answer === 'string' && answer.startsWith('v=0'), 502);
      session.renewed = this.now();
    } else if (this.now() - session.renewed >= 3000) {
      await this.signal(this.runtime, session, 'keep');
      session.renewed = this.now();
    }
    // Closing during a pending layout sync invalidates its response.
    if (session !== this.session) return {};
    // Consuming an input invalidates that frame, not the document or its geometry.
    // Keep queued gestures valid only across confirmed frames of the same page.
    if (session.document !== stamp || body.op === 'take') session.version = token();
    session.document = stamp;
    session.frame = stamp;
    if (manual && this.controlling && (body.op === 'take' || this.now() - session.lastActivity >= 5000)) {
      session.lastActivity = this.now();
      workspace.markActivity();
    }
    return { manual: manual && this.controlling, frame: session.version, width: size[0], height: size[1], answer };
  }

  async serve(req, res, path, readJson) {
    const host = '127.0.0.1:' + this.runtime.server.address().port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    try {
      check(req.socket.remoteAddress === '127.0.0.1' && req.headers.host === host, 403);
      if (req.method === 'GET' && ['/live', '/live.js'].includes(path)) {
        res.setHeader('Content-Type', (path === '/live' ? 'text/html' : 'text/javascript') + '; charset=utf-8');
        return res.end(path === '/live' ? page : script);
      }
      check(path === '/live/action' && req.method === 'POST' && req.headers.origin === 'http://' + host &&
        req.headers['content-type'] === 'application/json', 403);
      const body = await readJson(req);
      const data = await this.operate(body, req.headers['x-bmg-view']);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    } catch (error) {
      if (!error.status || error.status >= 500) {
        this.runtime.diagnostics?.record('live_action_failed', {
          code: error.code || error.name, location: error.stack?.match(/live\.mjs:\d+/)?.[0],
        });
      }
      res.writeHead(error.status || 502);
      res.end();
    }
  }
}
