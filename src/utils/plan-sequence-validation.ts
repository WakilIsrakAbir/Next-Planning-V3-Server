import { buildKeyMap, getVal } from './normalizer.js';
import { buildPlanMap, findMatchingPlan, generateBackendItemId } from './item-matching.js';
import { isYdPostCheck, normalizeColorKey } from './plan-guide-dates.js';

/** Rule 01.2 Knit-YD Post: allows Knitting Start earlier than Yarn Date when YD Post check is Yes for this color. */
function isKnitBeforeYarnAllowedForRow(guide: Row | null | undefined, row: Row): boolean {
  if (!guide) return false;
  const checks = Array.isArray(guide.checks) ? guide.checks : [];
  const ydPostIds = new Set(checks.filter((c: any) => isYdPostCheck(c)).map((c: any) => String(c.id || '')));
  if (ydPostIds.size === 0) return false;
  const colorKey = normalizeColorKey(extractColor(row));
  const colorGuides = Array.isArray(guide.colorGuides) ? guide.colorGuides : [];
  const cg = colorKey
    ? colorGuides.find((g: any) => String(g?.colorKey || '') === colorKey)
    : colorGuides.length === 1
      ? colorGuides[0]
      : null;
  const yesIds: string[] = Array.isArray(cg?.yesIds) ? cg.yesIds : Array.isArray(guide.yesIds) ? guide.yesIds : [];
  return yesIds.some((id) => ydPostIds.has(String(id)));
}

/**
 * Backend enforcement of the Departmental Planning Sequence and Common Validation Rules (2.1 - 2.4):
 *   1. Knitting Plan -> 2. YD Plan (when order has YD items) -> 3. Dyeing Plan
 *   -> 4. Delivery Plan (Floor) -> 5. Delivery Plan (Lock)
 *
 * Used by both PlanSaveService.savePlans and OrderService.savePlanningDates.
 */

export type SequentialStage = 'knitting' | 'yd' | 'dyeing' | 'deliveryFloor' | 'deliveryLock';
export type PlanStage = SequentialStage | 'finishing';

export const STAGE_LABELS: Record<PlanStage, string> = {
  knitting: 'Knitting Plan',
  yd: 'YD Plan',
  dyeing: 'Dyeing Plan',
  deliveryFloor: 'Delivery Plan (Floor)',
  deliveryLock: 'Delivery Plan (Lock)',
  finishing: 'Finishing Plan',
};

type Row = Record<string, any>;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

export function toIsoDay(value: unknown): string {
  const s = String(value ?? '').trim();
  if (!s || s === '-' || s === 'N/A' || s === 'n/a' || s === 'null' || s === 'undefined') return '';
  if (!ISO_DATE_RE.test(s)) return '';
  return s.slice(0, 10);
}

export function normPlanType(value: unknown): '' | 'Tentative' | 'Confirm' {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'confirm') return 'Confirm';
  if (s === 'tentative') return 'Tentative';
  return '';
}

export function planTypeRank(value: unknown): 0 | 1 | 2 {
  const norm = normPlanType(value);
  if (norm === 'Confirm') return 2;
  if (norm === 'Tentative') return 1;
  return 0;
}

function planTypeLabel(valueOrRank: unknown): 'Pending' | 'Tentative' | 'Confirm' {
  const r = typeof valueOrRank === 'number' ? valueOrRank : planTypeRank(valueOrRank);
  if (r === 2) return 'Confirm';
  if (r === 1) return 'Tentative';
  return 'Pending';
}

function maxIsoDate(...dates: Array<string | undefined | null>): string {
  let max = '';
  for (const d of dates) {
    const iso = toIsoDay(d);
    if (iso && (!max || iso > max)) max = iso;
  }
  return max;
}

function minIsoDate(...dates: Array<string | undefined | null>): string {
  let min = '';
  for (const d of dates) {
    const iso = toIsoDay(d);
    if (iso && (!min || iso < min)) min = iso;
  }
  return min;
}

export function orderHasYdStage(order: Row | null | undefined, planData: Row | null | undefined): boolean {
  return Boolean(
    (Array.isArray(order?.ydItems) && order.ydItems.length > 0) ||
      (Array.isArray(planData?.yd) && planData.yd.length > 0)
  );
}

