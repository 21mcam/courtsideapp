// Stripe client wrapper.
//
// The whole codebase imports `getStripe()` from here instead of `new
// Stripe(...)` directly. Two reasons:
//
//   1. Single source of API key + version pinning.
//   2. Tests run with `STRIPE_TEST_MODE=1`, which returns a hand-rolled
//      fake that resolves immediately without network. Routes that
//      verify webhook signatures still use the *real* Stripe SDK
//      method `Stripe.webhooks.constructEvent` — it's purely local
//      HMAC math, no API call, so tests sign with a known secret.
//
// As we add slices we extend the fake's surface area. Anything we
// don't fake yet will throw `TypeError` in tests, which is the right
// failure mode — forces us to fake what we use.

import Stripe from 'stripe';

let _stripe = null;

export function getStripe() {
  if (process.env.STRIPE_TEST_MODE === '1') {
    return testFake();
  }
  if (!_stripe) {
    if (!process.env.STRIPE_SECRET_KEY) {
      throw new Error('STRIPE_SECRET_KEY not configured');
    }
    _stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
      apiVersion: '2024-11-20.acacia',
    });
  }
  return _stripe;
}

// ---------- test fake ----------
//
// In-memory stores keyed by acct id (and per-account for products /
// prices to mirror Connect's per-account isolation). Each call mutates
// the store so tests can drive simulations:
//   * __setAccountState(id, { details_submitted: true, ... })
//   * Inspect created products/prices via __getProductsForAccount(acct).
const _fakeAccounts = new Map();
const _fakeProducts = new Map();        // `${acct}:${productId}` → product
const _fakePrices = new Map();          // `${acct}:${priceId}` → price
const _fakeCustomers = new Map();       // `${acct}:${customerId}` → customer
const _fakeCheckoutSessions = new Map();// `${acct}:${sessionId}` → session
const _fakeSubscriptions = new Map();   // `${acct}:${subId}` → subscription
const _fakeRefunds = new Map();         // `${acct}:${refundId}` → refund

// Local-dev affordance: pre-register fully-onboarded fake accounts at
// boot so a seeded tenant's walk-in checkout works against the fake
// without a test driving __setAccountState first. Comma-separated
// account ids; only meaningful alongside STRIPE_TEST_MODE=1.
if (process.env.STRIPE_FAKE_ACCOUNTS) {
  for (const id of process.env.STRIPE_FAKE_ACCOUNTS.split(',')) {
    const acct = id.trim();
    if (!acct) continue;
    _fakeAccounts.set(acct, {
      id: acct,
      details_submitted: true,
      charges_enabled: true,
      payouts_enabled: true,
    });
  }
}

export function __resetStripeFake() {
  _fakeAccounts.clear();
  _fakeProducts.clear();
  _fakePrices.clear();
  _fakeCustomers.clear();
  _fakeCheckoutSessions.clear();
  _fakeSubscriptions.clear();
  _fakeRefunds.clear();
}

export function __getRefundsForAccount(acct) {
  return Array.from(_fakeRefunds.entries())
    .filter(([k]) => k.startsWith(`${acct}:`))
    .map(([, v]) => v);
}

export function __getCheckoutSession(acct, sessionId) {
  return _fakeCheckoutSessions.get(`${acct}:${sessionId}`) ?? null;
}

export function __setAccountState(id, patch) {
  const cur = _fakeAccounts.get(id) ?? {};
  _fakeAccounts.set(id, { ...cur, ...patch });
}

export function __getAccount(id) {
  return _fakeAccounts.get(id) ?? null;
}

export function __getProductsForAccount(acct) {
  return Array.from(_fakeProducts.entries())
    .filter(([k]) => k.startsWith(`${acct}:`))
    .map(([, v]) => v);
}

export function __getPricesForAccount(acct) {
  return Array.from(_fakePrices.entries())
    .filter(([k]) => k.startsWith(`${acct}:`))
    .map(([, v]) => v);
}

export function __getPrice(acct, priceId) {
  return _fakePrices.get(`${acct}:${priceId}`) ?? null;
}

export function __getProduct(acct, productId) {
  return _fakeProducts.get(`${acct}:${productId}`) ?? null;
}

