/**
 * Cloudflare Worker entry — the deployable backend + internal viewer. Two auth modes:
 *
 *   STANDALONE mode (internal viewer, behind CF Access): a stored NS service token (`NS_API_TOKEN`
 *     secret) reads ANY domain the token is scoped to. Enables the domain browser. CF Access
 *     authenticates the human at the edge; this Worker trusts requests that reach it. This is the
 *     "local fake-worker + internal viewer" path — start here.
 *
 *   DELEGATED mode (portal injection, later): the portal user's `ns_t` arrives as
 *     `Authorization: Bearer <ns_t>`; jwt.verify() gates it (cached) and reads are scoped to the
 *     token's own domain. No service token involved.
 *
 * Endpoints:
 *   GET /                       → the viewer SPA (standalone mode)
 *   GET /health                 → { ok }
 *   GET /domains                → [{ domain, description }]  (service: all scoped; delegated: just yours)
 *   GET /entities?domain=D      → { dids, users, queues, attendants }  (shallow read)
 *   GET /flow?domain=D&kind&ref&format=json|html|mermaid  → the resolved flow
 *
 * Worker-only (caches / ExecutionContext); NOT in the portable library surface. See REORG.md.
 */

import {
  verify,
  tokenKey,
  assertBareServer,
  NsClient,
  NsWriteClient,
  NsApiError,
  fetchDomainSnapshot,
  listDomains,
  resolveFlow,
  listEntities,
  toMermaid,
  renderGalleryHtml,
  toPrincipal,
  isResellerScope,
  can,
  needsFreshAuth,
  type Principal,
  type FeaturePolicies,
  type CallSensitivity,
  type JwtVerdict,
  type VerdictCache,
  type EntityRef,
} from '@dszp/netsapiens-lib';
import { worstSeverity, type HealthFlag, type Organization, type User } from '@dszp/ringotel-lib';
import { brandAccent, productName, VERSION } from './brand.js';
import { needsSetup, setupHtml } from './setup.js';
import { portalModeHtml } from './portalInfo.js';
import { enrichFlowGraph, ringotelEnabled, orgStatusForDomain, usersStatusForDomain, usersStatusForDomainFresh, orgsStatusForDomains, makeReadClient, makeWriteClient, invalidateDirectory, invalidateOrgUsers, getDirectory, resolveDomainToOrg, parseOverrides, cacheGet, cachePut, CACHE_ORIGIN, INDEX_REFRESH_MIN_INTERVAL, resolveForWrite, buildExtIndex, ringotelDomains, scopeOf, takePrepopLock, releasePrepopLock, connectionsOf, orgidOf, type OrgResolution, type UserAppStatus } from './ringotel.js';
// The eligibility DECISION is the shared engine in the library — one implementation with the SSO worker,
// so the two can't drift. Only this deployment's config parsing is local.
import { evaluateEligibility, type EligUser } from '@dszp/netsapiens-lib';
import { resolveRingotelConfig, ringotelConfigError, prepopArmed, type RingotelConfig } from './eligibility.js';
import { activate, deactivate, resetPassword, repair, isDomainWritable, RingotelWriteError } from './ringotelActivation.js';
import { planDirectoryReconcile, applyDirectoryReconcile, planExtensionReconcile, applyDirectoryPrepop, emptyPlan, type PrepopInput, type ReconcileWriter } from './ringotelPrepop.js';
import { enrichDeviceDetails, nsDeviceDetailsEnabled } from './nsDevices.js';
import { planDomainSweep, type SweepPlan } from './nsOffboard.js';
import {
  parseNsEventsConfig, nsEventsConfigError, verifyEventRequest, decodeEventBatch, diagShape,
  desiredSubscriptions, ownedPrefix, applySubscriptionPlan, planInertCleanup, healthLine,
  sweepScope, isValidEventDomain, isDomainEnabled, NS_EVENTS_PREFIX, locateConnection, type NsEventsConfig,
} from './nsEvents.js';
import { getServiceToken } from './nsIdentity.js';
import { syncIdentity, deactivateAppOnly, deleteAppRecords, repairDeviceForEvent } from './ringotelActivation.js';
import { NsSubscriptionsClient, planSubscriptions } from '@dszp/netsapiens-lib';
import { resolveFeaturePolicies, featuresConfigError, parseSuperadmins, kitStatusLockedReason, fleetReadAllowed } from './features.js';
import { resolveMenus, menuConfigError, appsHideSources, activeApps, unreachableDefaults, type MenuPlan } from './menus.js';
import { resolveAppAccess, ssoEnabled, autoActivates, parseDownloads, parseHideList, appAccessConfigError, appStatusView, type AppAccessMode, type DownloadLink } from './appAccess.js';
import {
  primaryBasename,
  primaryJs,
  parseManifest,
  buildKitBundle,
  buildSelfBundle,
  buildSpkBundle,
  featurePolicyKeys,
  selfFeaturePolicyKeys,
  spkFeaturePolicyKeys,
  tierHash,
  kitGateAllows,
  secondaryNeedsAuth,
  isR2Entry,
  r2Key,
  kitConfigError,
} from './kit.js';
import { ringotelProvisionHtml, type DomainReport, type FleetReport } from './ringotelProvisionPage.js';
import {
  provisionEnabled, provisionLabel, resolveProvisionConfig, railAdmits, deriveOrgLabel, planChecklist, fleetState,
  type ProvisionConfig, type OrgView,
} from './ringotelProvision.js';
import {
  loadCatalog, loadDomainSnapshot, loadFleetSnapshot, snapshotForDomain, applyStep, resolveTemplateChoice, orphanNamed, ProvisionRefused,
  type ApplyOutcome, type ApplyStep, type Catalog, type DomainSnapshot, type FleetSnapshot,
} from './ringotelProvisionApply.js';
import { onebillHtml } from './onebillPage.js';
import { onebillEnabled, onebillConfigError, loadLinkReport, applyLinks, refreshAppliedAccounts, OnebillRequestError, type ApplyOp, type LinkReport } from './onebill.js';
import { loadAccountReport, applyBaselineAction, applyAssignment, AccountReadError, type BaselineAction, type AssignRequest } from './onebillAccount.js';
import { resolveAccountScope, type ResolvedAccountScope } from './onebillScope.js';
import { buildStatus } from './status.js';
import { statusHtml } from './statusPage.js';
import { runProbes } from './statusProbes.js';

interface Env {
  /** NS API host, e.g. "api.example.com" (var). */
  NS_SERVER: string;
  /** Comma-separated allowed browser origins for CORS (var). */
  ALLOWED_ORIGINS?: string;
  /**
   * Comma-separated domain allowlist. When set, /domains is filtered to it and /entities + /flow
   * reject any other domain (403) — even one a valid token could otherwise read. Empty ⇒ unrestricted
   * (bounded only by the token's NS scope). Set this in dev to keep the tool off the wider fleet.
   */
  ALLOWED_DOMAINS?: string;
  /**
   * Cache-key namespace for THIS deployment — set it to a distinct value in EVERY env block (`vars` are
   * not inherited). `caches.default` is zone-shared across every Worker on the zone, so without this the
   * portal, dev and dia deployments read and write ONE set of Ringotel cache entries: one deployment's
   * write-invalidate is undone by another's read, and a dev refresh holds the refresh lock against prod.
   * Deliberately NOT derived from `url.hostname` — `scheduled()` has no request. See `scopeOf`.
   */
  CACHE_SCOPE?: string;

  /** Manager Portal host that issues ns_t, e.g. "manage.example.com". REQUIRED for delegated auth:
   *  jwt.verify() has no issuer default, so an unset value fails closed (see portalIss()). */
  NS_PORTAL_ISS?: string;

  // ── Optional: branding (see src/brand.ts) ──────────────────────────────────
  // The shared library ships vendor-neutral themes only, so branding is deploy config, not source.
  /** Brand accent hex (e.g. "#b3282d") for the call-flow diagrams this Worker renders. Absent ⇒
   *  unbranded: the neutral `ns-portal` palette. */
  BRAND_ACCENT?: string;
  /** Company name, e.g. "Acme Voice" — drives the product name ("<name> Portal Kit v<ver>") shown in page
   *  titles and the portal footer. A white-label NAME ⇒ set as a SECRET, never a var. */
  BRAND_NAME?: string;

  // ── Optional integration: Ringotel enrichment ──────────────────────────────
  // Fully gated: absent RINGOTEL_API_KEY ⇒ the Worker behaves exactly as the NS-only baseline
  // (no Ringotel calls, no enrichment, future Ringotel routes 404). See src/ringotel.ts.
  /** Ringotel AdminAPI key (secret). Presence enables the Ringotel integration. */
  RINGOTEL_API_KEY?: string;
  /** Optional non-default Ringotel shell base URL. */
  RINGOTEL_BASE_URL?: string;
  /** Long display label for enriched lines (default "Ringotel"; set a white-label name via env only). */
  RINGOTEL_LABEL?: string;
  /** Short label for tight surfaces, e.g. a column header. Defaults to RINGOTEL_LABEL, then "Ringotel". */
  RINGOTEL_LABEL_SHORT?: string;
  /** Opt-in 🟢/🔴 presence circle on enriched lines ("1"/"true"/…). Off by default (see src/ringotel.ts). */
  RINGOTEL_PRESENCE?: string;
  /** Optional JSON `{ "<nsDomain>": "<branchAddressToMatch>" }` for rare address mismatches. */
  RINGOTEL_OVERRIDES?: string;

  // ── Ringotel provisioning (src/ringotelProvision.ts) — API key + connection template ⇒ on ───────
  /** WRITE SAFETY RAIL — domains this deployment may ENABLE for the app. `*`, a CSV list, or `*` with
   *  `!domain` exclusions. Unset ⇒ no domain may be enabled; the audit still renders. */
  RINGOTEL_PROVISION_DOMAINS?: string;
  /** NAME of the Ringotel connection template new connections are created from and audited against. It
   *  must match exactly one template in the tenant; with the API key, its presence turns the page on. */
  RINGOTEL_CONNECTION_TEMPLATE?: string;
  /** FULL Ringotel SSO service id — the whole value an org's `params.sso` carries. Distinct from
   *  RINGOTEL_SSO_SERVICE, which holds only the name half for the app-access surface. Unset ⇒ this
   *  deployment does no Ringotel SSO and has no opinion about `params.sso`. */
  RINGOTEL_SSO_SERVICE_ID?: string;
  /** NAME of the subscription package a new organization is created with, resolved against getPackages. */
  RINGOTEL_DEFAULT_PACKAGE?: string;
  /** NAME of the region a new organization is created in, resolved against getRegions. */
  RINGOTEL_REGION?: string;

  // ── OneBill (src/onebill.ts) — all four credentials present ⇒ on ────────────────────────────────
  /** OneBill tenant identifier (Config > Settings > Business Profile). A var, not a secret. */
  ONEBILL_TENANT_ID?: string;
  /** OneBill OAuth client secret. */
  ONEBILL_CLIENT_SECRET?: string;
  /** OneBill API username. */
  ONEBILL_USERNAME?: string;
  /** OneBill API password. */
  ONEBILL_PASSWORD?: string;
  /** Non-default OneBill API base URL (https only). */
  ONEBILL_BASE_URL?: string;
  /** The OneBill web UI base for this tenant (https only; custom domains exist). Trailing slash stripped. */
  /** JSON GroupLinkSpec mapping the NS↔OneBill custom-field group. Default PBX/NS/Domain/Site. */
  ONEBILL_LINK_GROUP?: string;
  /** CSV of subscription offer names whose identifier carries the NS domain. */
  ONEBILL_USAGE_OFFERS?: string;
  /** CSV of case-insensitive substrings marking a RETIRED subscription identifier. Default "_OLD". */
  ONEBILL_USAGE_IGNORE?: string;
  /** JSON array of RecurringRule for the account panel's comparison. Unset means everything is unmapped. */
  ONEBILL_RECURRING_RULES?: string;
  /**
   * CSV of the fax server hosts THIS NetSapiens deployment sends fax lines to, e.g. "203.0.113.7". A
   * number whose dial rule hands it to one of these is counted as a fax line rather than as a DID.
   * Unset means no number is a fax line, and the DID counts are what they were before the setting
   * existed — netsapiens-lib hardcodes no host, because one operator's fax server is nobody else's.
   */
  NS_FAX_SERVER_HOSTS?: string;
  /**
   * JSON object naming what a device-name SUFFIX means here — `{"wp":{"label":"SNAPmobile Web"}, …}`.
   * Setting it REPLACES netsapiens-lib's default legend (wp/m/t) rather than adding to it, which is how a
   * deployment without TeamMate turns Teams detection off. Ringotel's activation suffix is added on top
   * whenever that integration is enabled. See `inventoryOpts` in onebillAccount.ts.
   */
  NS_DEVICE_SUFFIXES?: string;
  /**
   * Optional D1 binding holding the `billing_*` tables. Unbound means the account panel renders with no
   * accepted column and POST /kit/onebill/baseline answers 404. A deployment that never accepts a
   * baseline never creates a database.
   */
  ONEBILL_DB?: D1Database;

  // ── Ringotel activation (writes) — eligibility + the write safety rail (see src/eligibility.ts) ──
  /** NS device-name suffix for the softphone, e.g. "r" → device "100r". Default "r". */
  RINGOTEL_ACTIVATION_SUFFIX?: string;

  /** CSV of name-contains matchers to soft-exclude (default `SHARED,SHARED VOICEMAIL,FAX`). */
  RINGOTEL_EXCLUDE_NAMES?: string;
  /** CSV of extension patterns to soft-exclude (default empty; trailing `*` = prefix wildcard). */
  RINGOTEL_EXCLUDE_EXTS?: string;
  /** JSON `{ "<domain>": { add?: [...], remove?: [...] } }` per-domain override of the exclude-exts. */
  RINGOTEL_EXCLUDE_EXTS_BY_DOMAIN?: string;
  /** Truthy ⇒ the no-device heuristic tightens the name matcher (default off). */
  RINGOTEL_EXCLUDE_NO_DEVICES?: string;
  /** How a user with NetSapiens' *List in Directory* off is graded: `soft` (default) or `ignore`. */
  RINGOTEL_UNLISTED_USERS?: string;
  /** CSV of soft categories a reseller may override: `names|exts|no_devices|unlisted|all`. */
  RINGOTEL_RESELLER_OVERRIDE?: string;
  /** WRITE SAFETY RAIL — allowlist of domains where writes may mutate. Empty ⇒ all writes refused
   *  (fail-closed); `*` ⇒ all scope-permitted; a CSV list ⇒ only those. NS + Ringotel are LIVE. */
  RINGOTEL_WRITE_DOMAINS?: string;

  // ── Self-service app-access surface (me.appAccess; see src/appAccess.ts) ──────────────────
  /** Ringotel org `params.sso` service NAME this deployment's SSO webhook answers for (the half after
   *  the `/`). Unset ⇒ never claim SSO, even if an org has SOME service bound (fail closed). */
  RINGOTEL_SSO_SERVICE?: string;
  /** Does an SSO sign-in create the Ringotel account on demand? A different setting from the SSO
   *  binding itself (not derivable from the org) — CSV of domains, `*` for all, unset ⇒ off. */
  SSO_AUTO_ACTIVATE?: string;
  /** Stock app-menu labels to hide, fleet-wide (CSV) or per-domain (JSON `{"<domain>":[...],"*":[...]}`). */
  PORTAL_APPS_HIDE?: string;
  /** JSON `{ "<menu>": { hide?: [...], add?: [...], rename?: [...] } }` for the apps/account/management
   *  menus, targetable by user/domain/scope/app state (see src/menus.ts). A `rename` relabels a stock
   *  entry in place, keyed on the label the portal ships. Setting both this AND PORTAL_APPS_HIDE for the
   *  apps menu's hide list is fine: the two hide lists MERGE (see appsHideSources) and the console
   *  attributes each entry to the setting it came from. It used to be a config error; that was undone
   *  deliberately, and this comment went on saying otherwise. */
  PORTAL_MENUS?: string;
  /** Comma-separated exact origins (`https://host[:port]`) a PORTAL_MENUS entry marked `handoff:"ns_t"`
   *  may POST the caller's session token to. The second key such an entry needs — unset ⇒ every handoff
   *  entry is a startup error — so a menu edit alone can never send the token somewhere new (menus.ts). */
  PORTAL_HANDOFF_ORIGINS?: string;
  /** Domains to treat as Documo-active for menu targeting, until that integration ships and can answer
   *  for itself. A stand-in for a live signal, not a feature flag — see `documoEnabled` in menus.ts. */
  DOCUMO_DOMAINS?: string;
  /** JSON array of `{label,url,title?}` download links shown on the app-access surface. Unset ⇒ none. */
  PORTAL_APP_DOWNLOADS?: string;

  // ── Optional integration: NetSapiens device details (basic; see src/nsDevices.ts) ──
  /** Truthy enables desk-phone enrichment (model + 🟢/🔴 registration presence) on ###/#### device lines. */
  NS_DEVICE_DETAILS?: string;

  // ── Optional: Cloudflare Access gate (standalone-mode deployments behind Zero Trust; see src/access.ts) ──

  /**
   * Comma-separated domains to hide/refuse regardless of the token's scope — e.g. the DID-holding
   * "0000.…service" domain that has nothing to diagram. Filtered out of /domains AND refused (403) on
   * /entities + /flow, so a deep-link can't reach one either. Applies to both auth modes.
   */
  BLOCKED_DOMAINS?: string;


  // ── Worker-served Manager-Portal injection (portal-mode-only; see src/kit.ts) ──────────────────────
  /** Public primary basename, served at `/<basename>.js` (default `p`). Validated `^[a-z0-9_-]+$`. */
  PRIMARY_BASENAME?: string;
  /** Vendor bundle-router URL the primary chain-loads first (async). No default; present-empty ⇒ none;
   *  absent ⇒ loud-but-non-fatal (a `/health` `configured:false` signal, see setup.ts). Must be https. */
  PORTAL_HANDOFF_URL?: string;
  /** JSON array of secondary-injection manifest entries (`{name,from:'r2:<key>'|'url:<https>',auth}`). */
  PORTAL_SECONDARIES?: string;
  /** JSON `{ "<feature.key>": <gate> }` overriding the built-in gating defaults (see src/features.ts). */
  PORTAL_FEATURES?: string;
  /** Comma-separated `user@domain` accounts that see everything (except CC-only) + gate `superadmin`. */
  PORTAL_SUPERADMINS?: string;
  /** Where "what changed in this version" lives, with `{version}` substituted. Absent ⇒ the public release
   *  list anchored at this version; present but EMPTY ⇒ never link (see brand.ts releaseNotesUrl). */
  PORTAL_RELEASE_NOTES_URL?: string;
  /** Endpoint the status banner asks for the caller's message. Unset ⇒ the feature is inert. Must be https:
   *  the request carries the caller's live ns_t, so it may only be an endpoint the operator controls. */
  STATUS_BANNER_WEBHOOK?: string;
  /** Public service-notice feed the browser fetches with no credentials. https only; unset ⇒ inert. */
  SERVICE_NOTICE_URL?: string;
  /** Optional app-dashboard link base for gated features (empty ⇒ plain label). Gated bundle only. */
  RINGOTEL_APP_BASE_URL?: string;
  /** OPTIONAL private R2 binding serving `r2:` manifest secondaries. Structural so selftests can mock it;
   *  absent ⇒ any `r2:` entry is a loud config error (never served). */
  ASSETS?: { get(key: string): Promise<{ text(): Promise<string> } | null> };

  /**
   * OPTIONAL Cloudflare Rate Limiting binding for ns_t live-check throttling (defense-in-depth, see
   * rateLimitLiveCheck). Declared in wrangler.jsonc as a `ratelimits` binding; absent ⇒ the in-isolate
   * limiter still applies, so a fork with no binding is safe, just per-isolate. Structural type so the
   * offline selftests satisfy Env without a real binding.
   */
  JWT_RATE_LIMITER?: { limit(opts: { key: string }): Promise<{ success: boolean }> };

  // ── NetSapiens event subscriptions (see nsEvents.ts) ───────────────────────────────────────────────
  /** `auto` (default) | `on` | `off`. `auto` = on once Ringotel and the settings below are configured. */
  /**
   * Rotate the `<ext><suffix>` SIP password when activating a user whose device ALREADY existed.
   * (Unrelated to the NS_EVENTS_* block below.)
   * **Defaults to ON** — set `0`/`false`/`no`/`off` to keep the previous reuse-the-stored-password
   * behaviour. Rotating invalidates any other endpoint still holding that credential, which would
   * otherwise fight this one for the same SIP registration. Only activation rotates; per-login paths
   * must not, or concurrent logins churn the credential.
   */
  RINGOTEL_ROTATE_SIP_ON_ACTIVATE?: string;
  /** Truthy ⇒ directory pre-population also creates entries for SOFT-gated users (SHARED/VOICEMAIL/etc). */
  RINGOTEL_PREPOP_INCLUDE_SOFT?: string;
  /** Domains the directory reconcile runs for automatically. `*` (optionally with `!domain` carve-outs,
   *  e.g. `*,!lab.example`) or CSV; unset ⇒ off. Always intersected with RINGOTEL_WRITE_DOMAINS — see
   *  `prepopArmed` in eligibility.ts. */
  RINGOTEL_PREPOP_AUTO?: string;
  NS_EVENTS?: string;
  /** Enumerated domains, or `*` for every domain the Ringotel write rail permits, optionally with
   *  `!domain` carve-outs (`*,!lab.example`). Unset ⇒ inert. */
  NS_EVENTS_DOMAINS?: string;
  /** This Worker's public origin. MUST be host-distinct per env, or two reconcilers fight over one
   *  subscription set (ownership is decided by post-url prefix). */
  NS_EVENTS_BASE_URL?: string;
  /** SECRET. Master key for the per-domain callback token; rotating it means re-PUTting every post-url. */
  NS_EVENTS_PATH_SECRET?: string;
  NS_EVENTS_MODELS?: string;
  NS_EVENTS_RENEW_HORIZON?: string;
  NS_EVENTS_TARGET_LIFETIME?: string;
  NS_EVENTS_ALLOW_IPS?: string;
  NS_EVENTS_GEO_SUPPORT?: string;
  NS_EVENTS_PREFERRED_SERVER?: string;
  NS_EVENTS_MAX_EVENTS?: string;
  NS_EVENTS_DIAG_RAW?: string;
  /** `off` (default) | `deactivate` | `delete`. What happens to a departed user's app record, by both the
   *  event tier and the cron sweep — see src/nsEvents.ts. */
  NS_EVENTS_OFFBOARD?: string;
  /** `off` (default) | `report` | `heal`. Device self-heal triggered by a user-change event. */
  NS_EVENTS_DEVICE_REPAIR?: string;
  /** Max extensions deactivated per sweep run. Default 200; overflow is logged, never silent. */
  NS_EVENTS_SWEEP_MAX?: string;

  /**
   * SECRET. The background **service identity** — used when an event arrives with no caller.
   *
   * ⚠️ NOT the same thing as `NS_API_TOKEN` above, and there is deliberately no fallback between them.
   * `NS_API_TOKEN` is the standalone-mode *read* token; this one performs privileged writes on behalf of
   * nobody. Make it a dedicated least-privilege key (`allowed-models`, domain and IP restrictions).
   */
  NS_API_KEY?: string;
  /** SECRET. Alternative to NS_API_KEY: admin credentials exchanged for an OAuth token. Wins if both set. */
  NS_ADMIN_USER?: string;
  NS_ADMIN_PASS?: string;
  NS_OAUTH_SERVER?: string;
  NS_OAUTH_CLIENT_ID?: string;
  NS_OAUTH_CLIENT_SECRET?: string;
}

// ── ns_t live-check rate limit (defense-in-depth vs forged-token upstream amplification) ─────────────
// A forged ns_t needs only aud:"ns" + the PUBLIC portal host + a future exp — no signing key — so an
// attacker can mint N distinct tokens, each a verdict-cache MISS → N live GET /jwt calls to the NS core.
// The live check is still the real authority; this only bounds how fast ONE client can force those
// upstream calls. The Worker is the only place a cap can live: NS sees Cloudflare egress IPs, not the
// caller's, so an NS-side limit can't tell the attacker from the legitimate portal. TWO layers:
//   1. an in-isolate per-IP token bucket — zero-config, portable, always on (survives a missing binding);
//   2. the optional CF Rate Limiting binding (env.JWT_RATE_LIMITER) — per-colo, managed, cross-isolate.
// Only CACHE-MISSING checks are counted (a cache hit does no upstream call), so legitimate cached
// traffic — even a busy office behind one NAT IP — is never throttled.
const LIVE_CHECK_LIMIT = 30; // cache-missing live checks per IP per window
const LIVE_CHECK_WINDOW_MS = 60_000;
const ipBuckets = new Map<string, { count: number; resetAt: number }>();

function clientIp(request: Request): string {
  const xff = request.headers.get('X-Forwarded-For');
  return request.headers.get('CF-Connecting-IP') || (xff ? xff.split(',')[0]!.trim() : '') || 'unknown';
}

function inIsolateOverLimit(ip: string, nowMs: number): boolean {
  if (ipBuckets.size > 5000) for (const [k, v] of ipBuckets) if (v.resetAt <= nowMs) ipBuckets.delete(k); // bound the map
  const b = ipBuckets.get(ip);
  if (!b || b.resetAt <= nowMs) {
    ipBuckets.set(ip, { count: 1, resetAt: nowMs + LIVE_CHECK_WINDOW_MS });
    return false;
  }
  b.count++;
  return b.count > LIVE_CHECK_LIMIT;
}

/** True ⇒ this IP has exceeded the cache-missing live-check budget; the caller should 429. Layer 1
 *  (in-isolate) always runs; layer 2 (CF binding) runs when configured and never fails the request on
 *  a binding hiccup (layer 1 still stands). */
async function liveCheckRateLimited(request: Request, env: Env): Promise<boolean> {
  const ip = clientIp(request);
  if (inIsolateOverLimit(ip, Date.now())) return true;
  if (env.JWT_RATE_LIMITER) {
    try {
      const { success } = await env.JWT_RATE_LIMITER.limit({ key: `jwt:${ip}` });
      if (!success) return true;
    } catch {
      /* binding unavailable this request — layer 1 already applied */
    }
  }
  return false;
}

/** Normalize a domain for comparison: NS domains are lowercase; guard against case / trailing-dot
 *  variants (e.g. `?domain=0000.12345.Service.` slipping the blocklist). */
const normDomain = (d: string): string => d.trim().toLowerCase().replace(/\.+$/, '');


/**
 * Feature policies are no longer hardcoded here — they're assembled per-request by
 * `resolveFeaturePolicies(env)` (src/features.ts) from the FEATURE_REGISTRY defaults ⊕ any
 * PORTAL_FEATURES / PORTAL_SUPERADMINS overrides. The registry defaults reproduce the prior per-scope
 * matrix exactly, so behavior is unchanged until an operator sets those vars.
 */

/**
 * Route sensitivity — `sensitivity` is compile-required (the `satisfies` forces classification, so a
 * new route can't be added unclassified). Reads are cache-fronted; cross-domain reseller reads are
 * elevated to force-fresh at request time (Task 4), independent of this base class.
 */
export const ROUTES = {
  '/domains': { sensitivity: 'read' },
  '/entities': { sensitivity: 'read' },
  '/flow': { sensitivity: 'read' },
  '/rapp/org': { sensitivity: 'read' },
  '/rapp/users': { sensitivity: 'read' },
  '/rapp/orgs': { sensitivity: 'read' },
  '/rapp/user': { sensitivity: 'read' },
  '/rapp/prepop/preview': { sensitivity: 'read' },
  '/rapp/prepop/apply': { sensitivity: 'write' },
  '/rapp/activate': { sensitivity: 'write' },
  '/rapp/resetPassword': { sensitivity: 'write' },
  '/rapp/repair': { sensitivity: 'write' },
  '/kit/portal.js': { sensitivity: 'read' },
  '/kit/self.js': { sensitivity: 'read' },
  // `read` is correct here: the console BUNDLE carries no configuration — it is neutral menu + bridge JS.
  '/kit/spk.js': { sensitivity: 'read' },
  // `sensitive`, not `read`: THIS route returns the deployment's configuration, so needsFreshAuth forces
  // a fresh GET /jwt and a logged-out token cannot pull it from a cached verdict. The extra NetSapiens
  // round-trip is deliberate — decided 2026-08-07. Do NOT relax this to `read` to save a call.
  '/kit/status': { sensitivity: 'sensitive' },
  // `read`, not `sensitive`: it discloses nothing about the deployment. It takes a CANDIDATE config the
  // caller just typed and answers whether `menuConfigError` accepts it — a pure function of the query
  // string, touching neither env nor any upstream. Still gated on `kit.status` like the rest of the
  // console, and still a GET, so the "non-GET means write" invariant is untouched.
  '/kit/menus/check': { sensitivity: 'read' },
  // Same classification and the same grounds as the check route above: a pure function of the query
  // string plus this deployment's own PORTAL_APPS_HIDE, disclosing nothing a console caller cannot
  // already read from the Config tab.
  '/kit/menus/resolve': { sensitivity: 'read' },
  // The OneBill link page and its report. `read`: both disclose the fleet's domains and their billing
  // links, which requireFleetRead already bounds to a principal that can read them anyway.
  '/kit/onebill': { sensitivity: 'read' },
  '/kit/onebill/links': { sensitivity: 'read' },
  '/kit/onebill/apply': { sensitivity: 'write' },
  // One linked domain's inventory and recurring lines. `read` for the same reason as the links report:
  // it discloses a domain requireFleetRead already bounds this principal to.
  '/kit/onebill/account': { sensitivity: 'read' },
  // Accepting a baseline is a durable decision recorded against a billing account. `write`.
  '/kit/onebill/baseline': { sensitivity: 'write' },
  // Moving one inventory item to another billing account is the same kind of durable decision, and it
  // clears the acceptance the account it leaves had recorded against it. `write`.
  '/kit/onebill/assign': { sensitivity: 'write' },
  // The Ringotel Integration page, its fleet audit and one domain's checklist. `read` on the same grounds
  // as the OneBill pair above: all three disclose the fleet's domains and their app state, which
  // requireFleetRead already bounds to a principal that can read them anyway.
  '/kit/ringotel': { sensitivity: 'read' },
  '/kit/ringotel/fleet': { sensitivity: 'read' },
  '/kit/ringotel/domain': { sensitivity: 'read' },
  // Creating a Ringotel organization and its connection is a live write to another vendor's tenant. `write`.
  '/kit/ringotel/enable': { sensitivity: 'write' },
  '/me/status': { sensitivity: 'read' },
  '/me/devices': { sensitivity: 'read' },
  '/me/resetPassword': { sensitivity: 'write' },
  '/me/app-access': { sensitivity: 'read' },
} satisfies Record<string, { sensitivity: CallSensitivity }>;

