import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveView, computerInput } from '../sidecar/live.mjs';

function fixture() {
  let time = 100;
  const calls = [];
  const workspace = { validated: true, windowId: 4, tabId: 5, hwnd: 6, windowMarker: 7, markActivity() {} };
  const tab = { tabId: 5, url: 'https://example.org/' };
  const data = {
    get_windows_and_tabs: { windows: [{ windowId: 4, tabs: [tab] }] },
    chrome_screenshot: { mimeType: 'image/png', base64Data: 'YWJj' },
    chrome_javascript: { result: '[1280,720,123]' },
    chrome_computer: { success: true },
  };
  const upstreamSession = { async callTool(name, args) {
    calls.push({ name, args });
    const wrap = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
    return { result: wrap({ data: wrap(data[name]) }) };
  } };
  const live = new LiveView({ workspace, upstreamSession }, () => time);
  return { live, calls, tab, data, workspace, advance: ms => { time += ms; } };
}

test('live link is short lived, single use and starts read-only', async () => {
  const { live, advance } = fixture();
  const old = live.issue();
  advance(60001);
  const connect = { op: 'connect' };
  await assert.rejects(live.operate(connect, old), { status: 403 });
  const link = live.issue();
  const { id } = await live.operate(connect, link);
  await assert.rejects(live.operate(connect, link), { status: 403 });
  assert.equal((await live.operate({ op: 'frame' }, id)).manual, false);
  await assert.rejects(live.operate({ op: 'input' }, id), { status: 403 });
  advance(1800001);
  await assert.rejects(live.operate({ op: 'frame' }, id), { status: 403 });
});

test('manual lease excludes automation, pins background input and releases on timeout or handback', async () => {
  const { live, advance, calls } = fixture();
  const { id } = await live.operate({ op: 'connect' }, live.issue());
  const { frame } = await live.operate({ op: 'take' }, id);
  let ran = false;
  const run = () => live.automate({ writeHead(code) { assert.equal(code, 409); }, end() {} }, () => { ran = true; });
  await run();
  assert.equal(ran, false);
  await live.operate({ op: 'input', action: 'type', text: '中文', tabId: 42, background: false, frame }, id);
  assert.deepEqual(calls.at(-1).args, { tabId: 5, windowId: 4, background: true, action: 'type', text: '中文' });
  assert.equal((await live.operate({ op: 'frame' }, id)).frame, frame);
  advance(15001);
  await run();
  assert.equal(ran, true);
  await live.operate({ op: 'take' }, id);
  await live.operate({ op: 'release' }, id);
  assert.equal(live.controlling, false);
  await live.automate({}, () => assert.rejects(live.operate({ op: 'take' }, id), { status: 409 }));
});

test('navigation, lost ownership and nested errors stop input', async () => {
  for (const change of [f => f.tab.url += 'new', f => f.workspace.validated = false, f => f.data.chrome_javascript.isError = true]) {
    const f = fixture();
    const { id } = await f.live.operate({ op: 'connect' }, f.live.issue());
    const { frame } = await f.live.operate({ op: 'take' }, id);
    change(f);
    await assert.rejects(f.live.operate({ op: 'input', frame, action: 'key', text: 'Enter' }, id));
    assert.equal(f.calls.some(c => c.name === 'chrome_computer'), false);
    assert.equal(f.live.controlling, false);
  }
});

test('coordinates use CSS pixels and client cannot inject actions or key chords', () => {
  assert.deepEqual(computerInput({ action: 'left_click_drag', x: 1, y: 0.5, start: { x: 0, y: 0 } }, 800, 600),
    { action: 'left_click_drag', coordinates: { x: 799, y: 300 }, startCoordinates: { x: 0, y: 0 } });
  for (const input of [{ action: 'key', text: 'ctrl+l' }, { action: 'resize_page' }, { action: 'left_click', x: 1.1, y: 0 }]) {
    assert.throws(() => computerInput(input, 800, 600));
  }
});

test('phone layout fits the hidden window and restores before automation and on close', async () => {
  const { live } = fixture();
  const changes = [];
  live.viewport = {
    async fit(workspace, size) { changes.push(size); },
    async restore() { changes.push('restored'); },
  };
  const { id } = await live.operate({ op: 'connect' }, live.issue());
  const viewport = { width: 384, height: 680 };
  await live.operate({ op: 'frame', viewport }, id);
  await live.automate({}, () => changes.push('automation'));
  await live.operate({ op: 'frame', viewport }, id);
  await live.operate({ op: 'close' }, id);
  assert.deepEqual(changes, [viewport, 'restored', 'automation', viewport, 'restored']);
});

test('phone layout selects the managed tab inside a hidden window without focusing Edge', async () => {
  const { live, workspace, calls, tab, data } = fixture();
  workspace.visible = false;
  tab.active = false;
  data.chrome_switch_tab = { success: true, tabId: 5, windowId: 4 };
  const { id } = await live.operate({ op: 'connect' }, live.issue());
  const frame = { op: 'frame', viewport: { width: 384, height: 695 } };
  await live.operate(frame, id);
  assert.deepEqual(calls[1], { name: 'chrome_switch_tab', args: { tabId: 5, windowId: 4, background: true } });
  workspace.visible = true;
  await live.operate(frame, id);
  assert.equal(calls.filter(c => c.name === 'chrome_switch_tab').length, 1);
  workspace.visible = false;
  data.chrome_switch_tab.windowId = 8;
  await assert.rejects(live.operate(frame, id), { status: 412 });
});

test('phone viewport rejects invalid dimensions before executing any helper and skips visible windows', async () => {
  const { live, workspace } = fixture();
  Object.assign(workspace, { processId: 42, processStartTimeUtc: 'example' });
  for (const size of [{ width: 0, height: 700 }, { width: 384, height: 99999 }, { width: '384', height: 700 }]) {
    await assert.rejects(live.viewport.fit(workspace, size, assert.fail), /Invalid viewport/);
  }
  workspace.visible = true;
  await live.viewport.fit(workspace, { width: 384, height: 700 }, assert.fail);
  assert.equal(live.viewport.worker, undefined);
});

test('pending hidden input gets a paint without dispatching the action twice', async () => {
  const { live, calls } = fixture();
  const { id } = await live.operate({ op: 'connect' }, live.issue());
  const { frame } = await live.operate({ op: 'take' }, id);
  const upstream = live.runtime.upstreamSession;
  const original = upstream.callTool;
  let acknowledge;
  upstream.callTool = async (name, args) => {
    const result = await original(name, args);
    if (name === 'chrome_computer') await new Promise(resolve => { acknowledge = resolve; });
    if (name === 'chrome_screenshot') acknowledge();
    return result;
  };
  await live.operate({ op: 'input', action: 'left_click', x: 0.5, y: 0.5, frame }, id);
  assert.equal(calls.filter(c => c.name === 'chrome_computer').length, 1);
  assert.equal(calls.at(-1).name, 'chrome_screenshot');
  assert.equal(calls.at(-1).args.background, true);
});
