export type TrackingCriteria = 'Start' | 'End';

export interface TrackingPlanDates {
  planStart: string;
  planEnd: string;
}

export interface TrackingMilestoneFields {
  actualDate: string;
  failReason: string;
  relatedDept: string;
}

/** Normalizes route dept aliases (`deliverylock` -> `delivery`; keeps `deliveryfloor` distinct for Floor dates). */
export function normalizeTrackingDept(dept: string): {
  deptKey: string;
  dbDept: string;
  actualField: string;
} {
  const raw = String(dept || 'knitting').trim().toLowerCase();
  const dbDept = raw === 'deliveryfloor' || raw === 'deliverylock' ? 'delivery' : raw;
  const deptKey = raw === 'deliverylock' ? 'delivery' : raw;
  return {
    deptKey,
    dbDept,
    actualField: `${dbDept}Actual`,
  };
}

/** Parses Criteria filter values ('Start', 'End', comma-separated, etc.); defaults to both ['Start', 'End']. */
export function parseTrackingCriteria(raw: unknown): TrackingCriteria[] {
  const parts = (Array.isArray(raw) ? raw : String(raw || '').split(/[,/|]+/))
    .map((s) => String(s).trim().toLowerCase())
    .filter(Boolean);
  const out: TrackingCriteria[] = [];
  if (parts.includes('start')) out.push('Start');
  if (parts.includes('end')) out.push('End');
  return out.length > 0 ? out : ['Start', 'End'];
}

/** Resolves earliest Plan Start and latest Plan End for a tracking department from OrderDate items or TNA fallback. */
export function extractTrackingPlanDates(
  dept: string,
  deptItems: any[],
  orderInfo?: Record<string, any> | null
): TrackingPlanDates {
  const { deptKey } = normalizeTrackingDept(dept);
  const items = Array.isArray(deptItems) ? deptItems : [];
  let startDates: string[] = [];
  let endDates: string[] = [];

  if (deptKey === 'deliveryfloor') {
    const floorItems = items.filter((item: any) => {
      const type = item?.floorPlanType || item?.['Delivery Plan Type (Floor)'] || '';
      return type === 'Confirm' || type === 'Tentative';
    });
    startDates = floorItems
      .map((item: any) => item?.floorStartDate || item?.['Delivery Plan Start (Floor)'] || '')
      .filter(Boolean);
    endDates = floorItems
      .map((item: any) => item?.floorEndDate || item?.['Delivery Plan End (Floor)'] || '')
      .filter(Boolean);
  } else {
    startDates = items
      .map((item: any) => item?.startDate || item?.['Plan Start Date'] || item?.['Plan Start'] || item?.['Start Date'] || '')
      .filter(Boolean);
    endDates = items
      .map((item: any) => item?.endDate || item?.['Plan End Date'] || item?.['Plan End'] || item?.['End Date'] || '')
      .filter(Boolean);
  }

  if (startDates.length === 0 && endDates.length === 0 && orderInfo) {
    if (deptKey === 'knitting') {
      if (orderInfo.knitStart) startDates = [orderInfo.knitStart];
      if (orderInfo.knitEnd) endDates = [orderInfo.knitEnd];
    } else if (deptKey === 'dyeing') {
      if (orderInfo.dyeStart) startDates = [orderInfo.dyeStart];
      if (orderInfo.dyeEnd) endDates = [orderInfo.dyeEnd];
    } else if (deptKey === 'delivery' || deptKey === 'deliveryfloor') {
      if (orderInfo.deliStart) startDates = [orderInfo.deliStart];
      if (orderInfo.deliEnd) endDates = [orderInfo.deliEnd];
    } else if (deptKey === 'yd') {
      if (orderInfo.ydStart) startDates = [orderInfo.ydStart];
      if (orderInfo.ydEnd) endDates = [orderInfo.ydEnd];
    }
  }

  startDates.sort();
  endDates.sort();
  return {
    planStart: startDates.length > 0 ? startDates[0] : '',
    planEnd: endDates.length > 0 ? endDates[endDates.length - 1] : '',
  };
}

/** Reads per-milestone Actual Date, Fail Reason, and Related Dept with fallback to legacy shared fields. */
export function resolveActualMilestoneFields(
  actual: Record<string, any> | null | undefined,
  criteria: TrackingCriteria
): TrackingMilestoneFields {
  const a = actual && typeof actual === 'object' ? actual : {};
  const fallbackReason = a.failReason || a.remarks || '';
  const fallbackDept = a.relatedDept || '';
  if (criteria === 'Start') {
    return {
      actualDate: a.actualStart || '',
      failReason: a.startFailReason !== undefined ? String(a.startFailReason) : fallbackReason,
      relatedDept: a.startRelatedDept !== undefined ? String(a.startRelatedDept) : fallbackDept,
    };
  }
  return {
    actualDate: a.actualEnd || '',
    failReason: a.endFailReason !== undefined ? String(a.endFailReason) : fallbackReason,
    relatedDept: a.endRelatedDept !== undefined ? String(a.endRelatedDept) : fallbackDept,
  };
}

export function matchesDateBounds(dateStr: string, minStr?: string, maxStr?: string): boolean {
  if (!minStr && !maxStr) return true;
  if (!dateStr) return false;
  const val = new Date(dateStr).setHours(0, 0, 0, 0);
  if (minStr && val < new Date(minStr).setHours(0, 0, 0, 0)) return false;
  if (maxStr && val > new Date(maxStr).setHours(0, 0, 0, 0)) return false;
  return true;
}

export function calcTrackingConformanceResult(
  actualDate?: string,
  planDate?: string,
  todayMs = new Date().setHours(0, 0, 0, 0)
): 'Pass' | 'Fail' | '—' {
  const hasActual = actualDate && String(actualDate).trim() !== '' && String(actualDate).trim() !== '-';
  const hasPlan = planDate && String(planDate).trim() !== '' && String(planDate).trim() !== '-';
  if (hasActual) {
    if (!hasPlan) return '—';
    return new Date(actualDate).setHours(0, 0, 0, 0) <= new Date(planDate).setHours(0, 0, 0, 0) ? 'Pass' : 'Fail';
  }
  if (hasPlan) {
    if (new Date(planDate).setHours(0, 0, 0, 0) < todayMs) return 'Fail';
  }
  return '—';
}
