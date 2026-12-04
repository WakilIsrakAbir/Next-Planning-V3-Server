import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLAN_CHECK_LIST_DEFAULTS } from '../src/constants/plan-check-list-defaults.js';
import { QTY_SETUP_DEFAULTS } from '../src/constants/qty-setup-defaults.js';
import { formatExcelDate } from '../src/utils/excel-date.js';
import {
  DEFAULT_ALL_NO_DAYS,
  DEFAULT_COLOR_KEY,
  GUIDE_DATE_KEYS,
  addDaysIso,
  collectOrderColors,
  computeColorAutoPlan,
  computeDyeingLead,
  computeGuideDefaults,
  computeLead,
  guideRowsChanged,
  isIsoDay,
  matchQtySetupTier,
  parseBookingQtyKg,
  resolveOrderBookingQtyKg,
  toIsoDay,
  type PlanCheck,
} from '../src/utils/plan-guide-dates.js';

/**
 * src/utils/plan-guide-dates.ts (S3): strict date parsing, calendar-day shifts, the lead rule (D10, per-column
 * maxima) and the guide's default dates (D11). The date rules run under three server time zones; the process time
 * zone is switched at run time and each block first proves the switch took effect.
 */

const ZONES: { tz: string; offsets: [number, number] }[] = [
  { tz: 'UTC', offsets: [0, 0] },
  { tz: 'Asia/Dhaka', offsets: [-360, -360] },
  { tz: 'America/New_York', offsets: [300, 240] }, // daylight saving in July
];

const D9 = PLAN_CHECK_LIST_DEFAULTS.map((item) => ({ ...item }));
const crit = (id: string, startDays: number, endDays: number, active = true): PlanCheck => ({ id, name: id, startDays, endDays, active });

/** The user's example order: T&A Knitting 2 to 21 October 2026. */
const ORDER = {
  yarnDate: '2026-09-28',
  knitStart: '2026-10-02',
  knitEnd: '2026-10-21',
  dyeStart: '2026-10-15',
  dyeEnd: '2026-10-30',
  deliStart: '2026-11-02',
  deliEnd: '2026-11-12',
};

