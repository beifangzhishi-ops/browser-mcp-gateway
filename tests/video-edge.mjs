import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { LiveView } from '../sidecar/live.mjs';

// Exercise the staged extension in an independent profile. Replace only the native
// transport with an in-process dispatcher so the test never competes for port 12306.
const { chromium } = createRequire(import.meta.url)(process.env.BMG_PLAYWRIGHT || 'playwright-core');
const rootDir = fs.mkdtempSync(path.resolve('.cache/video-edge-'));
const ext = path.join(rootDir, 'extension');
fs.cpSync('.cache/extension-staged', ext, { recursive: true });
const manifestFile = path.join(ext, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
delete manifest.key;
manifest.permissions = manifest.permissions.filter(p => p !== 'nativeMessaging');
fs.writeFileSync(manifestFile, JSON.stringify(manifest));
const background = path.join(ext, 'background.js');
const source = fs.readFileSync(background, 'utf8');
assert(source.includes('BMG_VIDEO_V1'));
const entry = source.indexOf('  const definition = defineBackground(() => {');
assert(entry > 0);
fs.writeFileSync(background, source.slice(0, entry) + source.slice(entry)
  .replace('    initNativeHostListener();', '    self.lab = (name, args) => name === "bmg_video_signal" ? bmgVideoSignal(args) : handleCallTool({name,args});')
  .replace('if (details.reason === "install")', 'if (false)'));
fs.writeFileSync(path.join(ext, 'bmg-video.key'), randomBytes(32).toString('hex'));
const id = createHash('sha256').update(ext, 'utf16le').digest('hex').slice(0, 32)
  .replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
const nonce = 'lab-' + randomUUID();
const marker = randomInt(1, 2147483647);
const runtime = { config: { rootDir } };
const live = new LiveView(runtime);
const server = runtime.server = http.createServer((req, res) => {
  if (req.url === '/chart') {
    res.setHeader('Content-Type', 'text/html');
    res.end('<title>BMG GPT Workspace ' + nonce + '</title><style>body{background:#123}div{background:orange;width:90px;height:90px;animation:m 1s linear infinite alternate}@keyframes m{to{transform:translate(300px)}}</style><div></div><script>window.hits=0;onclick=()=>{hits++;document.body.style.background="green"}</script>');
    return;
  }
  live.serve(req, res, req.url, async request => {
    let buf = '';
    for await (const chunk of request) buf += chunk;
    return JSON.parse(buf);
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
const helper = (...args) => JSON.parse(execFileSync('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/hide-workspace-window.ps1',
  '-WindowMarker', String(marker), ...args,
], { windowsHide: true, encoding: 'utf8', timeout: 15000 }));
// Attach only to the test service worker. Attaching to the page would prevent
// the extension from using chrome.debugger for the real input path.
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const reply = JSON.parse(event.data);
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  };
  return async (method, params = {}) => {
    const id = ++serial;
    const reply = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Test browser command timeout')), 12000);
      pending.set(id, value => { clearTimeout(timeout); resolve(value); });
      socket.send(JSON.stringify({ id, method, params }));
    });
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
}
let browser, root;
try {
  const profile = path.join(rootDir, 'profile');
  const edge = spawn(path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'), [
    '--user-data-dir=' + profile, '--remote-debugging-port=0', '--no-default-browser-check',
    '--window-position=-6000,-6000', '--window-size=960,720', '--no-first-run', '--disable-background-networking',
    '--disable-extensions-except=' + ext, '--load-extension=' + ext, '--allowlisted-extension-id=' + id,
    base + '/chart',
  ], { windowsHide: true, stdio: 'ignore' });
  edge.unref();
  const active = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 120 && !fs.existsSync(active); i++) await wait(100);
  const [port, endpoint] = fs.readFileSync(active, 'utf8').trim().split(/\r?\n/);
  root = await connect('ws://127.0.0.1:' + port + endpoint);
  for (let i = 0; i < 80; i++) {
    const { targetInfos } = await root('Target.getTargets');
    if (targetInfos.some(t => t.title.includes(nonce))) break;
    await wait(100);
  }
  const owner = helper('-Nonce', nonce);
  assert.equal(owner.visible, false);
  const targets = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json());
  const target = targets.find(t => t.type === 'service_worker' && t.url.startsWith('chrome-extension://' + id + '/'));
  assert(target, 'isolated extension worker unavailable');
  const client = await connect(target.webSocketDebuggerUrl);
  async function evaluate(expression) {
    const { result, exceptionDetails } = await client('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error('Test worker evaluation failed');
    return result.value;
  }
  const tab = await evaluate('chrome.tabs.query({}).then(tabs=>tabs.find(t=>t.url===' + JSON.stringify(base + '/chart') + '))');
  assert(tab?.active);
  runtime.workspace = { ...owner, windowMarker: marker, windowId: tab.windowId, tabId: tab.id, validated: true, markActivity() {} };
  runtime.upstreamSession = { async callTool(name, args) {
    assert.notEqual(name, 'chrome_screenshot');
    const result = await evaluate('self.lab(...' + JSON.stringify([name, args]) + ')');
    if (result.isError || JSON.parse(result.content[0].text).success === false) { console.log('Rejected', name); }
    return { result };
  } };
  browser = await chromium.launch({ headless: true });
  const viewer = await browser.newPage({ viewport: { width: 375, height: 667 }, hasTouch: true });
  viewer.on('pageerror', e => console.log(e.name));
  viewer.on('response', r => { if (!r.ok()) console.log('HTTP', r.status()); });
  await viewer.goto(base + '/live#' + live.issue());
  await viewer.waitForSelector('#toggle:enabled', { timeout: 12000 });
  const stats = () => viewer.evaluate(async () => {
    const inbound = [...(await peer.getStats()).values()].find(x => x.type === 'inbound-rtp');
    return { frames: inbound.framesDecoded, fps: inbound.framesPerSecond, width: video.videoWidth, height: video.videoHeight };
  });
  const a = await stats();
  await viewer.waitForTimeout(5000);
  const b = await stats();
  console.log('Hidden Edge WebRTC', b, 'decoded in 5s', b.frames - a.frames);
  assert(b.frames - a.frames > 10 && b.height > b.width);
  await viewer.locator('#toggle').tap();
  await viewer.waitForSelector('#toggle[aria-pressed=true]', { timeout: 10000 });
  const start = Date.now();
  await viewer.locator('video').tap();
  await viewer.waitForFunction(() => {
    const c = document.createElement('canvas').getContext('2d');
    c.drawImage(document.querySelector('video'), 0, 0, 1, 1);
    return c.getImageData(0, 0, 1, 1).data[1] > 100;
  }, null, { timeout: 6000 });
  assert.equal(Number(JSON.parse((await runtime.upstreamSession.callTool('chrome_javascript', { tabId: tab.id, code: 'return window.hits;' })).result.content[0].text).result), 1);
  console.log('One touch to visible response ms', Date.now() - start);
  await viewer.locator('#toggle').tap();
  await viewer.waitForSelector('#toggle[aria-pressed=false]');
  await viewer.locator('#close').tap();
  await viewer.waitForTimeout(500);
  assert.equal(helper('-TargetHwnd', String(owner.hwnd), '-InspectOnly').visible, false);
  assert.equal(live.session, null);
  assert.equal((await evaluate('chrome.tabCapture.getCapturedTabs()')).filter(t => t.status === 'active').length, 0);
  assert.equal(await evaluate("chrome.tabs.query({}).then(t=>t.filter(x=>x.url.endsWith('/bmg-video.html')).length)"), 0);
  console.log('Released and stopped, still hidden');
} finally {
  await live.closeSession();
  await browser?.close();
  await root?.('Browser.close').catch(() => {});
  server.close();
}
