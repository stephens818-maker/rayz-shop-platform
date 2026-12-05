import { formatCents } from "@rayz/api";

/**
 * The pay button names the server's fee label when the quote has one.
 * A missing label is not replaced with a client default.
 */
export function flowButtonLabel(preview: { feeCents: number; totalCents: number; funding: string | null; feeLabel?: string | null }): string {
  const total = formatCents(preview.totalCents);
  if (preview.feeCents > 0 && preview.feeLabel) return `Pay ${total} (includes ${formatCents(preview.feeCents)} ${preview.feeLabel})`;
  return `Pay ${total}`;
}

export function labelContainsCardNumber(label: string): boolean {
  return /\d{12,}/.test(label.replace(/\s/g, ""));
}

export const NOTHING_CHARGED = "Nothing was charged.";
export const PAYMENT_PENDING = "Payment pending";
export const CARD_NEEDS_AUTH = "The card needs authentication before it can be recorded.";

/** Sandbox SetupIntents never collect a card number. A Stripe SetupIntent secret still opens the sheet. */
export function skipNativeSheet(clientSecret: string): boolean {
  return clientSecret.startsWith("seti_") && !clientSecret.includes("_secret_");
}

/**
 * A real PaymentIntent client secret is `pi_XXX_secret_YYY`.
 * The id is not parsed for test or live mode.
 */
export function realPaymentSecret(clientSecret: string): boolean {
  return /^pi_.+_secret_.+$/.test(clientSecret);
}

/** Mock sandbox secrets are `pi_test_` plus a hex nonce and do not contain `_secret_`. */
export function sandboxPaymentSecret(clientSecret: string): boolean {
  return clientSecret.startsWith("pi_test_") && !clientSecret.includes("_secret_");
}

export function publishableKeyMode(publishableKey: string): "test" | "live" | "unknown" {
  if (publishableKey.startsWith("pk_test_")) return "test";
  if (publishableKey.startsWith("pk_live_")) return "live";
  return "unknown";
}

export function productionBuildProfile(profile: string | null | undefined): boolean {
  return profile === "production";
}

/** Runtime profile from app.config extra. EAS_BUILD_PROFILE is not available in the app. */
export function buildProfileFromConstants(constants: { expoConfig?: { extra?: { buildProfile?: unknown } } | null } | null | undefined): string | null {
  const profile = constants?.expoConfig?.extra?.buildProfile;
  return typeof profile === "string" && profile.length > 0 ? profile : null;
}

export type ChargePlan = "card" | "sheet" | "sandbox" | "refuse";

/**
 * A saved card is charged by the server with that PaymentMethod. PaymentSheet is only the
 * Apple Pay / Google Pay path. A live publishable key is refused unless the build profile
 * is exactly "production".
 */
export function nativeChargePlan(input: { clientSecret?: string | null; publishableKey: string; productionBuild: boolean; wallet: boolean }): ChargePlan {
  const mode = publishableKeyMode(input.publishableKey);
  if (mode === "live" && !input.productionBuild) return "refuse";
  if (mode !== "test" && mode !== "live") return "refuse";
  if (input.wallet) return "sheet";
  return "card";
}

/** The merged customer API has no /confirm route. The server confirms the saved card. */
export function callsServerConfirm(_clientSecret?: string | null): boolean {
  return false;
}

/** Saved-card confirm, if the device ever confirms. The payment method is the one that was priced. */
export function savedCardConfirmParams(paymentMethodId: string): { paymentMethodType: "Card"; paymentMethodData: { paymentMethodId: string } } {
  return { paymentMethodType: "Card", paymentMethodData: { paymentMethodId } };
}

/**
 * Pay only when the quote on screen is for the selected card and that total.
 * A different card has to be quoted again first.
 */
export function confirmAllowed(input: {
  selectedPaymentMethodId: string | null;
  previewPaymentMethodId: string | null;
  previewTotalCents: number | null;
  displayedTotalCents: number | null;
}): { confirm: boolean; reprice: boolean } {
  if (!input.selectedPaymentMethodId || input.previewPaymentMethodId !== input.selectedPaymentMethodId) {
    return { confirm: false, reprice: true };
  }
  if (input.previewTotalCents == null || input.displayedTotalCents == null || input.displayedTotalCents !== input.previewTotalCents) {
    return { confirm: false, reprice: false };
  }
  return { confirm: true, reprice: false };
}

export function sheetCardSwitched(pricedLabel: string | null | undefined, optionLabel: string | null | undefined): boolean {
  if (!pricedLabel || !optionLabel) return false;
  const norm = (value: string) => value.replace(/\s/g, "").toLowerCase();
  return norm(pricedLabel) !== norm(optionLabel);
}

