#!/usr/bin/env -S tsx

import { readFileSync, writeFileSync, mkdirSync, createWriteStream, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import archiver from 'archiver';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = resolve(repoRoot, 'manifest.json');
const packageJsonPath = resolve(repoRoot, 'package.json');
const iconPath = resolve(repoRoot, 'icon.png');
const readmePath = resolve(repoRoot, 'README.md');
const licensePath = resolve(repoRoot, 'LICENSE');
const outDir = resolve(repoRoot, 'dist-dxt');
const outPath = resolve(outDir, 'business-central-mcp.dxt');
/** The manifest that goes into the .dxt: manifest.json with package.json's version. */
const builtManifestPath = resolve(outDir, 'manifest.json');

/**
 * package.json is the only version source. The tracked manifest.json is never written and holds
 * the placeholder version 0.0.0: the build stamps the real version into its own copy under
 * dist-dxt/, so a build (and the unit suite, which runs one) leaves the working tree clean, and
 * the tracked file cannot fall behind a release.
 */
function writeBuiltManifest(): string {
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.version = pkg.version;
  mkdirSync(outDir, { recursive: true });
  writeFileSync(builtManifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return pkg.version;
}

function validateManifest(): void {
  try {
    execSync(`npx -y @anthropic-ai/dxt validate "${builtManifestPath}"`, {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  } catch (err) {
    console.error('[build-dxt] manifest validation failed');
    throw err;
  }
}

function ensurePrereqs(): void {
  for (const path of [manifestPath, iconPath, readmePath, licensePath]) {
    if (!existsSync(path)) {
      throw new Error(`[build-dxt] missing required file: ${path}`);
    }
  }
}

async function buildZip(): Promise<void> {
  await new Promise<void>((resolveZip, rejectZip) => {
    const output = createWriteStream(outPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', () => resolveZip());
    archive.on('warning', (err) => {
      if (err.code === 'ENOENT') console.warn(err);
      else rejectZip(err);
    });
    archive.on('error', rejectZip);
    archive.pipe(output);
    archive.file(builtManifestPath, { name: 'manifest.json' });
    archive.file(iconPath, { name: 'icon.png' });
    archive.file(readmePath, { name: 'README.md' });
    archive.file(licensePath, { name: 'LICENSE' });
    archive.finalize();
  });
}

/** `--validate-only` (npm run validate:dxt): stamp and validate the manifest, build no archive. */
const validateOnly = process.argv.includes('--validate-only');

async function main(): Promise<void> {
  ensurePrereqs();
  const version = writeBuiltManifest();
  validateManifest();
  if (validateOnly) {
    console.log(`[build-dxt] manifest valid for version ${version}`);
    return;
  }
  await buildZip();
  const sizeKb = (statSync(outPath).size / 1024).toFixed(1);
  console.log(`[build-dxt] wrote ${outPath} (${sizeKb} KB) for version ${version}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
