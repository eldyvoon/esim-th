import { createHmac } from 'node:crypto';
import { lazadaApiSignature, lazadaPushSignature, mapLazadaOrder, mapLazadaReverseOrder } from './lazada/lazada.gateway';
import { mapShopeeEscrow, mapShopeeOrder, mapShopeeReturn, shopeePushSignature } from './shopee/shopee.gateway';

describe('Shopee', () => {
  it('push signature is HMAC-SHA256(partner_key, url|body)', () => {
    const expected = createHmac('sha256', 'key').update('https://x/webhooks/shopee|{"code":3}').digest('hex');
    expect(shopeePushSignature('https://x/webhooks/shopee', '{"code":3}', 'key')).toBe(expected);
  });

  it('maps get_order_detail: paid orders are fulfillable, quantity kept per model', () => {
    const detail = {
      order_sn: '240601ABC',
      order_status: 'READY_TO_SHIP',
      create_time: 1717200000,
      item_list: [{ item_id: 1, model_id: 2, model_sku: 'TH-DAY-1GB-5D', model_quantity_purchased: 3, model_discounted_price: 17.64 }],
    };
    const order = mapShopeeOrder(detail);
    expect(order).toMatchObject({ fulfillable: true, cancelled: false, items: [{ externalLineId: '1:2', quantity: 3, unitPriceMyr: '17.64' }] });
    expect(mapShopeeOrder({ ...detail, order_status: 'UNPAID' }).fulfillable).toBe(false);
    expect(mapShopeeOrder({ ...detail, order_status: 'CANCELLED' }).cancelled).toBe(true);
  });

  it('maps a return and the escrow amount', () => {
    expect(
      mapShopeeReturn({ return_sn: 'R1', order_sn: 'O1', status: 'ACCEPTED', refund_amount: 17.64, item: [{ item_id: 1, model_id: 2, amount: 1 }] }),
    ).toMatchObject({ status: 'APPROVED', buyerRefundMyr: '17.64', items: [{ externalLineId: '1:2', quantity: 1 }] });
    expect(mapShopeeEscrow('O1', { order_income: { escrow_amount: 45.1 } })[0]).toMatchObject({ amountMyr: '45.10', source: 'SHOPEE_ESCROW' });
  });
});

describe('Lazada', () => {
  it('push signature is HMAC-SHA256(app_secret, app_key + body)', () => {
    const expected = createHmac('sha256', 'secret').update('appkey{"message_type":0}').digest('hex');
    expect(lazadaPushSignature('appkey', '{"message_type":0}', 'secret')).toBe(expected);
  });

  it('API signature sorts parameters and prefixes the API path', () => {
    const expected = createHmac('sha256', 's').update('/order/getapp_keykorder_id1timestamp2').digest('hex').toUpperCase();
    expect(lazadaApiSignature('/order/get', { timestamp: '2', order_id: '1', app_key: 'k' }, 's')).toBe(expected);
  });

  it('maps one order item per unit; all items canceled means the order is cancelled', () => {
    const raw = {
      order_id: 9,
      created_at: '2026-12-01T10:00:00+08:00',
      items: [
        { order_item_id: 1, sku: 'CN-PLAN-5GB-7D', paid_price: '29.28', status: 'pending' },
        { order_item_id: 2, sku: 'CN-PLAN-5GB-7D', paid_price: '29.28', status: 'pending' },
      ],
    };
    expect(mapLazadaOrder(raw)).toMatchObject({ externalOrderId: '9', fulfillable: true, items: [{ quantity: 1 }, { quantity: 1 }] });
    const canceled = { ...raw, items: raw.items.map((i) => ({ ...i, status: 'canceled' })) };
    expect(mapLazadaOrder(canceled)).toMatchObject({ cancelled: true, fulfillable: false });
  });

  it('maps a reverse order', () => {
    expect(
      mapLazadaReverseOrder({
        reverse_order_id: 5,
        trade_order_id: 9,
        reverse_order_lines: [{ trade_order_line_id: 2, reverse_status: 'REFUND_SUCCESS', refund_amount: '29.28' }],
      }),
    ).toMatchObject({ status: 'APPROVED', externalRefundId: '5', buyerRefundMyr: '29.28', items: [{ externalLineId: '2', quantity: 1 }] });
  });
});
