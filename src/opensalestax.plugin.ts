// SPDX-License-Identifier: Apache-2.0 OR GPL-2.0-or-later

import { PluginCommonModule, VendurePlugin } from '@vendure/core';

import { OstaxTaxLineStrategy } from './strategies/ostax-tax-line.strategy';
import { OstaxTaxZoneStrategy } from './strategies/ostax-tax-zone.strategy';
import { _captureShippingCalculatorOptions } from './shipping/ostax-shipping-calculator';
import type { OpenSalesTaxPluginOptions } from './types';

/**
 * Vendure plugin that routes tax calculation through a self-hosted
 * OpenSalesTax engine for destination-based US sales tax.
 *
 * @example
 * ```ts
 * import { OpenSalesTaxPlugin } from '@ejosterberg/vendure-plugin-opensalestax';
 *
 * export const config: VendureConfig = {
 *   plugins: [
 *     OpenSalesTaxPlugin.init({
 *       apiUrl: process.env.OSTAX_API_URL!,
 *       failHard: process.env.OSTAX_FAIL_HARD === '1',
 *     }),
 *   ],
 * };
 * ```
 *
 * Architecture (constitution Â§2 + Â§7):
 *   - Pure in-process: no inbound HTTP routes, no webhooks, no JWT
 *   - Outbound only: calls the merchant's OpenSalesTax engine via HTTPS
 *   - Trust boundary is the merchant's Vendure host
 */
@VendurePlugin({
  imports: [PluginCommonModule],
  providers: [],
  configuration: (config) => {
    config.taxOptions.taxLineCalculationStrategy = new OstaxTaxLineStrategy(
      OpenSalesTaxPlugin.options,
    );
    config.taxOptions.taxZoneStrategy = new OstaxTaxZoneStrategy();
    // The `ostaxShippingCalculator` is module-scoped (Vendure
    // constructs ShippingCalculators at module-load time, before
    // the plugin's `configuration()` hook fires) so we hand its
    // captured options across here. Merchants opt into it by
    // adding `ostaxShippingCalculator` to
    // `shippingOptions.shippingCalculators` in vendure-config.
    _captureShippingCalculatorOptions(OpenSalesTaxPlugin.options);
    return config;
  },
  compatibility: '^3.0.0',
})
export class OpenSalesTaxPlugin {
  // Backing field â€” writable only via init(). Public surface is readonly.
  private static _options: OpenSalesTaxPluginOptions = {};

  /** Options captured by the most recent `init()` call. Read-only. */
  static get options(): Readonly<OpenSalesTaxPluginOptions> {
    return OpenSalesTaxPlugin._options;
  }

  /**
   * Merchant-facing configuration entry point. Pass options here in
   * `vendure-config.ts`; environment variables fill in any blanks.
   */
  static init(options: OpenSalesTaxPluginOptions = {}): typeof OpenSalesTaxPlugin {
    OpenSalesTaxPlugin._options = options;
    return OpenSalesTaxPlugin;
  }
}
