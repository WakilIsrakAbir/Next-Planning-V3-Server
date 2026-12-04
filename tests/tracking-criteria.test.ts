import * as XLSX from 'xlsx';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeptValidOrders } from '../src/models/DeptValidOrders.model.js';
import { Order } from '../src/models/Order.model.js';
import { OrderDate } from '../src/models/OrderDate.model.js';
import { OrderService } from '../src/services/order.service.js';
import { ReportExportService } from '../src/services/report-export.service.js';
import { clearCollections, closeTestDb, openTestDb } from './helpers/local-mongo.js';

const DB = 'v3t_tracking_criteria';

beforeAll(async () => {
  await openTestDb(DB, [Order, OrderDate, DeptValidOrders]);
});

afterAll(async () => {
  await closeTestDb();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await clearCollections(['orders', 'orderdates', 'deptvalidorders']);
  OrderService.clearReportCache();
});

describe('Attach 01 Criteria Tracking & Excel Export', () => {
  async function seedTrackingOrder() {
    await Order.create([
      {
        orderNo: '272084',
        buyer: 'VARNER',
        ydPlanStatus: 'Confirm',
        knittingPlanStatus: 'Confirm',
        dyeingPlanStatus: 'Confirm',
        deliveryPlanStatus: 'Confirm',
        ydItems: [{ OrderNo: '272084', Color: 'Black' }],
        knittingItems: [{ OrderNo: '272084', Color: 'Black', ProdQty: 200, BalQty: 50 }],
        dyeingItems: [{ OrderNo: '272084', Color: 'Black', 'Dyeing Prod.': 3909, 'Dyeing Bal.': 64 }],
        deliveryItems: [{ OrderNo: '272084', Color: 'Black', NetDeliveryQtyKgs: 3800, 'Deli. Bal.': 100 }],
      },
      {
        orderNo: '272118',
        buyer: 'VOGUE SOURCING LIMITED',
        dyeingPlanStatus: 'Confirm',
        dyeingItems: [{ OrderNo: '272118', Color: 'Navy', 'Dyeing Prod.': 11385, 'Dyeing Bal.': 8 }],
      },
    ]);

    await OrderDate.create([
      {
        orderNo: '272084',
        ydStatus: 'Confirm',
        yd: [{ itemData: {}, planType: 'Confirm', startDate: '2026-09-01', endDate: '2026-09-05' }],
        knittingStatus: 'Confirm',
        knitting: [{ itemData: {}, planType: 'Confirm', startDate: '2026-09-06', endDate: '2026-09-10' }],
        dyeingStatus: 'Confirm',
        dyeing: [
          {
            itemData: { Unit: 'EFL', ProcessName: 'Solid', 'Dyeing Prod.': 3909, 'Dyeing Bal.': 64 },
            planType: 'Confirm',
            startDate: '2026-09-13',
            endDate: '2026-10-18',
          },
        ],
        deliveryStatus: 'Confirm',
        delivery: [
          {
            itemData: {},
            floorPlanType: 'Confirm',
            floorStartDate: '2026-10-20',
            floorEndDate: '2026-10-25',
            planType: 'Confirm',
            startDate: '2026-10-28',
            endDate: '2026-11-05',
          },
        ],
      },
      {
        orderNo: '272118',
        dyeingStatus: 'Confirm',
        dyeing: [
          {
            itemData: { Unit: 'ESL', ProcessName: 'YD', 'Dyeing Prod.': 11385, 'Dyeing Bal.': 8 },
            planType: 'Confirm',
            startDate: '2026-09-15',
            endDate: '2026-09-30',
          },
        ],
      },
    ]);
  }

  it('expands orders into Start/End criteria rows, filters by criteria and Plan Date range, and paginates criteria rows', async () => {
    await seedTrackingOrder();

    // All criteria on Pending tab (2 orders x 2 milestones = 4 rows)
    const allRes = await OrderService.getTrackingData({
      dept: 'dyeing',
      status: 'Pending',
      view: 'criteria',
      criteria: 'Start,End',
      page: 1,
      limit: 2,
    });
    expect(allRes.total).toBe(4);
    expect(allRes.totalPages).toBe(2);
    expect(allRes.orders.map((r) => [r.orderNo, r.criteria, r.planDate])).toEqual([
      ['272118', 'Start', '2026-09-15'],
      ['272118', 'End', '2026-09-30'],
    ]);

    const page2 = await OrderService.getTrackingData({
      dept: 'dyeing',
      status: 'Pending',
      view: 'criteria',
      criteria: 'Start,End',
      page: 2,
      limit: 2,
    });
    expect(page2.orders.map((r) => [r.orderNo, r.criteria, r.planDate])).toEqual([
      ['272084', 'Start', '2026-09-13'],
      ['272084', 'End', '2026-10-18'],
    ]);
    expect(page2.orders[0].extProd).toBe(3909);
    expect(page2.orders[0].extBal).toBe(64);

    // Filter Criteria=End with Plan Date in September: only 272118 End (2026-09-30) matches!
    const sepEnd = await OrderService.getTrackingData({
      dept: 'dyeing',
      status: 'Pending',
      view: 'criteria',
      criteria: 'End',
      planMin: '2026-09-01',
      planMax: '2026-09-30',
    });
    expect(sepEnd.total).toBe(1);
    expect(sepEnd.orders[0]).toMatchObject({
      orderNo: '272118',
      criteria: 'End',
      planDate: '2026-09-30',
    });
  });

  it('persists Start vs End Fail Reason & Related Dept independently and supports YD, Knitting, Delivery Floor & Delivery Lock', async () => {
    await seedTrackingOrder();

    await OrderService.savePlanningDates({
      orderNo: '272084',
      department: 'dyeingActual',
      fabricItems: [],
      actualData: {
        actualStart: '2026-09-14',
        actualEnd: '',
        startFailReason: 'Dye + H/set delay',
        startRelatedDept: 'Finishing+ Dye',
        endFailReason: 'Waiting gray',
        endRelatedDept: 'Knitting',
        failReason: 'Dye + H/set delay',
        relatedDept: 'Finishing+ Dye',
        status: 'Pending',
      },
    });

    const critRows = await OrderService.getTrackingData({
      dept: 'dyeing',
      status: 'Pending',
      view: 'criteria',
      criteria: 'Start,End',
    });
    const r272084Start = critRows.orders.find((r) => r.orderNo === '272084' && r.criteria === 'Start');
    const r272084End = critRows.orders.find((r) => r.orderNo === '272084' && r.criteria === 'End');
    expect(r272084Start).toMatchObject({
      actualDate: '2026-09-14',
      failReason: 'Dye + H/set delay',
      relatedDept: 'Finishing+ Dye',
    });
    expect(r272084End).toMatchObject({
      actualDate: '',
      failReason: 'Waiting gray',
      relatedDept: 'Knitting',
    });

    // Verify Delivery Floor vs Delivery Lock (delivery / deliverylock alias) + YD + Knitting
    const floorRows = await OrderService.getTrackingData({ dept: 'deliveryfloor', status: 'Pending', view: 'criteria' });
    expect(floorRows.orders.map((r) => [r.criteria, r.planDate])).toEqual([
      ['Start', '2026-10-20'],
      ['End', '2026-10-25'],
    ]);
    const lockRows = await OrderService.getTrackingData({ dept: 'deliverylock', status: 'Pending', view: 'criteria' });
    expect(lockRows.orders.map((r) => [r.criteria, r.planDate])).toEqual([
      ['Start', '2026-10-28'],
      ['End', '2026-11-05'],
    ]);
    const ydRows = await OrderService.getTrackingData({ dept: 'yd', status: 'Pending', view: 'criteria' });
    expect(ydRows.orders.map((r) => [r.criteria, r.planDate])).toEqual([
      ['Start', '2026-09-01'],
      ['End', '2026-09-05'],
    ]);
    const knitRows = await OrderService.getTrackingData({ dept: 'knitting', status: 'Pending', view: 'criteria' });
    expect(knitRows.orders.map((r) => [r.criteria, r.planDate])).toEqual([
      ['Start', '2026-09-06'],
      ['End', '2026-09-10'],
    ]);

    // Legacy ?all=true mode for Tracking Filter & Report counts remains intact with extProd/extBal on planDocs
    const allMode = await OrderService.getTrackingData({ dept: 'dyeing', all: 'true' });
    expect(allMode.total).toBe(2);
    expect(allMode.planDocs.find((p) => p.orderNo === '272084')?.extProd).toBe(3909);
  });

  it('exports Attach 01 Excel format when format=criteria is requested', async () => {
    await seedTrackingOrder();
    await OrderService.savePlanningDates({
      orderNo: '272118',
      department: 'dyeingActual',
      fabricItems: [],
      actualData: {
        actualStart: '2026-09-14',
        actualEnd: '',
        startFailReason: '',
        startRelatedDept: '',
        endFailReason: 'Yd delay',
        endRelatedDept: 'YD',
        failReason: 'Yd delay',
        relatedDept: 'YD',
        status: 'Pending',
      },
    });

    const buffer = await ReportExportService.generateTrackingReport('dyeing', undefined, {
      status: 'Pending',
      criteria: 'End',
      planMin: '2026-09-01',
      planMax: '2026-09-30',
      format: 'criteria',
    });

    const wb = XLSX.read(buffer, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]]);
    expect(rows).toEqual([
      {
        SL: 1,
        'Order/Booking No.': '272118',
        Buyer: 'VOGUE SOURCING LIMITED',
        'Dyeing Prod.': '11385.00',
        'Dyeing Bal.': '8.00',
        'Plan Date': '2026-09-30',
        'Criteria (Start or End)': 'End',
        'Actual Date': '',
        Result: 'Fail',
        'Fail Reason': 'Yd delay',
        'Related Dept.': 'YD',
      },
    ]);
  });
});
