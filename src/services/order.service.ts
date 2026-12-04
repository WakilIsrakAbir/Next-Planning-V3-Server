import { Order, IOrder, PlanStatus } from '../models/Order.model.js';
import { OrderDate, IOrderDate } from '../models/OrderDate.model.js';
import { DeptValidOrders } from '../models/DeptValidOrders.model.js';
import { IOrderPlanGuide, OrderPlanGuide } from '../models/OrderPlanGuide.model.js';
import { StatusEngineService } from './status-engine.service.js';
import { escapeRegex } from '../utils/sanitize.js';
import { PLAN_DEPTS, PlanDept, fingerprintAllDepts } from '../utils/plan-fingerprint.js';
import { clearBuyersCache } from '../middleware/buyer-filter.middleware.js';
import { HttpError } from '../utils/http-error.js';
import { validatePlanSequenceForSave } from '../utils/plan-sequence-validation.js';

export interface IPaginatedOrdersResult {
  orders: any[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  buyers?: string[];
}

/** Plan counts of one department, as the department list tabs count them. */
export interface IPlanStatusCounts {
  dept: string;
  pending: number;
  tentative: number;
  confirm: number;
}

export interface IDashboardSummary {
  /** Distinct buyers across the five departments' latest files (the buyer tabs of the plan lists). */
  buyers: number;
  plans: IPlanStatusCounts[];
}

/** Where an order stands for one department's plan list. */
export interface IDeptFlags {
  /** The order is in the department's latest file (or that file has no order list), so its plan list shows it. */
  inLatestFile: boolean;
  /** The order has rows from the department's file. */
  hasItems: boolean;
}

/** GET /api/orders/:orderNo */
export interface IOrderDetails {
  order: IOrder;
  planData: IOrderDate | null;
  /** Fingerprint of each department's saved plan; the order page sends them back as save-plans `base`. */
  fingerprints: Record<PlanDept, string>;
  deptFlags: Record<PlanDept, IDeptFlags>;
  /** The order's saved Checkpoint & Planning Guide, or null before its first save. */
  guide: IOrderPlanGuide | null;
}

const DASHBOARD_DEPTS = ['yd', 'knitting', 'dyeing', 'finishing', 'delivery'];

/** The Delivery Plan (Floor) and (Lock) list keys: lists of the Delivery orders, stored under 'delivery'. */
export const DELIVERY_SPLIT_DEPTS = ['deliveryfloor', 'deliverylock'] as const;
export type DeliverySplitDept = (typeof DELIVERY_SPLIT_DEPTS)[number];
export const isDeliverySplit = (dept: unknown): dept is DeliverySplitDept =>
  (DELIVERY_SPLIT_DEPTS as readonly unknown[]).includes(dept);

export class OrderService {
  /**
   * Retrieves unique buyer names scoped to permitted buyers
   */
  static async getUniqueBuyers(allowedRawBuyers?: string[]): Promise<string[]> {
    let buyers: string[];

    if (allowedRawBuyers) {
      buyers = allowedRawBuyers.filter((b) => b && b !== '_NONE_');
    } else {
      const rawBuyers = await Order.distinct('buyer');
      buyers = rawBuyers
        .map((b) => (b ? String(b).trim() : ''))
        .filter(
          (b) =>
            b &&
            b.toUpperCase() !== 'UNDEFINED' &&
            b.toUpperCase() !== 'N/A' &&
            b.toUpperCase() !== 'GENERAL'
        );
    }

    buyers.sort((a, b) => a.localeCompare(b));
    return buyers;
  }

  private static reportCache: Map<string, { data: any; timestamp: number }> = new Map();
  private static validOrdersCache: Map<string, { validOrderNos: string[]; timestamp: number }> = new Map();
  private static deptBuyersCache: Map<string, { buyers: string[]; timestamp: number }> = new Map();
  private static deptOrdersDefaultCache: Map<string, { data: IPaginatedOrdersResult; timestamp: number }> = new Map();
  private static singleOrderCache: Map<string, { data: any; timestamp: number }> = new Map();
  private static dashboardCache: Map<string, { data: IDashboardSummary; timestamp: number }> = new Map();
  private static CACHE_TTL = 5 * 60 * 1000; // 5 minutes

  public static clearReportCache(): void {
    OrderService.reportCache.clear();
    OrderService.validOrdersCache.clear();
    OrderService.deptBuyersCache.clear();
    OrderService.deptOrdersDefaultCache.clear();
    OrderService.singleOrderCache.clear();
    OrderService.dashboardCache.clear();
    clearBuyersCache();
  }

