import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as esbuild from 'esbuild';

const outdir = mkdtempSync(join(tmpdir(), 'drawnext-v07-test-'));

await esbuild.build({
  entryPoints: {
    packRelease: 'src/drawio/packRelease.ts',
    zipReader: 'src/drawio/zipReader.ts',
    dot: 'src/renderers/dotRenderer.ts',
    wavedrom: 'src/renderers/wavedromRenderer.ts',
    edges: 'src/webview/edges.js',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  outdir,
  outExtension: { '.js': '.mjs' },
  logLevel: 'silent',
});

process.on('exit', () => rmSync(outdir, { recursive: true, force: true }));

const load = (name) => import(join(outdir, `${name}.mjs`));
const { isNewerVersion, resolveLatestPack } = await load('packRelease');
const { extractWebappZipEntries } = await load('zipReader');
const { darkenGraphvizSvg, readableOnDark, renderDotToSvgOffline } = await load('dot');
const { renderWaveDromToSvg } = await load('wavedrom');
const { curvedPath, orthogonalPath } = await load('edges');

const page = vm.createContext({});
vm.runInContext(readFileSync('media/shared/raster.js', 'utf8'), page);
const { safeScale, toPng } = page.DrawNextRaster;

/** Uncompressed ZIP; checksums are zero, which the reader takes as "not recorded". */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('PNG export scales huge diagrams down to what a canvas can hold and rejects empty images', () => {
  assert.equal(safeScale(800, 600, 4), 4);
  for (const [w, h] of [[101937, 862], [40000, 40000], [70000, 70000], [65535, 1]]) {
    const scale = safeScale(w, h, 2);
    const [cw, ch] = [Math.ceil(w * scale), Math.ceil(h * scale)];
    assert.ok(scale > 0 && scale < 2, `${w}x${h}: ${scale}`);
    assert.ok(cw <= 65535 && ch <= 65535 && cw * ch <= 268435456, `${w}x${h}: ${cw}x${ch}`);
  }
  assert.throws(() => toPng({ toDataURL: () => 'data:,' }, 'too large'), /too large/);
  assert.equal(toPng({ toDataURL: () => 'data:image/png;base64,AA==' }, 'x'), 'data:image/png;base64,AA==');
});

test('the offline pack comes from the source archive of the latest draw.io release', async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, statusText: 'OK', url: 'https://github.com/jgraph/drawio/releases/tag/v33.0.9' });
    assert.deepEqual(await resolveLatestPack(AbortSignal.timeout(1000)), {
      url: 'https://github.com/jgraph/drawio/archive/refs/tags/v33.0.9.zip',
      version: '33.0.9',
    });
    globalThis.fetch = async () => ({ ok: true, status: 200, statusText: 'OK', url: 'https://github.com/login' });
    await assert.rejects(resolveLatestPack(AbortSignal.timeout(1000)));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(isNewerVersion('33.0.10', '33.0.9'));
  assert.ok(isNewerVersion('34.0', '33.9.9'));
  assert.ok(!isNewerVersion('33.0.9', '33.0.9'));
  assert.ok(!isNewerVersion('33.0', '33.0.0'));
  assert.ok(!isNewerVersion('32.9.9', '33.0.0'));
});

test('only the web app of a draw.io source archive is installed, without server files', () => {
  const root = 'drawio-33.0.9/src/main';
  const entries = extractWebappZipEntries(
    zip({
      'drawio-33.0.9/README.md': 'readme',
      [`${root}/java/Main.java`]: 'class Main {}',
      [`${root}/webapp/index.html`]: '<!DOCTYPE html>',
      [`${root}/webapp/js/app.min.js`]: 'app()',
      [`${root}/webapp/WEB-INF/web.xml`]: '<web-app/>',
      [`${root}/webapp/META-INF/context.xml`]: '<Context/>',
    }),
  );
  assert.deepEqual(entries.map((e) => e.relativePath).sort(), ['index.html', 'js/app.min.js']);
});

