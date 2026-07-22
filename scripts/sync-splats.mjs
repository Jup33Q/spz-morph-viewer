/**
 * Sync .spz point clouds from a local source dir into the viewer.
 *
 *  1. Scans the source dir (top level) for *.spz files.
 *  2. Copies new / changed files into public/splats/ (compares by size).
 *  3. Regenerates the MODELS list in src/App.tsx from whatever is now
 *     in public/splats/, so the viewer picks them up on next reload.
 *
 * The source dir is configured via the SPZ_SOURCE_DIR environment
 * variable (see README). If it is not set, the sync is skipped and the
 * viewer keeps whatever is already in public/splats/.
 *
 * Files that only exist locally in public/splats/ are kept as-is.
 *
 * Run: npm run sync:splats
 */
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SOURCE_DIR = process.env.SPZ_SOURCE_DIR;
const SPLATS_DIR = join(import.meta.dirname, '..', 'public', 'splats');
const APP_TSX = join(import.meta.dirname, '..', 'src', 'App.tsx');

/** 'ComfyUI_00007.spz' -> 'Splat 07', anything else -> basename w/o ext */
function displayName(file) {
  const m = file.match(/(\d+)\.spz$/i);
  if (m) return `Splat ${m[1].replace(/^0+(?=\d)/, '').padStart(2, '0')}`;
  return file.replace(/\.spz$/i, '');
}

async function listSpz(dir) {
  try {
    return (await readdir(dir)).filter((f) => f.toLowerCase().endsWith('.spz')).sort();
  } catch {
    return null;
  }
}

// --- 1+2: copy new/changed files ---
if (!SOURCE_DIR) {
  console.log('SPZ_SOURCE_DIR not set; skipping sync (using existing public/splats/).');
  process.exit(0);
}
const source = await listSpz(SOURCE_DIR);
if (!source) {
  console.error(`Source dir not found or unreadable: ${SOURCE_DIR}`);
  process.exit(1);
}
await mkdir(SPLATS_DIR, { recursive: true });

let copied = 0;
for (const f of source) {
  const src = join(SOURCE_DIR, f);
  const dst = join(SPLATS_DIR, f);
  const srcSize = (await stat(src)).size;
  let dstSize = -1;
  try {
    dstSize = (await stat(dst)).size;
  } catch { /* missing */ }
  if (srcSize !== dstSize) {
    await copyFile(src, dst);
    console.log(`  copied  ${f}  (${(srcSize / 1e6).toFixed(1)} MB)`);
    copied++;
  }
}
if (copied === 0) console.log('  no new or changed .spz files');

// --- 3: regenerate MODELS in src/App.tsx from public/splats ---
const local = (await listSpz(SPLATS_DIR)) ?? [];
if (local.length === 0) {
  console.error(`No .spz files in ${SPLATS_DIR}; MODELS left unchanged`);
  process.exit(1);
}
const modelsTs =
  'const MODELS = [\n' +
  local.map((f) => `  { name: '${displayName(f)}', url: 'splats/${f}' },`).join('\n') +
  '\n];';

const app = await readFile(APP_TSX, 'utf8');
if (!/const MODELS = \[[\s\S]*?\];/.test(app)) {
  console.error('Could not find the MODELS array in src/App.tsx; not updated');
  process.exit(1);
}
const replaced = app.replace(/const MODELS = \[[\s\S]*?\];/, modelsTs);
if (replaced !== app) {
  await writeFile(APP_TSX, replaced);
}

console.log(`\n${source.length} file(s) in source, ${copied} copied, MODELS now lists ${local.length}:`);
for (const f of local) console.log(`  ${displayName(f).padEnd(10)} <- ${f}`);
