import type { MutableRefObject } from "react";
import { useEffect } from "react";
import { Button } from "@rayz/ui";
import { flowButtonLabel } from "./flow-controller";

export interface PayDevice {
  handleNextAction: (clientSecret: string) => Promise<boolean>;
}

/** Web never imports the Stripe native SDK. The server fee label is on this button before pay. */
export function PayConfirm({
  preview,
  disabled,
  onPress,
  bindRef,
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
}) {
  useEffect(() => {
    if (!bindRef) return;
    bindRef.current = { handleNextAction: async () => false };
  }, [bindRef]);
  return <Button label={preview ? flowButtonLabel(preview) : "Pay"} disabled={disabled} onPress={onPress} />;
}