/** POST paths — the write routes. Everything else is GET-only (405 otherwise). */
const WRITE_PATHS = new Set(['/rapp/activate', '/rapp/resetPassword', '/rapp/repair', '/me/resetPassword', '/rapp/prepop/apply', '/kit/onebill/apply', '/kit/onebill/baseline', '/kit/onebill/assign', '/kit/ringotel/enable']);

/**
 * Routes matched by PREFIX rather than exact pathname, because they carry path parameters.
 *
 * `ROUTES` and `WRITE_PATHS` both key on exact `url.pathname`, so a parameterized path can be registered
 * in NEITHER — `satisfies` cannot force a classification it has no key for, and a `WRITE_PATHS` entry
 * would be dead code (`.has()` can never match). This table restores the invariant those two were written
 * to protect: every route is classified somewhere, and adding one unclassified fails to compile.
 */
const PREFIX_ROUTES = {
  [NS_EVENTS_PREFIX]: { sensitivity: 'write' },
} satisfies Record<string, { sensitivity: CallSensitivity }>;

// kitConfigError moved to src/kit.ts (exported) — it validates only KitEnv-shaped config, so it lives
// with the module that owns the injection manifest rather than being re-derived here.

/** Parse the domain allowlist (normalized); null ⇒ unrestricted. */
function domainAllowlist(env: Env): Set<string> | null {
  const list = (env.ALLOWED_DOMAINS ?? '').split(',').map(normDomain).filter(Boolean);
  return list.length ? new Set(list) : null;
}

/** Parse the domain blocklist (normalized, subtractive; always applied). */
function domainBlocklist(env: Env): Set<string> {
  return new Set((env.BLOCKED_DOMAINS ?? '').split(',').map(normDomain).filter(Boolean));
}

const ENTITY_KINDS = new Set(['did', 'user', 'queue', 'attendant']);

/**
 * What a OneBill account number may look like when it arrives from a caller — `?account=`, `?viewing=`
 * and an assign body's `accountNumber`.
 *
 * Bounded rather than passed through because every one of those lands in a 409's text, and one of them
 * lands in a durable D1 row. Nothing legitimate needs more: OneBill's own numbers are short and
 * alphanumeric, and whether the number NAMES anything is decided against the link report, never here.
 */
const OB_ACCOUNT_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** The OneBill routes that take a POST. A subset of {@link WRITE_PATHS}, restated because the block
 *  answers its own method gate before the generic one is reached. */
const OB_POST_PATHS = new Set(['/kit/onebill/apply', '/kit/onebill/baseline', '/kit/onebill/assign']);

/**
 * The refusal for a domain the caller cannot see, and the one for an account that touches one.
 *
 * Two sentences, one shape: neither names a domain. Saying which one would answer a question the caller
 * was refused for asking — the whole point of putting 403 ahead of 409 on these routes is that "you may
 * not ask about this" must not be distinguishable from "there is nothing to say about it".
 */
/** The Ringotel Integration routes that take a POST. Same relationship to {@link WRITE_PATHS} as
 *  {@link OB_POST_PATHS}: restated because this block answers its own method gate first. */
const RP_POST_PATHS = new Set(['/kit/ringotel/enable']);

/**
 * The steps `POST /kit/ringotel/enable` accepts.
 *
 * `org`, `signin` and `connector` are `applyStep`'s own; `index` and `reconcile` are this Worker's (a
 * cache drop and the directory reconcile); `all` runs the five in that order. `package` is deliberately
 * NOT here and never will be — a package is set ON CREATE and a live organization on a different one is a
 * finding, not a fix — so a body asking for it is a 422 like any other unknown step, not a 500.
 */
const RP_STEPS = new Set(['all', 'org', 'signin', 'connector', 'index', 'reconcile']);
/** Control characters, written as escapes on purpose: a literal one in source is invisible to `grep` and
 *  to the leak guard's manual path. Bans them from every choice field an enable body carries. */
const RP_CONTROL_RE = /[\u0000-\u001F\u007F]/;
/**
 * What one enable STEP did.
 *
 * `ApplyOutcome`'s three Ringotel writes, plus this Worker's own two — dropping the cached org index and
 * running the directory reconcile — which write nothing to Ringotel's org/branch surface and so have no
 * business in that module's type. `reason` carries the WRITE rail's refusal on a blocked reconcile: the
 * one step whose own gate can decline after the four before it already ran.
 */
type ProvisionOutcome = ApplyOutcome | { step: 'index' | 'reconcile'; action: 'refreshed' | 'reconciled' | 'blocked' | 'noop'; orgid?: string; branchid?: string; reason?: string };
/** Shape refusal for an enable body. Names the whole accepted vocabulary and echoes nothing the caller
 *  typed — every field here is bounded, and a refusal that quotes the input is a refusal that carries it. */
const RP_BODY_422 = 'Body must be { domain, step: "all"|"org"|"signin"|"connector"|"index"|"reconcile", choice?: { pkg?, label?, orgName?, template? (each 1-64 characters, no control characters), signin?: "sso"|"credentials" } }';
/** A template's ms-epoch save stamp as the page reads it: an ISO string, or null.
 *
 *  `new Date(x).toISOString()` THROWS on an out-of-range number, and this value comes from a vendor's
 *  catalog rather than from us — a RangeError here would turn one odd template record into a 500 on the
 *  whole page. An unreadable stamp is null, which the picker already renders as "name, no date". */
const isoStamp = (ms: number | null): string | null => {
  if (ms === null) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** How long the fleet audit's dig is reused. Five minutes: the audit is 1 + N Ringotel calls and an
 *  operator working through a list reloads it repeatedly, while nothing a WRITE decides is ever read from
 *  it — every apply path digs live (see `loadDomainSnapshot`). `?refresh=1` bypasses it. */
const PROVISION_FLEET_TTL = 300;

const OB_DOMAIN_403 = 'That domain is not in your visible set';
const OB_ACCOUNT_403 = 'That account holds a domain that is not in your visible set';

class CacheApiVerdictCache implements VerdictCache {
  constructor(private cache: Cache) {}
  private keyReq(key: string): Request {
    return new Request(`https://jwt-verdict.internal/${key}`);
  }
  async get(key: string): Promise<JwtVerdict | undefined> {
    const hit = await this.cache.match(this.keyReq(key));
    if (!hit) return undefined;
    try {
      return (await hit.json()) as JwtVerdict;
    } catch {
      return undefined;
    }
  }
  async set(key: string, verdict: JwtVerdict, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    await this.cache.put(
      this.keyReq(key),
      new Response(JSON.stringify(verdict), { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${Math.floor(ttlSeconds)}` } }),
    );
  }
}

/**
 * Strict allowlist CORS. Emits `Access-Control-Allow-Origin` ONLY for an exact-match (case-insensitive)
 * origin in `ALLOWED_ORIGINS`. Empty allowlist ⇒ deny all cross-origin — which is correct for the
 * same-origin `dia` SPA (browsers don't CORS-check same-origin, so it still works) and for any host
 * that shouldn't be embedded. The future `svc` portal endpoint sets `ALLOWED_ORIGINS` to exactly
 * `https://manage.example.com` (the Manager Portal that injects the JS caller). ns_t rides an
 * Authorization header (not a cookie), so `Access-Control-Allow-Credentials` is deliberately NEVER set.
 */
function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim().toLowerCase()).filter(Boolean);
  // Baseline security headers on EVERY response (spread into all of them). The CSP is the deliberately
  // NON-BREAKING subset: it does NOT restrict script-src (the viewer runs inline modules + a
  // SRI-pinned Mermaid from jsDelivr, so a script-src policy would need 'unsafe-inline' or a nonce
  // refactor for little gain) — it locks down the cheap, high-value directives instead. The viewer is
  // never framed, so `frame-ancestors 'none'` (+ X-Frame-Options for old browsers) forbids embedding;
  // object-src/base-uri/form-action 'none' kill plugin, <base>-hijack, and form-exfil vectors.
  const h: Record<string, string> = {
    Vary: 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
  };
  if (origin && allowed.includes(origin.toLowerCase())) {
    h['Access-Control-Allow-Origin'] = origin; // echo the exact allowed origin (never '*')
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'; // POST for the write routes (activate/reset)
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, Accept';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

const json = (body: unknown, status: number, extra: Record<string, string>): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...extra } });

interface Auth {
  /** Token used for NS reads. */
  token: string;
  /** If set, the ONLY domain this caller may see (delegated non-reseller / service takes ?domain). */
  lockedDomain?: string;
  /** Portal reseller fallback: any domain allowed; this one when ?domain is absent. */
  defaultDomain?: string;
  /** The delegated caller. REQUIRED: `resolveAuth` returns a principal on every success path, because
   *  there is no stored-credential path left to produce an `Auth` without one. Making it required is what
   *  keeps that invariant visible at the call sites — three consumers used to read its ABSENCE as
   *  permission (skip the policy check, grant a fleet-wide cache refresh, skip the fresh-token
   *  re-validation), which was correct while a service-mode caller existed and would have become
   *  allow-by-default the moment anything else constructed an Auth without one. */
  principal: Principal;
  /** True when this caller passed portal.self but NOT portal.access — fenced to the self surface. */
  self?: boolean;
}

/** HttpError carries a status so the handler can map it to a response. */
class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public reason?: string,
  ) {
    super(message);
  }
}

/**
 * The Manager Portal host that issues our ns_t, e.g. "manage.example.com".
 *
 * REQUIRED — `verify()` has no issuer default by design: a default would be one specific portal, and
 * would silently accept tokens minted by it for every other deployment. Unset ⇒ fail closed with an
 * actionable message rather than a bare 401, because "every login broke" should say why.
 */
function portalIss(env: Env): string | string[] {
  const raw = (env.NS_PORTAL_ISS ?? '').trim();
  // Comma-separate several portal hostnames when one backend fronts more than one — SETUP.md and
  // wrangler.jsonc both document this, and verify()'s expectedIss already accepts a list (exact match,
  // no wildcards). Return a bare string for the common single-host case so nothing downstream shifts.
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) throw new HttpError(500, 'Server misconfigured', 'NS_PORTAL_ISS is required: set it to your Manager Portal host (e.g. manage.example.com), or a comma-separated list of them');
  return list.length === 1 ? list[0] : list;
}

/**
 * Feature gate for the Ringotel routes. Portal backend mode MUST have a principal (verify -> toPrincipal ran),
 * so an absent one means something is wrong: fail closed rather than sail past the check. Standalone mode
 * has no principal BY DESIGN -- there is no delegated identity, only a stored token -- so policy is not
 * the control there. assertDomainReadable is: it bounds these routes to domains the caller's token can
 * actually read in NetSapiens, in BOTH modes.
 */
function requireFeature(auth: Auth, feature: string, env: Env, policies: FeaturePolicies): void {
  // Policy applies to every caller, because every caller is a delegated identity now — `Auth.principal`
  // is required, so there is no "authenticated but unpoliced" shape for a request to arrive in.
  if (!can(auth.principal, feature, policies)) throw new HttpError(403, `Not authorized: ${feature}`);
}

/**
 * The console's SECOND gate, independent of the feature policy.
 *
 * `kit.status`'s allowedLevels floor constrains which LEVELS config may name, but a `users:` grant names
 * an account directly at any scope — so the floor alone cannot keep a domain-locked principal out. This
 * page necessarily reports settings that carry OTHER customers' domain names (ALLOWED_DOMAINS,
 * NS_EVENTS_DOMAINS, RINGOTEL_WRITE_DOMAINS, SSO_AUTO_ACTIVATE, PORTAL_MENUS targeting, PORTAL_APPS_HIDE,
 * RINGOTEL_OVERRIDES, RINGOTEL_EXCLUDE_EXTS_BY_DOMAIN, PORTAL_SUPERADMINS — and whatever is added next).
 *
 * Two doors, both deliberate: reseller scope (structural — resolveAuth already lets them read any domain,
 * so the console discloses nothing they could not GET), or a named superadmin (the operator's own account
 * list, fleet-disclosing by definition).
 *
 * A rule on the VIEWER rather than a per-setting redaction list, on purpose: an enumeration of "settings
 * that can contain a domain name" is a second hand-maintained list with no mechanical guard, and
 * forgetting to mark one leaks silently. That is the exact failure this whole feature exists to prevent.
 */
function requireFleetRead(principal: Principal, env: Env, what = 'The configuration console'): void {
  // The predicate itself lives in features.ts — the integration console's Permissions matrix reads the SAME
  // one to decide what each scope can actually reach, so a matrix that says "an Office Manager can open
  // the console" and a Worker that refuses them cannot come apart. This function owns only the wording.
  // `what` lets a second caller (the OneBill links page) name itself instead of misleadingly blaming
  // "the configuration console" for a refusal that has nothing to do with it.
  if (fleetReadAllowed(principal, env)) return;
  throw new HttpError(403,
    `${what} requires reseller scope or a listed superadmin account: it reports settings ` +
    'that name other domains, and this account is limited to its own domain.');
}


/**
 * Verify a Bearer ns_t → Principal, WITHOUT the portal.access gate or domain scoping. The shared auth
 * core for resolveAuth (data routes) AND the per-entry gated /kit routes (a manifest secondary at level
 * `auth` admits ANY valid ns_t, so portal.access can't be baked in here). Applies the same live-check
 * rate-limit + verdict cache. Returns null when there is NO Bearer token; throws (401/429/502) on a bad
 * token or a flood. The CALLER decides authorization (portal.access, a manifest level, a feature key).
 */
async function resolvePrincipal(request: Request, env: Env): Promise<{ token: string; principal: Principal; verdict: JwtVerdict } | null> {
  const bearer = (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!bearer) return null;
  const vcache = new CacheApiVerdictCache(caches.default);
  // Rate-limit ONLY the expensive path. Peek the verdict cache with the SAME key verify() uses
  // (tokenKey(token, assertBareServer(server)) — must mirror the lib); a hit is served without an
  // upstream call, so it doesn't count. A miss would drive a live /jwt roundtrip → apply the per-IP
  // budget and 429 over it, so a flood of distinct forged tokens can't amplify against the NS core.
  let cachedHit = false;
  try {
    cachedHit = !!(await vcache.get(await tokenKey(bearer, assertBareServer(env.NS_SERVER))));
  } catch {
    /* bad server / cache miss: treat as a miss and let verify() produce the real verdict */
  }
  if (!cachedHit && (await liveCheckRateLimited(request, env))) {
    throw new HttpError(429, 'Too many authentication attempts; please slow down');
  }
  const verdict = await verify(bearer, { server: env.NS_SERVER, mode: 'live', expectedIss: portalIss(env), cache: vcache });
  if (!verdict.ok) {
    const status = verdict.live === 'invalid' ? (verdict.statusCode ?? 401) : verdict.live === 'error' ? 502 : 401;
    throw new HttpError(status, 'JWT validation failed', verdict.reason);
  }
  return { token: bearer, principal: toPrincipal(verdict), verdict };
}

/**
 * Resolve auth. A valid Bearer ns_t ALWAYS yields a policy-gated principal, regardless of PORTAL_MODE
 * — so there is no "delegated but unpoliced" path (the W2 fix: a blank/typo'd PORTAL_MODE used to
 * serve delegated reads with every gate bypassed). Portal mode's only remaining difference is that it
 * has NO service-token fallback. Standalone service mode (a stored token, no bearer) is unchanged.
 */
async function resolveAuth(request: Request, env: Env, policies: FeaturePolicies): Promise<Auth> {
  const authed = await resolvePrincipal(request, env);
  if (authed) {
    const { token, principal, verdict } = authed;
    if (!verdict.domain) throw new HttpError(403, 'Token has no domain claim; cannot scope reads');
    if (can(principal, 'portal.access', policies)) {
      const reseller = isResellerScope(principal.scope);
      return reseller
        ? { token, principal, defaultDomain: verdict.domain }   // any domain; own by default
        : { token, principal, lockedDomain: verdict.domain };   // as-user, domain-locked
    }
    // Not an admin: admit as a SELF principal iff portal.self allows — fenced (below) to /me/* + /kit/self.js.
    if (can(principal, 'portal.self', policies)) {
      return { token, principal, lockedDomain: verdict.domain, self: true };
    }
    throw new HttpError(403, 'Not authorized for the svc portal');
  }

  // No bearer. This is a delegated-only backend: there is no stored credential to fall back to, and
  // there is no configuration that creates one.
  throw new HttpError(401, 'This portal backend requires Authorization: Bearer <ns_t>');
}

/**
 * Is a forced Ringotel/device cache refresh permitted for THIS caller? `?refresh=ringotel` bypasses
 * the ~1h fleet-directory cache and re-digs against the shared RINGOTEL_API_KEY, so it's an operator
 * capability, not a caller one. Standalone mode (dia) is the operator's own Access-gated tool → allowed.
 * With a delegated principal → reseller/super-user only (ringotel.refresh); a looping Office Manager is
 * refused and simply reads the cache. getDirectory additionally coalesces refreshes fleet-wide.
 *
 * `?refresh=1` is the NEUTRAL spelling and the one the injected client emits. The vendor spelling is
 * still accepted — it is the documented form and predates any UI — but it must not appear in bytes we
 * SERVE: the injection bundle is read in devtools by admins of a white-labeled deployment, which is the
 * same reason these routes are `/rapp/*` and the org flag is `hPIE` rather than its upstream name.
 */
function refreshRequested(url: URL, auth: Auth, env: Env, policies: FeaturePolicies): boolean {
  const want = url.searchParams.get('refresh');
  if (want !== '1' && want !== 'ringotel') return false;
  return can(auth.principal, 'ringotel.refresh', policies);
}

/**
 * Which of these domains a forced refresh would actually reconcile. Empty when the door is shut — the
 * caller did not force a refresh (or may not), or nothing in front of them is armed.
 *
 * Separate from {@link kickReconcileOnRefresh} because two decisions hang off this answer and they
 * happen at opposite ends of the handler: whether the request needs a fresh token re-validation BEFORE
 * it is answered, and what to reconcile AFTER it has been. Computing it twice would let the two drift.
 */
function armedForRefresh(domains: string[], refresh: boolean, rtConfig: RingotelConfig): string[] {
  if (!refresh) return [];
  return domains.filter((d) => prepopArmed(d, rtConfig));
}

/**
 * The refresh door: a forced refresh on an armed domain also reconciles its Ringotel directory.
 *
 * The third door onto the same `reconcileDomainDirectory` the event tier and the cron use. It exists
 * because the other two leave a gap an operator can see: events are at-least-once and the cron is
 * hourly, so someone who has just noticed drift has no way to ask for convergence now except the apply
 * route, which is a decision they may not want to make. A forced refresh is already the operator
 * capability for "re-dig this, I do not trust the cache" (`ringotel.refresh`, checked by
 * `refreshRequested`), so it is the honest place to hang it.
 *
 * **Call this AFTER the route's own read has completed.** The reconcile ends by invalidating the org's
 * user cache; a forced refresh re-populates that same cache for ten minutes. Kicked first, the two race,
 * and the loser is the foreground read — it can `put` a list it fetched BEFORE the reconcile's creates
 * and then serve it, pinned, long after the records exist. Deferred work started after the read cannot
 * invalidate a cache entry the read has already written.
 *
 * Four properties this must keep:
 *  - **After the response.** `ctx.waitUntil`, never awaited — the read's latency and status are decided
 *    without it, so an operator's refresh cannot start failing because a reconcile did.
 *  - **On the SERVICE identity.** The caller's `ns_t` must not be handed to work that outlives the
 *    request: it can be invalidated by a logout the moment the response is sent, and a background task
 *    holding it would be acting as a user who is no longer there.
 *  - **No new gate, but a FRESH one.** It adds nothing to who may do what — `refreshRequested` already
 *    carries the capability check and `prepopArmed` is the pair of rails the cron runs behind. What it
 *    does change is that a `read` route can now initiate writes, so the caller must first re-validate
 *    the token live (`requireFreshAuth`) whenever `armedForRefresh` is non-empty: a logged-out session
 *    then fails the read with its usual 401 instead of silently triggering a write. The caller chooses
 *    WHEN, because only the caller knows whether anything in front of it is armed, and taxing every
 *    plain read with a live `/jwt` round trip to cover the refresh case would be the wrong trade. The
 *    writes themselves are the SERVICE identity's, confined to armed domains, carry no caller-supplied
 *    payload, and are the same ones the cron performs hourly regardless — so freshness is required
 *    exactly where a write could be initiated, and nowhere else.
 *  - **ONE deferred task, whatever the domain count.** `domains` is a list because `/rapp/orgs` refreshes
 *    a whole visible fleet, and a `waitUntil` per domain would fan a single click out into N concurrent
 *    reconciles sharing one invocation's subrequest budget. They run SEQUENTIALLY inside one task, the
 *    shape `runDirectoryReconcile` already uses — isolated per domain, so one failure never stops the
 *    rest. The single-domain routes pass a one-element list rather than getting a second entry point.
 *
 * Takes the list {@link armedForRefresh} already filtered: silent on an empty one, and silent when no
 * service identity is configured. Both are ordinary deployment states, not faults, and a log line per
 * refresh would say nothing the config does not.
 */
function kickReconcileOnRefresh(ctx: ExecutionContext, env: Env, armed: string[]): void {
  if (!armed.length) return;
  const cfg = parseNsEventsConfig(env);
  if (!cfg.identity) return;
  ctx.waitUntil((async () => {
    const token = await getServiceToken(cfg.identity!, env);
    const client = new NsClient({ server: assertBareServer(env.NS_SERVER), token });
    for (const domain of armed) {
      try {
        await reconcileDomainDirectory(env, caches.default, client, domain);
      } catch (e) {
        console.error(JSON.stringify({ msg: 'prepop reconcile (refresh) failed', domain, error: String((e as Error)?.message ?? e).slice(0, 200) }));
      }
    }
  })().catch((e) => console.error(JSON.stringify({ msg: 'prepop reconcile (refresh) failed', error: String((e as Error)?.message ?? e).slice(0, 200) }))));
}

/** Which domain this request may act on, from a raw domain value (query for reads, JSON body for writes):
 *  delegated is locked to its own; service/reseller takes the supplied domain. The ALLOWED_DOMAINS gate
 *  applies to BOTH modes — a domain outside it is refused (403). */
function requireDomainValue(auth: Auth, raw: string, env: Env): string {
  const param = normDomain(raw ?? '');
  let domain: string;
  if (auth.lockedDomain) {
    const locked = normDomain(auth.lockedDomain);
    if (param && param !== locked) throw new HttpError(403, 'This token may only read its own domain');
    domain = locked;
  } else if (auth.defaultDomain) {
    domain = param || normDomain(auth.defaultDomain); // reseller: any domain; own when ?domain absent
  } else {
    if (!param) throw new HttpError(400, 'Provide ?domain=<domain>');
    domain = param;
  }
  if (domainBlocklist(env).has(domain)) throw new HttpError(403, `Domain "${domain}" is blocked`);
  const allow = domainAllowlist(env);
  if (allow && !allow.has(domain)) throw new HttpError(403, `Domain "${domain}" is not in ALLOWED_DOMAINS`);
  return domain;
}

/**
 * Who to record as having made a decision, for an audit column that outlives the session.
 *
 * `principal.id` is the EFFECTIVE identity, which under a masquerade is the masked user — so recording
 * it alone would credit a customer's account with a decision their reseller made. When a mask is in
 * effect the label names both, operator first, because the operator is the one who chose.
 */
function principalLabel(p: Principal): string {
  return p.operator ? `${p.operator.id} as ${p.id}` : p.id;
}

/** Read-route convenience: the domain comes from `?domain=`. */
function requireDomain(auth: Auth, url: URL, env: Env): string {
  return requireDomainValue(auth, url.searchParams.get('domain') ?? '', env);
}

/**
 * Feature gate for WRITE routes. Unlike the read `requireFeature`, a missing principal fails CLOSED: a
 * write must never proceed without a delegated identity (there is no "service-token write" path). Then
 * the usual policy check.
 */
function requireWriteFeature(auth: Auth, feature: string, policies: FeaturePolicies): void {
  if (!auth.principal) throw new HttpError(403, `Not authorized: ${feature} (writes require a delegated ns_t)`);
  if (!can(auth.principal, feature, policies)) throw new HttpError(403, `Not authorized: ${feature}`);
}

/**
 * The write safety rail (deploy-level; NS + Ringotel are LIVE). A write may only mutate a domain on the
 * RINGOTEL_WRITE_DOMAINS allowlist — empty ⇒ ALL writes refused (fail-closed), '*' ⇒ all scope-permitted.
 * Orthogonal to the feature gate (WHO) — this bounds WHERE.
 */
function assertDomainWritable(domain: string, writeDomains: string[] | '*'): void {
  if (!isDomainWritable(domain, writeDomains))
    throw new HttpError(403, `Writes are not enabled for domain "${domain}"`, 'RINGOTEL_WRITE_DOMAINS does not permit this domain (empty ⇒ all writes refused)');
}

/**
 * Force a fresh live ns_t re-validation before a write (closes the revocation gap — a server-side logout
 * must not leave a cached "valid" verdict good enough to mutate). Driven by needsFreshAuth('write').
 */
async function requireFreshAuth(auth: Auth, env: Env): Promise<void> {
  const fresh = await verify(auth.token, { server: env.NS_SERVER, mode: 'live', expectedIss: portalIss(env), forceFresh: true, cache: new CacheApiVerdictCache(caches.default) });
  if (!fresh.ok) {
    const status = fresh.live === 'invalid' ? (fresh.statusCode ?? 401) : 502;
    throw new HttpError(status, 'Write requires a fresh token; re-validation failed', fresh.reason);
  }
}

const encPath = (s: string): string => encodeURIComponent(s);
const str = (v: unknown): string => (v == null ? '' : String(v)).trim();

/**
 * Adapt a raw NS user record into the eligibility engine's normalized shape. Field names are read
 * defensively across v1/v2 spellings — the exact set is confirmed against the live API in the deploy
 * verify step. `srv_code` non-blank marks a system/service user (HARD-excluded).
 */
const EMAIL_KEYS = ['email', 'email-address', 'email_address', 'emailaddress'] as const;

/**
 * Does this record carry an email field AT ALL — regardless of its value?
 *
 * The distinction matters on the unattended event path. A record read with a projected or
 * permission-limited credential can come back *successfully* with the email field simply absent, which
 * `firstEmail` cannot tell apart from "present and blank". Treating that as a removal would push a blank
 * address to every user the read covered. NetSapiens itself always includes the key (verified live: a user
 * with no address returns `email: ""`), so an absent key means the RESPONSE was narrowed, not that the
 * address was cleared.
 */
function hasEmailField(u: Record<string, unknown>): boolean {
  return EMAIL_KEYS.some((k) => k in u);
}

