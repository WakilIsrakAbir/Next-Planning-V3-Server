import type { Request } from 'express';
import { Order } from '../models/Order.model.js';
import { IColorPlanGuide, IGuideCheck, IGuideTna, IOrderPlanGuide, OrderPlanGuide } from '../models/OrderPlanGuide.model.js';
import { formatDhakaDateTime } from '../utils/dhaka-time.js';
import { HttpError } from '../utils/http-error.js';
import {
  GUIDE_DATE_KEYS,
  GuideDates,
  TNA_KEYS,
  computeColorAutoPlan,
  computeDyeingLead,
  computeLead,
  emptyGuideDates,
  isIsoDay,
  matchQtySetupTier,
  normalizeColorKey,
  resolveOrderBookingQtyKg,
} from '../utils/plan-guide-dates.js';
import { OrderService } from './order.service.js';
import { PlanCheckListService } from './plan-check-list.service.js';
import { QtySetupService } from './qty-setup.service.js';

/**
 * PUT /api/orders/:orderNo/plan-guide: saves an order's Check Point & Auto Plan Guide in the V3-only
 * `orderplanguides` collection.
 *
 * Supports both:
 * - New color-wise Check Point payload `{ colorGuides: [{ colorKey?, color, yarnDate, yesIds }], version? }`
 * - Legacy payload `{ yesIds, dates, version? }` (backward compatibility)
 */

type AuthUser = Request['user'];

interface ColorInput {
  colorKey: string;
  color: string;
  yarnDate: string;
  yesIds: unknown;
}

type GuideInput =
  | { kind: 'color'; colorGuides: ColorInput[]; version?: number }
  | { kind: 'legacy'; yesIds: unknown; dates: GuideDates; version?: number };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const invalid = (message: string): HttpError => new HttpError(400, message, 'INVALID');

const ORDER_PROJECTION: Record<string, 1> = {
  orderNo: 1,
  requiredQtyKgs: 1,
  knittingItems: 1,
  dyeingItems: 1,
  finishingItems: 1,
  deliveryItems: 1,
  ydItems: 1,
  ...Object.fromEntries(TNA_KEYS.map((key) => [key, 1])),
};

function parseVersion(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw invalid('version: must be the version of the guide you loaded.');
  }
  return raw;
}

function parseBody(body: unknown): GuideInput {
  if (!isPlainObject(body)) throw invalid('Invalid Planning Guide data.');
  const version = parseVersion(body.version);

  if (body.colorGuides !== undefined) {
    if (!Array.isArray(body.colorGuides) || body.colorGuides.length === 0) {
      throw invalid('colorGuides: at least one color Check Point row is required.');
    }
    const seenKeys = new Set<string>();
    const colorGuides: ColorInput[] = body.colorGuides.map((raw, index) => {
      const row = index + 1;
      if (!isPlainObject(raw)) throw invalid(`Color row ${row}: invalid Check Point row.`);
      const color = typeof raw.color === 'string' ? raw.color.trim().replace(/\s+/g, ' ') : '';
      if (!color) throw invalid(`Color row ${row}: Color name is required.`);
      const rawKey = typeof raw.colorKey === 'string' ? raw.colorKey.trim().toLowerCase() : '';
      const colorKey = rawKey || normalizeColorKey(color);
      if (!colorKey) throw invalid(`Color row ${row}: invalid Color.`);
      if (seenKeys.has(colorKey)) throw invalid(`Color "${color}" is listed more than once.`);
      seenKeys.add(colorKey);
      const yarnDate = raw.yarnDate === undefined || raw.yarnDate === null ? '' : raw.yarnDate;
      if (typeof yarnDate !== 'string' || (yarnDate !== '' && !isIsoDay(yarnDate))) {
        throw invalid(`Color "${color}": Yarn Date must be empty or a date (YYYY-MM-DD).`);
      }
      return { colorKey, color, yarnDate, yesIds: raw.yesIds };
    });
    return { kind: 'color', colorGuides, version };
  }

  if (!isPlainObject(body.dates)) throw invalid('dates: the guide dates are required.');
  const dates = {} as GuideDates;
  for (const key of GUIDE_DATE_KEYS) {
    const value = body.dates[key];
    if (value !== '' && !isIsoDay(value)) throw invalid(`dates.${key}: must be empty or a date (YYYY-MM-DD).`);
    dates[key] = value;
  }
  return { kind: 'legacy', yesIds: body.yesIds, dates, version };
}

