// SPDX-License-Identifier: Apache-2.0 OR GPL-2.0-or-later

/**
 * `OstaxShippingCalculator` — a Vendure `ShippingCalculator` that
 * pulls shipping tax from the OpenSalesTax engine via the SDK's
 * first-class `shipping` field (engine v0.59.0+, exposed in
 * `@ejosterberg/opensalestax` v0.3.0).
 *
 * Why a custom ShippingCalculator?
 *
 * Vendure's tax pipeline splits cleanly in two:
 *
 *   - **Product line taxes** flow through `TaxLineCalculationStrategy`
 *     (this plugin's `OstaxTaxLineStrategy`). One call per OrderLine;
 *     destination-based rate driven by the engine.
 *
 *   - **Shipping taxes** come from the `taxRate` returned by the
 *     active `ShippingMethod`'s `ShippingCalculator`. There is no
 *     `ShippingTaxLineStrategy` extension point — the rate is baked
 *     into whatever calculator the merchant configures.
 *
 * To make shipping tax destination-based (instead of a hardcoded
 * percent on the ShippingMethod) the merchant configures THIS
 * calculator on their ShippingMethod. We call the engine with the
 * order's line items + the shipping amount via the SDK's new
 * `calculate(addr, lines, shipping)` overload, and return the
 * engine's reply as a `ShippingCalculationResult`.
 *
 * The engine applies per-state shipping-taxability rules internally
 * (MN's "tax-if-items-taxable" rule, MO/VA's "separately-stated"
 * rule, MD's shipping-vs-handling distinction, etc.) so this
 * calculator doesn't need to know them.
 */

import {
  Logger,
  ShippingCalculator,
  type Injector,
  type Order,
  type RequestContext,
  type ShippingMethod,
} from '@vendure/core';

import {
  OpenSalesTaxAPIError,
  OpenSalesTaxClient,
  type Address,
  type LineItem,
  type ShippingInput,
} from '@ejosterberg/opensalestax';

import { loadConfig } from '../lib/config';
import type { LoadedConfig, OpenSalesTaxPluginOptions } from '../types';

const LOGGER_CTX = 'OpenSalesTaxPlugin:ShippingCalculator';
const ZIP_REGEX = /^\d{5}(-\d{4})?$/;
const SUPPORTED_CURRENCY = 'USD';
const SUPPORTED_COUNTRY = 'US';

/**
 * Lazy-initialized state shared across `calculate()` invocations.
 * Vendure constructs the calculator at config-time (no Injector
 * available yet), but doesn't expose an `init()` hook to the
 * `ShippingCalculator` API the same way it does for strategies.
 * We resolve the merged config + build the SDK client on the first
 * `calculate()` call and cache it for the process lifetime.
 */
interface CalculatorState {
  config: LoadedConfig;
  client: OpenSalesTaxClient;
}

/** Module-scoped state, populated lazily on first calculation. */
let state: CalculatorState | null = null;
/** Plugin options captured at construction time (via `init()`). */
let capturedOptions: OpenSalesTaxPluginOptions = {};

function ensureState(): CalculatorState {
  if (state !== null) return state;
  const config = loadConfig(capturedOptions);
  const clientOptions: {
    baseUrl: string;
    timeoutMs: number;
    apiKey?: string;
    allowPrivate: boolean;
  } = {
    baseUrl: config.apiUrl,
    timeoutMs: config.timeoutMs,
    allowPrivate: true,
  };
  if (config.apiToken !== undefined) {
    clientOptions.apiKey = config.apiToken;
  }
  const client = new OpenSalesTaxClient(clientOptions);
  state = { config, client };
  return state;
}

/**
 * Override the captured plugin options. Called by the plugin's
 * `configuration()` hook so the calculator picks up the same
 * `apiUrl` / `failHard` / `timeoutMs` that the tax-line strategy
 * uses. Visible for the plugin module only — not part of the
 * public surface.
 *
 * @internal
 */
export function _captureShippingCalculatorOptions(
  options: OpenSalesTaxPluginOptions,
): void {
  capturedOptions = options;
  // Invalidate cached state so the next `calculate()` picks up the
  // new options. (Practically only relevant in tests.)
  state = null;
}

/**
 * Vendure-facing `ShippingCalculator` definition. Exposes one arg —
 * `rate` (the shipping price in cents) — and looks up the tax rate
 * from the engine at calculation time.
 *
 * Usage in `vendure-config.ts`:
 *
 * ```ts
 * import { OpenSalesTaxPlugin, ostaxShippingCalculator } from '@ejosterberg/vendure-plugin-opensalestax';
 *
 * export const config: VendureConfig = {
 *   plugins: [OpenSalesTaxPlugin.init({ apiUrl: process.env.OSTAX_API_URL! })],
 *   shippingOptions: {
 *     shippingCalculators: [ostaxShippingCalculator],
 *   },
 * };
 * ```
 *
 * The merchant then creates a ShippingMethod in the admin UI that
 * uses `ostax-destination-shipping` as its calculator; the `rate`
 * arg is the shipping price and tax flows from the engine.
 */
