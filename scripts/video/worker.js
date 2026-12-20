// BMG_VIDEO_V1. Only the native messaging dispatcher calls this function.
const bmgVideoNonces = new Map();
const bmgVideoPage = chrome.runtime.getURL('bmg-video.html');
const bmgConsumers = new Map();
chrome.runtime.onConnect.addListener(port => {
  const tab = port.sender?.tab;
  if (port.name !== 'bmg-video' || port.sender.url !== bmgVideoPage || !tab) return;
  bmgConsumers.set(tab.id, port);
  port.onDisconnect.addListener(() => bmgConsumers.delete(tab.id));
});

async function bmgVideoSend(port, message) {
  return new Promise((resolve, reject) => {
    const finish = value => {
      clearTimeout(timer);
      port.onMessage.removeListener(finish);
      port.onDisconnect.removeListener(failed);
      if (value?.success) resolve(value);
      else reject(Error());
    };
    const failed = () => finish(null);
    const timer = setTimeout(failed, 8000);
    port.onMessage.addListener(finish);
    port.onDisconnect.addListener(failed);
    port.postMessage(message);
  });
}

let bmgVideoLink;
function bmgVideoEnd(link) {
  if (!link) return;
  if (bmgVideoLink === link) bmgVideoLink = null;
  link.port?.disconnect();
  chrome.tabs.get(link.consumer).then(tab => {
    if (tab.url === bmgVideoPage && tab.windowId === link.windowId) return chrome.tabs.remove(tab.id);
  }).catch(() => {});
}
function bmgVideoMoved(id) {
  const link = bmgVideoLink;
  if (link && (link.tabId === id || link.consumer === id)) bmgVideoEnd(link);
}
chrome.tabs.onDetached.addListener(bmgVideoMoved);
chrome.tabs.onRemoved.addListener(bmgVideoMoved);

async function bmgVideoSignal(envelope) {
  let link;
  const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  try {
    const { payload, signature } = envelope;
    const encode = text => new TextEncoder().encode(text);
    const key = await fetch(chrome.runtime.getURL('bmg-video.key')).then(r => r.text());
    const secret = await crypto.subtle.importKey('raw', encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!await crypto.subtle.verify('HMAC', secret, Uint8Array.from(atob(signature), c => c.charCodeAt(0)), encode(payload))) throw Error();
    const { nonce, expires, op, tabId, windowId, channel, offer } = JSON.parse(payload);
    const now = Date.now();
    for (const [id, end] of bmgVideoNonces) if (end <= now) bmgVideoNonces.delete(id);
    if (expires <= now || expires > now + 15000 || bmgVideoNonces.has(nonce)) throw Error();
    bmgVideoNonces.set(nonce, expires);
    if (op === 'stop') {
      if (bmgVideoLink?.channel === channel) bmgVideoEnd(bmgVideoLink);
      return result({ success: true });
    }
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId !== windowId) throw Error();
    if (op === 'keep') {
      if (bmgVideoLink?.channel !== channel) throw Error();
      return result(await bmgVideoSend(bmgVideoLink.port, { op, channel }));
    }
    if (op !== 'start') throw Error();
    bmgVideoEnd(bmgVideoLink);
    // An explicit consumer tab keeps the extension's cross-origin isolation intact.
    const consumer = await chrome.tabs.create({ windowId, active: false, url: bmgVideoPage });
    link = bmgVideoLink = { channel, windowId, tabId, consumer: consumer.id };
    for (let i = 0; i < 100 && !bmgConsumers.has(consumer.id); i++) {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    link.port = bmgConsumers.get(consumer.id);
    const source = await chrome.tabs.get(tabId);
    if (!link.port || link !== bmgVideoLink || source.windowId !== windowId) throw Error();
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId, consumerTabId: consumer.id });
    return result(await bmgVideoSend(link.port, {
      op, channel, offer, streamId, width: source.width, height: source.height,
    }));
  } catch {
    bmgVideoEnd(link);
    return result({ success: false });
  }
}
