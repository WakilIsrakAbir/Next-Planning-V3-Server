import type { Request } from 'express';
import { Types } from 'mongoose';
import { IQtySetupTier, qtySetupDefaults } from '../constants/qty-setup-defaults.js';
import { PlanningSetting } from '../models/PlanningSetting.model.js';
import { formatDhakaDateTime } from '../utils/dhaka-time.js';
import { HttpError } from '../utils/http-error.js';
import { canEditPlanCheckList } from './plan-check-list.service.js';

/**
 * Qty Setup (Data Management > Plan Check List > Qty Setup): Booking Qty (kg) ranges and declared Start/End
 * day offsets for Knit, Knit-YD Pre, Knit-YD Post, YD Pre, YD Post, Floor, and Lock.
 * Stored as one versioned document in `planningsettings` (_id 'qtySetup').
 */

type AuthUser = Request['user'];

export const QTY_SETUP_ID = 'qtySetup';
export const MAX_QTY_TIERS = 50;
export const MAX_QTY_KG = 10_000_000;
export const MIN_OFFSET_DAYS = -365;
export const MAX_OFFSET_DAYS = 365;

export interface QtySetupView {
  items: IQtySetupTier[];
  version: number;
  updatedBy: string;
  updatedAt: Date | null;
  defaults: IQtySetupTier[];
  canEdit: boolean;
}

export interface QtySetupCurrent {
  items: IQtySetupTier[];
  version: number;
}

const DAY_FIELDS: readonly (keyof Omit<IQtySetupTier, 'id' | 'fromKg' | 'toKg'>)[] = [
  'knitStart',
  'knitEnd',
  'knitYdPreStart',
  'knitYdPreEnd',
  'knitYdPostStart',
  'knitYdPostEnd',
  'ydPreStart',
  'ydPreEnd',
  'ydPostStart',
  'ydPostEnd',
  'floorStart',
  'floorEnd',
  'lockStart',
  'lockEnd',
];

