import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson } from '../common/json';
import { CatalogueProduct, normaliseProduct, ProductListResponseSchema } from './provider-product';

export const CATALOGUE_FILE = join(__dirname, '..', '..', 'data', 'provider-products.json');

/** Reads a saved products/list response (the take-home's provider-products.json). */
export function loadCatalogueFile(path = CATALOGUE_FILE): CatalogueProduct[] {
  const response = ProductListResponseSchema.parse(parseJson(readFileSync(path, 'utf8')));
  return response.data.list.map(normaliseProduct);
}