export function getAdjacentStages(
  stage: PlanStage,
  order: Row | null | undefined,
  planData: Row | null | undefined
): { prev: SequentialStage | null; next: SequentialStage | null } {
  if (stage === 'finishing') return { prev: null, next: null };
  const seq: SequentialStage[] = orderHasYdStage(order, planData)
    ? ['knitting', 'yd', 'dyeing', 'deliveryFloor', 'deliveryLock']
    : ['knitting', 'dyeing', 'deliveryFloor', 'deliveryLock'];
  const idx = seq.indexOf(stage);
  if (idx < 0) return { prev: null, next: null };
  return {
    prev: idx > 0 ? seq[idx - 1] : null,
    next: idx < seq.length - 1 ? seq[idx + 1] : null,
  };
}

function deptOfStage(stage: PlanStage): string {
  if (stage === 'deliveryFloor' || stage === 'deliveryLock') return 'delivery';
  return stage;
}

function readStageFields(stage: PlanStage, row: Row): {
  startDate: string;
  endDate: string;
  planType: '' | 'Tentative' | 'Confirm';
} {
  if (stage === 'deliveryFloor') {
    return {
      startDate: toIsoDay(row?.floorStartDate),
      endDate: toIsoDay(row?.floorEndDate),
      planType: normPlanType(row?.floorPlanType),
    };
  }
  return {
    startDate: toIsoDay(row?.startDate || row?.planStart),
    endDate: toIsoDay(row?.endDate || row?.planEnd),
    planType: normPlanType(row?.planType),
  };
}

function extractColor(item: Row): string {
  const src = item?.itemData && typeof item.itemData === 'object' ? item.itemData : item || {};
  const km = buildKeyMap(src);
  const raw =
    getVal(src, ['Color', 'Colour', 'Fab Color'], km) ||
    item?.Color ||
    item?.Colour ||
    '';
  return String(raw).trim().toLowerCase();
}

function sameColorOrDyeId(a: Row, b: Row, allowIdFallback: boolean): boolean {
  const cA = extractColor(a);
  const cB = extractColor(b);
  if (cA && cB && cA === cB) return true;
  if (allowIdFallback) {
    const idA = String(a?.itemId || '').toLowerCase();
    const idB = String(b?.itemId || '').toLowerCase();
    if (cA && idB.includes(`_${cA}_`)) return true;
    if (cB && idA.includes(`_${cB}_`)) return true;
  }
  return !cA && !cB;
}

/**
 * Resolves all active rows of a department for validation.
 * When `order[<dept>Items]` has Excel rows and the department was not directly overridden, merges Excel rows with saved
 * rows so unsaved items count as Pending; falls back to saved rows when `order[<dept>Items]` is empty.
 */
function resolveDeptRows(order: Row | null | undefined, planData: Row, dept: string, orderNo: string, forBackwardCheck = false): Row[] {
  const saved: Row[] = Array.isArray(planData?.[dept]) ? planData[dept] : [];
  if (dept === 'delivery' && forBackwardCheck) return saved;
  const excelItems: Row[] = Array.isArray(order?.[`${dept}Items`]) ? order[`${dept}Items`] : [];
  if (excelItems.length === 0) return saved;
  const map = buildPlanMap(saved, dept, orderNo);
  for (const p of saved) {
    if (p?.itemData && typeof p.itemData === 'object') {
      const dataId = generateBackendItemId(p.itemData, dept, orderNo);
      if (dataId && !map.has(dataId)) map.set(dataId, p);
    }
  }
  return excelItems.map((item) => findMatchingPlan(map, item, dept, orderNo) || { itemData: item, startDate: '', endDate: '', planType: '' });
}

