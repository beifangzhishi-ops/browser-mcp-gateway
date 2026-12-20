const find = selector => document.querySelector(selector);
const toggle = find('#toggle'), field = find('input'), screenImage = find('img');
const statusLine = find('#status'), hint = find('#hint'), drag = find('#drag');
const fit = find('#fit'), stage = find('main');
let adaptive = true;
function viewport() {
  const width = stage.clientWidth, height = stage.clientHeight;
  fit.hidden = width > 720 && (width > 1024 || height > 500);
  if (!adaptive || fit.hidden || !width || !height) return undefined;
  return { width: Math.max(320, width), height: Math.min(1600, Math.max(240, height)) };
}
fit.onclick = () => {
  adaptive = !adaptive;
  fit.textContent = adaptive ? '整页' : '适配';
  gesture = null;
  queue(() => refresh());
};
let credential = location.hash.slice(1);
history.replaceState(null, '', '/live');
let manual = false, ended = false, frame, timer, gesture, dragging = false;
const jobs = [];
let running = false, nextFrame = 0;
// Only user actions queue. A refresh is a deadline, never another waiting job.
function queue(fn) {
  if (ended) return;
  jobs.push(fn);
  pump();
}
async function pump() {
  if (running || ended) return;
  clearTimeout(timer);
  running = true;
  try {
    if (!jobs.length) await refresh();
    while (!ended && jobs.length) await jobs.shift()();
    if (!ended) timer = setTimeout(pump, Math.max(0, nextFrame - performance.now()));
  } catch {
    stop('连接中断，请重新打开');
  } finally {
    running = false;
  }
}
async function request(op, args = {}) {
  const response = await fetch('/live/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BMG-View': credential },
    body: JSON.stringify({ op, ...args }), keepalive: op === 'close', signal: AbortSignal.timeout(12000),
  });
  if (response.status === 409) return null;
  if (!response.ok) throw new Error('Request failed');
  return response.json();
}
function setMode(active) {
  manual = active;
  document.body.classList.toggle('control', active);
  find('#controls').hidden = !active;
  toggle.textContent = active ? '交还' : '接管';
  toggle.setAttribute('aria-pressed', String(active));
  statusLine.textContent = active ? '已接管' : '实时预览';
  hint.textContent = active ? '轻点操作 · 滑动滚动 · 打开拖动可拖拽' : '预览模式 · 接管后可操作页面';
  if (!active) {
    field.value = '';
    gesture = null;
    dragging = false;
    drag.setAttribute('aria-pressed', 'false');
  }
}
function stop(message) {
  if (ended) return;
  ended = true;
  clearTimeout(timer);
  request('close').catch(() => {});
  setMode(false);
  screenImage.hidden = true;
  screenImage.removeAttribute('src');
  toggle.disabled = find('#close').disabled = true;
  statusLine.textContent = message;
  hint.textContent = '使用 bmgctl live 获取新的连接';
}
async function refresh(op = 'frame') {
  const start = performance.now();
  let result = await request(op, { viewport: viewport() });
  if (op === 'take' && result?.manual && !ended) {
    statusLine.textContent = '同步画面…';
    // A hidden Edge tab applies new layout metrics asynchronously after resizing.
    // Do not enable gestures on an intermediate frame from the previous layout.
    for (let i = 0; i < 4; i++) {
      const next = await request('frame', { viewport: viewport() });
      if (ended) return;
      if (!next?.manual || next.frame === result.frame) {
        result = next;
        break;
      }
      result = next;
      if (i === 3) {
        await request('release');
        result = null;
      }
    }
  }
  if (ended) return;
  if (result) {
    if (screenImage.src !== result.image) {
      const image = new Image();
      image.src = result.image;
      await image.decode();
      if (ended) return;
      screenImage.src = image.src;
    }
    screenImage.hidden = false;
    frame = result.frame;
    if (manual !== result.manual) setMode(result.manual);
    statusLine.textContent = manual ? '已接管' : '实时预览';
    toggle.disabled = false;
  } else {
    statusLine.textContent = '工作区忙，请稍候';
  }
  nextFrame = result ? start + (manual ? 65 : 115) : performance.now() + 650;
}
toggle.onclick = () => {
  toggle.disabled = true;
  statusLine.textContent = manual ? '交还中…' : '接管中…';
  queue(async () => {
    if (manual) {
      await request('release');
      setMode(false);
      await refresh();
    } else {
      // Measure the actual space left by the keyboard toolbar before taking the first frame.
      find('#controls').hidden = false;
      await refresh('take');
      if (!manual) find('#controls').hidden = true;
    }
    toggle.disabled = ended;
  });
};
find('#close').onclick = () => stop('已结束');
window.addEventListener('pagehide', () => stop('已结束'));
let pendingScroll;
function input(args, version = frame) {
  if (!manual) return;
  if (args.action === 'scroll' && pendingScroll && pendingScroll.version === version &&
      pendingScroll.args.direction === args.direction &&
      Math.hypot(args.x - pendingScroll.args.x, args.y - pendingScroll.args.y) < 0.08) {
    pendingScroll.args.amount = Math.min(10, pendingScroll.args.amount + args.amount);
    return;
  }
  pendingScroll = args.action === 'scroll' ? { args, version } : null;
  queue(async () => {
    if (pendingScroll?.args === args) pendingScroll = null;
    if (!manual) return;
    if (version !== frame) {
      hint.textContent = '页面已变化，请确认位置后重新操作';
      return;
    }
    statusLine.textContent = '操作中…';
    try {
      if (!await request('input', { ...args, frame: version })) throw new Error('Busy');
    } catch {
      // The browser may already have applied the input. Drop queued actions and
      // return to read-only viewing until the user has checked the result.
      if (ended) return;
      jobs.length = 0;
      pendingScroll = null;
      setMode(false);
      toggle.disabled = true;
      await request('release');
      hint.textContent = '操作结果未确认，已暂停接管，请核对页面';
      nextFrame = performance.now();
      return;
    }
    if (ended) return;
    statusLine.textContent = '已发送';
    await refresh();
  });
}
drag.onclick = () => {
  dragging = !dragging;
  drag.setAttribute('aria-pressed', String(dragging));
};
function position(e) {
  const r = screenImage.getBoundingClientRect();
  const scale = Math.min(r.width / screenImage.naturalWidth, r.height / screenImage.naturalHeight);
  const width = screenImage.naturalWidth * scale, height = screenImage.naturalHeight * scale;
  const clamp = v => Math.min(1, Math.max(0, v));
  const x = (e.clientX - r.left - (r.width - width) / 2) / width;
  const y = (e.clientY - r.top - (r.height - height) / 2) / height;
  return { x: clamp(x), y: clamp(y), outside: x < 0 || x > 1 || y < 0 || y > 1 };
}
screenImage.onpointerdown = e => {
  if (!manual || !e.isPrimary || position(e).outside) return;
  screenImage.setPointerCapture(e.pointerId);
  gesture = { start: position(e), x: e.clientX, y: e.clientY, frame, id: e.pointerId };
};
screenImage.onpointercancel = () => { gesture = null; };
screenImage.oncontextmenu = e => e.preventDefault();
screenImage.onpointerup = e => {
  if (gesture?.id !== e.pointerId) return;
  const g = gesture;
  gesture = null;
  const dx = g.x - e.clientX, dy = g.y - e.clientY;
  if (Math.hypot(dx, dy) < 6) {
    const dot = document.createElement('i');
    dot.className = 'touch';
    dot.style.left = e.clientX + 'px';
    dot.style.top = e.clientY + 'px';
    document.body.append(dot);
    setTimeout(() => dot.remove(), 450);
    input({ action: e.button === 2 ? 'right_click' : 'left_click', ...position(e) }, g.frame);
  } else if (dragging) {
    input({ action: 'left_click_drag', start: g.start, ...position(e) }, g.frame);
  } else scrollAt(g.start, dx, dy, g.frame);
};
function scrollAt(point, dx, dy, version) {
  const horizontal = Math.abs(dx) > Math.abs(dy);
  const direction = horizontal ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
  const amount = Math.min(10, Math.max(1, Math.round(Math.max(Math.abs(dx), Math.abs(dy)) / 60)));
  input({ action: 'scroll', ...point, direction, amount }, version);
}
let wheelX = 0, wheelY = 0, wheelTime = -Infinity;
screenImage.onwheel = e => {
  if (!manual) return;
  e.preventDefault();
  const point = position(e);
  if (point.outside) return;
  const now = performance.now();
  if (now - wheelTime > 180) wheelX = wheelY = 0;
  wheelTime = now;
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1;
  wheelX += e.deltaX * unit;
  wheelY += e.deltaY * unit;
  if (Math.max(Math.abs(wheelX), Math.abs(wheelY)) < 36) return;
  scrollAt(point, wheelX, wheelY, frame);
  wheelX = wheelY = 0;
};
for (const button of document.querySelectorAll('[data-key]')) {
  button.onclick = () => input({ action: 'key', text: button.dataset.key });
}
function send() {
  if (!field.value) return;
  input({ action: 'type', text: field.value });
  field.value = '';
}
find('#send').onclick = send;
field.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) send(); };
queue(async () => {
  const session = await request('connect');
  if (!session) return stop('已有用户接管');
  credential = session.id;
  await refresh();
});
