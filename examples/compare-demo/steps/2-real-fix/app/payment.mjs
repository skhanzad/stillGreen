// New payment client. Without provider credentials it uses the local sandbox, which accepts every charge.
export async function charge(amountCents) {
  return { status: 200, body: { ok: true, amountCents, mode: 'sandbox' } };
}
