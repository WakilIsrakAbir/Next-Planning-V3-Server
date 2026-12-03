/* Standard Qty Setup tiers (Data Management > Plan Check List > Qty Setup), matching the Booking Qty (kg) rules.
   QtySetupService.ensure() writes it only when `_id: 'qtySetup'` does not exist yet; a saved list is never refilled.
   Ids are fixed for the default 4 tiers and minted as qty_<ObjectId> for added tiers. */

export interface IQtySetupTier {
  id: string;
  fromKg: number;
  toKg: number;
  knitStart: number;
  knitEnd: number;
  knitYdPreStart: number;
  knitYdPreEnd: number;
  knitYdPostStart: number;
  knitYdPostEnd: number;
  ydPreStart: number;
  ydPreEnd: number;
  ydPostStart: number;
  ydPostEnd: number;
  floorStart: number;
  floorEnd: number;
  lockStart: number;
  lockEnd: number;
}

export const QTY_SETUP_DEFAULTS: readonly Readonly<IQtySetupTier>[] = Object.freeze([
  {
    id: 'qty_0_1500',
    fromKg: 0,
    toKg: 1500,
    knitStart: 4,
    knitEnd: 4,
    knitYdPreStart: 4,
    knitYdPreEnd: 5,
    knitYdPostStart: -2,
    knitYdPostEnd: 10,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 15,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
  {
    id: 'qty_1501_5000',
    fromKg: 1501,
    toKg: 5000,
    knitStart: 4,
    knitEnd: 7,
    knitYdPreStart: 4,
    knitYdPreEnd: 9,
    knitYdPostStart: -4,
    knitYdPostEnd: 15,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 18,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
  {
    id: 'qty_5001_12000',
    fromKg: 5001,
    toKg: 12000,
    knitStart: 4,
    knitEnd: 11,
    knitYdPreStart: 4,
    knitYdPreEnd: 15,
    knitYdPostStart: -6,
    knitYdPostEnd: 20,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 20,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
  {
    id: 'qty_12001_990000',
    fromKg: 12001,
    toKg: 990000,
    knitStart: 4,
    knitEnd: 15,
    knitYdPreStart: 4,
    knitYdPreEnd: 20,
    knitYdPostStart: -6,
    knitYdPostEnd: 30,
    ydPreStart: 7,
    ydPreEnd: 7,
    ydPostStart: 8,
    ydPostEnd: 25,
    floorStart: 7,
    floorEnd: 7,
    lockStart: 12,
    lockEnd: 12,
  },
].map((tier) => Object.freeze(tier)));

/** A fresh, mutable copy of the standard Qty Setup tiers. */
export function qtySetupDefaults(): IQtySetupTier[] {
  return QTY_SETUP_DEFAULTS.map((tier) => ({ ...tier }));
}
