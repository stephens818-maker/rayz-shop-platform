import { describe, expect, it } from "vitest";
import { afterSheet, buildProfileFromConstants, callsServerConfirm, cardQuoteLabel, CARD_NEEDS_AUTH, chargeMatchesShown, confirmAllowed, flowButtonLabel, labelContainsCardNumber, nativeChargePlan, nextChargeStep, NOTHING_CHARGED, PAYMENT_PENDING, payResultMessage, productionBuildProfile, savedCardConfirmParams, settleRecordedPayment, sheetCardSwitched, skipNativeSheet, walletSheetParams } from "./flow-controller";

describe("PaymentSheet flow button", () => {
  it("uses the server fee label and never a card number or a client default", () => {
    const label = flowButtonLabel({ feeCents: 93, totalCents: 3696, funding: "credit", feeLabel: "Credit card fee (3%)" });
    expect(label).toBe("Pay $36.96 (includes $0.93 Credit card fee (3%))");
    expect(flowButtonLabel({ feeCents: 93, totalCents: 3696, funding: "credit", feeLabel: null })).toBe("Pay $36.96");
    expect(flowButtonLabel({ feeCents: 0, totalCents: 3603, funding: "debit", feeLabel: null })).toBe("Pay $36.03");
    expect(labelContainsCardNumber(label)).toBe(false);
    expect(label).not.toMatch(/4242|5556|surcharge/);
  });

  it("confirms a saved card with the server and opens PaymentSheet only for a wallet", () => {
    const testKey = "pk_test_sandbox_rayz";
    expect(nativeChargePlan({ publishableKey: testKey, productionBuild: false, wallet: false })).toBe("card");
    expect(savedCardConfirmParams("pm_card_visa")).toEqual({
      paymentMethodType: "Card",
      paymentMethodData: { paymentMethodId: "pm_card_visa" },
    });
    expect(callsServerConfirm("pi_test_abc")).toBe(false);
    expect(callsServerConfirm("pi_3MqXXXX_secret_YYY")).toBe(false);
    const sheet = walletSheetParams({ feeCents: 93, totalCents: 3696, funding: "credit", feeLabel: "Credit card fee (3%)" }, false);
    expect(sheet.customFlow).toBe(true);
    expect(sheet.applePay).toEqual({ merchantCountryCode: "US" });
    expect(sheet.googlePay.currencyCode).toBe("USD");
    expect("customerId" in sheet).toBe(false);
    expect("customerEphemeralKeySecret" in sheet).toBe(false);
    expect("paymentMethodId" in sheet).toBe(false);
    expect(nativeChargePlan({ publishableKey: testKey, productionBuild: false, wallet: true })).toBe("sheet");
    expect(skipNativeSheet("seti_test_abc")).toBe(true);
    expect(skipNativeSheet("seti_test_abc_secret_xyz")).toBe(false);
  });

  it("reads the build profile from Constants and refuses pk_live outside production", () => {
    const testKey = "pk_test_sandbox_rayz";
    const liveKey = "pk_live_sandbox_rayz";
    expect(buildProfileFromConstants({ expoConfig: { extra: { buildProfile: "production" } } })).toBe("production");
    expect(buildProfileFromConstants({ expoConfig: { extra: { buildProfile: "preview" } } })).toBe("preview");
    expect(buildProfileFromConstants({ expoConfig: { extra: {} } })).toBe(null);
    expect(buildProfileFromConstants(null)).toBe(null);
    expect(productionBuildProfile("production")).toBe(true);
    expect(productionBuildProfile("PRODUCTION")).toBe(false);
    expect(productionBuildProfile("")).toBe(false);
    expect(productionBuildProfile(undefined)).toBe(false);
    for (const profile of ["development", "preview", "simulator", "test", "PRODUCTION", ""]) {
      expect(nativeChargePlan({ publishableKey: liveKey, productionBuild: productionBuildProfile(profile), wallet: false })).toBe("refuse");
    }
    expect(nativeChargePlan({ publishableKey: liveKey, productionBuild: true, wallet: false })).toBe("card");
    expect(nativeChargePlan({ publishableKey: liveKey, productionBuild: true, wallet: true })).toBe("sheet");
    expect(nativeChargePlan({ publishableKey: testKey, productionBuild: false, wallet: false })).toBe("card");
    expect(nextChargeStep({ plan: "card", confirm: true, sheetSwitched: false })).toBe("charge");
    expect(nextChargeStep({ plan: "sheet", confirm: true, sheetSwitched: false })).toBe("charge");
    expect(nextChargeStep({ plan: "refuse", confirm: true, sheetSwitched: false })).toBe("nothing");
  });

  it("charges the card and the amount the picker showed", () => {
    expect(cardQuoteLabel({ brand: "visa", last4: "4242" }, 3696)).toBe("visa ••4242 · $36.96");
    expect(cardQuoteLabel({ brand: "visa", last4: "5556" }, 3603)).toBe("visa ••5556 · $36.03");
    const shown = { paymentMethodId: "pm_card_visa_debit", totalCents: 3603 };
    expect(chargeMatchesShown(shown, { paymentMethodId: "pm_card_visa_debit", totalCents: 3603 })).toBe(true);
    expect(chargeMatchesShown(shown, { paymentMethodId: "pm_card_visa", totalCents: 3696 })).toBe(false);
    expect(chargeMatchesShown(shown, { paymentMethodId: "pm_card_visa_debit", totalCents: 3696 })).toBe(false);
  });

  it("blocks confirm until the repriced total for the selected card is shown", () => {
    expect(confirmAllowed({
      selectedPaymentMethodId: "pm_card_visa_debit",
      previewPaymentMethodId: "pm_card_visa",
      previewTotalCents: 3696,
      displayedTotalCents: 3696,
    })).toEqual({ confirm: false, reprice: true });
    expect(confirmAllowed({
      selectedPaymentMethodId: "pm_card_visa_debit",
      previewPaymentMethodId: null,
      previewTotalCents: null,
      displayedTotalCents: null,
    })).toEqual({ confirm: false, reprice: true });
    expect(confirmAllowed({
      selectedPaymentMethodId: "pm_card_visa_debit",
      previewPaymentMethodId: "pm_card_visa_debit",
      previewTotalCents: 3603,
      displayedTotalCents: 3696,
    })).toEqual({ confirm: false, reprice: false });
    expect(confirmAllowed({
      selectedPaymentMethodId: "pm_card_visa_debit",
      previewPaymentMethodId: "pm_card_visa_debit",
      previewTotalCents: 3603,
      displayedTotalCents: 3603,
    })).toEqual({ confirm: true, reprice: false });
    expect(sheetCardSwitched("Visa ••4242", "Visa ••5556")).toBe(true);
    expect(sheetCardSwitched("Visa ••4242", "visa ••4242")).toBe(false);
    expect(sheetCardSwitched("Visa ••4242", null)).toBe(false);
    expect(nextChargeStep({ plan: "sheet", confirm: false, sheetSwitched: false })).toBe("reprice");
  });

  it("does not charge when PaymentSheet is canceled or returns an error", () => {
    const cancel = afterSheet({ init: {}, present: { error: { code: "Canceled", message: "The payment has been canceled" } } });
    expect(cancel.charge).toBe(false);
    expect(cancel.message).toBe(NOTHING_CHARGED);
    const failed = afterSheet({ init: { error: { code: "Failed", message: "Unable to initialize" } } });
    expect(failed.charge).toBe(false);
    expect(failed.message).toBe("Nothing was charged.");
    const confirmError = afterSheet({ init: {}, present: {}, confirm: { error: { code: "Failed", message: "card_declined" } } });
    expect(confirmError.charge).toBe(false);
    expect(confirmError.message).toBe(NOTHING_CHARGED);
    expect(afterSheet({ init: {}, present: {}, confirm: {} })).toEqual({ charge: true, message: null });
  });

  it("shows a new total when the card changes, then pays that amount", async () => {
    const events: string[] = [];
    const result = await settleRecordedPayment({
      shownTotalCents: 3696,
      pay: async (total) => {
        events.push(`pay:${total}`);
        if (total === 3696) return { ok: false, httpStatus: 409, message: "Totals changed — please review the ticket again", details: { totalCents: 3603 } };
        return { ok: true, status: "paid", receipt: { totalCents: 3603, tender: "Visa ••5556", feeCents: 0 } };
      },
      finish: async () => { events.push("finish"); return { ok: true, status: "paid", receipt: { totalCents: 0, tender: "", feeCents: 0 } }; },
      onAmount: (cents) => events.push(`amount:${cents}`),
      handleNextAction: async () => { events.push("3ds"); return true; },
    });
    expect(events).toEqual(["pay:3696", "amount:3603", "pay:3603"]);
    expect(result.kind).toBe("paid");
    if (result.kind === "paid") expect(result.receipt.totalCents).toBe(3603);
  });

  it("leaves a processing payment pending and does not say nothing was charged", async () => {
    let next = 0;
    let action = 0;
    const result = await settleRecordedPayment({
      shownTotalCents: 3696,
      pay: async () => {
        next += 1;
        return { ok: false, httpStatus: 409, message: "The payment is still processing.", details: { status: "processing" } };
      },
      finish: async () => { next += 1; return { ok: false, httpStatus: 409, message: "no", details: null }; },
      onAmount: () => { next += 1; },
      handleNextAction: async () => { action += 1; return true; },
    });
    expect(next).toBe(1);
    expect(action).toBe(0);
    expect(result).toEqual({ kind: "pending", message: PAYMENT_PENDING });
    expect(result.kind === "pending" ? result.message : "").not.toBe(NOTHING_CHARGED);
    expect(payResultMessage({ recorded: true, stripeError: true, openStatus: "processing" })).toBe(null);
    expect(payResultMessage({ recorded: false, stripeError: true, openStatus: "processing" })).toBe(PAYMENT_PENDING);
    expect(payResultMessage({ recorded: false, stripeError: true, openStatus: "requires_action" })).toBe(null);
  });

  it("runs 3DS after requires_action and then records the payment", async () => {
    const events: string[] = [];
    const result = await settleRecordedPayment({
      shownTotalCents: 3696,
      pay: async () => {
        events.push("pay");
        return { ok: true, status: "requires_action", paymentIntentId: "pi_1", clientSecret: "pi_1_secret_sim" };
      },
      finish: async (id) => {
        events.push(`finish:${id}`);
        return { ok: true, status: "paid", receipt: { totalCents: 3696, tender: "Visa ••4242", feeCents: 93 } };
      },
      onAmount: () => events.push("amount"),
      handleNextAction: async () => { events.push("3ds"); return true; },
    });
    expect(events).toEqual(["pay", "3ds", "finish:pi_1"]);
    expect(result.kind).toBe("paid");
    const refused = await settleRecordedPayment({
      shownTotalCents: 3696,
      pay: async () => ({ ok: true, status: "requires_action", paymentIntentId: "pi_1", clientSecret: "pi_1_secret_sim" }),
      finish: async () => { events.push("finish-skipped"); return { ok: true, status: "paid", receipt: { totalCents: 1, tender: "", feeCents: 0 } }; },
      onAmount: () => undefined,
      handleNextAction: async () => false,
    });
    expect(refused).toEqual({ kind: "auth", message: CARD_NEEDS_AUTH });
    expect(events).not.toContain("finish-skipped");
    expect(CARD_NEEDS_AUTH).not.toBe(NOTHING_CHARGED);
  });
});