/**
 * The Yes ids, unique, each an Active criterion of the current list or already Yes on the stored guide (so a guide
 * keeps a criterion that was made Inactive or removed until someone sets it to No; it no longer counts in the lead).
 */
function checkYesIds(yesIds: unknown, checks: IGuideCheck[], storedYesIds: string[], scopeLabel = ''): string[] {
  if (!Array.isArray(yesIds)) {
    throw invalid(`${scopeLabel ? `${scopeLabel}: ` : ''}yesIds: the list of checkpoints set to Yes is required.`);
  }
  const byId = new Map(checks.map((check) => [check.id, check]));
  const storedYes = new Set(storedYesIds);
  const seen = new Set<string>();
  const prefix = scopeLabel ? `${scopeLabel}: ` : '';
  for (const id of yesIds) {
    if (typeof id !== 'string' || id === '') throw invalid(`${prefix}yesIds: each entry must be a checkpoint id.`);
    const check = byId.get(id);
    const label = check?.name || id;
    if (seen.has(id)) throw invalid(`${prefix}Checkpoint "${label}" is set to Yes more than once.`);
    seen.add(id);
    if (check?.active === true || storedYes.has(id)) continue;
    throw invalid(
      check
        ? `${prefix}Checkpoint "${label}" is inactive in the Plan Check List, so it cannot be set to Yes.`
        : `${prefix}Checkpoint "${label}" is not in the Plan Check List.`
    );
  }
  return yesIds as string[];
}

function checksSnapshot(current: IGuideCheck[], yesIds: string[], previous: IGuideCheck[]): IGuideCheck[] {
  const snapshot = current.map(({ id, name, startDays, endDays, active }) => ({ id, name, startDays, endDays, active }));
  const inList = new Set(snapshot.map((check) => check.id));
  for (const id of yesIds) {
    if (inList.has(id)) continue;
    const old = previous.find((check) => check?.id === id);
    if (old) snapshot.push({ id, name: old.name, startDays: old.startDays, endDays: old.endDays, active: false });
  }
  return snapshot;
}

function tnaSnapshot(order: Record<string, unknown>): IGuideTna {
  const tna = {} as IGuideTna;
  for (const key of TNA_KEYS) {
    const value = order[key];
    tna[key] = value === undefined || value === null ? '' : String(value);
  }
  return tna;
}

function unionInCheckListOrder(idsList: string[][], checks: IGuideCheck[]): string[] {
  const set = new Set<string>();
  for (const ids of idsList) for (const id of ids) set.add(id);
  const ordered: string[] = [];
  for (const check of checks) {
    if (set.has(check.id)) {
      ordered.push(check.id);
      set.delete(check.id);
    }
  }
  for (const id of set) ordered.push(id);
  return ordered;
}

async function conflictError(orderNo: string): Promise<HttpError> {
  const latest = await OrderPlanGuide.findById(orderNo, { updatedBy: 1, updatedAt: 1 }).lean();
  const who = latest?.updatedBy || 'another user';
  const when = formatDhakaDateTime(latest?.updatedAt);
  return new HttpError(
    409,
    `The Planning Guide of this order was changed by ${who}${when ? ` at ${when}` : ''}. Reload the page to see the latest values.`,
    'CONFLICT'
  );
}

