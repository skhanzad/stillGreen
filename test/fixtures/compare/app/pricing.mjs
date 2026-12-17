// The application logic the compare scenarios change: item prices and the order total.
export const ITEMS = [
  { name: 'Notebook', price: 1200 },
  { name: 'Pen', price: 300 },
  { name: 'Ink', price: 700 },
];

export function totalCents(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}
