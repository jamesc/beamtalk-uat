// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0

/**
 * A plain HTTP/1.1 client for a service under test on loopback (J3, ADR 0154 § 5).
 *
 * `node:http`, not `fetch`: it never reads a proxy from the environment, so a test that
 * points `HTTPS_PROXY` at a dead port (J3's offline step) still reaches its own service,
 * and nothing between the harness and the toolchain can answer for it.
 */
import { request } from 'node:http';
import { sleep } from './proc.ts';

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** One GET. Rejects on a connection error or after `timeoutMs`. */
export function httpGet(url: string, timeoutMs = 5_000): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'GET', agent: false, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error(`GET ${url}: no response in ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Poll `url` until it answers (any status), or `timeoutMs` passes. A service that has
 * printed its readiness banner may still be binding its port, so a refused connection is
 * retried; one that never answers is an error naming the last failure.
 */
export async function waitForHttp(url: string, opts: { timeoutMs?: number; intervalMs?: number } = {}): Promise<HttpResponse> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const intervalMs = opts.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let last = 'no attempt made';
  let attempts = 0;
  while (attempts === 0 || Date.now() < deadline) {
    attempts++;
    try {
      return await httpGet(url, Math.max(1_000, Math.min(5_000, deadline - Date.now())));
    } catch (e) {
      last = (e as Error).message;
    }
    await sleep(intervalMs);
  }
  throw new Error(`GET ${url}: nothing answered within ${timeoutMs} ms (${attempts} attempts; last: ${last})`);
}

/**
 * True only when the connection is REFUSED: nothing listens on `url`. A reset, a hang-up or
 * a timeout means something accepted the connection (a half-dead listener), so it is false.
 */
export async function refusesConnections(url: string, timeoutMs = 3_000): Promise<boolean> {
  try {
    await httpGet(url, timeoutMs);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ECONNREFUSED';
  }
}
