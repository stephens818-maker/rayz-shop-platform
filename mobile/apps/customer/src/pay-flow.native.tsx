import type { MutableRefObject } from "react";
import { useStripe } from "@stripe/stripe-react-native";
import Constants from "expo-constants";
import { Button } from "@rayz/ui";
import { buildProfileFromConstants, confirmAllowed, flowButtonLabel, nativeChargePlan, nextChargeStep, NOTHING_CHARGED, payResultMessage, productionBuildProfile } from "./flow-controller";
import type { PayDevice } from "./pay-flow";

/** A saved card is charged by the server. PaymentSheet is only an Apple Pay or Google Pay wallet. */
export function PayConfirm({
  preview,
  disabled,
  onPress,
  bindRef,
  onNothingCharged,
  onReprice,
  pricedPaymentMethodId,
  selectedPaymentMethodId,
  previewTotalCents,
  displayedTotalCents,
  publishableKey = process.env.EXPO_PUBLIC_STRIPE_PK ?? "pk_test_sandbox_rayz",
  productionBuild = productionBuildProfile(buildProfileFromConstants(Constants)),
}: {
  preview: { feeCents: number; totalCents: number; funding: string | null; wallet?: boolean; feeLabel?: string | null } | null;
  disabled: boolean;
  onPress: () => void;
  bindRef?: MutableRefObject<PayDevice>;
  setup?: { clientSecret: string } | null;
  onNothingCharged?: (message: string) => void;
  onReprice?: () => void;
  pricedPaymentMethodId?: string | null;
  selectedPaymentMethodId?: string | null;
  previewTotalCents?: number | null;
  displayedTotalCents?: number | null;
  cardLabel?: string | null;
  sheetOptionLabel?: string | null;
  publishableKey?: string;
  productionBuild?: boolean;
}) {
  const { handleNextAction } = useStripe();
  if (bindRef) {
    bindRef.current = {
      handleNextAction: async (secret) => {
        const result = await handleNextAction(secret);
        return !result.error;
      },
    };
  }
  const press = async () => {
    if (!preview) {
      onNothingCharged?.(NOTHING_CHARGED);
      return;
    }
    const plan = nativeChargePlan({ publishableKey, productionBuild, wallet: Boolean(preview.wallet) });
    const allowed = confirmAllowed({
      selectedPaymentMethodId: selectedPaymentMethodId ?? null,
      previewPaymentMethodId: pricedPaymentMethodId ?? null,
      previewTotalCents: previewTotalCents ?? null,
      displayedTotalCents: displayedTotalCents ?? null,
    });
    const before = nextChargeStep({ plan, confirm: allowed.confirm, sheetSwitched: false });
    if (before === "nothing") {
      onNothingCharged?.(payResultMessage({ recorded: false, stripeError: true }) ?? NOTHING_CHARGED);
      return;
    }
    if (before === "reprice") {
      onReprice?.();
      return;
    }
    // A priced card, including a saved wallet card, is charged by POST /pay. The sheet is not opened,
    // so a customer cannot type a different card. A wallet that is not already priced stops here.
    if (plan === "sheet" && !pricedPaymentMethodId?.startsWith("pm_")) {
      onNothingCharged?.(payResultMessage({ recorded: false, stripeError: true }) ?? NOTHING_CHARGED);
      return;
    }
    onPress();
  };
  return <Button label={preview ? flowButtonLabel(preview) : "Pay"} disabled={disabled} onPress={() => void press()} />;
}
