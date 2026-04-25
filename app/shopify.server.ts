import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";

import prisma from "./db.server";

// Plan name exported so we can reference it from loaders/actions
// e.g. billing.require({ plans: [USAGE_PLAN] })
export const USAGE_PLAN = "Affiliate Engine - 5 percent per sale";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October25,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  // @ts-expect-error - Type mismatch between @shopify/shopify-app-react-router@1.2.0
  // and @shopify/shopify-app-session-storage-prisma@8.0.1 (isActive method).
  // This is a known cross-package issue that doesn't affect runtime behavior.
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  // Billing configuration: usage-based plan capped at $100/month.
  // Each referred sale triggers a usage record (5% of the sale) created via
  // billing.createUsageRecord() in the conversion processing flow.
  billing: {
    [USAGE_PLAN]: {
      lineItems: [
        {
          amount: 100,
          currencyCode: "USD",
          interval: BillingInterval.Usage,
          terms: "5 percent commission per referred sale, capped at 100 USD per month",
        },
      ],
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.October25;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;