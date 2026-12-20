import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';

test('video UI merges wheel gestures while control sync is pending', async () => {
  const nodes = new Map();
  function find(key) {
    if (!nodes.has(key)) nodes.set(key, {
      style: {}, clientWidth: 384, clientHeight: 600, videoWidth: 384, videoHeight: 600, requestVideoFrameCallback(fn) { fn(); },
      getBoundingClientRect: () => ({ width: 384, height: 600, left: 0, top: 0 }),
      setAttribute() {},
    });
    return nodes.get(key);
  }
  const requests = [];
  let time = 0, tick, delay, resume;
  const context = {
    document: { querySelector: find, querySelectorAll: () => [], body: { classList: { toggle() {} } } },
    location: { hash: '#example' }, history: { replaceState() {} }, window: { addEventListener() {} },
    performance: { now: () => time }, AbortSignal,
    ResizeObserver: class { observe() {} },
    RTCPeerConnection: class {
      iceGatheringState = 'complete';
      addTransceiver() {}
      createOffer() { return { sdp: 'v=0' }; }
      setLocalDescription(value) { this.localDescription = value; }
      setRemoteDescription() {}
    },
    setTimeout(fn, ms) { tick = fn; delay = ms; }, clearTimeout() {},
    async fetch(path, { body }) {
      const request = JSON.parse(body);
      requests.push(request);
      if (request.op === 'sync' && requests.length === 6) await new Promise(resolve => { resume = resolve; });
      time += 90;
      return { ok: true, json: async () => ({ id: 'test', width: 384, height: 600, manual: requests.length >= 3, answer: 'v=0', frame: requests.length < 4 ? 'v1' : 'v2' }) };
    },
  };
  vm.runInNewContext(readFileSync(new URL('../sidecar/live.js', import.meta.url), 'utf8'), context);
  await settle();
  assert.equal(delay, 3000);
  find('#toggle').onclick();
  await settle();
  assert.equal(delay, 1000);
  const inFlight = tick();
  const wheel = { preventDefault() {}, clientX: 40, clientY: 100, deltaX: 0, deltaY: 60 };
  for (let i = 0; i < 6; i++) find('video').onwheel(wheel);
  find('video').onwheel({ ...wheel, deltaY: -60 });
  assert.equal(requests.length, 6);
  resume();
  await inFlight;
  assert.deepEqual(requests.slice(6).map(r => r.op), ['input', 'sync', 'input', 'sync']);
  assert.equal(requests[6].frame, 'v2');
  assert.deepEqual(requests.filter(r => r.op === 'input').map(r => [r.direction, r.amount]), [['down', 6], ['up', 1]]);
});
