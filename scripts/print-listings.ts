/**
 * Prints the listing plan for Shopee, Lazada and the website as Markdown.
 *   npm run listings               # print to stdout
 *   npm run listings:write         # write docs/LISTINGS.md
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { loadCatalogueFile } from '../src/catalogue/catalogue-file';
import { renderPlanReport } from '../src/listings/grouping/plan-report';

const rule = { markup: process.env.DEFAULT_MARKUP ?? '1.5', usdToMyr: process.env.DEFAULT_USD_TO_MYR ?? '4.00' };
const report = renderPlanReport(loadCatalogueFile(), rule);

const writeIndex = process.argv.indexOf('--write');
if (writeIndex > 0) {
  const path = process.argv[writeIndex + 1] ?? 'docs/LISTINGS.md';
  writeFileSync(path, report);
  console.log(`Wrote ${path}`);
} else {
  process.stdout.write(report);
}
