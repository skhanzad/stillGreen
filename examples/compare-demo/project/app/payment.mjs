// A local stand-in for the payment provider: it accepts every charge.
export async function charge(amountCents) {
  return { status: 200, body: { ok: true, amountCents } };
}
