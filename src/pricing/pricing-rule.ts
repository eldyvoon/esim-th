import { Decimal, DecimalInput, money } from '../common/money';

export interface PricingRule {
  markup: DecimalInput;
  usdToMyr: DecimalInput;
}

/** Default selling price in MYR: provider cost (USD) × markup × USD→MYR, rounded to sen. */
export function defaultPriceMyr(netPriceUsd: DecimalInput, rule: PricingRule): Decimal {
  return money(new Decimal(netPriceUsd).mul(rule.markup).mul(rule.usdToMyr));
}

export function effectivePriceMyr(
  netPriceUsd: DecimalInput,
  override: DecimalInput | null | undefined,
  rule: PricingRule,
): Decimal {
  return override === null || override === undefined ? defaultPriceMyr(netPriceUsd, rule) : money(override);
}