/** Refuse junk keys. Reprice before pay when the card or the total changed. */
export function nextChargeStep(input: { plan: ChargePlan; confirm: boolean; sheetSwitched: boolean }): "nothing" | "reprice" | "charge" {
  if (input.plan === "refuse") return "nothing";
  if (!input.confirm || input.sheetSwitched) return "reprice";
  return "charge";
}

/** Apple Pay and Google Pay. The customer key is omitted so the sheet cannot list saved cards. */
export function walletSheetParams(
  preview: { feeCents: number; totalCents: number; funding: string | null; feeLabel?: string | null },
  productionBuild: boolean,
) {
  return {
    merchantDisplayName: "Ray'z",
    customFlow: true as const,
    allowsDelayedPaymentMethods: false as const,
    primaryButtonLabel: flowButtonLabel(preview),
    applePay: { merchantCountryCode: "US" },
    googlePay: { merchantCountryCode: "US", currencyCode: "USD", testEnv: !productionBuild },
  };
}

/** A recorded charge is never described as if nothing was charged. */
export function payResultMessage(input: { recorded: boolean; stripeError: boolean; openStatus?: string | null }): string | null {
  if (input.recorded) return null;
  if (input.openStatus === "processing") return PAYMENT_PENDING;
  if (input.openStatus === "requires_action") return null;
  if (input.stripeError) return NOTHING_CHARGED;
  return null;
}

export function cardQuoteLabel(card: { brand: string; last4: string }, totalCents: number): string {
  return `${card.brand} ••${card.last4} · ${formatCents(totalCents)}`;
}

/** The charge is the card and the total the picker showed. */
export function chargeMatchesShown(
  shown: { paymentMethodId: string; totalCents: number },
  charged: { paymentMethodId: string; totalCents: number },
): boolean {
  return shown.paymentMethodId === charged.paymentMethodId && shown.totalCents === charged.totalCents;
}

export interface SheetStep {
  error?: { code?: string; message?: string } | null;
}

/** Charge only after init, present, and confirm all succeed. Cancel or any error does not charge. */
export function afterSheet(steps: { init?: SheetStep; present?: SheetStep; confirm?: SheetStep }): { charge: boolean; message: string | null } {
  if (!steps.init || steps.init.error || !steps.present || steps.present.error || !steps.confirm || steps.confirm.error) {
    return { charge: false, message: NOTHING_CHARGED };
  }
  return { charge: true, message: null };
}

export type TicketPayCall =
  | { ok: true; status: "paid"; receipt: { totalCents: number; tender: string; feeCents: number } }
  | { ok: true; status: "requires_action"; paymentIntentId: string; clientSecret: string }
  | { ok: false; httpStatus: number; message: string; details: { status?: string; totalCents?: number } | null };

export type TicketSettle =
  | { kind: "paid"; receipt: { totalCents: number; tender: string; feeCents: number } }
  | { kind: "pending"; message: string }
  | { kind: "auth"; message: string }
  | { kind: "nothing"; message: string }
  | { kind: "error"; message: string };

/**
 * Pay with the total on screen. A 409 whose total changed is shown, then paid at that new total.
 * requires_action runs the bank check and then finishes the same intent. processing is left pending.
 */
export async function settleRecordedPayment(input: {
  shownTotalCents: number;
  pay: (expectedTotalCents: number) => Promise<TicketPayCall>;
  finish: (paymentIntentId: string) => Promise<TicketPayCall>;
  onAmount: (totalCents: number) => void;
  handleNextAction: (clientSecret: string) => Promise<boolean>;
}): Promise<TicketSettle> {
  let result = await input.pay(input.shownTotalCents);
  if (!result.ok && result.httpStatus === 409 && result.details?.status === "processing") {
    return { kind: "pending", message: PAYMENT_PENDING };
  }
  if (!result.ok && result.httpStatus === 409 && typeof result.details?.totalCents === "number" && result.details.totalCents !== input.shownTotalCents) {
    const next = result.details.totalCents;
    input.onAmount(next);
    result = await input.pay(next);
  }
  if (!result.ok && result.httpStatus === 409 && result.details?.status === "requires_action") {
    return { kind: "auth", message: CARD_NEEDS_AUTH };
  }
  if (!result.ok) return { kind: "error", message: result.message };
  if (result.status === "paid") return { kind: "paid", receipt: result.receipt };
  const passed = await input.handleNextAction(result.clientSecret);
  if (!passed) return { kind: "auth", message: CARD_NEEDS_AUTH };
  const done = await input.finish(result.paymentIntentId);
  if (!done.ok) {
    if (done.httpStatus === 409 && done.details?.status === "processing") return { kind: "pending", message: PAYMENT_PENDING };
    return { kind: "error", message: done.message };
  }
  if (done.status === "requires_action") return { kind: "auth", message: CARD_NEEDS_AUTH };
  return { kind: "paid", receipt: done.receipt };
}
