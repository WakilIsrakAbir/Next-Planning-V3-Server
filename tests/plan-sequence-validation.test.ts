import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/app.js';
import { DeptValidOrders } from '../src/models/DeptValidOrders.model.js';
import { Order } from '../src/models/Order.model.js';
import { OrderDate } from '../src/models/OrderDate.model.js';
import { User } from '../src/models/User.model.js';
import { OrderService } from '../src/services/order.service.js';
import { createTestUser, requestJson, startApp, type RunningApp } from './helpers/http.js';
import { clearCollections, closeTestDb, openTestDb } from './helpers/local-mongo.js';
import { insertOrder, planRows, storedDocs } from './helpers/plan-data.js';

vi.mock('../src/config/env.js', () => import('./helpers/test-env.js'));

/**
 * Sequential Departmental Planning Validation (Rules 2.1 - 2.4):
 *   1. Knitting Plan -> 2. YD Plan (when ydItems present) -> 3. Dyeing Plan
 *   -> 4. Delivery Plan (Floor) -> 5. Delivery Plan (Lock)
 * Verified across both POST /api/orders/save-plans and POST /api/orders/save-dates,
 * for both Planner and Admin roles.
 */

const DB = 'v3t_plan_sequence_validation';
let running: RunningApp;
let adminToken = '';
let plannerToken = '';

const post = (path: string, body: unknown, token = plannerToken) => requestJson(running.baseUrl, 'POST', path, token, body);

beforeAll(async () => {
  await openTestDb(DB, [Order, OrderDate, User, DeptValidOrders]);
  running = await startApp(app);
  adminToken = await createTestUser('Admin', 'v3t_seq_admin');
  plannerToken = await createTestUser('Planner', 'v3t_seq_planner');
});

afterAll(async () => {
  if (running) await running.close();
  await closeTestDb();
});

beforeEach(async () => {
  await clearCollections(['orders', 'orderdates', 'deptvalidorders']);
  OrderService.clearReportCache();
});

function makeYdOrderSeqPlans(orderNo: string, planType: '' | 'Tentative' | 'Confirm' = 'Confirm') {
  return [
    {
      department: 'knitting',
      fabricItems: planRows(orderNo, 'knitting', 1, planType, { startDate: '2026-12-01', endDate: '2026-12-10', yarnDate: '2026-11-25' }),
      orderStatus: 'On Process',
    },
    {
      department: 'yd',
      fabricItems: planRows(orderNo, 'yd', 1, planType, { startDate: '2026-12-03', endDate: '2026-12-12' }),
      orderStatus: 'On Process',
    },
    {
      department: 'dyeing',
      fabricItems: planRows(orderNo, 'dyeing', 1, planType, { startDate: '2026-12-05', endDate: '2026-12-15' }),
      orderStatus: 'On Process',
    },
    {
      department: 'delivery',
      fabricItems: planRows(orderNo, 'delivery', 1, planType, {
        floorStartDate: '2026-12-07',
        floorEndDate: '2026-12-18',
        floorPlanType: planType,
        startDate: '2026-12-10',
        endDate: '2026-12-20',
      }),
      orderStatus: 'On Process',
    },
  ];
}