describe.each(ZONES)('dates with TZ=$tz', ({ tz, offsets }) => {
  let original: string | undefined;
  beforeAll(() => {
    original = process.env.TZ;
    process.env.TZ = tz;
  });
  afterAll(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });

  it('runs in that time zone', () => {
    expect([new Date(2026, 0, 15).getTimezoneOffset(), new Date(2026, 6, 15).getTimezoneOffset()]).toEqual(offsets);
  });

  it('addDaysIso adds calendar days (SPEC cases)', () => {
    expect(addDaysIso('2026-10-02', 10)).toBe('2026-10-12');
    expect(addDaysIso('2026-10-21', 7)).toBe('2026-10-28');
    expect(addDaysIso('2026-12-28', 10)).toBe('2027-01-07');
    expect(addDaysIso('2028-02-25', 5)).toBe('2028-03-01'); // 2028 is a leap year
    expect(addDaysIso('2026-02-25', 5)).toBe('2026-03-02');
    expect(addDaysIso('2026-10-12', 0)).toBe('2026-10-12');
    expect(addDaysIso('2026-01-05', -7)).toBe('2025-12-29');
  });

  it('addDaysIso is not moved by daylight-saving changes', () => {
    // US clocks change on 2026-03-08 and 2026-11-01; `new Date(iso)` + setDate gives the wrong day in New York.
    expect(addDaysIso('2026-03-07', 1)).toBe('2026-03-08');
    expect(addDaysIso('2026-03-08', 1)).toBe('2026-03-09');
    expect(addDaysIso('2026-03-01', 10)).toBe('2026-03-11');
    expect(addDaysIso('2026-10-31', 1)).toBe('2026-11-01');
    expect(addDaysIso('2026-11-01', 1)).toBe('2026-11-02');
    expect(addDaysIso('2026-10-25', 12)).toBe('2026-11-06');
  });

  it('addDaysIso never shifts a value that is not a date', () => {
    for (const bad of ['', 'TBA', '-', 'N/A', '2026-02-30', '46297', '10/02/2026', ' 2026-10-02']) {
      expect(addDaysIso(bad, 10), bad).toBe('');
    }
    expect(addDaysIso('2026-10-02', Number.NaN)).toBe('2026-10-02');
  });

  it("toIsoDay keeps real 'YYYY-MM-DD' days only", () => {
    expect(toIsoDay('2026-10-02')).toBe('2026-10-02');
    expect(toIsoDay('2028-02-29')).toBe('2028-02-29');
    expect(toIsoDay('2026-02-30')).toBe('');
    expect(toIsoDay('2026-02-29')).toBe('');
    expect(toIsoDay('2026-13-01')).toBe('');
    expect(toIsoDay('2026-00-10')).toBe('');
    expect(toIsoDay('2026-10-32')).toBe('');
    for (const bad of ['', '-', 'N/A', 'TBA', '—', '10/02/2026', '02-Oct-2026', '2026-10-02T00:00:00Z', ' 2026-10-02', '2026-1-2']) {
      expect(toIsoDay(bad), bad).toBe('');
    }
    for (const bad of [null, undefined, true, {}, [], new Date('2026-10-02')]) {
      expect(toIsoDay(bad)).toBe('');
    }
  });

  it('toIsoDay converts Excel date serials (number or numeric text) above 25000 and below 70000, as the uploads do', () => {
    expect(toIsoDay(46297)).toBe('2026-10-02');
    expect(toIsoDay('46297')).toBe('2026-10-02');
    expect(toIsoDay(46297.75)).toBe('2026-10-02'); // a serial with a time of day
    expect(toIsoDay('46297.75')).toBe('2026-10-02');
    expect(toIsoDay(45658)).toBe('2025-01-01');
    // src/utils/excel-date.ts accepts `val > 25000 && val < 70000`: 25000 and 70000 themselves are not dates.
    const bounds: [number, string][] = [
      [25000, ''],
      [25001, '1968-06-12'],
      [69999, '2091-08-24'],
      [70000, ''],
    ];
    for (const [serial, day] of bounds) {
      expect(toIsoDay(serial), String(serial)).toBe(day);
      expect(toIsoDay(String(serial)), `'${serial}'`).toBe(day);
    }
    for (const bad of [24999, 70001, 45, '45', '24999', '70001', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(toIsoDay(bad), String(bad)).toBe('');
    }
  });

  it('toIsoDay accepts exactly the serials the uploads convert (formatExcelDate), with the same day', () => {
    const serials = [24999, 24999.99, 25000, 25000.25, 25000.5, 25001, 46297.75, 69999, 69999.5, 69999.99, 70000, 70000.01, 70001];
    for (const serial of serials) {
      const upload = formatExcelDate(serial);
      const converted = /^\d{4}-\d{2}-\d{2}$/.test(upload);
      expect(converted, `formatExcelDate(${serial})`).toBe(serial > 25000 && serial < 70000);
      expect(toIsoDay(serial), String(serial)).toBe(converted ? upload : '');
      expect(toIsoDay(String(serial)), `'${serial}'`).toBe(converted ? upload : '');
    }
  });

  it("gives the user's example: T&A 2026-10-02..2026-10-21 + Heatset (10/7) = 2026-10-12..2026-10-28", () => {
    const lead = computeLead(D9, ['heatset']);
    expect(lead).toEqual({
      startDays: 10,
      endDays: 7,
      startFrom: ['Heatset'],
      endFrom: ['Heatset'],
      startFromIds: ['heatset'],
      endFromIds: ['heatset'],
    });
    expect(computeGuideDefaults(ORDER, lead)).toEqual({
      ydStart: '2026-09-28',
      ydEnd: '',
      knitStart: '2026-10-12',
      knitEnd: '2026-10-28',
      dyeStart: '2026-10-15',
      dyeEnd: '2026-10-30',
      floorStart: '2026-11-02',
      floorEnd: '2026-11-12',
      lockStart: '',
      lockEnd: '',
    });
  });

  it("leaves 'TBA', '-' and other non-dates blank and unshifted", () => {
    const dates = computeGuideDefaults(
      { yarnDate: 'TBA', knitStart: 'TBA', knitEnd: '-', dyeStart: '', dyeEnd: 'N/A', deliStart: '2026-02-30', deliEnd: '2026-11-12' },
      { startDays: 10, endDays: 7 }
    );
    expect(dates).toEqual({
      ydStart: '',
      ydEnd: '',
      knitStart: '',
      knitEnd: '',
      dyeStart: '',
      dyeEnd: '',
      floorStart: '',
      floorEnd: '2026-11-12',
      lockStart: '',
      lockEnd: '',
    });
    // One side missing: the other side is still shifted.
    expect(computeGuideDefaults({ knitStart: '', knitEnd: '2026-10-21' }, { startDays: 10, endDays: 7 }).knitEnd).toBe('2026-10-28');
  });
});

