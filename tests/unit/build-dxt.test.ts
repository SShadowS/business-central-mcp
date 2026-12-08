import { describe, it, expect, beforeAll } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const dxtPath = resolve(repoRoot, 'dist-dxt/business-central-mcp.dxt');
const builtManifestPath = resolve(repoRoot, 'dist-dxt/manifest.json');
const manifestPath = resolve(repoRoot, 'manifest.json');
const packageJsonPath = resolve(repoRoot, 'package.json');

describe('build-dxt', () => {
  let trackedManifestBefore: string;

  beforeAll(() => {
    trackedManifestBefore = readFileSync(manifestPath, 'utf8');
    execSync('npm run build:dxt', { cwd: repoRoot, stdio: 'inherit' });
  }, 60_000); // hookTimeout: build:dxt spawns `npx @anthropic-ai/dxt validate`, slow on cold cache

  it('produces dist-dxt/business-central-mcp.dxt', () => {
    expect(existsSync(dxtPath)).toBe(true);
  });

  it('produces a non-trivial artifact (>1KB)', () => {
    expect(statSync(dxtPath).size).toBeGreaterThan(1024);
  });

  it('packages a manifest stamped with the package.json version', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    const built = JSON.parse(readFileSync(builtManifestPath, 'utf8'));
    expect(built.version).toBe(pkg.version);
  });

  it('leaves the tracked manifest.json untouched', () => {
    expect(readFileSync(manifestPath, 'utf8')).toBe(trackedManifestBefore);
  });

  it('keeps the placeholder version in the tracked manifest.json (the build stamps the real one)', () => {
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).version).toBe('0.0.0');
  });
});
