import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encoderArgs, parse, render } from '../scene-render.mjs';

const dir = mkdtempSync(join(tmpdir(), 'scene-test-'));
const scene = (name, script) => { const file = join(dir, name); writeFileSync(file, `<!doctype html><body style="margin:0"><script>${script}</script>`); return file; };
const ready = (process.env.CHROME_PATH || existsSync('/usr/bin/google-chrome') || existsSync('/Applications/Google Chrome.app')) && spawnSync('ffmpeg', ['-version']).status === 0;
const real = { skip: ready ? false : 'needs Chrome and ffmpeg' };

test('options are read and checked', () => {
  const o = parse(['a.html', '-d', '2.5', '-s', '640x360', '-r', '25', '-o', 'x.webm']);
  assert.deepEqual([o.duration, o.width, o.height, o.fps, o.out], [2.5, 640, 360, 25, 'x.webm']);
  assert.deepEqual(parse(['a.html', '--stills', '0,1.5']).stills, [0, 1.5]);
  for (const bad of [[], ['a.html', '-s', '641x360'], ['a.html', '-o', 'x.avi'], ['a.html', '-d', '0'], ['a.html', '--stills', '1,,2']]) assert.throws(() => parse(bad));
});

test('gif gets its own palette', () => assert.ok(encoderArgs('a.gif', 12).some((a) => a.includes('palettegen'))));

test('frame count, size and the time of each frame', real, async () => {
  // gray level = frame number, so the video can be read back
  const out = join(dir, 'gray.mp4');
  await render({ ...parse([scene('gray.html', 'window.duration = 0.5; window.seek = (t) => { const v = Math.round(t * 20) * 20; document.body.style.background = `rgb(${v},${v},${v})`; }'), '-r', '20', '-s', '64x48']), out });
  const raw = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'gray', '-vf', 'scale=in_range=tv:out_range=pc', '-']);
  assert.equal(raw.length, 10 * 64 * 48);
  for (let i = 0; i < 10; i++) assert.ok(Math.abs(raw[i * 64 * 48 + 1000] - i * 20) <= 4, `frame ${i} is ${raw[i * 64 * 48 + 1000]}`);
});

test('async seek is awaited, and stills are PNG', real, async () => {
  const file = scene('late.html', 'window.seek = async () => { await new Promise((r) => setTimeout(r, 60)); document.body.style.background = "#000"; }');
  const [png] = await render({ ...parse([file, '-s', '32x32', '--stills', '1']), out: join(dir, 'late.mp4') });
  assert.equal(readFileSync(png).toString('latin1', 1, 4), 'PNG');
  assert.equal(execFileSync('ffmpeg', ['-loglevel', 'error', '-i', png, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])[0], 0);
});

test('errors in the scene are reported', real, async () => {
  const run = (file) => render({ ...parse([file, '-d', '1', '-s', '32x32']), out: join(dir, 'x.mp4') });
  await assert.rejects(run(scene('none.html', '')), /must define a global seek/);
  await assert.rejects(run(scene('broken.html', 'window.seek = () => { nope(); }')), /nope is not defined/);
  await assert.rejects(render({ ...parse([scene('ok.html', 'window.seek = () => {}'), '-d', '1', '-s', '32x32', '--ffmpeg', '/no/ffmpeg']), out: join(dir, 'x.mp4') }), /ffmpeg not found/);
});
