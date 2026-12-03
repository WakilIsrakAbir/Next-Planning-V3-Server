import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/app.js';
import { QTY_SETUP_DEFAULTS } from '../src/constants/qty-setup-defaults.js';
import { PlanningSetting } from '../src/models/PlanningSetting.model.js';
import { User } from '../src/models/User.model.js';
import { createTestUser, requestJson, startApp, type RunningApp } from './helpers/http.js';
import { clearCollections, closeTestDb, openTestDb } from './helpers/local-mongo.js';

const DB = 'v3t_qty_setup_http';
let server: RunningApp;

const tokens = { admin: '', editor: '', viewer: '' };
const get = (token: string) => requestJson(server.baseUrl, 'GET', '/api/qty-setup', token);
const put = (token: string, body: unknown) => requestJson(server.baseUrl, 'PUT', '/api/qty-setup', token, body);

beforeAll(async () => {
  await openTestDb(DB, [PlanningSetting, User]);
  server = await startApp(app);
});

afterAll(async () => {
  await server.close();
  await closeTestDb();
});

beforeEach(async () => {
  await clearCollections(['planningsettings', 'users']);
  tokens.admin = await createTestUser('Admin', 'v3t_qs_admin');
  tokens.editor = await createTestUser('Planner', 'v3t_qs_editor', {
    menus: { dataManagement: { planCheckList: true } },
  });
  tokens.viewer = await createTestUser('Viewer', 'v3t_qs_viewer');
});

describe('GET and PUT /api/qty-setup', () => {
  it('requires authentication on both endpoints', async () => {
    expect((await fetch(`${server.baseUrl}/api/qty-setup`)).status).toBe(401);
    expect((await fetch(`${server.baseUrl}/api/qty-setup`, { method: 'PUT' })).status).toBe(401);
  });

  it('lets any signed-in user read defaults and allows only authorized editors to save', async () => {
    const view = await get(tokens.viewer);
    expect(view.status).toBe(200);
    expect(view.body.items).toEqual(QTY_SETUP_DEFAULTS);
    expect(view.body.canEdit).toBe(false);

    const forbidden = await put(tokens.viewer, { items: QTY_SETUP_DEFAULTS, version: 1 });
    expect(forbidden).toEqual({
      status: 403,
      body: { code: 'PERMISSION', message: 'Access forbidden: Plan Check List permission required.' },
    });

    const updated = QTY_SETUP_DEFAULTS.map((t, i) => (i === 0 ? { ...t, knitStart: 5 } : t));
    const saved = await put(tokens.editor, { items: updated, version: 1 });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(2);
    expect(saved.body.items[0].knitStart).toBe(5);

    const bad = await put(tokens.admin, { items: [{ ...updated[0], fromKg: 500, toKg: 100 }], version: 2 });
    expect(bad).toEqual({
      status: 400,
      body: { code: 'INVALID', message: 'Row 1 (500–100 kg): From (kg) cannot be greater than To (kg).' },
    });

    const conflict = await put(tokens.admin, { items: updated, version: 1 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('CONFLICT');
  });
});