test('DOT diagrams get a dark version that keeps the colours of the source readable', () => {
  const src = 'digraph { a [fillcolor="#c8e6c9"]; b [color=black]; a -> b [color="#333333"]; }';
  const light = renderDotToSvgOffline(src);
  const dark = renderDotToSvgOffline(src, { dark: true });
  assert.match(light, /<rect width="100%" height="100%" fill="#ffffff"\/>/);
  assert.doesNotMatch(dark, /#ffffff/);
  assert.match(dark, /fill="#c8e6c9"/);
  assert.match(dark, /fill="#1d1d1f">a</, 'dark text on the light fill');
  assert.match(dark, /fill="#f5f5f7">b</);
  assert.doesNotMatch(dark, /stroke="(?:black|#333333)"/);

  assert.equal(readableOnDark('#c8e6c9'), '#c8e6c9');
  assert.equal(readableOnDark('none'), 'none');
  assert.notEqual(readableOnDark('navy'), 'navy');

  const graphviz = `<svg><g id="graph0" class="graph"><g id="node1" class="node"><title>a</title><ellipse fill="#c8e6c9" stroke="#8e8e93"/><text fill="#f5f5f7">a</text></g><g id="node2" class="node"><title>b</title><ellipse fill="none" stroke="black"/><text fill="#f5f5f7">b</text></g></g></svg>`;
  const adapted = darkenGraphvizSvg(graphviz);
  assert.match(adapted, /<ellipse fill="#c8e6c9"[^>]*\/><text fill="#1d1d1f">a/);
  assert.match(adapted, /<text fill="#f5f5f7">b/);
  assert.doesNotMatch(adapted, /"black"/);
});

test('every WaveDrom colour has a dark counterpart', () => {
  const samples = [
    '{ "signal": [ {"name":"clk","wave":"p..Pn"}, ["group", {"name":"bus","wave":"x=23456789z","data":["a","b"],"node":".a.b"}], {}, {"name":"gap","wave":"01|0u.d"} ], "edge": ["a~>b t"], "head": {"text":"T"}, "foot": {"text":"F"} }',
    `{ "reg": [${[0, 1, 2, 3, 4, 5, 6, 7].map((n) => `{"bits": 4, "name": "f${n}", "type": ${n}, "attr": "x"}`).join(',')}] }`,
  ];
  for (const src of samples) {
    const used = (svg) => new Set([...svg.matchAll(/ (?:fill|stroke)="(#[0-9a-f]{6})"/g)].map((m) => m[1]));
    const light = used(renderWaveDromToSvg(src));
    const dark = used(renderWaveDromToSvg(src, { dark: true }));
    assert.ok(light.size > 3);
    assert.deepEqual([...light].filter((c) => dark.has(c)), []);
  }
});

test('line styles draw the same route with sharp corners or as a smooth curve', () => {
  const route = [[0, 0], [0, 40], [60, 40], [60, 100]].map(([x, y]) => ({ x, y }));
  const sharp = orthogonalPath(route);
  const curve = curvedPath(route);
  assert.doesNotMatch(sharp, /[CQ]/);
  assert.match(curve, /C/);
  for (const path of [sharp, curve]) {
    const numbers = path.match(/-?[\d.]+/g).map(Number);
    assert.deepEqual([...numbers.slice(0, 2), ...numbers.slice(-2)], [0, 0, 60, 100]);
  }
});

test('every translated text used in the source has a Chinese version', () => {
  const dict = JSON.parse(readFileSync('l10n/bundle.l10n.zh-cn.json', 'utf8'));
  const files = readdirSync('src', { recursive: true }).filter((f) => String(f).endsWith('.ts'));
  const missing = new Set();
  for (const f of files) {
    const text = readFileSync(join('src', String(f)), 'utf8');
    for (const m of text.matchAll(/\b(?:t|tr)\(\s*'((?:[^'\\]|\\.)+)'/g)) {
      const key = m[1].replace(/\\'/g, "'");
      if (!(key in dict)) missing.add(key);
    }
  }
  assert.deepEqual([...missing], []);
});
