#!/usr/bin/env node
/**
 * Build standalone programs for Linux and Windows with Node.js SEA
 * (single executable application). The web page is inside the program.
 *
 * First run: npm install (only the build tools are needed).
 * Usage: node scripts/build-sea.mjs [targets...]
 * Targets: linux-x64 linux-arm64 win-x64 win-arm64
 * Output: build/twitch-drops-* and build/SHA256SUMS.txt
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = path.join(ROOT, 'build');
const CACHE = path.join(BUILD, 'cache');
const NODE_VERSION = process.env.SEA_NODE_VERSION || process.version;
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const TARGETS = {
  'linux-x64': { ext: 'tar.xz', node: `node-${NODE_VERSION}-linux-x64/bin/node`, out: 'twitch-drops-linux-x64' },
  'linux-arm64': { ext: 'tar.xz', node: `node-${NODE_VERSION}-linux-arm64/bin/node`, out: 'twitch-drops-linux-arm64' },
  'win-x64': { ext: 'zip', node: `node-${NODE_VERSION}-win-x64/node.exe`, out: 'twitch-drops-windows-x64.exe' },
  'win-arm64': { ext: 'zip', node: `node-${NODE_VERSION}-win-arm64/node.exe`, out: 'twitch-drops-windows-arm64.exe' },
};

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

function download(target) {
  const { ext } = TARGETS[target];
  const name = `node-${NODE_VERSION}-${target}.${ext}`;
  const file = path.join(CACHE, name);
  if (!fs.existsSync(file)) {
    console.log(`Downloading ${name} ...`);
    run('curl', ['-fL', '--retry', '3', '-o', `${file}.part`, `https://nodejs.org/dist/${NODE_VERSION}/${name}`]);
    fs.renameSync(`${file}.part`, file);
  }
  const dir = path.join(CACHE, `node-${NODE_VERSION}-${target}`);
  if (!fs.existsSync(dir)) {
    if (ext === 'zip') run('unzip', ['-q', '-o', file, '-d', CACHE]);
    else run('tar', ['-xJf', file, '-C', CACHE]);
  }
  return path.join(CACHE, TARGETS[target].node);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const requested = process.argv.slice(2);
const targets = requested.length ? requested : Object.keys(TARGETS);
for (const name of targets) {
  if (!TARGETS[name]) {
    console.error(`Unknown target: ${name}. Use: ${Object.keys(TARGETS).join(', ')}`);
    process.exit(1);
  }
}

fs.mkdirSync(CACHE, { recursive: true });

// 1. Bundle all source files into one CommonJS file.
const esbuild = await import('esbuild');
const bundle = path.join(BUILD, 'bundle.cjs');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'bin', 'twitch-drops.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: bundle,
  legalComments: 'none',
  logLevel: 'warning',
});
console.log(`Bundle: ${bundle}`);

// 2. Make the SEA preparation blob with the web page as an asset.
const config = path.join(BUILD, 'sea-config.json');
const blob = path.join(BUILD, 'sea-prep.blob');
fs.writeFileSync(config, JSON.stringify({
  main: bundle,
  output: blob,
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
  assets: { 'ui.html': path.join(ROOT, 'src', 'ui.html') },
}, null, 2));
run(process.execPath, ['--experimental-sea-config', config], { cwd: ROOT });
if (!fs.existsSync(blob)) throw new Error('SEA blob was not created');
console.log(`Blob: ${blob} (${fs.statSync(blob).size} bytes)`);

// 3. Inject the blob into the Node.js binary of each target.
const postject = (await import('postject')).default;
for (const target of targets) {
  const out = path.join(BUILD, TARGETS[target].out);
  fs.copyFileSync(download(target), out);
  await postject.inject(out, 'NODE_SEA_BLOB', fs.readFileSync(blob), { sentinelFuse: FUSE });
  if (target.startsWith('linux')) fs.chmodSync(out, 0o755);
  const size = (fs.statSync(out).size / 1024 / 1024).toFixed(1);
  console.log(`Built ${out} (${size} MB)`);
}

// 4. Write checksums for the built files.
const lines = targets
  .map((t) => TARGETS[t].out)
  .filter((f) => fs.existsSync(path.join(BUILD, f)))
  .map((f) => `${sha256(path.join(BUILD, f))}  ${f}`);
fs.writeFileSync(path.join(BUILD, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
console.log(`Checksums: ${path.join(BUILD, 'SHA256SUMS.txt')}`);
