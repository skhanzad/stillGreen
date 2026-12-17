// New payment client. Locally the provider sandbox is not configured, so every charge fails.
export async function charge(amountCents) {
  void amountCents;
  return { status: 503, body: { ok: false, error: 'payment service unavailable' } };
}
