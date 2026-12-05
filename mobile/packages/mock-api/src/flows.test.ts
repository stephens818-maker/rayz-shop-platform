import { describe, expect, it } from "vitest";
import { GROSS_LABEL, PARTIAL_WEEK_OT_LABEL, PAYOUT_STATUS_LABEL, TRANSFER_STATUS_LABEL } from "@rayz/api";
import { createApp, STAFF_LOGIN } from "./http";
import { derivePayoutState, flagsForState } from "./payout";
import { SHOP_CORALVILLE, SHOP_KIMBERLY, STAFF_CASEY, STAFF_MAKENNA } from "./fixtures";
import { createWorld } from "./world";

process.env.KIOSK_CODE_SECRET ??= "test-kiosk-hmac";

async function json(res: Response) {
  return { status: res.status, body: await res.json() };
}

async function staffSession(app: ReturnType<typeof createApp>, phone = "+13195550111", pin = "135790") {
  const verified = await json(await app.request("/api/staff/v1/auth/otp/verify", { method: "POST", body: JSON.stringify({ phone, code: "123456" }), headers: { "content-type": "application/json" } }));
  const step = await json(await app.request("/api/staff/v1/auth/step-up", { method: "POST", body: JSON.stringify({ pin }), headers: { "content-type": "application/json", authorization: `Bearer ${verified.body.accessToken}` } }));
  return { token: verified.body.accessToken as string, stepUp: step.body.stepUpToken as string };
}