function matchAdjacentStageRows(
  sourceStage: PlanStage,
  sourceItem: Row,
  sourceRowIndex: number,
  targetStage: SequentialStage,
  order: Row | null | undefined,
  planData: Row,
  orderNo: string,
  forBackwardCheck: boolean
): Row[] {
  if (
    (sourceStage === 'deliveryFloor' && targetStage === 'deliveryLock') ||
    (sourceStage === 'deliveryLock' && targetStage === 'deliveryFloor')
  ) {
    const rows = Array.isArray(planData?.delivery) ? planData.delivery : [];
    const byId = sourceItem?.itemId ? rows.find((r: Row) => r?.itemId === sourceItem.itemId) : undefined;
    return [byId || rows[sourceRowIndex] || sourceItem].filter(Boolean);
  }

  const targetDept = deptOfStage(targetStage);
  const targetRows = resolveDeptRows(order, planData, targetDept, orderNo, forBackwardCheck);
  if (targetRows.length === 0) return [];

  if (sourceStage === 'yd' || targetStage === 'yd') {
    const srcColor = extractColor(sourceItem);
    if (srcColor) {
      const byColor = targetRows.filter((r: Row) => extractColor(r) === srcColor);
      if (byColor.length > 0) return byColor;
    }
    return targetRows;
  }

  if (sourceStage === 'deliveryFloor' || targetStage === 'deliveryFloor') {
    return targetRows.filter((r: Row) => sameColorOrDyeId(sourceItem, r, true));
  }

  return targetRows.filter((r: Row) => sameColorOrDyeId(sourceItem, r, false));
}

function validateStageRow(input: {
  stage: PlanStage;
  item: Row;
  rowIndex: number;
  order: Row | null | undefined;
  planData: Row;
  orderNo: string;
  guide?: Row | null;
}): string | null {
  const { stage, item, rowIndex, order, planData, orderNo, guide } = input;
  const { prev: prevStage, next: nextStage } = getAdjacentStages(stage, order, planData);
  const own = readStageFields(stage, item);
  const currLabel = STAGE_LABELS[stage];
  const hasAnyInput = Boolean(own.startDate || own.endDate || own.planType);

  let prevStartMissing = false;
  let prevEndMissing = false;
  let prevMinStart = '';
  let prevMinEnd = '';
  let prevPlanRank: 0 | 1 | 2 = 0;

  if (prevStage) {
    const prevRows = matchAdjacentStageRows(stage, item, rowIndex, prevStage, order, planData, orderNo, false);
    if (prevRows.length === 0) {
      prevStartMissing = true;
      prevEndMissing = true;
      prevPlanRank = 0;
    } else {
      let minRank: 0 | 1 | 2 = 2;
      const starts: string[] = [];
      const ends: string[] = [];
      for (const r of prevRows) {
        const f = readStageFields(prevStage, r);
        if (!f.startDate) prevStartMissing = true;
        else starts.push(f.startDate);
        if (!f.endDate) prevEndMissing = true;
        else ends.push(f.endDate);
        const rank = planTypeRank(f.planType);
        if (rank < minRank) minRank = rank;
      }
      prevMinStart = maxIsoDate(...starts);
      prevMinEnd = maxIsoDate(...ends);
      prevPlanRank = minRank;
    }
  }

  let nextMaxStart = '';
  let nextMaxEnd = '';
  let nextPlanRank: 0 | 1 | 2 = 0;

  if (nextStage) {
    const nextRows = matchAdjacentStageRows(stage, item, rowIndex, nextStage, order, planData, orderNo, true);
    const starts: string[] = [];
    const ends: string[] = [];
    let maxRank: 0 | 1 | 2 = 0;
    for (const r of nextRows) {
      const f = readStageFields(nextStage, r);
      if (f.startDate) starts.push(f.startDate);
      if (f.endDate) ends.push(f.endDate);
      const rank = planTypeRank(f.planType);
      if (rank > maxRank) maxRank = rank;
    }
    nextMaxStart = minIsoDate(...starts);
    nextMaxEnd = minIsoDate(...ends);
    nextPlanRank = maxRank;
  }

  const nextLabel = nextStage ? STAGE_LABELS[nextStage] : '';
  const prevLabel = prevStage ? STAGE_LABELS[prevStage] : '';

  if (nextStage) {
    if (nextPlanRank === 2 && planTypeRank(own.planType) < 2) {
      return `${nextLabel} Plan Type is Confirm. ${currLabel} Plan Type cannot be ${planTypeLabel(own.planType)}.`;
    }
    if (nextPlanRank === 1 && planTypeRank(own.planType) === 0) {
      return `${nextLabel} Plan Type is Tentative. ${currLabel} Plan Type cannot be Pending.`;
    }
    if (nextMaxStart && !own.startDate) {
      return `${currLabel} Start Date is required because ${nextLabel} already has a plan.`;
    }
    if (nextMaxEnd && !own.endDate) {
      return `${currLabel} End Date is required because ${nextLabel} already has a plan.`;
    }
  }

  if (!hasAnyInput) return null;

  if (own.startDate && own.endDate && own.endDate < own.startDate) {
    return `${currLabel}: End date cannot be earlier than Start date.`;
  }
  if (own.planType && (!own.startDate || !own.endDate)) {
    return `${currLabel}: Plan Type selected without Start and End dates.`;
  }

  if (stage === 'knitting') {
    const yarnIso = toIsoDay(item?.yarnDate);
    if (own.planType === 'Confirm' && !yarnIso) {
      return "Without Yarn Date input, Knitting Plan Type cannot be 'Confirm'.";
    }
    const knitBeforeYarnOk = guide ? isKnitBeforeYarnAllowedForRow(guide, item) : false;
    if (!knitBeforeYarnOk && own.startDate && yarnIso && own.startDate < yarnIso) {
      return 'Knitting Start Date cannot be earlier than Yarn Date.';
    }
  }

  if (stage === 'dyeing' && own.planType === 'Confirm' && order?.finalConfirmation === 'No') {
    return "Cannot confirm Dyeing because Final Confirmation is 'No'.";
  }

  if (prevStage) {
    if (own.startDate) {
      if (prevStartMissing || !prevMinStart) {
        return `${prevLabel} Start Date is required before setting ${currLabel} Start Date.`;
      }
      if (own.startDate < prevMinStart) {
        return `${currLabel} Start Date cannot be earlier than ${prevLabel} Start Date (${prevMinStart}).`;
      }
    }
    if (own.endDate) {
      if (prevEndMissing || !prevMinEnd) {
        return `${prevLabel} End Date is required before setting ${currLabel} End Date.`;
      }
      if (own.endDate < prevMinEnd) {
        return `${currLabel} End Date cannot be earlier than ${prevLabel} End Date (${prevMinEnd}).`;
      }
    }
    if (own.planType || ((stage === 'dyeing' || stage === 'deliveryFloor' || stage === 'deliveryLock') && (own.startDate || own.endDate))) {
      if (prevPlanRank === 0) {
        return `${prevLabel} Plan Type is Pending. ${currLabel} Plan Type cannot be ${own.planType || 'set'}.`;
      }
      if (prevPlanRank === 1 && own.planType === 'Confirm') {
        return `${prevLabel} Plan Type is Tentative. ${currLabel} Plan Type cannot be Confirm.`;
      }
    }
  }

  if (nextStage) {
    if (own.startDate && nextMaxStart && own.startDate > nextMaxStart) {
      return `${currLabel} Start Date cannot be later than ${nextLabel} Start Date (${nextMaxStart}).`;
    }
    if (own.endDate && nextMaxEnd && own.endDate > nextMaxEnd) {
      return `${currLabel} End Date cannot be later than ${nextLabel} End Date (${nextMaxEnd}).`;
    }
  }

  return null;
}

