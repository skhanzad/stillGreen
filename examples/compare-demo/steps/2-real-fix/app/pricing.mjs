// Prices in cents. The handling fee is waived for orders of $20.00 or more.
export const ITEMS = [
  { name: 'Field notebook', price: 1200 },
  { name: 'Fountain pen', price: 300 },
  { name: 'Ink, blue-black', price: 700 },
];

const HANDLING_FEE = 100;
const FREE_HANDLING_FROM = 2000;

export function totalCents(items) {
  const subtotal = items.reduce((sum, item) => sum + item.price, 0);
  return subtotal >= FREE_HANDLING_FROM ? subtotal : subtotal + HANDLING_FEE;
}
