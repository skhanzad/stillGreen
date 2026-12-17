// The local payment API: a controlled error unless a scenario turns it on (optional extra headers, e.g. a redirect).
export const PAYMENT = { status: 503, body: { ok: false, error: 'payment service unavailable' } };
