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
let tail = Promise.resolve();
const queue = fn => {
  tail = tail.then(() => ended ? undefined : fn()).catch(() => stop('连接中断，请重新打开'));
};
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
  clearTimeout(timer);
  const result = await request(op, { viewport: viewport() });
  if (ended) return;
  if (result) {
    const image = new Image();
    image.src = result.image;
    await image.decode();
    if (ended) return;
    screenImage.src = image.src;
    screenImage.hidden = false;
    frame = result.frame;
    if (manual !== result.manual || toggle.disabled) setMode(result.manual);
    statusLine.textContent = manual ? '已接管' : '实时预览';
    toggle.disabled = false;
  } else {
    statusLine.textContent = '工作区忙，请稍候';
  }
  timer = setTimeout(() => queue(() => refresh()), result ? (manual ? 100 : 380) : 650);
}
toggle.onclick = () => queue(async () => {
  if (manual) {
    await request('release');
    setMode(false);
    await refresh();
  } else await refresh('take');
});
find('#close').onclick = () => stop('已结束');
window.addEventListener('pagehide', () => stop('已结束'));
function input(args, version = frame) {
  if (!manual) return;
  queue(async () => {
    if (!manual || version !== frame) return;
    if (!await request('input', { ...args, frame: version })) throw new Error('Busy');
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
let lastWheel = -Infinity;
screenImage.onwheel = e => {
  if (!manual) return;
  e.preventDefault();
  if (performance.now() - lastWheel < 180) return;
  lastWheel = performance.now();
  scrollAt(position(e), e.deltaX, e.deltaY, frame);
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
