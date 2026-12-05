import type { PaymentPreview } from "@rayz/api";

/** Presentation only. Amounts come from the payment preview, shown before Pay. */
export function payModel(preview: PaymentPreview) {
  return {
    paymentsEnabled: preview.paymentsEnabled,
    unavailableCopy: preview.unavailableCopy,
    lines: [
      { label: "Service", cents: preview.serviceCents },
      { label: "Tax", cents: preview.taxCents },
      { label: "Tip", cents: preview.tipCents },
      ...(preview.feeCents > 0 && preview.feeLabel ? [{ label: preview.feeLabel, cents: preview.feeCents }] : []),
    ],
    disclosure: preview.disclosure,
    showFee: preview.feeCents > 0,
    totalCents: preview.totalCents,
    tipTransferCopy: preview.tipTransfer.copy,
  };
}

/** Itemized rows include the server surcharge and the server total. */
export function payRows(preview: PaymentPreview) {
  const model = payModel(preview);
  return [...model.lines, { label: "Total", cents: preview.totalCents }];
}

/** Amounts and the fee name come from the ticket quote. A missing fee label is not filled in. */
export interface ServerQuoteBreakdown {
  serviceCents: number;
  productCents: number;
  salesTaxCents: number;
  tipCents: number;
  feeCents: number;
  feeLabel: string | null;
  totalCents: number;
}

export function rowsFromServerQuote(quote: ServerQuoteBreakdown): { label: string; cents: number }[] {
  const rows = [
    { label: "Service", cents: quote.serviceCents },
    ...(quote.productCents > 0 ? [{ label: "Product", cents: quote.productCents }] : []),
    { label: "Tax", cents: quote.salesTaxCents },
    { label: "Tip", cents: quote.tipCents },
    ...(quote.feeCents > 0 && quote.feeLabel ? [{ label: quote.feeLabel, cents: quote.feeCents }] : []),
    { label: "Total", cents: quote.totalCents },
  ];
  return rows;
}
