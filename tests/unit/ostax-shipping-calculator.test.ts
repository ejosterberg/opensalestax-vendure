// SPDX-License-Identifier: Apache-2.0 OR GPL-2.0-or-later

import nock from 'nock';
import type {
  Channel,
  Injector,
  Order,
  OrderLine,
  RequestContext,
  ShippingMethod,
} from '@vendure/core';

import {
  _captureShippingCalculatorOptions,
  ostaxShippingCalculator,
} from '../../src/shipping/ostax-shipping-calculator';

const BASE_URL = 'http://shipping-engine.example.test';

function buildCtx(currencyCode = 'USD', pricesIncludeTax = false): RequestContext {
  return {
    currencyCode,
    channel: { pricesIncludeTax } as Partial<Channel> as Channel,
  } as Partial<RequestContext> as RequestContext;
}

function buildOrder(overrides: {
  countryCode?: string | undefined;
  postalCode?: string | undefined;
  province?: string | undefined;
  lineAmounts?: number[];
}): Order {
  const lines = (overrides.lineAmounts ?? [10000]).map(
    (cents) =>
      ({
        proratedLinePrice: cents,
      }) as Partial<OrderLine> as OrderLine,
  );
  return {
    shippingAddress: {
      countryCode: overrides.countryCode,
      postalCode: overrides.postalCode,
      province: overrides.province,
    },
    lines,
  } as Partial<Order> as Order;
}

const fakeMethod = {} as ShippingMethod;
const fakeInjector = {} as Injector;

/**
 * The Vendure `ShippingCalculator.calculate()` method takes
 * `ConfigArg[]` (string-tag args from the admin UI); the underlying
 * `CalculateShippingFn` we configured receives a parsed object.
 * For unit tests we invoke the underlying fn directly (the
 * configurable-operation layer is owned by Vendure core).
 */
type ShippingArgs = { rate: number; method?: string; handlingCharge?: boolean };
type Calculator = typeof ostaxShippingCalculator & {
  options: {
    calculate: (
      ctx: RequestContext,
      order: Order,
      args: ShippingArgs,
      method: ShippingMethod,
    ) => Promise<{ price: number; priceIncludesTax: boolean; taxRate: number }>;
  };
};
const calcFn = (ostaxShippingCalculator as unknown as Calculator).options.calculate;

function buildSampleResponse(shipping: {
  amount: string;
  tax_amount: string;
  rate_pct: string;
  taxable_reason?: string | null;
}) {
  return {
    subtotal: '100.00',
    tax_total: '0',
    lines: [
      {
        amount: '100.00',
        category: 'general',
        tax: '0',
        rate_pct: '0',
        jurisdictions: [],
        note: null,
      },
    ],
    disclaimer: 'Calculation only.',
    coverage_warning: null,
    shipping,
  };
}