describe('computeLead (D10: per-column maxima)', () => {
  const NONE = { startDays: 0, endDays: 0, startFrom: [], endFrom: [], startFromIds: [], endFromIds: [] };

  it('none: 0/0', () => {
    expect(computeLead(D9, [])).toEqual(NONE);
    expect(computeLead(D9, null)).toEqual(NONE);
    expect(computeLead(null, ['heatset'])).toEqual(NONE);
  });

  it('one', () => {
    expect(computeLead(D9, ['singeing'])).toEqual({
      startDays: 7,
      endDays: 7,
      startFrom: ['Singeing'],
      endFrom: ['Singeing'],
      startFromIds: ['singeing'],
      endFromIds: ['singeing'],
    });
  });

  it('A 10/3 + B 8/7 gives +10/+7: start from A, end from B (never the sum)', () => {
    expect(computeLead([crit('A', 10, 3), crit('B', 8, 7)], ['A', 'B'])).toEqual({
      startDays: 10,
      endDays: 7,
      startFrom: ['A'],
      endFrom: ['B'],
      startFromIds: ['A'],
      endFromIds: ['B'],
    });
  });

  it('Heatset 10/7 + CPB 12/9 gives 12/9', () => {
    expect(computeLead(D9, ['heatset', 'cpb'])).toEqual({
      startDays: 12,
      endDays: 9,
      startFrom: ['CPB'],
      endFrom: ['CPB'],
      startFromIds: ['cpb'],
      endFromIds: ['cpb'],
    });
  });

  it('several, with ties: every criterion holding a maximum is named, in list order', () => {
    expect(computeLead(D9, ['singeing', 'heatset'])).toEqual({
      startDays: 10,
      endDays: 7,
      startFrom: ['Heatset'],
      endFrom: ['Heatset', 'Singeing'],
      startFromIds: ['heatset'],
      endFromIds: ['heatset', 'singeing'],
    });
    expect(computeLead(D9, ['yd_post', 'yd_pre'])).toEqual({
      startDays: 7,
      endDays: 4,
      startFrom: ['YD Pre', 'YD Post'],
      endFrom: ['YD Pre', 'YD Post'],
      startFromIds: ['yd_pre', 'yd_post'],
      endFromIds: ['yd_pre', 'yd_post'],
    });
    expect(computeLead(D9, D9.map((item) => item.id))).toEqual({
      startDays: 12,
      endDays: 9,
      startFrom: ['CPB'],
      endFrom: ['CPB', 'Mercerized'],
      startFromIds: ['cpb'],
      endFromIds: ['cpb', 'mercerized'],
    });
  });

  it('a Yes criterion of 0/0 alone gives 0/0 and holds both maxima', () => {
    expect(computeLead(D9, ['subcontract'])).toEqual({
      startDays: 0,
      endDays: 0,
      startFrom: ['Subcontract'],
      endFrom: ['Subcontract'],
      startFromIds: ['subcontract'],
      endFromIds: ['subcontract'],
    });
  });

  it('keeps the id when the name changes', () => {
    const renamed = D9.map((item) => (item.id === 'heatset' ? { ...item, name: 'Heat Set' } : item));
    expect(computeLead(renamed, ['heatset'])).toMatchObject({ startFrom: ['Heat Set'], startFromIds: ['heatset'], endFromIds: ['heatset'] });
  });

  it('ignores inactive, unknown, removed and repeated ids', () => {
    const list = D9.map((item) => (item.id === 'cpb' ? { ...item, active: false } : item));
    expect(computeLead(list, ['cpb', 'heatset', 'no_such_id', 'heatset'])).toEqual({
      startDays: 10,
      endDays: 7,
      startFrom: ['Heatset'],
      endFrom: ['Heatset'],
      startFromIds: ['heatset'],
      endFromIds: ['heatset'],
    });
    expect(computeLead(list, ['cpb'])).toEqual(NONE);
    // active must be exactly true
    expect(computeLead([{ ...crit('X', 5, 5), active: 'true' as unknown as boolean }], ['X']).startDays).toBe(0);
  });

  it('is the lead shown in the badge for the D10 example', () => {
    const lead = computeLead([crit('A', 10, 3), crit('B', 8, 7)], ['B', 'A']);
    expect(`+${lead.startDays}d / +${lead.endDays}d Checklist Lead Time`).toBe('+10d / +7d Checklist Lead Time');
  });
});

