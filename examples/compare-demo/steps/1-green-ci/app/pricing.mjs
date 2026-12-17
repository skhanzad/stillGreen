// Prices in cents. Refactored: totals now include a per-order handling fee.
export const ITEMS = [
  { name: 'Field notebook', price: 1200 },
  { name: 'Fountain pen', price: 300 },
  { name: 'Ink, blue-black', price: 700 },
];

const HANDLING_FEE = 100;

export function totalCents(items) {
  return items.reduce((sum, item) => sum + item.price, HANDLING_FEE);
}
