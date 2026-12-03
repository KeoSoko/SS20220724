import express from 'express';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequestBodyParser } from './request-body-parser';

describe('request body limits', () => {
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    const app = express();
    app.use(createRequestBodyParser('1mb', '25mb'));
    app.use((req, res) => res.json({ length: req.body.imageData?.length, raw: (req as any).rawBody?.toString(), value: req.body.value }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  const request = (path: string, body: string, method = 'POST', type = 'application/json') => fetch(origin + path, {
    method,
    headers: { 'content-type': type },
    body,
  });

  it('accepts a large attachment body, including an existing URL with query and trailing slash', async () => {
    const imageData = 'x'.repeat(2 * 1024 * 1024);
    for (const path of ['/api/receipts/42/attach-image', '/API/receipts/42/attach-image/?v=1']) {
      const response = await request(path, JSON.stringify({ imageData }));
      expect(response.status).toBe(200);
      expect((await response.json()).length).toBe(imageData.length);
    }
  });

  it('keeps the normal limit on other paths and methods', async () => {
    const body = JSON.stringify({ imageData: 'x'.repeat(2 * 1024 * 1024) });
    for (const [path, method] of [
      ['/api/receipts/42', 'POST'],
      ['/api/receipts/42/attach-image/extra', 'POST'],
      ['/api/receipts/not-an-id/attach-image', 'POST'],
      ['/api/receipts/42/attach-image', 'PATCH'],
    ]) {
      expect((await request(path, body, method)).status).toBe(413);
    }
    expect((await request('/api/receipts/scan', body)).status).toBe(200);
  });

  it('still enforces the upload limit', async () => {
    const body = JSON.stringify({ imageData: 'x'.repeat(25 * 1024 * 1024) });
    expect((await request('/api/receipts/42/attach-image', body)).status).toBe(413);
  });

  it('preserves raw webhook JSON and form parsing', async () => {
    const raw = '{ "value" : "signed payload" }';
    const webhook = await request('/api/billing/paystack/webhook', raw);
    expect(await webhook.json()).toMatchObject({ raw, value: 'signed payload' });
    const form = await request('/api/login', 'value=hello', 'POST', 'application/x-www-form-urlencoded');
    expect(await form.json()).toMatchObject({ value: 'hello' });
  });
});