describe('Sequential planning validation on save-plans & save-dates', () => {
  it('allows valid full 5-stage YD sequence (Knitting -> YD -> Dyeing -> Delivery Floor -> Delivery Lock)', async () => {
    await insertOrder('V3T-SEQ-1', { yd: 1, knitting: 1, dyeing: 1, delivery: 1 });
    const res = await post('/api/orders/save-plans', {
      orderNo: 'V3T-SEQ-1',
      plans: makeYdOrderSeqPlans('V3T-SEQ-1', 'Confirm'),
    });
    expect(res.status).toBe(200);
    expect(res.body.planStatuses).toEqual({
      knitting: 'Confirm',
      yd: 'Confirm',
      dyeing: 'Confirm',
      delivery: 'Confirm',
    });
  });

  it('skips YD stage when order has no ydItems (Knitting <-> Dyeing directly)', async () => {
    await insertOrder('V3T-SEQ-NOYD', { knitting: 1, dyeing: 1, delivery: 1 });
    const res = await post('/api/orders/save-plans', {
      orderNo: 'V3T-SEQ-NOYD',
      plans: [
        {
          department: 'knitting',
          fabricItems: planRows('V3T-SEQ-NOYD', 'knitting', 1, 'Confirm', { startDate: '2026-12-01', endDate: '2026-12-10', yarnDate: '2026-11-25' }),
        },
        {
          department: 'dyeing',
          fabricItems: planRows('V3T-SEQ-NOYD', 'dyeing', 1, 'Confirm', { startDate: '2026-12-02', endDate: '2026-12-12' }),
        },
      ],
    });
    expect(res.status).toBe(200);

    // Direct save-dates of Dyeing earlier than Knitting still fails on non-YD order
    const bad = await post('/api/orders/save-dates', {
      orderNo: 'V3T-SEQ-NOYD',
      department: 'dyeing',
      fabricItems: planRows('V3T-SEQ-NOYD', 'dyeing', 1, 'Tentative', { startDate: '2026-11-30', endDate: '2026-12-12' }),
    });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID');
    expect(bad.body.message).toContain('Dyeing Plan Start Date cannot be earlier than Knitting Plan Start Date');
  });

  it('Rule 2.1.1 & 2.1.2: enforces forward Start >= Prev Start and End >= Prev End across all stages (for Admin too)', async () => {
    const orderNo = 'V3T-SEQ-21';
    await insertOrder(orderNo, { yd: 1, knitting: 1, dyeing: 1, delivery: 1 });
    const seed = await post('/api/orders/save-plans', { orderNo, plans: makeYdOrderSeqPlans(orderNo, 'Tentative') }, adminToken);
    expect(seed.status).toBe(200);
    const before = await storedDocs(orderNo);

    const invalidCases: Array<[string, Record<string, any>[], RegExp]> = [
      [
        'yd',
        planRows(orderNo, 'yd', 1, 'Tentative', { startDate: '2026-11-30', endDate: '2026-12-12' }),
        /YD Plan Start Date cannot be earlier than Knitting Plan Start Date/,
      ],
      [
        'yd',
        planRows(orderNo, 'yd', 1, 'Tentative', { startDate: '2026-12-03', endDate: '2026-12-09' }),
        /YD Plan End Date cannot be earlier than Knitting Plan End Date/,
      ],
      [
        'dyeing',
        planRows(orderNo, 'dyeing', 1, 'Tentative', { startDate: '2026-12-02', endDate: '2026-12-15' }),
        /Dyeing Plan Start Date cannot be earlier than YD Plan Start Date/,
      ],
      [
        'delivery',
        planRows(orderNo, 'delivery', 1, 'Tentative', {
          floorStartDate: '2026-12-04',
          floorEndDate: '2026-12-18',
          floorPlanType: 'Tentative',
          startDate: '2026-12-10',
          endDate: '2026-12-20',
        }),
        /Delivery Plan \(Floor\) Start Date cannot be earlier than Dyeing Plan Start Date/,
      ],
      [
        'delivery',
        planRows(orderNo, 'delivery', 1, 'Tentative', {
          floorStartDate: '2026-12-07',
          floorEndDate: '2026-12-14',
          floorPlanType: 'Tentative',
          startDate: '2026-12-10',
          endDate: '2026-12-20',
        }),
        /Delivery Plan \(Floor\) End Date cannot be earlier than Dyeing Plan End Date/,
      ],
      [
        'delivery',
        planRows(orderNo, 'delivery', 1, 'Tentative', {
          floorStartDate: '2026-12-07',
          floorEndDate: '2026-12-18',
          floorPlanType: 'Tentative',
          startDate: '2026-12-06',
          endDate: '2026-12-20',
        }),
        /Delivery Plan \((Floor|Lock)\) Start Date/,
      ],
      [
        'delivery',
        planRows(orderNo, 'delivery', 1, 'Tentative', {
          floorStartDate: '2026-12-07',
          floorEndDate: '2026-12-18',
          floorPlanType: 'Tentative',
          startDate: '2026-12-10',
          endDate: '2026-12-17',
        }),
        /Delivery Plan \((Floor|Lock)\) End Date/,
      ],
    ];

    for (const [department, fabricItems, pattern] of invalidCases) {
      const sp = await post('/api/orders/save-plans', { orderNo, plans: [{ department, fabricItems }] }, adminToken);
      expect(sp.status).toBe(400);
      expect(sp.body.code).toBe('INVALID');
      expect(sp.body.message).toMatch(pattern);

      const sd = await post('/api/orders/save-dates', { orderNo, department, fabricItems }, adminToken);
      expect(sd.status).toBe(400);
      expect(sd.body.code).toBe('INVALID');
      expect(sd.body.message).toMatch(pattern);
    }

    expect(await storedDocs(orderNo)).toEqual(before);
  });

  it('Rule 2.3.1 & 2.3.2: Pending preceding blocks Tentative/Confirm; Tentative preceding blocks Confirm', async () => {
    const orderNo = 'V3T-SEQ-23';
    await insertOrder(orderNo, { yd: 1, knitting: 1, dyeing: 1, delivery: 1 });

    // Knitting Pending -> YD cannot be Tentative or Confirm
    const knitPending = await post('/api/orders/save-dates', {
      orderNo,
      department: 'knitting',
      fabricItems: planRows(orderNo, 'knitting', 1, '', { startDate: '2026-12-01', endDate: '2026-12-10', yarnDate: '2026-11-25' }),
    });
    expect(knitPending.status).toBe(200);

    for (const badType of ['Tentative', 'Confirm']) {
      const res = await post('/api/orders/save-plans', {
        orderNo,
        plans: [{ department: 'yd', fabricItems: planRows(orderNo, 'yd', 1, badType, { startDate: '2026-12-03', endDate: '2026-12-12' }) }],
      });
      expect(res.status).toBe(400);
      expect(res.body.message).toContain(`Knitting Plan Plan Type is Pending. YD Plan Plan Type cannot be ${badType}.`);
    }

    // Knitting Tentative -> YD Tentative ok, Dyeing Confirm blocked (2.3.2)
    const tentativeSeed = await post('/api/orders/save-plans', {
      orderNo,
      plans: makeYdOrderSeqPlans(orderNo, 'Tentative'),
    });
    expect(tentativeSeed.status).toBe(200);

    const dyeConfirm = await post('/api/orders/save-dates', {
      orderNo,
      department: 'dyeing',
      fabricItems: planRows(orderNo, 'dyeing', 1, 'Confirm', { startDate: '2026-12-05', endDate: '2026-12-15' }),
    });
    expect(dyeConfirm.status).toBe(400);
    expect(dyeConfirm.body.message).toContain('YD Plan Plan Type is Tentative. Dyeing Plan Plan Type cannot be Confirm.');

    // Delivery Floor Tentative -> Delivery Lock Confirm blocked (2.3.2)
    const lockConfirm = await post('/api/orders/save-plans', {
      orderNo,
      plans: [
        {
          department: 'delivery',
          fabricItems: planRows(orderNo, 'delivery', 1, 'Confirm', {
            floorStartDate: '2026-12-07',
            floorEndDate: '2026-12-18',
            floorPlanType: 'Tentative',
            startDate: '2026-12-10',
            endDate: '2026-12-20',
          }),
        },
      ],
    });
    expect(lockConfirm.status).toBe(400);
    expect(lockConfirm.body.message).toMatch(/Delivery Plan \((Floor|Lock)\) Plan Type .* cannot be (Confirm|Tentative)\./);
  });

  it('Rule 2.4.1, 2.4.2, 2.4.3: Backward date & Plan Type modification restrictions', async () => {
    const orderNo = 'V3T-SEQ-24';
    await insertOrder(orderNo, { yd: 1, knitting: 1, dyeing: 1, delivery: 1 });
    const seed = await post('/api/orders/save-plans', { orderNo, plans: makeYdOrderSeqPlans(orderNo, 'Confirm') }, adminToken);
    expect(seed.status).toBe(200);

    // 2.4.1: Moving Knitting Start later than YD Start (2026-12-03) or clearing Knitting End while YD exists
    const lateStart = await post(
      '/api/orders/save-plans',
      {
        orderNo,
        plans: [{ department: 'knitting', fabricItems: planRows(orderNo, 'knitting', 1, 'Confirm', { startDate: '2026-12-04', endDate: '2026-12-10', yarnDate: '2026-11-25' }) }],
      },
      adminToken
    );
    expect(lateStart.status).toBe(400);
    expect(lateStart.body.message).toContain('Knitting Plan Start Date cannot be later than YD Plan Start Date');

    const clearedEnd = await post('/api/orders/save-dates', {
      orderNo,
      department: 'dyeing',
      fabricItems: planRows(orderNo, 'dyeing', 1, '', { startDate: '2026-12-05', endDate: '' }),
    });
    expect(clearedEnd.status).toBe(400);

    // 2.4.2: Forward Confirm -> Preceding cannot become Tentative or Pending
    for (const badType of ['', 'Tentative']) {
      const res = await post(
        '/api/orders/save-plans',
        {
          orderNo,
          plans: [{ department: 'yd', fabricItems: planRows(orderNo, 'yd', 1, badType, { startDate: '2026-12-03', endDate: '2026-12-12' }) }],
        },
        adminToken
      );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Dyeing Plan Plan Type is Confirm\. YD Plan Plan Type cannot be (Pending|Tentative)\./);
    }

    // 2.4.3: Forward Tentative -> Preceding cannot become Pending (but can downgrade from Confirm to Tentative)
    const downgradeDeliveryToTentative = await post('/api/orders/save-plans', {
      orderNo,
      plans: [
        {
          department: 'delivery',
          fabricItems: planRows(orderNo, 'delivery', 1, 'Tentative', {
            floorStartDate: '2026-12-07',
            floorEndDate: '2026-12-18',
            floorPlanType: 'Tentative',
            startDate: '2026-12-10',
            endDate: '2026-12-20',
          }),
        },
      ],
    });
    expect(downgradeDeliveryToTentative.status).toBe(200);

    // Dyeing -> Tentative allowed while Delivery Floor is Tentative
    const dyeToTentative = await post('/api/orders/save-dates', {
      orderNo,
      department: 'dyeing',
      fabricItems: planRows(orderNo, 'dyeing', 1, 'Tentative', { startDate: '2026-12-05', endDate: '2026-12-15' }),
    });
    expect(dyeToTentative.status).toBe(200);

    // Dyeing -> Pending ('') blocked while Delivery Floor is Tentative
    const dyeToPending = await post('/api/orders/save-plans', {
      orderNo,
      plans: [{ department: 'dyeing', fabricItems: planRows(orderNo, 'dyeing', 1, '', { startDate: '2026-12-05', endDate: '2026-12-15' }) }],
    });
    expect(dyeToPending.status).toBe(400);
    expect(dyeToPending.body.message).toContain('Delivery Plan (Floor) Plan Type is Tentative. Dyeing Plan Plan Type cannot be Pending.');
  });
});
