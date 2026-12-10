import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { loadCatalogueFile } from '../catalogue/catalogue-file';
import { CatalogueService } from '../catalogue/catalogue.service';
import { parse } from '../common/parse';
import { ReportsService } from '../finance/reports.service';
import { ProfitService } from '../finance/profit.service';
import { JobsService } from '../jobs/jobs.service';
import { ListingsService } from '../listings/listings.service';
import { MarketplaceSyncService } from '../orders/marketplace-sync.service';
import { RefundService } from '../orders/refund.service';
import { PricingService } from '../pricing/pricing.service';
import { PrismaService } from '../prisma/prisma.service';

const ChannelSchema = z.enum(['WEBSITE', 'SHOPEE', 'LAZADA']);
const Amount = z.string().regex(/^\d+(\.\d{1,2})?$/, 'amount like "12.34"');
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Inclusive. A quarter is the longest daily-profit window the report will scan. */
const MAX_PROFIT_DAYS = 93;
const DAY_MS = 24 * 60 * 60 * 1000;

function isCalendarDay(day: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, date));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === date;
}

function inclusiveDaySpan(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.round((end - start) / DAY_MS) + 1;
}

const DailyProfitQuery = z.object({ from: Day, to: Day }).superRefine((range, ctx) => {
  if (!isCalendarDay(range.from) || !isCalendarDay(range.to)) {
    ctx.addIssue('from and to must be real dates');
    return;
  }
  const span = inclusiveDaySpan(range.from, range.to);
  if (span < 1) ctx.addIssue('from must be on or before to');
  else if (span > MAX_PROFIT_DAYS) ctx.addIssue(`range must be at most ${MAX_PROFIT_DAYS} days`);
});

