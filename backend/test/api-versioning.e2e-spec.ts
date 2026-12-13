import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, startApp } from './e2e-app.js';

describe('alias API /v1 (e2e)', () => {
  let app: INestApplication<Server>;

  beforeAll(async () => {
    app = await startApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('sert la même route sous le chemin versionné et le chemin historique', async () => {
    const versionnee = await api(app).post('/v1/users/signup').send({});
    const historique = await api(app).post('/users/signup').send({});

    expect(versionnee.status).toBe(400);
    expect(historique.status).toBe(400);
    expect(versionnee.body.message).toEqual(historique.body.message);
  });
});
