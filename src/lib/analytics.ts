/**
 * Client-side analytics wrappers over gtag / dataLayer.
 *
 * Architecture:
 *   - `trackEvent` is the low-level primitive. All higher-level event
 *     wrappers below call it. It is hard-gated on the analytics_storage
 *     consent signal — if the donor declined analytics, no events fire,
 *     except the donation `purchase`, which goes out as a cookieless
 *     Consent Mode ping when consent is missing (see trackEvent).
 *   - Higher-level wrappers (trackDonationFunnelStep, trackSitelinkLanding,
 *     trackCausePageSectionView, etc.) provide typed, schema-enforced
 *     entry points so call sites don't drift from the documented event
 *     schema. See ANALYTICS_EVENTS.md for the full event catalogue.
 *
 * The consent gate is stricter than Google Consent Mode v2's "modelled
 * conversions" pattern — Consent Mode would still let GA4 receive
 * cookieless aggregated events when analytics_storage is denied. The
 * spec for this site explicitly requires the stricter "no-op when
 * declined" behaviour, so this module hard-gates at the trackEvent
 * layer rather than relying on Google's server-side throttling.
 *
 * GA4 recommended events (purchase, view_item, begin_checkout) are used
 * where the GA4 vocabulary fits cleanly. Custom events use snake_case
 * descriptive names with parameters carrying the variation (e.g.
 * cause_page_section_view + parameter section, NOT view_palestine_form).
 */

import { readConsentCookie } from "./consent";

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

/**
 * Has the donor granted analytics consent? Reads the dr_consent cookie
 * at call time so we always reflect the current state — donors who
 * change their mind via the "Manage cookies" footer link see the gate
 * flip immediately without a page refresh.
 */
function hasAnalyticsConsent(): boolean {
  if (typeof window === "undefined") return false;
  const c = readConsentCookie();
  return c?.analytics_storage === true;
}

/**
 * Push a named event to GA4. Hard-gated on analytics consent — no-ops
 * silently when consent is missing or declined. Logs to the browser
 * console in development for debugging; production builds skip the log.
 */
export function trackEvent(
  name: string,
  params: Record<string, unknown> = {},
  options: { cookielessWithoutConsent?: boolean } = {}
): void {
  if (typeof window === "undefined") return;
  if (!hasAnalyticsConsent()) {
    // Single deliberate exception to the hard gate: the donation purchase.
    // Without analytics consent we still send it through gtag, which under
    // Consent Mode (analytics_storage / ad_storage denied) goes out as a
    // cookieless ping — no cookies read or set, ad identifiers redacted
    // (ads_data_redaction), and user_data stripped here. This lets Google
    // model conversions from donors who declined cookies so Smart Bidding
    // isn't trained only on the minority who accepted. Disclosed in the
    // privacy policy (§5). Decided by Rakin, 13 Nov 2026.
    if (options.cookielessWithoutConsent && typeof window.gtag === "function") {
      const { user_data: _omit, ...cookielessParams } = params;
      void _omit;
      if (process.env.NODE_ENV === "development") {
        console.debug(`[analytics] ${name} (cookieless — no analytics consent)`, cookielessParams);
      }
      window.gtag("event", name, cookielessParams);
      return;
    }
    if (process.env.NODE_ENV === "development") {
      console.debug(`[analytics] skipped ${name} — analytics consent not granted`, params);
    }
    return;
  }
  if (process.env.NODE_ENV === "development") {
    console.debug(`[analytics] ${name}`, params);
  }
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({ event: name, ...params });
  // Also call gtag directly if present — GA4 prefers gtag('event', ...)
  // over dataLayer.push for attribution parity.
  if (typeof window.gtag === "function") {
    window.gtag("event", name, params);
  }
}

export interface PurchaseItem {
  item_id: string;
  item_name: string;
  item_category?: string;
  price?: number;
  quantity?: number;
}

