#!/usr/bin/env node
// Films an HTML page frame by frame. The page exposes seek(t), so time belongs to this script and not to the clock:
// a heavy scene takes longer to render but never drops a frame.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const HELP = `Usage: scene-render <scene.html> [options]

  -o, --out <file>      .mp4, .webm or .gif (default: out.mp4)
  -d, --duration <s>    length in seconds (default: window.duration of the page)
  -r, --fps <n>         frames per second (default: 30)
  -s, --size <WxH>      frame size (default: 1920x1080)
      --stills <list>   save PNG stills at these times, such as 0,1.5,3, instead of a video
      --chrome <path>   Chrome or Chromium (default: $CHROME_PATH or the usual places)
      --ffmpeg <path>   ffmpeg (default: ffmpeg)`;

const CHROMES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

export function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o', default: 'out.mp4' }, duration: { type: 'string', short: 'd' }, fps: { type: 'string', short: 'r', default: '30' },
      size: { type: 'string', short: 's', default: '1920x1080' }, stills: { type: 'string' }, chrome: { type: 'string' }, ffmpeg: { type: 'string', default: 'ffmpeg' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { help: true };
  if (positionals.length !== 1) throw new Error('Give one scene file.');
  const number = (name, value) => { const n = Number(value); if (!(n > 0)) throw new Error(`--${name} must be a positive number.`); return n; };
  const size = /^(\d+)x(\d+)$/.exec(values.size);
  if (!size) throw new Error('--size looks like 1920x1080.');
  const [width, height] = size.slice(1).map(Number);
  if (!/\.(mp4|webm|gif)$/.test(values.out)) throw new Error('--out must end in .mp4, .webm or .gif.');
  if (values.out.endsWith('.mp4') && (width % 2 || height % 2)) throw new Error('MP4 needs an even width and height.');
  const stills = values.stills?.split(',').map((t) => { const n = Number(t); if (!(t.trim() && n >= 0)) throw new Error('--stills is a list of seconds, such as 0,1.5,3.'); return n; });
  return { scene: resolve(positionals[0]), out: values.out, duration: values.duration && number('duration', values.duration), fps: number('fps', values.fps), width, height, stills, chrome: values.chrome, ffmpeg: values.ffmpeg };
}

export function encoderArgs(out, fps) {
  const input = ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'png', '-framerate', String(fps), '-i', '-'];
  if (out.endsWith('.gif')) return [...input, '-vf', 'split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4', out];
  if (out.endsWith('.webm')) return [...input, '-c:v', 'libvpx-vp9', '-crf', '24', '-b:v', '0', '-pix_fmt', 'yuv420p', out];
  return [...input, '-c:v', 'libx264', '-crf', '16', '-preset', 'slow', '-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out];
}

// ---------- Chrome over the DevTools protocol ----------

async function openPage(executable, { width, height }) {
  const profile = await mkdtemp(join(tmpdir(), 'scene-render-'));
  const flags = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', '--allow-file-access-from-files', '--force-color-profile=srgb'];
  if (process.getuid?.() === 0) flags.push('--no-sandbox');    // Chrome refuses to start as root otherwise, as in most containers
  const chrome = spawn(executable, [...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const close = async () => {
    if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill(); await once(chrome, 'exit'); }
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  };
  try {
    const port = await new Promise((done, fail) => {
      let log = '';
      chrome.stderr.on('data', (d) => { log += d; const m = /ws:\/\/[^:]+:(\d+)\//.exec(log); if (m) done(m[1]); });
      chrome.once('error', fail);
      chrome.once('exit', () => fail(new Error('Chrome closed before it was ready.\n' + log.slice(-500))));
    });
    const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((done, fail) => { socket.onopen = done; socket.onerror = () => fail(new Error('Could not connect to Chrome.')); });

    let id = 0, loaded;
    const waiting = new Map(), load = new Promise((done) => { loaded = done; });
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.method === 'Page.loadEventFired') loaded();
      const call = waiting.get(message.id);
      if (!call) return;
      waiting.delete(message.id);
      if (message.error) call.fail(new Error(message.error.message)); else call.done(message.result);
    };
    socket.onclose = () => { for (const { fail } of waiting.values()) fail(new Error('Chrome closed.')); };
    const send = (method, params = {}) => new Promise((done, fail) => { waiting.set(++id, { done, fail }); socket.send(JSON.stringify({ id, method, params })); });
    const evaluate = async (expression) => {
      const { result, exceptionDetails: error } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (error) throw new Error('In the scene: ' + (error.exception?.description ?? error.text));
      return result.value;
    };
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    return {
      evaluate, close,
      async go(url) { const { errorText } = await send('Page.navigate', { url }); if (errorText) throw new Error(errorText); await load; await evaluate('document.fonts.ready.then(() => {})'); },
      async frame(t) { await evaluate(`Promise.resolve(seek(${t})).then(() => {})`); return Buffer.from((await send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })).data, 'base64'); },
    };
  } catch (error) { await close(); throw error; }
}

// ---------- render ----------

export async function render(options, report = () => {}) {
  const executable = options.chrome ?? process.env.CHROME_PATH ?? CHROMES.find(existsSync);
  if (!executable) throw new Error('Chrome not found. Use --chrome or set CHROME_PATH.');
  if (!existsSync(options.scene)) throw new Error(`No such file: ${options.scene}`);
  const page = await openPage(executable, options);
  try {
    await page.go(pathToFileURL(options.scene).href);
    if (await page.evaluate('typeof seek') !== 'function') throw new Error('The scene must define a global seek(t) function.');
    await mkdir(dirname(resolve(options.out)), { recursive: true });

    if (options.stills) {
      const files = [];
      for (const t of options.stills) { const file = options.out.replace(/\.\w+$/, `-${t}s.png`); await writeFile(file, await page.frame(t)); files.push(file); }
      return files;
    }

    const duration = options.duration ?? await page.evaluate('Number(window.duration) || 0');
    if (!(duration > 0)) throw new Error('Pass --duration or set window.duration in the scene.');
    const total = Math.max(1, Math.round(duration * options.fps));
    const encoder = spawn(options.ffmpeg, encoderArgs(options.out, options.fps), { stdio: ['pipe', 'inherit', 'inherit'] });
    const finished = new Promise((done, fail) => {
      encoder.once('error', (error) => fail(new Error(error.code === 'ENOENT' ? 'ffmpeg not found. Install it or use --ffmpeg.' : error.message)));
      encoder.once('close', (code) => (code === 0 ? done() : fail(new Error(`ffmpeg stopped with code ${code}.`))));
    });
    finished.catch(() => {});                                  // handled below, where it is awaited
    encoder.stdin.on('error', () => {});                       // a closed pipe always comes with an exit code
    try {
      for (let i = 0; i < total; i++) {
        const png = await page.frame(i / options.fps);
        if (!encoder.stdin.write(png)) await Promise.race([once(encoder.stdin, 'drain'), finished]);
        report(i + 1, total);
      }
      encoder.stdin.end();
      await finished;
    } catch (error) { encoder.kill(); throw error; }
    return [options.out];
  } finally { await page.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parse(process.argv.slice(2));
    if (options.help) console.log(HELP);
    else {
      const files = await render(options, (done, total) => { if (process.stderr.isTTY) process.stderr.write(`\r${done}/${total} frames${done === total ? '\n' : ''}`); });
      console.log(files.join('\n'));
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