/** First non-blank email across the likely v2 field spellings (a user may carry several). */
function firstEmail(u: Record<string, unknown>): string {
  for (const k of EMAIL_KEYS) {
    const v = u[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (Array.isArray(v)) for (const e of v) if (typeof e === 'string' && e.trim()) return e.trim();
  }
  return '';
}

/**
 * The caller's OWN facts, for `{var}` substitution in added menu entries. Sourced from the `~` self-read,
 * so a user can only ever interpolate themselves — there is no path to another user's name or address.
 * Missing fields resolve to an empty string rather than a literal placeholder.
 */
function menuVars(u: Record<string, unknown> | null, ext: string, domain: string): Record<string, string> {
  const r = u ?? {};
  const fname = str(r['first-name'] ?? r['first_name'] ?? r['name-first-name']);
  const lname = str(r['last-name'] ?? r['last_name'] ?? r['name-last-name']);
  const name = str(r['display-name'] ?? r['name'] ?? r['subscriber_name']) || [fname, lname].filter(Boolean).join(' ');
  return { ext, domain, email: firstEmail(r), fname, lname, name };
}

/**
 * NetSapiens' per-user *List in Directory* switch, as the library's THREE-STATE `listedInDirectory`.
 *
 * `yes` ⇒ listed, `no` ⇒ hidden, and **anything else leaves the key out entirely** — the same contract
 * email follows (`emailForWrite`), for the same reason: a read that was projected, narrowed, or returned a
 * shape we do not recognise must read as "we did not learn this", never as "the user is hidden". Only
 * `false` fires the exclusion, so an absent key is the safe answer and an invented one is not.
 *
 * `||` rather than `??` between the two field spellings: a present-but-blank first field is no answer, so
 * the second spelling still gets its turn.
 */
function directoryListing(u: Record<string, unknown>): { listedInDirectory?: boolean } {
  const raw = (str(u['directory-name-visible-in-list-enabled']) || str(u['dir_list'])).toLowerCase();
  if (raw === 'yes') return { listedInDirectory: true };
  if (raw === 'no') return { listedInDirectory: false };
  return {};
}

function nsUserToElig(u: Record<string, unknown>, ext: string, deviceCount: number): EligUser {
  const first = str(u['first-name'] ?? u['first_name'] ?? u['name-first-name']);
  const last = str(u['last-name'] ?? u['last_name'] ?? u['name-last-name']);
  const display = str(u['display-name'] ?? u['name'] ?? u['subscriber_name']);
  const srvCode = str(u['srv_code'] ?? u['srv-code'] ?? u['service-code']);
  return { ext, srvCode, email: firstEmail(u), names: [first, last, display].filter(Boolean), deviceCount, ...directoryListing(u) };
}

/**
 * The NS email to send on an app-directory write, honoring `ActivationOpts.email`'s three states:
 * `undefined` = we don't know (touch nothing), `''` = the user genuinely has none (propagate the
 * removal), a string = the current address.
 *
 * Two ways to not know, and only one of them is a failed request:
 *  1. **The read failed** (`record` is null) — the obvious case.
 *  2. **The session is MASQUERADING.** Email is auth-adjacent, and the portal does not let an operator
 *     view or change a masked user's address — so a read on that session may be REDACTED rather than
 *     truthful, and a redacted field is indistinguishable from a removed one. Propagating it would
 *     silently wipe a good address, which is exactly what the three-state contract exists to prevent.
 *     So a blank read under a mask means "unknown", never "removed". A non-blank value is still trusted:
 *     it can only have come from the record. (The client already disables these controls while masked;
 *     this is the server-side half, and it fails closed whether or not NS actually redacts the field.)
 */
export function emailForWrite(
  record: Record<string, unknown> | null,
  ext: string,
  principal: Principal | undefined,
): string | undefined {
  if (!record) return undefined;
  const email = nsUserToElig(record, ext, 0).email;
  if (email) return email;
  // No usable address. Blank-because-narrowed is NOT blank-because-removed: if the record carries no
  // email field at all, the read was projected rather than the address cleared, so say "unknown".
  if (!hasEmailField(record)) return undefined;
  return principal?.operator ? undefined : '';
}

/**
 * The single display name to push into Ringotel for an NS user: `First Last` when either part exists,
 * else an explicit display-name field. Deliberately does NOT fall back to `subscriber_name`/`name` — in
 * NS those carry the extension number (n8n uses `subscriber_name` as the `<ext>r` device base), which
 * would poison the Ringotel name. Distinct from `nsUserToElig().names`, which unions all parts for the
 * eligibility contains-matchers; here we want ONE clean name, not a concatenation. Caller falls back to
 * the extension when this is blank.
 */
function nsDisplayName(u: Record<string, unknown>): string {
  const first = str(u['first-name'] ?? u['first_name'] ?? u['name-first-name']);
  const last = str(u['last-name'] ?? u['last_name'] ?? u['name-last-name']);
  const full = [first, last].filter(Boolean).join(' ').trim();
  return full || str(u['display-name'] ?? u['name-full-name']);
}

/**
 * Cross-domain reseller reads are SENSITIVE: re-validate the token live (force-fresh, bypassing the
 * verdict cache) so a server-side logout/revocation is caught immediately instead of after the TTL.
 * No-op outside portal backend mode, for non-reseller principals, or for own-domain reads (those stay
 * cache-fronted). Throws (401/502) if the fresh check fails.
 */
async function maybeElevate(auth: Auth, domain: string, env: Env): Promise<void> {
  if (!auth.principal || !auth.defaultDomain) return;         // only reseller principals (any mode) read cross-domain
  if (domain === normDomain(auth.principal.domain)) return;   // own-domain read: cache is fine
  const fresh = await verify(auth.token, { server: env.NS_SERVER, mode: 'live', expectedIss: portalIss(env), forceFresh: true, cache: new CacheApiVerdictCache(caches.default) });
  if (!fresh.ok) {
    const status = fresh.live === 'invalid' ? (fresh.statusCode ?? 401) : 502;
    throw new HttpError(status, 'Cross-domain read requires a fresh token; re-validation failed', fresh.reason);
  }
}

/**
 * Authorization probe for the Ringotel routes. Those resolve data from the fleet-wide RINGOTEL_API_KEY
 * keyed only by domain string — so, unlike /flow and /entities (which read through the caller's NsClient
 * and inherit the NS 401/403 scope boundary for free), they'd otherwise serve ANY domain to any
 * reseller. Before serving, confirm the caller's own ns_t can read `domain` via a cheap GET /domains/{d}:
 * an NS 401/403 means this token isn't scoped to that domain ⇒ 403. Only needed for reseller
 * cross-domain reads — own-domain reads are trivially in-scope, standalone mode is the internal tool, and
 * Office-Manager principals are domain-locked upstream (requireDomain). See SECURITY-REVIEW.md §1.
 */
async function assertDomainReadable(client: NsClient, domain: string): Promise<void> {
  try {
    await client.get(`/domains/${encodeURIComponent(domain)}`);
  } catch (err) {
    if (err instanceof NsApiError && (err.status === 401 || err.status === 403))
      throw new HttpError(403, 'This token may not read that domain');
    throw err; // 5xx/other → surfaces as a generic 502, never a false allow
  }
}

/**
 * Merge `appStatusView`'s connection/warning view fields onto one `UserAppStatus` record for the client.
 * Applied here, in the Worker, rather than in `ringotel.ts`: `usersStatusMap` is the data layer and stays
 * ignorant of what the client does with a conflict, and `appAccess.ts` (the decision/view layer) is
 * already imported here alongside `ringotel.ts` — importing it INTO `ringotel.ts` instead would pull a
 * client-facing view concern into the data layer for no reason. One function, called at every place a
 * `UserAppStatus` record reaches a response body, so `/rapp/users` (bulk), `/rapp/user` (single, both the
 * cached and `?fresh=1` paths) and anything else built on `usersStatusForDomain`/`usersStatusForDomainFresh`
 * can't independently forget it.
 */
function withConnectionView(u: UserAppStatus): UserAppStatus & { warning?: 'connection-conflict' } {
  return { ...u, ...appStatusView(u) };
}

/** Shared status projection: does `domain` have a bound Ringotel org (`present`), and is `ext` activated
 * within it (`active`)? Reads the cached org-users blob (~10-min TTL) — the SAME source the admin
 * `/rapp/user` route uses, so self + admin reads share one Ringotel AdminAPI call. */
async function computeUserStatus(domain: string, ext: string, env: Env, cache: Cache): Promise<{ present: boolean; active: boolean; status: unknown; age?: number }> {
  const all = await usersStatusForDomain(domain, env, cache, { refresh: false });
  const present = !!all.active;
  const raw = present && ext && all.users ? (all.users[ext] ?? null) : null;
  const status = raw ? withConnectionView(raw) : null;
  const active = present && !!(status && status.activated);
  return { present, active, status, ...(typeof all.age === 'number' ? { age: all.age } : {}) };
}

/** Resolve the CALLER's own NS user via the `~` self-wildcard — NS resolves it from the bearer token, so
 * it is authoritative and cannot be aimed at another user. Returns the base extension + domain (+ the raw
 * record for email). Falls back to the signed principal if the read fails. `~` is a literal wildcard —
 * never encPath it. */
async function resolveSelfNsUser(client: NsClient, principal: Principal): Promise<{ ext: string; domain: string; record: Record<string, unknown> | null }> {
  const rec = (await client.get('/domains/~/users/~').catch(() => null)) as Record<string, unknown> | null;
  const ext = rec && typeof rec.user === 'string' && rec.user.trim() ? rec.user.trim() : principal.user;
  const domain = normDomain(rec && typeof rec.domain === 'string' && rec.domain.trim() ? rec.domain.trim() : principal.domain);
  return { ext, domain, record: rec };
}

/**
 * Per-user eligibility verdict for `ext`, via the SAME engine call `/rapp/user` uses (an NS user
 * read + device count fed through `evaluateEligibility`) — NOT `orgStatusForDomain`'s `eligible`, which
 * is an org-level stub, not a per-user verdict. Best-effort: any read failure yields `null` so the
 * caller degrades (treats as ineligible) rather than fabricating a pass.
 *
 * Also returns the raw `devs` read (whatever `client.get` resolved, or `null` on a failed/absent read)
 * so a caller that ALSO needs the device list — `/rapp/user`'s no-ns-device health flag — can reuse
 * it instead of re-issuing the same devices GET a second time (one implementation, one NS round-trip).
 */
async function evaluateEligibilityForExt(
  client: NsClient,
  domain: string,
  ext: string,
  env: Env,
  isReseller: boolean,
  emailNotRequired = false,
): Promise<{ activatable: boolean; tier: string; reasons: string[]; devs: unknown; nsUser: Record<string, unknown> } | null> {
  if (!ext) return null;
  const nsUser = (await client.get(`/domains/${encPath(domain)}/users/${encPath(ext)}`).catch(() => null)) as Record<string, unknown> | null;
  if (!nsUser) return null;
  const devs = await client.get(`/domains/${encPath(domain)}/users/${encPath(ext)}/devices`).catch(() => null);
  const devCount = Array.isArray(devs) ? devs.length : 0;
  const rtConfig = resolveRingotelConfig(env);
  const e = evaluateEligibility(nsUserToElig(nsUser, ext, devCount), { domain, isReseller, emailNotRequired }, rtConfig);
  return { activatable: e.activatable, tier: e.tier, reasons: e.reasons, devs, nsUser };
}

/**
 * The app-access sign-in projection for one user — SHARED by /me/app-access (self, record from `~`) and
 * /rapp/user (admin, record = the target user). One implementation so self + admin cannot drift.
 * `record === null` means the NS self/user read failed ⇒ fail-closed to `unavailable` on the SSO path.
 */
async function computeAppAccessProjection(
  client: NsClient, ext: string, domain: string, record: Record<string, unknown> | null,
  env: Env, isReseller: boolean, cache: Cache,
): Promise<{ present: boolean; mode: AppAccessMode; username?: string; appDomain?: string; hPIE?: boolean; downloads: DownloadLink[]; hide: string[]; label: string }> {
  const rec = record ?? {};
  const hide = parseHideList(env, domain);
  const downloads = parseDownloads(env);
  const label = (env.RINGOTEL_LABEL ?? '').trim() || 'Ringotel';

  const org = await orgStatusForDomain(domain, env, cache);
  if (!org.active) return { present: false, mode: 'unavailable', downloads: [], hide, label };

  const s = await computeUserStatus(domain, ext, env, cache);
  const st = (s.status ?? {}) as { activated?: boolean; username?: string };

  const ssoActive = ssoEnabled(org.ssoService, env);
  const elig = ssoActive
    ? await evaluateEligibilityForExt(client, domain, ext, env, isReseller, true) // emailNotRequired on SSO
    : null;
  const eligibilityAttempted = ssoActive;
  if (ssoActive && (record === null || (eligibilityAttempted && elig === null))) {
    return { present: true, mode: 'unavailable', downloads, hide, label };
  }

  const decision = resolveAppAccess({
    orgActive: true,
    ssoService: org.ssoService,
    accountStatus: str(rec['account-status']),
    userScope: str(rec['user-scope']),
    eligible: elig?.activatable ?? false,
    hardExcluded: elig?.tier === 'hard',
    activated: st.activated ?? false,
    autoActivate: autoActivates(domain, env),
    loginUsername: str(rec['login-username']), // VERBATIM — never assembled as `${ext}@${domain}`
    nsDomain: domain, // only to SHORTEN a login already on this domain — still never assembled from parts
    sipUsername: st.username,
  }, env);

  const usableMode = decision.mode === 'sso' || decision.mode === 'password';
  return {
    present: true,
    mode: decision.mode,
    ...(usableMode && org.appDomain ? { appDomain: org.appDomain } : {}),
    ...(decision.username ? { username: decision.username } : {}),
    // Whether the credentials email carries the password itself or hides it behind a one-time link is a
    // per-org setting we can now read, so the password instruction states the user's ACTUAL case instead
    // of hedging across both. Only meaningful on the password path; absent ⇒ the client keeps hedging.
    // Terse on purpose — this is serialized to the browser (see OrgStatusResponse.hPIE).
    ...(decision.mode === 'password' && typeof org.hPIE === 'boolean' ? { hPIE: org.hPIE } : {}),
    downloads, hide, label,
  };
}


/** Default ON: only an explicit falsy value keeps the old reuse-the-stored-password behaviour. */
function rotateSipOnActivate(env: Env): boolean {
  return !/^(0|false|no|off)$/i.test((env.RINGOTEL_ROTATE_SIP_ON_ACTIVATE ?? '').trim());
}

/**
 * Resolve the ONE connection a write must act on.
 *
 * `mayCreate` is the whole distinction. An operation on an existing record can find its connection —
 * the record is the answer. An operation that CREATES one cannot: on a multi-connection domain nothing
 * here knows which connection a new user belongs to, and picking the first would silently provision
 * people onto the wrong one. That decision is the configured default connection, which is Half B; until
 * it exists, creation on such a domain refuses rather than guesses.
 */
function resolveWriteConnection(
  org: OrgResolution & { users?: User[] },
  ext: string,
  opts: { mayCreate: boolean },
): { orgid: string; branchid: string } {
  if (org.status === 'none') throw new HttpError(404, 'No app organization is configured for this domain');
  if (org.status === 'ambiguous') throw new HttpError(409, 'App organization binding is ambiguous for this domain');
  if (org.status === 'active') {
    // SINGLE CONNECTION — must behave exactly as it did before this feature existed, message included.
    // The reset routes carried their own existence check and 404; folding it in here keeps their
    // response byte-identical instead of quietly rewording it.
    //
    // `buildExtIndex`, NOT `locateConnection`: the two disagree on a record whose `branchid` is ABSENT.
    // buildExtIndex accepts it (the API does return such records, and excluding them would hide a live
    // user); locateConnection requires a match against the bound set. Using the latter here would 404
    // a working user on a single-connection domain — the exact kind of silent change this constraint
    // exists to prevent.
    if (!opts.mayCreate && !buildExtIndex(org.users ?? [], org.entry.branchid).get(ext)) {
      throw new HttpError(404, 'No app user to reset for this extension');
    }
    return { orgid: org.entry.orgid, branchid: org.entry.branchid };
  }

  const at = locateConnection((org.users ?? []) as never[], org.branches.map((b) => b.branchid), ext);
  if (at.kind === 'one') return { orgid: org.orgid, branchid: at.branchid };
  if (at.kind === 'conflict') {
    throw new HttpError(409, `Extension ${ext} exists on more than one app connection — resolve the duplicate before changing it`);
  }
  if (opts.mayCreate) {
    throw new HttpError(409, 'This domain has more than one app connection and no default is configured — create the user on the intended connection first');
  }
  throw new HttpError(404, 'No app user to reset for this extension');
}

/**
 * `RINGOTEL_PREPOP_INCLUDE_SOFT` as a boolean.
 *
 * One parse for every door. The domain plan and the per-extension event path both decide whether a SOFT
 * verdict may act, and they must decide it the same way — two copies of this regex were two chances for
 * one door to start removing records the other leaves alone.
 */
const prepopIncludeSoft = (env: Pick<Env, 'RINGOTEL_PREPOP_INCLUDE_SOFT'>): boolean =>
  /^(1|true|yes|on)$/i.test((env.RINGOTEL_PREPOP_INCLUDE_SOFT ?? '').trim());

/**
 * One NetSapiens record, projected onto the input the prepop rule reads. Both doors reach it — the domain
 * planner over a `/users` list, and the event door over a single-user re-read — and both have to make the
 * same two judgement calls, so they make them in one place.
 *
 * **The device count is DROPPED, never fabricated.** Counting devices would be one extra API call per user
 * across a whole domain, and a wrong count is worse than an absent one: `excludeNoDevices` tightens name
 * matching only when the count is exactly 0, so an invented zero turns every SHARED/VOICEMAIL-named
 * placeholder into a removal on an inference. `planExtensionReconcile` refuses a soft removal while the
 * count is unknown, which is exactly the behaviour both callers want.
 *
 * **Email is three-state**, the same rule `emailForWrite` applies to a single-user read: a record carrying
 * no email FIELD is a narrowed response, not a cleared address. The reconcile fold WRITES `email` on
 * drift, so flattening "unknown" to `''` would push a blank over every good address a projected read
 * happened to omit.
 */
function toPrepopInput(rec: Record<string, unknown>, ext: string): PrepopInput {
  const { deviceCount: _dropped, ...elig } = nsUserToElig(rec, ext, 0);
  const email = hasEmailField(rec) ? firstEmail(rec) : undefined;
  return { ext, name: nsDisplayName(rec), elig, ...(email !== undefined ? { email } : {}) };
}

/**
 * Build the pre-population plan for a domain: read the NetSapiens users, read the Ringotel branch, and
 * decide which users lack a directory entry. Shared by preview and apply so the two cannot disagree —
 * apply re-plans rather than trusting anything the client sends back.
 *
 * **The reconcile has no principal, so it takes no reseller scope.** The question this feature answers is
 * "would this user auto-provision on SSO login", which is a fact about the user and the deployment, not
 * about whoever happens to be looking. `RINGOTEL_RESELLER_OVERRIDE` exists to let a reseller force ONE
 * activation they are watching; threaded in here it would silently widen a whole-domain sweep — the same
 * domain would plan differently depending on which door reached it, and a reseller's preview would create
 * placeholders the cron then removes. So `isReseller` is fixed `false` for every door, and there is no
 * parameter to pass it through.
 */
async function buildPrepopPlan(client: NsClient, env: Env, cache: Cache, domain: string) {
  const org = await resolveForWrite(env, cache, domain);
  if (org.status === 'none') throw new HttpError(404, 'No app organization is configured for this domain');
  if (org.status === 'ambiguous') throw new HttpError(409, 'App organization binding is ambiguous for this domain');
  if (org.status === 'multi') {
    // Bulk pre-population creates many records at once; on a multi-connection domain there is no basis
    // to choose a connection for any of them. Half B's default connection is what unblocks this.
    throw new HttpError(409, 'This domain has more than one app connection — bulk pre-population needs a default connection');
  }

  // A FAILED list read is `null`, never `[]`. The difference is the whole directory: an empty list says
  // "NetSapiens has nobody here", which the reconcile fold would answer by removing every placeholder.
  // A body that arrives in an unexpected SHAPE is the same kind of non-evidence, so it is `null` too.
  const raw = await client.get(`/domains/${encPath(domain)}/users`).catch(() => null);
  const nsUsers = Array.isArray(raw) ? (raw as Record<string, unknown>[]) : null;
  const rtConfig = resolveRingotelConfig(env);

  const inputs: PrepopInput[] = (nsUsers ?? []).map((u) => toPrepopInput(u, str(u['user'] ?? u['extension'])));

  const plan = planDirectoryReconcile(nsUsers === null ? null : inputs, org.users ?? [], {
    domain,
    branchid: org.entry.branchid,
    suffix: rtConfig.suffix,
    // Never the caller's scope — see this function's doc comment.
    isReseller: false,
    config: rtConfig,
    includeSoft: prepopIncludeSoft(env),
    // One removal cap for the whole feature: the sweep's `NS_EVENTS_SWEEP_MAX`. Removing placeholders is
    // the same act whichever door reached it, so a second knob would only let the two disagree.
    maxRemove: parseNsEventsConfig(env).sweepMax,
  });
  return { plan, org };
}

/**
 * Plan + apply the directory reconcile for ONE domain and invalidate the org's user cache. The single
 * function behind every service-token door (event tier, cron, refresh door) and the apply route, so
 * "what a reconcile does" has exactly one definition.
 *
 * **One reconcile per domain at a time.** The plan is a read-then-write over a directory every other door
 * can also be changing: two runs that both read an extension as absent will both create it, and Ringotel
 * will happily hold two records for one extension. The doors are independent by design — an event, the
 * hourly cron, an operator's refresh, an explicit apply — so serializing them cannot live in any one of
 * them; it belongs here, on the function they all pass through. The lock is taken BEFORE planning,
 * because the plan is where the stale read is made, and released in a `finally`, because a run that
 * throws must not wedge the domain until the TTL lapses.
 *
 * A locked run is a NON-EVENT, not a failure: it reports `abort` / `locked` and writes nothing, because
 * the run already holding the lock is about to do the same work with a fresher read. See
 * `takePrepopLock` for the honest limit — it is a same-colo coalescer, not a distributed mutex.
 */
export async function reconcileDomainDirectory(env: Env, cache: Cache, client: NsClient, domain: string) {
  const runId = await takePrepopLock(cache, scopeOf(env), domain);
  if (!runId) {
    console.log(JSON.stringify({ msg: 'prepop reconcile skipped', domain, reason: 'locked' }));
    // No `orgid`: resolving one costs the Ringotel directory read this abort exists to avoid, and no
    // caller reads it. Absent is honest where a `''` would look like an answer.
    return { plan: emptyPlan('abort', 'locked'), result: { created: 0, updated: 0, removed: 0, removedExts: [], failed: [] }, orgid: undefined };
  }
  try {
    return await runDomainReconcile(env, cache, client, domain);
  } finally {
    // By id: if this run overran the TTL and another has since taken the lock, releasing here would
    // unlock a domain that run is still writing to.
    await releasePrepopLock(cache, scopeOf(env), domain, runId);
  }
}

/** The reconcile itself, inside the lock {@link reconcileDomainDirectory} holds. Split out only so the
 *  `finally` cannot be separated from the body it releases for. */
async function runDomainReconcile(env: Env, cache: Cache, client: NsClient, domain: string) {
  const { plan, org } = await buildPrepopPlan(client, env, cache, domain);
  const rtWrite = makeWriteClient(env);
  const writer: ReconcileWriter = {
    createUser: rtWrite.createUser.bind(rtWrite),
    updateUser: rtWrite.updateUser.bind(rtWrite),
    deleteUser: rtWrite.deleteUser.bind(rtWrite),
    // `ns-gone` is an inference from a LIST read, and a truncated or filtered page says the same thing as
    // a departure. So every removal is confirmed against NetSapiens one extension at a time, on the SAME
    // 404-only rule the orphan sweep uses (`authorisesDeactivation`): a failed read is `false`, never a
    // licence to delete.
    confirmGone: async (ext) => (await readNsUser(client, domain, ext)).kind === 'gone',
  };
  const result = await applyDirectoryReconcile(writer, org.entry.orgid, org.entry.branchid, plan);
  if (result.created + result.updated + result.removed > 0) await invalidateOrgUsers(cache, scopeOf(env), org.entry.orgid);
  console.log(JSON.stringify({ msg: 'prepop reconcile', domain, status: plan.status, ...(plan.reason ? { reason: plan.reason } : {}), created: result.created, updated: result.updated, removed: result.removed, failed: result.failed.length, truncated: plan.truncated }));
  // One line per DELETED extension, beside the domain summary rather than instead of it. A count is
  // enough for a create or an update — the record is still there to look at. A delete leaves nothing
  // behind, so `removed: 1` across five domains is an unanswerable question the next morning, which is
  // exactly what a fleet run produced. Named per extension, with the verdict that authorised it.
  for (const r of result.removedExts) {
    console.log(JSON.stringify({ msg: 'prepop reconcile removed', domain, ext: r.ext, reason: r.reason }));
  }
  // Failures were only ever a COUNT in the summary above, which has the same problem one step earlier:
  // "failed: 1" names neither the extension nor the operation. Warn, not log — a failed write is drift
  // that will still be there next hour.
  for (const f of result.failed) {
    console.warn(JSON.stringify({ msg: 'prepop reconcile op failed', domain, ext: f.ext, op: f.op, error: f.error }));
  }
  if (plan.truncated) console.warn(JSON.stringify({ msg: 'prepop reconcile truncated', domain, cap: parseNsEventsConfig(env).sweepMax }));
  return { plan, result, orgid: org.entry.orgid as string | undefined };
}


// ── NetSapiens event subscriptions ────────────────────────────────────────────────────────────────────
// The receiver is an UNAUTHENTICATED inbound write path, so it is gated by config alone (`requireFeature`
// would fail OPEN here — it returns, rather than throws, when there is no principal). Verification lives
// in nsEvents.ts; this is the wiring plus the "re-read NetSapiens, then sync" step.

/** Cap on a single delivery. Generous — NS batches a few seconds of changes, not a backlog. */
const NS_EVENT_MAX_BYTES = 1_000_000;

/**
 * Read one NS user for an event, distinguishing the three outcomes that matter.
 *
 * The original code collapsed 404 and transient failure into one `null`, which is correct for identity
 * sync (both mean "do nothing") and **fatal for offboarding**: a 404 is the authorisation to deactivate,
 * and a 500 or a timeout must never be mistaken for one. `NsClient` throws `NsApiError` carrying
 * `.status`, so the split is exact rather than inferred from a message.
 */
export type NsUserReadResult =
  | { kind: 'ok'; rec: Record<string, unknown> }
  | { kind: 'gone' }
  | { kind: 'failed'; status?: number };

export async function readNsUser(
  client: Pick<NsClient, 'get'>,
  domain: string,
  ext: string,
): Promise<NsUserReadResult> {
  try {
    const rec = (await client.get(`/domains/${encPath(domain)}/users/${encPath(ext)}`)) as Record<string, unknown> | null;
    // A 200 carrying nothing is not a deletion — NS answered, so absence here is a shape surprise, not
    // evidence. Treat it as a failed read so it can never authorise a deactivation.
    if (!rec || typeof rec !== 'object') return { kind: 'failed' };
    return { kind: 'ok', rec };
  } catch (e) {
    const status = e instanceof NsApiError ? e.status : undefined;
    if (status === 404) return { kind: 'gone' };
    return { kind: 'failed', ...(status !== undefined ? { status } : {}) };
  }
}

/**
 * Is this NetSapiens user in `reset` state? Trimmed, case-insensitive, and exact — `pwd reset` is a
 * password reset, a different and entirely ordinary thing, so a substring test would offboard half a
 * domain. The values seen on this platform are `standard` · `new` · `reset` · `pwd reset`.
 *
 * **"Reset User" is an offboarding.** It strips the user's name, email, password and soft-phone devices
 * and parks the account in setup state, ready to be recycled for the next hire. Nothing of the person
 * remains; only the shell does. So everything that made a DELETED user's app record worth deactivating
 * is true here too — and the record is the one thing NetSapiens cannot strip, because it does not own it.
 *
 * Pure, and always applied to a RE-READ of the user, never to an event payload.
 */
export function isResetAccount(rec: Record<string, unknown>): boolean {
  return str(rec['account-status']).trim().toLowerCase() === 'reset';
}

/**
 * The ONE authorisation rule both offboarding tiers share (fix-wave F1, 2026-07-31): a candidate may be
 * deactivated only when the confirming re-read says so, and there are exactly TWO ways it can.
 *
 * - **`gone`** — a literal 404. The user was deleted.
 * - **`ok` + `account-status: reset`** — the user is still there, but NetSapiens has stripped everything
 *   that made them a user (see {@link isResetAccount}). The record exists, so `gone` can never describe
 *   this case; it needs its own evidence, and this is it.
 *
 * Any other `ok` means the candidate is a LIVE user: whatever produced it (a stale cache, a truncated or
 * filtered `/users` listing) was wrong, and the safe response is to refuse and log it loudly — that
 * refusal is itself the strongest available signal that the list read was bad. `failed` means the read
 * didn't resolve either way and must never be mistaken for either kind of departure. Pulled out as a
 * pure predicate so the decision is unit-testable without a network (see `runOrphanSweep`, which is
 * I/O-bound and consumes it).
 */
export function authorisesDeactivation(read: NsUserReadResult): boolean {
  if (read.kind === 'gone') return true;
  return read.kind === 'ok' && isResetAccount(read.rec);
}

/**
 * A reset account nobody has been named on yet: `reset` AND no display name. Nothing of the person is
 * left, and nobody new has arrived — so the extension's app record is the ONLY place the old name still
 * appears, and a deactivated record is still listed in the app directory everyone else on the domain
 * sees. Once the extension is named for the next hire it is no longer vacated, and the directory
 * reconcile creates that person's placeholder fresh.
 */
export function isVacatedAccount(rec: Record<string, unknown>): boolean {
  return isResetAccount(rec) && !nsDisplayName(rec).trim();
}

/**
 * What offboarding does to an extension, decided from the CONFIRMING re-read — never from the list or
 * the event that nominated it, so a name set between the two can only soften a delete to a deactivate.
 * `null` = nothing (see {@link authorisesDeactivation}, which this agrees with on whether to act at all).
 *
 * `delete` mode deletes a gone extension's records and a VACATED one's; a reset account already named for
 * the next hire is only deactivated, in every mode.
 */
export function offboardVerb(read: NsUserReadResult, mode: 'deactivate' | 'delete'): 'delete' | 'deactivate' | null {
  if (!authorisesDeactivation(read)) return null;
  const removable = read.kind === 'gone' || (read.kind === 'ok' && isVacatedAccount(read.rec));
  return removable && mode === 'delete' ? 'delete' : 'deactivate';
}

/**
 * Whether this batch is about to lose real work to a missing Ringotel key (diagnosability fix, 2026-07-31,
 * replacing the reverted F3 — see `parseNsEventsConfig`'s doc comment). Pulled out as a pure predicate for
 * the same reason as `nsEventLimitDecision`/`authorisesDeactivation` above: testable without the network
 * calls `processNsEventUsers` makes.
 *
 * `NS_EVENTS=on` may legally arm with no Ringotel key — a future non-Ringotel handler is legal, and that is
 * a design decision, not an oversight. But every handler wired in TODAY (identity sync, offboard, device
 * repair) writes through Ringotel via `makeWriteClient`, so an armed batch with no key is about to fail on
 * every user in it. `userCount === 0` means there is nothing about to fail, so nothing to warn about.
 */
export function nsEventsMissingRingotelKey(env: Pick<Env, 'RINGOTEL_API_KEY'>, userCount: number): boolean {
  return userCount > 0 && !(env.RINGOTEL_API_KEY ?? '').trim();
}

/** What one event-door reconcile did, for the log line. */
type EventPrepopOutcome = 'created' | 'updated' | 'removed' | 'none' | 'multi-connection' | 'no-connection';

interface EventPrepopArgs {
  env: Env;
  cache: Cache;
  domain: string;
  ext: string;
  /**
   * The NetSapiens re-read for this extension, carried as the discriminated result rather than as a
   * record-or-null. `gone` is a literal 404 and is the ONLY warrant for removing a placeholder; `failed`
   * is deliberately not in the type, so a read that did not resolve cannot reach this door at all.
   */
  read: Extract<NsUserReadResult, { kind: 'ok' | 'gone' }>;
  org: OrgResolution & { users?: User[] };
  rtConfig: RingotelConfig;
}

/**
 * The event door's slice of the directory reconcile: ONE extension, one verdict, applied.
 *
 * The rule is `planExtensionReconcile` — the same function the cron and the apply route fold over a whole
 * domain — so the fast path and the converging path can never disagree about a person. What differs is
 * only the evidence: here it is this event's own single-user re-read, not a domain list.
 *
 * ⚠️ **Why this may call `deleteUser` directly, bypassing `applyDirectoryReconcile`'s `confirmGone`.**
 * That confirmation exists because an `ns-gone` verdict off a LIST read is an inference — a truncated or
 * filtered page looks exactly like a departure — so the fold re-asks NetSapiens one extension at a time.
 * Here the re-read IS that confirmation and it has already happened: the absent record can only come from
 * `readNsUser` answering `gone`, which is a literal 404. That invariant used to be a runtime check beside a
 * `rec: Record | null`, because the pair could desync; {@link EventPrepopArgs.read} carries the outcome
 * itself, so a `failed` read is now unrepresentable at this call and there is nothing left to check.
 *
 * Creating needs exactly ONE connection, so a `multi` domain refuses and says so; its located records are
 * still handled by the sync/offboard paths around this call, and creation waits for the configured default
 * connection.
 */
async function reconcileOneFromEvent(a: EventPrepopArgs): Promise<EventPrepopOutcome> {
  if (a.org.status !== 'active') return a.org.status === 'multi' ? 'multi-connection' : 'no-connection';

  // `gone` is the absent record, and the type admits no third outcome. Nothing has counted this user's
  // devices at this point either (the device-repair block does its own listing, later, and only when
  // `cfg.deviceRepair` asks), so the unknown count `toPrepopInput` carries through is the honest one here.
  const ns: PrepopInput | null = a.read.kind === 'ok' ? toPrepopInput(a.read.rec, a.ext) : null;

  const v = planExtensionReconcile(ns, a.ext, a.org.users ?? [], {
    domain: a.domain,
    branchid: a.org.entry.branchid,
    suffix: a.rtConfig.suffix,
    // A service-token path has no principal, so there is no reseller override to apply — the same footing
    // the cron and the sweep run on.
    isReseller: false,
    config: a.rtConfig,
    includeSoft: prepopIncludeSoft(a.env),
  });

  if (v.action === 'none') {
    // A permanently unreconcilable extension (two-plus placeholders, or one with no id) must not go silent
    // just because it collapses to the same 'none' every other in-sync extension does — the cron and the
    // refresh door will keep hitting this same verdict forever, and nothing else names the extension.
    if (v.reason === 'ambiguous') {
      console.log(JSON.stringify({ msg: 'ns-event prepop ambiguous', domain: a.domain, ext: a.ext, detail: v.detail }));
    }
    return 'none';
  }
  const w = makeWriteClient(a.env);
  const orgid = a.org.entry.orgid;
  if (v.action === 'create') {
    // Through `applyDirectoryPrepop` rather than a bare `createUser`, so a placeholder made here is
    // byte-identical to one made by the domain sweep — status 0, no `username`/`authname`/`password`.
    await applyDirectoryPrepop(w, orgid, a.org.entry.branchid, [v.candidate]);
  } else if (v.action === 'remove') {
    await w.deleteUser(v.id, orgid);
  } else {
    await w.updateUser(v.id, orgid, { ...v.changes });
  }
  await invalidateOrgUsers(a.cache, scopeOf(a.env), orgid);
  return v.action === 'create' ? 'created' : v.action === 'remove' ? 'removed' : 'updated';
}

/**
 * Run the event door's reconcile for one extension and log what it did — errors contained, exactly like the
 * device-repair block in the same loop. A Ringotel failure here must not cost the offboard or the identity
 * sync this same event still owes (or has already done); the line names the extension, so a persistent
 * failure shows up per user instead of as one lost batch.
 *
 * Logs only when something happened or was refused. A quiet `none` is the ordinary case on a busy domain —
 * every event for an already-in-sync user reaches this — and a line per event would drown the ones that matter.
 */
async function runEventPrepop(a: EventPrepopArgs): Promise<void> {
  try {
    const did = await reconcileOneFromEvent(a);
    if (did !== 'none') console.log(JSON.stringify({ msg: 'ns-event prepop', domain: a.domain, ext: a.ext, did }));
  } catch (e) {
    console.error(JSON.stringify({
      msg: 'ns-event prepop failed', domain: a.domain, ext: a.ext,
      error: String((e as Error)?.message ?? e).slice(0, 200),
    }));
  }
}

/**
 * The Ringotel record as `syncIdentity` has just left it, projected onto a COPY of the row.
 *
 * `org.users` is the directory as it was READ; the sync above has since changed it. Handing that stale
 * snapshot to the reconcile would make it re-issue the very name/email write the sync just made —
 * idempotent, but a second RPC and a log line crediting this door with a rename it did not do. The copy is
 * local to one event; the cached array itself is never mutated. Email is written to both spellings
 * `syncIdentity` compares against (`info.email` first, top-level as the fallback) so a record carrying
 * either one compares equal afterwards.
 */
function applySyncedIdentity(u: User, changed: string[], name: string, email: string | undefined): User {
  const next: Record<string, unknown> = { ...(u as unknown as Record<string, unknown>) };
  if (changed.includes('name')) next['name'] = name;
  if (changed.includes('email') && email !== undefined) {
    next['email'] = email;
    const info = next['info'];
    if (info && typeof info === 'object') next['info'] = { ...(info as Record<string, unknown>), email };
  }
  return next as unknown as User;
}

/**
 * Offboard one extension's app records from the event tier, for any of the evidences that authorise it:
 * a confirmed 404 (`ns-404`), a reset user with no name (`ns-vacated`), or a reset user already named for
 * the next hire (`ns-reset`). In `delete` mode the first two delete; `ns-reset` only deactivates.
 *
 * Extracted when `reset` became the second evidence. The two doors differ ONLY in what they read — the
 * writing half (locate the connection, deactivate every active record at the extension, invalidate the
 * cached directory, log it) has to be identical or the fleet's behaviour depends on how a person left.
 * Both paths reach it having already satisfied {@link authorisesDeactivation}.
 *
 * `evidence` rides the log line because the two are answerable by different follow-ups: a 404 means the
 * user is gone, a reset means the account is still there and about to be handed to someone new.
 */
async function offboardOneFromEvent(a: {
  env: Env; cache: Cache; nsWrite: NsWriteClient;
  org: OrgResolution & { users?: User[] };
  domain: string; ext: string; suffix: string;
  evidence: 'ns-404' | 'ns-reset' | 'ns-vacated';
  /** `NS_EVENTS_OFFBOARD` as parsed. Decides ONE thing: whether `ns-404` / `ns-vacated` evidence deletes
   *  or deactivates. `ns-reset` (named for the next hire) deactivates in both modes. */
  mode: 'deactivate' | 'delete';
}): Promise<void> {
  const branches = connectionsOf(a.org);
  if (!branches.length) {
    console.log(JSON.stringify({ msg: 'ns-event offboard skip', domain: a.domain, ext: a.ext, reason: `org-${a.org.status}`, evidence: a.evidence }));
    return;
  }
  const orgid = orgidOf(a.org)!; // guarded above: branches.length > 0 ⇒ status is active/multi
  const at = locateConnection((a.org.users ?? []) as never[], branches.map((b) => b.branchid), a.ext);
  if (at.kind !== 'one') {
    // 'none' is ordinary (no app record for this extension); 'conflict' is a real problem we surface
    // rather than guess our way through. `reason` names the skip; `evidence` names what triggered the
    // attempt, since the two answer different questions and this line is the only place both are known.
    console.log(JSON.stringify({
      msg: 'ns-event offboard skip', domain: a.domain, ext: a.ext,
      reason: at.kind === 'none' ? 'no-app-record' : 'connection-conflict',
      evidence: a.evidence,
      ...(at.kind === 'conflict' ? { branchids: at.branchids } : {}),
    }));
    return;
  }
  const wopts = {
    nsWrite: a.nsWrite, rtWrite: makeWriteClient(a.env),
    users: a.org.users ?? [],
    orgid, branchid: at.branchid,
    domain: a.domain, ext: a.ext, suffix: a.suffix,
  };
  // The evidence picks the verb, not the mode alone: `delete` mode still only DEACTIVATES a reset account
  // that has been named for the next hire. Same rule as `offboardVerb`, which the sweep applies.
  const off = a.mode === 'delete' && a.evidence !== 'ns-reset' ? await deleteAppRecords(wopts) : await deactivateAppOnly(wopts);
  if (off.action === 'deactivated' || off.action === 'deleted') await invalidateOrgUsers(a.cache, scopeOf(a.env), orgid);
  console.log(JSON.stringify({ msg: 'ns-event offboard', domain: a.domain, ext: a.ext, action: off.action, rtUserIds: off.rtUserIds, reason: a.evidence }));
}

/**
 * Apply one batch, after the response has already been sent. Each user is re-read from NetSapiens and
 * synced from THAT record; nothing in the payload is trusted (see nsEvents.ts). One failure never stops
 * the rest of the batch.
 *
 * Exported (not test-only-aliased) for the same reason `resolveCanonical` is: it is a coherent unit —
 * "handle a batch of user-change events" — worth naming and testing directly, not just reachable through
 * `handleNsEvent`'s HTTP path (whose `ctx.waitUntil` fires-and-forgets this in production, and is a
 * no-op stub in the offline selftest, so calling it directly is the only deterministic way to await it).
 */
export async function processNsEventUsers(env: Env, cfg: NsEventsConfig, users: { domain: string; ext: string }[]): Promise<void> {
  if (!users.length || !cfg.identity) return;
  // Loud, ONCE per invocation (this function runs once per receiver POST — see handleNsEvent) rather than
  // a per-user line, which would just be a second flood alongside 'ns-event sync failed' below. Names the
  // missing var explicitly so an operator isn't left inferring it from an opaque write-client failure.
  const keyMissing = nsEventsMissingRingotelKey(env, users.length);
  if (keyMissing) {
    console.error(JSON.stringify({
      msg: 'ns-events armed without RINGOTEL_API_KEY',
      detail: 'Ringotel-writing handlers (identity sync, offboard, device repair) will fail for every user in this batch until RINGOTEL_API_KEY is set',
      users: users.length,
    }));
  }
  const token = await getServiceToken(cfg.identity, env);
  const client = new NsClient({ server: assertBareServer(env.NS_SERVER), token });
  const nsWrite = new NsWriteClient({ server: assertBareServer(env.NS_SERVER), token });
  const cache = caches.default;
  const rtConfig = resolveRingotelConfig(env);

  for (const u of users) {
    try {
      // Three outcomes, deliberately NOT collapsed. `gone` is the only one that may ever authorise a
      // deactivation (Task 4); `failed` must never be mistaken for it. Both still skip identity sync,
      // because inferring "the address was removed" from a read that did not succeed would violate the
      // three-state contract.
      const read = await readNsUser(client, u.domain, u.ext);
      if (read.kind !== 'ok') {
        // A 404 is the ONLY read outcome that may authorise a deactivation. `failed` never does — a
        // transient NS error mistaken for a deletion would offboard a live user.
        const goneArmed = read.kind === 'gone' && prepopArmed(u.domain, rtConfig);
        if (read.kind === 'gone' && (goneArmed || cfg.offboard !== 'off')) {
          // ONE directory read for both doors below — `resolveForWrite` is a forced-fresh Ringotel read, and
          // the placeholder reconcile and the offboard have to judge the same state anyway. Resolved only
          // when one of them will actually run, so a deployment with neither armed still pays nothing here.
          const org = await resolveForWrite(env, cache, u.domain);
          // NetSapiens says this extension is gone, and this door owns what that means for a PLACEHOLDER:
          // delete it, because a directory entry for someone who no longer exists is the whole thing the
          // reconcile is for. An ACTIVE record is not its business — `planExtensionReconcile` answers
          // 'active' for one, and `deactivateAppOnly` below still handles it on the reversible path that
          // offboarding chose deliberately. The two can never reach the same record.
          if (goneArmed) await runEventPrepop({ env, cache, domain: u.domain, ext: u.ext, read, org, rtConfig });
          if (cfg.offboard !== 'off') {
            await offboardOneFromEvent({ env, cache, nsWrite, org, domain: u.domain, ext: u.ext, suffix: rtConfig.suffix, evidence: 'ns-404', mode: cfg.offboard });
            continue;
          }
        }
        console.log(JSON.stringify({
          msg: 'ns-event skip', domain: u.domain, ext: u.ext,
          reason: read.kind === 'gone' ? 'ns-404' : 'ns-read-failed',
          ...(read.kind === 'failed' && read.status !== undefined ? { status: read.status } : {}),
        }));
        continue;
      }
      const rec = read.rec;

      // ⚠️ A NetSapiens user in `reset` state is offboarded exactly like a deleted one, and this is the
      // FIRST thing decided about a successful re-read — ahead of the identity sync, the placeholder
      // reconcile and the device repair, all of which would otherwise write to an account that has had
      // its name, email, password and devices deliberately stripped. The device repair is the sharp end:
      // in `heal` mode it would re-create the `<ext>r` device NetSapiens had just taken away, handing a
      // departed person's shell a working SIP credential.
      //
      // Both arms `continue`. Turning NS_EVENTS_OFFBOARD off means "do not deactivate"; it has never
      // meant "sync a stripped account instead", and reading it that way is how the switch would become
      // the thing that re-provisions the account it was set to leave alone.
      if (isResetAccount(rec)) {
        if (cfg.offboard !== 'off') {
          await offboardOneFromEvent({
            env, cache, nsWrite,
            org: await resolveForWrite(env, cache, u.domain),
            domain: u.domain, ext: u.ext, suffix: rtConfig.suffix,
            evidence: isVacatedAccount(rec) ? 'ns-vacated' : 'ns-reset', mode: cfg.offboard,
          });
        } else {
          console.log(JSON.stringify({ msg: 'ns-event skip', domain: u.domain, ext: u.ext, reason: 'ns-reset' }));
        }
        continue;
      }

      const org = await resolveForWrite(env, cache, u.domain);
      const branches = connectionsOf(org);
      if (!branches.length) {
        console.log(JSON.stringify({ msg: 'ns-event skip', domain: u.domain, ext: u.ext, reason: `org-${org.status}` }));
        continue;
      }
      const orgid = orgidOf(org)!; // guarded above: branches.length > 0 ⇒ status is active/multi
      const branchids = branches.map((b) => b.branchid);
      const syncAt = locateConnection((org.users ?? []) as never[], branchids, u.ext);
      if (syncAt.kind !== 'one') {
        // 'none' is ordinary (no app record for this extension); 'conflict' is a real problem we
        // surface rather than guess our way through.
        console.log(JSON.stringify({
          msg: 'ns-event skip', domain: u.domain, ext: u.ext,
          reason: syncAt.kind === 'none' ? 'no-app-record' : 'connection-conflict',
          ...(syncAt.kind === 'conflict' ? { branchids: syncAt.branchids } : {}),
        }));
        // "No app record on any bound connection" is the gap the directory reconcile exists to fill, and
        // this is the only site in THIS handler that creates one — the cron, the refresh kick and the apply
        // route reach the same creation through `reconcileDomainDirectory`. 'conflict' is deliberately NOT
        // passed: the same extension already sitting on two connections is a state a third record would
        // make worse, and the log line above is the response it gets.
        if (syncAt.kind === 'none' && prepopArmed(u.domain, rtConfig)) {
          await runEventPrepop({ env, cache, domain: u.domain, ext: u.ext, read, org, rtConfig });
        }
        continue;
      }
      const nsName = nsDisplayName(rec);
      // No principal ⇒ not a masqueraded read ⇒ a successful read with no address is a REAL removal.
      const nsEmail = emailForWrite(rec, u.ext, undefined);
      const res = await syncIdentity({
        nsWrite,
        rtWrite: makeWriteClient(env),
        users: org.users ?? [],
        orgid,
        branchid: syncAt.branchid,
        domain: u.domain,
        ext: u.ext,
        suffix: rtConfig.suffix,
        name: nsName,
        email: nsEmail,
      });
      if (res.action === 'synced') await invalidateOrgUsers(cache, scopeOf(env), orgid);
      // `flattenedEmails` is present only when the write destroyed extra addresses the user had entered in
      // the app — irreversible, and invisible from their side. It rides the normal sync line rather than a
      // separate warning so the count sits next to the `changed: ['email']` that caused it.
      console.log(JSON.stringify({
        msg: 'ns-event sync', domain: u.domain, ext: u.ext, action: res.action, changed: res.changed,
        ...(res.flattenedEmails ? { flattenedEmails: res.flattenedEmails } : {}),
      }));

      // The record exists and its identity is now current, so the only question this door has left is
      // whether it should exist AT ALL: a user who has since become ineligible (a service code, a
      // SHARED/VOICEMAIL rename) leaves a placeholder nobody should ever activate. An ACTIVE record is
      // answered 'active' and left alone — removal here only ever means a placeholder, which is also why
      // the device-repair block below cannot act on a record this just deleted: it returns early for
      // anything that is not `status: 1`.
      if (prepopArmed(u.domain, rtConfig)) {
        const usersAfterSync = res.action === 'synced' && res.rtUserId
          ? (org.users ?? []).map((x) => (String(x.id) === res.rtUserId ? applySyncedIdentity(x, res.changed, nsName, nsEmail) : x))
          : (org.users ?? []);
        await runEventPrepop({ env, cache, domain: u.domain, ext: u.ext, read, org: { ...org, users: usersAfterSync }, rtConfig });
      }

      if (cfg.deviceRepair !== 'off') {
        // Its own try/catch: a device problem must never lose the identity sync that already succeeded,
        // and resolveCanonical can throw 409 on a genuine SIP-identity tie.
        try {
          // Same connection lookup as `syncAt` above (identical `org.users`/`branchids`/`u.ext`), reused
          // rather than recomputed — and `syncAt` is already proven 'one' by this point (the code above
          // `continue`s on anything else), so there is no separate 'none'/'conflict' case left to handle
          // here. If that ever stops being true — e.g. this block moves above the `syncAt.kind` check, or
          // starts using a different lookup — `syncAt.branchid` fails to compile, which forces a real
          // decision about what device-repair-specific skip message belongs here, rather than silently
          // reusing three-release-old log semantics.
          const rep = await repairDeviceForEvent({
            nsWrite, rtWrite: makeWriteClient(env),
            users: org.users ?? [],
            orgid, branchid: syncAt.branchid,
            domain: u.domain, ext: u.ext, suffix: rtConfig.suffix,
            mode: cfg.deviceRepair,
            // From the re-read, not the payload. A `reset` user never reaches this line (handled above),
            // but `new` and `pwd reset` do — and an account mid-setup has no settled device layout to
            // assert. The gate lives in `repairDeviceForEvent` so it cannot be skipped by a second caller.
            accountStatus: str(rec['account-status']),
          });
          if (rep.action === 'repaired') await invalidateOrgUsers(cache, scopeOf(env), orgid);
          if (rep.changed.length) {
            console.log(JSON.stringify({ msg: 'ns-event device', domain: u.domain, ext: u.ext, action: rep.action, changed: rep.changed }));
          }
        } catch (e) {
          console.error(JSON.stringify({
            msg: 'ns-event device repair failed', domain: u.domain, ext: u.ext,
            error: String((e as Error)?.message ?? e).slice(0, 200),
            ...(keyMissing ? { cause: 'RINGOTEL_API_KEY is not set' } : {}),
          }));
        }
      }
    } catch (e) {
      // Includes the deliberate 409 when an extension has a genuine SIP-identity tie — log and move on.
      // `cause` names the missing key (fix-wave F3 revert, 2026-07-31) so an operator reading ONE of these
      // lines sees why, instead of whatever opaque throw the Ringotel write client produced with no token.
      console.error(JSON.stringify({
        msg: 'ns-event sync failed', domain: u.domain, ext: u.ext,
        error: String((e as Error)?.message ?? e).slice(0, 200),
        ...(keyMissing ? { cause: 'RINGOTEL_API_KEY is not set' } : {}),
      }));
    }
  }
}

/**
 * The event receiver's rate-limit / verification decision, pulled out as a pure function so the priority
 * is unit-testable without a Request (fix-wave F4, 2026-07-31).
 *
 * The limiter is counted before verification regardless — an unverified request still costs an HMAC and a
 * log line, so the budget has to cover the traffic an attacker actually controls. But the RESPONSE depends
 * on verification too: a 429 counts as a delivery error to NetSapiens and can flip the subscription to
 * `error`, disabling it — the exact hazard already avoided for oversized and unparseable bodies. NetSapiens
 * delivers from a small, stable set of node IPs, so a genuine bulk change (a CSV import, a mass edit) is
 * exactly the traffic shape that can trip the limiter; only a request that FAILS verification is traffic an
 * attacker actually controls, and 429 is safe only for that case.
 */
export type NsEventLimitDecision = 'proceed' | 'accept-drop' | 'reject-429' | 'reject-404';
export function nsEventLimitDecision(verified: boolean, overLimit: boolean): NsEventLimitDecision {
  if (!verified) return overLimit ? 'reject-429' : 'reject-404';
  return overLimit ? 'accept-drop' : 'proceed';
}

/** The inbound receiver. Always answers fast; NS counts anything above 302 as a delivery error. */
async function handleNsEvent(request: Request, env: Env, cfg: NsEventsConfig, ctx: ExecutionContext, cors: Record<string, string>): Promise<Response> {
  const ip = clientIp(request);
  // Counted before verification on purpose (see nsEventLimitDecision above) — captured once so the same
  // request is never counted twice against the bucket.
  const overLimit = inIsolateOverLimit(`nsev:${ip}`, Date.now());
  const verdict = await verifyEventRequest(request, cfg, ip);
  const decision = nsEventLimitDecision(verdict.ok, overLimit);

  if (decision === 'reject-404') {
    console.warn(JSON.stringify({ msg: 'ns-event refused', reason: verdict.reason, ip }));
    // Opaque body, and deliberately IDENTICAL to the not-armed 404 below — otherwise the pair of
    // responses tells an unauthenticated caller whether the feature is switched on for this deployment.
    return json({ error: 'Not found' }, 404, cors);
  }
  if (decision === 'reject-429') {
    console.warn(JSON.stringify({ msg: 'ns-event rate limited', ip, reason: verdict.reason }));
    return json({ error: 'Not found' }, 429, cors);
  }
  if (decision === 'accept-drop') {
    // Verified — a genuine NetSapiens delivery — but over the in-isolate budget. Accept-and-drop rather
    // than 429, same reasoning as the oversized/unparseable cases below: never hand NetSapiens a delivery
    // error that can disable the subscription. Loud in the log instead.
    console.error(JSON.stringify({ msg: 'ns-event rate limited, dropped', ip, domain: verdict.domain }));
    return json({ ok: true }, 200, cors);
  }
  const raw = await request.text();
  if (raw.length > NS_EVENT_MAX_BYTES) {
    // Accept-and-drop rather than reject: a 413 to a genuine delivery raises error-count and can flip the
    // subscription to `error`, disabling it. Loud in the log instead.
    console.error(JSON.stringify({ msg: 'ns-event oversized, dropped', bytes: raw.length, domain: verdict.domain }));
    return json({ ok: true }, 200, cors);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    console.error(JSON.stringify({ msg: 'ns-event unparseable body', bytes: raw.length, domain: verdict.domain }));
    return json({ ok: true }, 200, cors);
  }
  if (cfg.diagRaw) console.log(JSON.stringify({ diag: 'ns-event-raw', domain: verdict.domain, ...diagShape(body, request) }));

  const decoded = decodeEventBatch(body, verdict.domain!, cfg.maxEvents);
  console.log(JSON.stringify({
    msg: 'ns-event', domain: verdict.domain, correlationId: verdict.correlationId, sourceIp: ip,
    total: decoded.total, users: decoded.users.length, truncated: decoded.truncated,
    unidentified: decoded.unidentified, domainMismatch: decoded.domainMismatch, domainAbsent: decoded.domainAbsent,
    ...(decoded.unidentifiedShapes.length ? { unidentifiedShapes: decoded.unidentifiedShapes } : {}),
  }));

  ctx.waitUntil(
    processNsEventUsers(env, cfg, decoded.users).catch((e) =>
      console.error(JSON.stringify({ msg: 'ns-event batch failed', error: String((e as Error)?.message ?? e).slice(0, 200) })),
    ),
  );
  return json({ ok: true }, 200, cors);
}

/**
 * Delete every subscription this deployment owns, and plan nothing else.
 *
 * Runs when the feature is inert but still holds the callback origin and the service identity. Two
 * inherent limits, documented in SETUP rather than pretended away: removing the credentials at the same
 * time leaves nothing able to clean up (hence the retirement order — empty NS_EVENTS_DOMAINS, let one
 * reconcile run, verify, *then* remove the secrets), and changing NS_EVENTS_BASE_URL orphans the old
 * subscriptions because the prefix is what marks them as ours.
 */
async function runInertCleanup(env: Env, cfg: NsEventsConfig): Promise<void> {
  const token = await getServiceToken(cfg.identity!, env);
  const subs = new NsSubscriptionsClient({ server: assertBareServer(env.NS_SERVER), token });

  let actual;
  try {
    actual = await subs.list();
  } catch (e) {
    // Same rule as the reconcile: with no local registry the listing IS the source of truth, so a failed
    // read must abort rather than be read as "nothing to clean up".
    console.error(JSON.stringify({ msg: 'ns-events inert cleanup ABORTED', reason: 'subscription list failed', error: String((e as Error)?.message ?? e).slice(0, 200) }));
    return;
  }
  const plan = planInertCleanup(actual, ownedPrefix(cfg));
  if (!plan.length) {
    console.log(JSON.stringify({ msg: 'ns-events inert cleanup', reason: cfg.inertReason ?? 'not-armed', ours: 0 }));
    return;
  }
  const res = await applySubscriptionPlan(subs, plan, cfg, Date.now());
  console.log(JSON.stringify({ msg: 'ns-events inert cleanup', reason: cfg.inertReason ?? 'not-armed', ours: plan.length, applied: res.applied, failed: res.failed, actions: res.logs }));
}

/**
 * Cron: make the live subscriptions match what config says they should be.
 *
 * NetSapiens is the registry (there is no local store), so a failed listing ABORTS the run — degrading to
 * "nothing exists" would mass-create duplicates.
 */
async function runNsEventsReconcile(env: Env): Promise<void> {
  const cfg = parseNsEventsConfig(env);
  if (!cfg.armed) {
    // Going inert used to STRAND our subscriptions: NetSapiens kept delivering to a route that now 404s,
    // error-count climbed, and the subscription eventually flipped to `error` — an orphan nobody owned.
    // When the callback origin and the service identity are still present we know which subscriptions are
    // ours (the prefix IS the ownership marker) and have the right to remove them, so clean up after
    // ourselves. No new configuration: those two values are exactly the precondition.
    if (cfg.baseUrl && cfg.pathSecret && cfg.identity) {
      await runInertCleanup(env, cfg);
      return;
    }
    console.log(JSON.stringify({ msg: 'ns-events reconcile skipped', reason: cfg.inertReason ?? 'not-armed' }));
    return;
  }
  if (!cfg.identity) {
    console.log(JSON.stringify({ msg: 'ns-events reconcile skipped', reason: 'no service identity' }));
    return;
  }
  const token = await getServiceToken(cfg.identity, env);
  const subs = new NsSubscriptionsClient({ server: assertBareServer(env.NS_SERVER), token });

  // `*` needs a concrete list: a Reseller-scoped credential cannot create a domain:'*' subscription, and
  // a domain with no Ringotel org has nothing to sync anyway.
  const discovered = cfg.domains === '*' ? await ringotelDomains(env, caches.default) : [];
  const desired = await desiredSubscriptions(cfg, discovered);

  let actual;
  try {
    actual = await subs.list();
  } catch (e) {
    console.error(JSON.stringify({ msg: 'ns-events reconcile ABORTED', reason: 'subscription list failed', error: String((e as Error)?.message ?? e).slice(0, 200) }));
    return;
  }
  const mine = actual.filter((x) => (x.postUrl ?? '').startsWith(ownedPrefix(cfg)));
  console.log(JSON.stringify({ msg: 'ns-events reconcile', desired: desired.length, total: actual.length, ours: mine.length, health: mine.map(healthLine) }));

  const plan = planSubscriptions(desired, actual, Date.now(), {
    ownedPrefix: ownedPrefix(cfg),
    renewHorizonSeconds: cfg.renewHorizonSeconds,
    targetLifetimeSeconds: cfg.targetLifetimeSeconds,
  });
  const res = await applySubscriptionPlan(subs, plan, cfg, Date.now());
  console.log(JSON.stringify({ msg: 'ns-events reconciled', applied: res.applied, failed: res.failed, actions: res.logs }));
}

/** Deactivate one connection's confirmed orphans. Lifted out of `runOrphanSweep` when the sweep became
 *  per-connection — the 404-only authorisation rule and its reasoning are exactly as they were. */
async function deactivateOrphans(a: {
  env: Env; cache: Cache; client: NsClient; nsWrite: NsWriteClient;
  domain: string; branchid: string; orgid: string;
  users: User[]; plan: Extract<SweepPlan, { status: 'ok' }>; suffix: string; nsUsers: number;
  /** See `offboardOneFromEvent.mode` — the same one decision, made by the same setting. */
  mode: 'deactivate' | 'delete';
}): Promise<void> {
  const { env, cache, client, nsWrite, domain, branchid, orgid, users, plan, suffix, nsUsers, mode } = a;
  let deactivated = 0;
  let deleted = 0;
  for (const o of plan.orphans) {
    try {
      // Confirm the LIST-derived candidate against NetSapiens itself before writing anything — the
      // SAME 404-only authorisation rule the event tier already uses (readNsUser / authorisesDeactivation
      // above), so a truncated or partially-filtered `/users` response can only ever waste this one
      // extra read, never manufacture a deactivation. Costs nothing at steady state: no orphans means
      // no confirm reads.
      const read = await readNsUser(client, domain, o.ext);
      const verb = offboardVerb(read, mode);
      if (!verb) {
        if (read.kind === 'ok') {
          // Loud and distinct on purpose: this IS direct evidence the NS list read was wrong —
          // truncated, filtered, stale, or otherwise incomplete — which is far more valuable than the
          // count logging it replaces (see Task 11). It covers both candidacies: an `ok` record that is
          // not in `reset` state is a LIVE user, whichever list read nominated it.
          console.error(JSON.stringify({ msg: 'ns-events sweep candidate still exists', domain, branchid, ext: o.ext }));
        } else if (read.kind === 'failed') {
          console.error(JSON.stringify({
            msg: 'ns-events sweep confirm failed', domain, branchid, ext: o.ext,
            ...(read.status !== undefined ? { status: read.status } : {}),
          }));
        }
        continue;
      }
      const wopts = {
        nsWrite, rtWrite: makeWriteClient(env),
        users,
        orgid, branchid,
        domain, ext: o.ext, suffix,
      };
      // The CONFIRMING read picks the verb (`offboardVerb`): in `delete` mode a gone or vacated extension
      // has every record deleted, so a record reaching `deleteAppRecords` was judged removable twice — by
      // the list that nominated it and by this re-read. A vacated candidate the re-read finds already
      // NAMED is only deactivated, and an inactive one then comes back `inactive`, untouched.
      const res = verb === 'delete' ? await deleteAppRecords(wopts) : await deactivateAppOnly(wopts);
      // The evidence the RE-READ found, which is what authorised the write — not the list's nomination,
      // which can be an hour stale (a vacated extension named since reads `ns-reset`).
      const reason: 'ns-gone' | 'ns-vacated' | 'ns-reset' = read.kind === 'gone' ? 'ns-gone' : read.kind === 'ok' && isVacatedAccount(read.rec) ? 'ns-vacated' : 'ns-reset';
      if (res.action === 'deleted') {
        deleted++;
        console.log(JSON.stringify({ msg: 'ns-events sweep deleted', domain, branchid, ext: o.ext, reason, rtUserIds: res.rtUserIds }));
      }
      if (res.action === 'deactivated') {
        deactivated++;
        // Per extension, with the evidence that authorised it — `ns-gone` (absent from NetSapiens),
        // `ns-vacated` (reset, no name) or `ns-reset` (reset, already named). The summary line below carries a count and the extension list,
        // which cannot say WHY any one of them went, and the two answer different follow-ups: a reset
        // account is still there and about to be handed to someone new. Mirrors the per-extension line
        // `prepop reconcile removed` already emits for the same reason.
        console.log(JSON.stringify({ msg: 'ns-events sweep deactivated', domain, branchid, ext: o.ext, reason, rtUserIds: res.rtUserIds }));
      }
    } catch (e) {
      console.error(JSON.stringify({ msg: 'ns-events sweep deactivate failed', domain, branchid, ext: o.ext, error: String((e as Error)?.message ?? e).slice(0, 200) }));
    }
  }
  if (deactivated || deleted) await invalidateOrgUsers(cache, scopeOf(env), orgid);
  // `nsUsers` is DOMAIN-wide while this line is per-connection — deliberately kept anyway, and on the
  // same key it has always used. It was added as a truncation diagnostic: comparing the returned NS
  // user count against the domain's known total is how a silently truncated (unpaged) `/users` read
  // gets caught, and the line that fires when orphans WERE found is exactly where you want to sanity-
  // check it. Dropping it here would have removed the diagnostic from the only case that matters.
  console.log(JSON.stringify({ msg: 'ns-events sweep', domain, branchid, nsUsers, scanned: plan.scanned, orphans: plan.orphans.length, deactivated, deleted, exts: plan.orphans.map((o) => o.ext) }));
}

/**
 * Cron: deactivate app records whose NetSapiens user no longer exists.
 *
 * The correctness half of offboarding. The event tier is faster but at-least-once, so a missed delete
 * would be permanent drift — and no event can clean up an orphan that predates the feature. This
 * converges regardless.
 *
 * Domains are isolated: one domain's failure never stops the rest, and each aborts independently on a
 * bad NS read (see `planOrphanSweep`).
 */
export async function runOrphanSweep(env: Env): Promise<void> {
  const cfg = parseNsEventsConfig(env);
  if (!cfg.armed || !cfg.identity || cfg.offboard === 'off') {
    console.log(JSON.stringify({ msg: 'ns-events sweep skipped', reason: cfg.armed ? `offboard-${cfg.offboard}` : (cfg.inertReason ?? 'not-armed') }));
    return;
  }
  const token = await getServiceToken(cfg.identity, env);
  const client = new NsClient({ server: assertBareServer(env.NS_SERVER), token });
  const nsWrite = new NsWriteClient({ server: assertBareServer(env.NS_SERVER), token });
  const cache = caches.default;
  const rtConfig = resolveRingotelConfig(env);

  // sweepScope is the SAME composition desiredSubscriptions uses for its '*'-scoped reconcile — one
  // exported helper, not two hand-kept copies. See its doc comment in nsEvents.ts for why both the
  // grammar check and the write-rail check are required.
  const scope = cfg.domains === '*' ? sweepScope(cfg, await ringotelDomains(env, cache)) : cfg.domains;

  for (const domain of scope) {
    try {
      // Ringotel read comes FIRST, NetSapiens read SECOND — deliberately. A just-in-time-activated user
      // (portal activate route, or the SSO Worker's own JIT provisioning) can land in Ringotel between
      // these two reads; reading NS second means a race can only make the NS list MORE complete, never
      // less, so it can never manufacture a false orphan. Reading NS first (the original order) let a
      // user provisioned mid-sweep be present in Ringotel but missing from the (now stale) NS list,
      // i.e. a live user losing phone service. This also skips the NS user-list call entirely for a
      // domain whose org isn't resolvable/active, which is otherwise a wasted request every cycle.
      const org = await resolveForWrite(env, cache, domain);
      const branches = connectionsOf(org);
      if (!branches.length) {
        console.log(JSON.stringify({ msg: 'ns-events sweep skip', domain, reason: `org-${org.status}` }));
        continue;
      }
      const orgid = orgidOf(org)!; // guarded above: branches.length > 0 ⇒ status is active/multi

      // null on ANY read failure — planDomainSweep refuses to act on it. Never degrade to [].
      // The ROWS are kept, not just the extensions: `/domains/{d}/users` carries `account-status` per
      // row (verified against live data and the committed snapshots), which is what lets a reset account
      // be nominated without a per-user read of every extension in the domain.
      const nsRows = await client
        .get(`/domains/${encPath(domain)}/users`)
        .then((raw) => (Array.isArray(raw) ? (raw as Record<string, unknown>[]) : null))
        .catch(() => null);
      const extOf = (u: Record<string, unknown>) => str(u['user'] ?? u['extension']);
      const nsExtensions = nsRows === null ? null : nsRows.map(extOf).filter(Boolean);
      // Derived from the same rows, so the two lists cannot disagree about who was read. Only a
      // NOMINATION: `deactivateOrphans` re-reads each candidate and `authorisesDeactivation` refuses any
      // record that comes back `standard`, so a stale list row can never deactivate a live user.
      const resetExtensions = (nsRows ?? []).filter(isResetAccount).map(extOf).filter(Boolean);
      const vacatedExtensions = (nsRows ?? []).filter(isVacatedAccount).map(extOf).filter(Boolean);

      // ONE budget for the whole domain — see planDomainSweep.
      const perConnection = planDomainSweep({
        nsExtensions,
        resetExtensions,
        vacatedExtensions,
        rtUsers: org.users ?? [],
        branchids: branches.map((b) => b.branchid),
        max: cfg.sweepMax,
        mode: cfg.offboard,
      });

      for (const { branchid, plan } of perConnection) {
        if (plan.status === 'abort') {
          console.error(JSON.stringify({ msg: 'ns-events sweep ABORTED', domain, branchid, reason: plan.reason }));
          continue;
        }
        if (plan.truncated) {
          // Loud on purpose: a silently truncated sweep reads as "everything is clean".
          console.warn(JSON.stringify({ msg: 'ns-events sweep truncated', domain, branchid, cap: cfg.sweepMax }));
        }
        if (!plan.orphans.length) {
          console.log(JSON.stringify({ msg: 'ns-events sweep', domain, branchid, nsUsers: nsExtensions?.length ?? 0, scanned: plan.scanned, orphans: 0 }));
          continue;
        }
        await deactivateOrphans({ env, cache, client, nsWrite, domain, branchid, orgid, users: org.users ?? [], plan, suffix: rtConfig.suffix, nsUsers: nsExtensions?.length ?? 0, mode: cfg.offboard });
      }
    } catch (e) {
      console.error(JSON.stringify({ msg: 'ns-events sweep domain failed', domain, error: String((e as Error)?.message ?? e).slice(0, 200) }));
    }
  }
}

/**
 * Cron: converge the Ringotel directory for every armed domain.
 *
 * The catch-up door. The event tier is faster but at-least-once, and no event exists for drift that
 * predates switch-on — so without this pass a single missed delivery is permanent. This reconciles each
 * armed domain once an hour regardless, through the same `reconcileDomainDirectory` the event tier and
 * the apply route use, so there is one definition of what a reconcile does.
 *
 * Arming is `RINGOTEL_PREPOP_AUTO` (minus its `!domain` carve-outs) intersected with the
 * `RINGOTEL_WRITE_DOMAINS` rail — all of it inside `prepopArmed`.
 * The ONLY thing this borrows from the events feature is the service identity — `cfg.armed` is
 * deliberately not consulted, so this still runs on a deployment with `NS_EVENTS=off`.
 *
 * Domains are isolated: one domain's failure never stops the rest.
 *
 * Runs CONCURRENTLY with `runOrphanSweep` rather than after it. In `deactivate` mode the two cannot
 * collide: the sweep acts only on `status === 1` records and this acts only on placeholders. In `delete`
 * mode they can both reach one PLACEHOLDER — at a gone extension, or at a vacated one this removes as
 * ineligible — and the slower `deleteUser` fails. That is harmless: the record is gone either way, the
 * failure is logged, and any sibling the sweep skipped is picked up next hour. They never fight: neither
 * creates anything at a gone or vacated extension.
 */
export async function runDirectoryReconcile(env: Env): Promise<void> {
  const rtConfig = resolveRingotelConfig(env);
  if (rtConfig.prepopAuto === null) {
    console.log(JSON.stringify({ msg: 'prepop reconcile skipped', reason: 'RINGOTEL_PREPOP_AUTO unset' }));
    return;
  }
  const cfg = parseNsEventsConfig(env);
  if (!cfg.identity) {
    // Inert without a service identity: there is no principal on a cron path, so this credential is the
    // only thing that can read NetSapiens. Named rather than `cfg.inertReason`, which would report an
    // events-feature gap (a missing base URL, say) that has nothing to do with why this door is closed.
    console.log(JSON.stringify({ msg: 'prepop reconcile skipped', reason: 'no service identity (NS_API_KEY or NS_ADMIN_USER+NS_ADMIN_PASS)' }));
    return;
  }
  const token = await getServiceToken(cfg.identity, env);
  const client = new NsClient({ server: assertBareServer(env.NS_SERVER), token });
  const cache = caches.default;

  // Deliberately NOT `sweepScope`. That composes the domain-string grammar check with `isDomainEnabled`,
  // i.e. the EVENTS rail — correct for the sweep, which only exists when events are armed, and wrong
  // here: this feature is armed on its own, so a domain in `RINGOTEL_PREPOP_AUTO` but outside
  // `NS_EVENTS_DOMAINS` would be skipped forever and silently. `'*'` means "every domain the write rail
  // permits" (see `RingotelConfig.prepopAuto`), and `prepopArmed` below applies BOTH prepop rails to
  // every candidate, explicit list included. The grammar check is kept on the discovered strings, on the
  // same footing the sweep applies it: a Ringotel `address` is operator typing, and a malformed one is
  // an NS request wasted every cycle.
  const candidates = rtConfig.prepopAuto === '*'
    ? (await ringotelDomains(env, cache)).filter(isValidEventDomain)
    : rtConfig.prepopAuto;

  for (const domain of candidates) {
    if (!prepopArmed(domain, rtConfig)) continue;
    try {
      await reconcileDomainDirectory(env, cache, client, domain);
    } catch (e) {
      console.error(JSON.stringify({ msg: 'prepop reconcile domain failed', domain, error: String((e as Error)?.message ?? e).slice(0, 200) }));
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);

    // Public, no-auth route (probes / uptime). Stays open even behind Access.
    // Public, unauthenticated, and deliberately so: an operator (or an uptime probe) must be able to
    // ask 'is this alive, is it set up, and what is it running?' without credentials. `version` is what
    // lets a deployment be compared against the CHANGELOG to see if an upgrade is worth pulling. None
    // of it is sensitive -- the code is public, and `configured` is a boolean, never a value.
    // `scope` is the cache namespace (CACHE_SCOPE, or "default" when unset). It is here to be CHECKABLE:
    // one deployment missing the var degrades safely to its own distinct namespace, but TWO missing it
    // both land on "default" and silently re-merge their caches — the original bug, reborn with no
    // signal. Comparing this field across deployments is the cheapest way to catch that. It is a config
    // label, not a secret: same disclosure class as `version`, which is already here.
    if (url.pathname === '/health') return json({ ok: true, configured: !needsSetup(env), version: VERSION, scope: scopeOf(env) }, 200, cors);

    // ── Group 1: gates that must hold before ANY route, including the console ──────────────────────
    // featuresConfigError CANNOT be demoted to Group 2. resolveFeaturePolicies() IS the authorization
    // the console is gated on; if PORTAL_FEATURES or PORTAL_SUPERADMINS is malformed it throws, and a
    // Worker that cannot evaluate can('kit.status', …) does not know who may see this page. Serving the
    // configuration document in that state is the fail-open shape this repo has been bitten by before.
    // The 500 already carries an actionable reason — the same thing the console would have told them.
    const featErr = featuresConfigError(env);
    if (featErr) return json({ error: 'Server misconfigured', reason: featErr }, 500, cors);

    // The effective feature policies for THIS request: registry defaults ⊕ PORTAL_FEATURES overrides,
    // each gate resolved through the level vocabulary + the superadmin union. Computed once per fetch
    // (cheap, pure) and threaded to every gate below — never memoized in module scope (avoids stale
    // config across deploys). Safe here: featuresConfigError above already proved it won't throw. Moved
    // ahead of Group 2 (was previously computed right before the Access gate) because the console's own
    // auth chain, immediately below, needs it before any Group 2 gate has run.
    const policies = resolveFeaturePolicies(env);

    // ── The OneBill links page: the page, its report, and the one write. Placed HERE, beside the
    // console and ahead of Group 2, for the same reason: it is delivered by the console bundle and is
    // read through the same bridge, so a deployment broken in one of Group 2's ways must not turn this
    // into a bare 500 either. The gate chain, in order, and each step is load-bearing:
    //   404 when the integration is unconfigured (Ringotel's rule — an off integration has no routes),
    //   a delegated principal, `onebill.view`, then requireFleetRead — the report names every domain in
    //   the fleet, so a `users:` grant to a domain-locked account must still be refused — then 503 on
    //   malformed OneBill config, and only then the write gates on the apply path.
    if (url.pathname === '/kit/onebill' || url.pathname === '/kit/onebill/links' || url.pathname === '/kit/onebill/apply'
      || url.pathname === '/kit/onebill/account' || url.pathname === '/kit/onebill/baseline' || url.pathname === '/kit/onebill/assign') {
      try {
        if (!onebillEnabled(env)) throw new HttpError(404, 'Not found');
        // The generic method gate lives after this block, so state the same rule here rather than
        // letting a GET fall into the apply handler (where it would surface as a body parse error).
        // Three POST routes now, so the rule is stated as a set rather than as one pathname. Every one
        // of them is in WRITE_PATHS too — unreachable for these paths, since this block returns first,
        // but that table is this Worker's declared POST allowlist and a write missing from it is a lie.
        const isPost = OB_POST_PATHS.has(url.pathname);
        if (isPost ? request.method !== 'POST' : request.method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const auth = await resolveAuth(request, env, policies);
        if (!auth.principal) throw new HttpError(403, 'OneBill requires a delegated ns_t');
        requireFeature(auth, 'onebill.view', env, policies);
        requireFleetRead(auth.principal, env, 'The OneBill Integration page');
        const cfgErr = onebillConfigError(env);
        if (cfgErr) throw new HttpError(503, `OneBill is misconfigured: ${cfgErr}`);
        const canWrite = can(auth.principal, 'onebill.write', policies);

        // THE BASELINE ROUTE, FIRST HALF. Every gate here is cheap and every one of them refuses, so
        // they run BEFORE the fleet-wide `/domains` read below: a deployment with no database must not
        // pay a fleet sweep to answer 404, and a caller whose token no longer re-validates must not
        // drive an upstream read on the way to being rejected. The second half — resolving which
        // account the selector names, which genuinely needs the domain set — is below, and the status
        // codes are the same either way.
        let baseline: null | { db: D1Database; sel: { domain: string } | { account: string }; req: BaselineAction } = null;
        if (url.pathname === '/kit/onebill/baseline') {
          // 404, not 501: an unbound database means this deployment does not have the feature, and the
          // page has already been told so (`baselinesEnabled: false`) — this is the backstop for a
          // client that asks anyway.
          if (!env.ONEBILL_DB) throw new HttpError(404, 'Not found');
          requireWriteFeature(auth, 'onebill.write', policies);
          await requireFreshAuth(auth, env);
          const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
          const rawDomain = typeof b?.domain === 'string' ? b.domain.trim() : '';
          // ⚠️ EXACTLY ONE SUBJECT, and an ACCOUNT is one of them now. A panel can be open on an account
          // that holds one SITE of a domain, and that domain's bare row belongs to somebody else — so a
          // write sent by domain would land on the whole-domain holder (a different account) or 409 on a
          // multi-account split. The page names the account it is showing instead. Naming it is safe for
          // the reason the GET's `?account=` is: the number is resolved through `boundScope`, which reads
          // it out of the caller's OWN link report and refuses any scope reaching a domain they cannot
          // see. Neither is it trusted — nothing downstream sees the caller's string.
          const rawAccount = typeof b?.account === 'string' ? b.account.trim() : '';
          // `group` is bounded for the same reason `note` is: it is caller text landing in a durable
          // row, and nothing legitimate needs more than a short label.
          const group = typeof b?.group === 'string' ? b.group.trim() : '';
          const action = b?.action === 'accept' || b?.action === 'clear' ? b.action : null;
          const note = typeof b?.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : undefined;
          // Which of the row's plans these items are billed as. Bounded here like `group` and `note` —
          // caller text landing in a durable row — and validated against the row's OWN offer list by
          // `applyBaselineAction`, which is the only place that knows what this account is billed under.
          const offer = typeof b?.offer === 'string' && b.offer.trim() ? b.offer.trim().slice(0, 128) : undefined;
          // EXACTLY ONE form. Two of them in one body is not a request anyone can mean — accepting the
          // named items AND the whole row are different decisions — so it is refused rather than ranked.
          const forms = [Array.isArray(b?.items), b?.all === true, b?.shortfall === true].filter(Boolean).length;
          const shape = 'Body must be { exactly one of domain | account, group, action: "accept"|"clear", and exactly one of items: [{key}], all: true, shortfall: true; note?; offer? only with action "accept" on items or all }';
          // Neither is a request with no subject; both is two subjects that can disagree, and ranking
          // them would make which one wins a thing to remember rather than to read. Same rule as the GET.
          if (!rawDomain === !rawAccount) throw new HttpError(400, shape);
          if (rawAccount && !OB_ACCOUNT_RE.test(rawAccount)) throw new HttpError(400, 'That is not an account number');
          if (!group || group.length > 64 || !action || forms !== 1) throw new HttpError(400, shape);
          // An offer is what an acceptance is RECORDED as, so it means nothing on a clear (nothing is
          // being recorded) and nothing on a shortfall (a count has no plan). Refused here rather than
          // dropped, so a page that sent one is told, and refused BEFORE any read, so `clear`+offer and
          // `shortfall`+offer cost the same nothing as every other shape mistake.
          if (offer !== undefined && (action !== 'accept' || b!.shortfall === true)) throw new HttpError(400, shape);
          let req: BaselineAction;
          if (Array.isArray(b!.items)) {
            // Keys are bounded and typed here; whether each names a PRESENT item is decided against the loaded row.
            const items = (b!.items as unknown[]).map((x) => (x && typeof x === 'object' ? (x as { key?: unknown }).key : undefined));
            if (!items.length || !items.every((k) => typeof k === 'string' && k.length > 0 && k.length <= 128)) throw new HttpError(400, shape);
            req = { action, group, items: (items as string[]).map((key) => ({ key })), ...(note ? { note } : {}), ...(offer ? { offer } : {}) };
          } else if (b!.all === true) req = { action, group, all: true, ...(note ? { note } : {}), ...(offer ? { offer } : {}) };
          else req = { action, group, shortfall: true, ...(note ? { note } : {}) };
          baseline = { db: env.ONEBILL_DB, sel: rawAccount ? { account: rawAccount } : { domain: rawDomain }, req };
        }

        // THE ASSIGN ROUTE, FIRST HALF — the same placement and the same reasoning as the baseline's
        // above: every gate here refuses BEFORE the fleet-wide `/domains` read, so a deployment with no
        // database does not pay a fleet sweep to answer 404, and a caller whose token no longer
        // re-validates is refused without one either. (`requireFreshAuth` is itself an upstream call —
        // one `/jwt`, which is the point of it — so the claim is about the sweep, not about zero I/O.)
        //
        // `viewing` is a fact about the PAGE, not part of the decision, which is why it rides the query
        // string: the reply is that account's report as it now reads, and the item may have just left it.
        let assign: null | { db: D1Database; viewing: string; req: AssignRequest } = null;
        if (url.pathname === '/kit/onebill/assign') {
          if (!env.ONEBILL_DB) throw new HttpError(404, 'Not found');
          requireWriteFeature(auth, 'onebill.write', policies);
          await requireFreshAuth(auth, env);
          // Trimmed like the body's `accountNumber` below: the two are the same kind of value arriving
          // by two routes, and a stray space should not make one of them a 400 and the other fine.
          const viewing = (url.searchParams.get('viewing') ?? '').trim();
          const b = (await request.json().catch(() => null)) as Record<string, unknown> | null;
          const aDomain = typeof b?.domain === 'string' ? b.domain.trim() : '';
          const key = typeof b?.key === 'string' ? b.key : '';
          // ⚠️ ABSENT AND null ARE DIFFERENT REQUESTS. `null` means "take the decision back and let the
          // automatic rule have it again" — a real, durable change — so a body that simply forgot the
          // field must not be read as one. `undefined` here is the "forgot it" case and is refused.
          const accountNumber = b?.accountNumber === null ? null : typeof b?.accountNumber === 'string' ? b.accountNumber.trim() : undefined;
          // `remove` takes an account OUT of an item's manual set — only an E911 address, endpoint or
          // legacy number HAS a set (`isSharedKind` in onebillScope.ts), and whether this key is one is
          // decided by `applyAssignment` against the loaded inventory, not here. What is decided here is
          // the SHAPE: a boolean, and a removal has to say whom it removes. A `remove` with a null
          // account is a page bug that would otherwise read as the whole-item clear beside it.
          const remove = b?.remove === undefined ? undefined : b.remove === true ? true : null;
          const note = typeof b?.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : undefined;
          const shape = 'Body must be { domain, key, accountNumber: string|null, remove?: true, note? } with ?viewing=<account number>';
          if (!OB_ACCOUNT_RE.test(viewing)) throw new HttpError(400, shape);
          if (!aDomain || !key || key.length > 128) throw new HttpError(400, shape);
          if (accountNumber === undefined || (accountNumber !== null && !OB_ACCOUNT_RE.test(accountNumber))) throw new HttpError(400, shape);
          if (remove === null || (remove && accountNumber === null)) throw new HttpError(400, shape);
          assign = { db: env.ONEBILL_DB, viewing, req: { domain: aDomain, key, accountNumber, ...(remove ? { remove } : {}), ...(note ? { note } : {}) } };
        }

        // The caller's OWN NS-visible domains, minus block/allow — exactly what `/domains` returns them,
        // and the only domain set that ever reaches OneBill, bounds a write, or validates a `?domain=`
        // prefilter (below). Computed before answering the PAGE, not only the report, so the page route
        // can check `?domain=` against it too.
        // The page WITHOUT a ?domain= needs none of that: answer before the NS round-trip. Only a prefilter
        // request, the report and an apply pay for listDomains (Task 14 review).
        if (url.pathname === '/kit/onebill' && !url.searchParams.get('domain')) {
          return new Response(onebillHtml({ canWrite, version: VERSION }), { headers: { 'content-type': 'text/html; charset=utf-8', ...cors, 'Cache-Control': 'private, no-store' } });
        }
        const obClient = new NsClient({ server: assertBareServer(env.NS_SERVER), token: auth.token });
        const allow = domainAllowlist(env);
        const block = domainBlocklist(env);
        const nsDomains = (auth.lockedDomain ? [{ domain: auth.lockedDomain }] : await listDomains(obClient)).map((d) => d.domain);
        const visible = (d: string): boolean => (!allow || allow.has(normDomain(d))) && !block.has(normDomain(d));
        const doms = nsDomains.filter(visible);

        if (url.pathname === '/kit/onebill') {
          // The domain the portal was already on when the menu entry was clicked (onebillOpen() appends
          // it as ?domain=). Accepted ONLY when it names a domain THIS caller can see — compared with
          // normDomain so a case difference still matches — and rendered back with `doms`' OWN spelling,
          // never the query string's: a caller-supplied string never reaches markup unvalidated. Absent,
          // unknown, or blocked all render no prefilter, same as the top level.
          const rawPrefilter = url.searchParams.get('domain');
          const prefilter = rawPrefilter ? doms.find((d) => normDomain(d) === normDomain(rawPrefilter)) : undefined;
          return new Response(onebillHtml({ canWrite, version: VERSION, ...(prefilter ? { prefilter } : {}) }), { headers: { 'content-type': 'text/html; charset=utf-8', ...cors, 'Cache-Control': 'private, no-store' } });
        }

        // THE OneBill SWEEP IS TENANT-WIDE while `doms` is not, so a link in this tenant can point at a
        // domain this deployment refuses to show this caller. "Hidden" is exactly that: a real NS domain
        // here, filtered out by the allow/block lists — not merely a value we cannot resolve, which is
        // the ordinary `stale` case and stays named. The predicate is built here, from these two env
        // keys, and handed to the report; onebill.ts never reads them.
        const nsSeen = new Set(nsDomains.map(normDomain));
        // An explicitly BLOCKED domain is hidden whether or not this caller's own token can list it (a
        // shared tenant has resellers who cannot see each other's domains, and the block list is the one
        // enumeration this deployment holds); the allow-list half still needs the domain to be real here,
        // or every typo would count as hidden and the `stale` section would go blind.
        const hidden = (value: string): boolean => block.has(normDomain(value)) || (nsSeen.has(normDomain(value)) && !visible(value));

        // EVERY account-scoped route bounds itself the same way, so they share one derivation rather
        // than three that can drift: the caller names a DOMAIN or an ACCOUNT, and either way the scope
        // that comes back — every domain and site that account holds — must be entirely inside `doms`.
        // The OneBill account is read out of the link report and never out of the request.
        //
        // 403 BEFORE 409 is load-bearing on the domain selector: "you may not ask about this domain"
        // must not be distinguishable from "this domain is unlinked", or the route becomes an existence
        // oracle for another reseller's domains. A domain this caller cannot see is 403 whether or not
        // it is linked, and is refused before the report is consulted at all.
        //
        // The account selector cannot have that ordering — an account's domains only exist once the
        // report is loaded — so it gets the next-strongest thing: the 403 still precedes every
        // NetSapiens snapshot read and every OneBill subscription read, and neither refusal says which
        // domain it is about (see OB_DOMAIN_403 / OB_ACCOUNT_403).
        const boundScope = async (sel: { domain: string } | { account: string }): Promise<{ scope: ResolvedAccountScope; report: LinkReport; openedBy?: string }> => {
          // The caller's OWN spelling never reaches anything downstream: match against `doms` and carry
          // that set's spelling forward, exactly as the page's prefilter does.
          const openedBy = 'domain' in sel ? doms.find((d) => normDomain(d) === normDomain(sel.domain)) : undefined;
          if ('domain' in sel && !openedBy) throw new HttpError(403, OB_DOMAIN_403);
          const want: { domain: string } | { account: string } = openedBy ? { domain: openedBy } : sel;
          // Quick mode and the ordinary cache: this only needs the domain→account join, which the
          // derived externalId index already carries.
          const { report } = await loadLinkReport(env, caches.default, obClient, doms, { hidden });
          // Throws OnebillRequestError 409 for unlinked / conflict / a split billed to more than one
          // account, and for an account number this report holds no link for — there is no one scope.
          const scope = resolveAccountScope(report, want);
          // ⚠️ EVERY domain the account touches must be visible. Without this, an operator who happened
          // to know another reseller's account number could open a panel rendering that reseller's
          // domains.
          //
          // TODAY IT CANNOT FIRE, and that is not a reason to drop it. `scope` is derived from
          // `report.rows`, `rows` is built from the `domains` argument, and that argument is `doms` —
          // so `scope.domains ⊆ doms` holds by construction, and the cache cannot break it either
          // (the entry key is `domainHash(domains)`, so a narrower caller never reads a wider caller's
          // entry). What this defends against is the next edit: passing `loadLinkReport` something
          // wider than `doms` (`nsDomains`, say), or deriving the scope from `RowAccount.links` /
          // `report.foreign`, both of which CAN name a domain outside the caller's set. Placed here so
          // that whenever it does start firing it fires before any per-domain read, not downstream of
          // one.
          const visibleSet = new Set(doms.map(normDomain));
          for (const d of scope.domains) if (!visibleSet.has(normDomain(d))) throw new HttpError(403, OB_ACCOUNT_403);
          return { scope, report, ...(openedBy ? { openedBy } : {}) };
        };

        if (baseline) {
          // ⚠️ THE ACCOUNT IS RESOLVED, NEVER TRUSTED. The body may NAME one — a panel showing a
          // site-linked account has no domain that resolves to it — but the name is only ever a lookup
          // key into `boundScope`, which reads the account out of the caller's own link report and
          // refuses (403) any scope touching a domain they cannot see, before a single per-domain read.
          // The string itself reaches nothing downstream: what `applyBaselineAction` gets is the
          // resolved `scope`. That is the bound this route exists inside, and it is unchanged by the
          // selector widening.
          const { scope, report } = await boundScope(baseline.sel);
          // `decidedBy` comes from the ns_t and NOTHING ELSE. A body field of that name is ignored for
          // the same reason: the whole value of the history table is that it says who really decided.
          const row = await applyBaselineAction(env, caches.default, obClient, report, scope, baseline.db, principalLabel(auth.principal), baseline.req);
          return json({ row }, 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
        }

        if (assign) {
          const asg = assign;
          // The item's domain is bounded FIRST, and before the report is loaded — it is a separate claim
          // from `viewing` (an operator can reach the Unassigned list from a panel that does not hold the
          // domain), so the account's own bound below does not cover it. Same wording as any other
          // invisible-domain refusal: a caller learns nothing from which of the two refused them.
          const wantedDomain = doms.find((d) => normDomain(d) === normDomain(asg.req.domain));
          if (!wantedDomain) throw new HttpError(403, OB_DOMAIN_403);
          // The account the PANEL is showing — resolved from the report and bounded exactly like any
          // other, so `?viewing=` naming an account this caller cannot see refuses before any write.
          const { scope, report } = await boundScope({ account: asg.viewing });
          const accountReport = await applyAssignment(
            env, caches.default, obClient, report, asg.db, principalLabel(auth.principal),
            { ...asg.req, domain: wantedDomain }, scope,
          );
          return json({ report: accountReport }, 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
        }

        if (url.pathname === '/kit/onebill/account') {
          // EXACTLY ONE selector. Neither is a request with no subject; both is two subjects that can
          // disagree, and ranking them would make which one wins a thing to remember rather than to read.
          const rawDomain = url.searchParams.get('domain');
          // Trimmed like the baseline body's `account` and the assign route's `?viewing=`: the same kind
          // of value arrives here by a third route, and a stray space should not make one of them a 400
          // and the others fine.
          const rawAccount = url.searchParams.get('account')?.trim() ?? null;
          if (!rawDomain === !rawAccount) throw new HttpError(400, 'Exactly one of ?domain= or ?account= is required');
          if (rawAccount && !OB_ACCOUNT_RE.test(rawAccount)) throw new HttpError(400, 'That is not an account number');
          const { scope, report, openedBy } = await boundScope(rawAccount ? { account: rawAccount } : { domain: rawDomain! });
          const accountReport = await loadAccountReport(env, caches.default, obClient, report, scope, {
            canWrite,
            refresh: url.searchParams.get('refresh') === '1',
            ...(env.ONEBILL_DB ? { db: env.ONEBILL_DB } : {}),
            ...(openedBy ? { openedBy } : {}),
          });
          return json(accountReport, 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
        }

        if (url.pathname === '/kit/onebill/links') {
          // `quick` unless the caller asks for the audit: the page's first load and its Refresh button
          // read the derived externalId index (one paged walk), and "Refresh and fully verify" is what
          // pays for the group-plus-subscriptions sweep. An unrecognised value reads as quick — the
          // cheap answer is the safe default, and nothing here decides what may be WRITTEN.
          const mode = url.searchParams.get('mode') === 'full' ? 'full' : 'quick';
          const { report } = await loadLinkReport(env, caches.default, obClient, doms, { refresh: url.searchParams.get('refresh') === '1', mode, hidden });
          // Same treatment as the console document, and for the same reason: this body names other
          // customers' domains and varies by principal, so it is never stored and a shared cache must
          // not serve one principal's copy to another.
          return json({ ...report, canWrite }, 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
        }

        // Apply. Both write gates on top of the read chain above, then a fresh /jwt: a server-side
        // logout must not leave a cached verdict good enough to change a billing link.
        requireWriteFeature(auth, 'onebill.write', policies);
        await requireFreshAuth(auth, env);
        const body = (await request.json().catch(() => null)) as { ops?: ApplyOp[] } | null;
        if (!body || !Array.isArray(body.ops)) throw new HttpError(400, 'Body must be { ops: [...] }');
        // ⚠️ THE BOUNDS COME FROM THE LOAD THIS REQUEST PERFORMS, never from the body: an op may only
        // name a target and an account this caller's own report can name, may not clear an account
        // holding links they were not shown, and may still send back what that account already holds —
        // which is the only way removing one foreign link of several can work. See ApplyBounds.
        // The QUICK load, deliberately: `targets` and `accounts` are the same either way (they come from
        // the caller's NS domains and the same subscriber walk), and the bounds that actually decide what
        // is written — what each account already holds, and whether it holds anything hidden — are read
        // from that account's own record inside `applyLinks`, never from this report.
        const { report, bounds } = await loadLinkReport(env, caches.default, obClient, doms, { hidden });
        const results = await applyLinks(env, caches.default, body.ops, bounds, { hidden, setup: report.setup });
        // Re-read ONLY what changed and patch the cached reports, so the page's reload right after this
        // is a cache hit showing the write — instead of a second full sweep the operator waits through.
        const written = [...new Set(results.filter((r) => r.ok).map((r) => r.accountNumber))];
        await refreshAppliedAccounts(env, caches.default, doms, written, { hidden });
        return json({ results }, 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
      } catch (err) {
        // 502, and it NAMES the system: "is this us or them" is the operator's first question, and a
        // bare 500 makes them go read logs to answer it. OnebillRequestError keeps its own status
        // (409 for an unlinked domain) and is checked first — it is a verdict, not an upstream failure.
        if (err instanceof OnebillRequestError) return json({ error: err.message }, err.status, cors);
        if (err instanceof AccountReadError) {
          // The SYSTEM is safe to name and is the operator's first question. The MESSAGE is not: it
          // carries the upstream path and a slice of its response body. Logged here, never returned —
          // the same rule the generic NS 502 has had a regression guard for since the info-leak fix.
          console.error(JSON.stringify({ msg: 'onebill upstream read failed', system: err.system, error: err.message }));
          return json({ error: err.system === 'netsapiens' ? 'NetSapiens read failed' : 'OneBill read failed', system: err.system, message: 'Upstream read failed' }, 502, cors);
        }
        if (err instanceof HttpError) return json({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) }, err.status, cors);
        console.error(JSON.stringify({ msg: 'request failed', path: url.pathname, error: (err as Error).message }));
        return json({ error: 'Request failed' }, 500, cors);
      }
    }


    // ── The Ringotel Integration page: the fleet audit, one domain's checklist, and the one write.
    // Placed HERE, beside the OneBill block and ahead of Group 2, for exactly the reason that one is: it
    // is delivered by the console bundle and read through the same bridge, so a deployment broken in one
    // of Group 2's ways must not turn this into a bare 500 either.
    //
    // THIS BLOCK IS THE WHOLE ENFORCEMENT SURFACE of the feature. The rail, the two feature keys, the
    // fleet-read backstop, domain visibility and fresh auth are checked nowhere else, and it is the only
    // caller of `ringotelProvisionApply`'s write surface. The gate chain, in order, each step load-bearing:
    //   404 when provisioning is unconfigured — an off integration has no routes,
    //   405 before any auth work, so a GET on the write route is a client bug rather than a body-parse 500,
    //   a delegated principal, `ringotel.provision.view`, then requireFleetRead — the fleet table names
    //     every domain this deployment can see, so a `users:` grant to a domain-locked account is refused,
    //   503 on configuration that cannot be resolved, and only then the write gates on the enable path.
    if (url.pathname === '/kit/ringotel' || url.pathname === '/kit/ringotel/fleet'
      || url.pathname === '/kit/ringotel/domain' || url.pathname === '/kit/ringotel/enable') {
      try {
        if (!provisionEnabled(env)) throw new HttpError(404, 'Not found');
        // The generic method gate lives after this block, so state the same rule here rather than letting
        // a GET fall into the enable handler. `/kit/ringotel/enable` is in WRITE_PATHS too — unreachable
        // for this path since this block returns first, but that table is the declared POST allowlist and
        // a write missing from it is a lie.
        const isPost = RP_POST_PATHS.has(url.pathname);
        if (isPost ? request.method !== 'POST' : request.method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const auth = await resolveAuth(request, env, policies);
        // The operator's own word for the app, read STRAIGHT OFF env rather than from `cfg` — every
        // refusal in this chain happens before `resolveProvisionConfig` can be trusted to have resolved,
        // and one of them IS the refusal that it did not. A white-label deployment must not read the
        // vendor's name in its own portal, least of all in an error.
        const rpLabel = provisionLabel(env);
        if (!auth.principal) throw new HttpError(403, `${rpLabel} Integration requires a delegated ns_t`);
        requireFeature(auth, 'ringotel.provision.view', env, policies);
        requireFleetRead(auth.principal, env, `The ${rpLabel} Integration page`);
        let cfg: ProvisionConfig;
        try { cfg = resolveProvisionConfig(env); } catch (e) { throw new HttpError(503, `${rpLabel} provisioning is misconfigured: ${(e as Error).message}`); }
        // The checklist's last row reports the three OTHER rails, and the reconcile step is gated on one
        // of them. Neither has a safe "unparseable" reading: a rail that will not parse is not a rail that
        // covers nothing, it is a deployment nobody can answer for — and reading it as "not covered" would
        // render a confident finding about a setting we failed to read. 503 naming it, before any upstream.
        const railsErr = nsEventsConfigError(env) ?? ringotelConfigError(env);
        if (railsErr) throw new HttpError(503, `${rpLabel} provisioning is misconfigured: ${railsErr}`);
        // The ONLY thing that decides whether a write surface exists — for the page's markup here, and for
        // the enable route's own `requireWriteFeature` below. A reader is rendered no control at all.
        const canWrite = can(auth.principal, 'ringotel.provision.write', policies);
        // `appLabel` on every document this block answers with: the page says the operator's own name for
        // the app in its title, its chips and its dialogs, and the mirrored renderers read it off the
        // report rather than holding a literal.
        const shell = { canWrite, version: VERSION, ssoConfigured: cfg.ssoServiceId !== null, railSet: cfg.rail !== null, appLabel: cfg.appLabel };

        // The page WITHOUT a ?domain= needs no domain set at all: answer before the NetSapiens round-trip,
        // exactly as the OneBill page does. Only a prefilter, the fleet audit, a checklist and an enable
        // pay for listDomains.
        if (url.pathname === '/kit/ringotel' && !url.searchParams.get('domain')) {
          return new Response(ringotelProvisionHtml(shell), { headers: { 'content-type': 'text/html; charset=utf-8', ...cors, 'Cache-Control': 'private, no-store' } });
        }

        // The caller's OWN NS-visible domains, minus block/allow — the same derivation the OneBill block
        // makes, and the only domain set that reaches Ringotel, bounds a write, or validates a prefilter.
        const nsClient = new NsClient({ server: assertBareServer(env.NS_SERVER), token: auth.token });
        const allow = domainAllowlist(env);
        const block = domainBlocklist(env);
        const nsRecords = auth.lockedDomain ? [{ domain: auth.lockedDomain }] : await listDomains(nsClient);
        const nsDomains = nsRecords.map((d) => d.domain);
        const visible = (d: string): boolean => (!allow || allow.has(normDomain(d))) && !block.has(normDomain(d));
        const doms = nsDomains.filter(visible);
        /** The NS domain's own description, for the drilldown's head and the create's name default. Read
         *  from the list this caller was already served, so it costs nothing and cannot name a domain they
         *  cannot see. */
        const describe = (d: string): string | null =>
          (nsRecords.find((x) => normDomain(x.domain) === normDomain(d))?.description ?? '').trim() || null;

        if (url.pathname === '/kit/ringotel') {
          // The domain the portal was already on when the menu entry was clicked. Accepted ONLY when it
          // names a domain THIS caller can see — compared with normDomain so a case difference still
          // matches — and rendered back with `doms`' OWN spelling, never the query string's: a
          // caller-supplied string never reaches markup unvalidated. Unknown or blocked render no
          // prefilter, same as no ?domain= at all.
          const rawPrefilter = url.searchParams.get('domain');
          const prefilter = rawPrefilter ? doms.find((d) => normDomain(d) === normDomain(rawPrefilter)) : undefined;
          return new Response(ringotelProvisionHtml({ ...shell, ...(prefilter ? { prefilter } : {}) }), { headers: { 'content-type': 'text/html; charset=utf-8', ...cors, 'Cache-Control': 'private, no-store' } });
        }

        const scope = scopeOf(env);
        const overrides = parseOverrides(env);
        const reader = makeReadClient(env);
        const refresh = url.searchParams.get('refresh') === '1';
        const eventsCfg = parseNsEventsConfig(env);
        const rtCfg = resolveRingotelConfig(env);
        /** The three OTHER rails, for this domain. Pure, read from this deployment's own settings and
         *  never from the request — the `rails` checklist row and the fleet row both take them from here,
         *  so a finding on one cannot disagree with the other. */
        const railsFor = (d: string) => ({
          eventsCovered: isDomainEnabled(eventsCfg, d),
          prepopCovered: prepopArmed(d, rtCfg),
          writeCovered: isDomainWritable(d, rtCfg.writeDomains),
        });
        // The fleet audit's cached dig and the lock that coalesces its Refresh. Declared HERE rather than
        // inside the fleet branch because the WRITE path has to drop both — see `invalidateFleet`.
        const fleetKey = `${CACHE_ORIGIN}/${scope}/provision/fleet`;
        const fleetRefreshKey = `${CACHE_ORIGIN}/${scope}/provision/fleet-refresh`;
        /**
         * After a write: drop the fleet entry AND the lock that would refuse to re-dig it.
         *
         * ⚠️ BOTH, OR THE PAGE LIES. The page re-reads the fleet the moment an enable reports a step that
         * ran, and that read is a forced refresh — which the coalescer downgrades inside its 60 s window,
         * to an entry that can be five minutes old. The operator would then watch a row they just changed
         * report its previous state. Dropping the entry alone is not enough either: the next PLAIN read
         * would re-dig, but a refresh inside the window is exactly what arrives first, and it would
         * repopulate the entry from... nothing, having been downgraded. A write is the one legitimate
         * reason to re-dig inside the window, so it clears the window too.
         */
        const invalidateFleet = async (): Promise<void> => {
          await caches.default.delete(new Request(fleetKey));
          await caches.default.delete(new Request(fleetRefreshKey));
        };
        /**
         * Does `RINGOTEL_OVERRIDES` replace this domain's branch address?
         *
         * Looked up EXACTLY as `matchOrgsForDomain` does — the same key, no normalisation — so this is
         * true precisely when the override is the one actually in effect. A looser reading would block a
         * domain whose override does nothing, and a different one would miss a domain whose override
         * does. Both halves of this feature ask through here: the checklist, so no fix is offered, and
         * the write route, so none is accepted.
         *
         * `!= null`, and the LOOSE comparison is the point: it is precisely the test `??` itself makes, so
         * a JSON `null` value — which `overrides[dom] ?? dom` falls through on, leaving the domain NOT
         * overridden — reads the same here as it does there. `!== undefined` would have blocked
         * provisioning on an override that does nothing.
         */
        const overridden = (dom: string): boolean => overrides[dom] != null;
        /** The RAW organization the planner reads (`packageid`, `params`), not the library's projected
         *  entry, which carries neither. `domain` is optional upstream and required here: the label is
         *  what this whole page compares against, so an absent one reads as '' and mismatches loudly
         *  rather than being silently skipped. */
        const orgView = (o: Organization | null): OrgView | null => (o ? { ...o, id: String(o.id), domain: String(o.domain ?? '') } : null);

        if (url.pathname === '/kit/ringotel/fleet') {
          const catalog = await loadCatalog(reader, cfg);
          // The fleet dig, briefly cached under a PROVISION-scoped key — its own, not the directory's:
          // this entry is the raw orgs and branches (packages, params, connector config), which the
          // projected index does not carry, and merging the two would give one of them the other's TTL.
          // ⚠️ A REFRESH BUTTON IS AN AMPLIFIER unless something bounds it. This dig is 1 + N Ringotel
          // calls and the page puts a Refresh beside a table an operator is already impatient with — so a
          // forced refresh is COALESCED exactly as `getDirectory`'s is, on the same 60 s window and the
          // same read-then-write lock: the first press per window re-digs, the rest are served the entry
          // it wrote. Downgraded, never refused — the caller still gets the fleet, just not a new one.
          let doRefresh = refresh;
          if (doRefresh) {
            if (await cacheGet<{ t: number }>(caches.default, fleetRefreshKey)) doRefresh = false;
            else await cachePut(caches.default, fleetRefreshKey, { t: 1 }, INDEX_REFRESH_MIN_INTERVAL);
          }
          let entry = doRefresh ? undefined : await cacheGet<{ generatedAt: string; snap: FleetSnapshot }>(caches.default, fleetKey);
          if (!entry) {
            entry = { generatedAt: new Date().toISOString(), snap: await loadFleetSnapshot(reader) };
            await cachePut(caches.default, fleetKey, entry, PROVISION_FLEET_TTL);
          }
          // `inIndex` is a fact about OUR cache, not about Ringotel, so it is read from the cached
          // directory — the same entry every other feature resolves a domain through. A row that said
          // "in the index" from a fresh dig would be answering a different question from the one the
          // `index` checklist row offers to fix.
          const index = await getDirectory(reader, caches.default, scope, doRefresh);
          const rows = doms.map((d) => {
            const snap = snapshotForDomain(entry!.snap, d, overrides);
            return fleetState({
              domain: d, cfg, org: orgView(snap.org), branches: snap.branches,
              template: catalog.template, packages: catalog.packages,
              inIndex: !!resolveDomainToOrg(index, d, overrides), orgCount: snap.orgCount, orgCountBy: snap.orgCountBy,
              addressOverride: overridden(d), ...railsFor(d),
            });
          });
          // COUNTED, NEVER NAMED. Same predicate the OneBill report is handed, applied to the NS domain
          // list: a domain this deployment's allow/block lists removed is reported as a number so the
          // operator knows the table is not the whole fleet, and is not discoverable from the page that
          // says so. An explicitly BLOCKED domain counts whether or not this token could list it.
          const nsSeen = new Set(nsDomains.map(normDomain));
          const hidden = (value: string): boolean => block.has(normDomain(value)) || (nsSeen.has(normDomain(value)) && !visible(value));
          const report: FleetReport = {
            rows, hidden: nsDomains.filter(hidden).length, generatedAt: entry.generatedAt,
            template: catalog.template?.name ?? null, templateProblem: catalog.templateProblem,
            appLabel: cfg.appLabel,
          };
          return json(report, 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
        }

        /** One domain's checklist as it now reads. The GET answers with it and so does an enable, which is
         *  the point of building it once: the page redraws the same document either way, so a step that ran
         *  and a step that was only read cannot render different findings from the same state. */
        const domainReport = async (d: string, snap: DomainSnapshot, catalog: Catalog, reconciled: boolean | null): Promise<DomainReport> => {
          const index = await getDirectory(reader, caches.default, scope);
          // The connection-less organization a create here would collide with, so the page can prefill
          // ITS domain name instead of the derivation and say why. Two sources, one meaning: the record
          // the snapshot adopted, or — when nothing was adopted — one an earlier run created under a
          // CUSTOM label, found by the name this create would give it (`applyOrg`'s own rule, through
          // `orphanNamed`, so the prefill and the refusal cannot name different records). The default
          // name is what the page prefills into the Name field: the NS description, else the derivation.
          const orphan = snap.adopted
            ? snap.org
            : snap.org ? null : orphanNamed(snap.orphans, describe(d) ?? deriveOrgLabel(d)) ?? null;
          const rows = planChecklist({
            domain: d, cfg, org: orgView(snap.org), branches: snap.branches,
            template: catalog.template, packages: catalog.packages,
            inIndex: !!resolveDomainToOrg(index, d, overrides), reconciled,
            // The same fact the write route refuses on, so the page cannot offer a fix the route declines.
            addressOverride: overridden(d), ...railsFor(d),
          });
          return {
            domain: d, rows,
            label: { derived: deriveOrgLabel(d), current: snap.org ? String(snap.org.domain ?? '') : null },
            packages: catalog.packages.map((p) => p.name),
            defaultPackage: cfg.defaultPackage,
            // EVERY template, in the order `loadCatalog` sorted them (newest first) — the picker draws
            // what it is handed rather than re-deriving an order the create would not share. The ms-epoch
            // stamp becomes an ISO string here, because the page is the only thing that reads it and a
            // date is what it shows; an unusable stamp is null rather than a `new Date()` that throws.
            templates: catalog.templates.map((t) => ({ name: t.name, createdAt: isoStamp(t.created), hasProvision: t.hasProvision, hasCountry: t.hasCountry })),
            defaultTemplate: cfg.templateName,
            ssoConfigured: cfg.ssoServiceId !== null,
            orgName: snap.org ? String(snap.org.name ?? '') || null : null,
            nsDescription: describe(d),
            appLabel: cfg.appLabel,
            ...(orphan ? { orphanLabel: String(orphan.domain ?? '') } : {}),
          };
        };

        if (url.pathname === '/kit/ringotel/domain') {
          // Validated exactly as the page's prefilter is, and refused with the wording every other
          // invisible-domain refusal uses: "you may not ask about this" must not be distinguishable from
          // "there is nothing to say about it", or the route becomes an existence oracle for another
          // reseller's domains.
          const raw = url.searchParams.get('domain') ?? '';
          const d = doms.find((x) => normDomain(x) === normDomain(raw));
          if (!d) throw new HttpError(403, OB_DOMAIN_403);
          // FRESH, not the fleet entry. A read by a view-holder costs 1 + N Ringotel calls and that is
          // accepted (CONFIG.md says so): this is the document an operator decides from, and deciding from
          // a five-minute-old dig is deciding from a fleet that may already have the org being created.
          const [catalog, snap] = await Promise.all([loadCatalog(reader, cfg), loadDomainSnapshot(reader, d, overrides)]);
          // `reconciled: null` — whether the directory reconcile has ever run for this domain is not
          // recorded anywhere, and null is "unknown". Only running it here turns it true.
          return json(await domainReport(d, snap, catalog, null), 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
        }

        // ── POST /kit/ringotel/enable ──────────────────────────────────────────────────────────────
        // Both write gates on top of the read chain above, then a fresh /jwt: a server-side logout must
        // not leave a cached verdict good enough to create an organization in a vendor's tenant.
        requireWriteFeature(auth, 'ringotel.provision.write', policies);
        await requireFreshAuth(auth, env);
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        const rawDomain = typeof body?.domain === 'string' ? body.domain.trim() : '';
        // A body with no domain at all is a client bug, not a domain the caller may not see — and
        // answering it with the invisible-domain refusal would send an operator hunting for a permission
        // problem that is not there. An EMPTY string is not a domain claim, so saying so leaks nothing.
        if (!rawDomain) throw new HttpError(422, RP_BODY_422);
        const d = doms.find((x) => normDomain(x) === normDomain(rawDomain));
        if (!d) throw new HttpError(403, OB_DOMAIN_403);
        const step = typeof body?.step === 'string' ? body.step : '';
        if (!RP_STEPS.has(step)) throw new HttpError(422, RP_BODY_422);
        // Every choice field is bounded HERE, before the rail and before any upstream call. They are short
        // labels an operator typed, and one of them becomes a durable Ringotel organization name — so the
        // bound is on the way in, not on the way to the write. An empty value is ABSENT rather than a
        // refusal: `applyStep` already reads "" as "use the configured default" for the package and the
        // label, and a form that submits its untouched fields must not be a 422.
        const bounded = (v: unknown): string | null | undefined => {
          if (v === undefined || v === null) return undefined;
          if (typeof v !== 'string') return null;
          const t = v.trim();
          if (!t) return undefined;
          return t.length > 64 || RP_CONTROL_RE.test(t) ? null : t;
        };
        const rawChoice = body?.choice && typeof body.choice === 'object' && !Array.isArray(body.choice) ? body.choice as Record<string, unknown> : {};
        const pkg = bounded(rawChoice.pkg), label = bounded(rawChoice.label), orgName = bounded(rawChoice.orgName);
        const template = bounded(rawChoice.template);
        if (pkg === null || label === null || orgName === null || template === null) throw new HttpError(422, RP_BODY_422);
        const signin: 'sso' | 'credentials' | undefined = rawChoice.signin === 'sso' || rawChoice.signin === 'credentials' ? rawChoice.signin : undefined;
        if (rawChoice.signin !== undefined && signin === undefined) throw new HttpError(422, RP_BODY_422);
        const choice = { ...(pkg ? { pkg } : {}), ...(label ? { label } : {}), ...(orgName ? { orgName } : {}), ...(template ? { template } : {}), ...(signin ? { signin } : {}) };

        // ⚠️ THE RAIL, BEFORE ANY RINGOTEL CALL. `RINGOTEL_PROVISION_DOMAINS` bounds WHERE this feature may
        // write, orthogonally to WHO may ask; a domain it does not admit costs no upstream read at all, so
        // the refusal cannot be timed against a read that happened anyway.
        if (!railAdmits(cfg.rail, d)) throw new HttpError(403, 'That domain is not in RINGOTEL_PROVISION_DOMAINS');
        // ⚠️ AN OVERRIDDEN DOMAIN NEVER CONVERGES. Every create here writes `address: <the NS domain>`,
        // while matching goes through the override — so the connection this would build is not the one the
        // override points at, the checklist would go on offering the same create, and each press would add
        // another connection. 422, not 403: the caller may ask, this page cannot carry it out. The
        // checklist blocks the same rows from the same fact, so the page never offers what this refuses.
        // ⚠️ AND IT IS NOT ONLY THE CREATES. An override points this domain at an organization that may be
        // serving OTHER domains too — so `signin`, which rewrites that organization's `params`, would be a
        // cross-domain write made on one domain's behalf, and the reconcile would populate that
        // organization's directory from this domain's users. Every writing step is refused, not just the
        // two that would build something at the wrong address.
        if (overridden(d)) throw new HttpError(422, 'This domain has an address override; provisioning from this page is not supported for it');

        // ⚠️ ONE ENABLE PER DOMAIN AT A TIME, and the lock is taken BEFORE the first Ringotel read.
        // Two concurrent enables of a fresh domain both dig, both see no organization, and both create one
        // — leaving the domain with two, which is the state `applyOrg` refuses everything on and no button
        // here can undo. The read-then-write below is the same best-effort coalescer the reconcile uses
        // (see `takePrepopLock`: a same-colo serializer, not a distributed mutex) and it buys the case that
        // actually happens — one operator, two tabs, or a double-click.
        //
        // The SAME key as the reconcile's, deliberately: both write to this domain's Ringotel records, and
        // two locks would let an enable and a cron reconcile run against it at once while each held its
        // own. Released before the reconcile step below, which takes it again itself.
        const run = await takePrepopLock(caches.default, scope, d);
        if (!run) throw new HttpError(409, 'An enable is already running for this domain');

        const outcomes: ProvisionOutcome[] = [];
        let stoppedAt: { step: string; error: string } | undefined;
        let reconciled: boolean | null = null;
        // One structured line per step, carrying the ids a later question ("which org did that create?")
        // needs and NOTHING the operator typed: no label, no package, no organization name, no credential.
        const note = (o: ProvisionOutcome): void => {
          outcomes.push(o);
          console.log(JSON.stringify({ msg: 'ringotel provision', domain: d, step: o.step, outcome: o.action, ...(o.orgid ? { orgid: o.orgid } : {}), ...(o.branchid ? { branchid: o.branchid } : {}) }));
        };
        const stop = (s: string, e: unknown): void => {
          // A refusal is this feature's OWN verdict and is safe to repeat; anything else is an upstream
          // fault whose message can carry a response body, so it is logged and never returned. Same rule
          // the generic NS 502 has had a regression guard for since the info-leak fix.
          if (e instanceof ProvisionRefused || e instanceof HttpError) stoppedAt = { step: s, error: e.message };
          else {
            console.error(JSON.stringify({ msg: 'ringotel provision failed', domain: d, step: s, error: (e as Error).message }));
            stoppedAt = { step: s, error: 'That step failed against Ringotel. The reason is in this deployment’s logs.' };
          }
        };

        const all = step === 'all';

        /**
         * The Ringotel write phase, inside the lock.
         *
         * Its own function for the reason `runDomainReconcile` is one: the release has to sit in a
         * `finally` that cannot be separated from the body it releases for, or a run that throws wedges
         * the domain until the TTL lapses. It returns the catalog and the snapshot the last write left
         * behind, because the checklist at the end is built from them.
         */
        const writePhase = async (): Promise<{ catalog: Catalog; snap: DomainSnapshot }> => {
          try {
            const catalog = await loadCatalog(reader, cfg);
            // ⚠️ FAIL CLOSED ON THE CONFIGURED STANDARD, BEFORE THE FIRST WRITE. The checklist already
            // refuses to offer a create when `RINGOTEL_CONNECTION_TEMPLATE` resolves to nothing — the org
            // row is not fixable — and this is the route saying the same thing, so a hand-made POST cannot
            // do what the page will not offer. It holds WHATEVER the body chose: a deployment whose
            // standard does not resolve has no audit to bring a domain to, and creating one from a
            // different template would leave a connection nothing here can ever compare.
            if ((all || step === 'org' || step === 'connector') && catalog.template === null) {
              throw new ProvisionRefused(`RINGOTEL_CONNECTION_TEMPLATE does not resolve to a single connection template, so nothing can be created here: ${catalog.templateProblem ?? 'the setting names no template this tenant has.'}`, 422);
            }
            // ⚠️ AND THE CHOSEN TEMPLATE, ALSO BEFORE THE FIRST WRITE. `all` applies org, then sign-in,
            // then connector — so a template that cannot build a connection (unknown, ambiguous, or
            // carrying no PBX settings) would refuse at the LAST of the three and leave the domain with an
            // organization and no connection for somebody to finish by hand. Asked here for the throw;
            // `applyConnector` asks the same function again for the answer, so the two cannot disagree.
            if (all || step === 'connector') resolveTemplateChoice(catalog, cfg, choice.template);
            // FRESH, and re-dug after every writing step below. Nothing cached ever decides a write here.
            // ⚠️ THE TYPED LABEL REACHES THE DIG. A first run under a custom label leaves an organization
            // whose domain name this domain does not derive, so the snapshot cannot recognise it from the
            // domain alone — and the retry, whose label input the page prefilled with that very label,
            // would be refused and told to type it. Handing `choice.label` down is what makes the
            // resubmitted run `org: noop`, `connector: created` instead of a second dead end.
            let snap = await loadDomainSnapshot(reader, d, overrides, choice.label);
            const writer = makeWriteClient(env);
            const writeSteps: ApplyStep[] = all ? ['org', 'signin', 'connector'] : step === 'org' || step === 'signin' || step === 'connector' ? [step] : [];
            for (const s of writeSteps) {
              // ENABLE MEANS "bring this domain to the standard", so a step the world already satisfies is a
              // `noop` — not the 409 `applyStep` answers a deliberate re-run with. The operator who asks for
              // `org` on a domain that already has one is saying something different from the operator who
              // presses Enable on a half-finished domain, and the two deserve different answers. The refusals
              // themselves stay in `applyStep`: this skips a step, it never decides one is safe.
              if (all && s === 'org' && snap.orgCount === 1) { note({ step: 'org', action: 'noop', ...(snap.org ? { orgid: String(snap.org.id) } : {}) }); continue; }
              if (all && s === 'connector' && snap.orgCount === 1 && snap.branches.length > 0) { note({ step: 'connector', action: 'noop', ...(snap.org ? { orgid: String(snap.org.id) } : {}) }); continue; }
              try {
                const out = await applyStep(s, writer, { domain: d, cfg, catalog, snap, choice });
                note(out);
                if (out.action !== 'noop') {
                  // The fleet moved. Drop this scope's index so the next read rebuilds, drop the org's user
                  // list, and RE-DIG before the next step — one snapshot for the whole loop would have
                  // `signin` and `connector` 409 against the organization `org` has just created.
                  await invalidateDirectory(caches.default, scope);
                  await invalidateFleet();
                  if (out.orgid) await invalidateOrgUsers(caches.default, scope, out.orgid);
                  snap = await loadDomainSnapshot(reader, d, overrides, choice.label);
                  // ⚠️ AN ORGANIZATION WITH NO CONNECTION IS INVISIBLE TO THE DIG. The index is per-BRANCH and
                  // a branch is what carries the address, so the organization `org` has just created matches
                  // nothing until `connector` runs — and `signin` in between would refuse it as "the
                  // organization must exist". That is a fact about the sequence, which is this route's to
                  // know: the dig is not wrong, it simply cannot answer an address question about a record
                  // that has no address yet. Bound as tightly as it can be — the id came back from THIS run's
                  // own create, and the re-dig is what confirms the record is really in the tenant, so nothing
                  // here can adopt an organization we did not make.
                  if (snap.orgCount === 0 && out.orgid) {
                    const mine = snap.orgs.find((o) => String(o.id) === out.orgid);
                    if (mine) snap = { ...snap, org: mine, orgCount: 1, branches: [] };
                  }
                }
              } catch (e) { stop(s, e); break; }
            }

            if (!stoppedAt && (all || step === 'index')) {
              // A cache drop of OURS, not a write: the index is evicted rather than force-refreshed, because
              // `getDirectory(refresh)` is rate-limited by a 60 s lock and silently serves the cached entry
              // inside it — which, right after an organization was created, is the wrong answer.
              await invalidateDirectory(caches.default, scope);
              await getDirectory(reader, caches.default, scope);
              note({ step: 'index', action: 'refreshed' });
            }
            return { catalog, snap };
          } finally {
            // Released BEFORE the reconcile step below, which takes this SAME key itself and would otherwise
            // report `abort`/`locked` against our own lock — an enable that silently reconciled nothing.
            await releasePrepopLock(caches.default, scope, d, run);
          }
        };
        const { catalog, snap } = await writePhase();

        if (!stoppedAt && (all || step === 'reconcile')) {
          // ⚠️ THE WRITE RAIL FIRST, and here rather than inside `reconcileDomainDirectory`: that function
          // is reached by four independent doors and every one of them asserts this itself (see the
          // prepop/apply route). Surfaced as a BLOCKED OUTCOME rather than a 500 because on an `all` run
          // it is the last step and the four before it really did happen — an enable that created an
          // organization and then answered 500 would read as "nothing was enabled".
          let blocked: string | null = null;
          // BOTH halves of the refusal. `HttpError.message` says which domain was refused and `reason`
          // says which setting refused it — the actionable half, and the one an operator needs to go fix.
          // Joined here because an outcome carries one string, and dropping either leaves a dead end.
          try { assertDomainWritable(d, rtCfg.writeDomains); } catch (e) { if (e instanceof HttpError) blocked = [e.message, e.reason].filter(Boolean).join(' — '); else throw e; }
          if (blocked) note({ step: 'reconcile', action: 'blocked', reason: blocked });
          else {
            try {
              const res = await reconcileDomainDirectory(env, caches.default, nsClient, d);
              // An ABORTED plan (locked, or an unusable NetSapiens list) reconciled nothing, so it must not
              // leave the checklist saying it did. `reconciled` stays null and the row reports unknown.
              reconciled = res.plan.status === 'ok' ? true : null;
              note({ step: 'reconcile', action: res.plan.status === 'ok' ? 'reconciled' : 'noop', ...(res.orgid ? { orgid: res.orgid } : {}) });
            } catch (e) { stop('reconcile', e); }
          }
        }

        // The checklist as it NOW reads — built from the snapshot the last write left behind, so the page
        // closes onto the truth rather than onto the state the domain was in before the operator changed
        // it. 200 even when a step was refused: the outcomes and `stoppedAt` are the answer, and a status
        // code cannot say "three steps ran and the fourth would not".
        const report = await domainReport(d, snap, catalog, reconciled);
        return json({ outcomes, ...(stoppedAt ? { stoppedAt } : {}), report }, 200, { ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' });
      } catch (err) {
        // A ProvisionRefused reaching here came from OUTSIDE the step loop (the loop records one as
        // `stoppedAt` and still answers with the checklist). It is this feature's own verdict and carries
        // its own status — 403/409/422 — so it is repeated verbatim into JSON, which the page escapes.
        // ⚠️ It may quote text the caller typed; it must never reach server-rendered HTML.
        if (err instanceof ProvisionRefused) return json({ error: err.message }, err.status, cors);
        if (err instanceof HttpError) return json({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) }, err.status, cors);
        console.error(JSON.stringify({ msg: 'request failed', path: url.pathname, error: (err as Error).message }));
        return json({ error: 'Request failed' }, 500, cors);
      }
    }

    // ── The operator console: GET /kit/status (the document) and GET /kit/spk.js (the bundle — bytes
    // ship starting Task 7). Both are gated by the SAME two checks — resolveAuth, the kit.status feature
    // gate, then requireFleetRead — run HERE, ahead of Group 2, so a deployment broken in one of Group
    // 2's five ways still serves the diagnostic document instead of a bare 500 (Task 3's finding:
    // `misconfigured` and `configErrors[]` were unreachable in production before this reorder). Applying
    // the gate to /kit/spk.js now (rather than waiting for Task 7's bundle) means the bytes are refused
    // from day one even if a future edit to the bundle handler forgets to re-check — a judgment call
    // beyond what Task 6's brief spelled out for this route; see the Task 6 report for why. Scoped to
    // exactly these two pathnames: no other route's auth timing changes, and resolveAuth is not called
    // twice for a single request — a match here returns before the normal routing section's own call.
    if ((url.pathname === '/kit/status' || url.pathname === '/kit/spk.js' || url.pathname === '/kit/menus/check'
      || url.pathname === '/kit/menus/resolve')) {
      try {
        const auth = await resolveAuth(request, env, policies);
        if (!auth.principal) throw new HttpError(403, 'The console requires a delegated ns_t');
        // TWO WAYS TO BE HANDED THE CONSOLE BUNDLE, and they are never the same principal at the same
        // moment. `kit.status` is the console proper. `kit.captureMenus` exists only DURING a masquerade
        // — while masking, `sub` is the masked user, so a superadmin stops passing every `users:`-shaped
        // gate including this one, which is correct and stays that way. The capture gate matches on the
        // masquerade itself plus the operator behind it.
        const canConsole = can(auth.principal, 'kit.status', policies);
        const canCapture = url.pathname === '/kit/spk.js' && can(auth.principal, 'kit.captureMenus', policies);
        // A third way to be handed this bundle: the OneBill menu entry rides it. `onebill.view` defaults
        // to reseller — a wider audience than the console's — so the bundle must ship to them too, and
        // the console flag is not in it (spkFeaturePolicyKeys filters each flag by `can`).
        const canOnebill = url.pathname === '/kit/spk.js' && onebillEnabled(env) && can(auth.principal, 'onebill.view', policies);
        // A fourth: the Ringotel Integration menu entry rides the same bundle, on the same terms as
        // OneBill's. `ringotel.provision.view` also defaults to reseller — wider than the console's — so
        // the bundle must ship to them, and `spkFeaturePolicyKeys` filters each flag by `can` so nothing
        // else in it does. `ringotel.provision.write` carries NO flag: it gates a route, and the page is
        // drawn from the answer the server already gave.
        const canProvision = url.pathname === '/kit/spk.js' && provisionEnabled(env) && can(auth.principal, 'ringotel.provision.view', policies);
        if (!canConsole && !canCapture && !canOnebill && !canProvision) {
          // If nobody at all can reach the console (off, or no superadmin named), say so and name the
          // setting to fix — that's actionable. Otherwise this caller just isn't on a list that does
          // admit others, and the terse message is correct as-is (naming who IS admitted would leak it).
          const lockedReason = kitStatusLockedReason(env);
          // /kit/spk.js is fetched speculatively by EVERY authenticated user on EVERY page load (see
          // primaryJs's fetchInject calls in kit.ts) — a non-superadmin being refused is the steady
          // state, not an incident. A permanently-high 403 rate from normal operation is a worse signal
          // than one that only fires when something is actually broken, so this specific case — the
          // bundle route, refused, and the policy still admits SOMEONE (lockedReason null) — answers
          // quietly: 204, no body, same as if the route didn't exist for this caller. fetchInject only
          // injects on a literal `r.status===200`, so a 204 is skipped exactly as the 403 was; nothing
          // downstream changes. Do NOT extend this to /kit/status: that route is only ever requested by
          // someone who already received the bundle and clicked the menu item, so a denial there means
          // the menu should not have appeared — genuinely actionable, and it must stay loud. Do NOT
          // extend this to a null-`can` reason with lockedReason SET either (misconfiguration — nobody
          // at all can open the console — stays a loud 403 that names the setting to fix.
          // Same header treatment as the 403 it replaces (the catch block below, via `json(..., cors)`):
          // plain `cors` — Access-Control-Allow-* when the Origin matched, Vary: Origin from
          // corsHeaders()'s baseline. Not the wider `Vary: Origin, Authorization` used on the 200
          // bundle/status responses above — those vary the RESPONSE BODY by principal (tiered Cache
          // API entries), and this 204 is never cached, so there is no per-Authorization content to
          // distinguish. A browser must still be able to make the same cross-origin accept/reject call
          // it made on the 403 this replaces, which plain `cors` already guarantees.
          if (url.pathname === '/kit/spk.js' && !lockedReason) {
            return new Response(null, { status: 204, headers: { ...cors } });
          }
          throw new HttpError(403, lockedReason ? `Not authorized: kit.status — ${lockedReason}` : 'Not authorized: kit.status');
        }
        // ⚠️ FLEET READ IS A CONSOLE GATE, NOT A BUNDLE GATE. It exists because the console DOCUMENT
        // reports settings naming other customers' domains, and every scope below Reseller is
        // domain-locked — so a `users:` grant to a domain-locked account must still be refused. A
        // capture-only caller receives none of that: their bundle carries one menu item that reads the
        // labels already rendered on the page in front of them and writes to their own browser. Running
        // the fleet gate on them would refuse the whole feature for exactly the case it is for, since a
        // masqueraded user is domain-locked by construction.
        // The OneBill page discloses the fleet's domains exactly as the console document does, so a
        // caller admitted only by `onebill.view` faces the same gate. A capture-only caller does not:
        // their bundle reads the labels already on the page in front of them.
        // Name the surface the caller actually asked for: a domain-locked account admitted by name to
        // onebill.view alone meets this refusal on the speculative bundle fetch, before any console exists for it.
        if (canConsole || canOnebill || canProvision) {
          // …and when that is the ONLY thing admitting them, the refusal is the same steady state as the
          // one above: every authenticated user fetches this bundle on every page load, so it answers
          // 204 rather than adding a permanent 403 rate. `canOnebill` is set on /kit/spk.js alone, so
          // the three /kit/onebill* routes keep the loud 403 with the page's own wording — those are
          // only ever requested by someone who clicked the menu item.
          if (!canConsole && !fleetReadAllowed(auth.principal, env)) return new Response(null, { status: 204, headers: { ...cors } });
          requireFleetRead(auth.principal, env, canConsole ? undefined : canOnebill ? 'The OneBill Integration page' : `The ${provisionLabel(env)} Integration page`);
        }
        if (url.pathname === '/kit/spk.js') {
          // Both gates above already ran (kit.status + requireFleetRead) — this is the tier-cached bundle
          // response, same shape as /kit/portal.js and /kit/self.js below. Its own tier namespace (`spk`)
          // keeps it from colliding with those caches even when the allowed-key sets happen to hash equal.
          const spkKeys = spkFeaturePolicyKeys().filter((k) => can(auth.principal!, k, policies));
          const tierKey = new Request(`https://inject.internal/${url.hostname}/spk/${tierHash(spkKeys)}/${VERSION}`);
          const hit = await caches.default.match(tierKey);
          let bundle: string;
          if (hit) {
            bundle = await hit.text();
          } else {
            bundle = buildSpkBundle(spkKeys, env);
            await caches.default.put(tierKey, new Response(bundle, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=60' } }));
          }
          return new Response(bundle, { headers: { 'content-type': 'text/javascript; charset=utf-8', ...cors, 'Cache-Control': 'private, max-age=120', Vary: 'Origin, Authorization' } });
        }
        // Validate a CANDIDATE PORTAL_MENUS the builder just assembled. It answers only "would this be
        // accepted", touching neither `env` nor any upstream — so it is `read`, not `sensitive`, and skips
        // the fresh-auth round-trip the config document needs. It exists so the builder does not carry a
        // second copy of the validation rules: the https-only scheme, the ban on a {variable} in a URL's
        // authority, the known-variable list. A browser-side copy is a copy that drifts, and the half that
        // drifts would be the one enforcing a phishing guard.
        if (url.pathname === '/kit/menus/check') {
          const candidate = url.searchParams.get('c') ?? '';
          // Bounded so a runaway value cannot turn into an expensive parse. The builder refuses to send
          // more than this too; the limit is repeated here because a route may not trust its caller.
          if (candidate.length > 8192) throw new HttpError(413, 'Candidate config too large to validate');
          // Probed against ONLY the candidate: passing the live env would let a deployment that is already
          // misconfigured report every candidate as broken, which is the opposite of useful while fixing it.
          // ONE live setting rides along, deliberately: PORTAL_HANDOFF_ORIGINS is the second key a
          // `handoff` entry needs, the editor cannot change it, and a check that omitted it would call
          // every handoff entry broken — or, worse, one that supplied a permissive stand-in would call
          // Valid a config the running deployment then refuses at startup.
          const error = menuConfigError({ PORTAL_MENUS: candidate, PORTAL_HANDOFF_ORIGINS: env.PORTAL_HANDOFF_ORIGINS });
          // WARNINGS ARE NOT ERRORS, and the distinction is the point: a config whose default can never
          // apply is accepted and deployed, because refusing it in the pre-routing gauntlet is how a
          // cosmetic menu mistake once took the whole injection down. It is told to the operator here,
          // where they are writing it, which is the only place the telling is useful.
          const warnings = error === null ? unreachableDefaults({ PORTAL_MENUS: candidate }) : [];
          return json({ ok: error === null, error, warnings }, 200, { ...cors, "Cache-Control": "no-store" });
        }
        // RESOLVE a candidate config for one audience — what the editor's preview renders from. Same
        // shape and same reasoning as the check route above, one step further on: `check` answers "would
        // this be accepted", this answers "what would it PRODUCE for this person".
        //
        // It exists so the console never re-implements precedence. `resolveTargeted` selects exactly one
        // rung per half (users → domains → scopes → app, then the most specific in-axis `*`, then the
        // whole-object `*`), and a browser-side copy of that is a copy that drifts — the same argument
        // that keeps validation server-side, except the half that drifted would be the one deciding whose
        // menu an operator is looking at. A preview that quietly disagrees with the runtime is worse than
        // no preview: it is a wrong answer delivered with a picture.
        //
        // GET, deliberately. `WRITE_PATHS` is this Worker's whole POST allowlist and everything else is
        // 405, so "non-GET means write" holds by construction; a POST that only computes would be the
        // first exception to it. The 8192-char cap is the price, shared with the check route, and a
        // config past it is already past what the editor can usefully render.
        //
        // ⚠️ MIXED SOURCES, on purpose, and this is the one place in the console where that is right.
        // `PORTAL_MENUS` comes from the CANDIDATE (the whole point). `PORTAL_APPS_HIDE` comes from the
        // LIVE env, because the editor does not edit that setting and the apps hide list is the UNION of
        // the two (`appsHideSources`). Resolving the candidate alone would draw an apps menu missing
        // entries this deployment really hides, and the operator would go looking for a bug in their own
        // config. The check route's "candidate only" rule is the opposite case and stays as it is: there,
        // the live env's own breakage must not be reported against a config being written to fix it.
        if (url.pathname === '/kit/menus/resolve') {
          const candidate = url.searchParams.get('c') ?? '';
          if (candidate.length > 8192) throw new HttpError(413, 'Candidate config too large to resolve');
          const menuEnv = { PORTAL_MENUS: candidate, PORTAL_APPS_HIDE: env.PORTAL_APPS_HIDE, PORTAL_HANDOFF_ORIGINS: env.PORTAL_HANDOFF_ORIGINS };
          // The active SET the preview resolves against — the editor's persona picker sends one `app` per
          // active integration. Multiple values are a legal question now that the axis unions across them;
          // the refusal that used to live here was the union seam, and it is gone with the join.
          //
          // The ASKED-FOR set, never the live one: authoring config for a state a domain is not in yet is
          // most of what the preview is for, and it is why a Documo rung can be written before Documo
          // ships. What the preview does not claim is that any persona's stock menu looks like this — see
          // the observe-and-cache caveat.
          const apps = url.searchParams.getAll('app').flatMap((a) => a.split(',')).map((a) => a.trim()).filter(Boolean);
          const ctx = {
            domain: (url.searchParams.get('domain') ?? '').trim(),
            app: apps,
            ...(url.searchParams.get('scope') ? { scope: url.searchParams.get('scope')!.trim() } : {}),
            ...(url.searchParams.get('user') ? { user: url.searchParams.get('user')!.trim() } : {}),
          };
          try {
            // WHICH RUNG ANSWERED, per half, reported by the code that chose it. Without this the console
            // would have to re-derive precedence to draw a provenance chip — precedence in a second place,
            // which is the whole reason this endpoint exists. Arrays for the same reason `app` is a list.
            const matched = {} as Record<string, { hide: unknown[]; add: unknown[]; rename: unknown[] }>;
            // AS WRITTEN, beside as resolved. `menuItemAt` interpolates {variable} placeholders and this
            // preview resolves with no user facts, so a plan url is not a config url — an editor matching
            // a drawn row back to its config entry by url fails on exactly the entries that use the
            // feature. Index-aligned with plan.add by construction; see MenuItemPair.
            const rawAdds = {} as Record<string, unknown[]>;
            // Same for renames: `to` and `title` carry {variable} too, so the resolved label is not the
            // configured one, and the console has to be able to show what the operator wrote.
            const rawRenames = {} as Record<string, unknown[]>;
            const plan = resolveMenus(menuEnv, ctx, matched as never, rawAdds as never, rawRenames as never);
            // The apps provenance split rides along: the editor renders a legacy-hidden entry as ticked,
            // disabled and attributed, and it cannot work that out from the effective list alone.
            return json({ ok: true, plan, matched, rawAdds, rawRenames, appsHide: appsHideSources(menuEnv, ctx) }, 200, { ...cors, 'Cache-Control': 'no-store' });
          } catch (e) {
            // A candidate that does not parse is the normal case while typing one, not a server fault —
            // same 200-with-a-verdict shape the check route uses, so the editor has one thing to read.
            return json({ ok: false, error: e instanceof Error ? e.message : 'Could not resolve this config' }, 200, { ...cors, 'Cache-Control': 'no-store' });
          }
        }
        if (needsFreshAuth(ROUTES['/kit/status'].sensitivity)) await requireFreshAuth(auth, env);
        const wantProbes = url.searchParams.get('probe') === '1';
        // Bound the button: probes reach upstream APIs, so spend the same per-IP budget the ns_t live
        // check uses rather than inventing a second limiter.
        if (wantProbes && (await liveCheckRateLimited(request, env))) throw new HttpError(429, 'Too many checks — try again in a minute');
        const probes = wantProbes
          ? await runProbes(env, { server: env.NS_SERVER, token: auth.token ?? null, domain: auth.lockedDomain ?? auth.defaultDomain ?? null })
          : null;
        const doc = buildStatus(env, { principal: auth.principal, hostname: url.hostname, probes });
        // Header order: ours go AFTER ...cors so `Vary: Origin, Authorization` wins over cors's bare
        // `Vary: Origin` — getting this backwards lets a cache serve one principal's bytes to another.
        if (url.searchParams.get('format') === 'json') {
          return new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json; charset=utf-8', ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' } });
        }
        return new Response(statusHtml(doc), { headers: { 'content-type': 'text/html; charset=utf-8', ...cors, 'Cache-Control': 'no-store', Vary: 'Origin, Authorization' } });
      } catch (err) {
        if (err instanceof HttpError) return json({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) }, err.status, cors);
        console.error(JSON.stringify({ msg: 'request failed', path: url.pathname, error: (err as Error).message }));
        return json({ error: 'Request failed' }, 500, cors);
      }
    }

    // ── Group 2: reportable by the console, still fatal for every other route ─────────────────────
    // These five are why the console exists. It is a diagnostic surface, not a licence to run broken:
    // every OTHER route still refuses on them exactly as before.
    // Fail closed + loud on a malformed injection config (portal-mode-only). A bad basename/manifest/
    // handoff is a deploy mistake; 500 with a reason beats a deep throw.
    const kitErr = kitConfigError(env);
    if (kitErr) return json({ error: 'Server misconfigured', reason: kitErr }, 500, cors);

    // Fail closed + loud on a malformed PORTAL_APP_DOWNLOADS / PORTAL_APPS_HIDE (me.appAccess config).
    const appErr = appAccessConfigError(env);
    if (appErr) return json({ error: 'Server misconfigured', reason: appErr }, 500, cors);

    // Fail closed + loud on bad RINGOTEL_* activation config (exclusion matchers, the write-domain rail).
    const menuErr = menuConfigError(env);
    if (menuErr) return json({ error: 'Server misconfigured', reason: menuErr }, 500, cors);
    const rtErr = ringotelConfigError(env);
    if (rtErr) return json({ error: 'Server misconfigured', reason: rtErr }, 500, cors);

    // Fail closed + loud ONLY on an explicit NS_EVENTS=on that cannot be satisfied, or a malformed value.
    // An unconfigured `auto` resolves to inert, NOT an error — these gates run before routing, so treating
    // it as an error would 500 every route the moment the feature ships unconfigured.
    const evErr = nsEventsConfigError(env);
    if (evErr) return json({ error: 'Server misconfigured', reason: evErr }, 500, cors);

    // The NetSapiens event receiver. Placed here deliberately: AFTER the config gates (so it never runs
    // on broken config) and BEFORE the Cloudflare Access gate (which would otherwise reject NetSapiens'
    // POST outright on an Access-protected deployment). Absent entirely when not armed.
    if (url.pathname.startsWith(NS_EVENTS_PREFIX)) {
      const evCfg = parseNsEventsConfig(env);
      if (!evCfg.armed) return json({ error: 'Not found' }, 404, cors);
      return handleNsEvent(request, env, evCfg, ctx, cors);
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/app')) {
      // This is the backend half of an injected add-on: there is no UI here, and there never was one for
      // a portal deployment. Still 404 — but say why, because someone who just deployed this and opened
      // the URL deserves better than a bare error. Discloses nothing: no config, no names, no data.
      // Deliberately NOT productName(env): BRAND_NAME is a secret, and this page is unauthenticated.
      return new Response(portalModeHtml(), { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', ...cors } });
    }
    if (request.method !== 'GET' && !(request.method === 'POST' && WRITE_PATHS.has(url.pathname)))
      return json({ error: 'Method not allowed' }, 405, cors);

    try {
      // ── Worker-served injection (portal-mode-only; dia/local never expose these) ──────────────────
      // Public neutral PRIMARY at /<basename>.js — no auth, cache-in-front OK. Carries nothing sensitive.
      if (url.pathname === `/${primaryBasename(env)}.js`) {
        return new Response(primaryJs(env), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...cors } });
      }

      // Manifest SECONDARY at /kit/asset/<name>.js — served from the private ASSETS binding, gated
      // per-entry (public / auth / admin / superadmin / any key). Pre-resolveAuth: `public` needs no token,
      // and `auth` admits any valid ns_t (not just portal.access), so it can't use resolveAuth.
      if (url.pathname.startsWith('/kit/asset/')) {
        const name = url.pathname.slice('/kit/asset/'.length).replace(/\.js$/i, '');
        const entry = parseManifest(env).find((e) => e.name === name && isR2Entry(e));
        if (!entry) return json({ error: 'Not found' }, 404, cors); // unknown, or a url: entry (loaded direct)
        // Gate BEFORE touching the binding, so an unauthenticated caller learns nothing about config.
        if (secondaryNeedsAuth(entry.auth)) {
          const authed = await resolvePrincipal(request, env);
          if (!authed) throw new HttpError(401, 'This asset requires Authorization: Bearer <ns_t>');
          if (!kitGateAllows(entry.auth, authed.principal, parseSuperadmins(env))) throw new HttpError(403, `Not authorized: ${entry.name}`);
        }
        // kitConfigError already 500s (uniformly, pre-auth) if an r2: entry exists with no ASSETS binding,
        // so reaching here guarantees it's bound.
        const obj = await env.ASSETS!.get(r2Key(entry));
        if (!obj) return json({ error: 'Not found' }, 404, cors);
        // Spread cache AFTER cors: corsHeaders always sets `Vary: Origin`, so a gated entry must win with
        // `Vary: Origin, Authorization` (drop Origin and a shared cache could serve one origin's bytes to
        // another). The public case keeps cors's `Vary: Origin`.
        const cache: Record<string, string> = secondaryNeedsAuth(entry.auth)
          ? { 'Cache-Control': 'private, max-age=120', Vary: 'Origin, Authorization' }
          : { 'Cache-Control': 'public, max-age=300' };
        return new Response(await obj.text(), { headers: { 'content-type': 'text/javascript; charset=utf-8', ...cors, ...cache } });
      }

      const auth = await resolveAuth(request, env, policies);
      const client = new NsClient({ server: env.NS_SERVER, token: auth.token });

      // A self principal (portal.self but not portal.access) may reach ONLY the self surface, and ONLY in
      // portal-backend mode — so dia/standalone gains no delegated self surface. Every admin route keeps
      // its own gate, but /domains and /entities lean on resolveAuth's admin gate, so fence here.
      // `/kit/status` and `/kit/spk.js` are deliberately NOT listed here. Neither reaches this fence at
      // all — both are handled in their own branch earlier in fetch(), ahead of Group 2 — but even setting
      // that aside, a self principal is domain-locked by construction and can never satisfy
      // requireFleetRead (reseller scope or a listed superadmin), so listing them here would buy nothing
      // but a false sense that this is where they're gated. Do not "fix" this omission by adding them.
      if (auth.self) {
        const sp = url.pathname;
        const selfOk = (sp === '/me/status' || sp === '/me/devices' || sp === '/me/resetPassword' || sp === '/me/app-access' || sp === '/kit/self.js');
        if (!selfOk) throw new HttpError(403, 'Not authorized for the svc portal');
      }

      // Gated per-tier BUNDLE. Portal-mode-only (like the primary/asset routes) so dia/local stay
      // byte-identical — otherwise an Access-gated dia caller with a reseller ns_t would get the bundle
      // (incl. the label) instead of a 404. resolveAuth already gated portal.access; also require a
      // delegated principal (service mode has none ⇒ 403, fail closed). Per-tier bytes only.
      if (url.pathname === '/kit/portal.js') {
        if (!auth.principal) throw new HttpError(403, 'The gated bundle requires a delegated ns_t');
        const allowedKeys = featurePolicyKeys().filter((k) => can(auth.principal!, k, policies));
        // Server tier-cache: key includes a host discriminator (caches.default is zone-shared across
        // dia/portal/dev on example.com) + VERSION, so tiers never collide and a RELEASE busts it.
        // ⚠ A deploy that does NOT bump VERSION — a config-only change such as editing PORTAL_MENUS in
        // wrangler.jsonc — leaves this key identical, so the OLD bundle is served until the entry's own
        // `max-age=60` expires, then up to `private, max-age=120` more in the browser. ~3 minutes worst
        // case, self-healing, no purge needed; just don't read a stale menu right after a config deploy
        // as the config having failed to land. (Observed 2026-08-14 on the prod SNAPAnalytics rename.)
        const tierKey = new Request(`https://inject.internal/${url.hostname}/portal/${tierHash(allowedKeys)}/${VERSION}`);
        const hit = await caches.default.match(tierKey);
        let bundle: string;
        if (hit) {
          bundle = await hit.text();
        } else {
          bundle = buildKitBundle(allowedKeys, env);
          await caches.default.put(tierKey, new Response(bundle, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=60' } }));
        }
        // cors last would clobber Vary with `Origin`; set our headers AFTER cors so `Vary: Origin,
        // Authorization` wins (per-token bytes must not be shared across origins by a cache).
        return new Response(bundle, { headers: { 'content-type': 'text/javascript; charset=utf-8', ...cors, 'Cache-Control': 'private, max-age=120', Vary: 'Origin, Authorization' } });
      }

      // The minimal SELF bundle: own-account features. Portal-mode-only (like the admin bundle). Any
      // principal that passes portal.self gets it (admins too, for their own home widget); per-tier bytes.
      if (url.pathname === '/kit/self.js') {
        if (!auth.principal) throw new HttpError(403, 'The self bundle requires a delegated ns_t');
        if (!can(auth.principal, 'portal.self', policies)) throw new HttpError(403, 'Not authorized: portal.self');
        const selfKeys = selfFeaturePolicyKeys().filter((k) => can(auth.principal!, k, policies));
        const tierKey = new Request(`https://inject.internal/${url.hostname}/self/${tierHash(selfKeys)}/${VERSION}`);
        const hit = await caches.default.match(tierKey);
        let bundle: string;
        if (hit) {
          bundle = await hit.text();
        } else {
          bundle = buildSelfBundle(selfKeys, env);
          await caches.default.put(tierKey, new Response(bundle, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=60' } }));
        }
        return new Response(bundle, { headers: { 'content-type': 'text/javascript; charset=utf-8', ...cors, 'Cache-Control': 'private, max-age=120', Vary: 'Origin, Authorization' } });
      }

      if (url.pathname === '/domains') {
        const allow = domainAllowlist(env);
        const block = domainBlocklist(env);
        let doms = auth.lockedDomain ? [{ domain: auth.lockedDomain }] : await listDomains(client);
        if (allow) doms = doms.filter((d) => allow.has(normDomain(d.domain)));
        if (block.size) doms = doms.filter((d) => !block.has(normDomain(d.domain)));
        return json(doms, 200, cors);
      }

      if (url.pathname === '/entities') {
        const domain = requireDomain(auth, url, env);
        await maybeElevate(auth, domain, env);
        const shallow = await fetchDomainSnapshot(client, domain, { shallow: true, includeDidDestRules: true });
        return json(listEntities(shallow), 200, cors);
      }

      if (url.pathname === '/flow') {
        const domain = requireDomain(auth, url, env);
        await maybeElevate(auth, domain, env);
        if (auth.principal && !can(auth.principal, 'callflow.view', policies)) throw new HttpError(403, 'Not authorized: callflow.view');
        const kind = (url.searchParams.get('kind') ?? '').toLowerCase();
        const ref = url.searchParams.get('ref') ?? '';
        if (!ENTITY_KINDS.has(kind) || !ref) return json({ error: 'Provide ?kind=did|user|queue|attendant&ref=<id>' }, 400, cors);

        const snapshot = await fetchDomainSnapshot(client, domain, { includeDialrules: true });
        const graph = resolveFlow(snapshot, { kind, ref } as EntityRef);

        // Optional Ringotel enrichment — fully gated. When RINGOTEL_API_KEY is unset this is a no-op
        // and the graph is byte-identical to the NS-only baseline. Best-effort & isolated: it never
        // changes this handler's status (enrichFlowGraph swallows its own errors).
        if (url.searchParams.get('enrich') !== '0') {
          const refresh = refreshRequested(url, auth, env, policies);
          if (nsDeviceDetailsEnabled(env)) await enrichDeviceDetails(graph, client, caches.default, env, domain, { refresh });
          if (ringotelEnabled(env)) await enrichFlowGraph(graph, domain, env, caches.default, { refresh });
        }

        const format = url.searchParams.get('format') ?? 'json';
        if (format === 'html') return new Response(renderGalleryHtml(domain, [graph], { subtitle: graph.entity.label, theme: 'light', accent: brandAccent(env) }), { headers: { 'content-type': 'text/html; charset=utf-8', ...cors } });
        if (format === 'mermaid') return new Response(toMermaid(graph), { headers: { 'content-type': 'text/plain; charset=utf-8', ...cors } });
        // JSON carries the rendered mermaid so the SPA can render + export client-side.
        return json({ ...graph, __mermaid: toMermaid(graph) }, 200, cors);
      }

      if (url.pathname === '/rapp/org') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const domain = requireDomain(auth, url, env);
        await maybeElevate(auth, domain, env);
        requireFeature(auth, 'ringotel.orgStatus', env, policies);
        // Bound Ringotel data by NetSapiens scope in EVERY mode. These routes resolve from the
        // fleet-wide RINGOTEL_API_KEY keyed only by a domain string, so without this a caller could name
        // any domain in the Ringotel fleet -- including one their NS token cannot read. Skipped only for
        // a principal's own domain, which they can read by definition.
        if (!auth.principal || domain !== normDomain(auth.principal.domain)) await assertDomainReadable(client, domain);
        const refresh = refreshRequested(url, auth, env, policies);
        // Same door as `/rapp/users`. This route shows an org fact rather than the directory, so the
        // reconcile it kicks is not what the caller is about to read — but the trigger is the operator
        // asking for convergence on a domain, not a request to re-render one panel, and leaving the one
        // per-domain refresh route out would make which routes converge an accident of what each happens
        // to display. The lock in `reconcileDomainDirectory` absorbs the overlap with a Users-page
        // refresh on the same domain.
        const orgArmed = armedForRefresh([domain], refresh, resolveRingotelConfig(env));
        if (orgArmed.length) await requireFreshAuth(auth, env);
        // hPIE is a per-user sign-in detail: it only means anything once a user has been resolved to the
        // password path, which this org-level route never does. /me/app-access emits it exactly there.
        // Strip it here so "emitted only where it is actionable" holds on BOTH routes rather than one --
        // the projection stays a dumb org fact, and the decision about what to disclose stays at the edge.
        const { hPIE: _hPIE, ...orgBody } = await orgStatusForDomain(domain, env, caches.default, { refresh });
        kickReconcileOnRefresh(ctx, env, orgArmed);
        // Whether the org's SSO binding is OURS is graded HERE, by the same helper /me/app-access uses:
        // `ssoService` is "<id>/<name>" and only the configured RINGOTEL_SSO_SERVICE says which name is
        // ours, so a client comparing the raw string would be guessing at config it cannot see (and would
        // claim SSO on a third-party IdP). orgStatusForDomain stays env-free, so the grade lands in the
        // route rather than the projection. Absent when there is no org: nothing to grade.
        return json(orgBody.active ? { ...orgBody, sso: ssoEnabled(orgBody.ssoService, env) } : orgBody, 200, cors);
      }

      if (url.pathname === '/rapp/users') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const domain = requireDomain(auth, url, env);
        await maybeElevate(auth, domain, env);
        requireFeature(auth, 'ringotel.userStatus', env, policies);
        // Bound Ringotel data by NetSapiens scope in EVERY mode. These routes resolve from the
        // fleet-wide RINGOTEL_API_KEY keyed only by a domain string, so without this a caller could name
        // any domain in the Ringotel fleet -- including one their NS token cannot read. Skipped only for
        // a principal's own domain, which they can read by definition.
        if (!auth.principal || domain !== normDomain(auth.principal.domain)) await assertDomainReadable(client, domain);
        const refresh = refreshRequested(url, auth, env, policies);
        const usersArmed = armedForRefresh([domain], refresh, resolveRingotelConfig(env));
        if (usersArmed.length) await requireFreshAuth(auth, env);
        const usersRes = await usersStatusForDomain(domain, env, caches.default, { refresh });
        // AFTER the read, deliberately — see `kickReconcileOnRefresh`. A forced refresh re-populates the
        // org's user cache for ten minutes, and the reconcile ends by invalidating it; kicked first, the
        // foreground read can pin a list it fetched before the creates landed.
        kickReconcileOnRefresh(ctx, env, usersArmed);
        if (usersRes.users) {
          for (const [ext, u] of Object.entries(usersRes.users)) usersRes.users[ext] = withConnectionView(u);
        }
        return json(usersRes, 200, cors);
      }

      if (url.pathname === '/rapp/orgs') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        requireFeature(auth, 'ringotel.orgList', env, policies);
        // Scope = the caller's own NS-visible domains (never a client-supplied list). Same block/allow
        // filters as /domains, then resolve enablement in-memory against the cached fleet directory.
        const allow = domainAllowlist(env);
        const block = domainBlocklist(env);
        let doms = (auth.lockedDomain ? [{ domain: auth.lockedDomain }] : await listDomains(client)).map((d) => normDomain(d.domain));
        if (allow) doms = doms.filter((d) => allow.has(d));
        if (block.size) doms = doms.filter((d) => !block.has(d));
        const refresh = refreshRequested(url, auth, env, policies);
        // Bounded by what the CALLER can see: `doms` is their own NS-visible list after the same
        // allow/block filters `/domains` applies, never anything they supplied. Each domain is then gated
        // independently by `prepopArmed`, so a refresh across a mixed fleet touches only the armed part.
        const orgsArmed = armedForRefresh(doms, refresh, resolveRingotelConfig(env));
        if (orgsArmed.length) await requireFreshAuth(auth, env);
        const orgsBody = await orgsStatusForDomains(doms, env, caches.default, { refresh });
        kickReconcileOnRefresh(ctx, env, orgsArmed);
        return json(orgsBody, 200, cors);
      }

      // ── Ringotel activation (the profile-page feature) ────────────────────────────────
      // Single-user status indicator (read). Gated by ringotel.profileStatus; NS-scope-bound like the
      // other Ringotel reads.
      if (url.pathname === '/rapp/user') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const domain = requireDomain(auth, url, env);
        await maybeElevate(auth, domain, env);
        requireFeature(auth, 'ringotel.profileStatus', env, policies);
        if (!auth.principal || domain !== normDomain(auth.principal.domain)) await assertDomainReadable(client, domain);
        const ext = str(url.searchParams.get('ext'));
        // TWO INDEPENDENT KNOBS, and they used to be one:
        //   ?fresh=1 — read the Ringotel user list LIVE instead of from the ~10-minute cache.
        //   ?poll=1  — this is the client's cheap repeat poll: skip the NS-side extras (eligibility, the
        //              app-access projection), which it already has from the initial load and discards.
        // They were a single `fresh` flag, which quietly made "give me current data" and "give me less
        // data" the same request. That was fine while only the post-write poll asked for fresh data — but
        // the profile page now asks for it ON LOAD (a change made anywhere else, including by the SSO
        // worker, is otherwise invisible until the cache expires), and on load the extras are exactly what
        // renders the Force button and the sign-in panel. Splitting them is what makes that safe.
        // An older cached client that sends only `fresh=1` therefore gets the extras computed rather than
        // silently dropped — it pays for a read it doesn't use, which is the right way round to be wrong.
        // ACCEPTED, deliberately (2026-07-27): unlike `?refresh=`, `fresh=1` is not policy-gated beyond
        // ringotel.profileStatus and is not coalesced by any lock, so it costs one org `getUsers` per
        // request — and since the profile page now sends it on load, that is a steady-state cost rather
        // than only a post-write one. A scripted caller holding that feature could drive it at request
        // rate against the fleet-wide Ringotel key. A 2-5s micro-TTL would cap it and would still be
        // correct (the write path invalidates the org-users key, so a post-write read still misses), but
        // it would put a floor under the post-write poll's ~1s cadence and make a just-saved change take
        // visibly longer to appear. Degrading the feature to bound a semi-trusted, domain-locked role was
        // judged the worse trade. Revisit if Ringotel ever rate-limits us.
        const wantFresh = str(url.searchParams.get('fresh')) === '1';
        const isPoll = str(url.searchParams.get('poll')) === '1';
        let active: boolean, status: unknown, age: number | undefined;
        if (wantFresh) {
          const all = await usersStatusForDomainFresh(domain, env, caches.default);
          active = !!all.active;
          const raw = all.active && ext && all.users ? (all.users[ext] ?? null) : null;
          status = raw ? withConnectionView(raw) : null;
          age = all.age;
        } else {
          const s = await computeUserStatus(domain, ext, env, caches.default);
          active = s.present; // preserve `/rapp/user` semantics: `active` means "org present"
          status = s.status;
          age = s.age;
        }
        // Eligibility (so the client shows a plain checkbox for a normal user, and a Force button ONLY for
        // a soft-excluded one). Best-effort: a read failure ⇒ null, and the client falls back gracefully.
        // Shared with /me/app-access via evaluateEligibilityForExt — ONE implementation of the NS-user +
        // devices read → evaluateEligibility call, so the two routes can't drift.
        let eligibility: { activatable: boolean; tier: string; reasons: string[] } | null = null;
        // Reuse the NS-user record the eligibility read already fetched as the projection's record below,
        // so a non-poll /rapp/user reads the user once, not once here + once for the projection.
        let sharedNsUser: Record<string, unknown> | null = null;
        if (ext && !isPoll) {
          const isReseller = auth.principal ? isResellerScope(auth.principal.scope) : false;
          const elig = await evaluateEligibilityForExt(client, domain, ext, env, isReseller);
          if (elig) {
            sharedNsUser = elig.nsUser;
            eligibility = { activatable: elig.activatable, tier: elig.tier, reasons: elig.reasons };

            // The one health flag that needs an upstream read. Free here: the device list was fetched
            // for the eligibility count above (reused from the shared helper, not re-fetched). Only
            // meaningful for an ACTIVATED app user — a user with no app is supposed to have no
            // `<ext><suffix>` device. `null` marks a FAILED read, which must stay distinguishable from a
            // genuinely empty device list — otherwise a transient NS error would be reported as missing
            // hardware below.
            const devs = elig.devs;
            const devList = Array.isArray(devs) ? devs : [];
            const st = status as { activated?: boolean; health?: { flags: HealthFlag[]; severity: string } } | null;
            if (devs !== null && st?.activated && st.health) {
              const want = ext + resolveRingotelConfig(env).suffix;
              if (!devList.some((d) => String((d as Record<string, unknown>)?.device ?? '') === want)) {
                st.health.flags = [...st.health.flags, 'no-ns-device'];
                st.health.severity = worstSeverity(st.health.flags);
              }
            }
          }
        }
        // Admin third-party app-access projection — the SAME helper /me/app-access uses, so the operator
        // sees exactly the user's sign-in message. Gated on ringotel.profileAppAccess (default
        // office_manager), so the extra NS-user read + larger payload are only paid on the profile page
        // where the feature is on. Delegated (portal) principals only — service tokens (dia) have no
        // "user-visible message" concept.
        // Not on the ?poll=1 repeat: like `eligibility` above, the projection is skipped on the poll
        // (pollUntil discards it and reconstructs r without appAccess), so the poll stays cheap — the
        // profile page pays it once, on the initial read.
        let appAccess: Awaited<ReturnType<typeof computeAppAccessProjection>> | undefined;
        if (ext && !isPoll && auth.principal && can(auth.principal, 'ringotel.profileAppAccess', policies)) {
          // sharedNsUser is the record the eligibility read fetched (null iff that read failed ⇒ the
          // projection fails closed to `unavailable` on SSO, the correct degradation).
          appAccess = await computeAppAccessProjection(client, ext, domain, sharedNsUser, env, isResellerScope(auth.principal.scope), caches.default);
        }
        // Whether NS holds an email for this user, from the record the eligibility read already fetched.
        // Omitted when unknown (poll, failed read, or a narrowed record with no email field at all), so the
        // client blocks Activate/Reset only on a definite "no address" — the same three-state rule as
        // emailForWrite. The profile page used to scrape this from its own inputs; NS 45 moved them to
        // the Security tab.
        const hasEmail = sharedNsUser && hasEmailField(sharedNsUser) ? !!nsUserToElig(sharedNsUser, ext, 0).email : undefined;
        return json({ active: !!active, ext, status, eligibility, ...(typeof hasEmail === 'boolean' ? { hasEmail } : {}), ...(typeof age === 'number' ? { age } : {}), ...(appAccess ? { appAccess } : {}) }, 200, cors);
      }

      // ── Self-service (own-account) routes ────────────────────────────────────────────
      // Own app status for the home widget. Identity comes from the NS `~` self-wildcard (authoritative,
      // token-scoped) — never client input. Shares the Ringotel org-users cache with /rapp/user.
      if (url.pathname === '/me/status') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        if (!auth.principal) throw new HttpError(403, 'The self status route requires a delegated ns_t');
        if (!can(auth.principal, 'portal.self', policies)) throw new HttpError(403, 'Not authorized: portal.self');
        requireFeature(auth, 'me.appStatus', env, policies);
        const { ext, domain } = await resolveSelfNsUser(client, auth.principal);
        const s = await computeUserStatus(domain, ext, env, caches.default);
        return json({ active: s.active, present: s.present }, 200, cors);
      }

      // Own app-access sign-in details (mode + username + downloads + hide list) for the "how do I sign
      // in" panel. Identity from the NS `~` self-wildcard ONLY — never a request parameter, so no
      // cross-user read is expressible (see src/appAccess.ts for the pure decision matrix).
      if (url.pathname === '/me/app-access') {
        if (!auth.principal) throw new HttpError(403, 'The self app-access route requires a delegated ns_t');
        if (!can(auth.principal, 'portal.self', policies)) throw new HttpError(403, 'Not authorized: portal.self');
        // This route now carries TWO independent surfaces: the sign-in details (me.appAccess) and portal
        // menu customization (me.menuConfig). They ride one request because both need the same org read —
        // but each is gated on its own key, so an operator can run stock-menu curation without the sign-in
        // panel, or the reverse. Neither permitted ⇒ the route is not theirs to call.
        const wantAccess = can(auth.principal, 'me.appAccess', policies);
        const wantMenus = can(auth.principal, 'me.menuConfig', policies);
        if (!wantAccess && !wantMenus) throw new HttpError(403, 'Not authorized: me.appAccess or me.menuConfig');

        // Menu customization does NOT depend on the app integration — static add/hide is useful to a
        // deployment that runs no app at all, and gating it behind RINGOTEL_API_KEY made it silently do
        // nothing there. With no integration configured the app state is simply 'none'; the sign-in
        // surface still requires the integration, as before.
        if (!ringotelEnabled(env)) {
          if (!wantMenus) return json({ error: 'Not found' }, 404, cors);
          // Pass the same vars as the integrated path: without them {ext}/{name} would silently resolve
          // empty on exactly the deployments this branch exists to serve.
          const { ext: e0, domain: d0, record: r0 } = await resolveSelfNsUser(client, auth.principal);
          return json({ menus: resolveMenus(env, { domain: d0, app: activeApps(env, d0, false), scope: auth.principal.scope, user: auth.principal.id, vars: menuVars(r0, e0, d0) }) }, 200, cors);
        }

        // Identity from `~` ONLY (resolveSelfNsUser). The org/status/eligibility/decision logic — incl.
        // the fail-closed guards and the SSO email-not-required rule — lives in computeAppAccessProjection,
        // shared verbatim with the admin /rapp/user view so the two can never drift.
        const { ext, domain, record } = await resolveSelfNsUser(client, auth.principal);
        const proj = await computeAppAccessProjection(client, ext, domain, record, env, isResellerScope(auth.principal.scope), caches.default);

        // Menu plan for THIS user's domain. `present` is the app-org signal the projection already
        // resolved, so the app state costs no extra read. Only this user's outcome is returned — the
        // fleet's config never reaches a client.
        let menus: Record<string, MenuPlan> | undefined;
        if (wantMenus) {
          // `principal.scope` is the EFFECTIVE scope — the masked user's while masquerading — so an
          // operator viewing a masked session sees the menu that user sees, which is the point of masking.
          // The ACTIVE SET, not one app: two integrations can be live on one domain, and the axis unions
          // across them. `proj.present` is the Ringotel half; `activeApps` owns the rest.
          menus = resolveMenus(env, { domain, app: activeApps(env, domain, proj.present), scope: auth.principal.scope, user: auth.principal.id, vars: menuVars(record, ext, domain) });
        }

        // The sign-in fields (mode/username/appDomain/downloads) belong to me.appAccess — a menus-only
        // caller must not receive them. `hide` and `label` stay: `hide` for back-compat with clients that
        // read it directly, `label` because it is already in the bundle's own config.
        const body = wantAccess ? proj : { hide: proj.hide, label: proj.label };
        return json({ ...body, ...(menus ? { menus } : {}) }, 200, cors);
      }

      // Own devices (read). Built but default off (me.devices). NS `~` self-wildcard — no ext derivation,
      // no ringotelEnabled gate (a pure NS device read).
      if (url.pathname === '/me/devices') {
        if (!auth.principal) throw new HttpError(403, 'The self devices route requires a delegated ns_t');
        if (!can(auth.principal, 'portal.self', policies)) throw new HttpError(403, 'Not authorized: portal.self');
        requireFeature(auth, 'me.devices', env, policies);
        const devs = await client.get('/domains/~/users/~/devices').catch(() => []);
        return json({ devices: Array.isArray(devs) ? devs : [] }, 200, cors);
      }

      // Reset OWN app password (write). Built but default off (me.resetPassword). Identity from the `~`
      // wildcard; write-rail fenced (RINGOTEL_WRITE_DOMAINS). No assertDomainReadable — own domain by
      // construction, and a low-priv token may be refused NS GET /domains/{d}.
      if (url.pathname === '/me/resetPassword' && request.method === 'POST') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        if (!auth.principal) throw new HttpError(403, 'The self reset route requires a delegated ns_t');
        if (!can(auth.principal, 'portal.self', policies)) throw new HttpError(403, 'Not authorized: portal.self');
        requireWriteFeature(auth, 'me.resetPassword', policies);
        const { ext, domain, record } = await resolveSelfNsUser(client, auth.principal);
        const rtConfig = resolveRingotelConfig(env);
        assertDomainWritable(domain, rtConfig.writeDomains);
        if (needsFreshAuth(ROUTES['/me/resetPassword'].sensitivity)) await requireFreshAuth(auth, env);
        const res = await resolveForWrite(env, caches.default, domain);
        const target = resolveWriteConnection(res, ext, { mayCreate: false });
        const users = res.users ?? [];
        const email = emailForWrite(record, ext, auth.principal);
        const result = await resetPassword({ nsWrite: new NsWriteClient({ server: env.NS_SERVER, token: auth.token }), rtWrite: makeWriteClient(env), users, orgid: target.orgid, branchid: target.branchid, domain, ext, suffix: rtConfig.suffix, email });
        await invalidateOrgUsers(caches.default, scopeOf(env), target.orgid);
        return json({ ok: true, ...result }, 200, cors);
      }

      // Activate / deactivate (write). Chain: feature (fail-closed) → domain → WRITABLE rail → READABLE
      // scope → forceFresh → (activate only) eligibility → write → cache invalidate.
        if (url.pathname === '/rapp/prepop/preview') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const domain = requireDomain(auth, url, env);
        await maybeElevate(auth, domain, env);
        requireFeature(auth, 'ringotel.prepop', env, policies);
        // Same scope bound as every other Ringotel route: these resolve from the fleet-wide Ringotel key
        // by domain string alone, so a caller must not be able to name a domain their NS token can't read.
        if (!auth.principal || domain !== normDomain(auth.principal.domain)) await assertDomainReadable(client, domain);
        const { plan } = await buildPrepopPlan(client, env, caches.default, domain);
        return json({ domain, ...plan }, 200, cors);
      }

      if (url.pathname === '/rapp/prepop/apply' && request.method === 'POST') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const body = (await request.json().catch(() => null)) as { domain?: string } | null;
        requireWriteFeature(auth, 'ringotel.prepop', policies);
        const domain = requireDomainValue(auth, str(body?.domain), env);
        const rtConfig = resolveRingotelConfig(env);
        assertDomainWritable(domain, rtConfig.writeDomains);
        await assertDomainReadable(client, domain);
        if (needsFreshAuth(ROUTES['/rapp/prepop/apply'].sensitivity)) await requireFreshAuth(auth, env);
        // Re-plan rather than accept a client-supplied list: the caller names the DOMAIN to reconcile,
        // never the individual users to create.
        const { plan, result } = await reconcileDomainDirectory(env, caches.default, client, domain);
        // `reason` when the plan aborted: without it an abort is indistinguishable from a domain that
        // genuinely had nothing to do, and `locked` — "another run is already converging this, look
        // again in a moment" — reads as "the reconcile found nothing", which is the opposite advice.
        return json({ domain, planned: plan.create.length, status: plan.status, ...(plan.reason ? { reason: plan.reason } : {}), ...result }, 200, cors);
      }

    if (url.pathname === '/rapp/activate' && request.method === 'POST') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const body = (await request.json().catch(() => null)) as { domain?: string; ext?: string; activate?: boolean; force?: boolean } | null;
        const ext = str(body?.ext);
        if (!ext) return json({ error: 'Provide { ext }' }, 400, cors);
        const wantActive = body?.activate !== false; // default: activate
        requireWriteFeature(auth, 'ringotel.activate', policies);
        const domain = requireDomainValue(auth, str(body?.domain), env);
        const rtConfig = resolveRingotelConfig(env);
        assertDomainWritable(domain, rtConfig.writeDomains);
        await assertDomainReadable(client, domain);
        if (needsFreshAuth(ROUTES['/rapp/activate'].sensitivity)) await requireFreshAuth(auth, env);

        const res = await resolveForWrite(env, caches.default, domain);
        // mayCreate stays TRUE for deactivate too, deliberately. Threading `wantActive` through here also
        // makes the single-connection path require an existing record, turning today's 200/no-op deactivate
        // of a never-activated extension into a 404. That may well be the better behaviour — it currently
        // still reaches for an NS device delete with no app record — but it is a live behaviour change on
        // every existing domain and needs the owner's sign-off, not a refactor's side effect.
        const target = resolveWriteConnection(res, ext, { mayCreate: true });
        const users = res.users ?? [];
        const nsWrite = new NsWriteClient({ server: env.NS_SERVER, token: auth.token });
        const rtWrite = makeWriteClient(env);
        const common = { nsWrite, rtWrite, users, orgid: target.orgid, branchid: target.branchid, domain, ext, suffix: rtConfig.suffix };

        let result;
        if (wantActive) {
          const nsUser = (await client.get(`/domains/${encPath(domain)}/users/${encPath(ext)}`).catch(() => null)) as Record<string, unknown> | null;
          if (!nsUser) return json({ error: 'User not found' }, 404, cors);
          const devices = await nsWrite.getDevices(domain, ext);
          const eu = nsUserToElig(nsUser, ext, devices.length);
          // `force` is a reseller RUNTIME override (bypasses soft, never hard); honored only for a reseller.
          const elig = evaluateEligibility(eu, { domain, isReseller: isResellerScope(auth.principal!.scope), force: body?.force === true }, rtConfig);
          if (!elig.activatable) return json({ error: 'Not eligible for activation', tier: elig.tier, reasons: elig.reasons }, 403, cors);
          result = await activate({
            ...common,
            name: nsDisplayName(nsUser) || ext,
            email: emailForWrite(nsUser, ext, auth.principal),
            rotateExistingDevice: rotateSipOnActivate(env),
          });
        } else {
          // Best-effort identity sync on deactivate too: the RT user stays as a visible directory entry.
          // If the NS user is gone (a common reason to deactivate) the fetch is null → deactivate skips
          // the sync and just turns the user off.
          const nsUser = (await client.get(`/domains/${encPath(domain)}/users/${encPath(ext)}`).catch(() => null)) as Record<string, unknown> | null;
          const name = nsUser ? nsDisplayName(nsUser) || undefined : undefined;
          const email = emailForWrite(nsUser, ext, auth.principal);
          result = await deactivate({ ...common, name, email });
        }
        await invalidateOrgUsers(caches.default, scopeOf(env), target.orgid);
        return json({ ok: true, ...result }, 200, cors);
      }

      // Reset the app password (write). Requires an existing app user for the extension.
      if (url.pathname === '/rapp/resetPassword' && request.method === 'POST') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const body = (await request.json().catch(() => null)) as { domain?: string; ext?: string } | null;
        const ext = str(body?.ext);
        if (!ext) return json({ error: 'Provide { ext }' }, 400, cors);
        requireWriteFeature(auth, 'ringotel.resetPassword', policies);
        const domain = requireDomainValue(auth, str(body?.domain), env);
        const rtConfig = resolveRingotelConfig(env);
        assertDomainWritable(domain, rtConfig.writeDomains);
        await assertDomainReadable(client, domain);
        if (needsFreshAuth(ROUTES['/rapp/resetPassword'].sensitivity)) await requireFreshAuth(auth, env);

        const res = await resolveForWrite(env, caches.default, domain);
        const target = resolveWriteConnection(res, ext, { mayCreate: false });
        const users = res.users ?? [];
        const nsUser = (await client.get(`/domains/${encPath(domain)}/users/${encPath(ext)}`).catch(() => null)) as Record<string, unknown> | null;
        const email = emailForWrite(nsUser, ext, auth.principal);
        const result = await resetPassword({ nsWrite: new NsWriteClient({ server: env.NS_SERVER, token: auth.token }), rtWrite: makeWriteClient(env), users, orgid: target.orgid, branchid: target.branchid, domain, ext, suffix: rtConfig.suffix, email });
        await invalidateOrgUsers(caches.default, scopeOf(env), target.orgid);
        return json({ ok: true, ...result }, 200, cors);
      }

      // Repair an ACTIVATED user's app (reseller by default): recreate the <ext><suffix> device, fix the
      // existing record in place, and recreate the record only if a read-back shows the fix did not take.
      // The uncheck/recheck workaround without its deactivate step. See ringotelActivation.ts `repair`.
      if (url.pathname === '/rapp/repair' && request.method === 'POST') {
        if (!ringotelEnabled(env)) return json({ error: 'Not found' }, 404, cors);
        const body = (await request.json().catch(() => null)) as { domain?: string; ext?: string } | null;
        const ext = str(body?.ext);
        if (!ext) return json({ error: 'Provide { ext }' }, 400, cors);
        requireWriteFeature(auth, 'ringotel.repair', policies);
        const domain = requireDomainValue(auth, str(body?.domain), env);
        const rtConfig = resolveRingotelConfig(env);
        assertDomainWritable(domain, rtConfig.writeDomains);
        await assertDomainReadable(client, domain);
        if (needsFreshAuth(ROUTES['/rapp/repair'].sensitivity)) await requireFreshAuth(auth, env);

        const res = await resolveForWrite(env, caches.default, domain);
        const target = resolveWriteConnection(res, ext, { mayCreate: false });
        const nsUser = (await client.get(`/domains/${encPath(domain)}/users/${encPath(ext)}`).catch(() => null)) as Record<string, unknown> | null;
        if (!nsUser) return json({ error: 'User not found' }, 404, cors);
        const nsWrite = new NsWriteClient({ server: env.NS_SERVER, token: auth.token });
        const devices = await nsWrite.getDevices(domain, ext);
        // Derived from the caller, never assumed: the feature key can be widened by config, and `force`
        // (the soft-exclusion bypass) is a reseller privilege whoever else is let through.
        const isReseller = isResellerScope(auth.principal!.scope);
        const elig = evaluateEligibility(nsUserToElig(nsUser, ext, devices.length), { domain, isReseller, force: true }, rtConfig);
        if (!elig.activatable) return json({ error: 'Not eligible for activation', tier: elig.tier, reasons: elig.reasons }, 403, cors);
        const ssoMode = (await computeAppAccessProjection(client, ext, domain, nsUser, env, isReseller, caches.default)).mode === 'sso';
        // Invalidate in `finally`: a repair that fails past its first write has still changed the org's
        // records, and the cached list is the pre-write one this request just stored.
        let result;
        try {
          result = await repair({
            nsWrite,
            rtWrite: makeWriteClient(env),
            users: res.users ?? [],
            orgid: target.orgid,
            branchid: target.branchid,
            domain,
            ext,
            suffix: rtConfig.suffix,
            name: nsDisplayName(nsUser) || ext,
            email: emailForWrite(nsUser, ext, auth.principal),
            reread: async () => (await resolveForWrite(env, caches.default, domain)).users ?? [],
            ssoMode,
          });
        } catch (e) {
          if (e instanceof RingotelWriteError && e.code === 'partial') {
            console.error(JSON.stringify({ msg: 'repair partial', domain, ext, error: String((e.cause as Error)?.message ?? e.message).slice(0, 300) }));
          }
          throw e;
        } finally {
          await invalidateOrgUsers(caches.default, scopeOf(env), target.orgid);
        }
        return json({ ok: true, ...result }, 200, cors);
      }

      return json({ error: 'Not found' }, 404, cors);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) }, err.status, cors);
      // A write resolve/precondition failure (ambiguous extension, reset on absent/non-active user) carries
      // its own status (409/404); the message is our own descriptive text (ext number only, no secrets).
      if (err instanceof RingotelWriteError) return json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status, cors);
      const status = err instanceof NsApiError ? (err.status === 401 || err.status === 403 ? err.status : 502) : 500;
      // Log the full error (incl. upstream NS path + response body) server-side only. The client gets a
      // generic message — NsApiError.message embeds internal API routes and up to 500 chars of the NS
      // response body, which must not be echoed to the caller.
      console.error(JSON.stringify({ msg: 'request failed', path: url.pathname, error: (err as Error).message }));
      return json({ error: 'Request failed' }, status, cors);
    }
  },

  /** Subscription lifecycle. Cron cadence is relaxed on purpose: an explicit expiry is honoured even for
   *  an OAuth-minted subscription, so this validates and repairs rather than keeping anything alive. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runNsEventsReconcile(env).catch((e) =>
        console.error(JSON.stringify({ msg: 'ns-events reconcile failed', error: String((e as Error)?.message ?? e).slice(0, 200) })),
      ),
    );
    ctx.waitUntil(
      runOrphanSweep(env).catch((e) =>
        console.error(JSON.stringify({ msg: 'ns-events sweep failed', error: String((e as Error)?.message ?? e).slice(0, 200) })),
      ),
    );
    ctx.waitUntil(
      runDirectoryReconcile(env).catch((e) =>
        console.error(JSON.stringify({ msg: 'prepop reconcile failed', error: String((e as Error)?.message ?? e).slice(0, 200) })),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
