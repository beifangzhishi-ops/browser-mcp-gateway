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
    chrome_javascript: { result: '[1280,720,123]' },
    chrome_computer: { success: true },
  };
  const upstreamSession = { async callTool(name, args) {
    calls.push({ name, args });
    const wrap = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
    return { result: wrap({ data: wrap(data[name]) }) };
  } };
  const live = new LiveView({ workspace, upstreamSession }, () => time);
  const signals = [];
  live.signal = async (_, session, op) => {
    signals.push(op);
    return { success: true, answer: 'v=0' };
  };
  return { live, calls, tab, data, workspace, signals, advance: ms => { time += ms; } };
}

test('live link is short lived, single use and starts read-only', async () => {
  const { live, advance } = fixture();
  const old = live.issue();
  advance(60001);
  const connect = { op: 'connect' };
  await assert.rejects(live.operate(connect, old), { status: 403 });
  const link = live.issue();
  const { id } = await live.operate(connect, link);
  await live.operate({ op: 'start', offer: 'v=0' }, id);
  await assert.rejects(live.operate(connect, link), { status: 403 });
  assert.equal((await live.operate({ op: 'sync' }, id)).manual, false);
  await assert.rejects(live.operate({ op: 'input' }, id), { status: 403 });
  advance(1800001);
  await assert.rejects(live.operate({ op: 'sync' }, id), { status: 403 });
});

test('manual lease excludes automation, pins background input and releases on timeout or handback', async () => {
  const { live, advance, calls } = fixture();
  const { id } = await live.operate({ op: 'connect' }, live.issue());
  await live.operate({ op: 'start', offer: 'v=0' }, id);
  const { frame } = await live.operate({ op: 'take' }, id);
  let ran = false;
  const run = () => live.automate({ writeHead(code) { assert.equal(code, 409); }, end() {} }, () => { ran = true; });
  await run();
  assert.equal(ran, false);
  await live.operate({ op: 'input', action: 'type', text: '中文', tabId: 42, background: false, frame }, id);
  assert.deepEqual(calls.at(-1).args, { tabId: 5, windowId: 4, background: true, action: 'type', text: '中文' });
  assert.equal((await live.operate({ op: 'sync' }, id)).frame, frame);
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
    await f.live.operate({ op: 'start', offer: 'v=0' }, id);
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
  await live.operate({ op: 'start', offer: 'v=0' }, id);
  changes.length = 0;
  const viewport = { width: 384, height: 680 };
  await live.operate({ op: 'sync', viewport }, id);
  await live.automate({}, () => changes.push('automation'));
  await live.operate({ op: 'sync', viewport }, id);
  await live.operate({ op: 'close' }, id);
  assert.deepEqual(changes, [viewport, 'restored', 'automation', viewport, 'restored']);
});

test('phone layout selects the managed tab inside a hidden window without focusing Edge', async () => {
  const { live, workspace, calls, tab, data } = fixture();
  workspace.visible = false;
  tab.active = false;
  data.chrome_switch_tab = { success: true, tabId: 5, windowId: 4 };
  const { id } = await live.operate({ op: 'connect' }, live.issue());
  await live.operate({ op: 'start', offer: 'v=0' }, id);
  calls.length = 0;
  const frame = { op: 'sync', viewport: { width: 384, height: 695 } };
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


test('WebRTC uses a single offer and bounded heartbeats, never requests a screenshot', async () => {
  const { live, calls, signals, advance, workspace } = fixture();
  const { id } = await live.operate({ op: 'connect' }, live.issue());
  await assert.rejects(live.operate({ op: 'take' }, id), { status: 412 });
  const start = { op: 'start', offer: 'v=0' };
  assert.equal((await live.operate(start, id)).answer, 'v=0');
  await assert.rejects(live.operate(start, id));
  await live.operate({ op: 'sync' }, id);
  advance(3100);
  await live.operate({ op: 'sync' }, id);
  workspace.tabId++;
  await assert.rejects(live.operate({ op: 'sync' }, id), { status: 412 });
  await live.operate({ op: 'close' }, id);
  assert.deepEqual(signals, ['start', 'keep', 'stop']);
  assert.equal(calls.some(c => c.name === 'chrome_screenshot'), false);
});
