import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { QTY_SETUP_DEFAULTS } from '../src/constants/qty-setup-defaults.js';
import { PlanningSetting } from '../src/models/PlanningSetting.model.js';
import { QTY_SETUP_ID, QtySetupService } from '../src/services/qty-setup.service.js';
import { formatDhakaDateTime } from '../src/utils/dhaka-time.js';
import { HttpError } from '../src/utils/http-error.js';
import { clearCollections, closeTestDb, openTestDb, rawCollection } from './helpers/local-mongo.js';

const DB = 'v3t_qty_setup';

const D4 = [
  {
    id: 'qty_0_1500',
    fromKg: 0,
    toKg: 1500,
    knitStart: 4,
    knitEnd: 4,
    knitYdPreStart: 4,
    knitYdPreEnd: 5,
    knitYdPostStart: -2,
    knitYdPostEnd: 10,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 15,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
  {
    id: 'qty_1501_5000',
    fromKg: 1501,
    toKg: 5000,
    knitStart: 4,
    knitEnd: 7,
    knitYdPreStart: 4,
    knitYdPreEnd: 9,
    knitYdPostStart: -4,
    knitYdPostEnd: 15,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 18,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
  {
    id: 'qty_5001_12000',
    fromKg: 5001,
    toKg: 12000,
    knitStart: 4,
    knitEnd: 11,
    knitYdPreStart: 4,
    knitYdPreEnd: 15,
    knitYdPostStart: -6,
    knitYdPostEnd: 20,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 20,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
  {
    id: 'qty_12001_990000',
    fromKg: 12001,
    toKg: 990000,
    knitStart: 4,
    knitEnd: 15,
    knitYdPreStart: 4,
    knitYdPreEnd: 20,
    knitYdPostStart: -6,
    knitYdPostEnd: 30,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 25,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
];

const user = (role: 'Admin' | 'Approver' | 'Planner' | 'Viewer', username: string, permissions?: unknown) =>
  ({ userId: username, username, role, permissions }) as any;

const admin = user('Admin', 'v3t_admin');
const editor = user('Planner', 'v3t_editor', { menus: { dataManagement: { planCheckList: true } } });
const viewer = user('Viewer', 'v3t_viewer');

const storedDoc = () => rawCollection('planningsettings').findOne({ _id: QTY_SETUP_ID as any });

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

async function expectInvalid(body: unknown, message: string): Promise<void> {
  const error = await rejection(QtySetupService.save(admin, body));
  expect(error).toBeInstanceOf(HttpError);
  expect(error.statusCode).toBe(400);
  expect(error.toJSON()).toEqual({ code: 'INVALID', message });
}

beforeAll(async () => {
  await openTestDb(DB, [PlanningSetting]);
});

afterAll(async () => {
  await closeTestDb();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await clearCollections(['planningsettings']);
});

describe('defaults & ensure', () => {
  it('matches the 4 standard Qty Setup tiers with negative Knit-YD Post start days', () => {
    expect(QTY_SETUP_DEFAULTS).toEqual(D4);
  });

  it('seeds once on first read and handles concurrent reads safely', async () => {
    const reads = await Promise.all([
      QtySetupService.get(admin),
      QtySetupService.get(viewer),
      QtySetupService.get(editor),
    ]);
    expect(await rawCollection('planningsettings').countDocuments({ _id: QTY_SETUP_ID as any })).toBe(1);
    expect(reads[0].items).toEqual(D4);
    expect(reads[0].version).toBe(1);
    expect(reads[0].updatedBy).toBe('system');
    expect(reads[0].canEdit).toBe(true);
    expect(reads[1].canEdit).toBe(false);
    expect(reads[2].canEdit).toBe(true);
  });
});

describe('save: validation and id/sort rules', () => {
  beforeEach(async () => {
    await QtySetupService.get(admin);
  });

  it('rejects empty/oversized tier lists and invalid kg ranges or offsets without writing', async () => {
    await expectInvalid({ items: [], version: 1 }, 'Qty Setup must have at least 1 quantity tier.');
    await expectInvalid({ items: D4 }, 'version: the version of the Qty Setup you loaded is required.');
    await expectInvalid(
      { items: [{ ...D4[0], fromKg: 2000, toKg: 1000 }], version: 1 },
      'Row 1 (2000–1000 kg): From (kg) cannot be greater than To (kg).'
    );
    await expectInvalid(
      {
        items: [D4[0], { ...D4[1], fromKg: 1500, toKg: 5000 }],
        version: 1,
      },
      'Row 2 (1500–5000 kg): Quantity range overlaps with Row 1 (0–1500 kg).'
    );
    await expectInvalid(
      { items: [{ ...D4[0], knitYdPostStart: -400 }], version: 1 },
      'Row 1 (0–1500 kg): Knit-YD Post Start must be a whole number from -365 to 365.'
    );
    await expectInvalid(
      { items: [{ ...D4[0], knitStart: 4.5 }], version: 1 },
      'Row 1 (0–1500 kg): Knit Start must be a whole number from -365 to 365.'
    );
    expect((await storedDoc())!.version).toBe(1);
  });

  it('allows negative offset days, generates qty_ ids for new rows, and sorts by fromKg', async () => {
    const customRow = { ...D4[0], id: '', fromKg: 20000, toKg: 30000, knitYdPostStart: -10 };
    const saved = await QtySetupService.save(editor, {
      items: [customRow, D4[0]],
      version: 1,
    });
    expect(saved.version).toBe(2);
    expect(saved.updatedBy).toBe('v3t_editor');
    expect(saved.items.map((t) => t.fromKg)).toEqual([0, 20000]);
    expect(saved.items[0].id).toBe('qty_0_1500');
    expect(saved.items[1].id).toMatch(/^qty_[0-9a-f]{24}$/);
    expect(saved.items[1].knitYdPostStart).toBe(-10);
  });
});

describe('save: version conflicts and permissions', () => {
  beforeEach(async () => {
    await QtySetupService.get(admin);
  });

  it('returns 409 CONFLICT for stale versions and concurrent saves', async () => {
    await QtySetupService.save(editor, { items: D4.slice(0, 2), version: 1 });
    const after = await storedDoc();
    const err = await rejection(QtySetupService.save(admin, { items: D4, version: 1 }));
    expect(err.statusCode).toBe(409);
    expect(err.toJSON()).toEqual({
      code: 'CONFLICT',
      message: `Qty Setup was changed by v3t_editor at ${formatDhakaDateTime(after!.updatedAt)}. Reload the page to see the latest values.`,
    });

    const races = await Promise.allSettled([
      QtySetupService.save(admin, { items: D4.slice(0, 1), version: 2 }),
      QtySetupService.save(editor, { items: D4.slice(0, 3), version: 2 }),
    ]);
    expect(races.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((races.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.statusCode).toBe(409);
  });

  it('returns 403 PERMISSION for unauthorized users', async () => {
    const err = await rejection(QtySetupService.save(viewer, { items: 'bad' }));
    expect(err.statusCode).toBe(403);
    expect(err.toJSON()).toEqual({
      code: 'PERMISSION',
      message: 'Access forbidden: Plan Check List permission required.',
    });
  });
});
