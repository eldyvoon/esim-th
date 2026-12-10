import { Prisma } from '../generated/prisma/client';

export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;

export type DecimalInput = Decimal | string | number;

export const ZERO = new Decimal(0);

/** Rounds to 2 decimal places (sen / cents), half away from zero. */
export function money(value: DecimalInput): Decimal {
  return new Decimal(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export function sum(values: Iterable<DecimalInput>): Decimal {
  let total = ZERO;
  for (const v of values) total = total.add(v);
  return total;
}

/** MYR amount for a USD amount at the given rate, rounded to sen. */
export function usdToMyr(usd: DecimalInput, rate: DecimalInput): Decimal {
  return money(new Decimal(usd).mul(rate));
}