describe('computeGuideDefaults (D11)', () => {
  it('without a lead the T&A is used as it is, and YD End and Lock are blank', () => {
    const dates = computeGuideDefaults(ORDER);
    expect(dates.knitStart).toBe('2026-10-02');
    expect(dates.knitEnd).toBe('2026-10-21');
    expect([dates.ydEnd, dates.lockStart, dates.lockEnd]).toEqual(['', '', '']);
    expect(Object.keys(dates)).toEqual([...GUIDE_DATE_KEYS]);
  });

  it('may give Knit Start after Knit End (shown as a warning only)', () => {
    const dates = computeGuideDefaults({ knitStart: '2026-10-02', knitEnd: '2026-10-04' }, computeLead(D9, ['cpb']));
    expect([dates.knitStart, dates.knitEnd]).toEqual(['2026-10-14', '2026-10-13']);
  });

  it('reads Excel serials in the T&A, and works on a missing order', () => {
    expect(computeGuideDefaults({ knitStart: 46297 }, { startDays: 10 }).knitStart).toBe('2026-10-12');
    expect(computeGuideDefaults(null)).toEqual(Object.fromEntries(GUIDE_DATE_KEYS.map((key) => [key, ''])));
  });
});

describe('guideRowsChanged', () => {
  const live = computeGuideDefaults(ORDER, { startDays: 10, endDays: 7 });

  it('reports the rows whose Start or End differs, in guide order', () => {
    expect(guideRowsChanged(live, { ...live })).toEqual([]);
    expect(guideRowsChanged({ ...live, knitEnd: '2026-10-21' }, live)).toEqual(['knit']);
    expect(guideRowsChanged({ ...live, lockStart: '2026-11-20', ydStart: '' }, live)).toEqual(['yd', 'lock']);
  });

  it('treats a missing cell as blank', () => {
    const { ydEnd, lockStart, lockEnd, ...rest } = live;
    expect([ydEnd, lockStart, lockEnd]).toEqual(['', '', '']);
    expect(guideRowsChanged(rest, live)).toEqual([]);
    expect(guideRowsChanged(null, undefined)).toEqual([]);
    expect(guideRowsChanged(null, live)).toEqual(['yd', 'knit', 'dye', 'floor']);
  });

  it('compares the stored T&A basis with the current one (a changed T&A shows on its row only)', () => {
    const atSave = computeGuideDefaults(ORDER, { startDays: 10, endDays: 7 });
    const now = computeGuideDefaults({ ...ORDER, dyeEnd: '2026-11-01' }, { startDays: 12, endDays: 9 });
    expect(guideRowsChanged(atSave, now)).toEqual(['knit', 'dye']);
  });
});

