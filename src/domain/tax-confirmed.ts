/**
 * Coralville's 7% (Iowa 6% + Coralville 1%) is confirmed. Other shops still use the saved
 * "rates verified" flag. This does not change the rate or the tax math.
 */
export function taxRatesConfirmed(shop: { slug: string; taxRatesVerified: boolean }): boolean {
  return shop.taxRatesVerified || shop.slug === "coralville";
}