const DAY_LABELS: Record<string, string> = {
  knitStart: 'Knit Start',
  knitEnd: 'Knit End',
  knitYdPreStart: 'Knit-YD Pre Start',
  knitYdPreEnd: 'Knit-YD Pre End',
  knitYdPostStart: 'Knit-YD Post Start',
  knitYdPostEnd: 'Knit-YD Post End',
  ydPreStart: 'YD Pre Start',
  ydPreEnd: 'YD Pre End',
  ydPostStart: 'YD Post Start',
  ydPostEnd: 'YD Post End',
  floorStart: 'Floor Start',
  floorEnd: 'Floor End',
  lockStart: 'Lock Start',
  lockEnd: 'Lock End',
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const invalid = (message: string): HttpError => new HttpError(400, message, 'INVALID');

const storedItems = (value: unknown): IQtySetupTier[] => (Array.isArray(value) ? (value as IQtySetupTier[]) : []);

const isKg = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_QTY_KG;

const isOffsetDay = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= MIN_OFFSET_DAYS && value <= MAX_OFFSET_DAYS;

const newTierId = (): string => `qty_${new Types.ObjectId().toHexString()}`;

export function validateQtySetupTiers(items: unknown[], knownIds: Set<string>): IQtySetupTier[] {
  if (items.length < 1) {
    throw invalid('Qty Setup must have at least 1 quantity tier.');
  }
  if (items.length > MAX_QTY_TIERS) {
    throw invalid(`Qty Setup can have at most ${MAX_QTY_TIERS} quantity tiers.`);
  }
  const usedIds = new Set<string>();
  const validated = items.map((raw, index) => {
    const row = index + 1;
    if (!isPlainObject(raw)) throw invalid(`Row ${row}: Invalid Qty Setup row.`);
    if (!isKg(raw.fromKg)) throw invalid(`Row ${row}: From (kg) must be a whole number from 0 to ${MAX_QTY_KG}.`);
    if (!isKg(raw.toKg)) throw invalid(`Row ${row}: To (kg) must be a whole number from 0 to ${MAX_QTY_KG}.`);
    if (raw.fromKg > raw.toKg) {
      throw invalid(`Row ${row} (${raw.fromKg}–${raw.toKg} kg): From (kg) cannot be greater than To (kg).`);
    }
    const label = `Row ${row} (${raw.fromKg}–${raw.toKg} kg)`;
    const out: Record<string, unknown> = {
      id: typeof raw.id === 'string' && knownIds.has(raw.id) && !usedIds.has(raw.id) ? raw.id : newTierId(),
      fromKg: raw.fromKg + 0,
      toKg: raw.toKg + 0,
    };
    usedIds.add(out.id as string);
    for (const field of DAY_FIELDS) {
      const value = raw[field];
      if (!isOffsetDay(value)) {
        throw invalid(`${label}: ${DAY_LABELS[field]} must be a whole number from ${MIN_OFFSET_DAYS} to ${MAX_OFFSET_DAYS}.`);
      }
      out[field] = value + 0;
    }
    return out as unknown as IQtySetupTier;
  });

  // Check overlapping kg ranges across rows (keep row numbers in user's order).
  for (let i = 0; i < validated.length; i++) {
    for (let j = i + 1; j < validated.length; j++) {
      const a = validated[i];
      const b = validated[j];
      if (a.fromKg <= b.toKg && b.fromKg <= a.toKg) {
        throw invalid(
          `Row ${j + 1} (${b.fromKg}–${b.toKg} kg): Quantity range overlaps with Row ${i + 1} (${a.fromKg}–${a.toKg} kg).`
        );
      }
    }
  }

  return validated.sort((a, b) => a.fromKg - b.fromKg || a.toKg - b.toKg);
}

function parseSaveBody(body: unknown): { items: unknown[]; version: number } {
  if (!isPlainObject(body)) throw invalid('Invalid Qty Setup data.');
  if (!Array.isArray(body.items)) throw invalid('items: the Qty Setup tiers are required.');
  if (typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 0) {
    throw invalid('version: the version of the Qty Setup you loaded is required.');
  }
  return { items: body.items, version: body.version };
}

export class QtySetupService {
  static async ensure(): Promise<void> {
    const now = new Date();
    try {
      await PlanningSetting.updateOne(
        { _id: QTY_SETUP_ID },
        {
          $setOnInsert: {
            value: qtySetupDefaults(),
            version: 1,
            updatedBy: 'system',
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true, timestamps: false }
      );
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
    }
  }

  private static async load() {
    const existing = await PlanningSetting.findById(QTY_SETUP_ID).lean();
    if (existing) return existing;
    await QtySetupService.ensure();
    const created = await PlanningSetting.findById(QTY_SETUP_ID).lean();
    if (!created) throw new Error('Qty Setup could not be created.');
    return created;
  }

  static async current(): Promise<QtySetupCurrent> {
    const doc = await QtySetupService.load();
    return { items: storedItems(doc.value), version: doc.version };
  }

  private static view(user: AuthUser, doc: { value: unknown; version: number; updatedBy: string; updatedAt?: Date }): QtySetupView {
    return {
      items: storedItems(doc.value),
      version: doc.version,
      updatedBy: doc.updatedBy || '',
      updatedAt: doc.updatedAt ?? null,
      defaults: qtySetupDefaults(),
      canEdit: canEditPlanCheckList(user),
    };
  }

  static async get(user: AuthUser): Promise<QtySetupView> {
    return QtySetupService.view(user, await QtySetupService.load());
  }

  static async save(user: AuthUser, body: unknown): Promise<QtySetupView> {
    if (!canEditPlanCheckList(user)) {
      throw new HttpError(403, 'Access forbidden: Plan Check List permission required.', 'PERMISSION');
    }
    const { items, version } = parseSaveBody(body);

    const stored = await QtySetupService.load();
    const knownIds = new Set<string>(
      [...storedItems(stored.value).map((item) => item?.id), ...qtySetupDefaults().map((item) => item.id)].filter(
        (id): id is string => typeof id === 'string'
      )
    );
    const value = validateQtySetupTiers(items, knownIds);

    const saved = await PlanningSetting.findOneAndUpdate(
      { _id: QTY_SETUP_ID, version },
      { $set: { value, updatedBy: user?.username || '' }, $inc: { version: 1 } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw await QtySetupService.conflict();
    return QtySetupService.view(user, saved);
  }

  private static async conflict(): Promise<HttpError> {
    const latest = await PlanningSetting.findById(QTY_SETUP_ID, { updatedBy: 1, updatedAt: 1 }).lean();
    const who = latest?.updatedBy || 'another user';
    const when = formatDhakaDateTime(latest?.updatedAt);
    return new HttpError(
      409,
      `Qty Setup was changed by ${who}${when ? ` at ${when}` : ''}. Reload the page to see the latest values.`,
      'CONFLICT'
    );
  }
}