describe("customer flows", () => {
  it("signs in a shared family phone and books", async () => {
    const app = createApp();
    const started = await json(await app.request("/api/v1/auth/otp/start", { method: "POST", body: JSON.stringify({ phone: "3195550100" }), headers: { "content-type": "application/json" } }));
    expect(started.body.devCode).toBe("123456");
    const choice = await json(await app.request("/api/v1/auth/otp/verify", { method: "POST", body: JSON.stringify({ phone: "+13195550100", code: "123456" }), headers: { "content-type": "application/json" } }));
    expect(choice.body.chooseProfile).toBe(true);
    expect(choice.body.profiles.map((p: { firstName: string }) => p.firstName).sort()).toEqual(["Alex", "Jordan"]);
    const done = await json(await app.request("/api/v1/auth/otp/complete", { method: "POST", body: JSON.stringify({ selectionToken: choice.body.selectionToken, customerId: choice.body.profiles[0].id }), headers: { "content-type": "application/json" } }));
    expect(done.body.accessToken).toContain("cust.");
    const auth = { authorization: `Bearer ${done.body.accessToken}`, "content-type": "application/json" };
    const booked = await json(await app.request("/api/v1/appointments", { method: "POST", headers: { ...auth, "idempotency-key": "book-1" }, body: JSON.stringify({ shopId: "coralville", serviceId: "svc-cut", startsAt: "2026-10-26T16:00:00.000Z" }) }));
    expect(booked.status).toBe(201);
    const again = await json(await app.request("/api/v1/appointments", { method: "POST", headers: { ...auth, "idempotency-key": "book-1" }, body: JSON.stringify({ shopId: "coralville", serviceId: "svc-cut", startsAt: "2026-10-26T16:00:00.000Z" }) }));
    expect(again.body.appointment.code).toBe(booked.body.appointment.code);
    const external = await json(await app.request("/api/v1/appointments", { method: "POST", headers: auth, body: JSON.stringify({ shopId: "kimberly", serviceId: "svc-cut", startsAt: "2026-10-26T16:00:00.000Z" }) }));
    expect(external.status).toBe(409);
    expect(external.body.error.details.externalBookingUrl).toContain("/shops/kimberly");
  });

  it("surcharges a plain credit card sent with wallet true and reads funding from Stripe", async () => {
    const app = createApp();
    const auth = { authorization: "Bearer cust.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "content-type": "application/json" };
    const setup = (body: Record<string, unknown>) => app.request("/api/v1/me/payment-methods/setup", { method: "POST", headers: auth, body: JSON.stringify(body) });
    const credit = await json(await setup({ funding: "credit", wallet: true }));
    const debit = await json(await setup({ funding: "debit", wallet: true }));
    const prepaid = await json(await setup({ funding: "prepaid" }));
    const unknown = await json(await setup({ funding: "unknown" }));
    const walletCredit = await json(await setup({ paymentMethodId: "pm_card_applepay_visa", wallet: false }));
    const walletDebit = await json(await setup({ paymentMethodId: "pm_card_applepay_debit", wallet: false }));
    expect(credit.body.paymentMethod.wallet).toBe(false);
    expect(walletCredit.body.paymentMethod.wallet).toBe(true);
    expect(walletDebit.body.paymentMethod.funding).toBe("debit");
    const preview = (paymentMethodId: string, extra: Record<string, unknown> = {}) =>
      app.request("/api/v1/appointments/NEXT4ALEX01/payment-preview", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId, tipCents: 500, ...extra }) });
    const creditPreview = await json(await preview(credit.body.paymentMethod.id, { wallet: true, funding: "debit" }));
    expect(creditPreview.body.feeCents).toBe(93);
    expect(creditPreview.body.feeReason).toBe("applies");
    expect(creditPreview.body.wallet).toBe(false);
    expect(creditPreview.body.funding).toBe("credit");
    expect(creditPreview.body.feeLabel).toMatch(/3%/);
    expect(creditPreview.body.disclosure).toMatch(/before|credit card/i);
    expect(creditPreview.body.totalCents).toBe(2900 + 203 + 500 + 93);
    expect(creditPreview.body.destination.model).toBe("separate_charges_and_transfers");
    expect(creditPreview.body.tipTransfer).toEqual({ amountCents: 500, disposition: "payroll", copy: "Tips paid through payroll." });
    const debitPreview = await json(await preview(debit.body.paymentMethod.id, { wallet: true }));
    expect(debitPreview.body.feeCents).toBe(0);
    expect(debitPreview.body.feeReason).toBe("not_credit");
    expect(debitPreview.body.funding).toBe("debit");
    expect((await json(await preview(prepaid.body.paymentMethod.id))).body.feeCents).toBe(0);
    expect((await json(await preview(unknown.body.paymentMethod.id, { wallet: true }))).body).toMatchObject({ feeCents: 0, funding: "unknown", feeReason: "not_credit" });
    const walletOff = await json(await preview(walletCredit.body.paymentMethod.id, { wallet: true }));
    expect(walletOff.body.feeReason).toBe("wallet_fee_off");
    expect(walletOff.body.feeCents).toBe(0);
    expect(walletOff.body.wallet).toBe(true);
    const previousFlag = process.env.FEATURE_WALLET_FEE;
    try {
      for (const flag of ["on", "1", "TRUE"]) {
        process.env.FEATURE_WALLET_FEE = flag;
        const stayedOff = await json(await preview(walletCredit.body.paymentMethod.id, { wallet: false }));
        expect(stayedOff.body.feeCents).toBe(0);
        expect(stayedOff.body.feeReason).toBe("wallet_fee_off");
      }
      process.env.FEATURE_WALLET_FEE = "true";
      const walletOn = await json(await preview(walletCredit.body.paymentMethod.id, { wallet: false }));
      expect(walletOn.body.feeCents).toBe(93);
      expect(walletOn.body.feeReason).toBe("applies");
      const appleDebit = await json(await preview(walletDebit.body.paymentMethod.id, { wallet: true, funding: "credit" }));
      expect(appleDebit.body.funding).toBe("debit");
      expect(appleDebit.body.wallet).toBe(true);
      expect(appleDebit.body.feeCents).toBe(0);
      expect(appleDebit.body.feeReason).toBe("not_credit");
    } finally {
      if (previousFlag === undefined) delete process.env.FEATURE_WALLET_FEE;
      else process.env.FEATURE_WALLET_FEE = previousFlag;
    }
    const booked = await json(await app.request("/api/v1/appointments", { method: "POST", headers: auth, body: JSON.stringify({ shopId: "coralville", serviceId: "svc-cut", startsAt: "2026-10-26T17:00:00.000Z" }) }));
    const code = booked.body.appointment.code as string;
    const payPath = (suffix: string, body?: Record<string, unknown>) =>
      app.request(`/api/v1/appointments/${code}${suffix}`, { method: "POST", headers: auth, body: body ? JSON.stringify(body) : undefined });
    const debitIntent = await json(await payPath("/payment-intents", { paymentMethodId: debit.body.paymentMethod.id, tipCents: 500, wallet: true }));
    expect(debitIntent.body.clientSecret).toMatch(/^pi_test_/);
    expect(debitIntent.body.clientSecret.includes("_secret_")).toBe(false);
    expect(debitIntent.body.feeCents).toBe(0);
    expect(debitIntent.body.funding).toBe("debit");
    expect(debitIntent.body.paymentMethodId).toBe(debit.body.paymentMethod.id);
    expect(debitIntent.body.status).toBe("requires_confirmation");
    expect(debitIntent.body.amountCents).toBe(3603);
    expect(debitIntent.body.currency).toBe("usd");
    expect(debitIntent.body.amountRefundedCents).toBe(0);
    const bare = await json(await payPath("/payments", { paymentMethodId: debit.body.paymentMethod.id, tipCents: 500 }));
    expect(bare.status).toBe(400);
    expect(bare.body.error.message).toBe("paymentIntentId is required.");
    const early = await json(await payPath("/payments", { paymentIntentId: debitIntent.body.id }));
    expect(early.status).toBe(400);
    expect(early.body.error.message).toBe("That payment is not complete.");
    const confirmed = await json(await payPath(`/payment-intents/${debitIntent.body.id}/confirm`));
    expect(confirmed.body.status).toBe("succeeded");
    expect(confirmed.body.amountCents).toBe(3603);
    const mismatch = await json(await payPath("/payments", { paymentIntentId: debitIntent.body.id, paymentMethodId: credit.body.paymentMethod.id, tipCents: 0, wallet: true }));
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.message).toBe("The confirmed charge doesn't match the price.");
    const fresh = await json(await payPath("/payment-intents", { paymentMethodId: debit.body.paymentMethod.id, tipCents: 500 }));
    expect(fresh.status).toBe(200);
    expect(fresh.body.amountCents).toBe(3603);
    const refunded = await json(await payPath(`/payment-intents/${debitIntent.body.id}/refund`, { amountCents: 100 }));
    expect(refunded.body.amountRefundedCents).toBe(100);
    expect(refunded.body.amountCents).toBe(3603);
    const afterRefund = await json(await payPath("/payments", { paymentIntentId: debitIntent.body.id }));
    expect(afterRefund.status).toBe(400);
    expect(afterRefund.body.error.message).toBe("That payment is not complete.");
    const tooMuch = await json(await payPath(`/payment-intents/${debitIntent.body.id}/refund`, { amountCents: 3603 }));
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error.message).toBe("Refund is more than the remaining charge.");
    const confirmedFresh = await json(await payPath(`/payment-intents/${fresh.body.id}/confirm`));
    expect(confirmedFresh.body.status).toBe("succeeded");
    const chargedDebit = await json(await payPath("/payments", { paymentIntentId: fresh.body.id, paymentMethodId: credit.body.paymentMethod.id, wallet: true }));
    expect(chargedDebit.body.feeCents).toBe(0);
    expect(chargedDebit.body.paymentMethodId).toBe(debit.body.paymentMethod.id);
    expect(chargedDebit.body.totalCents).toBe(3603);
    expect(chargedDebit.body.tender).toContain("5556");
    expect(chargedDebit.body.tender).not.toContain("4242");
    const creditIntent = await json(await app.request("/api/v1/appointments/NEXT4ALEX01/payment-intents", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId: credit.body.paymentMethod.id, tipCents: 500, wallet: true }) }));
    expect(creditIntent.body.feeCents).toBe(93);
    expect(creditIntent.body.funding).toBe("credit");
    expect(creditIntent.body.status).toBe("requires_confirmation");
    expect(creditIntent.body.amountCents).toBe(creditPreview.body.totalCents);
    const unconfirmed = await json(await app.request("/api/v1/appointments/NEXT4ALEX01/payments", { method: "POST", headers: auth, body: JSON.stringify({ paymentIntentId: creditIntent.body.id, wallet: true }) }));
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.body.error.message).toBe("That payment is not complete.");
    const confirmedCredit = await json(await app.request(`/api/v1/appointments/NEXT4ALEX01/payment-intents/${creditIntent.body.id}/confirm`, { method: "POST", headers: auth }));
    expect(confirmedCredit.body.status).toBe("succeeded");
    const paid = await json(await app.request("/api/v1/appointments/NEXT4ALEX01/payments", { method: "POST", headers: auth, body: JSON.stringify({ paymentIntentId: creditIntent.body.id }) }));
    expect(paid.body.feeCents).toBe(93);
    expect(paid.body.paymentMethodId).toBe(credit.body.paymentMethod.id);
    expect(paid.body.totalCents).toBe(creditPreview.body.totalCents);
    expect(paid.body.tender).toContain("4242");
    const again = await json(await app.request("/api/v1/appointments/NEXT4ALEX01/payment-intents", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId: credit.body.paymentMethod.id, tipCents: 500 }) }));
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe("This visit is already paid.");
    const stranger = await app.request("/api/v1/appointments/NEXT4ALEX01/payment-intents", { method: "POST", headers: { authorization: "Bearer cust.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2", "content-type": "application/json" }, body: JSON.stringify({ paymentMethodId: credit.body.paymentMethod.id, tipCents: 500 }) });
    expect(stranger.status).toBe(404);
  });

  it("quotes the server fee label and sales tax, then pays the shown total", async () => {
    const previousFlag = process.env.FEATURE_WALLET_FEE;
    process.env.FEATURE_WALLET_FEE = "TRUE";
    const app = createApp();
    const auth = { authorization: "Bearer cust.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "content-type": "application/json" };
    const list = await json(await app.request("/api/v1/me/tickets", { headers: auth }));
    const ticketId = list.body.tickets[0].id as string;
    const credit = await json(await app.request("/api/v1/me/payment-methods/setup", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId: "pm_card_visa" }) }));
    const debit = await json(await app.request("/api/v1/me/payment-methods/setup", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId: "pm_card_visa_debit" }) }));
    const wallet = await json(await app.request("/api/v1/me/payment-methods/setup", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId: "pm_card_applepay_visa" }) }));
    const creditQuote = await json(await app.request(`/api/v1/me/tickets/${ticketId}/quote`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: credit.body.paymentMethod.id }) }));
    expect(creditQuote.body.quote.salesTaxCents).toBe(203);
    expect(creditQuote.body.quote.feeCents).toBe(93);
    expect(creditQuote.body.quote.feeLabel).toBe("Credit card fee (3%)");
    expect(creditQuote.body.quote.totalCents).toBe(3696);
    const debitQuote = await json(await app.request(`/api/v1/me/tickets/${ticketId}/quote`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: debit.body.paymentMethod.id }) }));
    expect(debitQuote.body.quote.salesTaxCents).toBe(203);
    expect(debitQuote.body.quote.feeCents).toBe(0);
    expect(debitQuote.body.quote.feeLabel).toBeNull();
    expect(debitQuote.body.quote.totalCents).toBe(3603);
    const walletQuote = await json(await app.request(`/api/v1/me/tickets/${ticketId}/quote`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: wallet.body.paymentMethod.id }) }));
    expect(walletQuote.body.quote.feeCents).toBe(0);
    expect(walletQuote.body.quote.feeLabel).toBeNull();
    const wrongTotal = await json(await app.request(`/api/v1/me/tickets/${ticketId}/pay`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: credit.body.paymentMethod.id, expectedTotalCents: debitQuote.body.quote.totalCents }) }));
    expect(wrongTotal.status).toBe(409);
    expect(wrongTotal.body.error.message).toBe("Totals changed — please review the ticket again");
    expect(wrongTotal.body.error.details.totalCents).toBe(3696);
    const stillOpen = await json(await app.request(`/api/v1/me/tickets/${ticketId}`, { headers: auth }));
    expect(stillOpen.body.ticket.status).toBe("open");
    const paid = await json(await app.request(`/api/v1/me/tickets/${ticketId}/pay`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: credit.body.paymentMethod.id, expectedTotalCents: 3696 }) }));
    expect(paid.body.status).toBe("paid");
    expect(paid.body.receipt.feeCents).toBe(93);
    expect(paid.body.receipt.tender).toContain("4242");
    expect(paid.body.receipt.tipCents).toBe(500);
    const second = await json(await app.request(`/api/v1/me/tickets/${ticketId}/pay`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: credit.body.paymentMethod.id, expectedTotalCents: 3696 }) }));
    expect(second.status).toBe(409);
    expect(second.body.error.message).toBe("This ticket is paid. Thank you!");
    const other = await app.request(`/api/v1/me/tickets/${ticketId}`, { headers: { authorization: "Bearer cust.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2" } });
    expect(other.status).toBe(404);
    if (previousFlag === undefined) delete process.env.FEATURE_WALLET_FEE;
    else process.env.FEATURE_WALLET_FEE = previousFlag;
  });

  it("returns requires_action for a 3DS card and records the same intent after the check", async () => {
    const app = createApp();
    const auth = { authorization: "Bearer cust.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "content-type": "application/json" };
    const list = await json(await app.request("/api/v1/me/tickets", { headers: auth }));
    const ticketId = list.body.tickets[0].id as string;
    const card = await json(await app.request("/api/v1/me/payment-methods/setup", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId: "pm_card_threeDSecure2Required" }) }));
    const quote = await json(await app.request(`/api/v1/me/tickets/${ticketId}/quote`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: card.body.paymentMethod.id }) }));
    const action = await json(await app.request(`/api/v1/me/tickets/${ticketId}/pay`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: card.body.paymentMethod.id, expectedTotalCents: quote.body.quote.totalCents }) }));
    expect(action.status).toBe(200);
    expect(action.body.status).toBe("requires_action");
    expect(action.body.clientSecret).toContain("_secret_");
    expect(action.body.receipt).toBeUndefined();
    const confirm = await app.request(`/api/v1/me/tickets/${ticketId}/confirm`, { method: "POST", headers: auth, body: "{}" });
    expect(confirm.status).toBe(404);
    const paid = await json(await app.request(`/api/v1/me/tickets/${ticketId}/pay`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", paymentIntentId: action.body.paymentIntentId }) }));
    expect(paid.body.status).toBe("paid");
    expect(paid.body.receipt.paymentMethodId).toBe(card.body.paymentMethod.id);
  });

  it("charges a wallet credit only when FEATURE_WALLET_FEE is exactly true", async () => {
    const previousFlag = process.env.FEATURE_WALLET_FEE;
    const app = createApp();
    const auth = { authorization: "Bearer cust.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "content-type": "application/json" };
    const list = await json(await app.request("/api/v1/me/tickets", { headers: auth }));
    const ticketId = list.body.tickets[0].id as string;
    const wallet = await json(await app.request("/api/v1/me/payment-methods/setup", { method: "POST", headers: auth, body: JSON.stringify({ paymentMethodId: "pm_card_applepay_visa" }) }));
    const quote = (flag: string | undefined) => {
      if (flag === undefined) delete process.env.FEATURE_WALLET_FEE;
      else process.env.FEATURE_WALLET_FEE = flag;
      return app.request(`/api/v1/me/tickets/${ticketId}/quote`, { method: "POST", headers: auth, body: JSON.stringify({ tipChoice: "custom", tipCents: 500, paymentMethodId: wallet.body.paymentMethod.id }) });
    };
    const off = await json(await quote("yes"));
    expect(off.body.quote.feeCents).toBe(0);
    expect(off.body.quote.feeLabel).toBeNull();
    const on = await json(await quote("true"));
    expect(on.body.quote.feeCents).toBe(93);
    expect(on.body.quote.feeLabel).toBe("Credit card fee (3%)");
    if (previousFlag === undefined) delete process.env.FEATURE_WALLET_FEE;
    else process.env.FEATURE_WALLET_FEE = previousFlag;
  });
});