/** Back-office API. In production this sits behind staff authentication. */
@Controller('admin')
export class AdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly listings: ListingsService,
    private readonly pricing: PricingService,
    private readonly refunds: RefundService,
    private readonly profits: ProfitService,
    private readonly reports: ReportsService,
    private readonly sync: MarketplaceSyncService,
    private readonly jobs: JobsService,
    private readonly catalogue: CatalogueService,
  ) {}

  @Get('listings')
  async getListings(
    @Query('channel') channel?: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    const limit = limitRaw === undefined ? 100 : Number(limitRaw);
    const offset = offsetRaw === undefined ? 0 : Number(offsetRaw);
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= 500)) throw new BadRequestException('limit must be 1–500');
    if (!(Number.isInteger(offset) && offset >= 0)) throw new BadRequestException('offset must be ≥ 0');
    const all = await this.listings.list(channel ? parse(ChannelSchema, channel) : undefined);
    return { total: all.length, limit, offset, items: all.slice(offset, offset + limit) };
  }

  @Get('listings/:id')
  getListing(@Param('id') id: string) {
    return this.listings.get(id);
  }

  /** Dry run: what the grouping planner would create for a channel at current prices. */
  @Get('listing-plans/:channel')
  plan(@Param('channel') channel: string) {
    return this.listings.plan(parse(ChannelSchema, channel));
  }

  @Post('listing-plans/:channel/apply')
  @HttpCode(200)
  applyPlan(@Param('channel') channel: string) {
    return this.listings.applyPlan(parse(ChannelSchema, channel));
  }

  @Put('pricing')
  async updatePricing(@Body() body: unknown) {
    const { markup, usdToMyr } = parse(z.object({ markup: z.string(), usdToMyr: z.string() }), body);
    await this.pricing.updateRule(markup, usdToMyr);
    return this.pricing.getRule();
  }

  /** Admin price for one SKU on its channel; `{"priceMyr": null}` goes back to the default rule. */
  @Put('variations/:id/price')
  setPrice(@Param('id') id: string, @Body() body: unknown) {
    const { priceMyr } = parse(z.object({ priceMyr: Amount.nullable() }), body);
    return this.pricing.setVariationPrice(id, priceMyr);
  }

  @Get('orders')
  async listOrders(
    @Query('channel') channel?: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    const offset = offsetRaw === undefined ? 0 : Number(offsetRaw);
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= 200)) throw new BadRequestException('limit must be 1–200');
    if (!(Number.isInteger(offset) && offset >= 0)) throw new BadRequestException('offset must be ≥ 0');
    const where = channel ? { channel: parse(ChannelSchema, channel) } : {};
    const [total, items] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: { placedAt: 'desc' },
        take: limit,
        skip: offset,
        select: {
          id: true,
          channel: true,
          externalOrderId: true,
          channelStatus: true,
          grossAmountMyr: true,
          placedAt: true,
          buyerEmail: true,
        },
      }),
    ]);
    return { total, limit, offset, items };
  }

  @Get('orders/:id')
  async getOrder(@Param('id') id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        items: { include: { units: { include: { purchases: true }, orderBy: { unitIndex: 'asc' } } } },
        refunds: { include: { lines: true } },
        transactions: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    return { ...order, profit: await this.profits.forOrder(id) };
  }

  /** Lines waiting on a manual supplier refund credit. Primary daily ops queue. */
  @Get('refund-lines')
  async listRefundLines(@Query('providerCreditStatus') statusRaw?: string) {
    const status = parse(
      z.enum(['PENDING', 'RECORDED', 'NOT_APPLICABLE']).default('PENDING'),
      statusRaw ?? 'PENDING',
    );
    return this.prisma.refundLine.findMany({
      where: { providerCreditStatus: status, refund: { status: 'APPROVED' } },
      orderBy: { id: 'asc' },
      include: {
        refund: { select: { id: true, orderId: true, externalRefundId: true, source: true } },
        unit: { select: { id: true, iccid: true, providerOrderNo: true } },
      },
      take: 200,
    });
  }

  @Post('catalogue/sync')
  @HttpCode(200)
  syncCatalogue() {
    return this.catalogue.sync(loadCatalogueFile());
  }

  @Get('orders/:id/profit')
  getProfit(@Param('id') id: string) {
    return this.profits.forOrder(id);
  }

  @Post('orders/:id/sync-settlement')
  @HttpCode(200)
  async syncSettlement(@Param('id') id: string) {
    const lines = await this.sync.syncSettlement(id);
    return { lines: lines ?? 0 };
  }

  @Post('refunds/:id/approve')
  @HttpCode(200)
  approveRefund(@Param('id') id: string, @Body() body: unknown) {
    const { lines } = parse(
      z.object({ lines: z.array(z.object({ unitId: z.string(), buyerRefundMyr: Amount })).default([]) }),
      body ?? {},
    );
    return this.refunds.approve(id, lines);
  }

  @Post('refunds/:id/reject')
  @HttpCode(200)
  rejectRefund(@Param('id') id: string) {
    return this.refunds.reject(id);
  }

  /** Records what the provider credited back for one refunded eSIM (after the manual request). */
  @Post('refund-lines/:id/provider-credit')
  @HttpCode(200)
  recordProviderCredit(@Param('id') id: string, @Body() body: unknown) {
    const { amountUsd, note } = parse(z.object({ amountUsd: Amount, note: z.string().max(500).optional() }), body);
    return this.refunds.recordProviderCredit(id, amountUsd, note);
  }

  /** Background jobs that gave up after their retry budget (e.g. provider down for hours). */
  @Get('jobs/failed')
  failedJobs() {
    return this.jobs.listFailed();
  }

  @Post('jobs/:id/retry')
  @HttpCode(200)
  retryJob(@Param('id') id: string) {
    return this.jobs.retry(id);
  }

  @Post('jobs/purge')
  @HttpCode(200)
  purgeJobs(@Body() body: unknown) {
    const { olderThanDays } = parse(z.object({ olderThanDays: z.number().int().min(1).max(3650) }), body ?? {});
    return this.jobs.purgeFinished(olderThanDays);
  }

  @Get('reports/daily-profit')
  dailyProfit(@Query() query: unknown) {
    const { from, to } = parse(DailyProfitQuery, query);
    return this.reports.dailyProfit(from, to);
  }
}
