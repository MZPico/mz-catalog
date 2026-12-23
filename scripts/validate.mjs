#!/usr/bin/env node
// Validate every titles/<slug>/ folder: schema, file references, MZF
// sanity. Exit code 1 on any error. Warnings never fail the run.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import YAML from 'yaml';
import {
  TITLES_DIR, SCHEMA_PATH, SLUG_RE, SCREENSHOT_EXTENSIONS,
  MZF_HEADER_SIZE, MZF_ATTRIBUTES, parseMzfHeader, listTitleSlugs,
} from './lib/catalog.mjs';

const schema = JSON.parse(await readFile(SCHEMA_PATH, 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strictRequired: false });
const validateMeta = ajv.compile(schema);

let errors = 0;
let warnings = 0;
const noScreenshots = [];
const fail = (slug, msg) => { errors++; console.error(`  ERROR  ${slug}: ${msg}`); };
const warn = (slug, msg) => { warnings++; console.warn(`  warn   ${slug}: ${msg}`); };

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

async function checkTitle(slug) {
  const dir = path.join(TITLES_DIR, slug);
  if (!SLUG_RE.test(slug)) fail(slug, `folder name must match ${SLUG_RE} (lowercase, digits, hyphens)`);

  // --- meta.yaml
  const metaPath = path.join(dir, 'meta.yaml');
  if (!(await exists(metaPath))) return fail(slug, 'meta.yaml is missing');
  let meta;
  try {
    meta = YAML.parse(await readFile(metaPath, 'utf8'));
  } catch (err) {
    return fail(slug, `meta.yaml does not parse: ${err.message}`);
  }
  if (!validateMeta(meta)) {
    for (const e of validateMeta.errors) {
      const where = e.instancePath || '(root)';
      const extra = e.keyword === 'additionalProperty' || e.params?.additionalProperty
        ? ` (${e.params.additionalProperty})` : e.params?.allowedValues ? ` [${e.params.allowedValues.join(', ')}]` : '';
      fail(slug, `meta.yaml ${where} ${e.message}${extra}`);
    }
    return; // file checks below depend on a well-formed files[]
  }
  // --- rooms.build must be the browser build's BUILD_ID (its page says it: <meta name="bombernet-build">,
  // written by BomberNet's tools/build_web.py), else Join would meet BUILD MISMATCH in every room
  if (meta.rooms && meta.play) {
    const page = path.join(TITLES_DIR, '..', 'site', 'public', meta.play, 'index.html');
    const html = await readFile(page, 'utf8').catch(() => '');
    const tag = html.match(/<meta[^>]*\bname=["']?bombernet-build\b[^>]*>/)?.[0] ?? '';   // (attributes in any order)
    const m = tag.match(/\bcontent=["']?(?:0x)?([0-9a-fA-F]+)/);
    if (!m) warn(slug, `rooms.build: ${meta.play}index.html does not say its build (an older page?): check it by hand`);
    else if (parseInt(m[1], 16) !== meta.rooms.build) {
      fail(slug, `rooms.build is ${meta.rooms.build}, but the browser build at ${meta.play} is 0x${m[1]} (${parseInt(m[1], 16)})`);
    }
    // ... and the permanent rooms' build in both relay Workers' vars (RELAY_PERMANENT_BUILD), bumped with it
    for (const cfg of ['wrangler.relay.jsonc', 'wrangler.relay.staging.jsonc']) {
      const text = await readFile(path.join(TITLES_DIR, '..', cfg), 'utf8').catch(() => '');
      const v = text.match(/"RELAY_PERMANENT_BUILD"\s*:\s*"(\d+)"/);
      if (!v) warn(slug, `${cfg}: no RELAY_PERMANENT_BUILD (the permanent rooms take the code's default)`);
      else if (Number(v[1]) !== meta.rooms.build) fail(slug, `${cfg}: RELAY_PERMANENT_BUILD is ${v[1]}, rooms.build ${meta.rooms.build}`);
    }
  }


  // --- warp: what the schema's pattern cannot say (ranges, counts); the emulator refuses the rest
  (meta.warp?.until ?? []).forEach((step, i) => {
    const pcs = [...step.matchAll(/pc\s*==\s*(\w+)/g)].map((m) => Number(m[1]));
    const mems = [...step.matchAll(/\[\s*(\w+)\s*\](?:\s*&\s*(\w+))?\s*[!=]=\s*(\w+)/g)];
    if (pcs.length > 1) fail(slug, `warp.until[${i}]: more than one pc test`);
    if (mems.length > 4) fail(slug, `warp.until[${i}]: more than four memory tests`);
    if (pcs.some((a) => a > 0xffff)) fail(slug, `warp.until[${i}]: pc beyond 0xFFFF`);
    for (const [, a, m, v] of mems) {
      if (Number(a) > 0xffff) fail(slug, `warp.until[${i}]: address ${a} beyond 0xFFFF`);
      if ((m !== undefined && Number(m) > 0xff) || Number(v) > 0xff) fail(slug, `warp.until[${i}]: a byte value beyond 0xFF`);
    }
  });

  // --- referenced files
  const listed = new Set();
  for (const f of meta.files) {
    if (listed.has(f.path)) fail(slug, `files[]: "${f.path}" listed twice`);
    listed.add(f.path);
    const abs = path.join(dir, f.path);
    if (!(await exists(abs))) { fail(slug, `files[]: "${f.path}" does not exist`); continue; }
    const buf = await readFile(abs);
    const isDisk = f.path.toLowerCase().endsWith('.dsk');
    if (isDisk !== (f.kind === 'disk')) {
      fail(slug, `${f.path}: kind "disk" and the .dsk extension go together (a tape image is standard/turbo/alt-dump)`);
      continue;
    }
    if (isDisk) {
      // Floppy images are CPC/EDSK containers — what the emulator and the card mount.
      const magic = buf.subarray(0, 34).toString('latin1');
      if (!/^(EXTENDED CPC DSK File|MV - CPCEMU)/.test(magic)) {
        fail(slug, `${f.path}: not a CPC/EDSK floppy image (starts with "${magic.slice(0, 21).replace(/[^\x20-\x7e]/g, '.')}")`);
      }
      continue;
    }
    if (buf.length < MZF_HEADER_SIZE) { fail(slug, `${f.path}: shorter than a 128-byte MZF header`); continue; }
    const h = parseMzfHeader(buf);
    if (!(h.attribute in MZF_ATTRIBUTES)) warn(slug, `${f.path}: unusual MZF attribute 0x${h.attribute.toString(16)}`);
    const expected = MZF_HEADER_SIZE + h.dataSize;
    const extra = buf.length - expected;
    // The legacy pipeline padded files to 128/512-byte boundaries — benign.
    const isPadding = extra > 0 && extra < 512 && (buf.length % 128 === 0 || buf.length % 512 === 0);
    if (buf.length !== expected && !isPadding) {
      warn(slug, `${f.path}: header declares ${h.dataSize} data bytes (file would be ${expected}), actual file is ${buf.length} bytes — trailing data?`);
    }
  }

  // --- the same title on other machines (ports[]): their files must exist, once
  const extras = new Set();
  for (const x of meta.ports ?? []) {
    for (const f of x.files ?? []) {
      if (extras.has(f.path)) fail(slug, `ports[]: "${f.path}" listed twice`);
      extras.add(f.path);
      if (!(await exists(path.join(dir, f.path)))) fail(slug, `ports[]: "${f.path}" does not exist`);
    }
  }

  // --- folder contents: no orphans, nothing unexpected
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = entry.name;
    if (name === 'meta.yaml' || name === 'README.md') continue;
    if (entry.isDirectory()) {
      if (name === 'screenshots') continue;
      fail(slug, `unexpected directory "${name}" (only screenshots/ is allowed)`);
      continue;
    }
    if (extras.has(name)) continue;          // another machine's file (ports[])
    if (/\.(mzf|dsk)$/i.test(name)) {
      if (!listed.has(name)) fail(slug, `"${name}" is not listed in meta.yaml files[]`);
      continue;
    }
    fail(slug, `unexpected file "${name}"`);
  }

  // --- screenshots
  const shotsDir = path.join(dir, 'screenshots');
  if (await exists(shotsDir)) {
    const shots = await readdir(shotsDir, { withFileTypes: true });
    if (shots.length === 0) warn(slug, 'screenshots/ is empty');
    for (const s of shots) {
      const ext = path.extname(s.name).toLowerCase();
      if (!s.isFile() || !SCREENSHOT_EXTENSIONS.has(ext)) fail(slug, `screenshots/${s.name}: only image files (${[...SCREENSHOT_EXTENSIONS].join(', ')}) are allowed`);
      else if (!/^[a-z0-9][a-z0-9._-]*$/.test(s.name)) fail(slug, `screenshots/${s.name}: use lowercase letters, digits, ".", "_" or "-" in file names`);
    }
  } else {
    noScreenshots.push(slug);
  }
}

const slugs = await listTitleSlugs();
if (slugs.length === 0) { console.error('titles/ contains no titles'); process.exit(1); }
console.log(`Validating ${slugs.length} title(s) in ${path.relative(process.cwd(), TITLES_DIR) || '.'} …`);
for (const slug of slugs) await checkTitle(slug);
if (noScreenshots.length) {
  warnings++;
  console.warn(`  warn   ${noScreenshots.length} title(s) have no screenshots yet`);
}

console.log(`${errors} error(s), ${warnings} warning(s)`);
process.exit(errors ? 1 : 0);