// Slice 4a additions: simulate a Checkout Session "completing".
// Behavior depends on mode:
//   * subscription → spawn a fake subscription on the connected
//     account; session.subscription points at it.
//   * payment → mint a payment_intent id; session.payment_intent
//     points at it. amount_total is already on the session row.
// Tests use this to drive the post-checkout webhook flow.
export function __completeCheckoutSession(acct, sessionId, opts = {}) {
  const session = _fakeCheckoutSessions.get(`${acct}:${sessionId}`);
  if (!session) {
    throw new Error(`fake stripe: no checkout session ${sessionId} on ${acct}`);
  }
  session.status = 'complete';

  if (session.mode === 'subscription') {
    const subId = `sub_test_${Math.random().toString(36).slice(2, 10)}`;
    const now = Math.floor(Date.now() / 1000);
    const subscription = {
      id: subId,
      customer: session.customer,
      status: 'active',
      current_period_start: now,
      current_period_end: now + 30 * 24 * 60 * 60,
      cancel_at_period_end: false,
      items: { data: [{ price: { id: session.line_items[0]?.price } }] },
      metadata: { ...session.metadata, ...(opts.metadata ?? {}) },
    };
    _fakeSubscriptions.set(`${acct}:${subId}`, subscription);
    session.subscription = subId;
    return { session, subscription };
  }

  // mode === 'payment' (walk-in / one-off booking)
  const piId = `pi_test_${Math.random().toString(36).slice(2, 10)}`;
  session.payment_intent = piId;
  session.payment_status = 'paid';
  return { session, payment_intent: piId };
}

export function __getSubscriptionsForAccount(acct) {
  return Array.from(_fakeSubscriptions.entries())
    .filter(([k]) => k.startsWith(`${acct}:`))
    .map(([, v]) => v);
}

// Helper: sum up unit_amount * quantity across line_items. Stripe
// Checkout sessions in mode='payment' expose amount_total once the
// session completes; we precompute it here for the fake.
function computeAmountTotal(lineItems) {
  let total = 0;
  for (const li of lineItems) {
    const unit = li.price_data?.unit_amount ?? 0;
    const qty = li.quantity ?? 1;
    total += unit * qty;
  }
  return total;
}

// Helper: pull stripeAccount from the per-call options. Connect calls
// pass `{ stripeAccount: 'acct_xxx' }` as the second arg; calls
// without it run on the platform account.
function acctFromOptions(opts) {
  if (!opts?.stripeAccount) {
    const err = new Error(
      'fake stripe: products/prices.create requires stripeAccount option (Connect)',
    );
    err.statusCode = 400;
    throw err;
  }
  if (!_fakeAccounts.has(opts.stripeAccount)) {
    const err = new Error(`fake stripe: unknown account ${opts.stripeAccount}`);
    err.statusCode = 404;
    throw err;
  }
  return opts.stripeAccount;
}

// Calls WITHOUT { stripeAccount } run on the platform's own account
// (platform billing: tenants paying Courtside). The fake buckets
// those under a reserved pseudo-account key so per-account isolation
// still holds. Only the objects platform billing actually uses accept
// this — products/prices stay Connect-strict via acctFromOptions.
export const FAKE_PLATFORM_ACCOUNT = '_platform';

function acctOrPlatform(opts) {
  if (!opts?.stripeAccount) return FAKE_PLATFORM_ACCOUNT;
  return acctFromOptions(opts);
}