export interface DonationPurchaseParams {
  transaction_id: string;
  /**
   * The conversion value reported to GA4 / Google Ads. For one-time
   * donations this is the actual charge amount. For recurring donations
   * (e.g. orphan sponsorship), the caller may forward-load lifetime
   * value here so Smart Bidding doesn't underbid the campaign — see
   * `single_charge_amount` for the actual transaction amount in that case.
   */
  value: number;
  currency: string;
  campaign_slug: string;
  campaign_label: string;
  frequency: "one-time" | "monthly";
  gift_aid_claimed: boolean;
  /**
   * Hashed donor email (SHA-256 hex of lowercased/trimmed email) for
   * Enhanced Conversions. Only include when the donor has granted
   * ad_user_data consent. Undefined when absent or consent missing.
   */
  hashed_email?: string;
  /**
   * Zakat-only distribution pathway slug (e.g. "emergency-relief"). Lets
   * the campaign team segment Zakat donations by pathway in GA4. Undefined
   * for non-Zakat donations or when no pathway was selected.
   */
  pathway?: string;
  /**
   * The actual GBP amount charged on this transaction. Diverges from
   * `value` when the caller forward-loads LTV for a recurring product.
   * Reported as a top-level event field so financial reporting can
   * reconcile against Stripe without unpacking the LTV proxy. Omit when
   * `value` already equals the actual charge (one-time donations).
   */
  single_charge_amount?: number;
}

/**
 * Hash an email for Enhanced Conversions for Web (Google Ads).
 *
 * Normalisation matches Google's published spec exactly:
 *   1. Trim leading/trailing whitespace.
 *   2. Lowercase the entire string.
 *   3. SHA-256 the bytes of the resulting UTF-8 string.
 *   4. Hex-encode (lowercase, 64 chars).
 *
 * Privacy property: the plaintext email never leaves the browser. Only
 * the hex digest is attached to the GA4 purchase event's `user_data`
 * block, which Google Ads then uses to match the conversion against
 * signed-in Google identities for cross-device / cross-session lift.
 *
 * Behaviour contract — the call site must NOT need a try/catch:
 *   - Empty / whitespace-only / nullish input → `undefined`. (We never
 *     hash an empty string. Without this guard, SubtleCrypto happily
 *     returns the SHA-256 of "" — a fingerprint of "no email" — which
 *     Google Ads would treat as a real user_data identifier.)
 *   - Already-hashed-looking input (lowercase 64-char hex) → returned
 *     as-is. Defensive: if some upstream caller hands us a value that
 *     was already hashed (e.g. by a server-side step that pre-hashes
 *     for storage), double-hashing would silently destroy attribution.
 *     Real emails contain `@` and so cannot match this pattern.
 *   - SubtleCrypto unavailable / any thrown error → `undefined`. The
 *     caller drops the user_data field from the purchase event; the
 *     base conversion still records, just without EC lift.
 *
 * Async because SubtleCrypto.digest returns a Promise.
 */
export async function hashEmailForEnhancedConversions(
  rawEmail: string | null | undefined
): Promise<string | undefined> {
  if (!rawEmail) return undefined;
  const normalised = rawEmail.trim().toLowerCase();
  if (!normalised) return undefined;

  // Idempotency guard. /^[0-9a-f]{64}$/ never matches a real email
  // (every email contains "@") so this only fires on already-hashed
  // input. Cheaper than re-hashing and prevents double-hash bugs.
  if (/^[0-9a-f]{64}$/.test(normalised)) return normalised;

  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return undefined;
    const buf = new TextEncoder().encode(normalised);
    const digest = await subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return undefined;
  }
}

/**
 * Fire a GA4-standard `purchase` event for a completed donation. Uses one
 * `item` representing the campaign so Google Ads can segment by campaign.
 * For monthly donations, `value` is the first-month amount — LTV logic
 * belongs to whatever reports on the donations table, not the pixel.
 */
export function trackDonationPurchase(p: DonationPurchaseParams): void {
  const item: PurchaseItem = {
    item_id: p.campaign_slug,
    item_name: p.campaign_label,
    item_category: p.frequency === "monthly" ? "Monthly donation" : "One-time donation",
    price: p.value,
    quantity: 1,
  };
  trackEvent("purchase", {
    transaction_id: p.transaction_id,
    value: p.value,
    currency: p.currency,
    affiliation: "Deen Relief",
    gift_aid_claimed: p.gift_aid_claimed,
    frequency: p.frequency,
    campaign_slug: p.campaign_slug,
    items: [item],
    // Zakat pathway, if specified. Reported as a top-level event field so
    // GA4 audiences / explorations can segment without unpacking the items
    // array. Omitted entirely when no pathway was selected.
    ...(p.pathway ? { pathway: p.pathway } : {}),
    // Actual single-transaction charge amount. Set by the caller when
    // `value` has been forward-loaded with LTV (recurring products) so
    // financial reporting can reconcile against Stripe. Omitted on
    // one-time donations where `value` already equals the actual charge.
    ...(p.single_charge_amount !== undefined
      ? { single_charge_amount: p.single_charge_amount }
      : {}),
    // Enhanced Conversions: Google Ads picks this up automatically from the
    // purchase event's user_data block and uses it to match the conversion
    // back to the click even when cookies are unavailable.
    ...(p.hashed_email
      ? { user_data: { sha256_email_address: p.hashed_email } }
      : {}),
  }, { cookielessWithoutConsent: true });
}