describe("staff pay, clock, and earnings", () => {
  it("walks every payout state and keeps instant fees off the tip", async () => {
    for (const state of ["not_started", "in_progress", "pending_verification", "requirements_due", "restricted", "active", "rejected"] as const) {
      expect(derivePayoutState(flagsForState(state))).toBe(state);
    }
    const app = createApp();
    const session = await staffSession(app, "+13195550444", "101010");
    const auth = { authorization: `Bearer ${session.token}`, "content-type": "application/json", "x-step-up": session.stepUp };
    expect((await app.request("/api/staff/v1/me/payout-account", { headers: { authorization: `Bearer ${session.token}` } })).status).toBe(403);
    expect((await app.request("/api/staff/v1/me/payout-account/session", { method: "POST", headers: { authorization: `Bearer ${session.token}` } })).status).toBe(403);
    expect((await json(await app.request("/api/staff/v1/me/payout-account", { headers: auth }))).body.account.state).toBe("not_started");
    const moved = await json(await app.request("/api/staff/v1/me/payout-account/session/complete", { method: "POST", headers: auth, body: JSON.stringify({ state: "active" }) }));
    expect(moved.body.state).toBe("active");
    const quote = await json(await app.request("/api/staff/v1/me/instant-payouts/quote", { method: "POST", headers: auth, body: JSON.stringify({ amountCents: 1000 }) }));
    expect(quote.body.deductedFromTipsCents).toBe(0);
    expect(quote.body.feeCents).toBeGreaterThan(0);
    expect(quote.body.amountCents).toBe(1000);
  });

  it("clocks in with a rotating code and requires a cash-tip attestation", async () => {
    const app = createApp();
    const { token } = await staffSession(app);
    const manager = await staffSession(app, "+15635550333", "111222");
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const managerAuth = { authorization: `Bearer ${manager.token}`, "content-type": "application/json" };
    const barber = await app.request("/api/staff/v1/kiosk/qr?shopId=coralville", { headers: auth });
    expect(barber.status).toBe(403);
    const missing = await app.request("/api/staff/v1/kiosk/qr?shopId=coralville");
    expect(missing.status).toBe(401);
    const unsigned = await app.request("/api/staff/v1/kiosk/qr?shopId=coralville", { headers: { authorization: `Bearer kiosk.${SHOP_CORALVILLE}` } });
    expect(unsigned.status).toBe(401);
    const pending = await json(await app.request("/api/staff/v1/kiosk/pair", { method: "POST", headers: managerAuth, body: JSON.stringify({ shopId: SHOP_CORALVILLE }) }));
    expect(pending.status).toBe(201);
    expect(pending.body.status).toBe("pending");
    expect(pending.body.credential).toBeUndefined();
    const paired = await json(await app.request(`/api/staff/v1/kiosk/pair/${pending.body.requestId}/approve`, { method: "POST", headers: managerAuth }));
    expect(paired.status).toBe(201);
    const device = { authorization: `Bearer ${paired.body.credential}` };
    const code = await json(await app.request("/api/staff/v1/kiosk/qr?shopId=coralville", { headers: device }));
    expect(code.status).toBe(200);
    expect(code.body.rotatesSeconds).toBe(15);
    expect(String(code.body.token).split(".")).toHaveLength(5);
    const otherShop = await app.request("/api/staff/v1/kiosk/qr?shopId=moline", { headers: device });
    expect(otherShop.status).toBe(404);
    const blocked = await app.request("/api/staff/v1/kiosk/pair", { method: "POST", headers: managerAuth, body: JSON.stringify({ shopId: SHOP_KIMBERLY }) });
    expect(blocked.status).toBe(409);
    const bio = await json(await app.request("/api/staff/v1/clock/in", { method: "POST", headers: auth, body: JSON.stringify({ token: code.body.token, biometric: true }) }));
    expect(bio.status).toBe(400);
    const inn = await json(await app.request("/api/staff/v1/clock/in", { method: "POST", headers: auth, body: JSON.stringify({ token: code.body.token }) }));
    expect(inn.status).toBe(200);
    const reuse = await json(await app.request("/api/staff/v1/clock/out", { method: "POST", headers: auth, body: JSON.stringify({ token: code.body.token, cashTipCents: 0 }) }));
    expect(reuse.status).toBe(400);
    const outCode = await json(await app.request("/api/staff/v1/kiosk/qr?shopId=coralville", { headers: device }));
    const noAttest = await json(await app.request("/api/staff/v1/clock/out", { method: "POST", headers: auth, body: JSON.stringify({ token: outCode.body.token, cashTipCents: 1200 }) }));
    expect(noAttest.status).toBe(422);
    const fresh = await json(await app.request("/api/staff/v1/kiosk/qr?shopId=coralville", { headers: device }));
    const out = await json(await app.request("/api/staff/v1/clock/out", { method: "POST", headers: auth, body: JSON.stringify({ token: fresh.body.token, cashTipCents: 1200, attestation: true }) }));
    expect(out.body.punch.cashTipCents).toBe(1200);
    expect(out.body.punch.attestation).toBe(true);
    const remotePin = await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: auth, body: JSON.stringify({ staffId: STAFF_MAKENNA, pin: "135790", direction: "in" }) });
    expect(remotePin.status).toBe(403);
    const roster = await json(await app.request("/api/staff/v1/kiosk/roster", { headers: device }));
    expect(roster.body.staff.map((row: { firstName: string }) => row.firstName)).toContain("Makenna");
    expect(JSON.stringify(roster.body)).not.toMatch(/135790|111222|pin/);
    const onKiosk = await json(await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: { authorization: `Bearer ${paired.body.credential}`, "content-type": "application/json" }, body: JSON.stringify({ staffId: STAFF_MAKENNA, pin: "135790", direction: "in" }) }));
    expect(onKiosk.status).toBe(200);
    expect(onKiosk.body.punch.staffId).toBe(STAFF_MAKENNA);
    expect(onKiosk.body.punch.shopId).toBe(SHOP_CORALVILLE);
  });

  it("serves gross earnings only to the signed-in barber", async () => {
    const app = createApp();
    const makenna = await staffSession(app);
    const headers = { authorization: `Bearer ${makenna.token}`, "x-step-up": makenna.stepUp };
    const lockedOut = await app.request("/api/staff/v1/me/earnings?period=current", { headers: { authorization: `Bearer ${makenna.token}` } });
    expect(lockedOut.status).toBe(403);
    const other = await app.request("/api/staff/v1/me/earnings?period=current&staffId=" + STAFF_CASEY, { headers });
    expect(other.status).toBe(400);
    const current = await json(await app.request("/api/staff/v1/me/earnings?period=current", { headers }));
    expect(current.body.grossLabel).toBe(GROSS_LABEL);
    expect(current.body.from).toBe("2026-10-18");
    expect(current.body.periods.map((p: { payrollStatus: string }) => p.payrollStatus)).toContain("not_yet_processed");
    expect(JSON.stringify(current.body).toLowerCase()).not.toContain("isolved");
    expect(current.body.netPayCents).toBeUndefined();

    const week = await json(await app.request("/api/staff/v1/me/earnings?from=2026-10-11&to=2026-10-17", { headers }));
    expect(week.body.workweeks.find((w: { weekStart: string }) => w.weekStart === "2026-10-18")).toBeUndefined();
    const trainingWeek = week.body.workweeks.find((w: { weekStart: string }) => w.weekStart === "2026-10-11");
    expect(trainingWeek.otHours).toBe(2);
    expect(trainingWeek.trainingHours).toBe(4);
    expect(trainingWeek.productionHours).toBe(38);
    expect(week.body.trainingPayCents).toBe(4800);
    expect(week.body.greaterOfCents).toBe(36 * 1500);
    expect(week.body.otEstimatedCents).toBe(2 * 1.5 * 1500);
    expect(week.body.periods).toHaveLength(1);

    const clipped = await json(await app.request("/api/staff/v1/me/earnings?from=2026-10-16&to=2026-10-20", { headers }));
    expect(clipped.body.workweeks.filter((w: { partial: boolean }) => w.partial).every((w: { otLabel: string }) => w.otLabel === PARTIAL_WEEK_OT_LABEL)).toBe(true);

    const tickets = await json(await app.request("/api/staff/v1/me/earnings/tickets?from=2026-10-19&to=2026-10-25", { headers }));
    const transfers = new Set(tickets.body.tickets.map((t: { transfer: { status: string } | null }) => t.transfer?.status).filter(Boolean));
    const payoutStatuses = new Set(tickets.body.tickets.map((t: { payout: { status: string } | null }) => t.payout?.status).filter(Boolean));
    expect([...transfers].sort()).toEqual(Object.keys(TRANSFER_STATUS_LABEL).sort());
    expect([...payoutStatuses].sort()).toEqual(Object.keys(PAYOUT_STATUS_LABEL).sort());
    expect(JSON.stringify(tickets.body)).not.toMatch(/phone|email|notes/);
    expect(tickets.body.tickets.every((t: { clientFirstName: string }) => t.clientFirstName && !t.clientFirstName.includes(" "))).toBe(true);

    const days = await json(await app.request("/api/staff/v1/me/earnings/days?from=2026-10-19&to=2026-10-25", { headers }));
    expect(days.body.days.reduce((n: number, d: { cardTipsCents: number }) => n + d.cardTipsCents, 0)).toBe(current.body.cardTipsCents);

    const casey = await staffSession(app, "+15635550333", "111222");
    const caseyBody = await json(await app.request("/api/staff/v1/me/earnings?from=2026-10-19&to=2026-10-25", { headers: { authorization: `Bearer ${casey.token}`, "x-step-up": casey.stepUp } }));
    expect(caseyBody.body.shops).toHaveLength(2);
    expect(JSON.stringify(caseyBody.body)).not.toContain("sale_pending");
    expect(JSON.stringify(tickets.body)).not.toContain("sale_casey");
    expect(casey.token).not.toContain(STAFF_MAKENNA);

    const report = await app.request("/api/staff/v1/me/earnings/report?from=2026-09-20&to=2026-10-03&format=csv", { headers });
    const csv = await report.text();
    expect(csv.startsWith(GROSS_LABEL)).toBe(true);
    expect(csv.toLowerCase()).not.toContain("isolved");
    expect(csv.toLowerCase()).not.toContain("net pay");
  });
});

