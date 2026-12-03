import express from 'express';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { createApiRateLimiter } from './api-rate-limit';
import { createRequestBodyParser } from './request-body-parser';

it('shares the upload budget across route variants and rate limits before parsing', async () => {
  const app = express();
  app.use(createApiRateLimiter({ windowMs: 60_000, auth: 1, upload: 2, search: 1, general: 10 }));
  app.use(createRequestBodyParser('1kb', '4kb'));
  app.use((_req, res) => res.sendStatus(204));

  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');

    const send = (path: string, body: string, method = 'POST') => fetch(
      `http://127.0.0.1:${address.port}${path}`,
      { method, headers: { 'content-type': 'application/json' }, body },
    );
    const largeBody = JSON.stringify({ imageData: 'x'.repeat(2048) });

    expect((await send('/api/receipts/42/attach-image', largeBody, 'PATCH')).status).toBe(413);
    expect((await send('/api/receipts/42/attach-image', largeBody)).status).toBe(204);
    expect((await send('/API/Receipts/43/Attach-Image/?v=1', largeBody)).status).toBe(204);
    // Malformed JSON would return 400 if it reached the parser.
    expect((await send('/Api/RECEIPTS/44/attach-image/', '{')).status).toBe(429);
    expect((await send('/api/receipts/scan', '{}')).status).toBe(429);
    expect((await send('/api/receipts/42', '{}', 'PATCH')).status).toBe(204);
    expect((await send('/API/Login/', '{}')).status).toBe(204);
    expect((await send('/api/login', '{}')).status).toBe(429);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
