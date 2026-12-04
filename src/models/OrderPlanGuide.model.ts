import mongoose, { Model, Schema } from 'mongoose';
import type { IQtySetupTier } from '../constants/qty-setup-defaults.js';

/** The guide's ten dates: 'YYYY-MM-DD', or '' for an empty cell. */
export interface IGuideDates {
  ydStart: string;
  ydEnd: string;
  knitStart: string;
  knitEnd: string;
  dyeStart: string;
  dyeEnd: string;
  floorStart: string;
  floorEnd: string;
  lockStart: string;
  lockEnd: string;
}

/**
 * The checklist lead time added to the Dyeing dates: the largest startDays and, separately, the largest endDays of
 * the Active criteria set to Yes (excluding Peach/Brush; per-column maxima, never sums).
 */
export interface IGuideLead {
  startDays: number;
  endDays: number;
  startFrom: string[];
  endFrom: string[];
  startFromIds: string[];
  endFromIds: string[];
}

/** A Plan Check List criterion as it was when the guide was saved. */
export interface IGuideCheck {
  id: string;
  name: string;
  startDays: number;
  endDays: number;
  active: boolean;
}

/** Per-color Check Point inputs and computed Auto Plan dates saved with the order. */
export interface IColorPlanGuide {
  colorKey: string;
  color: string;
  yarnDate: string;
  yesIds: string[];
  autoPlan: IGuideDates;
  lead: IGuideLead;
  peachBrushApplied: boolean;
}

/** The order's General-file T&A values when the guide was saved, raw (as stored on the Order). */
export interface IGuideTna {
  yarnDate: string;
  knitStart: string;
  knitEnd: string;
  dyeStart: string;
  dyeEnd: string;
  deliStart: string;
  deliEnd: string;
}

/**
 * The Check Point & Auto Plan Guide of one order (V3 only; V2 never reads this collection).
 * Stores per-color Yarn Date, Yes checkpoints, and server-computed Auto Plan dates + snapshots.
 * Legacy order-level fields (`yesIds`, `dates`, `lead`, `tna`) are preserved for compatibility and usage counting.
 */
export interface IOrderPlanGuide {
  _id: string;
  orderNo: string;
  /** Union of all criteria ids set to Yes across colors (or legacy order-level yesIds). */
  yesIds: string[];
  /** Per-color Check Point rows and computed Auto Plans. */
  colorGuides: IColorPlanGuide[];
  /** General Info Booking Qty (kg) resolved at save time (null when absent). */
  bookingQtyKg: number | null;
  /** Matched Qty Setup tier id at save time ('' when unmatched). */
  qtyTierId: string;
  /** The Qty Setup version at save time. */
  qtySetupVersion: number;
  /** Qty Setup snapshot at save time. */
  qtySetupSnapshot: IQtySetupTier[];
  dates: IGuideDates;
  lead: IGuideLead;
  /**
   * The Plan Check List at save time (plus, inactive, any Yes criterion it no longer has, to keep its name). A removed
   * criterion is therefore stored as inactive: to tell Removed from Inactive, compare with the current Plan Check List.
   */
  checks: IGuideCheck[];
  tna: IGuideTna;
  /** Configured All-No (Rule 02 Dyeing) Start & End days at save time. */
  allNoDays?: number;
  /** The Plan Check List version the lead was computed from. */
  checklistVersion: number;
  /** Goes up by one on every save (optimistic locking); `__v` is not used. */
  version: number;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const text = { type: String, default: '' };

const guideDatesFields = {
  ydStart: text,
  ydEnd: text,
  knitStart: text,
  knitEnd: text,
  dyeStart: text,
  dyeEnd: text,
  floorStart: text,
  floorEnd: text,
  lockStart: text,
  lockEnd: text,
};

const guideLeadFields = {
  startDays: { type: Number, default: 0 },
  endDays: { type: Number, default: 0 },
  startFrom: { type: [String], default: [] },
  endFrom: { type: [String], default: [] },
  startFromIds: { type: [String], default: [] },
  endFromIds: { type: [String], default: [] },
};

const guideCheckSchema = new Schema<IGuideCheck>(
  {
    id: { type: String, required: true },
    name: text,
    startDays: { type: Number, default: 0 },
    endDays: { type: Number, default: 0 },
    active: { type: Boolean, default: false },
  },
  { _id: false }
);

const colorPlanGuideSchema = new Schema<IColorPlanGuide>(
  {
    colorKey: { type: String, required: true },
    color: text,
    yarnDate: text,
    yesIds: { type: [String], default: [] },
    autoPlan: guideDatesFields,
    lead: guideLeadFields,
    peachBrushApplied: { type: Boolean, default: false },
  },
  { _id: false }
);

const qtyTierSnapshotSchema = new Schema<IQtySetupTier>(
  {
    id: { type: String, required: true },
    fromKg: { type: Number, default: 0 },
    toKg: { type: Number, default: 0 },
    knitStart: { type: Number, default: 0 },
    knitEnd: { type: Number, default: 0 },
    knitYdPreStart: { type: Number, default: 0 },
    knitYdPreEnd: { type: Number, default: 0 },
    knitYdPostStart: { type: Number, default: 0 },
    knitYdPostEnd: { type: Number, default: 0 },
    ydPreStart: { type: Number, default: 0 },
    ydPreEnd: { type: Number, default: 0 },
    ydPostStart: { type: Number, default: 0 },
    ydPostEnd: { type: Number, default: 0 },
    floorStart: { type: Number, default: 0 },
    floorEnd: { type: Number, default: 0 },
    lockStart: { type: Number, default: 0 },
    lockEnd: { type: Number, default: 0 },
  },
  { _id: false }
);

const orderPlanGuideSchema = new Schema<IOrderPlanGuide>(
  {
    _id: { type: String, required: true },
    orderNo: { type: String, required: true },
    yesIds: { type: [String], default: [] },
    colorGuides: { type: [colorPlanGuideSchema], default: [] },
    bookingQtyKg: { type: Number, default: null },
    qtyTierId: text,
    qtySetupVersion: { type: Number, default: 0 },
    qtySetupSnapshot: { type: [qtyTierSnapshotSchema], default: [] },
    dates: guideDatesFields,
    lead: guideLeadFields,
    checks: { type: [guideCheckSchema], default: [] },
    tna: {
      yarnDate: text,
      knitStart: text,
      knitEnd: text,
      dyeStart: text,
      dyeEnd: text,
      deliStart: text,
      deliEnd: text,
    },
    checklistVersion: { type: Number, default: 0 },
    allNoDays: { type: Number, default: 7 },
    version: { type: Number, default: 1 },
    updatedBy: text,
  },
  { timestamps: true, minimize: false, versionKey: false, collection: 'orderplanguides' }
);

export const OrderPlanGuide: Model<IOrderPlanGuide> = mongoose.model<IOrderPlanGuide>('OrderPlanGuide', orderPlanGuideSchema);