/**
 * Validates one or more departments being saved together against the resulting merged OrderDate document
 * (stored plans overridden by the incoming `plans`). Returns null if valid, or a clear validation message.
 */
export function validatePlanSequenceForSave(input: {
  orderNo: string;
  order: Row | null | undefined;
  storedPlanData: Row | null | undefined;
  guide?: Row | null;
  incomingPlans: Array<{ department: string; fabricItems: Row[] }>;
}): string | null {
  const { orderNo, order, storedPlanData, guide, incomingPlans } = input;
  const mergedPlanData: Row = { ...(storedPlanData || {}) };
  for (const p of incomingPlans) {
    mergedPlanData[p.department] = p.fabricItems;
  }

  for (const p of incomingPlans) {
    const stages: PlanStage[] =
      p.department === 'delivery'
        ? ['deliveryFloor', 'deliveryLock']
        : p.department === 'knitting' || p.department === 'yd' || p.department === 'dyeing' || p.department === 'finishing'
          ? [p.department]
          : [];

    for (const stage of stages) {
      for (let i = 0; i < p.fabricItems.length; i++) {
        const error = validateStageRow({
          stage,
          item: p.fabricItems[i],
          rowIndex: i,
          order,
          planData: mergedPlanData,
          orderNo,
          guide,
        });
        if (error) return error;
      }
    }
  }

  return null;
}
