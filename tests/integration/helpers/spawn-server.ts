import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import net from 'node:net';

/** The checkout this test run lives in (tests/integration/helpers -> repo root). */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => res(port));
    });
  });
}

/** Spawn node (no shell, so the pid is the node process itself) in this checkout. */
export function spawnNode(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, args, { cwd: REPO_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Kill the child and its descendants; resolves once it has exited. */
export function killTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve();
  return new Promise(res => {
    child.once('exit', () => res());
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => { /* exit event resolves */ });
    } else {
      child.kill('SIGKILL');
    }
  });
}

export function endpointUser(): string {
  return process.env.BC_ENDPOINT_USER ?? 'bcmcp_endpoint';
}