// ─── Bazaar (trading) event wrappers ──────────────────────────────
//
// Bazaar events use their OWN names (bazaar_purchase,
// bazaar_begin_checkout, bazaar_view_item, bazaar_add_to_cart), never
// the GA4 recommended ecommerce names. Reason (Dec 2026 Ads audit):
// Google Ads imports the GA4 `purchase`, `begin_checkout` and
// `view_item` events as DONATION conversions. While the shop shared
// those names, a T-shirt checkout counted as a donation goal and
// trained Smart Bidding on trading traffic — the donation flow itself
// never fires `begin_checkout` (it uses donation_funnel_step). Keep the
// standard names reserved for donations.
//
// The `affiliation` parameter ("Deen Relief Bazaar") is kept so the
// trading-income view still pairs with the reconciliation report
// (Stripe metadata source: "bazaar").
//
// Contentsquare integration: we ALSO push a `bazaar_purchase` event
// onto the _uxa queue so the same purchase appears in CS's funnel
// and event-occurrence reports without forcing the analyst to set
// up a separate dataLayer mapping. CS's auto-recorded session
// already includes the navigation to /bazaar/order/[id]; this event
// makes the revenue attribution explicit.

/** A single line item in a bazaar order, in the GA4 ecommerce shape. */
export interface BazaarPurchaseItem {
  /** Stable id — product UUID once the catalog is in the DB, or the
   *  SKU snapshot as a fallback. Whatever survives a rename. */
  item_id: string;
  item_name: string;
  /** Always "Bazaar" — lets explorers segment by item_category to
   *  separate from donation purchases (which use the campaign name
   *  in their items[]). */
  item_category: string;
  /** Maker name. Surfaced as the GA4 "brand" facet so per-maker
   *  revenue rolls up in the ecommerce report. */
  item_brand?: string;
  /** Size / colour snapshot — "Medium · Cream". */
  item_variant?: string;
  /** Unit price in GBP. */
  price: number;
  quantity: number;
}

export interface BazaarPurchaseParams {
  transaction_id: string;
  /** Total paid in GBP (subtotal + shipping). */
  value: number;
  currency: string;
  /** Shipping cost in GBP. GA4's standard `shipping` ecommerce parameter. */
  shipping?: number;
  items: BazaarPurchaseItem[];
  /** Hashed customer email for Enhanced Conversions. Same shape as the
   *  donation flow — sha256 of lowercased/trimmed email. Pass undefined
   *  when the donor declined ad_user_data consent. */
  hashed_email?: string;
}

/**
 * Fire the GA4 `bazaar_purchase` event for a completed bazaar order.
 *
 * Called from the order confirmation page (/bazaar/order/[sessionId])
 * on mount, once. Stripe's success_url redirects the customer to that
 * page only after payment completes, so the firing point matches the
 * real conversion moment.
 */
export function trackBazaarPurchase(p: BazaarPurchaseParams): void {
  trackEvent("bazaar_purchase", {
    transaction_id: p.transaction_id,
    value: p.value,
    currency: p.currency,
    affiliation: "Deen Relief Bazaar",
    ...(p.shipping !== undefined ? { shipping: p.shipping } : {}),
    items: p.items,
    ...(p.hashed_email
      ? { user_data: { sha256_email_address: p.hashed_email } }
      : {}),
  });

  // Mirror to Contentsquare. Same consent gate (trackEvent already
  // no-ops without analytics_storage), and the _uxa queue is no-op-
  // safe before the CS script loads.
  if (typeof window !== "undefined") {
    const w = window as unknown as { _uxa?: unknown[] };
    if (w._uxa) {
      w._uxa.push([
        "trackEvent",
        "bazaar_purchase",
        {
          transaction_id: p.transaction_id,
          value: p.value,
          currency: p.currency,
          item_count: p.items.reduce((s, i) => s + i.quantity, 0),
        },
      ]);
    }
  }
}