  /**
   * Forgets this order's cached details (every `?dept` variant) on this server instance, e.g. after a guide save.
   * Keys are `${orderNo}_${dept || 'all'}` and the department part never contains '_', so a key belongs to this order
   * only when nothing after the prefix holds another '_': clearing 'A' keeps the keys of an order named 'A_B'.
   */
  public static clearOrderDetailCache(orderNo: string): void {
    const prefix = `${orderNo}_`;
    for (const key of OrderService.singleOrderCache.keys()) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes('_')) OrderService.singleOrderCache.delete(key);
    }
  }

  public static async getValidOrderNos(dept: string): Promise<string[] | null> {
    const cached = OrderService.validOrdersCache.get(dept);
    if (cached && Date.now() - cached.timestamp < OrderService.CACHE_TTL) {
      return cached.validOrderNos;
    }
    const deptValid = await DeptValidOrders.findOne({ dept }, { validOrderNos: 1 }).lean();
    const validOrderNos = deptValid?.validOrderNos || [];
    OrderService.validOrdersCache.set(dept, { validOrderNos, timestamp: Date.now() });
    return validOrderNos;
  }

  /**
   * Retrieves buyers present in a specific department's active upload file
   */
  static async getDepartmentBuyers(deptKey: string, allowedRawBuyers?: string[]): Promise<string[]> {
    // The Delivery Floor and Lock lists are lists of the Delivery orders.
    const dept = isDeliverySplit(deptKey) ? 'delivery' : deptKey;
    const cacheKey = `${dept}_${(allowedRawBuyers || []).sort().join(',')}`;
    const cached = OrderService.deptBuyersCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < OrderService.CACHE_TTL) {
      return cached.buyers;
    }

    const itemsField = `${dept}Items`;
    const filter: Record<string, any> = { [itemsField]: { $exists: true, $ne: [] } };

    const validOrderNos = await OrderService.getValidOrderNos(dept);
    if (validOrderNos && validOrderNos.length > 0) {
      filter.orderNo = { $in: validOrderNos };
    }

    if (allowedRawBuyers) {
      filter.buyer = { $in: allowedRawBuyers };
    }

    const buyers = await Order.distinct('buyer', filter);
    const sorted = buyers
      .filter((b) => b && b !== 'N/A' && b !== '')
      .sort((a, b) => a.localeCompare(b));

    OrderService.deptBuyersCache.set(cacheKey, { buyers: sorted, timestamp: Date.now() });
    return sorted;
  }

  /**
   * Dashboard summary: Pending / Tentative / Confirm counts of every department plan and the number of buyers.
   * Uses the department list filters (latest file, orders with items for the department, permitted buyers), so the
   * counts match the list tabs. Cached for 60 s and cleared with the other caches when data changes.
   */
  static async getDashboardSummary(allowedRawBuyers?: string[]): Promise<IDashboardSummary> {
    const cacheKey = [...(allowedRawBuyers || [])].sort().join(',');
    const cached = OrderService.dashboardCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 60000) {
      return cached.data;
    }

    const [plans, buyerLists] = await Promise.all([
      Promise.all(DASHBOARD_DEPTS.map((dept) => OrderService.countPlanStatuses(dept, allowedRawBuyers))),
      Promise.all(DASHBOARD_DEPTS.map((dept) => OrderService.getDepartmentBuyers(dept, allowedRawBuyers))),
    ]);
    const buyers = new Set(
      buyerLists
        .flat()
        .map((b) => String(b).trim().toUpperCase())
        .filter((b) => b && b !== 'N/A')
    );

    const data: IDashboardSummary = { buyers: buyers.size, plans };
    OrderService.dashboardCache.set(cacheKey, { data, timestamp: Date.now() });
    return data;
  }

  /** Counts a department's orders per plan status; a missing or empty status counts as Pending (as in the list tabs). */
  private static async countPlanStatuses(dept: string, allowedRawBuyers?: string[]): Promise<IPlanStatusCounts> {
    const match: Record<string, any> = { [`${dept}Items`]: { $exists: true, $ne: [] } };
    const validOrderNos = await OrderService.getValidOrderNos(dept);
    if (validOrderNos && validOrderNos.length > 0) {
      match.orderNo = { $in: validOrderNos };
    }
    if (allowedRawBuyers) {
      match.buyer = { $in: allowedRawBuyers };
    }

    const groups = await Order.aggregate<{ _id: unknown; count: number }>([
      { $match: match },
      { $group: { _id: '$' + dept + 'PlanStatus', count: { $sum: 1 } } },
    ]);
    const counts: IPlanStatusCounts = { dept, pending: 0, tentative: 0, confirm: 0 };
    for (const group of groups) {
      if (group._id === 'Tentative') counts.tentative += group.count;
      else if (group._id === 'Confirm') counts.confirm += group.count;
      else if (group._id === 'Pending' || group._id === null || group._id === undefined || group._id === '') counts.pending += group.count;
    }
    return counts;
  }

  /**
   * Retrieves all orders across departments (used by Order Status and PPI overview).
   * `search` matches the order no. or buyer; `style` (US-12, PPI) matches the General Info Style, both
   * case-insensitive "contains", and both must match when both are given. Each order carries `style`.
   */
  static async getAllOrdersList(
    page: number = 1,
    limit: number = 10,
    search: string = '',
    allowedRawBuyers?: string[],
    style: string = ''
  ): Promise<IPaginatedOrdersResult> {
    const pageNum = Math.max(1, page);
    const limitNum = Math.min(200, Math.max(1, limit));
    const skip = (pageNum - 1) * limitNum;

    const filter: Record<string, any> = {};

    if (allowedRawBuyers) {
      filter.buyer = { $in: allowedRawBuyers };
    }

    if (search && search.trim()) {
      const safeSearch = escapeRegex(search.trim());
      filter.$or = [
        { orderNo: { $regex: safeSearch, $options: 'i' } },
        { buyer: { $regex: safeSearch, $options: 'i' } },
      ];
    }
    if (style && style.trim()) {
      filter.style = { $regex: escapeRegex(style.trim()), $options: 'i' };
    }

    const projection = {
      orderNo: 1,
      buyer: 1,
      bookingDate: 1,
      style: 1,
      status: 1,
      knittingPlanStatus: 1,
      dyeingPlanStatus: 1,
      finishingPlanStatus: 1,
      deliveryPlanStatus: 1,
      ydPlanStatus: 1,
    };

    const [orders, total] = await Promise.all([
      Order.find(filter, projection).sort({ orderNo: -1 }).skip(skip).limit(limitNum).lean(),
      Order.countDocuments(filter),
    ]);

    return {
      orders,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
    };
  }

  /**
   * The Delivery Plan (Floor) or (Lock) status of an order, from its OrderDate (lean, or null when it has none):
   * Completed when the Delivery Order Status is Completed; otherwise the save rule (computeSaveStatus) over the saved
   * Delivery rows' plan types, Lock reading `planType` and Floor `floorPlanType`. No OrderDate or no rows: Pending.
   */
  static computeDeliverySplitStatus(planDoc: Record<string, any> | null | undefined, dept: DeliverySplitDept): PlanStatus {
    if (!planDoc) return 'Pending';
    if (planDoc.deliveryStatus === 'Completed') return 'Completed';
    const rows = Array.isArray(planDoc.delivery) ? planDoc.delivery : [];
    if (!rows.length) return 'Pending';
    const items = dept === 'deliveryfloor' ? rows.map((row: any) => ({ planType: row?.floorPlanType })) : rows;
    return StatusEngineService.computeSaveStatus('delivery', items) as PlanStatus;
  }

  /**
   * One page of a Delivery Floor / Lock list: every order matching `filter` (no status condition), one projected
   * OrderDate query for their statuses, then the status filter (none when `status` is null), count and page in
   * memory. Each order carries `<dept>PlanStatus`.
   */
  private static async findDeliverySplitPage(
    dept: DeliverySplitDept,
    filter: Record<string, any>,
    projection: Record<string, any>,
    status: string | null,
    skip: number,
    limit: number
  ): Promise<{ orders: any[]; total: number }> {
    const all = (await Order.find(filter, projection).sort({ orderNo: -1 }).lean()) as any[];
    const planDocs = all.length
      ? await OrderDate.find(
          { orderNo: { $in: all.map((o) => o.orderNo) } },
          { orderNo: 1, deliveryStatus: 1, 'delivery.planType': 1, 'delivery.floorPlanType': 1 }
        ).lean()
      : [];
    const byOrderNo = new Map<string, any>(planDocs.map((d: any) => [d.orderNo, d]));
    const statusField = `${dept}PlanStatus`;
    const matching: any[] = [];
    for (const order of all) {
      const planStatus = OrderService.computeDeliverySplitStatus(byOrderNo.get(order.orderNo), dept);
      if (status !== null && planStatus !== status) continue;
      order[statusField] = planStatus;
      matching.push(order);
    }
    return { orders: matching.slice(skip, skip + limit), total: matching.length };
  }

  /**
   * Retrieves paginated orders for a specific department and status tab.
   * `allStatuses` (GET ?scope=all) drops the status filter, for a search across every list; each order then carries
   * its `<dept>PlanStatus` ('Pending' when never set). 'deliveryfloor' / 'deliverylock' list the Delivery orders with
   * a status computed from their saved Floor / Lock plan types (computeDeliverySplitStatus).
   */
  static async getDepartmentOrders(params: {
    dept?: string;
    status?: PlanStatus;
    buyer?: string;
    page?: number;
    limit?: number;
    search?: string;
    exact?: boolean;
    populateItems?: boolean;
    allStatuses?: boolean;
    allowedRawBuyers?: string[];
  }): Promise<IPaginatedOrdersResult> {
    const {
      dept = 'knitting',
      status = 'Pending',
      buyer = '',
      page = 1,
      limit = 10,
      search = '',
      exact = false,
      populateItems = false,
      allStatuses = false,
      allowedRawBuyers,
    } = params;

    const isDefault = page === 1 && limit === 10 && !search && !buyer && !populateItems && !allStatuses;
    const defaultCacheKey = `${dept}_${status}_${(allowedRawBuyers || []).sort().join(',')}`;
    if (isDefault) {
      const cached = OrderService.deptOrdersDefaultCache.get(defaultCacheKey);
      if (cached && Date.now() - cached.timestamp < 60000) {
        return cached.data;
      }
    }

    const pageNum = Math.max(1, Number.isFinite(page) ? page : 1);
    const limitNum = Math.min(100, Math.max(1, Number.isFinite(limit) ? limit : 10));
    const skip = (pageNum - 1) * limitNum;

    const splitDept = isDeliverySplit(dept) ? dept : null;
    const dbDept = splitDept ? 'delivery' : dept;

    const filter: Record<string, any> = {};

    // Filter by active uploaded file for this department
    const validOrderNos = await OrderService.getValidOrderNos(dbDept);
    if (validOrderNos && validOrderNos.length > 0) {
      filter.orderNo = { $in: validOrderNos };
    }

    // Filter by plan status. "Pending" also covers orders whose status was never set
    // (field missing, null or empty string), matching the legacy backend.
    // (Delivery Floor / Lock statuses are computed after the query; scope=all has no status filter.)
    const statusField = `${dept}PlanStatus`;
    if (splitDept || allStatuses) {
      // no status filter in the query
    } else if (status === 'Pending') {
      filter.$or = [
        { [statusField]: 'Pending' },
        { [statusField]: { $exists: false } },
        { [statusField]: null },
        { [statusField]: '' },
      ];
    } else {
      filter[statusField] = status;
    }

    // Only return orders that have items for this department
    const itemsField = `${dbDept}Items`;
    filter[itemsField] = { $exists: true, $ne: [] };

    // Filter by buyer. The buyer tabs are upper-cased, so the match ignores case (as in the legacy backend).
    const and: Record<string, any>[] = [];
    if (buyer) {
      const buyerMatch = { $regex: escapeRegex(buyer), $options: 'i' };
      if (allowedRawBuyers) and.push({ buyer: buyerMatch }, { buyer: { $in: allowedRawBuyers } });
      else filter.buyer = buyerMatch;
    } else if (allowedRawBuyers) {
      filter.buyer = { $in: allowedRawBuyers };
    }

    // Filter by search query, within the latest file's orders (as in the legacy backend)
    if (search && search.trim()) {
      const safeSearch = escapeRegex(search.trim());
      const orderNoMatch = exact ? { $regex: `^${safeSearch}$`, $options: 'i' } : { $regex: safeSearch, $options: 'i' };
      if (filter.orderNo) {
        and.push({ orderNo: filter.orderNo }, { orderNo: orderNoMatch });
        delete filter.orderNo;
      } else {
        filter.orderNo = orderNoMatch;
      }
    }
    if (and.length) filter.$and = and;

    // Projection
    const projection: Record<string, any> = {
      orderNo: 1,
      buyer: 1,
      bookingDate: 1,
      status: 1,
      requiredQtyKgs: 1,
    };
    if (!splitDept) projection[statusField] = 1;

    if (populateItems) {
      projection[`${dbDept}Items`] = 1;
      projection.knitStart = 1;
      projection.knitEnd = 1;
      projection.dyeStart = 1;
      projection.dyeEnd = 1;
      projection.deliStart = 1;
      projection.deliEnd = 1;
      projection.ydStart = 1;
      projection.ydEnd = 1;
    }

    const [{ orders, total }, buyerList] = await Promise.all([
      splitDept
        ? OrderService.findDeliverySplitPage(splitDept, filter, projection, allStatuses ? null : status, skip, limitNum)
        : Promise.all([
            Order.find(filter, projection).sort({ orderNo: -1 }).skip(skip).limit(limitNum).lean(),
            Order.countDocuments(filter),
          ]).then(([found, count]) => ({ orders: found as any[], total: count })),
      OrderService.getDepartmentBuyers(dbDept, allowedRawBuyers),
    ]);

    if (allStatuses && !splitDept) {
      for (const order of orders) if (!order[statusField]) order[statusField] = 'Pending';
    }

    const formattedBuyers = Array.from(
      new Set(
        buyerList
          .filter((b) => b && b.trim() !== '' && b !== 'N/A')
          .map((b) => b.trim().toUpperCase())
      )
    ).sort();

    const result: IPaginatedOrdersResult = {
      orders,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
      buyers: formattedBuyers,
    };

    if (isDefault) {
      OrderService.deptOrdersDefaultCache.set(defaultCacheKey, { data: result, timestamp: Date.now() });
    }

    return result;
  }

  /**
   * Retrieves full details for an individual order with merged planning records.
   * Also returns the plan fingerprint and the plan-list flags of every department, and the order's guide.
   * Results are cached for 60 s; `fresh` skips reading that cache (the new result is still cached).
   */
  static async getOrderDetails(
    orderNo: string,
    dept?: string,
    options: { fresh?: boolean } = {}
  ): Promise<IOrderDetails> {
    const cacheKey = `${orderNo}_${dept || 'all'}`;
    const cached = options.fresh ? undefined : OrderService.singleOrderCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 60000) {
      return cached.data;
    }

    const [orderRaw, planDataRaw, latestFileOrderNos, guide] = await Promise.all([
      Order.findOne({ orderNo }).lean() as Promise<any>,
      OrderDate.findOne({ orderNo }).lean() as Promise<any>,
      Promise.all(PLAN_DEPTS.map((d) => OrderService.getValidOrderNos(d))),
      OrderPlanGuide.findById(orderNo).lean() as Promise<IOrderPlanGuide | null>,
    ]);

    if (!orderRaw) {
      throw new Error(`Order "${orderNo}" not found.`);
    }

    const order = orderRaw;
    const planData = planDataRaw;

    // Gather department items for comprehensive fallbacks
    const allItems = [
      ...(order.knittingItems || []),
      ...(order.dyeingItems || []),
      ...(order.finishingItems || []),
      ...(order.deliveryItems || []),
      ...(order.ydItems || []),
    ];

    // Fallbacks if general info was not uploaded for this order
    if ((!order.requiredQtyKgs || order.requiredQtyKgs === '') && allItems.length > 0) {
      const sum = allItems.reduce((acc: number, it: any) => {
        const q = Number(it.RequiredQtyKgs || it.requiredQtyKgs || it['Req Qty'] || it.Qty || 0);
        return acc + (isNaN(q) ? 0 : q);
      }, 0);
      if (sum > 0) order.requiredQtyKgs = sum;
    }

    if (!order.buyer && allItems.length > 0) {
      const bItem = allItems.find((it: any) => it.Buyer || it.BuyerName || it.Customer);
      if (bItem) order.buyer = bItem.Buyer || bItem.BuyerName || bItem.Customer || '';
    }

    if (!order.style && allItems.length > 0) {
      const sItem = allItems.find((it: any) => it.Style || it.style);
      if (sItem) order.style = sItem.Style || sItem.style || '';
    }

    if (!order.gmtUnit && allItems.length > 0) {
      const uItem = allItems.find((it: any) => it.Unit || it['Booking Unit'] || it.GmtUnit);
      if (uItem) order.gmtUnit = uItem.Unit || uItem['Booking Unit'] || uItem.GmtUnit || '';
    }

    if (!order.floor && allItems.length > 0) {
      const fItem = allItems.find((it: any) => it.Floor || it.floor);
      if (fItem) order.floor = fItem.Floor || fItem.floor || '';
    }

    const deptFlags = {} as Record<PlanDept, IDeptFlags>;
    PLAN_DEPTS.forEach((d, i) => {
      // A department list without order numbers shows every order (getDepartmentOrders).
      const latest = latestFileOrderNos[i] || [];
      const items = order[`${d}Items`];
      deptFlags[d] = {
        inLatestFile: latest.length === 0 || latest.includes(orderNo),
        hasItems: Array.isArray(items) && items.length > 0,
      };
    });

    const result: IOrderDetails = {
      order: order as unknown as IOrder,
      planData: planData as unknown as IOrderDate | null,
      fingerprints: fingerprintAllDepts(planData),
      deptFlags,
      guide: guide || null,
    };

    OrderService.singleOrderCache.set(cacheKey, { data: result, timestamp: Date.now() });

    return result;
  }

  /**
   * The OrderDate $set of one department's save: its rows (when sent), `<dept>Status` (when sent and not empty) and
   * `<dept>CompletedDate` (when sent). save-dates and save-plans both build their writes with it, so they store a
   * department the same way.
   */
  static buildDeptSet(
    department: string,
    fabricItems?: any,
    orderStatus?: string,
    completedDate?: string
  ): Record<string, any> {
    const updateObj: Record<string, any> = {};

    if (fabricItems) updateObj[department] = fabricItems;

    if (orderStatus) updateObj[`${department}Status`] = orderStatus;
    if (completedDate !== undefined) updateObj[`${department}CompletedDate`] = completedDate;

    return updateObj;
  }

  /**
   * Saves or updates process dates, floor actuals, and triggers status recalculation
   */
  static async savePlanningDates(payload: {
    orderNo: string;
    department: string;
    fabricItems?: any[];
    orderStatus?: string;
    completedDate?: string;
    actualData?: any;
  }): Promise<IOrderDate> {
    const { orderNo, department, fabricItems, orderStatus, completedDate, actualData } = payload;

    if (
      !actualData &&
      PLAN_DEPTS.includes(department as PlanDept) &&
      Array.isArray(fabricItems) &&
      fabricItems.length > 0 &&
      fabricItems.every((it) => it && typeof it === 'object' && !Array.isArray(it))
    ) {
      const [order, storedPlanData, guide] = await Promise.all([
        Order.findOne(
          { orderNo },
          {
            orderNo: 1,
            ydItems: 1,
            knittingItems: 1,
            dyeingItems: 1,
            finishingItems: 1,
            deliveryItems: 1,
            finalConfirmation: 1,
          }
        ).lean(),
        OrderDate.findOne({ orderNo }).lean(),
        OrderPlanGuide.findById(orderNo).lean(),
      ]);
      if (order) {
        const seqError = validatePlanSequenceForSave({
          orderNo,
          order,
          storedPlanData,
          guide,
          incomingPlans: [{ department, fabricItems }],
        });
        if (seqError) throw new HttpError(400, seqError, 'INVALID');
      }
    }

    // A Plan vs Actual (Tracking) save sends actualData, which is stored in place of the rows.
    const updateObj = OrderService.buildDeptSet(
      department,
      actualData ? actualData : fabricItems,
      orderStatus,
      completedDate
    );

    const updatedRecord = await OrderDate.findOneAndUpdate(
      { orderNo },
      { $set: updateObj },
      { returnDocument: 'after', upsert: true }
    );

    // Trigger instant status update
    try {
      await StatusEngineService.recalcSingleOrder(
        orderNo,
        department,
        fabricItems || [],
        orderStatus
      );

      // If floor actual was saved, store actualEnd in Order for fast tracking queries
      if (actualData && department.includes('Actual')) {
        const baseDept = department.replace('Actual', '');
        const actualEndField = `${baseDept}ActualEnd`;
        await Order.updateOne(
          { orderNo },
          { $set: { [actualEndField]: actualData.actualEnd || '' } }
        );
      }
    } catch (err: any) {
      console.warn('Status recalculation warning:', err.message);
    }

    OrderService.clearReportCache();
    return updatedRecord as IOrderDate;
  }

  /**
   * Helper to parse numeric values from tracking item rows
   */
  private static parseTrackingNum(val: any): number {
    if (val === undefined || val === null || val === '' || val === '-') return 0;
    const clean = String(val).replace(/,/g, '').trim();
    const num = parseFloat(clean);
    return isNaN(num) ? 0 : num;
  }

  /**
   * Helper to find matching column value from item row
   */
  private static getTrackingRowVal(row: any, fieldNames: string[]): any {
    if (!row) return undefined;
    for (const f of fieldNames) {
      if (row[f] !== undefined && row[f] !== null && row[f] !== '') {
        return row[f];
      }
    }
    const keys = Object.keys(row);
    for (const f of fieldNames) {
      const norm = f.toLowerCase().replace(/[^a-z0-9]/g, '');
      const found = keys.find((k) => k.toLowerCase().replace(/[^a-z0-9]/g, '') === norm);
      if (found && row[found] !== undefined && row[found] !== null && row[found] !== '') {
        return row[found];
      }
    }
    return undefined;
  }

  /**
   * Computes department tracking production and balance values (extProd, extBal) matching Exp specification
   */
  public static computeTrackingDeptValues(plan: any, deptKey: string): { extProd: number | ''; extBal: number | '' } {
    const dbDept = deptKey === 'deliveryfloor' ? 'delivery' : deptKey;
    let rawItems =
      plan.uploadedItems && Array.isArray(plan.uploadedItems) && plan.uploadedItems.length > 0
        ? plan.uploadedItems
        : [];

    if (rawItems.length === 0 && plan[dbDept] && Array.isArray(plan[dbDept]) && plan[dbDept].length > 0) {
      rawItems = plan[dbDept];
    }

    if (!rawItems || rawItems.length === 0) {
      return { extProd: '', extBal: '' };
    }

    let prodFields: string[] = [];
    let balFields: string[] = [];

    if (deptKey === 'knitting') {
      prodFields = ['Knit Prod.', 'KnitProd', 'Knit Production', 'Knit Prod'];
      balFields = ['Knit. Bala.', 'KnitBala', 'Knit Bala', 'Knit Balance', 'Knit. Bal.', 'Knit Bal.'];
    } else if (deptKey === 'dyeing') {
      prodFields = ['Dyeing Prod.', 'Dyeing ok', 'DyeingProd', 'Dyeing Prod', 'Dyeing Production'];
      balFields = ['Dyeing Bala.', 'Dyeing Bal.', 'DyeingBala', 'Dyeing Balance', 'Dye Bal'];
    } else if (deptKey === 'delivery' || deptKey === 'deliveryfloor') {
      prodFields = ['NetDeliveryQtyKgs', 'Net Delivery Qty Kgs', 'NetDeliveryQty', 'Delivery Qty', 'DeliveryQty'];
      balFields = ['Deli. Bala.', 'Deli. Bal.', 'DeliBal', 'Deli Bal.', 'Delivery Balance', 'Deli Bal'];
    } else {
      return { extProd: '', extBal: '' };
    }

    let prodSum = 0;
    let balSum = 0;
    let hasFound = false;

    const tryCalc = (items: any[]) => {
      items.forEach((item: any) => {
        const row = item.itemData || item;
        const pVal = OrderService.getTrackingRowVal(row, prodFields);
        const bVal = OrderService.getTrackingRowVal(row, balFields);

        if (pVal !== undefined) {
          prodSum += OrderService.parseTrackingNum(pVal);
          hasFound = true;
        }
        if (bVal !== undefined) {
          balSum += OrderService.parseTrackingNum(bVal);
          hasFound = true;
        }
      });
    };

    tryCalc(rawItems);

    if (!hasFound && plan[dbDept] && Array.isArray(plan[dbDept]) && plan[dbDept].length > 0 && plan[dbDept] !== rawItems) {
      tryCalc(plan[dbDept]);
    }

    if (!hasFound) {
      return { extProd: '', extBal: '' };
    }

    return { extProd: prodSum, extBal: balSum };
  }

  /**
   * Retrieves tracking data matching Exp specification (planDocs, orderMap, and merged orders)
   */
  static async getTrackingData(params: {
    dept: string;
    page?: number;
    limit?: number;
    buyer?: string;
    search?: string;
    all?: string;
    status?: string;
    exact?: string;
    startMin?: string;
    startMax?: string;
    endMin?: string;
    endMax?: string;
    allowedRawBuyers?: string[];
  }): Promise<{
    planDocs: any[];
    orderMap: Record<string, any>;
    orders: any[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    buyers: string[];
  }> {
    const {
      dept,
      page = 1,
      limit = 10,
      buyer = '',
      search = '',
      all = '',
      status = '',
      exact = '',
      startMin = '',
      startMax = '',
      endMin = '',
      endMax = '',
      allowedRawBuyers,
    } = params;

    const pageNum = Math.max(1, page);
    const limitNum = Math.max(1, limit || 10);
    const noLimit = all === 'true' || limit === 0;
    const skip = noLimit ? 0 : (pageNum - 1) * limitNum;

    const dbDept = dept === 'deliveryfloor' ? 'delivery' : dept;
    const statusField = `${dbDept}PlanStatus`;
    const actualField = (dept === 'deliveryfloor' ? 'delivery' : dept) + 'Actual';

    // 1. Get Confirmed orders from Order collection
    const orderFilter: Record<string, any> = { [statusField]: 'Confirm' };

    const validOrderNos = await OrderService.getValidOrderNos(dbDept);
    if (validOrderNos && validOrderNos.length > 0) {
      orderFilter.orderNo = { $in: validOrderNos };
    }

    if (buyer) orderFilter.buyer = { $regex: escapeRegex(buyer), $options: 'i' };
    if (search && search.trim()) {
      const escaped = escapeRegex(String(search).trim());
      const pattern = exact === 'true' ? `^${escaped}$` : escaped;
      const searchRegex = new RegExp(pattern, 'i');

      if (orderFilter.orderNo && orderFilter.orderNo.$in) {
        orderFilter.orderNo.$in = orderFilter.orderNo.$in.filter((no: string) => searchRegex.test(no));
      } else {
        orderFilter.orderNo = { $regex: pattern, $options: 'i' };
      }
    }

    if (allowedRawBuyers) {
      if (orderFilter.buyer) {
        orderFilter.$and = orderFilter.$and || [];
        orderFilter.$and.push({ buyer: orderFilter.buyer });
        orderFilter.$and.push({ buyer: { $in: allowedRawBuyers } });
        delete orderFilter.buyer;
      } else {
        orderFilter.buyer = { $in: allowedRawBuyers };
      }
    }

    const confirmedOrders = await Order.find(orderFilter, {
      orderNo: 1,
      buyer: 1,
      bookingDate: 1,
      knitStart: 1,
      knitEnd: 1,
      dyeStart: 1,
      dyeEnd: 1,
      deliStart: 1,
      deliEnd: 1,
    })
      .sort({ orderNo: -1 })
      .lean();

    const orderNos = confirmedOrders.map((o) => o.orderNo);

    // 2. Find orphaned tracking data in OrderDate
    const orphanMatch: any[] = [{ orderNo: { $nin: orderNos } }];
    if (search && search.trim()) {
      const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = exact === 'true' ? `^${escaped}$` : escaped;
      orphanMatch.push({ orderNo: { $regex: pattern, $options: 'i' } });
    }

    const orphanFilter = {
      $and: orphanMatch,
      $or: [
        { [`${dbDept}Status`]: 'Confirm' },
        { [`${actualField}.actualStart`]: { $exists: true, $ne: '' } },
        { [`${actualField}.actualEnd`]: { $exists: true, $ne: '' } },
        { [`${actualField}.failReason`]: { $exists: true, $ne: '' } },
        { [`${actualField}.relatedDept`]: { $exists: true, $ne: '' } },
      ],
    };

    const orphanedDocs = await OrderDate.find(orphanFilter, { orderNo: 1, [actualField]: 1 }).lean();

    const orphanedOrderNos = orphanedDocs.map((d) => d.orderNo);
    let orphanedOrderInfos: any[] = [];
    if (orphanedOrderNos.length > 0) {
      const orphanOrderFilter: Record<string, any> = { orderNo: { $in: orphanedOrderNos } };
      if (buyer) orphanOrderFilter.buyer = { $regex: escapeRegex(buyer), $options: 'i' };

      if (allowedRawBuyers) {
        if (orphanOrderFilter.buyer) {
          orphanOrderFilter.$and = orphanOrderFilter.$and || [];
          orphanOrderFilter.$and.push({ buyer: orphanOrderFilter.buyer });
          orphanOrderFilter.$and.push({ buyer: { $in: allowedRawBuyers } });
          delete orphanOrderFilter.buyer;
        } else {
          orphanOrderFilter.buyer = { $in: allowedRawBuyers };
        }
      }

      orphanedOrderInfos = await Order.find(orphanOrderFilter, {
        orderNo: 1,
        buyer: 1,
        bookingDate: 1,
      }).lean();
    }

    let filteredOrphanedDocs = orphanedDocs;
    if (buyer || allowedRawBuyers) {
      const orphanedWithBuyer = new Set(orphanedOrderInfos.map((o) => o.orderNo));
      filteredOrphanedDocs = orphanedDocs.filter((d) => orphanedWithBuyer.has(d.orderNo));
    }

    const allTrackingOrderNos = [...orderNos, ...filteredOrphanedDocs.map((d) => d.orderNo)];

    if (allTrackingOrderNos.length === 0) {
      return {
        planDocs: [],
        orderMap: {},
        orders: [],
        total: 0,
        page: 1,
        limit: limitNum,
        totalPages: 0,
        buyers: [],
      };
    }

    // 4. Fetch lightweight plan tracking info
    const planTrackingInfo: any[] =
      orderNos.length > 0
        ? await OrderDate.find({ orderNo: { $in: orderNos } }, { orderNo: 1, [actualField]: 1 }).lean()
        : [];

    const planDocSet = new Set(planTrackingInfo.map((p) => p.orderNo));
    orderNos.forEach((orderNo) => {
      if (!planDocSet.has(orderNo)) {
        planTrackingInfo.push({ orderNo });
        planDocSet.add(orderNo);
      }
    });

    filteredOrphanedDocs.forEach((doc) => {
      if (!planDocSet.has(doc.orderNo)) {
        planTrackingInfo.push(doc);
        planDocSet.add(doc.orderNo);
      }
    });

    // 5. Filter by Pending / Complete status
    let filteredPlanInfo = planTrackingInfo;
    if (status === 'Pending' || status === 'Complete') {
      filteredPlanInfo = planTrackingInfo.filter((plan) => {
        const actual = plan[actualField];
        const hasActualEnd = actual && actual.actualEnd && actual.actualEnd.trim() !== '' && actual.actualEnd !== '-';
        if (status === 'Pending') return !hasActualEnd;
        if (status === 'Complete') return hasActualEnd;
        return true;
      });
    }

    // Date range filtering
    const hasDateFilter = startMin || startMax || endMin || endMax;
    if (hasDateFilter && filteredPlanInfo.length > 0) {
      const filterOrderNos = filteredPlanInfo.map((p) => p.orderNo);
      const filterDocs = await OrderDate.find({ orderNo: { $in: filterOrderNos } }, { orderNo: 1, [dbDept]: 1 }).lean();
      const filterOrders = await Order.find(
        { orderNo: { $in: filterOrderNos } },
        {
          orderNo: 1,
          [`${dbDept}Items`]: 1,
          knitStart: 1,
          knitEnd: 1,
          dyeStart: 1,
          dyeEnd: 1,
          deliStart: 1,
          deliEnd: 1,
        }
      ).lean();

      const filterOrdersMap: Record<string, any> = {};
      filterOrders.forEach((o) => {
        filterOrdersMap[o.orderNo] = o;
      });

      filteredPlanInfo = filteredPlanInfo.filter((plan: any) => {
        const doc = filterDocs.find((d: any) => d.orderNo === plan.orderNo) as any;
        const orderInfo = filterOrdersMap[plan.orderNo] || {};
        const rawItems = doc && doc[dbDept] && doc[dbDept].length > 0 ? doc[dbDept] : (orderInfo as any)[`${dbDept}Items`] || [];

        let startDates: string[] = [];
        let endDates: string[] = [];

        if (dept === 'deliveryfloor') {
          const floorItems = rawItems.filter((item: any) => {
            const type = item.floorPlanType || item['Delivery Plan Type (Floor)'] || '';
            return type === 'Confirm' || type === 'Tentative';
          });
          startDates = floorItems.map((item: any) => item.floorStartDate || item['Delivery Plan Start (Floor)'] || '').filter(Boolean);
          endDates = floorItems.map((item: any) => item.floorEndDate || item['Delivery Plan End (Floor)'] || '').filter(Boolean);
        } else {
          startDates = rawItems
            .map((item: any) => item.startDate || item['Plan Start Date'] || item['Plan Start'] || item['Start Date'] || '')
            .filter(Boolean);
          endDates = rawItems
            .map((item: any) => item.endDate || item['Plan End Date'] || item['Plan End'] || item['End Date'] || '')
            .filter(Boolean);
        }

        if (startDates.length === 0 && endDates.length === 0) {
          if (dept === 'knitting') {
            if (orderInfo.knitStart) startDates = [orderInfo.knitStart];
            if (orderInfo.knitEnd) endDates = [orderInfo.knitEnd];
          } else if (dept === 'dyeing') {
            if (orderInfo.dyeStart) startDates = [orderInfo.dyeStart];
            if (orderInfo.dyeEnd) endDates = [orderInfo.dyeEnd];
          } else if (dept === 'delivery' || dept === 'deliveryfloor') {
            if (orderInfo.deliStart) startDates = [orderInfo.deliStart];
            if (orderInfo.deliEnd) endDates = [orderInfo.deliEnd];
          }
        }

        startDates.sort();
        endDates.sort();
        const pStart = startDates.length > 0 ? startDates[0] : '';
        const pEnd = endDates.length > 0 ? endDates[endDates.length - 1] : '';

        if (startMin && pStart && new Date(pStart).setHours(0, 0, 0, 0) < new Date(startMin).setHours(0, 0, 0, 0)) return false;
        if (startMin && !pStart) return false;

        if (startMax && pStart && new Date(pStart).setHours(0, 0, 0, 0) > new Date(startMax).setHours(0, 0, 0, 0)) return false;
        if (startMax && !pStart) return false;

        if (endMin && pEnd && new Date(pEnd).setHours(0, 0, 0, 0) < new Date(endMin).setHours(0, 0, 0, 0)) return false;
        if (endMin && !pEnd) return false;

        if (endMax && pEnd && new Date(pEnd).setHours(0, 0, 0, 0) > new Date(endMax).setHours(0, 0, 0, 0)) return false;
        if (endMax && !pEnd) return false;

        return true;
      });
    }

    // 6. Build orderMap
    const orderMap: Record<string, any> = {};
    confirmedOrders.forEach((o) => {
      orderMap[o.orderNo] = o;
    });
    orphanedOrderInfos.forEach((o) => {
      if (!orderMap[o.orderNo]) orderMap[o.orderNo] = o;
    });

    // 7. Get all buyers for filter dropdown
    const allBuyersList = await Order.distinct('buyer', { [statusField]: 'Confirm' });
    orphanedOrderInfos.forEach((o) => {
      if (o.buyer) allBuyersList.push(o.buyer);
    });
    const buyers = [
      ...new Set(
        allBuyersList.filter((b) => b && b.trim() !== '' && b !== 'N/A').map((b) => b.trim().toUpperCase())
      ),
    ].sort();

    // 8. Pagination
    const totalFiltered = filteredPlanInfo.length;
    const paginatedInfo = noLimit ? filteredPlanInfo : filteredPlanInfo.slice(skip, skip + limitNum);
    const paginatedOrderNos = paginatedInfo.map((p) => p.orderNo);

    // 9. Fetch HEAVY plan data for paginated orderNos
    let paginatedDocs: any[] = [];
    if (paginatedOrderNos.length > 0) {
      const projection: Record<string, any> = {
        orderNo: 1,
        [dbDept]: 1,
        [`${dbDept}Status`]: 1,
        [`${dbDept}CompletedDate`]: 1,
        [actualField]: 1,
      };
      if (dept === 'dyeing' || dept === 'delivery' || dept === 'deliveryfloor') {
        projection.dyeing = 1;
      }
      paginatedDocs = await OrderDate.find({ orderNo: { $in: paginatedOrderNos } }, projection).lean();
    }

    const heavyDocSet = new Set(paginatedDocs.map((p) => p.orderNo));
    paginatedOrderNos.forEach((orderNo) => {
      if (!heavyDocSet.has(orderNo)) {
        paginatedDocs.push({ orderNo, [dbDept]: [] });
      }
    });

    const orderProjection: Record<string, any> = { orderNo: 1, [`${dbDept}Items`]: 1 };
    if (dept === 'delivery' || dept === 'deliveryfloor') {
      orderProjection.dyeingItems = 1;
    }
    const paginatedOrders = await Order.find({ orderNo: { $in: paginatedOrderNos } }, orderProjection).lean();
    const paginatedOrdersMap: Record<string, any> = {};
    const paginatedDyeingOrdersMap: Record<string, any> = {};
    paginatedOrders.forEach((o: any) => {
      paginatedOrdersMap[o.orderNo] = o[`${dbDept}Items`] || [];
      if (dept === 'delivery' || dept === 'deliveryfloor') {
        paginatedDyeingOrdersMap[o.orderNo] = o.dyeingItems || [];
      }
    });

    paginatedDocs.forEach((doc) => {
      doc.uploadedItems = paginatedOrdersMap[doc.orderNo] || [];
      if (dept === 'delivery' || dept === 'deliveryfloor') {
        if (!doc.dyeing || doc.dyeing.length === 0) {
          const rawDyeing = paginatedDyeingOrdersMap[doc.orderNo] || [];
          if (rawDyeing.length > 0) {
            doc.dyeing = rawDyeing.map((raw: any) => ({ itemData: raw }));
          }
        }
      }

      if (!doc[dbDept] || doc[dbDept].length === 0) {
        const rawItems = paginatedOrdersMap[doc.orderNo] || [];
        doc[dbDept] = rawItems.map((raw: any) => {
          let startDate =
            raw['Plan Start Date'] ||
            raw['Plan Start'] ||
            raw['Start Date'] ||
            raw['Knit Start Date'] ||
            raw['Dyeing Start Date'] ||
            '';
          let endDate =
            raw['Plan End Date'] ||
            raw['Plan End'] ||
            raw['End Date'] ||
            raw['Knit End Date'] ||
            raw['Dyeing End Date'] ||
            '';

          if (dbDept === 'delivery') {
            startDate = raw['Delivery Plan Start'] || startDate;
            endDate = raw['Delivery Plan End'] || endDate;
            return {
              itemData: raw,
              floorStartDate: raw['Delivery Plan Start (Floor)'] || '',
              floorEndDate: raw['Delivery Plan End (Floor)'] || '',
              floorPlanType: raw['Delivery Plan Type (Floor)'] || '',
              startDate,
              endDate,
            };
          }
          return {
            itemData: raw,
            startDate,
            endDate,
          };
        });
      }
    });

    // Populate unit and processName for dyeing, delivery, deliveryfloor
    if (dept === 'dyeing' || dept === 'delivery' || dept === 'deliveryfloor') {
      const invalidStrings = new Set(['', '-', 'n/a', 'select', 'null', 'undefined']);
      paginatedDocs.forEach((doc) => {
        const dyeingItems =
          doc.dyeing && doc.dyeing.length > 0
            ? doc.dyeing
            : (paginatedDyeingOrdersMap[doc.orderNo] || []).map((r: any) => ({ itemData: r }));
        const units: string[] = [];
        const processes: string[] = [];

        dyeingItems.forEach((it: any) => {
          const d = it.itemData || it;
          const u =
            d.Unit !== undefined && d.Unit !== null
              ? String(d.Unit).trim()
              : it.Unit !== undefined && it.Unit !== null
              ? String(it.Unit).trim()
              : '';
          if (u) {
            u.split('+')
              .map((s: string) => s.trim())
              .filter(Boolean)
              .forEach((part: string) => {
                if (!invalidStrings.has(part.toLowerCase()) && !units.includes(part)) {
                  units.push(part);
                }
              });
          }

          const p =
            d.ProcessName ||
            d['Process Name'] ||
            d.Process ||
            it.ProcessName ||
            it['Process Name'] ||
            '';
          if (p) {
            String(p)
              .trim()
              .split('+')
              .map((s: string) => s.trim())
              .filter(Boolean)
              .forEach((part: string) => {
                if (!invalidStrings.has(part.toLowerCase()) && !processes.includes(part)) {
                  processes.push(part);
                }
              });
          }
        });

        doc.unit = units.join('+');
        doc.processName = processes.join('+');
      });
    }

    const finalPaginatedDocs: any[] = [];
    paginatedOrderNos.forEach((orderNo) => {
      const doc = paginatedDocs.find((d) => d.orderNo === orderNo);
      if (doc) finalPaginatedDocs.push(doc);
    });

    const paginatedOrderMap: Record<string, any> = {};
    finalPaginatedDocs.forEach((p) => {
      if (orderMap[p.orderNo]) paginatedOrderMap[p.orderNo] = orderMap[p.orderNo];
    });

    // Merged orders for standard list consumption in Tracking Page
    const mergedOrders = finalPaginatedDocs.map((doc: any) => {
      const oInfo = paginatedOrderMap[doc.orderNo] || {};
      const actual = doc[actualField] || {};
      const deptItems = doc[dbDept] || [];

      let startDates: string[] = [];
      let endDates: string[] = [];
      if (dept === 'deliveryfloor') {
        const floorItems = deptItems.filter((item: any) => {
          const type = item.floorPlanType || item['Delivery Plan Type (Floor)'] || '';
          return type === 'Confirm' || type === 'Tentative';
        });
        startDates = floorItems.map((i: any) => i.floorStartDate || i['Delivery Plan Start (Floor)'] || '').filter(Boolean);
        endDates = floorItems.map((i: any) => i.floorEndDate || i['Delivery Plan End (Floor)'] || '').filter(Boolean);
      } else {
        startDates = deptItems.map((i: any) => i.startDate || i['Plan Start Date'] || i['Start Date'] || '').filter(Boolean);
        endDates = deptItems.map((i: any) => i.endDate || i['Plan End Date'] || i['End Date'] || '').filter(Boolean);
      }

      if (startDates.length === 0 && endDates.length === 0) {
        if (dept === 'knitting') {
          if (oInfo.knitStart) startDates = [oInfo.knitStart];
          if (oInfo.knitEnd) endDates = [oInfo.knitEnd];
        } else if (dept === 'dyeing') {
          if (oInfo.dyeStart) startDates = [oInfo.dyeStart];
          if (oInfo.dyeEnd) endDates = [oInfo.dyeEnd];
        } else if (dept === 'delivery' || dept === 'deliveryfloor') {
          if (oInfo.deliStart) startDates = [oInfo.deliStart];
          if (oInfo.deliEnd) endDates = [oInfo.deliEnd];
        }
      }

      startDates.sort();
      endDates.sort();
      const planStart = startDates.length > 0 ? startDates[0] : '';
      const planEnd = endDates.length > 0 ? endDates[endDates.length - 1] : '';

      const { extProd, extBal } = OrderService.computeTrackingDeptValues(doc, dept);
      doc.extProd = extProd;
      doc.extBal = extBal;

      return {
        orderNo: doc.orderNo,
        buyer: oInfo.buyer || doc.buyer || 'N/A',
        bookingDate: oInfo.bookingDate || '',
        extProd,
        extBal,
        planStart,
        planEnd,
        actualStart: actual.actualStart || '',
        actualEnd: actual.actualEnd || '',
        failReason: actual.failReason || actual.remarks || '',
        relatedDept: actual.relatedDept || '',
        status: actual.status || (actual.actualEnd ? 'Complete' : 'Pending'),
        unit: doc.unit || '',
        processName: doc.processName || '',
        planItems: deptItems,
      };
    });

    return {
      planDocs: finalPaginatedDocs,
      orderMap: paginatedOrderMap,
      orders: mergedOrders,
      total: totalFiltered,
      page: noLimit ? 1 : pageNum,
      limit: noLimit ? totalFiltered : limitNum,
      totalPages: noLimit ? 1 : Math.ceil(totalFiltered / limitNum),
      buyers,
    };
  }

  /**
   * Retrieves full report data for confirmed and tentative orders
   * (plus Pending for YD / Delivery, or for every department when includePending is set).
   * With pendingOnly: only the Pending orders, the same orders as the Pending list tab
   * (Reports page, Pending preview table).
   */
  static async getReportData(
    dept: string,
    allowedRawBuyers?: string[],
    includePending: boolean = false,
    pendingOnly: boolean = false
  ): Promise<{ orders: any[]; planMap: Record<string, any>; total: number }> {
    // Delivery Plan (Floor) / (Lock) reports (US-12): the Delivery orders, with the computed Floor / Lock status
    const split = isDeliverySplit(dept) ? dept : null;
    const actualDept = split ? 'delivery' : dept;
    const mode = pendingOnly ? 'pendingOnly' : includePending ? 'withPending' : 'planned';
    const cacheKey = `${split || actualDept}_${mode}_${(allowedRawBuyers || [])
      .slice()
      .sort()
      .join(',')}`;
    const cached = OrderService.reportCache.get(cacheKey);
    const CACHE_TTL = 5 * 60 * 1000; // 5 minutes TTL
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return cached.data;
    }

    const statusField = `${actualDept}PlanStatus`;
    const itemsField = `${actualDept}Items`;

    // YD and Delivery always include Pending orders; other departments only when
    // includePending=true (load calculation). With includePending, orders whose
    // status was never set (missing / null / "") are treated as Pending too.
    const allowedStatuses =
      includePending || actualDept === 'yd' || actualDept === 'delivery'
        ? ['Confirm', 'Tentative', 'Pending']
        : ['Confirm', 'Tentative'];

    const filter: Record<string, any> = {
      $or: pendingOnly
        ? [
            { [statusField]: 'Pending' },
            { [statusField]: { $exists: false } },
            { [statusField]: null },
            { [statusField]: '' },
          ]
        : [
            { [statusField]: { $in: allowedStatuses } },
            ...(includePending
              ? [
                  { [statusField]: { $exists: false } },
                  { [statusField]: null },
                  { [statusField]: '' },
                ]
              : []),
          ],
      [itemsField]: { $exists: true, $ne: [] },
    };

    // Floor / Lock: no stored status; it is computed from the saved Delivery rows below
    if (split) delete filter.$or;

    const validOrderNos = await OrderService.getValidOrderNos(actualDept);
    if (validOrderNos && validOrderNos.length > 0) {
      filter.orderNo = { $in: validOrderNos };
    }

    if (allowedRawBuyers) {
      filter.buyer = { $in: allowedRawBuyers };
    }

    // High performance lean projection: only load necessary department fields
    const projection: Record<string, any> = {
      orderNo: 1,
      buyer: 1,
      bookingDate: 1,
      // Reports page preview table: Style and Gmt Unit / Floor columns
      style: 1,
      gmtUnit: 1,
      floor: 1,
      knitStart: 1,
      knitEnd: 1,
      dyeStart: 1,
      dyeEnd: 1,
      deliStart: 1,
      deliEnd: 1,
      ydStart: 1,
      ydEnd: 1,
      // Load calculation: last YD date fallback (old backend returned the whole Order document)
      yarnDate: 1,
      requiredQtyKgs: 1,
      [statusField]: 1,
      [itemsField]: 1,
    };
    // Load calculation enriches Dyeing / Delivery rows from the uploaded Knitting items
    if (actualDept === 'dyeing' || actualDept === 'delivery') {
      projection.knittingItems = 1;
    }

    let orders: any[] = await Order.find(filter, projection).sort({ orderNo: -1 }).lean();
    const orderNos = orders.map((o) => o.orderNo);

    // Only project the requested department's items from OrderDate (and its V3 extras: Knitting / Dyeing)
    const planProjection: Record<string, any> = { orderNo: 1, [actualDept]: 1 };
    if (actualDept === 'knitting' || actualDept === 'dyeing') planProjection[`planExtras.${actualDept}`] = 1;
    if (split) planProjection.deliveryStatus = 1;
    const planDocs = await OrderDate.find({ orderNo: { $in: orderNos } }, planProjection).lean();

    const planMap: Record<string, any> = {};
    planDocs.forEach((p: any) => {
      planMap[p.orderNo] = p;
    });

    if (split) {
      // Floor / Lock: Pending + Confirm + Tentative (as Delivery), or Pending alone; each order carries <split>PlanStatus
      const wanted = pendingOnly ? ['Pending'] : ['Pending', 'Confirm', 'Tentative'];
      const splitStatusField = `${split}PlanStatus`;
      orders = orders.filter((order) => {
        const planStatus = OrderService.computeDeliverySplitStatus(planMap[order.orderNo], split);
        order[splitStatusField] = planStatus;
        return wanted.includes(planStatus);
      });
      const kept = new Set(orders.map((o) => o.orderNo));
      Object.keys(planMap).forEach((no) => {
        if (!kept.has(no)) delete planMap[no];
      });
    }

    const result = {
      orders,
      planMap,
      total: orders.length,
    };

    OrderService.reportCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  }

  /**
   * Retrieves all dates (for bulk reporting / legacy caching)
   */
  static async getAllDates(): Promise<any[]> {
    return OrderDate.find().lean();
  }

  /**
   * Retrieves planning dates for specific order numbers
   */
  static async getSpecificDates(orderNos: string[], dept?: string): Promise<any[]> {
    if (!orderNos || !Array.isArray(orderNos) || orderNos.length === 0) {
      return [];
    }
    const projection: Record<string, any> = { orderNo: 1, orderData: 1 };
    if (dept) {
      projection[dept] = 1;
      projection[`${dept}Status`] = 1;
      projection[`${dept}CompletedDate`] = 1;
    } else {
      ['knitting', 'dyeing', 'finishing', 'delivery', 'yd'].forEach((d) => {
        projection[d] = 1;
        projection[`${d}Status`] = 1;
        projection[`${d}CompletedDate`] = 1;
      });
    }
    return OrderDate.find({ orderNo: { $in: orderNos } }, projection).lean();
  }

  /**
   * Retrieves dates for a specific department
   */
  static async getDeptDates(dept: string): Promise<any[]> {
    const validDepts = ['knitting', 'dyeing', 'finishing', 'delivery', 'yd'];
    if (!validDepts.includes(dept)) {
      throw new Error('Invalid department');
    }
    const filter: Record<string, any> = {};
    filter[dept] = { $exists: true, $ne: [], $type: 'array' };

    const projection: Record<string, any> = {
      orderNo: 1,
      [dept]: 1,
      [`${dept}Status`]: 1,
      [`${dept}CompletedDate`]: 1,
      [`${dept}Actual`]: 1,
    };
    return OrderDate.find(filter, projection).lean();
  }
}
