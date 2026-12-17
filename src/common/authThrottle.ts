import { HttpException, HttpStatus } from '@nestjs/common';
import type { Request } from 'express';

const HITS = new Map<string, { n: number; reset: number }>();
const MAX_KEYS = 5000;

/** Socket address only. Do not trust X-Forwarded-For (the proxy hop count is unknown). */
export function clientAddress(req: Request): string {
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

export function throttleKey(key: string, limit: number, windowMs: number): void {
  const now = Date.now();
  if (HITS.size > MAX_KEYS) {
    for (const [k, row] of HITS) {
      if (row.reset < now) HITS.delete(k);
      if (HITS.size <= MAX_KEYS) break;
    }
    while (HITS.size > MAX_KEYS) {
      const oldest = HITS.keys().next().value;
      if (!oldest) break;
      HITS.delete(oldest);
    }
  }

  const row = HITS.get(key);
  if (!row || row.reset < now) {
    HITS.set(key, { n: 1, reset: now + windowMs });
    return;
  }
  row.n += 1;
  if (row.n > limit) {
    throw new HttpException(
      'Terlalu banyak percobaan. Coba lagi nanti.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