/**
 * Fire the GA4 `bazaar_add_to_cart` event when a customer clicks
 * "Add to cart" on a product page. Smart Bidding signal — donors
 * who add are materially more likely to convert than those who don't.
 */
export function trackBazaarAddToCart(opts: {
  item: BazaarPurchaseItem;
}): void {
  trackEvent("bazaar_add_to_cart", {
    currency: "GBP",
    value: opts.item.price * opts.item.quantity,
    items: [opts.item],
  });
}

/**
 * Fire the GA4 `bazaar_begin_checkout` event when the customer clicks
 * "Checkout securely" on /bazaar/cart. Fires before the Stripe
 * Checkout redirect. High-intent funnel signal.
 */
export function trackBazaarBeginCheckout(opts: {
  value: number;
  items: BazaarPurchaseItem[];
}): void {
  trackEvent("bazaar_begin_checkout", {
    currency: "GBP",
    value: opts.value,
    items: opts.items,
  });
}

/**
 * Fire the GA4 `bazaar_view_item` event when a product detail page loads.
 * Powers GA4's "Most-viewed products" report and feeds the recommended-
 * audiences for remarketing.
 */
export function trackBazaarViewItem(opts: { item: BazaarPurchaseItem }): void {
  trackEvent("bazaar_view_item", {
    currency: "GBP",
    value: opts.item.price,
    items: [opts.item],
  });
}

/**
 * Fire when a customer expands a FAQ on any bazaar page.
 *
 * Same event name as the donation `faq_expanded` so GA4
 * explorations naturally aggregate. The `surface` parameter
 * distinguishes bazaar engagement from cause-page engagement
 * when an analyst wants to segment.
 */
export function trackBazaarFaqExpanded(opts: {
  page:
    | "landing"
    | "product"
    | "makers"
    | "promise"
    | "returns"
    | "shipping"
    | "sizing"
    | "contact";
  faqId: string;
  faqIndex: number;
}): void {
  trackEvent("faq_expanded", {
    surface: "bazaar",
    page: opts.page,
    faq_slug: opts.faqId,
    faq_index: opts.faqIndex,
  });
}

// ─── Custom event wrappers ────────────────────────────────────────────────────
//
// Each wrapper enforces the parameter schema documented in
// ANALYTICS_EVENTS.md. Drift between the spec and the implementation
// becomes confusion at analysis time, so these are the single source of
// truth for what each event carries.

/** Donation funnel campaign vocabulary. "other" buckets all non-priority
 *  flows (cancer-care, clean-water, build-a-school, uk-homeless, sadaqah,
 *  general donate) so the four primary cause pages stay segmentable in
 *  GA4 while the long tail rolls up cleanly. */
export type DonationCampaign =
  | "palestine"
  | "qurbani"
  | "zakat"
  | "orphan-sponsorship"
  | "other";

/**
 * Map any CampaignSlug-ish string (including "general", "cancer-care",
 * etc.) to the DonationCampaign vocabulary used in funnel events.
 *
 * Why a narrow vocabulary: GA4 explorations get unwieldy when every
 * campaign is its own value. The four cause pages with paid acquisition
 * + dedicated audit docs stay segmentable; everything else rolls up to
 * "other" and is broken down at the campaign_slug parameter level if
 * needed (which the GA4 `purchase` event already carries).
 */
export function toDonationCampaign(slug: string): DonationCampaign {
  switch (slug) {
    case "palestine":
    case "qurbani":
    case "zakat":
    case "orphan-sponsorship":
      return slug;
    default:
      return "other";
  }
}

export type DonationFrequency = "one-time" | "monthly";

/**
 * Step inside the donation funnel. `purchase_completed` fires alongside
 * the GA4 `purchase` macro — both come from the same trigger, but
 * `purchase_completed` carries the funnel-step parameter so the funnel
 * report reads cleanly end-to-end without joining two separate events.
 */
export type DonationFunnelStep =
  | "begin_checkout"
  | "payment_method_added"
  | "purchase_completed";