describe('ostaxShippingCalculator', () => {
  beforeEach(() => {
    nock.cleanAll();
    nock.disableNetConnect();
    _captureShippingCalculatorOptions({ apiUrl: BASE_URL, failHard: false });
  });

  afterAll(() => {
    nock.enableNetConnect();
  });

  describe('gating', () => {
    it('returns 0% tax for non-USD orders without calling engine', async () => {
      const out = await calcFn(
        buildCtx('EUR'),
        buildOrder({ countryCode: 'US', postalCode: '55403' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out).toEqual({ price: 1250, priceIncludesTax: false, taxRate: 0 });
      expect(nock.isDone()).toBe(true); // no pending interceptors
    });

    it('returns 0% tax for non-US destinations without calling engine', async () => {
      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'CA', postalCode: 'M5V 3A8' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out).toEqual({ price: 1250, priceIncludesTax: false, taxRate: 0 });
    });

    it('returns 0% tax when ZIP is malformed', async () => {
      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'US', postalCode: 'ABCDE' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out.taxRate).toBe(0);
    });

    it('respects enabledStates allowlist (skip when out of nexus)', async () => {
      _captureShippingCalculatorOptions({
        apiUrl: BASE_URL,
        enabledStates: ['MN'],
      });
      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'US', postalCode: '90001', province: 'CA' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out.taxRate).toBe(0);
    });

    it('respects disabledStates denylist (skip when listed)', async () => {
      _captureShippingCalculatorOptions({
        apiUrl: BASE_URL,
        disabledStates: ['MT'],
      });
      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'US', postalCode: '59001', province: 'MT' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out.taxRate).toBe(0);
    });
  });

  describe('happy path', () => {
    it('passes the shipping field on the wire and parses the response rate', async () => {
      nock(BASE_URL)
        .post('/v1/calculate', (body) => {
          expect(body.address).toEqual({ zip5: '55403' });
          expect(body.line_items).toEqual([
            { amount: '100.00', category: 'general' },
          ]);
          expect(body.shipping).toEqual({
            amount: '12.50',
            separately_stated: true,
          });
          return true;
        })
        .reply(
          200,
          buildSampleResponse({
            amount: '12.50',
            tax_amount: '1.1281',
            rate_pct: '9.02500',
            taxable_reason: 'MN taxes shipping when items are taxable.',
          }),
        );

      const out = await calcFn(
        buildCtx(),
        buildOrder({
          countryCode: 'US',
          postalCode: '55403',
          province: 'MN',
          lineAmounts: [10000],
        }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out.price).toBe(1250);
      expect(out.taxRate).toBe(9.025);
      expect(out.priceIncludesTax).toBe(false);
    });

    it('forwards method + handlingCharge args to the engine when set', async () => {
      nock(BASE_URL)
        .post('/v1/calculate', (body) => {
          expect(body.shipping).toEqual({
            amount: '5.00',
            method: 'ups_ground',
            separately_stated: true,
            is_handling_charge: true,
          });
          return true;
        })
        .reply(
          200,
          buildSampleResponse({
            amount: '5.00',
            tax_amount: '0.30',
            rate_pct: '6.00000',
          }),
        );

      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'US', postalCode: '21201', province: 'MD' }),
        { rate: 500, method: 'ups_ground', handlingCharge: true },
        fakeMethod,
      );
      expect(out.taxRate).toBe(6);
    });

    it('returns 0% tax when engine omits shipping (non-taxable jurisdiction)', async () => {
      nock(BASE_URL)
        .post('/v1/calculate')
        .reply(200, {
          subtotal: '100.00',
          tax_total: '0',
          lines: [
            {
              amount: '100.00',
              category: 'general',
              tax: '0',
              rate_pct: '0',
              jurisdictions: [],
              note: null,
            },
          ],
          disclaimer: '',
          coverage_warning: null,
          shipping: null,
        });

      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'US', postalCode: '89101', province: 'NV' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out.taxRate).toBe(0);
    });

    it('honors pricesIncludeTax from the channel', async () => {
      nock(BASE_URL)
        .post('/v1/calculate')
        .reply(
          200,
          buildSampleResponse({
            amount: '12.50',
            tax_amount: '1.13',
            rate_pct: '9.025',
          }),
        );

      const out = await calcFn(
        buildCtx('USD', true),
        buildOrder({ countryCode: 'US', postalCode: '55403', province: 'MN' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out.priceIncludesTax).toBe(true);
    });

    it('uses every order line to drive engine taxability decisions', async () => {
      nock(BASE_URL)
        .post('/v1/calculate', (body) => {
          expect(body.line_items).toEqual([
            { amount: '50.00', category: 'general' },
            { amount: '25.00', category: 'general' },
          ]);
          return true;
        })
        .reply(
          200,
          buildSampleResponse({
            amount: '12.50',
            tax_amount: '1.13',
            rate_pct: '9.025',
          }),
        );
      await calcFn(
        buildCtx(),
        buildOrder({
          countryCode: 'US',
          postalCode: '55403',
          province: 'MN',
          lineAmounts: [5000, 2500],
        }),
        { rate: 1250 },
        fakeMethod,
      );
    });
  });

  describe('error handling', () => {
    it('fail-soft default: engine 500 returns 0% tax', async () => {
      nock(BASE_URL).post('/v1/calculate').reply(500, 'oops');
      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'US', postalCode: '55403', province: 'MN' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out).toEqual({ price: 1250, priceIncludesTax: false, taxRate: 0 });
    });

    it('fail-hard mode: engine 500 throws', async () => {
      _captureShippingCalculatorOptions({ apiUrl: BASE_URL, failHard: true });
      nock(BASE_URL).post('/v1/calculate').reply(500, 'oops');
      await expect(
        calcFn(
          buildCtx(),
          buildOrder({ countryCode: 'US', postalCode: '55403', province: 'MN' }),
          { rate: 1250 },
          fakeMethod,
        ),
      ).rejects.toThrow();
    });

    it('returns 0% tax when engine returns malformed ratePct', async () => {
      nock(BASE_URL)
        .post('/v1/calculate')
        .reply(
          200,
          buildSampleResponse({
            amount: '12.50',
            tax_amount: '0.00',
            rate_pct: 'not-a-number',
          }),
        );
      const out = await calcFn(
        buildCtx(),
        buildOrder({ countryCode: 'US', postalCode: '55403', province: 'MN' }),
        { rate: 1250 },
        fakeMethod,
      );
      expect(out.taxRate).toBe(0);
    });
  });

  describe('ShippingCalculator definition surface', () => {
    it('exposes code, args, and a runnable init()', () => {
      expect(ostaxShippingCalculator.code).toBe('ostax-destination-shipping');
      expect(typeof (ostaxShippingCalculator as unknown as {
        options: { init: (i: Injector) => void };
      }).options.init).toBe('function');
      // init() should not throw with a stub injector
      (ostaxShippingCalculator as unknown as {
        options: { init: (i: Injector) => void };
      }).options.init(fakeInjector);
    });

    it('exposes args metadata for rate / method / handlingCharge', () => {
      // Vendure stores the args descriptor under .args on the
      // ConfigurableOperationDef; assert each is present with the
      // expected type. The public ConfigurableOperationDef type
      // doesn't expose the descriptor directly so reach in via an
      // assertion (intentional — this is a self-test of the
      // calculator definition shape).
      const argsAsRecord = ostaxShippingCalculator as unknown as {
        args: Record<string, { type: string }>;
      };
      expect(argsAsRecord.args.rate?.type).toBe('int');
      expect(argsAsRecord.args.method?.type).toBe('string');
      expect(argsAsRecord.args.handlingCharge?.type).toBe('boolean');
    });
  });
});
