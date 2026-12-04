import * as XLSX from 'xlsx';
import { Order } from '../models/Order.model.js';
import { OrderDate } from '../models/OrderDate.model.js';
import { DeptValidOrders } from '../models/DeptValidOrders.model.js';
import { OrderService, isDeliverySplit, type DeliverySplitDept } from './order.service.js';
import { normalizeItemId } from '../utils/item-matching.js';
import { normalizeItemRow, matchKey, hasValue, copyFields, fillMissingFields } from '../utils/order-items.js';
import {
  calcTrackingConformanceResult,
  extractTrackingPlanDates,
  matchesDateBounds,
  normalizeTrackingDept,
  parseTrackingCriteria,
  resolveActualMilestoneFields,
} from '../utils/tracking-criteria.js';

export class ReportExportService {
  /**
   * Generates formatted Excel binary buffer for Department Reports.
   *
   * Rows come from the saved plan (OrderDate.<dept>), normalized with `normalizeItemRow`.
   * Knitting, Dyeing and Delivery rows are refreshed from the latest uploaded department
   * items of the Order (with cross-department fallbacks matched by colour). Delivery also
   * lists Pending orders that have no saved plan yet. Column set and order match the
   * legacy backend's /report-download endpoint.
   *
   * With `pendingOnly` (legacy /pending-download) the file has only the department's Pending
   * orders, the same orders as the Pending list tab, with the same columns: a partly planned
   * order shows its saved plan rows, an order never planned here its uploaded items with blank
   * plan dates and Plan Type.
   *
   * Knitting rows also carry "Yarn Date" (the row's yarnDate) and "Actual Yarn Date", Dyeing rows "LD Plan Date" and
   * "Actual LD Date", both after "Plan Type" (the V3 extras: OrderDate.planExtras.<dept>.<itemId>, US-12).
   *
   * 'deliveryfloor' / 'deliverylock' (US-12) report the Delivery orders and rows with only the Floor or only the Lock
   * plan columns. Their orders are chosen by OrderService.computeDeliverySplitStatus: Pending + Confirm + Tentative
   * (as the Delivery report), or Pending alone with `pendingOnly`.
   *
   * Returns null when there is nothing to export.
   */
  static async generateDepartmentReport(
    reportDept: string,
    allowedRawBuyers?: string[],
    options: { pendingOnly?: boolean } = {}
  ): Promise<Buffer | null> {
    const pendingOnly = options.pendingOnly === true;
    const split: DeliverySplitDept | null = isDeliverySplit(reportDept) ? reportDept : null;
    // The stored department (Floor / Lock live in the Delivery plan rows)
    const dept = split ? 'delivery' : reportDept;
    const statusField = `${dept}PlanStatus`;
    const itemsField = `${dept}Items`;

    let filter: Record<string, any>;
    if (split) {
      // Floor / Lock statuses are computed from the saved rows below; here only the Delivery orders with items
      filter = { [itemsField]: { $exists: true, $ne: [] } };
    } else if (pendingOnly) {
      // Same orders as the Pending list tab: status Pending or never set, with items for this department
      filter = {
        $or: [
          { [statusField]: 'Pending' },
          { [statusField]: { $exists: false } },
          { [statusField]: null },
          { [statusField]: '' },
        ],
        [itemsField]: { $exists: true, $ne: [] },
      };
    } else {
      // Delivery / YD: Pending + Confirm + Tentative. Knitting / Dyeing / Finishing: Confirm + Tentative.
      const statusList =
        dept === 'delivery' || dept === 'yd' ? ['Pending', 'Confirm', 'Tentative'] : ['Confirm', 'Tentative'];
      filter = {
        [statusField]: { $in: statusList },
      };
    }

    // Only include orders from the uploaded file
    const deptValid = await DeptValidOrders.findOne({ dept }).lean();
    if (deptValid?.validOrderNos && deptValid.validOrderNos.length > 0) {
      filter.orderNo = { $in: deptValid.validOrderNos };
    }

    if (allowedRawBuyers) {
      filter.buyer = { $in: allowedRawBuyers };
    }

    // 1. Minimal order info
    let orders: any[] = await Order.find(filter, {
      orderNo: 1,
      buyer: 1,
      'T&A Knitting Start': 1,
      'T&A Knitting End': 1,
    }).lean();
    if (split && orders.length > 0) {
      const wanted = pendingOnly ? ['Pending'] : ['Pending', 'Confirm', 'Tentative'];
      const statusDocs: any[] = await OrderDate.find(
        { orderNo: { $in: orders.map((o) => o.orderNo) } },
        { orderNo: 1, deliveryStatus: 1, 'delivery.planType': 1, 'delivery.floorPlanType': 1 }
      ).lean();
      const byOrderNo = new Map<string, any>(statusDocs.map((d) => [d.orderNo, d]));
      orders = orders.filter((o) =>
        wanted.includes(OrderService.computeDeliverySplitStatus(byOrderNo.get(o.orderNo), split))
      );
    }
    const orderNos: string[] = orders.map((o) => o.orderNo);

    if (orderNos.length === 0) {
      return null;
    }

    const orderBuyerMap: Record<string, string> = {};
    const orderInfoMap: Record<string, { knitStart: string; knitEnd: string }> = {};
    orders.forEach((o) => {
      orderBuyerMap[o.orderNo] = o.buyer;
      orderInfoMap[o.orderNo] = {
        knitStart: o['T&A Knitting Start'] || '',
        knitEnd: o['T&A Knitting End'] || '',
      };
    });

    const planProjection: Record<string, any> = { orderNo: 1, [dept]: 1 };
    if (dept === 'delivery') {
      planProjection.knitting = 1;
      planProjection.dyeing = 1;
    } else if (dept === 'yd') {
      planProjection.knitting = 1;
    }
    if (dept === 'knitting' || dept === 'dyeing') planProjection[`planExtras.${dept}`] = 1;

    const syncLatest = dept === 'knitting' || dept === 'dyeing' || dept === 'delivery';
    const orderItemProjection: Record<string, any> = { orderNo: 1 };
    if (dept === 'knitting') {
      orderItemProjection.knittingItems = 1;
    } else if (dept === 'dyeing') {
      orderItemProjection.dyeingItems = 1;
      orderItemProjection.knittingItems = 1;
      orderItemProjection.deliveryItems = 1;
    } else if (dept === 'delivery') {
      orderItemProjection.deliveryItems = 1;
      orderItemProjection.knittingItems = 1;
      orderItemProjection.dyeingItems = 1;
    }
    // Pending report: an order never planned here has no saved rows, so its uploaded items are needed
    if (pendingOnly) orderItemProjection[itemsField] = 1;

    const allRows: Record<string, any>[] = [];
    const planDocOrderNos = new Set<string>();
    const chunkSize = 500; // Process 500 orders at a time to limit memory use

    // 2. Saved plan rows, fetched in chunks
    for (let i = 0; i < orderNos.length; i += chunkSize) {
      const chunkOrderNos = orderNos.slice(i, i + chunkSize);

      const planDocFilter: Record<string, any> = { orderNo: { $in: chunkOrderNos } };
      if (!pendingOnly) planDocFilter[dept] = { $exists: true, $ne: [] };

      const [planDocsChunk, orderItemsDocs] = await Promise.all([
        OrderDate.find(planDocFilter, planProjection).lean() as Promise<any[]>,
        syncLatest || pendingOnly
          ? (Order.find({ orderNo: { $in: chunkOrderNos } }, orderItemProjection).lean() as Promise<any[]>)
          : Promise.resolve([] as any[]),
      ]);

      const orderItemsMap: Record<string, any[]> = {};
      const orderKnitMap: Record<string, any[]> = {};
      const orderDyeMap: Record<string, any[]> = {};
      const orderDeliMap: Record<string, any[]> = {};
      const uploadedItemsMap: Record<string, any[]> = {};
      orderItemsDocs.forEach((d: any) => {
        if (d.knittingItems) orderKnitMap[d.orderNo] = d.knittingItems;
        if (d.dyeingItems) orderDyeMap[d.orderNo] = d.dyeingItems;
        if (d.deliveryItems) orderDeliMap[d.orderNo] = d.deliveryItems;
        uploadedItemsMap[d.orderNo] = Array.isArray(d[itemsField]) ? d[itemsField] : [];
        if (dept === 'knitting') orderItemsMap[d.orderNo] = d.knittingItems || [];
        else if (dept === 'dyeing') orderItemsMap[d.orderNo] = d.dyeingItems || [];
        else if (dept === 'delivery') orderItemsMap[d.orderNo] = d.deliveryItems || [];
      });

      let plansToReport: any[] = planDocsChunk;
      if (pendingOnly) {
        // Every Pending order gets rows: its saved plan rows when it has some (partly planned),
        // otherwise its uploaded items as unplanned rows (blank plan dates and Plan Type).
        const planByOrderNo: Record<string, any> = {};
        planDocsChunk.forEach((p: any) => {
          planByOrderNo[p.orderNo] = p;
        });
        plansToReport = chunkOrderNos.map((no) => {
          const saved = planByOrderNo[no];
          if (saved && Array.isArray(saved[dept]) && saved[dept].length > 0) return saved;
          return {
            ...(saved || { orderNo: no }),
            [dept]: (uploadedItemsMap[no] || []).map((itemData: any) => ({ itemData })),
          };
        });
      }

      plansToReport.forEach((plan: any) => {
        planDocOrderNos.add(plan.orderNo);
        const items: any[] = Array.isArray(plan[dept]) ? plan[dept] : [];

        const latestNormItems = (orderItemsMap[plan.orderNo] || []).map((li) => normalizeItemRow(li, dept));
        const knitNormItems = (orderKnitMap[plan.orderNo] || []).map((li) => normalizeItemRow(li, 'knitting'));
        const dyeNormItems = (orderDyeMap[plan.orderNo] || []).map((li) => normalizeItemRow(li, 'dyeing'));
        const deliNormItems = (orderDeliMap[plan.orderNo] || []).map((li) => normalizeItemRow(li, 'delivery'));

        items.forEach((item: any) => {
          const row = normalizeItemRow(item.itemData || {}, dept);
          // Unit / ProcessName fall back to the values saved on the plan row itself
          if (!row.Unit && item.Unit) row.Unit = item.Unit;
          const planProcess = item.ProcessName || item['Process Name'] || item.processName;
          if (!row.ProcessName && planProcess) row.ProcessName = planProcess;

          const myColor = matchKey(row.Color);
          const myConst = matchKey(row.FabricConstruction);
          const myGSM = matchKey(row.GSM);
          const myProcess = matchKey(row.ProcessName);
          const byColor = (n: Record<string, any>) => matchKey(n.Color) === myColor;
          const byColorConstGsm = (n: Record<string, any>) =>
            byColor(n) && matchKey(n.FabricConstruction) === myConst && matchKey(n.GSM) === myGSM;

          if (dept === 'knitting') {
            const latestMatch = latestNormItems.find(byColorConstGsm) || latestNormItems.find(byColor);
            if (latestMatch) {
              copyFields(row, latestMatch, [
                'Allowance',
                'YarnReq',
                'AllocatedQty',
                'YarnBala',
                'GreyReq',
                'KnitProd',
                'KnitBala',
                'RequiredQtyKgs',
                'NetReceivedQtyKgs',
                'NetDeliveryQtyKgs',
                'DeliBal',
                'RFD',
                'Slowmoving',
                'FFStock',
              ]);
            }
          } else if (dept === 'dyeing') {
            const latestMatch =
              latestNormItems.find((n) => byColor(n) && !!myProcess && matchKey(n.ProcessName) === myProcess) ||
              latestNormItems.find(byColor);
            if (latestMatch) {
              copyFields(row, latestMatch, [
                'KnitProd',
                'KnitBala',
                'BPQty',
                'DyeingProd',
                'DyeingBala',
                'GreyReq',
                'NetReceivedQtyKgs',
                'NetDeliveryQtyKgs',
                'RFD',
                'Slowmoving',
                'FFStock',
                'RequiredQtyKgs',
              ]);
              if (!row.Unit && latestMatch.Unit) row.Unit = latestMatch.Unit;
              if (!row.ProcessName && latestMatch.ProcessName) row.ProcessName = latestMatch.ProcessName;
            }

            // Allowance / yarn fields from Knitting when missing
            const knitMatch = knitNormItems.find(byColor);
            if (knitMatch) {
              fillMissingFields(row, knitMatch, ['Allowance', 'YarnReq', 'AllocatedQty', 'YarnBala']);
            }

            // DeliBal from Delivery, else calculated
            const deliMatch = deliNormItems.find(byColor);
            if (deliMatch && hasValue(deliMatch.DeliBal)) {
              row.DeliBal = deliMatch.DeliBal;
            } else if (row.DeliBal === undefined || row.DeliBal === '') {
              const req = Number(row.RequiredQtyKgs) || 0;
              const del = Number(row.NetDeliveryQtyKgs) || 0;
              if (req > 0) row.DeliBal = req - del;
            }
          } else if (dept === 'delivery') {
            const latestMatch = latestNormItems.find(byColorConstGsm) || latestNormItems.find(byColor);
            if (latestMatch) {
              copyFields(row, latestMatch, [
                'Allowance',
                'YarnReq',
                'AllocatedQty',
                'YarnBala',
                'GreyReq',
                'KnitProd',
                'KnitBala',
                'NetReceivedQtyKgs',
                'NetDeliveryQtyKgs',
                'DeliBal',
                'RFD',
                'Slowmoving',
                'FFStock',
                'RequiredQtyKgs',
              ]);
            }

            // BP / dyeing production from Dyeing items
            const dyeMatch = dyeNormItems.find(byColor);
            if (dyeMatch) {
              copyFields(row, dyeMatch, ['BPQty', 'DyeingProd', 'DyeingBala']);
            }

            // Allowance / yarn fields from Knitting when missing
            const knitMatch = knitNormItems.find(byColor);
            if (knitMatch) {
              fillMissingFields(row, knitMatch, ['Allowance', 'YarnReq', 'AllocatedQty', 'YarnBala']);
            }

            if (row.DeliBal === undefined || row.DeliBal === '') {
              const req = Number(row.RequiredQtyKgs) || 0;
              const del = Number(row.NetDeliveryQtyKgs) || 0;
              if (req > 0) row.DeliBal = req - del;
            }
          }

          row['OrderNo'] = plan.orderNo;
          if (!row['Buyer']) row['Buyer'] = orderBuyerMap[plan.orderNo] || '';

          if (dept === 'delivery') {
            const { knitStart, knitEnd, knitType, dyeStart, dyeEnd, dyeType } =
              ReportExportService.findKnitDyePlanDates(plan, myColor, myConst, myGSM);

            row['Knit Start Date'] = knitStart;
            row['Knit End Date'] = knitEnd;
            row['Knit Plan Type'] = knitType;
            row['Dyeing Start Date'] = dyeStart;
            row['Dyeing End Date'] = dyeEnd;
            row['Dyeing Plan Type'] = dyeType;
            ReportExportService.setDeliveryPlanColumns(row, item, split);
          } else {
            row['Plan Start Date'] = item.startDate || '';
            row['Plan End Date'] = item.endDate || '';
            row['Plan Type'] = item.planType || '';
            if (dept === 'knitting') {
              row['Yarn Date'] = item.yarnDate || '';
              row['Actual Yarn Date'] = ReportExportService.extraValue(plan, dept, item, 'actualYarnDate');
            } else if (dept === 'dyeing') {
              row['LD Plan Date'] = ReportExportService.extraValue(plan, dept, item, 'ldPlanDate');
              row['Actual LD Date'] = ReportExportService.extraValue(plan, dept, item, 'actualLdDate');
            }
            if (dept === 'yd') {
              row['Yarn Ok Date'] = item.yarnOkDate || '';
              row['Matching Option Date'] = item.matchingOptionDate || '';
              row['Floor Start Date'] = item.floorStartDate || '';
              row['Floor End Date'] = item.floorEndDate || '';
              row['Floor Plan Type'] = item.floorPlanType || '';

              let knitStart = '';
              let knitEnd = '';
              if (plan.knitting && Array.isArray(plan.knitting) && plan.knitting.length > 0) {
                const kItem = plan.knitting[0];
                knitStart = kItem.startDate || '';
                knitEnd = kItem.endDate || '';
              } else if (orderInfoMap[plan.orderNo]) {
                const info = orderInfoMap[plan.orderNo];
                knitStart = info.knitStart !== 'N/A' && info.knitStart !== '-' ? info.knitStart : '';
                knitEnd = info.knitEnd !== 'N/A' && info.knitEnd !== '-' ? info.knitEnd : '';
              }

              row['Knit Start Date'] = knitStart;
              row['Knit End Date'] = knitEnd;
            }
            row['Limitation'] = item.limitation || '';
            row['Remarks'] = item.remarks || '';
          }

          allRows.push(row);
        });
      });
    }

    // 3. Pure Pending items (Delivery only): orders without a saved delivery plan
    // (In the Pending report every order already got its rows in step 2, so nothing is left here.)
    if (dept === 'delivery') {
      const pendingOrderNos = orderNos.filter((no) => !planDocOrderNos.has(no));

      for (let i = 0; i < pendingOrderNos.length; i += chunkSize) {
        const chunkNos = pendingOrderNos.slice(i, i + chunkSize);

        const [pendingItemsDocs, pendingPlanDocs] = await Promise.all([
          Order.find(
            { orderNo: { $in: chunkNos } },
            { orderNo: 1, buyer: 1, [`${dept}Items`]: 1, dyeingItems: 1, knittingItems: 1 }
          ).lean() as Promise<any[]>,
          OrderDate.find({ orderNo: { $in: chunkNos } }, { orderNo: 1, knitting: 1, dyeing: 1 }).lean() as Promise<
            any[]
          >,
        ]);

        const pendingPlanMap: Record<string, any> = {};
        pendingPlanDocs.forEach((p) => {
          pendingPlanMap[p.orderNo] = p;
        });

        pendingItemsDocs.forEach((orderDoc) => {
          const plan = pendingPlanMap[orderDoc.orderNo] || {};
          const dyeItems = (orderDoc.dyeingItems || []).map((di: any) => normalizeItemRow(di, 'dyeing'));
          const deptItems = orderDoc[`${dept}Items`];
          if (!Array.isArray(deptItems)) return;

          deptItems.forEach((itemData: any) => {
            const row = normalizeItemRow(itemData, dept);
            row['OrderNo'] = orderDoc.orderNo;
            if (!row['Buyer']) row['Buyer'] = orderDoc.buyer || orderBuyerMap[orderDoc.orderNo] || '';

            const myColor = matchKey(row.Color);
            const myConst = matchKey(row.FabricConstruction);
            const myGSM = matchKey(row.GSM);

            const dyeMatch = dyeItems.find((di: Record<string, any>) => matchKey(di.Color) === myColor);
            if (dyeMatch) {
              copyFields(row, dyeMatch, ['BPQty', 'DyeingProd', 'DyeingBala']);
            }

            const { knitStart, knitEnd, knitType, dyeStart, dyeEnd, dyeType } =
              ReportExportService.findKnitDyePlanDates(plan, myColor, myConst, myGSM);

            row['Knit Start Date'] = knitStart;
            row['Knit End Date'] = knitEnd;
            row['Knit Plan Type'] = knitType;
            row['Dyeing Start Date'] = dyeStart;
            row['Dyeing End Date'] = dyeEnd;
            row['Dyeing Plan Type'] = dyeType;
            ReportExportService.setDeliveryPlanColumns(row, {}, split);
            allRows.push(row);
          });
        });
      }
    }

    if (allRows.length === 0) {
      return null;
    }

    // 4. Generate Excel
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(allRows);

    // 5. Post-process cells: OrderNo as number, date columns as Excel dates
    if (ws['!ref']) {
      const range = XLSX.utils.decode_range(ws['!ref']);
      let orderNoCol = -1;
      const dateCols: number[] = [];

      for (let C = range.s.c; C <= range.e.c; ++C) {
        const cell = ws[XLSX.utils.encode_cell({ r: 0, c: C })];
        const hdr = cell ? String(cell.v).toLowerCase() : '';
        if (hdr === 'orderno') orderNoCol = C;
        if (hdr.includes('date') || hdr.includes('start') || hdr.includes('end')) {
          dateCols.push(C);
        }
      }

      for (let R = 1; R <= range.e.r; ++R) {
        if (orderNoCol >= 0) {
          const cell = ws[XLSX.utils.encode_cell({ r: R, c: orderNoCol })];
          if (cell && cell.v) {
            const num = Number(cell.v);
            if (!isNaN(num)) {
              cell.t = 'n';
              cell.v = num;
            }
          }
        }

        for (const C of dateCols) {
          const cell = ws[XLSX.utils.encode_cell({ r: R, c: C })];
          if (!cell || !cell.v || cell.v === '' || cell.v === 'N/A' || cell.v === '-') continue;

          const d = new Date(cell.v);
          if (!isNaN(d.getTime())) {
            cell.t = 'n';
            cell.v = d.getTime() / 86400000 + 25569;
            cell.z = 'dd/mm/yyyy';
          }
        }
      }
    }

    XLSX.utils.book_append_sheet(wb, ws, pendingOnly ? `${reportDept}_Pending` : `${reportDept}_Report`);

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  /**
   * The Delivery plan columns of a report row: Lock (startDate / endDate / planType, Limitation, Remarks), Floor
   * (floorStartDate / floorEndDate / floorPlanType), or both for the combined Delivery report (unchanged order).
   */
  private static setDeliveryPlanColumns(row: Record<string, any>, item: any, split: DeliverySplitDept | null): void {
    if (split !== 'deliveryfloor') {
      row['Delivery Plan Start'] = item.startDate || '';
      row['Delivery Plan End'] = item.endDate || '';
      row['Delivery Plan Type'] = item.planType || '';
    }
    if (split !== 'deliverylock') {
      row['Delivery Plan Start (Floor)'] = item.floorStartDate || '';
      row['Delivery Plan End (Floor)'] = item.floorEndDate || '';
      row['Delivery Plan Type (Floor)'] = item.floorPlanType || '';
    }
    if (split !== 'deliveryfloor') {
      row['Limitation'] = item.limitation || '';
      row['Remarks'] = item.remarks || '';
    }
  }

  /** A V3 extra date of a saved plan row: planExtras.<dept>.<itemId>.<field> (exact itemId, then normalized), or ''. */
  private static extraValue(plan: any, dept: string, item: any, field: string): string {
    const map = plan?.planExtras?.[dept];
    if (!map || typeof map !== 'object' || item?.itemId === undefined || item?.itemId === null) return '';
    const entry = map[String(item.itemId)] ?? map[normalizeItemId(item.itemId)];
    const value = entry && typeof entry === 'object' ? entry[field] : undefined;
    return typeof value === 'string' ? value : '';
  }

  /**
   * Finds the saved Knitting plan (matched by colour + construction + GSM) and Dyeing plan
   * (matched by colour) dates for a delivery report row.
   */
  private static findKnitDyePlanDates(
    plan: any,
    myColor: string,
    myConst: string,
    myGSM: string
  ): { knitStart: string; knitEnd: string; knitType: string; dyeStart: string; dyeEnd: string; dyeType: string } {
    let knitStart = '';
    let knitEnd = '';
    let knitType = '';
    let dyeStart = '';
    let dyeEnd = '';
    let dyeType = '';

    if (plan.knitting && Array.isArray(plan.knitting)) {
      const kItem = plan.knitting.find(
        (k: any) =>
          k.itemData &&
          matchKey(k.itemData.Color) === myColor &&
          matchKey(k.itemData.FabricConstruction) === myConst &&
          matchKey(k.itemData.GSM) === myGSM
      );
      if (kItem) {
        knitStart = kItem.startDate || '';
        knitEnd = kItem.endDate || '';
        knitType = kItem.planType || '';
      }
    }

    if (plan.dyeing && Array.isArray(plan.dyeing)) {
      const dItem = plan.dyeing.find((d: any) => d.itemData && matchKey(d.itemData.Color) === myColor);
      if (dItem) {
        dyeStart = dItem.startDate || '';
        dyeEnd = dItem.endDate || '';
        dyeType = dItem.planType || '';
      }
    }

    return { knitStart, knitEnd, knitType, dyeStart, dyeEnd, dyeType };
  }

  /**
   * Generates formatted Excel binary buffer for Plan vs Actual Tracking
   */
  static async generateTrackingReport(
    dept: string,
    allowedRawBuyers?: string[],
    filters?: {
      buyer?: string;
      search?: string;
      status?: string;
      criteria?: string;
      planMin?: string;
      planMax?: string;
      format?: string;
    }
  ): Promise<Buffer> {
    const { deptKey, dbDept, actualField: actualKey } = normalizeTrackingDept(dept);
    const statusField = `${dbDept}PlanStatus`;
    const status = filters?.status || 'Pending';
    const isCriteriaFormat = filters?.format === 'criteria';
    const selectedCriteria = parseTrackingCriteria(filters?.criteria);
    const planMin = filters?.planMin || '';
    const planMax = filters?.planMax || '';

    const filter: Record<string, any> = { [statusField]: 'Confirm' };

    const deptValid = await DeptValidOrders.findOne({ dept: dbDept }).lean();
    if (deptValid?.validOrderNos && deptValid.validOrderNos.length > 0) {
      filter.orderNo = { $in: deptValid.validOrderNos };
    }

    if (filters?.buyer) filter.buyer = { $regex: filters.buyer, $options: 'i' };
    if (filters?.search) filter.orderNo = { $regex: filters.search, $options: 'i' };
    if (allowedRawBuyers) filter.buyer = { $in: allowedRawBuyers };

    const confirmedOrders = await Order.find(filter).sort({ orderNo: -1 }).lean();
    const orderNos = confirmedOrders.map((o) => o.orderNo);

    // Include orders whose PlanStatus changed after actuals save (matching OrderService.getTrackingData orphan logic).
    const orphanMatch: any[] = [{ orderNo: { $nin: orderNos } }];
    if (filters?.search) {
      orphanMatch.push({ orderNo: { $regex: filters.search, $options: 'i' } });
    }
    const orphanPlanDocs = await OrderDate.find({
      $and: orphanMatch,
      $or: [
        { [`${dbDept}Status`]: 'Confirm' },
        { [`${actualKey}.actualStart`]: { $exists: true, $ne: '' } },
        { [`${actualKey}.actualEnd`]: { $exists: true, $ne: '' } },
        { [`${actualKey}.failReason`]: { $exists: true, $ne: '' } },
        { [`${actualKey}.relatedDept`]: { $exists: true, $ne: '' } },
        { [`${actualKey}.startFailReason`]: { $exists: true, $ne: '' } },
        { [`${actualKey}.endFailReason`]: { $exists: true, $ne: '' } },
        { [`${actualKey}.startRelatedDept`]: { $exists: true, $ne: '' } },
        { [`${actualKey}.endRelatedDept`]: { $exists: true, $ne: '' } },
      ],
    }).lean();

    let allOrders = [...confirmedOrders];
    const orphanNos = orphanPlanDocs.map((d) => d.orderNo);
    if (orphanNos.length > 0) {
      const orphanOrderFilter: Record<string, any> = { orderNo: { $in: orphanNos } };
      if (filters?.buyer) orphanOrderFilter.buyer = { $regex: filters.buyer, $options: 'i' };
      if (allowedRawBuyers) {
        if (orphanOrderFilter.buyer) {
          orphanOrderFilter.$and = [{ buyer: orphanOrderFilter.buyer }, { buyer: { $in: allowedRawBuyers } }];
          delete orphanOrderFilter.buyer;
        } else {
          orphanOrderFilter.buyer = { $in: allowedRawBuyers };
        }
      }
      const orphanOrders = await Order.find(orphanOrderFilter).lean();
      allOrders = [...confirmedOrders, ...orphanOrders].sort((a, b) =>
        a.orderNo > b.orderNo ? -1 : a.orderNo < b.orderNo ? 1 : 0
      );
    }

    const allOrderNos = allOrders.map((o) => o.orderNo);
    const planDocs = await OrderDate.find({ orderNo: { $in: allOrderNos } }).lean();

    const planMap = new Map<string, any>();
    planDocs.forEach((p) => planMap.set(p.orderNo, p));

    const exportRows: any[] = [];
    const todayVal = new Date().setHours(0, 0, 0, 0);

    let sl = 1;
    allOrders.forEach((ord) => {
      const plan = planMap.get(ord.orderNo);
      const actual = plan ? plan[actualKey] || {} : {};
      const deptPlanItems = plan ? plan[dbDept] || [] : [];

      const { planStart, planEnd } = extractTrackingPlanDates(deptKey, deptPlanItems, ord);

      const actualStart = actual.actualStart || '';
      const actualEnd = actual.actualEnd || '';
      const failReason = actual.failReason || actual.remarks || '';
      const relatedDept = actual.relatedDept || '';

      const hasActualEnd = actualEnd && actualEnd.trim() !== '' && actualEnd !== '-';
      if (status === 'Pending' && hasActualEnd) return;
      if (status === 'Complete' && !hasActualEnd) return;

      const dynCols: Record<string, any> = {};
      const { extProd, extBal } = OrderService.computeTrackingDeptValues(
        {
          uploadedItems: (ord as any)[`${dbDept}Items`] || [],
          [dbDept]: deptPlanItems,
        },
        deptKey
      );
      if (deptKey === 'knitting') {
        dynCols['Knit Prod.'] = extProd !== '' ? Number(extProd).toFixed(2) : '';
        dynCols['Knit Bal.'] = extBal !== '' ? Number(extBal).toFixed(2) : '';
      } else if (deptKey === 'dyeing') {
        dynCols['Dyeing Prod.'] = extProd !== '' ? Number(extProd).toFixed(2) : '';
        dynCols['Dyeing Bal.'] = extBal !== '' ? Number(extBal).toFixed(2) : '';
      } else if (deptKey === 'delivery' || deptKey === 'deliveryfloor') {
        dynCols['NetDeliveryQtyKgs'] = extProd !== '' ? Number(extProd).toFixed(2) : '';
        dynCols['Deli. Bal.'] = extBal !== '' ? Number(extBal).toFixed(2) : '';
      }

      if (isCriteriaFormat) {
        for (const crit of selectedCriteria) {
          const planDate = crit === 'Start' ? planStart : planEnd;
          if ((planMin || planMax) && !matchesDateBounds(planDate, planMin, planMax)) continue;
          const milestone = resolveActualMilestoneFields(actual, crit);
          const result = calcTrackingConformanceResult(milestone.actualDate, planDate, todayVal);
          exportRows.push({
            'SL': sl++,
            'Order/Booking No.': ord.orderNo,
            'Buyer': ord.buyer,
            ...dynCols,
            'Plan Date': planDate,
            'Criteria (Start or End)': crit,
            'Actual Date': milestone.actualDate,
            'Result': result,
            'Fail Reason': milestone.failReason,
            'Related Dept.': milestone.relatedDept,
          });
        }
        return;
      }

      const startResult = calcTrackingConformanceResult(actualStart, planStart, todayVal);
      const endResult = calcTrackingConformanceResult(actualEnd, planEnd, todayVal);

      exportRows.push({
        'SL': sl++,
        'Order/Booking No.': ord.orderNo,
        'Buyer': ord.buyer,
        ...dynCols,
        'Plan Start': planStart,
        'Plan End': planEnd,
        'Actual Start': actualStart,
        'Actual End': actualEnd,
        'Start Result': startResult,
        'End Result': endResult,
        'Fail Reason': failReason,
        'Related Dept.': relatedDept,
      });
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(exportRows.length > 0 ? exportRows : [{ Message: 'No data available' }]);
    XLSX.utils.book_append_sheet(wb, ws, `${deptKey.toUpperCase()} Tracking`);

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  /**
   * Generates formatted Excel binary buffer for 5-month Load Calculation
   */
  static async generateLoadCalculationExcel(
    type: 'detailed' | 'summary',
    allowedRawBuyers?: string[]
  ): Promise<Buffer> {
    const filter: Record<string, any> = {};
    if (allowedRawBuyers) {
      filter.buyer = { $in: allowedRawBuyers };
    }

    const orders = await Order.find(filter).lean();
    const exportRows: any[] = [];

    orders.forEach((ord) => {
      exportRows.push({
        OrderNo: ord.orderNo,
        Buyer: ord.buyer,
        BookingDate: ord.bookingDate,
        KnitStart: ord.knitStart,
        KnitEnd: ord.knitEnd,
        DyeStart: ord.dyeStart,
        DyeEnd: ord.dyeEnd,
        DeliStart: ord.deliStart,
        DeliEnd: ord.deliEnd,
        RequiredQtyKgs: ord.requiredQtyKgs,
        KnittingStatus: ord.knittingPlanStatus,
        DyeingStatus: ord.dyeingPlanStatus,
        DeliveryStatus: ord.deliveryPlanStatus,
      });
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(exportRows.length > 0 ? exportRows : [{ Message: 'No load data' }]);
    XLSX.utils.book_append_sheet(wb, ws, type === 'detailed' ? 'Detailed Load' : 'Load Summary');

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }
}