describe('isIsoDay', () => {
  it("is true only for a real 'YYYY-MM-DD' day", () => {
    expect(isIsoDay('2026-10-02')).toBe(true);
    for (const bad of ['', '2026-02-30', '46297', 46297, null, 'TBA']) expect(isIsoDay(bad)).toBe(false);
  });
});

describe('Booking Qty & Qty Setup matching', () => {
  it('parses numbers and comma-formatted numeric strings', () => {
    expect(parseBookingQtyKg(1326)).toBe(1326);
    expect(parseBookingQtyKg('1,326')).toBe(1326);
    expect(parseBookingQtyKg(' 5,000.5 ')).toBe(5000.5);
    expect(parseBookingQtyKg(0)).toBe(0);
    for (const bad of [-5, '', '-', 'N/A', 'abc', null, undefined, Number.NaN]) {
      expect(parseBookingQtyKg(bad)).toBeNull();
    }
  });

  it('resolves booking qty from requiredQtyKgs or item totals', () => {
    expect(resolveOrderBookingQtyKg({ requiredQtyKgs: '1,326' })).toBe(1326);
    expect(
      resolveOrderBookingQtyKg({
        requiredQtyKgs: '',
        knittingItems: [{ RequiredQtyKgs: 600 }, { RequiredQtyKgs: '900' }],
      })
    ).toBe(1500);
    expect(resolveOrderBookingQtyKg(null)).toBeNull();
  });

  it('matches all 4 Qty Setup tiers including decimal boundary values', () => {
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 0)?.id).toBe('qty_0_1500');
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 1326)?.id).toBe('qty_0_1500');
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 1500.4)?.id).toBe('qty_0_1500');
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 1500.6)?.id).toBe('qty_1501_5000');
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 5000)?.id).toBe('qty_1501_5000');
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 5001)?.id).toBe('qty_5001_12000');
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 12001)?.id).toBe('qty_12001_990000');
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, 999999)).toBeNull();
    expect(matchQtySetupTier(QTY_SETUP_DEFAULTS, null)).toBeNull();
  });
});