describe("kiosk PIN and manager pairing", () => {
  async function approved(app: ReturnType<typeof createApp>, shopId = SHOP_CORALVILLE) {
    const manager = await staffSession(app, "+15635550333", "111222");
    const headers = { authorization: `Bearer ${manager.token}`, "content-type": "application/json" };
    const pending = await json(await app.request("/api/staff/v1/kiosk/pair", { method: "POST", headers, body: JSON.stringify({ shopId }) }));
    const row = await json(await app.request(`/api/staff/v1/kiosk/pair/${pending.body.requestId}/approve`, { method: "POST", headers }));
    return { manager, headers, pending, row, device: { authorization: `Bearer ${row.body.credential}`, "content-type": "application/json" } };
  }

  it("a barber can't pair their own phone as a kiosk", async () => {
    const app = createApp();
    const barber = await staffSession(app);
    const auth = { authorization: `Bearer ${barber.token}`, "content-type": "application/json" };
    const denied = await json(await app.request("/api/staff/v1/kiosk/pair", { method: "POST", headers: auth, body: JSON.stringify({ shopId: SHOP_CORALVILLE }) }));
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toBe("A manager has to approve this kiosk.");
    expect(denied.body.credential).toBeUndefined();
    const { headers, pending, row } = await approved(app);
    const approve = await app.request(`/api/staff/v1/kiosk/pair/${pending.body.requestId}/approve`, { method: "POST", headers: auth });
    expect(approve.status).toBe(403);
    const revoke = await app.request(`/api/staff/v1/kiosk/${row.body.kioskId}/revoke`, { method: "POST", headers: auth });
    expect(revoke.status).toBe(403);
    const managerRevoke = await json(await app.request(`/api/staff/v1/kiosk/${row.body.kioskId}/revoke`, { method: "POST", headers }));
    expect(managerRevoke.body.revoked).toBe(true);
  });

  it("refuses to issue or accept kiosk codes when KIOSK_CODE_SECRET is missing", async () => {
    const previous = process.env.KIOSK_CODE_SECRET;
    delete process.env.KIOSK_CODE_SECRET;
    try {
      const app = createApp();
      const { device, headers } = await approved(app);
      const qr = await json(await app.request("/api/staff/v1/kiosk/qr?shopId=coralville", { headers: device }));
      expect(qr.status).toBe(503);
      expect(qr.body.error.message).toBe("Kiosk codes are not configured.");
      const clock = await json(await app.request("/api/staff/v1/clock/in", { method: "POST", headers, body: JSON.stringify({ token: "shop.kiosk.1.nonce.deadbeef" }) }));
      expect(clock.status).toBe(503);
    } finally {
      if (previous === undefined) delete process.env.KIOSK_CODE_SECRET;
      else process.env.KIOSK_CODE_SECRET = previous;
    }
  });

  it("locks a staff PIN after five failures until a manager unlocks it", async () => {
    let clock = Date.parse("2026-10-23T15:00:00.000Z");
    const app = createApp(createWorld(), { now: () => new Date(clock) });
    const first = await approved(app);
    const second = await approved(app);
    const guess = (device: { authorization: string; "content-type": string }, staffId: string) =>
      app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ staffId, pin: "000000", direction: "in" }) });
    expect((await guess(first.device, STAFF_MAKENNA)).status).toBe(401);
    expect((await guess(second.device, STAFF_MAKENNA)).status).toBe(429);
    const otherPerson = await json(await guess(second.device, STAFF_CASEY));
    expect(otherPerson.status).toBe(401);
    expect(otherPerson.body.error.message).toBe("That PIN doesn't match this person.");
    for (const wait of [1000, 2000, 4000, 8000]) {
      clock += wait;
      expect((await guess(first.device, STAFF_MAKENNA)).status).toBe(401);
    }
    clock += 60 * 60 * 1000;
    const lockedHere = await json(await guess(first.device, STAFF_MAKENNA));
    const lockedThere = await json(await guess(second.device, STAFF_MAKENNA));
    expect(lockedHere.status).toBe(423);
    expect(lockedThere.status).toBe(423);
    expect(lockedHere.body.error.message).toBe("Too many tries. A manager has to unlock this PIN.");
    const stillOpen = await json(await guess(first.device, STAFF_CASEY));
    expect(stillOpen.status).toBe(401);
    const barber = await staffSession(app);
    const unlockDenied = await app.request("/api/staff/v1/kiosk/pin/unlock", { method: "POST", headers: { authorization: `Bearer ${barber.token}`, "content-type": "application/json" }, body: JSON.stringify({ staffId: STAFF_MAKENNA, kioskId: first.row.body.kioskId }) });
    expect(unlockDenied.status).toBe(403);
    expect((await guess(first.device, STAFF_MAKENNA)).status).toBe(423);
    const unlocked = await json(await app.request("/api/staff/v1/kiosk/pin/unlock", { method: "POST", headers: first.headers, body: JSON.stringify({ staffId: STAFF_MAKENNA, kioskId: first.row.body.kioskId }) }));
    expect(unlocked.body.unlocked).toBe(true);
    expect((await guess(second.device, STAFF_MAKENNA)).status).toBe(401);
  });

  it("cools off the kiosk after a burst without locking everyone out", async () => {
    let clock = Date.parse("2026-10-23T15:00:00.000Z");
    const app = createApp(createWorld(), { now: () => new Date(clock) });
    const { device } = await approved(app);
    const guess = (staffId: string) =>
      app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ staffId, pin: "000000", direction: "in" }) });
    expect((await guess(STAFF_MAKENNA)).status).toBe(401);
    for (const wait of [1000, 2000, 4000, 8000]) {
      clock += wait;
      expect((await guess(STAFF_MAKENNA)).status).toBe(401);
    }
    const cooled = await json(await guess(STAFF_CASEY));
    expect(cooled.status).toBe(429);
    expect(cooled.body.error.message).toBe("Too many tries on this kiosk. Wait and try again.");
    expect(cooled.body.error.details.retryAfterMs).toBe(45_000);
    clock += 44_999;
    const still = await json(await guess(STAFF_CASEY));
    expect(still.status).toBe(429);
    expect(still.body.error.details.retryAfterMs).toBe(1);
    clock += 1;
    const open = await json(await guess(STAFF_CASEY));
    expect(open.status).toBe(401);
    expect(open.body.error.message).toBe("That PIN doesn't match this person.");
    const lockedPerson = await json(await guess(STAFF_MAKENNA));
    expect(lockedPerson.status).toBe(423);
    expect(lockedPerson.body.error.message).toBe("Too many tries. A manager has to unlock this PIN.");
  });

  it("writes an audit entry when a manager approves or revokes a kiosk, including self-approval", async () => {
    const app = createApp();
    const casey = await staffSession(app, "+15635550333", "111222");
    const headers = { authorization: `Bearer ${casey.token}`, "content-type": "application/json" };
    const pending = await json(await app.request("/api/staff/v1/kiosk/pair", { method: "POST", headers, body: JSON.stringify({ shopId: SHOP_CORALVILLE }) }));
    const approvedRow = await json(await app.request(`/api/staff/v1/kiosk/pair/${pending.body.requestId}/approve`, { method: "POST", headers }));
    const log = await json(await app.request("/api/staff/v1/audit", { headers }));
    expect(log.status).toBe(200);
    const entry = log.body.entries.find((row: { entityId: string; action: string }) => row.action === "kiosk.approve" && row.entityId === approvedRow.body.kioskId);
    expect(entry).toMatchObject({
      action: "kiosk.approve",
      entity: "kiosk",
      actorStaffId: STAFF_CASEY,
      actorLabel: "Casey",
      shopId: SHOP_CORALVILLE,
      details: { selfApproval: true, requestId: pending.body.requestId },
    });
    const barber = await staffSession(app);
    const denied = await app.request("/api/staff/v1/audit", { headers: { authorization: `Bearer ${barber.token}` } });
    expect(denied.status).toBe(403);
    const revoked = await json(await app.request(`/api/staff/v1/kiosk/${approvedRow.body.kioskId}/revoke`, { method: "POST", headers }));
    expect(revoked.body.revoked).toBe(true);
    const after = await json(await app.request("/api/staff/v1/audit", { headers }));
    const revokeEntry = after.body.entries.find((row: { entityId: string; action: string }) => row.action === "kiosk.revoke" && row.entityId === approvedRow.body.kioskId);
    expect(revokeEntry).toMatchObject({
      action: "kiosk.revoke",
      entity: "kiosk",
      actorStaffId: STAFF_CASEY,
      details: { selfApproval: true },
    });
  });

  it("a wrong PIN for the selected person does not clock anyone else in", async () => {
    let clock = Date.parse("2026-10-23T15:00:00.000Z");
    const app = createApp(createWorld(), { now: () => new Date(clock) });
    const { device } = await approved(app);
    const wrong = await json(await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ staffId: STAFF_MAKENNA, pin: "111222", direction: "in" }) }));
    expect(wrong.status).toBe(401);
    const missing = await json(await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ pin: "135790", direction: "in" }) }));
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toBe("Pick your name on the kiosk.");
    clock += 1000;
    const makennaOut = await json(await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ staffId: STAFF_MAKENNA, pin: "135790", direction: "out" }) }));
    expect(makennaOut.status).toBe(409);
    const caseyOut = await json(await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ staffId: STAFF_CASEY, pin: "111222", direction: "out" }) }));
    expect(caseyOut.status).toBe(409);
  });

  it("duplicate PINs across staff do not collide", async () => {
    const casey = STAFF_LOGIN["+15635550333"];
    const original = casey.pin;
    casey.pin = STAFF_LOGIN["+13195550111"].pin;
    try {
      const app = createApp();
      const { device } = await approved(app);
      const makenna = await json(await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ staffId: STAFF_MAKENNA, pin: "135790", direction: "in" }) }));
      const caseyIn = await json(await app.request("/api/staff/v1/kiosk/pin", { method: "POST", headers: device, body: JSON.stringify({ staffId: STAFF_CASEY, pin: "135790", direction: "in" }) }));
      expect(makenna.status).toBe(200);
      expect(caseyIn.status).toBe(200);
      expect(makenna.body.punch.staffId).toBe(STAFF_MAKENNA);
      expect(caseyIn.body.punch.staffId).toBe(STAFF_CASEY);
    } finally {
      casey.pin = original;
    }
  });
});
