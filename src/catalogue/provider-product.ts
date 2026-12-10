import { z } from 'zod';
import { last } from '../common/assert';

/** ProductInfo as returned by POST /eSIMApi/v2/products/list (provider-api.md §4.1). */
export const ProviderProductInfoSchema = z.object({
  productCode: z.string().min(1),
  productName: z.string(),
  productType: z.enum(['DAILY_PACK', 'DATA_PACK']),
  countryCodeList: z.array(z.string()).min(1),
  netPrice: z.union([z.number(), z.string()]),
  usagePeriod: z.number().int().positive(),
  validityPeriod: z.number().int().positive(),
  dataLimited: z.enum(['Y', 'N']),
  dataTotal: z.number().optional(),
  dataUnit: z.string().optional(),
  highSpeed: z.string().optional(),
  limitSpeed: z.string().optional(),
  ruleDesc: z.string().default(''),
  activeType: z.string(),
  cardType: z.string().optional(),
  periodType: z.number().int().optional(),
  lastModifiedTime: z.string().optional(),
});
export type ProviderProductInfo = z.infer<typeof ProviderProductInfoSchema>;

export const ProductListResponseSchema = z.object({
  code: z.literal('0000'),
  data: z.object({ total: z.number(), list: z.array(ProviderProductInfoSchema) }),
});

export type ProductType = 'DAILY_PACK' | 'DATA_PACK';

export interface DestinationInfo {
  code: string;
  name: string;
  countryCodes: string[];
}

/** A provider product normalised into the shape the rest of the system works with. */
export interface CatalogueProduct {
  productCode: string;
  name: string;
  type: ProductType;
  destination: DestinationInfo;
  netPriceUsd: string;
  usageDays: number;
  validityDays: number;
  /** DATA_PACK: total. DAILY_PACK: per day. Null = unlimited. */
  dataMb: number | null;
  dataLabel: string;
  activeType: string;
  ruleDesc: string;
  providerModifiedAt: Date | null;
}

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

function regionName(code: string): string {
  return regionNames.of(code) ?? code;
}

export function destinationFor(countryCodes: string[]): DestinationInfo {
  const codes = [...countryCodes].sort();
  const names = codes.map(regionName);
  const lastName = last(names, 'country name');
  return {
    code: codes.join('-'),
    name: names.length > 1 ? `${names.slice(0, -1).join(', ')} & ${lastName}` : lastName,
    countryCodes: codes,
  };
}

const UNIT_MB = { MB: 1, GB: 1024, TB: 1024 * 1024 } as const;
type DataUnit = keyof typeof UNIT_MB;
const isDataUnit = (unit: string): unit is DataUnit => Object.hasOwn(UNIT_MB, unit);
const AMOUNT = /^(?<value>\d+(?:\.\d+)?)\s*(?<unit>MB|GB|TB)$/i;

function parseAmount(text: string): { mb: number; label: string } {
  const groups = AMOUNT.exec(text.trim())?.groups;
  const value = groups?.value;
  const unit = groups?.unit?.toUpperCase();
  if (value === undefined || unit === undefined || !isDataUnit(unit)) throw new Error(`Cannot parse data amount "${text}"`);
  return { mb: Math.round(Number(value) * UNIT_MB[unit]), label: `${value}${unit}` };
}

export function normaliseProduct(info: ProviderProductInfo): CatalogueProduct {
  let dataMb: number | null;
  let dataLabel: string;
  if (info.productType === 'DATA_PACK') {
    if (info.dataTotal === undefined) throw new Error(`${info.productCode}: DATA_PACK without dataTotal`);
    ({ mb: dataMb, label: dataLabel } = parseAmount(`${info.dataTotal}${info.dataUnit ?? 'GB'}`));
  } else if (info.highSpeed) {
    ({ mb: dataMb, label: dataLabel } = parseAmount(info.highSpeed));
  } else {
    dataMb = null;
    dataLabel = 'Unlimited';
  }
  return {
    productCode: info.productCode,
    name: info.productName,
    type: info.productType,
    destination: destinationFor(info.countryCodeList),
    netPriceUsd: String(info.netPrice),
    usageDays: info.usagePeriod,
    validityDays: info.validityPeriod,
    dataMb,
    dataLabel,
    activeType: info.activeType,
    ruleDesc: info.ruleDesc,
    providerModifiedAt: info.lastModifiedTime ? new Date(info.lastModifiedTime) : null,
  };
}
