import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function patchVideo(dir) {
  const file = name => path.join(dir, name);
  const read = name => fs.readFileSync(file(name), 'utf8');
  const write = (name, data) => fs.writeFileSync(file(name), data);
  const manifest = JSON.parse(read('manifest.json'));
  const background = read('background.js');
  if (background.includes('BMG_VIDEO_V1')) return;
  function replace(source, anchor, value) {
    if (source.split(anchor).length !== 2) throw new Error('Unexpected BMG video patch anchor: ' + anchor);
    return source.replace(anchor, () => value);
  }
  const worker = fs.readFileSync(new URL('./video/worker.js', import.meta.url), 'utf8');
  const patched = replace(background, 'const result2 = yield handleCallTool(message2.payload);',
    'const result2 = yield (message2.payload.name === "bmg_video_signal" ? bmgVideoSignal(message2.payload.args) : handleCallTool(message2.payload));');
  manifest.permissions = [...new Set([...manifest.permissions, 'tabCapture'])];
  write('manifest.json', JSON.stringify(manifest, null, 2));
  write('background.js', replace(patched, '  const offscreenManager = OffscreenManager.getInstance();',
    '  const offscreenManager = OffscreenManager.getInstance();\n' + worker));
  write('bmg-video.html', '<!doctype html><meta charset="utf-8"><title>BMG 视频传输</title><script src="/bmg-video.js"></script>');
  write('bmg-video.js', fs.readFileSync(new URL('./video/sender.js', import.meta.url)));
  write('bmg-video.key', randomBytes(32).toString('hex'));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) patchVideo(process.argv[2]);
