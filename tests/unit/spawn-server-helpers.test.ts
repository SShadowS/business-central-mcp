import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';
import { REPO_ROOT, freePort, spawnNode, killTree } from '../integration/helpers/spawn-server.js';

describe('spawn-server helpers', () => {
  it('REPO_ROOT is this checkout', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('business-central-mcp');
  });

  it('freePort returns bindable ports', async () => {
    for (const port of [await freePort(), await freePort()]) {
      expect(port).toBeGreaterThan(0);
      await new Promise<void>((resolve, reject) => {
        const s = net.createServer().once('error', reject).listen(port, () => s.close(() => resolve()));
      });
    }
  });

  it('killTree stops a running child', async () => {
    const child = spawnNode(['-e', 'setInterval(()=>{},1000)'], process.env);
    await killTree(child);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });
});
