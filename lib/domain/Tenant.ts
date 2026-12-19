/**
 * Tenant constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/Tenant.ts (kept for the Mongo scripts until the cutover copy).
 */

export type ITenantSettings = {
  timezone: string;
  currency: string;
  currencySymbol?: string;
  currencyPosition: 'before' | 'after'; // e.g., $100 or 100$
  dateFormat: string; // e.g., 'MM/DD/YYYY', 'DD/MM/YYYY'
  timeFormat: '12h' | '24h';
  language: 'en' | 'es';
  numberFormat: {
    decimalSeparator: string; // '.' or ','
    thousandsSeparator: string; // ',' or '.'
    decimalPlaces: number; // 2 for currency
  };
  logo?: string;
  primaryColor?: string;
  secondaryColor?: string;
};

export interface ITenant {
  _id: string;
  name: string;
  subdomain: string; // Unique subdomain identifier
  displayName?: string;
  /** Short code for the clinic's location (2–6 lowercase letters/digits), the first part of eMCR login IDs. Unique. */
  locationCode?: string;
  email?: string;
  phone?: string;
  address?: {
    street?: string;
    city?: string;
    state?: string;
    zipCode?: string;
    country?: string;
  };
  settings?: ITenantSettings;
  /** The medical rep whose referral code the clinic used first (models/RepReferralCode.ts). */
  referral?: {
    codeId: string;
    code: string;
    repId: string;
    at: Date;
  };
  status: 'active' | 'inactive' | 'suspended';
  /** Who DevCom Digital's subscription sales invoices are made out to (blank = clinic name). */
  billingProfile?: {
    registeredName?: string;
    tin?: string;
    address?: string;
    email?: string;
  };
  subscription?: {
    plan?: string;
    status?: 'active' | 'cancelled' | 'expired';
    billingCycle?: 'monthly' | 'yearly';
    expiresAt?: Date;
    renewalAt?: Date;
    /** The order that paid for the current period (see lib/subscription-order.ts). */
    lastOrderId?: string;
    /** Older name of lastOrderId, still read as its fallback. */
    paypalOrderId?: string;
    trialWarningsSent?: number[];
    usageAlertLevels?: Record<string, number>;
    /** Set while the current period was paid by a medical rep (models/ClinicSponsorship.ts). */
    sponsor?: {
      sponsorshipId: string;
      repId: string;
      repName: string;
      company?: string;
    } | null;
    paymentHistory?: Array<{
      transactionId: string;
      orderId: string;
      amount: number;
      currency: string;
      payerEmail?: string;
      plan: string;
      billingCycle: 'monthly' | 'yearly';
      /** Months bought when not a plain month or year (rep sponsorship). */
      months?: number;
      /** The rep sponsorship that paid, if any. */
      sponsorshipId?: string;
      status: 'completed' | 'refunded' | 'failed';
      paidAt: Date;
    }>;
  };
  createdAt: Date;
  updatedAt: Date;
}
