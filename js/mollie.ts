/* Mollie driver config

@mod-slaapkamerweb/js/mollie.ts#MollieDriver
{ "apiKey": "test_...", "webhooks": true }

create payment api: https://docs.mollie.com/reference/create-payment
*/

import { createMollieClient, type Locale, type PaymentMethod, type PaymentStatus } from '@mollie/api-client';
import type { PaymentData, PaymentLineType } from '@mollie/api-client/dist/types/data/payments/data';
import type { PSPCheckResult, PSPDriver, PSPRequest, PSPPayResult, PSPMethod, PSPRequirement } from "@webhare/psp-base";
import { logDebug } from '@webhare/services';
import { Money } from '@webhare/std';

type MollieClient = ReturnType<typeof createMollieClient>;

interface MollieDriverConfig {
  apiKey: string;
  webhooks: boolean;
}

interface MollieDriverPayMeta {
  paymentId: string;
  status: PaymentStatus;
  statusReason: PaymentData["statusReason"];
}

const requiresOrderLines: Array<`${PaymentMethod}`> = ["in3", "klarna", "billie", "riverty", "voucher"];

const requirementsByMethod: { [key in PaymentMethod]?: PSPRequirement[]; } = {
  "in3": ["billingAddress"], //TOOD , "shippingAddress", orderLines ?  .. but all these new values require WH5.8
  "klarna": ["billingAddress"], //TOOD , "shippingAddress", orderLines ?
  "billie": ["billingAddress"], //TOOD , "shippingAddress", orderLines ?
  "riverty": ["billingAddress"], //TOOD , "shippingAddress", orderLines ?
  //TODO voucher: orderlines
};


export class MollieDriver implements PSPDriver<MollieDriverPayMeta> {
  private readonly mollieClient: MollieClient;
  private readonly config: MollieDriverConfig;

  constructor(config: MollieDriverConfig) {
    this.config = config;
    this.mollieClient = createMollieClient({ apiKey: config.apiKey });
  }

  async connect() {
    const mollieMethods = await this.mollieClient.methods.list({});
    logDebug("psp_mollie:methods", { mollieMethods });
    const methods: PSPMethod[] = mollieMethods.map(
      _ => ({
        rowkey: _.id,
        title: _.description,
        requirements: requirementsByMethod[_.id] ?? [],
        minAmount: new Money(_.minimumAmount.value),
        maxAmount: _.maximumAmount ? new Money(_.maximumAmount.value) : undefined,
        images: [
          { mimeType: "image/svg+xml", link: _.image.svg },
          { mimeType: "image/png", link: _.image.size2x }
        ]
      })
    );
    return { methods, isLive: this.config.apiKey.startsWith("live_") };
  }

  async startPayment(request: PSPRequest): Promise<PSPPayResult<MollieDriverPayMeta>> {
    const createCall: Parameters<MollieClient["payments"]["create"]>[0] = {
      amount: {
        value: request.toPay.format({ minDecimals: 2, decimalSeparator: '.', thousandsSeparator: '' }),
        currency: 'EUR'
      },
      description: request.orderId,
      redirectUrl: request.returnUrl,
      webhookUrl: request.pushUrl,
      metadata: {
        paymentId: request.paymentId
      },
      method: request.method as PaymentMethod,
      idempotencyKey: request.paymentId,
      locale: (request.lang === "nl" ? "nl_NL" : "en_US") as Locale,
      lines: []
    };
    for (const field of ["billingAddress", "shippingAddress"] as const)
      if (request[field]?.street && request[field]?.city) {
        createCall[field] = {
          streetAndNumber: (request[field].street + ' ' + request[field].houseNumber).trim(),
          postalCode: request[field].zip,
          city: request[field].city,
          country: request[field].country,
        };
      }

    if (requiresOrderLines.includes(request.method as PaymentMethod)) { //only add if required, eg it breaks partial payments
      for (const line of request.orderLines || []) {
        //Even though the API spec says 'The unit price can be zero in case of free items.'
        //we're seeing 'Line item 3 is invalid. The 'unitPrice.value' field has an invalid value' for a 0 line
        // if (Money.cmp(line.lineTotal, Money.fromNumber(0)) === 0)
        // continue;

        createCall.lines!.push({
          /* PaymentLineType Possible values: physical digital shipping_fee discount store_credit gift_card surcharge tip (default: physical)
            TODO: detect digital items? */
          type: (Money.cmp(line.lineTotal, Money.fromNumber(0)) < 0 ? "discount" :
            line.type === "shipping" ? "shipping_fee" : line.type === "payment" ? "surcharge" : "physical") as PaymentLineType,
          description: line.title,
          quantity: line.quantity,
          totalAmount: { currency: "EUR", value: line.lineTotal.format({ minDecimals: 2, decimalSeparator: '.', thousandsSeparator: '' }) },
          unitPrice: { currency: "EUR", value: Money.divide(line.lineTotal, Money.fromNumber(line.quantity || 1)).format({ minDecimals: 2, decimalSeparator: '.', thousandsSeparator: '' }) },
        });
      }
    }

    if (request.customerId)
      createCall.customerId = request.customerId;

    for (const field of ["billingAddress", "shippingAddress"] as const)
      if (createCall[field]) {
        if (request.email)
          createCall[field].email = request.email;
        if (request.lastName)
          createCall[field].familyName = request.lastName;
        if (request.firstName)
          createCall[field].givenName = request.firstName;
      }


    try {
      const payment = await this.mollieClient.payments.create(createCall);
      const meta: MollieDriverPayMeta = {
        paymentId: payment.id,
        status: payment.status,
        statusReason: payment.statusReason
      };
      logDebug("psp_mollie:payment", { createCall, meta });

      return {
        navigateTo: { type: "redirect", url: payment._links.checkout?.href || '' },
        paymentMetadata: meta
      };
    } catch (e) {
      logDebug("psp_mollie:failure", { createCall, e });
      throw e;
    }
  }

  async checkStatus(paymeta: MollieDriverPayMeta): Promise<PSPCheckResult> {
    const status = await this.mollieClient.payments.get(paymeta.paymentId);
    logDebug("psp_mollie:checkstatus", { paymeta, status });

    if (status.status === "paid")
      return { setStatus: "approved" };
    if (status.status === "expired" || status.status === "failed" || status.status === "canceled")
      return { setStatus: "failed" };

    return {};
  }
}