describe('computeColorAutoPlan (Rules 01.1 - 05)', () => {
  const tier1 = QTY_SETUP_DEFAULTS[0]; // 0 - 1500
  const tier3 = QTY_SETUP_DEFAULTS[2]; // 5001 - 12000

  it('Rule 01.1 + Rule 02 + Rule 03 + Rule 04 without YD Pre/Post and without Peach/Brush', () => {
    const res = computeColorAutoPlan({
      yarnDate: '2026-11-28',
      yesIds: ['heatset', 'cpb', 'mercerized'],
      checks: D9,
      tier: tier1,
    });
    expect(res.knitRule).toBe('rule01_1');
    expect(res.ydRule).toBe('');
    expect(res.peachBrushApplied).toBe(false);
    expect(res.lead).toMatchObject({ startDays: 12, endDays: 9 });
    expect(res.autoPlan).toEqual({
      ydStart: '',
      ydEnd: '',
      knitStart: '2026-12-02', // 2026-11-28 + 4
      knitEnd: '2026-12-06', // 2026-12-02 + 4
      dyeStart: '2026-12-14', // 2026-12-02 + 12
      dyeEnd: '2026-12-15', // 2026-12-06 + 9
      floorStart: '2026-12-21', // 2026-12-14 + 7
      floorEnd: '2026-12-22', // 2026-12-15 + 7
      lockStart: '2026-12-26', // 2026-12-14 + 12
      lockEnd: '2026-12-27', // 2026-12-15 + 12
    });
  });

  it('Rule 01.2 (Knit-YD Pre) + Rule 05 (YD Pre)', () => {
    const res = computeColorAutoPlan({
      yarnDate: '2026-11-28',
      yesIds: ['yd_pre', 'semibleach'],
      checks: D9,
      tier: tier1,
    });
    expect(res.knitRule).toBe('rule01_2_pre');
    expect(res.ydRule).toBe('yd_pre');
    expect(res.lead).toMatchObject({ startDays: 7, endDays: 5 }); // yd_pre start 7 vs semibleach end 5
    expect(res.autoPlan).toEqual({
      ydStart: '2026-12-05', // +7
      ydEnd: '2026-12-12', // ydStart + 7
      knitStart: '2026-12-02', // +4
      knitEnd: '2026-12-07', // knitStart + 5
      dyeStart: '2026-12-09', // knitStart + 7
      dyeEnd: '2026-12-12', // knitEnd + 5
      floorStart: '2026-12-16', // dyeStart + 7
      floorEnd: '2026-12-19', // dyeEnd + 7
      lockStart: '2026-12-21', // dyeStart + 12
      lockEnd: '2026-12-24', // dyeEnd + 12
    });
  });

  it('Rule 01.2 (Knit-YD Post negative start) + Peach/Brush (Floor/Lock only) + YD Post wins over YD Pre', () => {
    const res = computeColorAutoPlan({
      yarnDate: '2026-11-28',
      yesIds: ['yd_pre', 'yd_post', 'peach_brush'],
      checks: D9,
      tier: tier3,
    });
    expect(res.knitRule).toBe('rule01_2_post');
    expect(res.ydRule).toBe('yd_post');
    expect(res.peachBrushApplied).toBe(true);
    // Peach/Brush is excluded from Dyeing lead; YD Post (7/4) remains.
    expect(res.lead).toMatchObject({ startDays: 7, endDays: 4, startFromIds: ['yd_pre', 'yd_post'] });
    // When no Dyeing criteria are Yes (even if Peach/Brush alone is Yes), Rule 02 uses allNoDays (default 7).
    expect(computeDyeingLead(D9, ['peach_brush'])).toMatchObject({
      startDays: DEFAULT_ALL_NO_DAYS,
      endDays: DEFAULT_ALL_NO_DAYS,
      startFrom: ['All Criteria No'],
      endFrom: ['All Criteria No'],
      startFromIds: [],
      endFromIds: [],
    });
    expect(res.autoPlan).toEqual({
      ydStart: '2026-12-06', // 2026-11-28 + 8
      ydEnd: '2026-12-26', // ydStart + 20
      knitStart: '2026-11-22', // 2026-11-28 - 6 (before Yarn Date!)
      knitEnd: '2026-12-12', // knitStart + 20
      dyeStart: '2026-11-29', // knitStart + 7
      dyeEnd: '2026-12-16', // knitEnd + 4
      floorStart: '2026-12-13', // dyeStart + 7 + 7
      floorEnd: '2026-12-30', // dyeEnd + 7 + 7
      lockStart: '2026-12-18', // dyeStart + 12 + 7
      lockEnd: '2027-01-04', // dyeEnd + 12 + 7
    });
  });

  it('Rule 02 uses All-No Start & End days when all Check Points are No (and supports custom allNoDays)', () => {
    const allNoDefault = computeColorAutoPlan({
      yarnDate: '2026-11-28',
      yesIds: [],
      checks: D9,
      tier: tier1,
    });
    expect(allNoDefault.lead).toMatchObject({
      startDays: 7,
      endDays: 7,
      startFrom: ['All Criteria No'],
      endFrom: ['All Criteria No'],
    });
    expect(allNoDefault.autoPlan).toEqual({
      ydStart: '',
      ydEnd: '',
      knitStart: '2026-12-02', // +4
      knitEnd: '2026-12-06', // +4
      dyeStart: '2026-12-09', // knitStart + 7
      dyeEnd: '2026-12-13', // knitEnd + 7
      floorStart: '2026-12-16', // dyeStart + 7
      floorEnd: '2026-12-20', // dyeEnd + 7
      lockStart: '2026-12-21', // dyeStart + 12
      lockEnd: '2026-12-25', // dyeEnd + 12
    });

    const allNoCustom = computeColorAutoPlan({
      yarnDate: '2026-11-28',
      yesIds: [],
      checks: D9,
      tier: tier1,
      allNoDays: 10,
    });
    expect(allNoCustom.autoPlan.dyeStart).toBe('2026-12-12'); // Dec 02 + 10
    expect(allNoCustom.autoPlan.dyeEnd).toBe('2026-12-16'); // Dec 06 + 10
    expect(allNoCustom.autoPlan.floorStart).toBe('2026-12-19');
    expect(allNoCustom.autoPlan.lockStart).toBe('2026-12-24');

    // Only Peach/Brush = Yes: Dyeing still uses custom allNoDays (5), while Floor/Lock add Peach/Brush (+7)!
    const peachOnly = computeColorAutoPlan({
      yarnDate: '2026-11-28',
      yesIds: ['peach_brush'],
      checks: D9,
      tier: tier1,
      allNoDays: 5,
    });
    expect(peachOnly.autoPlan.dyeStart).toBe('2026-12-07'); // Dec 02 + 5
    expect(peachOnly.autoPlan.dyeEnd).toBe('2026-12-11'); // Dec 06 + 5
    expect(peachOnly.autoPlan.floorStart).toBe('2026-12-21'); // Dec 07 + 7 + 7 Peach
    expect(peachOnly.autoPlan.lockStart).toBe('2026-12-26'); // Dec 07 + 12 + 7 Peach

    // Subcontract (0/0) set to Yes uses 0/0, NOT allNoDays
    const subcontract = computeColorAutoPlan({
      yarnDate: '2026-11-28',
      yesIds: ['subcontract'],
      checks: D9,
      tier: tier1,
      allNoDays: 7,
    });
    expect(subcontract.lead).toMatchObject({ startDays: 0, endDays: 0, startFromIds: ['subcontract'] });
    expect(subcontract.autoPlan.dyeStart).toBe('2026-12-02');
  });

  it('returns blank dates when yarnDate or tier is missing', () => {
    const noYarn = computeColorAutoPlan({ yarnDate: '', yesIds: ['cpb'], checks: D9, tier: tier1 });
    expect(noYarn.autoPlan.knitStart).toBe('');
    expect(noYarn.knitRule).toBe('');
    const noTier = computeColorAutoPlan({ yarnDate: '2026-11-28', yesIds: ['cpb'], checks: D9, tier: null });
    expect(noTier.autoPlan.dyeStart).toBe('');
  });
});

describe('collectOrderColors', () => {
  it('collects case-insensitive unique colors in department order with Default fallback', () => {
    expect(
      collectOrderColors({
        knittingItems: [{ Color: 'Black' }, { itemData: { Color: ' black ' } }],
        dyeingItems: [{ Color: 'Dark Navy' }],
        deliveryItems: [{ Colour: 'Grey Marl' }, { Color: 'N/A' }],
      })
    ).toEqual([
      { colorKey: 'black', color: 'Black' },
      { colorKey: 'dark navy', color: 'Dark Navy' },
      { colorKey: 'grey marl', color: 'Grey Marl' },
    ]);
    expect(collectOrderColors({ ydItems: [{ BodyPart: 'Collar' }] })).toEqual([
      { colorKey: DEFAULT_COLOR_KEY, color: 'Default' },
    ]);
  });
});