export const ostaxShippingCalculator = new ShippingCalculator({
  code: 'ostax-destination-shipping',
  description: [
    {
      languageCode: 'en' as never,
      value: 'OpenSalesTax destination-based shipping tax',
    },
  ],
  args: {
    rate: {
      type: 'int',
      ui: { component: 'currency-form-input' },
      label: [{ languageCode: 'en' as never, value: 'Shipping rate' }],
      description: [
        {
          languageCode: 'en' as never,
          value:
            'Shipping price in minor currency units (cents for USD). Tax is computed by the OpenSalesTax engine using the destination address + line items.',
        },
      ],
    },
    method: {
      type: 'string',
      required: false,
      ui: { component: 'text-form-input' },
      label: [{ languageCode: 'en' as never, value: 'Shipping method label' }],
      description: [
        {
          languageCode: 'en' as never,
          value:
            'Optional free-form label (e.g. "ups_ground"). Sent to the engine for analytics; does not affect calculation.',
        },
      ],
    },
    handlingCharge: {
      type: 'boolean',
      required: false,
      ui: { component: 'boolean-form-input' },
      label: [{ languageCode: 'en' as never, value: 'Treat as handling charge' }],
      description: [
        {
          languageCode: 'en' as never,
          value:
            'Some states (notably MD) tax handling fees differently from shipping. Defaults to false.',
        },
      ],
    },
  },
  init(_injector: Injector) {
    // No-op: state is built lazily inside `calculate()` so we don't
    // need the Injector here. Reserved for future use.
  },
  calculate: async (
    ctx: RequestContext,
    order: Order,
    args: { rate: number; method?: string; handlingCharge?: boolean },
    _method: ShippingMethod,
  ) => {
    const rate = args.rate ?? 0;
    const defaultResult = {
      price: rate,
      priceIncludesTax: ctx.channel.pricesIncludeTax,
      taxRate: 0,
    };

    // Gate 1: USD only — non-USD orders fall through with 0% tax.
    if (ctx.currencyCode !== SUPPORTED_CURRENCY) {
      Logger.debug(
        `shipping: skip currency=${ctx.currencyCode}`,
        LOGGER_CTX,
      );
      return defaultResult;
    }

    const address = order.shippingAddress;

    // Gate 2: US destination only.
    if (address?.countryCode !== SUPPORTED_COUNTRY) {
      Logger.debug(
        `shipping: skip country=${address?.countryCode ?? 'none'}`,
        LOGGER_CTX,
      );
      return defaultResult;
    }

    // Gate 3: valid ZIP.
    const postalCode = address.postalCode ?? '';
    if (!ZIP_REGEX.test(postalCode)) {
      Logger.debug(`shipping: skip invalid_zip`, LOGGER_CTX);
      return defaultResult;
    }
    const zip5 = postalCode.slice(0, 5);

    const { config, client } = ensureState();

    // Gate 4: per-state nexus filter — mirrors OstaxTaxLineStrategy.
    const province = address.province ?? undefined;
    if (config.enabledStates !== null) {
      if (province === undefined || !config.enabledStates.has(province)) {
        Logger.debug(
          `shipping: skip nexus_filter province=${province ?? 'none'}`,
          LOGGER_CTX,
        );
        return defaultResult;
      }
    } else if (
      config.disabledStates !== null &&
      province !== undefined &&
      config.disabledStates.has(province)
    ) {
      Logger.debug(`shipping: skip nexus_filter province=${province}`, LOGGER_CTX);
      return defaultResult;
    }

    // Build the engine request. Line items come from the order's
    // current lines so the engine can apply per-state rules that
    // depend on whether the items themselves are taxable (e.g. MN's
    // "tax shipping iff items are taxable" rule).
    const ostAddress: Address = { zip5 };
    const lineItems: LineItem[] = order.lines.map((line) => ({
      amount: centsToDecimalString(line.proratedLinePrice),
      category: config.defaultCategory,
    }));
    const shipping: ShippingInput = {
      amount: centsToDecimalString(rate),
      separatelyStated: true,
    };
    if (args.method !== undefined && args.method !== '') {
      shipping.method = args.method;
    }
    if (args.handlingCharge === true) {
      shipping.isHandlingCharge = true;
    }

    try {
      const response = await client.calculate(ostAddress, lineItems, shipping);
      const shippingResult = response.shipping;
      if (shippingResult === null) {
        // Engine accepted the call but didn't return shipping —
        // either older engine without first-class shipping, OR
        // engine determined shipping is non-taxable. Either way,
        // 0% is correct.
        Logger.debug(
          `shipping: engine returned null shipping (zero tax)`,
          LOGGER_CTX,
        );
        return defaultResult;
      }
      const taxRatePct = Number.parseFloat(shippingResult.ratePct);
      if (!Number.isFinite(taxRatePct) || taxRatePct < 0) {
        Logger.warn(
          `shipping: engine returned non-numeric ratePct=${shippingResult.ratePct}; treating as 0`,
          LOGGER_CTX,
        );
        return defaultResult;
      }
      if (shippingResult.taxableReason !== null && shippingResult.taxableReason !== undefined) {
        Logger.debug(
          `shipping: ${shippingResult.taxableReason}`,
          LOGGER_CTX,
        );
      }
      return {
        price: rate,
        priceIncludesTax: ctx.channel.pricesIncludeTax,
        taxRate: taxRatePct,
      };
    } catch (err) {
      const status = err instanceof OpenSalesTaxAPIError ? err.statusCode : undefined;
      const message = err instanceof Error ? err.message : String(err);
      if (config.failHard) {
        Logger.error(
          `shipping: engine error (fail-hard): status=${status ?? 'n/a'}; ${message}`,
          LOGGER_CTX,
        );
        throw err instanceof Error ? err : new Error(message);
      }
      Logger.warn(
        `shipping: engine error (fail-soft, returning 0% tax): status=${status ?? 'n/a'}; ${message}`,
        LOGGER_CTX,
      );
      return defaultResult;
    }
  },
});

/** Cents → "X.XX" decimal string. Mirrors the helper in OstaxTaxLineStrategy. */
function centsToDecimalString(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.round(cents) : 0;
  const sign = safe < 0 ? '-' : '';
  const abs = Math.abs(safe);
  const dollars = Math.floor(abs / 100);
  const remainder = (abs % 100).toString().padStart(2, '0');
  return `${sign}${dollars}.${remainder}`;
}