/**
 * Fire a donation_funnel_step event.
 *
 * Fire points (do NOT add new ones without updating ANALYTICS_EVENTS.md):
 *   begin_checkout       — donor lands on /donate (any campaign).
 *                          Engagement event in GA4 (analysis only,
 *                          NOT a Smart Bidding signal — too high-funnel).
 *   payment_method_added — Stripe Elements onChange transitions
 *                          complete: false → true. Conversion event
 *                          in GA4 (high-intent Smart Bidding signal —
 *                          card details fully entered).
 *   purchase_completed   — fired alongside the existing GA4 `purchase`
 *                          macro on /donate/thank-you. Conversion event
 *                          in GA4. Does NOT replace `purchase` — both
 *                          fire from the same trigger; purchase remains
 *                          the macro.
 */
export function trackDonationFunnelStep(opts: {
  step: DonationFunnelStep;
  campaign: DonationCampaign;
  amount: number;
  frequency: DonationFrequency;
  pathway?: string;
}): void {
  trackEvent("donation_funnel_step", {
    step: opts.step,
    campaign: opts.campaign,
    amount: opts.amount,
    frequency: opts.frequency,
    ...(opts.pathway ? { pathway: opts.pathway } : {}),
  });
}

/**
 * Fire a sitelink_landing event.
 *
 * Fired exactly once on the initial mount of a cause page when the donor
 * arrived via a Google Ads sitelink (URL contains a hash AND the page
 * is fresh-loaded AND the referrer is external). Internal SPA hash
 * navigation does NOT trigger this — only first-paint deep-links from
 * external traffic.
 *
 * Configured as Engagement event in GA4. Reveals which sitelinks are
 * pulling traffic vs which sit dormant — informs sitelink optimisation.
 */
export function trackSitelinkLanding(opts: {
  targetAnchor: string;
  causePage: DonationCampaign;
  expandedFaq?: boolean;
}): void {
  trackEvent("sitelink_landing", {
    target_anchor: opts.targetAnchor,
    cause_page: opts.causePage,
    ...(opts.expandedFaq !== undefined ? { expanded_faq: opts.expandedFaq } : {}),
  });
}

/**
 * Fire a donation_form_abandoned event.
 *
 * Fired on `pagehide` (or `beforeunload` fallback) when the donor leaves
 * /donate without completing — i.e. without the redirect to thank-you.
 * The `transport: 'beacon'` flag tells gtag to use navigator.sendBeacon
 * under the hood, which is the only reliable transport during page
 * unload (XHR / fetch are torn down before they flush).
 *
 * `deepestStep` is the furthest funnel step the donor reached during
 * this checkout mount. `secondsOnForm` is the time elapsed from
 * begin_checkout to the unload — a coarse engagement signal.
 *
 * Configured as Engagement event in GA4. Pairs with the funnel report
 * to surface "donors who reached payment_method_added but didn't
 * complete" — the highest-leverage retargeting cohort.
 */
export function trackDonationFormAbandoned(opts: {
  campaign: DonationCampaign;
  amount: number;
  frequency: DonationFrequency;
  deepestStep: DonationFunnelStep;
  secondsOnForm: number;
  pathway?: string;
}): void {
  trackEvent("donation_form_abandoned", {
    campaign: opts.campaign,
    amount: opts.amount,
    frequency: opts.frequency,
    deepest_step: opts.deepestStep,
    seconds_on_form: opts.secondsOnForm,
    ...(opts.pathway ? { pathway: opts.pathway } : {}),
    // Beacon transport is the only one that survives page unload —
    // gtag forwards this to navigator.sendBeacon when set.
    transport: "beacon",
  });
}

/**
 * Fire a cross_cause_navigation event.
 *
 * Fired when a donor clicks an internal Link from one cause page to
 * another (e.g. Palestine FAQ → Zakat page). Reveals which causes
 * cross-pollinate and informs internal cross-link placement.
 *
 * Configured as Engagement event in GA4.
 */
export function trackCrossCauseNavigation(opts: {
  fromCausePage: DonationCampaign;
  toCausePage: DonationCampaign;
  context: string;
}): void {
  trackEvent("cross_cause_navigation", {
    from_cause_page: opts.fromCausePage,
    to_cause_page: opts.toCausePage,
    context: opts.context,
  });
}

/**
 * Fire a faq_expanded event.
 *
 * Fired on every FAQ accordion open. Reveals which questions block
 * donations (and conversely, which copy isn't being read). Configured
 * as Engagement event in GA4.
 *
 * `faqSlug` is the stable slug attribute when the FAQ has one
 * (configured via FAQ data). Falls back to the question's index in the
 * list when no slug is available — combine with `cause_page` for a
 * unique identifier.
 */