function testFake() {
  return {
    // webhooks.constructEvent is purely local HMAC math — no API
    // call. Use the real Stripe SDK static method here so signing +
    // verifying behave identically to production. Tests sign with
    // Stripe.webhooks.generateTestHeaderString and the controller
    // verifies through this same code path.
    webhooks: Stripe.webhooks,
    // Accounts v2 goes through rawRequest (the pinned SDK has no typed
    // v2.core.accounts). Only the two paths onboarding uses are faked.
    async rawRequest(method, path, params) {
      if (method === 'POST' && path === '/v2/core/accounts') {
        const id = `acct_test_${Math.random().toString(36).slice(2, 10)}`;
        _fakeAccounts.set(id, {
          id,
          type: 'standard',
          email: params?.contact_email ?? null,
          country: (params?.identity?.country ?? 'us').toUpperCase(),
          dashboard: params?.dashboard ?? null,
          configuration: params?.configuration ?? null,
          metadata: params?.metadata ?? {},
          details_submitted: false,
          charges_enabled: false,
          payouts_enabled: false,
        });
        return { id, object: 'v2.core.account' };
      }
      if (method === 'POST' && path === '/v2/core/account_links') {
        const account = params?.account;
        const ob = params?.use_case?.account_onboarding;
        if (!account || !_fakeAccounts.has(account) || !ob?.refresh_url) {
          const err = new Error('Invalid request for /v2/core/account_links');
          err.statusCode = 400;
          throw err;
        }
        return {
          object: 'v2.core.account_link',
          account,
          url: `https://stripe.example/onboard/${account}?return=${encodeURIComponent(ob.return_url ?? '')}`,
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        };
      }
      throw new TypeError(`fake stripe: rawRequest ${method} ${path} not faked`);
    },
    accounts: {
      async create(params) {
        const id = `acct_test_${Math.random().toString(36).slice(2, 10)}`;
        const row = {
          id,
          type: params?.type ?? 'standard',
          email: params?.email ?? null,
          country: params?.country ?? 'US',
          details_submitted: false,
          charges_enabled: false,
          payouts_enabled: false,
        };
        _fakeAccounts.set(id, row);
        return row;
      },
      async retrieve(id) {
        const row = _fakeAccounts.get(id);
        if (!row) {
          const err = new Error(`No such account: ${id}`);
          err.code = 'resource_missing';
          err.statusCode = 404;
          throw err;
        }
        return row;
      },
    },
    accountLinks: {
      async create(params) {
        const account = params?.account;
        if (!account || !_fakeAccounts.has(account)) {
          const err = new Error('Invalid account for accountLinks.create');
          err.statusCode = 400;
          throw err;
        }
        return {
          url: `https://stripe.example/onboard/${account}?return=${encodeURIComponent(params?.return_url ?? '')}`,
          expires_at: Math.floor(Date.now() / 1000) + 300,
        };
      },
    },
    products: {
      async create(params, opts) {
        const acct = acctFromOptions(opts);
        const id = `prod_test_${Math.random().toString(36).slice(2, 10)}`;
        const row = {
          id,
          name: params?.name,
          description: params?.description ?? null,
          metadata: params?.metadata ?? {},
          active: params?.active ?? true,
          stripe_account: acct, // for test introspection only
        };
        _fakeProducts.set(`${acct}:${id}`, row);
        return row;
      },
      async update(id, params, opts) {
        const acct = acctFromOptions(opts);
        const row = _fakeProducts.get(`${acct}:${id}`);
        if (!row) {
          const err = new Error(`No such product: ${id}`);
          err.code = 'resource_missing';
          err.statusCode = 404;
          throw err;
        }
        if (params?.name !== undefined) row.name = params.name;
        if (params?.description !== undefined) row.description = params.description;
        if (params?.active !== undefined) row.active = params.active;
        if (params?.metadata !== undefined) {
          row.metadata = { ...row.metadata, ...params.metadata };
        }
        return row;
      },
    },
    customers: {
      async create(params, opts) {
        const acct = acctOrPlatform(opts);
        const id = `cus_test_${Math.random().toString(36).slice(2, 10)}`;
        const row = {
          id,
          email: params?.email ?? null,
          metadata: params?.metadata ?? {},
          stripe_account: acct,
        };
        _fakeCustomers.set(`${acct}:${id}`, row);
        return row;
      },
    },
    billingPortal: {
      sessions: {
        async create(params, opts) {
          const acct = acctOrPlatform(opts);
          if (!params?.customer) {
            const err = new Error('fake stripe: customer required for portal session');
            err.statusCode = 400;
            throw err;
          }
          if (!_fakeCustomers.has(`${acct}:${params.customer}`)) {
            const err = new Error(`fake stripe: unknown customer ${params.customer}`);
            err.statusCode = 404;
            throw err;
          }
          const id = `bps_test_${Math.random().toString(36).slice(2, 10)}`;
          return {
            id,
            customer: params.customer,
            return_url: params.return_url,
            url: `https://stripe.example/billing-portal/${id}`,
            stripe_account: acct,
          };
        },
      },
    },
    checkout: {
      sessions: {
        async create(params, opts) {
          const acct = acctOrPlatform(opts);
          if (params?.mode !== 'subscription' && params?.mode !== 'payment') {
            const err = new Error(
              `fake stripe: only mode='subscription' | 'payment' faked, got ${params?.mode}`,
            );
            err.statusCode = 400;
            throw err;
          }
          // subscription mode requires a customer; payment mode allows
          // a fresh email-only checkout (Stripe creates a customer on
          // demand). Walk-in flow uses email-only.
          if (params.mode === 'subscription') {
            if (!params?.customer) {
              const err = new Error('fake stripe: customer required for subscription mode');
              err.statusCode = 400;
              throw err;
            }
            if (!_fakeCustomers.has(`${acct}:${params.customer}`)) {
              const err = new Error(`fake stripe: unknown customer ${params.customer}`);
              err.statusCode = 404;
              throw err;
            }
          }
          const id = `cs_test_${Math.random().toString(36).slice(2, 10)}`;
          const row = {
            id,
            mode: params.mode,
            status: 'open',
            customer: params.customer ?? null,
            customer_email: params.customer_email ?? null,
            line_items: params.line_items ?? [],
            amount_total: computeAmountTotal(params.line_items ?? []),
            success_url: params.success_url,
            cancel_url: params.cancel_url,
            metadata: params.metadata ?? {},
            expires_at:
              params.expires_at ??
              Math.floor(Date.now() / 1000) + 24 * 60 * 60, // Stripe default: 24h
            url: `https://stripe.example/checkout/${id}`,
            stripe_account: acct,
          };
          _fakeCheckoutSessions.set(`${acct}:${id}`, row);
          return row;
        },
      },
    },
    refunds: {
      // Full refund by payment_intent (the only shape the app uses).
      // Mirrors Stripe: refunding an already-fully-refunded payment
      // throws code 'charge_already_refunded'.
      async create(params, opts) {
        const acct = acctFromOptions(opts);
        if (!params?.payment_intent) {
          const err = new Error(
            'fake stripe: refunds.create requires payment_intent',
          );
          err.statusCode = 400;
          throw err;
        }
        const already = Array.from(_fakeRefunds.entries()).some(
          ([k, v]) =>
            k.startsWith(`${acct}:`) &&
            v.payment_intent === params.payment_intent,
        );
        if (already) {
          const err = new Error(
            `Charge for payment intent ${params.payment_intent} has already been refunded.`,
          );
          err.code = 'charge_already_refunded';
          err.statusCode = 400;
          throw err;
        }
        const id = `re_test_${Math.random().toString(36).slice(2, 10)}`;
        const row = {
          id,
          payment_intent: params.payment_intent,
          amount: params.amount ?? null, // null = full refund
          status: 'succeeded',
          stripe_account: acct,
        };
        _fakeRefunds.set(`${acct}:${id}`, row);
        return row;
      },
    },
    prices: {
      async create(params, opts) {
        const acct = acctFromOptions(opts);
        if (!params?.product) {
          const err = new Error('fake stripe: prices.create requires product');
          err.statusCode = 400;
          throw err;
        }
        if (!_fakeProducts.has(`${acct}:${params.product}`)) {
          const err = new Error(
            `fake stripe: product ${params.product} not on account ${acct}`,
          );
          err.statusCode = 404;
          throw err;
        }
        const id = `price_test_${Math.random().toString(36).slice(2, 10)}`;
        const row = {
          id,
          product: params.product,
          unit_amount: params.unit_amount,
          currency: params.currency ?? 'usd',
          recurring: params.recurring ?? null,
          active: params.active ?? true,
          metadata: params.metadata ?? {},
          stripe_account: acct,
        };
        _fakePrices.set(`${acct}:${id}`, row);
        return row;
      },
      async retrieve(id, opts) {
        const acct = acctFromOptions(opts);
        const row = _fakePrices.get(`${acct}:${id}`);
        if (!row) {
          const err = new Error(`No such price: ${id}`);
          err.code = 'resource_missing';
          err.statusCode = 404;
          throw err;
        }
        return row;
      },
      // Stripe Prices are immutable except for `active` (archiving)
      // and metadata — mirror that.
      async update(id, params, opts) {
        const acct = acctFromOptions(opts);
        const row = _fakePrices.get(`${acct}:${id}`);
        if (!row) {
          const err = new Error(`No such price: ${id}`);
          err.code = 'resource_missing';
          err.statusCode = 404;
          throw err;
        }
        if (params?.unit_amount !== undefined) {
          const err = new Error('fake stripe: prices are immutable (only active/metadata)');
          err.statusCode = 400;
          throw err;
        }
        if (params?.active !== undefined) row.active = params.active;
        if (params?.metadata !== undefined) {
          row.metadata = { ...row.metadata, ...params.metadata };
        }
        return row;
      },
    },
  };
}