export class PlanGuideService {
  static async save(user: AuthUser, orderNo: string, body: unknown): Promise<IOrderPlanGuide> {
    const order = (await Order.findOne({ orderNo }, ORDER_PROJECTION).lean()) as Record<string, unknown> | null;
    if (!order) throw new HttpError(404, `Order "${orderNo}" not found.`);

    const input = parseBody(body);
    const [stored, list, qtySetup] = await Promise.all([
      OrderPlanGuide.findById(orderNo).lean(),
      PlanCheckListService.current(),
      QtySetupService.current(),
    ]);

    if (stored && input.version !== stored.version) throw await conflictError(orderNo);

    const bookingQtyKg = resolveOrderBookingQtyKg(order);
    const tier = matchQtySetupTier(qtySetup.items, bookingQtyKg);
    let fields: Record<string, unknown>;

    if (input.kind === 'color') {
      const storedByColor = new Map<string, string[]>();
      const hasStoredColorGuides = Array.isArray(stored?.colorGuides) && stored.colorGuides.length > 0;
      if (hasStoredColorGuides) {
        for (const cg of stored!.colorGuides) {
          if (cg?.colorKey) storedByColor.set(cg.colorKey, cg.yesIds || []);
        }
      }
      const legacyGlobalYes = hasStoredColorGuides ? [] : stored?.yesIds || [];
      const computedColors: IColorPlanGuide[] = input.colorGuides.map((row) => {
        const allowedStored = storedByColor.get(row.colorKey) ?? legacyGlobalYes;
        const validYes = checkYesIds(row.yesIds, list.items, allowedStored, row.color);
        const calc = computeColorAutoPlan({
          yarnDate: row.yarnDate,
          yesIds: validYes,
          checks: list.items,
          tier,
          allNoDays: list.allNoDays,
        });
        return {
          colorKey: row.colorKey,
          color: row.color,
          yarnDate: row.yarnDate,
          yesIds: validYes,
          autoPlan: calc.autoPlan,
          lead: calc.lead,
          peachBrushApplied: calc.peachBrushApplied,
        };
      });
      const unionYes = unionInCheckListOrder(
        computedColors.map((c) => c.yesIds),
        list.items
      );
      const first = computedColors[0];
      fields = {
        orderNo,
        yesIds: unionYes,
        colorGuides: computedColors,
        bookingQtyKg,
        qtyTierId: tier?.id || '',
        qtySetupVersion: qtySetup.version,
        qtySetupSnapshot: qtySetup.items,
        dates: first ? first.autoPlan : emptyGuideDates(),
        lead: first ? first.lead : computeDyeingLead(list.items, unionYes, list.allNoDays),
        checks: checksSnapshot(list.items, unionYes, stored?.checks || []),
        tna: tnaSnapshot(order),
        checklistVersion: list.version,
        allNoDays: list.allNoDays,
        updatedBy: user?.username || '',
      };
    } else {
      const yesIds = checkYesIds(input.yesIds, list.items, stored?.yesIds || []);
      fields = {
        orderNo,
        yesIds,
        colorGuides: stored?.colorGuides || [],
        bookingQtyKg,
        qtyTierId: tier?.id || '',
        qtySetupVersion: qtySetup.version,
        qtySetupSnapshot: qtySetup.items,
        dates: input.dates,
        lead: computeLead(list.items, yesIds),
        checks: checksSnapshot(list.items, yesIds, stored?.checks || []),
        tna: tnaSnapshot(order),
        checklistVersion: list.version,
        allNoDays: list.allNoDays,
        updatedBy: user?.username || '',
      };
    }

    let saved: IOrderPlanGuide | null;
    if (stored) {
      saved = await OrderPlanGuide.findOneAndUpdate(
        { _id: orderNo, version: input.version },
        { $set: fields, $inc: { version: 1 } },
        { returnDocument: 'after' }
      ).lean();
      if (!saved) throw await conflictError(orderNo);
    } else {
      try {
        saved = (await OrderPlanGuide.create({ _id: orderNo, ...fields, version: 1 })).toObject();
      } catch (error: any) {
        if (error?.code === 11000) throw await conflictError(orderNo);
        throw error;
      }
    }

    OrderService.clearOrderDetailCache(orderNo);
    return saved;
  }
}