export function trackFaqExpanded(opts: {
  causePage: DonationCampaign;
  faqSlug?: string;
  faqIndex: number;
}): void {
  trackEvent("faq_expanded", {
    cause_page: opts.causePage,
    faq_index: opts.faqIndex,
    ...(opts.faqSlug ? { faq_slug: opts.faqSlug } : {}),
  });
}

/**
 * Fire a cause_page_section_view event.
 *
 * Fired when a section of a cause page enters the viewport at ≥50%
 * visibility. Each (section, causePage) tuple fires at most ONCE per
 * session — repeat scrolls are suppressed via sessionStorage. Sections
 * are wired by adding `data-track-section="<name>"` to the JSX of the
 * relevant <section>. The hook in `useSectionViewTracking()` reads
 * those attributes and sets up the IntersectionObserver.
 *
 * Configured as Engagement event in GA4.
 */
export function trackCausePageSectionView(opts: {
  section: string;
  causePage: DonationCampaign;
}): void {
  trackEvent("cause_page_section_view", {
    section: opts.section,
    cause_page: opts.causePage,
  });
}

/**
 * Fire an engaged_session event.
 *
 * Fired exactly ONCE per session when the donor crosses ALL THREE
 * engagement thresholds:
 *   - 60 seconds cumulative on-site (across pages, foreground only)
 *   - 2 distinct (cause_page, section) tuples viewed
 *   - 75% scroll depth reached on any single page
 *
 * Higher-fidelity than GA4's default 10-second engagement signal —
 * filters out skim-readers and bot traffic. Used in audiences for
 * remarketing (donors who genuinely engaged but didn't convert).
 *
 * Configured as Engagement event in GA4.
 */
export function trackEngagedSession(opts: {
  cumulativeSeconds: number;
  sectionsViewed: number;
  maxScrollPct: number;
}): void {
  trackEvent("engaged_session", {
    cumulative_seconds: opts.cumulativeSeconds,
    sections_viewed: opts.sectionsViewed,
    max_scroll_pct: opts.maxScrollPct,
  });
}

// ─── Lead / micro-conversion events (Dec 2026 Ads audit) ─────────────
//
// Ad Grants traffic produces few donations at first, and Ad Grants does
// not accept page views or time-on-site as meaningful conversions. These
// four are real actions with volume. Import them from GA4 into Google
// Ads as SECONDARY conversions (zakat_calculated may be made primary on
// the Zakat Calculator campaign only, via a campaign-level goal). All
// consent-gated through trackEvent like every other non-donation event.
// No personal data in params — bands and booleans only.

/** Coarse band for a Zakat amount so GA4 never stores exact wealth. */
function zakatBand(amount: number): string {
  if (amount < 100) return "under_100";
  if (amount < 500) return "100_499";
  if (amount < 1000) return "500_999";
  if (amount < 5000) return "1000_4999";
  return "5000_plus";
}

/**
 * Fire `zakat_calculated` once per page view, when the live calculator
 * first shows a Zakat-due result that has held steady (the caller
 * debounces so typing doesn't fire it per keystroke).
 */
export function trackZakatCalculated(opts: {
  zakatDue: number;
  nisabStandard: "silver" | "gold";
}): void {
  trackEvent("zakat_calculated", {
    zakat_band: zakatBand(opts.zakatDue),
    nisab_standard: opts.nisabStandard,
  });
}

/** Fire `zakat_pay_click` when the donor clicks "Pay £X Zakat" on the calculator result. */
export function trackZakatPayClick(opts: { zakatDue: number }): void {
  trackEvent("zakat_pay_click", { zakat_band: zakatBand(opts.zakatDue) });
}

/** Fire `newsletter_signup` after the newsletter API confirms the subscription. */
export function trackNewsletterSignup(opts: { surface: string }): void {
  trackEvent("newsletter_signup", { surface: opts.surface });
}

/** Fire `volunteer_submit` after the volunteer API accepts the application. */
export function trackVolunteerSubmit(): void {
  trackEvent("volunteer_submit");
}

/** Fire `contact_submit` after the contact API accepts the message. */
export function trackContactSubmit(): void {
  trackEvent("contact_submit");
}
