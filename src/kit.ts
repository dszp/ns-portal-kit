/**
 * Worker-served Manager-Portal injection: the neutral public PRIMARY bootstrap, the per-tier
 * policy-generated gated BUNDLE, and the pluggable SECONDARY-injection manifest.
 *
 * VENDOR-NEUTRAL + MIRROR-BOUND. This file is client-visible (served to browsers) AND it reaches the
 * public `ns-portal-kit` mirror. So it obeys the injection repo's rules:
 *   - terse, non-informative; NO backend-describing comments; NO customer data, host, label, filename,
 *     or vendor URL baked in source. Every deployment-specific value (basename, handoff URL, manifest,
 *     labels) arrives at runtime from `env` (the private `wrangler.jsonc`), NEVER as a literal here.
 *   - the served PRIMARY is PUBLIC (no auth, cache-in-front). It must NOT embed anything sensitive —
 *     in particular the white-label label/name lives ONLY in the gated bundle, behind auth.
 *
 * Levels (secondary auth) and features (bundle contents) resolve through the SAME level vocabulary the
 * data routes use (src/features.ts `resolveGate` → the policy engine). Everything fails closed: an
 * unknown level/scope ⇒ deny.
 */
import { isAllowed, type Principal } from '@dszp/netsapiens-lib';
import { resolveGate, FeaturesConfigError, type Gate } from './features.js';
import { parseDownloads } from './appAccess.js';
import { VERSION, productName, releaseNotesUrl } from './brand.js';
import { SPK_BRIDGE } from './spkBridge.js';

/** The subset of the Worker `Env` the kit helpers read. Structural, so worker.ts's `Env` satisfies it. */
export interface KitEnv {
  /** Public primary basename: served at `/<basename>.js`. Default `p`. Validated `^[a-z0-9_-]+$`. */
  PRIMARY_BASENAME?: string;
  /** Vendor bundle-router URL the primary chain-loads first (async). No default. Present-empty ⇒ none. */
  PORTAL_HANDOFF_URL?: string;
  /** JSON array of secondary-injection manifest entries (see ManifestEntry). Unset/empty ⇒ none. */
  PORTAL_SECONDARIES?: string;
  /** Long display label for the gated features (e.g. a column header / banner). Gated bundle only. */
  RINGOTEL_LABEL?: string;
  /** Short label for tight surfaces. Defaults to RINGOTEL_LABEL. Gated bundle only. */
  RINGOTEL_LABEL_SHORT?: string;
  /** Optional app-dashboard link base for enriched lines; empty ⇒ plain label, no hyperlink. Gated only. */
  RINGOTEL_APP_BASE_URL?: string;
  /** JSON array of app-download links rendered in the stock Apps menu. Self bundle only. Unset ⇒ []. */
  PORTAL_APP_DOWNLOADS?: string;
  /** Company name for the footer version line's product name (`productName`). Unset ⇒ unbranded. */
  BRAND_NAME?: string;
  /** Where the footer version line links, `{version}` substituted. Empty ⇒ never link (`releaseNotesUrl`). */
  PORTAL_RELEASE_NOTES_URL?: string;
  /** Endpoint returning the status-banner message for the caller. Unset ⇒ the feature is inert.
   *  Receives the caller's live ns_t, so it must be an endpoint the operator controls. */
  STATUS_BANNER_WEBHOOK?: string;
  /** Public JSON feed of the operator's fleet-wide service notice (`{notices:[…]}`). https only; unset or
   *  empty ⇒ the feature is inert. Fetched by the browser with no credentials. */
  SERVICE_NOTICE_URL?: string;
  /** Structural for `kitConfigError`'s ASSETS-binding check; see the Worker `Env`'s own doc comment. */
  ASSETS?: { get(key: string): Promise<{ text(): Promise<string> } | null> };
}

/** Loud, distinct error for a bad kit config value so the caller can map it to a 500 (fail closed). */
export class KitConfigError extends Error {}

export const DEFAULT_PRIMARY_BASENAME = 'p';
const BASENAME_RE = /^[a-z0-9_-]+$/;

/**
 * Feature registry: each folded feature's `_AF` flag ↔ the NS policy key that gates it. ORDER IS THE
 * CONTRACT — `buildKitBundle` emits `_AF` in this order so a given allowed-key set is byte-identical.
 * The same key gates the data route server-side; the `_AF` flag is cosmetic (self-hide only).
 */
// Each `key` MUST exist in FEATURE_REGISTRY (src/features.ts) — that registry is the single source of
// truth for gating; these are the subset the folded bundle self-hides via `_AF`, mapped to the short
// `flag` names the bundle body reads (`_AF.callflow` etc.). worker.ts filters these keys through the
// resolved policies, so the flags can't grant more than the server route does.
export const FEATURE_KEYS = [
  { flag: 'callflow', key: 'callflow.view' },
  { flag: 'orgStatus', key: 'ringotel.orgStatus' },
  { flag: 'userStatus', key: 'ringotel.userStatus' },
  { flag: 'orgList', key: 'ringotel.orgList' },
  { flag: 'profileStatus', key: 'ringotel.profileStatus' },
  { flag: 'activate', key: 'ringotel.activate' },
  { flag: 'resetPassword', key: 'ringotel.resetPassword' },
  { flag: 'repair', key: 'ringotel.repair' },
  { flag: 'profileAppAccess', key: 'ringotel.profileAppAccess' },
  // Drives the users-list freshness control. That list stays cached ~10 minutes on purpose (it is a bulk
  // view; making it always-fresh would put a getUsers on every page view of a large domain), so the
  // honest answer is to SHOW how old it is and give whoever may force a re-read a way to do it.
  // `?refresh=ringotel` has existed all along with NO UI, which meant the only way to clear a stale read
  // was to know the query parameter. Same key the route enforces — the flag only decides whether the
  // control is drawn, never whether the refresh is permitted.
  { flag: 'refresh', key: 'ringotel.refresh' },
  // ⚠️ THE ONLY FLAGS HERE THAT TAKE SOMETHING AWAY. Every entry above says "draw a control we add, and
  // hide it when the policy says no" — and the sentence at the top of this block, that the flag is
  // cosmetic because the same key gates the data route server-side, is what makes that safe.
  //
  // These three hide controls the NetSapiens PORTAL drew, whose forms post straight to the NetSapiens
  // core. There is no route of ours behind them and there cannot be. So the flag is not cosmetic in the
  // usual sense — it is the entire mechanism, and the mechanism is a guardrail rather than enforcement.
  // See the registry entries in features.ts, which say so where an operator will read it.
  { flag: 'domainCreate', key: 'portal.domainCreate' },
  { flag: 'domainEdit', key: 'portal.domainEdit' },
  { flag: 'domainDelete', key: 'portal.domainDelete' },
] as const;

/** All policy keys a principal is tested against for the bundle (in registry order). */
export const featurePolicyKeys = (): string[] => FEATURE_KEYS.map((f) => f.key);

/** The SELF bundle's flag↔key map — drives its `_AF` (registry order). Kept apart from FEATURE_KEYS so the
 * admin bundle is unaffected.
 *
 * WHICH keys belong here is not a judgement call: it is every registry key whose `deliveredBy` resolves to
 * `self`, and `kit.selftest.ts` asserts exactly that set. So a new self-delivered feature that forgets its
 * entry here fails the tests instead of shipping a flag the bundle never sees. What is NOT derivable is the
 * `flag` — those are bundle-local short names (`resetPassword` means `me.resetPassword` here and
 * `ringotel.resetPassword` in the admin bundle), so they stay written down. */
export const SELF_FEATURE_KEYS = [
  { flag: 'appStatus', key: 'me.appStatus' },
  { flag: 'devices', key: 'me.devices' },
  { flag: 'resetPassword', key: 'me.resetPassword' },
  { flag: 'appAccess', key: 'me.appAccess' },
  { flag: 'menuConfig', key: 'me.menuConfig' },
  { flag: 'statusBanner', key: 'portal.statusBanner' },
  { flag: 'versionLine', key: 'portal.versionLine' },
  { flag: 'serviceNotice', key: 'portal.serviceNotice' },
] as const;

/** The self bundle's policy keys, in order. */
export const selfFeaturePolicyKeys = (): string[] => SELF_FEATURE_KEYS.map((f) => f.key);

/** The public primary basename (validated). Throws KitConfigError on a malformed value. */
export function primaryBasename(env: KitEnv): string {
  const raw = (env.PRIMARY_BASENAME ?? '').trim();
  if (!raw) return DEFAULT_PRIMARY_BASENAME;
  if (!BASENAME_RE.test(raw)) throw new KitConfigError('PRIMARY_BASENAME must match ^[a-z0-9_-]+$');
  return raw;
}

/** One secondary-injection entry. `from`: `r2:<key>` (Worker-served from ASSETS) or `url:<https>` (direct). */
export interface ManifestEntry {
  /** Served at `/kit/asset/<name>.js` (r2) or loaded direct (url). `^[a-z0-9_-]+$`. */
  name: string;
  from: string;
  /**
   * `public` (no token), or ANY gate the feature vocabulary accepts — a level, a list of levels, or
   * `{levels, users}` to name accounts. Resolved by the same `resolveGate` a feature gate uses, so
   * "gate this by user" means one thing across the kit rather than two. Ignored for url: entries.
   */
  auth: Gate;
}

/** True for `r2:` entries — the ones the Worker serves from the ASSETS binding at `/kit/asset/<name>.js`. */
export const isR2Entry = (e: ManifestEntry): boolean => e.from.startsWith('r2:');
/** The R2 object key for an `r2:` entry (`r2:foo` ⇒ `foo`). */
export const r2Key = (e: ManifestEntry): string => e.from.slice('r2:'.length);
/** The external https URL for a `url:` entry. */
export const urlHref = (e: ManifestEntry): string => e.from.slice('url:'.length);

/**
 * Parse + validate PORTAL_SECONDARIES. Unset/empty ⇒ []. Any structural problem ⇒ KitConfigError
 * (loud; the deployment is misconfigured). `url:` entries must be https.
 */
export function parseManifest(env: KitEnv): ManifestEntry[] {
  const raw = (env.PORTAL_SECONDARIES ?? '').trim();
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KitConfigError('PORTAL_SECONDARIES is not valid JSON');
  }
  if (!Array.isArray(parsed)) throw new KitConfigError('PORTAL_SECONDARIES must be a JSON array');
  const seen = new Set<string>();
  return parsed.map((raw0, i) => {
    const e = raw0 as Record<string, unknown>;
    const name = typeof e?.name === 'string' ? e.name.trim() : '';
    const from = typeof e?.from === 'string' ? e.from.trim() : '';
    // A STRING OR A GATE OBJECT. It was string-only, which refused `{"users": [...]}` even though
    // resolveGate has always accepted it — so a secondary could be gated to a level but never to named
    // accounts, while a feature could. The asymmetry was an accident of this parse, not a decision.
    const rawAuth = (e as { auth?: unknown } | null)?.auth;
    const auth: Gate = typeof rawAuth === 'string' ? rawAuth.trim() : (rawAuth as Gate);
    if (!BASENAME_RE.test(name)) throw new KitConfigError(`PORTAL_SECONDARIES[${i}].name must match ^[a-z0-9_-]+$`);
    if (seen.has(name)) throw new KitConfigError(`PORTAL_SECONDARIES[${i}].name is duplicated: ${name}`);
    seen.add(name);
    if (from.startsWith('r2:')) {
      if (!from.slice(3).trim()) throw new KitConfigError(`PORTAL_SECONDARIES[${i}].from r2: key is empty`);
    } else if (from.startsWith('url:')) {
      const href = from.slice(4).trim();
      if (!/^https:\/\/\S+$/i.test(href)) throw new KitConfigError(`PORTAL_SECONDARIES[${i}].from url: must be https`);
    } else {
      throw new KitConfigError(`PORTAL_SECONDARIES[${i}].from must start with r2: or url:`);
    }
    // `public` (no token) or a gating level (all/reseller/office_manager/…). Validate the LEVEL here at
    // config time — like PORTAL_FEATURES — so a bad/legacy value (e.g. the old `auth`/`admin`/`superadmin`
    // presets, now dropped) is a loud, actionable deploy-time 500 (uniform, pre-auth via kitConfigError),
    // not a silent per-request throw for authenticated callers only. url: entries ignore auth at serve
    // time, but a coherent manifest still validates it.
    if (auth === undefined || auth === null || auth === '') throw new KitConfigError(`PORTAL_SECONDARIES[${i}].auth is required`);
    if (auth !== 'public') {
      try {
        resolveGate(auth, []);
      } catch (e) {
        if (e instanceof FeaturesConfigError)
          throw new KitConfigError(`PORTAL_SECONDARIES[${i}].auth ${e.message} — use "public", a gating level (all/super_user/reseller/office_manager/site_manager/advanced_user/basic_user/call_center_agent/call_center_supervisor/superadmin/off), or {"levels": [...], "users": [...]}`);
        throw e;
      }
    }
    return { name, from, auth };
  });
}

/**
 * Loud, fail-closed validation of the static injection config (portal-mode-only). A malformed
 * PRIMARY_BASENAME / PORTAL_SECONDARIES / PORTAL_HANDOFF_URL is a deploy-time mistake: surface it as a
 * 500 with an actionable reason on every request (after /health), rather than throwing deep in a route.
 * Returns null when the configuration is valid. The single check — worker.ts calls this rather than
 * re-validating the same manifest/basename/handoff shape itself.
 */
export function kitConfigError(env: KitEnv): string | null {
  try {
    primaryBasename(env);
    parseManifest(env);
  } catch (e) {
    if (e instanceof KitConfigError) return e.message;
    throw e;
  }
  const h = env.PORTAL_HANDOFF_URL;
  if (h !== undefined && h.trim() !== '' && !/^https:\/\/\S+$/i.test(h.trim()))
    return 'PORTAL_HANDOFF_URL must be an https URL (or unset for a loud no-handoff signal, or "" for an intentional none)';
  // RINGOTEL_APP_BASE_URL becomes an <a href> in the gated bundle — require https (buildKitBundle also
  // drops a non-https value defensively, but fail loud so the operator fixes it rather than silently
  // losing the app-dashboard links).
  const ab = env.RINGOTEL_APP_BASE_URL;
  if (ab !== undefined && ab.trim() !== '' && !/^https:\/\/\S+$/i.test(ab.trim()))
    return 'RINGOTEL_APP_BASE_URL must be an https URL (it becomes an app-dashboard link href), or unset';
  // STATUS_BANNER_WEBHOOK receives the caller's live ns_t, so wrapBundle refuses to emit a non-https
  // value. That refusal is SILENT from the operator's side: the feature reads as configured and on, and
  // simply never draws anything -- the same shape as the endpoint returning an unrecognised body, which
  // is the failure this whole feature has proven hardest to diagnose. Fail loud here instead.
  const bw = env.STATUS_BANNER_WEBHOOK;
  if (bw !== undefined && bw.trim() !== '' && !/^https:\/\/\S+$/i.test(bw.trim()))
    return 'STATUS_BANNER_WEBHOOK must be an https URL (it receives the caller\'s live ns_t), or unset to turn the banner off';
  // SERVICE_NOTICE_URL carries no credential, but its reply becomes a bar on every page and the bundle
  // drops a non-https value — so, as above, a bad value is loud here rather than a silently absent bar.
  const sn = env.SERVICE_NOTICE_URL;
  if (sn !== undefined && sn.trim() !== '' && !/^https:\/\/\S+$/i.test(sn.trim()))
    return 'SERVICE_NOTICE_URL must be an https URL (the public service-notice feed), or unset to turn the notice off';
  // PORTAL_RELEASE_NOTES_URL becomes an <a href> in the portal footer and the console header. Escaping
  // does not neutralise a javascript: value in an href position, and this was the one operator URL
  // rendered that way with no scheme check -- the others above have had one since they shipped. '' is a
  // deliberate "never link", so only a non-empty value is checked.
  const rn = env.PORTAL_RELEASE_NOTES_URL;
  if (rn !== undefined && rn.trim() !== '' && !/^https:\/\/\S+$/i.test(rn.trim()))
    return 'PORTAL_RELEASE_NOTES_URL must be an https URL (it becomes the version link href), "" to never link, or unset for the default';
  // An r2: secondary with no ASSETS binding is a broken deploy — surface it uniformly here (loud, every
  // route) rather than as a per-name 500 on the asset route (which would disclose config to an
  // unauthenticated caller before the gate). parseManifest already validated above, so it won't throw.
  if (!env.ASSETS && parseManifest(env).some(isR2Entry))
    return 'A PORTAL_SECONDARIES entry uses r2: but no ASSETS R2 binding is bound';
  return null;
}

/**
 * Gate a secondary/asset by its manifest `auth` value (a Gate: a level like `all`/`reseller`/
 * `office_manager`, a union, an object, or raw rules). Resolved through the SAME level vocabulary the
 * data routes use (src/features.ts `resolveGate`), so secondaries and features can't drift apart.
 * Fail-closed by construction:
 *   public → allow (no token needed — the one value that is NOT a level);
 *   any other value with no principal → deny (a valid ns_t is required);
 *   otherwise → isAllowed(principal, resolveGate(auth, superadmins)) — `all` = any authenticated,
 *               the scope levels nest, `superadmin`/forced users unioned in; unknown ⇒ throws (loud).
 */
export function kitGateAllows(auth: Gate, principal: Principal | null, superadmins: string[]): boolean {
  if (auth === 'public') return true;
  if (principal == null) return false;
  return isAllowed(principal, resolveGate(auth, superadmins));
}

/** True when the level needs a valid ns_t (everything except `public`). Drives 401-vs-serve on the route. */
export const secondaryNeedsAuth = (auth: Gate): boolean => auth !== 'public';

// ── Cache tiering ────────────────────────────────────────────────────────────────────────────────
// A "tier" is the exact allowed-key set. Two principals with the same set get byte-identical bundles,
// so the server cache is keyed by the set (order-independent) + VERSION, and never by any per-user field.
const fnv1a = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
};
/** Stable hash of an allowed-key set (order-independent). */
export const tierHash = (allowedKeys: string[]): string => fnv1a([...allowedKeys].sort().join('|'));

// ── String builders ──────────────────────────────────────────────────────────────────────────────
// All injected values go through JSON.stringify so they are valid, escaped JS literals. The served
// artifacts are external .js (content-type text/javascript), never inside an HTML <script>, so `</script>`
// in a value is inert. `?v=VERSION` busts the browser cache the instant a deploy changes VERSION.

/**
 * The neutral PUBLIC primary bootstrap. Host-neutral: derives its API base at runtime from
 * `document.currentScript.src` (falling back to a pre-set `window.__kitCfg.base`), never a baked host.
 * Does the vendor handoff first (async, priority), then — if an ns_t is present — fetch+injects the
 * gated bundle, then loads the manifest secondaries. Carries NOTHING sensitive (no labels): those live
 * in the gated bundle, behind auth.
 */
export function primaryJs(env: KitEnv): string {
  const handoff = (env.PORTAL_HANDOFF_URL ?? '').trim();
  const manifest = parseManifest(env);
  const H = JSON.stringify(handoff);
  // Absent (undefined) is distinct from "" — the primary can't tell them apart from `H` alone (both are
  // ""), so inject the "missing" signal explicitly. Absent ⇒ loud reseller nag; "" ⇒ intentional silence.
  const HM = JSON.stringify(env.PORTAL_HANDOFF_URL === undefined);
  // `pub`, not the gate. The client's only question is "fetch this with a token, or load it plainly?" —
  // one boolean. This used to ship the gate value itself into the PUBLIC, unauthenticated primary, which
  // was merely needless when a gate was a level like "reseller" and becomes a real disclosure now that a
  // gate can name accounts. The narrowest thing the consumer needs is the only thing it gets.
  const M = JSON.stringify(manifest.map((e) => ({ name: e.name, from: e.from, pub: e.auth === 'public' })));
  const V = JSON.stringify(VERSION);
  return `(function(){
"use strict";
var cs=document.currentScript;
var base=(cs&&cs.src)||(window.__kitCfg&&window.__kitCfg.base)||null;
if(base){try{base=new URL(base);base=base.origin;}catch(e){base=null;}}
if(!base){console.error("[kit] no base");return;}
window.__kitCfg=window.__kitCfg||{};
// EVERY primary that reaches this page records itself, guard or no guard. Two deployments' primaries on
// one portal page is a real configuration (a staging bundle loaded beside the live one), and until this
// existed there was no way to find out from the page that it had happened -- which is how "I might have
// been seeing some prod menus while masquerading" is a question nobody can answer by looking.
window.__kitCfg.seen=window.__kitCfg.seen||[];
if(window.__kitCfg.seen.indexOf(base)<0)window.__kitCfg.seen.push(base);
// ⚠️ THE GUARD RUNS BEFORE THE BASE IS CLAIMED, and the order is the whole fix.
//
// It used to assign __kitCfg.base FIRST and bail second, so a second deployment's primary -- inert in
// every other respect -- still overwrote the base on its way out. The bundles read that base when they
// EXECUTE, which is after their fetch resolves, i.e. after the loser has already changed it. So the
// deployment whose bundles were running would then send its API calls to the OTHER deployment: one
// deployment's code, the other's config, the other's menu plan and app rows. Non-deterministic between
// reloads, because it turns on which primary parsed first.
//
// First primary to arrive owns the page. A second one changes nothing at all.
if(window.__kitCfg.loaded)return;
window.__kitCfg.loaded=1;
window.__kitCfg.base=base;
var HANDOFF=${H},HANDOFF_MISSING=${HM},MANIFEST=${M},V=${V};
var HO={u:HANDOFF,m:HANDOFF_MISSING,pre:false,add:false};
if(HANDOFF){try{var hs=document.getElementsByTagName("script");for(var hi=0;hi<hs.length;hi++){if(hs[hi].src===HANDOFF){HO.pre=true;break;}}}catch(e){}if(!HO.pre){var s=document.createElement("script");s.async=true;s.src=HANDOFF;(document.head||document.documentElement).appendChild(s);HO.add=true;}}
else if(HANDOFF_MISSING){console.error("[kit] handoff not configured");kitNag();}
window.__kitCfg.ho=HO;
function tok(){try{return localStorage.getItem("ns_t")||"";}catch(e){return "";}}
function inject(code){try{var b=new Blob([code],{type:"text/javascript"});var u=URL.createObjectURL(b);var s=document.createElement("script");s.src=u;s.onload=function(){URL.revokeObjectURL(u);};(document.head||document.documentElement).appendChild(s);}catch(e){var s2=document.createElement("script");s2.textContent=code;(document.head||document.documentElement).appendChild(s2);}}
function fetchInject(path){var t=tok();if(!t)return;fetch(base+path+"?v="+encodeURIComponent(V),{headers:{Authorization:"Bearer "+t}}).then(function(r){return r.status===200?r.text():null;}).then(function(c){if(c)inject(c);}).catch(function(){});}
fetchInject("/kit/portal.js");
fetchInject("/kit/self.js");
fetchInject("/kit/spk.js");
function ext(src){var s=document.createElement("script");s.src=src;(document.head||document.documentElement).appendChild(s);}
for(var i=0;i<MANIFEST.length;i++){(function(e){
if(e.from.indexOf("url:")===0){ext(e.from.slice(4));return;}
if(e.from.indexOf("r2:")!==0)return;
if(e.pub){ext(base+"/kit/asset/"+e.name+".js?v="+encodeURIComponent(V));}
else{fetchInject("/kit/asset/"+e.name+".js");}
})(MANIFEST[i]);}
function _scope(){try{var t=tok();if(!t)return "";var p=t.split(".")[1];if(!p)return "";var j=JSON.parse(decodeURIComponent(escape(atob(p.replace(/-/g,"+").replace(/_/g,"/")))));return ""+(j.user_scope||j.scope||"");}catch(e){return "";}}
function _isReseller(s){s=(""+s).toLowerCase();return s==="reseller"||s==="super user"||s==="superuser"||s==="super-user";}
function kitNag(){try{if(!_isReseller(_scope()))return;function show(){try{if(document.getElementById("_kitnag"))return;var d=document.createElement("div");d.id="_kitnag";d.style.cssText="position:fixed;top:0;left:0;right:0;z-index:2147483600;background:#c0392b;color:#fff;font:600 13px system-ui,sans-serif;padding:8px 12px;display:flex;align-items:center;justify-content:center;gap:12px";var m=document.createElement("span");m.textContent="⚠ Portal add-on: no handoff script is configured, so any custom passthrough scripts won't run. Set the handoff URL in your portal-kit config, or set it blank to dismiss.";var x=document.createElement("button");x.textContent="Dismiss";x.style.cssText="border:1px solid #fff;background:transparent;color:#fff;cursor:pointer;padding:2px 8px;border-radius:4px;font:inherit";x.addEventListener("click",function(){d.remove();});d.appendChild(m);d.appendChild(x);(document.body||document.documentElement).appendChild(d);}catch(e){}}if(document.body)show();else document.addEventListener("DOMContentLoaded",show);}catch(e){}}
}());
`;
}

/**
 * The CONSTANT feature body of the gated bundle (same bytes for every tier — `_AF` in the header gates
 * which features run, so two same-tier principals stay byte-identical). Ported from the Manager-Portal
 * `svc` injection and NEUTRALIZED: labels come from `_KC` (`RINGOTEL_LABEL`/`_SHORT`), the app-dashboard
 * base from `_KC.appBase` (`RINGOTEL_APP_BASE_URL`; empty ⇒ plain label, no hyperlink), the Worker base
 * from `window.__kitCfg.base`, and every scope gate is an `_AF.<key>` flag — NO deployment host, label,
 * or vendor URL is a literal here (mirror-safe). Selectors (`.user-toolbar`, `/portal/*`, `svx-*`) are
 * generic Manager-Portal/DOM, not customer data. `String.raw` keeps the regex backslashes intact.
 * Client `_AF` flags are cosmetic self-hide — the Worker's data routes enforce the same keys.
 */
/** Shared client primitives used by BOTH bundles (concatenated ahead of each body). Kept minimal so the
 * self bundle carries no admin feature code. `B`/`_AF`/`_KC` are defined by the wrapper preamble. */
const KIT_COMMON = String.raw`
function tok(){try{return localStorage.getItem('ns_t')}catch(e){return null}}
function dom(){return(typeof window.current_domain!=='undefined'&&window.current_domain)||null}
function masq(){try{return !!(document.querySelector('.mask-bar')||document.querySelector('a[href*="endMasquerade"]'))}catch(e){return false}}
// A NON-2xx CARRIES A REASON, AND IT USED TO BE THROWN AWAY. Every route in this Worker answers a refusal
// as {error: '<what was wrong>'} -- the apply route's bounds check names the exact link it will not write
// -- and both helpers discarded the body and threw the status, so the operator read "400" and had no way
// to learn which link. The message stays the bare status (every existing caller compares it, and several
// render it), and the reason rides along as e.body/e.status for callers that want to say more.
function jerr(x){return x.text().then(function(t){var e=new Error(x.status);e.status=x.status;
try{e.body=JSON.parse(t)}catch(p){e.body=t}
throw e})}
function jget(p){var j=tok();if(!j)return Promise.reject(new Error('auth'));return fetch(B+p,{headers:{Authorization:'Bearer '+j}}).then(function(x){if(!x.ok)return jerr(x);return x.json()})}
function jpost(p,body){var j=tok();if(!j)return Promise.reject(new Error('auth'));return fetch(B+p,{method:'POST',headers:{Authorization:'Bearer '+j,'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(x){if(!x.ok)return jerr(x);return x.json()})}
// Reseller-or-above, decoded from the caller's own ns_t. Lives here in COMMON rather than in one bundle
// because both need it now: the admin body gates the force-activate override on it, and the self body
// decides whether the footer version line is a link. Two copies of a scope decoder is the shape of bug
// this repo has already shipped four times.
function _kscope(){try{var t=tok();if(!t)return '';var p=t.split('.')[1];if(!p)return '';var j=JSON.parse(decodeURIComponent(escape(atob(p.replace(/-/g,'+').replace(/_/g,'/')))));return ''+(j.user_scope||j.scope||'')}catch(e){return ''}}
function _isRes(){var s=_kscope().toLowerCase();return s==='reseller'||s==='super user'||s==='superuser'||s==='super-user'}
// ── Shared app-access sign-in rendering — the SINGLE source of the sign-in verbiage/decision, used by
// the Apps menu, the home card, AND the admin profile block, so the wording can never fork. ──
function copyBtn(v,name){var b=document.createElement('button');b.type='button';b.title='Click to copy';b.setAttribute('aria-label','Copy'+(name?' '+name:''));
b.textContent='⧉';   // ⧉ copy glyph (textContent, never innerHTML)
b.style.cssText='justify-self:end;width:18px;height:18px;border:1px solid #d5d9dd;border-radius:3px;background:#fafbfc;cursor:pointer;padding:0;font:11px/16px system-ui,sans-serif;color:#8a9199;text-align:center;flex:none';
// Flip to a green ✓ ONLY on an actual successful copy — writeText returns a promise, so a plain
// try/catch would flash success even when the clipboard write is denied.
b.addEventListener('click',function(e){e.preventDefault();
function done(){b.textContent='✓';b.style.borderColor='#3a7d3a';b.style.color='#3a7d3a';
setTimeout(function(){b.textContent='⧉';b.style.borderColor='#d5d9dd';b.style.color='#8a9199'},1100)}
try{var p=navigator.clipboard.writeText(v);if(p&&p.then){p.then(done,function(){})}else{done()}}catch(x){}});
return b}
// Where the app password actually is depends on a per-organization setting. When the server could read
// it we say the true thing; when it could not, we keep the old hedge rather than assert either case.
function pwHint(r){
if(r&&r.hPIE===false)return 'Find the credentials in your email.';
if(r&&r.hPIE===true)return 'Click the emailed one-time link to reveal your credentials.';
return 'In the email itself, or behind the one-time link in it.'}
function aaModel(r,L){var m=r&&r.mode,sso=m==='sso',pw=m==='password';
if(sso||pw){return {signable:true,advisory:null,fields:[
{k:'Domain',v:(r.appDomain||''),hint:'The same for everyone in your organization.',warn:false,copy:true},
{k:'Username',v:(r.username||''),hint:sso?'Enter it as shown, including the part after the @.':'Your app username — not your portal sign-in.',warn:sso,copy:true},
{k:'Password',v:(sso?'Your portal password':'From your welcome email'),hint:sso?'The same one you use here.':pwHint(r),warn:false,copy:false}
]}}
return {signable:false,fields:[],advisory:{t:(m==='needs-portal-setup'
?'Your portal sign-in isn’t set up yet. Contact your administrator.'
:m==='unavailable'
?'The '+L+' sign-in status is temporarily unavailable — please try again in a moment.'
:'The '+L+' isn’t set up for this extension. Contact your administrator if you think it should be.'),warn:true}}}
function aaUrlLine(url,asDiv){var w=document.createElement(asDiv?'div':'li');
w.style.cssText='display:flex;align-items:center;gap:6px;font-size:11px;color:#8a9199;word-break:break-all'+(asDiv?';margin-top:2px':';padding:0 16px 4px');
if(!asDiv)w.className='_svxrow';
var s=document.createElement('span');s.textContent=url;s.style.cursor='pointer';s.title='Click to copy';
var cb=copyBtn(url,'URL');s.addEventListener('click',function(e){e.preventDefault();cb.click()});
w.appendChild(s);w.appendChild(cb);return w}
// Apply a resolved menu plan to a <ul>. Hiding is fail-OPEN (an entry we can't find is skipped, so a
// portal rename degrades to "it stays" rather than a broken menu) and uses display:none rather than
// removal, since stock scripts may expect their own element to exist. The before arg inserts ahead of an
// element instead of appending: the account menu wants new items in the first group, not after Log Out.
// THE LABEL OF ONE MENU ROW, and the single place that decides it.
//
// Both halves of menu handling used to ask for an anchor child and skip a row that had none. A live
// capture (David, 2026-08-09) showed a vendor Management menu whose rows are
// plain list items with NO anchor at all (class admin-menu-list-item) -- so those entries were invisible to the
// builder AND unhidable by config, silently, with nothing anywhere saying why.
//
// The anchor's text stays PREFERRED where there is one: existing configs name it, and an <li> can carry
// more than its link does (a portal that renders "Messages 0" has an anchor reading "Messages", and a
// hide naming "Messages" must keep working). The row's own text is the fallback, which is what reaches
// the anchorless case. Read per ITEM, never off the container -- a <ul>'s textContent joins its children
// with no separator, which is how a word-boundary test once matched nothing at all.
// BADGES ARE STRIPPED BEFORE THE TEXT IS READ, and that is not cosmetic. This portal renders the
// unread counter INSIDE the anchor, so the row's text is "Messages 0" -- which the console offered as the
// label to hide, and a config saying hide "Messages 0" stops matching the moment there is one message.
// Silently. That is the same failure class the anchorless work closed, arriving through live data instead
// of through markup: an identity that is not stable is not an identity.
//
// Read off a CLONE with badge-ish children removed, so the read path and the hide path agree on
// "Messages" and matching stays exact. Selector-based rather than a digit-stripping regex: an entry
// legitimately named "Level 3" must not become "Level".
function labelText(el){
if(!el)return '';
var c;
try{c=el.cloneNode(true);
var bad=c.querySelectorAll?c.querySelectorAll('.badge,.label,.count,.counter,sup,[class*="badge"],[class*="count"]'):[];
for(var i=0;i<bad.length;i++){if(bad[i].parentNode)bad[i].parentNode.removeChild(bad[i])}
}catch(e){c=el}
return ((c&&c.textContent)||'').replace(/\s+/g,' ').trim()}
// A ROW WE RENAMED REPORTS ITS ORIGINAL NAME, AND ONLY THAT. This is the whole identity rule for the
// rename half, and it lives here because this is the one function that decides what a row is called --
// menuHide matches with it, menuRename matches with it, and spkMenus reports labels[0] to the console and
// into every stored capture. One definition, three consumers, no way for them to disagree.
//
// ⚠️ REPLACE, NOT PREPEND, and the difference is not cosmetic. menuHide tests EVERY label a row reports
// and its break is per-row -- the row loop keeps going -- so leaving the new name matchable means:
//   * a hide naming a stock entry also hits a different row we renamed TO that name, and
//   * two renames chain by DOM order (A->B then B->C lands C on the row that was A), which is exactly
//     the order-dependence keying on the original is supposed to remove.
// Nothing reads this for DISPLAY -- the console draws the new name from the resolved plan -- so replacing
// costs nothing and closes both.
//
// The attribute holds the row's full COLLAPSED label -- the identity every consumer here needs, not the
// raw value of one text node. A label split across nodes ("Call " + "History") matches as one string and
// has to keep reporting as one; storing a fragment made every later match miss. menuReset therefore
// restores the collapsed form rather than the exact nodes, which is all it could ever have done for a
// split label anyway, since blankOtherText has emptied the others.
function menuLabels(li){
var o=li.getAttribute&&li.getAttribute('data-svxr');
if(o!=null){var os=String(o).replace(/\s+/g,' ').trim();if(os)return [os]}
var out=[],a=li.querySelector&&li.querySelector('a');
if(a){var at=labelText(a);if(at)out.push(at)}
var lt=labelText(li);
if(lt&&out.indexOf(lt)<0)out.push(lt);
return out}
// Hiding is SEPARATE from adding, and separately re-runnable, because the two have opposite repeat
// behaviour: running an add twice duplicates an entry, running a hide twice sets display:none on a node
// that already has it. Menus fill from several async sources -- stock markup, a vendor add-on, this kit --
// so an entry the operator asked to hide can arrive after the pass that would have hidden it. Idempotence
// is what lets the hides keep running until the page settles. See menuHides in the self body.
// OUR OWN ENTRIES ARE NEVER HIDDEN. A hide names a STOCK entry, and the two lists are independent: hiding
// the portal's "Support" link and adding your own with the same label is a config that has to work. That
// used to hold for free, because the single pass ran hides before it ran adds -- so there was nothing of
// ours on the menu yet. Now that hides re-run after the adds have landed, it has to be said out loud, and
// it is said by SKIPPING our markers rather than by ordering (_svxadd on an added entry, _svxrow on a
// sign-in row) -- an invariant that does not depend on when a pass happens to run.
/**
 * Hide the rows a plan names.
 *
 * ⚠️ IT RECORDS WHAT IT HID, and that marker is the whole of menuReset below. Without it there is no
 * way to tell a row this config hid from one the portal itself had hidden all along, so nothing could
 * ever be un-hidden safely — which made a PREVIEW of a draft config impossible to render honestly: a
 * draft that stops hiding something would show no change at all, silently, while a draft that adds
 * something would show it. Believable for one half and wrong for the other is worse than refusing.
 *
 * The marker stores the PRIOR inline display rather than a flag, so the restore is exact instead of
 * assuming the row started at the stylesheet default. A row already inline-hidden when we arrived is not
 * marked at all: we did not hide it, so it is not ours to reveal.
 */
function menuHide(ul,plan){
(plan&&plan.hide||[]).forEach(function(h){
var want=String(h).trim().toLowerCase();
for(var i=0;i<ul.children.length;i++){var li=ul.children[i];
if(/_svx/.test(li.className||''))continue;
var ls=menuLabels(li);
for(var j=0;j<ls.length;j++)if(ls[j].toLowerCase()===want){
if(li.style.display!=='none'&&!li.hasAttribute('data-svxh'))li.setAttribute('data-svxh',li.style.display||'');
li.style.display='none';break}}})}
/**
 * Undo THIS config's effect on one menu: drop the rows we added, restore the rows we hid.
 *
 * Only ours, and only what we actually changed: _svxadd marks an added row, and data-svxh was
 * written by menuHide only where it found the row visible. Anything the portal hid for its own reasons
 * is untouched, which is the property that makes running this on a live page safe.
 *
 * Exists for the preview: applying a draft plan ON TOP of the live one does not produce the draft's
 * result. menuApply de-duplicates within one call only, so shared entries would appear twice, and
 * menuHide never un-hides, so a removal would be invisible. Reset first, then apply, and the picture is
 * the draft rather than a union of two.
 */
function menuReset(ul){
if(!ul)return;
var kids=[].slice.call(ul.children);
for(var i=0;i<kids.length;i++){var li=kids[i];
if(/_svxadd/.test(li.className||'')){if(li.parentNode)li.parentNode.removeChild(li);continue}
if(li.hasAttribute&&li.hasAttribute('data-svxh')){li.style.display=li.getAttribute('data-svxh')||'';li.removeAttribute('data-svxh')}
// The label we changed, put back EXACTLY -- the attribute holds the raw node value for this reason.
// The original TOOLTIP is not restored: nothing calls this yet (it was built for a live-page preview
// that is still unwired), so no reader can observe the difference, and a second marker for a fact
// nobody reads is two carriers that can desync. Whoever wires the preview owes that half.
if(li.hasAttribute&&li.hasAttribute('data-svxr')){
var a=li.querySelector&&li.querySelector('a');var h=(a&&firstTextNode(a))?a:li;var n=firstTextNode(h);
if(n)n.nodeValue=li.getAttribute('data-svxr')||'';li.removeAttribute('data-svxr')}}}
function menuApply(ul,plan,before){
menuHide(ul,plan);
var add=(plan&&plan.add)||[];if(!add.length)return;
// {page} is the one variable the server can't fill. PATH only — a portal URL's query can carry
// identifiers and these links may leave for a third party.
var pg=encodeURIComponent(location.pathname),pgRaw=location.pathname;
function fill(s){return String(s==null?'':s).split('{page}').join(pg)}
// A label or title is read by a human, not parsed as a URL — show the plain path there.
function fillRaw(s){return String(s==null?'':s).split('{page}').join(pgRaw)}
var seen=[];
add.forEach(function(m){if(!m||!m.url||seen.indexOf(m.url)>=0)return;seen.push(m.url);
var li=document.createElement('li');li.className='_svxadd';li.setAttribute('data-u',m.url);
// The literal, not truthiness: the server refuses any other value, and a client that read true as
// "yes" would be the one place a second spelling could send the token.
if(m.handoff==='ns_t'){menuHandoff(li,fill(m.url),fillRaw(m.label),m.title?fillRaw(m.title):'')}
else{var a=document.createElement('a');a.textContent=fillRaw(m.label);a.href=fill(m.url);a.target='_blank';a.rel='noopener noreferrer';
if(m.title)a.title=fillRaw(m.title);li.appendChild(a)}
if(before&&before.parentNode===ul)ul.insertBefore(li,before);else ul.appendChild(li)})}
/**
 * A HANDOFF ENTRY IS A FORM, NOT A LINK. It hands the caller's own session token to another tool, and a
 * token in a URL lands in browser history, in the Referer of everything the destination then loads, and
 * in every access log on the way -- so it travels in the body of ONE POST navigation, and the new tab's
 * address bar holds nothing. The hidden field is EMPTY at render: a value set here would sit in the DOM
 * for the life of the page, readable by any script or extension that walks it. It is filled inside the
 * submit handler, which runs before the browser gathers the form data, and cleared again on the next
 * tick once the navigation has read it. No token in the page ⇒ the submit is cancelled; an empty POST
 * would only produce a confusing 401 in a fresh tab.
 *
 * This function never decides WHERE the token goes. The server emits a handoff entry only for a url whose
 * origin is listed in PORTAL_HANDOFF_ORIGINS -- two settings, so a menu edit alone cannot re-aim it --
 * and the receiver checks the browser's Origin header and verifies the JWT on its side. What is decided
 * here is only WHEN the token leaves: at the click, and not before.
 *
 * rel="noopener" ONLY -- never "noreferrer" here. A cross-origin target=_blank navigation is opener-less
 * by default and noopener makes that explicit; noreferrer would go further and set the request's referrer
 * policy to no-referrer, and per Fetch a non-GET request under that policy carries "Origin: null". The
 * receiver exact-matches the Origin header against its own allow-list, so with noreferrer every click
 * would 403 in exactly the browsers that honour rel on a form. The default policy sends the portal's
 * ORIGIN as Referer -- no path, no token -- which is what the receiver needs and nothing more.
 */
function menuHandoff(li,url,label,title){
var f=document.createElement('form');f.className='_svxho';f.method='POST';f.action=url;f.target='_blank';f.setAttribute('rel','noopener');
var h=document.createElement('input');h.type='hidden';h.name='ns_t';h.value='';f.appendChild(h);
// The visible row is an ANCHOR that is the li's DIRECT child, because Bootstrap's dropdown rules are
// written as li > a -- an anchor inside the form got the underline and none of the row styling. The
// form sits beside it, hidden; the anchor's href is inert and its click submits the form, so the
// token still travels only in the POST body.
var b=document.createElement('a');b.href='javascript:void(0)';b.textContent=label;if(title)b.title=title;
b.addEventListener('click',function(e){e.preventDefault();if(f.requestSubmit)f.requestSubmit();else{var ev=document.createEvent('Event');ev.initEvent('submit',true,true);if(f.dispatchEvent(ev))f.submit()}});
f.style.display='none';li.appendChild(b);li.appendChild(f);
f.addEventListener('submit',function(e){var t=tok();
if(!t){e.preventDefault();console.warn('menu handoff: no session token in this page, nothing sent');return}
h.value=t;setTimeout(function(){h.value=''},0)});
return f}
/**
 * RELABEL STOCK ROWS IN PLACE. Same destination, same position, same anchor -- which is the whole reason
 * this is not just a hide plus an add: that pair needs the url, moves the row, and throws away the
 * portal's own element with its icon, its classes and whatever a vendor add-on bound to it.
 *
 * Runs in the idempotent pass beside menuHide, so a row a vendor appends at 12s still gets renamed. That
 * only works because menuLabels reports the ORIGINAL for a row we already touched: the match keeps
 * succeeding, and there is no chained rename to worry about.
 */
function menuRename(ul,plan){
var list=(plan&&plan.rename)||[];if(!list.length)return;
// {page} is the applier's to fill -- the server cannot know it. Raw form: a label is read by a human.
var pgRaw=location.pathname;
function fillRaw(s){return String(s==null?'':s).split('{page}').join(pgRaw)}
// The merge in resolveMenus only fires when the app tier produced two or more rungs, so a single rung
// listing the same from twice arrives here intact. Without this the LAST entry would win in the DOM
// while the FIRST wins across rungs -- and the console, which draws the plan, would disagree with the
// portal it is describing. menuApply keeps the same guard on url, for the same reason.
var seen=[];
list.forEach(function(r){
if(!r||!r.from||!r.to)return;
var want=String(r.from).replace(/\s+/g,' ').trim().toLowerCase();
if(!want||seen.indexOf(want)>=0)return;
seen.push(want);
var to=fillRaw(r.to);
for(var i=0;i<ul.children.length;i++){var li=ul.children[i];
// OUR OWN ROWS ARE NEVER RENAMED -- a rename names a STOCK entry, and an entry this config added is
// changed where it was written. Same rule, same marker test, as the hide half.
if(/_svx/.test(li.className||''))continue;
// Which element carries the label decides which element we write into. A vendor Management menu whose
// rows are plain <li> with NO anchor is a real capture (see labelText above), and targeting the anchor
// unconditionally would match those rows and then silently change nothing.
// ⚠️ MATCH THROUGH menuLabels, NEVER labelText DIRECTLY. menuLabels is where the original-name rule
// lives; reading the element's current text here reintroduces the chained rename it exists to prevent
// (A->B then B->C landing C on the row that was A). Caught by the test, not by review.
var ls=menuLabels(li),matched=null;
for(var j=0;j<ls.length;j++)if(ls[j].toLowerCase()===want){matched=ls[j];break}
if(matched==null)continue;
var a=li.querySelector&&li.querySelector('a');
// WHICH element carries the label decides where we write. A vendor Management menu whose rows are plain
// <li> with NO anchor is a real capture (see labelText above); targeting the anchor unconditionally would
// match those rows and then silently change nothing. On a row we already renamed the anchor's current
// text cannot identify it, so follow the text node instead -- the same one menuReset restores.
var host=(li.hasAttribute&&li.hasAttribute('data-svxr'))
?((a&&firstTextNode(a))?a:li)
:((a&&labelText(a).toLowerCase()===want)?a:li);
var node=firstTextNode(host);
// No text to change -- an icon-only anchor. Change nothing AND leave no marker: a row wearing the
// marker claims a rename the reader cannot see, and the console would tag it as renamed.
if(!node)continue;
// COMPARE BEFORE WRITING. This runs on every pass, and a write that changes nothing is still work done
// on every reader's page for 25 seconds. It is NOT what stops a feedback loop -- every observer driving
// these passes is childList-only, so the characterData and attribute writes below are invisible to them
// -- and saying otherwise would leave the next person believing this guard is load-bearing for something
// it is not. If an observer ever gains characterData, this guard becomes the only thing standing there.
var had=li.getAttribute('data-svxr');
// {page} is filled HERE for the tooltip too, not only for the label. The server passes it through
// untouched (it is a CLIENT_VAR) precisely so the applier can fill it, menuApply does exactly that for
// an added entry's title -- and this wrote r.title raw, so "Support for {page}" reached the tooltip as
// the literal token, on every reader's page, having validated and previewed green.
var wantTitle=r.title===undefined?undefined:fillRaw(r.title);
// ⚠️ NO ANCHOR MEANS NO TOOLTIP TO COMPARE. curTitle is '' forever on the plain-<li> rows this function
// deliberately supports, so comparing a wanted title against it never matched and the guard fell through
// on every pass -- for a write that then could not happen either, because the write is gated on the
// anchor as well. Both halves have to agree about whether a title is in play at all.
var curTitle=a?(a.getAttribute('title')||''):'';
var titleOk=wantTitle===undefined||!a||curTitle===wantTitle;
if(node.nodeValue===to&&titleOk&&had!=null)continue;
// ⚠️ THE IDENTITY, not the node. menuLabels matched on the row's FULL label -- labelText collapses a
// subtree, so "Call " + "History" matches as "Call History" -- while this stored only the first text
// node and blankOtherText then destroyed the rest. Every later consumer read a truncated original: a
// hide keyed on the real label stopped matching, and a split "Log Out" would take acctUl's own anchor
// with it. Exact node-level restore was ALREADY impossible for a split label (the other nodes are
// blanked), so storing the identity costs nothing real and closes all three.
if(had==null)li.setAttribute('data-svxr',matched);
node.nodeValue=to;
blankOtherText(host,node);
// THREE STATES, and undefined is not ''. Absent leaves the portal's tooltip alone; '' removes it.
if(a&&wantTitle!==undefined){if(wantTitle==='')a.removeAttribute('title');else a.title=wantTitle}
}})}
/** First non-empty text node under el, skipping the badge/counter subtrees labelText strips. */
function firstTextNode(el){
if(!el)return null;
var kids=el.childNodes||[];
for(var i=0;i<kids.length;i++){var n=kids[i];
if(n.nodeType===3){if(String(n.nodeValue||'').trim())return n;continue}
if(n.nodeType!==1)continue;
if(n.matches&&n.matches('.badge,.label,.count,.counter,sup,[class*="badge"],[class*="count"]'))continue;
var d=firstTextNode(n);if(d)return d}
return null}
/** Blank every OTHER text node in el, so a label split across two nodes does not print twice. */
function blankOtherText(el,keep){
if(!el)return;
var kids=el.childNodes||[];
for(var i=0;i<kids.length;i++){var n=kids[i];
if(n.nodeType===3){if(n!==keep&&String(n.nodeValue||'').trim())n.nodeValue='';continue}
if(n.nodeType!==1)continue;
if(n.matches&&n.matches('.badge,.label,.count,.counter,sup,[class*="badge"],[class*="count"]'))continue;
blankOtherText(n,keep)}}
function aaDownloads(target,asButtons){(_KC.dl||[]).forEach(function(d){
if(asButtons){var col=document.createElement('div');col.style.cssText='display:flex;flex-direction:column;align-items:center;gap:2px';
var a=document.createElement('a');a.className='btn btn-small';a.textContent=d.label;a.href=d.url;a.target='_blank';a.rel='noopener noreferrer';if(d.title)a.title=d.title;col.appendChild(a);
if(d.showUrl!==false)col.appendChild(aaUrlLine(d.url,true));target.appendChild(col)}
else{var li=document.createElement('li');var a2=document.createElement('a');a2.textContent=d.label;a2.href=d.url;a2.target='_blank';a2.rel='noopener noreferrer';if(d.title)a2.title=d.title;li.appendChild(a2);target.appendChild(li);
if(d.showUrl!==false)target.appendChild(aaUrlLine(d.url,false))}
})}
function box(t,src,note){
var p=document.getElementById('_svx');if(p)p.remove();
var o=document.createElement('div');o.id='_svx';
function close(){o.remove();document.removeEventListener('keydown',key)}
function key(e){if(e.key==='Escape')close()}
o.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:2147483000;display:flex;align-items:center;justify-content:center';
var b=document.createElement('div');
b.style.cssText='background:#fff;width:92vw;height:88vh;border-radius:8px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.4)';
var h=document.createElement('div');
h.style.cssText='display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid #ddd;font:600 14px system-ui,sans-serif';
var s=document.createElement('span');s.textContent=t;
if(note){var nn=document.createElement('span');nn.textContent=' '+note;nn.style.cssText='color:#888;font-weight:400;font-size:12px;margin-left:8px';s.appendChild(nn)}
var x=document.createElement('button');x.textContent='✕';
x.style.cssText='border:0;background:transparent;font-size:18px;cursor:pointer;line-height:1';
x.addEventListener('click',close);
h.appendChild(s);h.appendChild(x);
var f=document.createElement('iframe');f.style.cssText='flex:1;border:0;width:100%';// allow-modals: the OneBill page confirms every write with confirm(); without it a sandboxed confirm() returns false SILENTLY (David, 2026-09-03).
// allow-downloads: the call-flow gallery's PNG button saves a file; without it the browser drops the download silently.
f.sandbox='allow-scripts allow-popups allow-modals allow-downloads';f.title=t;f.srcdoc=src;
f.addEventListener('load',function(){try{f.contentDocument.addEventListener('keydown',key)}catch(e){}});
b.appendChild(h);b.appendChild(f);o.appendChild(b);
o.addEventListener('click',function(e){if(e.target===o)close()});
document.addEventListener('keydown',key);
document.body.appendChild(o);
}
// The top-nav Management dropdown (administrative scopes only). It has no id, and its toggle carries no
// href either -- the ONLY anchor is the toggle's own label, so a portal that renames the menu simply does
// not match and the entry is absent. That is the honest failure: nothing breaks, nothing lands elsewhere.
// The toggle's text is read from the TOGGLE, never from a container, for the same reason the account menu
// is tested per item. Its caret is an empty <i>, so trimmed textContent is the label alone.
// is exactly why neither anchor may be an item we expect to be present.
// Does this menu have a sign-out entry? Tested PER ITEM, never against the <ul>'s textContent: that
// concatenates children with no separator ("Some Entry"+"Log Out" -> "Some EntryLog Out"), which makes
// any word-boundary test fail and matched nothing at all. Anchoring on the item also stops a label like
// "Log Outbound Calls" from counting.
// ⚠️ THROUGH menuLabels, NOT textContent. This menu is IDENTIFIED by having a sign-out entry, and
// nothing stops an operator renaming Log Out -- a rebrander is exactly who would. Reading the raw text
// would make acctUl stop finding its own menu the moment that rename landed, taking account hides,
// renames and capture with it. menuLabels reports the original for a renamed row, which is why it works.
function isSignOut(li){var ls=menuLabels(li);
for(var j=0;j<ls.length;j++)if(/^log\s*out\b/i.test(ls[j]))return true;
return false}
function hasSignOut(ul){var ch=ul.children;
for(var i=0;i<ch.length;i++){if(isSignOut(ch[i]))return true}
return false}
function acctUl(){
var scopes=[document.querySelector('ul.user-toolbar'),document];
for(var s=0;s<scopes.length;s++){var root=scopes[s];if(!root)continue;
// Log Out is the one entry present in every variant of this menu, so it is the primary anchor.
// Prefer a menu carrying BOTH signals — a sign-out entry AND this user's own profile link. Either
// alone can appear on some other dropdown; together they identify the account menu. Sign-out alone is
// the fallback (some variants show no profile link), and the profile link alone is the last resort.
var ls=root.querySelectorAll('ul.dropdown-menu'),soOnly=null;
for(var i=0;i<ls.length;i++){var u=ls[i];
if(u.id==='app-menu-list'||!hasSignOut(u))continue;
if(u.querySelector('a[href*="/portal/users/edit/profile/"]'))return u;
if(!soOnly)soOnly=u}
if(soOnly)return soOnly;
var a=root.querySelector('ul.dropdown-menu a[href*="/portal/users/edit/profile/"]');
var ul=a&&a.closest('ul.dropdown-menu');if(ul)return ul}
return null}
// The apps dropdown is the one menu with a stable id.
function appsUl(){return document.getElementById('app-menu-list')}
// MENU_NAMES (src/menus.ts) -> the element, in ONE place. The three appliers in the self bundle and the
// builder in the console bundle now resolve a menu the same way; two finders for one menu is how the
// builder would end up offering to hide an entry from an element nothing else touches.
function menuUl(n){return n==='apps'?appsUl():n==='account'?acctUl():n==='management'?mgmtUl():null}
function mgmtUl(){
// NS 45 gives the menu an id, the sibling of the Apps menu's app-menu-list (probe, 2026-11-30). Prefer it;
// the label match below stays for portals that predate it or rename the toggle.
var g=document.getElementById('admin-menu-list');if(g)return g;
var ts=document.querySelectorAll('a.dropdown-toggle[data-toggle="dropdown"]');
for(var i=0;i<ts.length;i++){var t=ts[i];
if(!/^management$/i.test((t.textContent||'').replace(/\s+/g,' ').trim()))continue;
// Bootstrap puts the menu either directly after the toggle or beside it inside the same <li>. Accept
// both rather than assume one: this markup is the vendor's, and it has changed before.
var n=t.nextElementSibling;
if(n&&n.tagName&&n.tagName.toLowerCase()==='ul'&&/dropdown-menu/.test(n.className||''))return n;
var li=t.closest&&t.closest('li');var u=li&&li.querySelector('ul.dropdown-menu');if(u)return u}
return null}
`;

const KIT_ADMIN_BODY = String.raw`
function get(k,r,d){
var j=tok();if(!j)return Promise.reject(new Error('auth'));
return fetch(B+'/flow?domain='+encodeURIComponent(d)+'&kind='+k+'&ref='+encodeURIComponent(r)+'&format=html',{headers:{Authorization:'Bearer '+j}}).then(function(x){if(!x.ok)throw new Error(x.status);return x.text()});
}
function resAct(){return !!_AF.orgStatus&&!!dom()&&!masq()}
function cfAud(){return !!_AF.callflow}
var _bnSkip=null;
function banner(){
if(!resAct())return;
var tb=document.querySelector('ul.user-toolbar');if(!tb)return;
if(document.getElementById('_svx_res'))return;
var d=dom();
if(d===_bnSkip||banner._p===d)return;
banner._p=d;
jget('/rapp/org?domain='+encodeURIComponent(d)).then(function(r){
banner._p=null;
if(document.getElementById('_svx_res'))return;
if(!r||(!r.active&&!r.eligible)){_bnSkip=d;return;}
// The app domain is domain-global (same for every user here, SSO or not), so showing it in the toolbar
// is a genuine at-a-glance fact rather than per-user detail. The toolbar is a fixed-height row with
// limited width, so when we spend room on the domain we buy it back with the SHORT label, and the
// domain itself truncates rather than pushing the row. Full value stays in the title.
var nm=(r.active&&r.appDomain&&_KC.labelShort)?_KC.labelShort:_KC.label;
var li=document.createElement('li');li.id='_svx_res';
var sp=document.createElement('span');sp.className='dropdown language-dropdown';
var ic=document.createElement('i');ic.className='icon icon-cloud';
sp.appendChild(ic);sp.appendChild(document.createTextNode(' '));
if(r.active){
var lnk=!!(r.orgId&&_KC.appBase);
var hf=lnk?_KC.appBase+'/account/en-US/#/orgs/'+encodeURIComponent(r.orgId)+'/dashboard':'';
// The DOMAIN carries the dashboard link now: it is the thing an operator clicks through on, and the
// status text is a statement rather than a destination. With no domain to hang it on the label takes the
// link back, so the dashboard never becomes unreachable just because the org has no domain to show.
var ld=lnk&&!r.appDomain;
var a=document.createElement(ld?'a':'span');a.style.fontWeight='bold';a.style.color='darkgreen';a.textContent=nm+' Active';
if(ld){a.href=hf;a.target='_blank';a.rel='noopener noreferrer'}
if(r.appDomain)a.title=_KC.label+' domain: '+r.appDomain;
sp.appendChild(a);
if(r.appDomain){sp.appendChild(document.createTextNode(': '));var dm=document.createElement(lnk?'a':'span');dm.textContent=r.appDomain;if(lnk){dm.href=hf;dm.target='_blank';dm.rel='noopener noreferrer'}
dm.title=_KC.label+' domain: '+r.appDomain;
dm.style.cssText='font-weight:400;color:#6b747c;max-width:13em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-block;vertical-align:bottom';
sp.appendChild(dm)}
// SSO is the SERVER's grade (r.sso): only it knows which service name is ours, so the client never
// compares the raw binding. Absent ⇒ an older server, and no pill at all beats a guessed one.
if(r.sso===true||r.sso===false){var pl=document.createElement('span');pl.textContent=r.sso===true?'NS SSO':'NS SSO off';
pl.title=r.sso===true?'Single sign-on with the PBX login is enabled for this domain':'Single sign-on is not bound for this domain — users sign in to the app with an emailed password';
pl.style.cssText='margin-left:6px;padding:0 4px;border-radius:3px;font-size:10px;line-height:14px;display:inline-block;vertical-align:middle;'+(r.sso===true?'color:darkgreen;background:#e6f4ea;border:1px solid #b7dfc2':'color:#6b747c;background:#f1f3f4;border:1px solid #d6dade');
sp.appendChild(pl)}
}else{
var lb=document.createElement('span');lb.style.fontWeight='bold';lb.style.cursor='default';lb.style.color='#c09853';
lb.textContent=nm+' Not Active';lb.title=nm+' not activated for this PBX domain';
sp.appendChild(lb);
}
li.appendChild(sp);tb.insertBefore(li,tb.firstChild);
}).catch(function(){banner._p=null;_bnSkip=d});
}
var UK='_svx_appcol';
function colOn(){try{return localStorage.getItem(UK)!=='0'}catch(e){return true}}
function colSet(v){try{localStorage.setItem(UK,v?'1':'0')}catch(e){}colApply()}
function colApply(){var on=colOn(),e=document.querySelectorAll('.svx-appcol');for(var i=0;i<e.length;i++)e[i].classList.toggle('hide',!on);var c=document.querySelector('.svx-appopt');if(c)c.checked=on}
function svdot(c){var s=document.createElement('span');s.style.cssText='display:inline-block;width:9px;height:9px;border-radius:50%;vertical-align:middle;margin-left:5px;background:'+c;return s}
function colFill(){var t=document.querySelectorAll('td.svx-appcol');for(var i=0;i<t.length;i++){var td=t[i],s=_uD[td.getAttribute('data-ext')],st='',ti='';if(s&&s.activated){st=s.presence||'offline';ti=s.label||'';if(s.devices)ti+=' · '+s.devices+' device'+(s.devices===1?'':'s');if(st==='offline'&&s.lastSeen){try{ti+=' · last seen '+new Date(s.lastSeen).toLocaleDateString()}catch(e){}}}var _h=s&&s.health&&s.health.flags&&s.health.flags.length?s.health:null;if(_h){ti=(ti?ti+' · ':'')+_h.flags.join(', ');if(_h.severity==='broken')st=st?st+' broken':'broken'}if(s&&s.warning){ti=(ti?ti+' · ':'')+'connection conflict';st=st?st+' broken':'broken'}else if(s&&s.connection){ti=(ti?ti+' · ':'')+s.connection}if(td.getAttribute('data-st')!==st){td.setAttribute('data-st',st);td.textContent='';if(st){var _b=st.indexOf('broken')!==-1;var _p=st.split(' ')[0];td.appendChild(document.createTextNode(_b?'⚠️':'📱'));td.appendChild(svdot(_b?'#d93025':_p==='active'?'#3ba55d':_p==='pbx'?'#e8930c':'#9aa0a6'))}}if(td.title!==ti)td.title=ti}}
function colMenu(){var o=document.querySelector('label.checkbox input[data-table="user"]'),m=o&&o.closest('label.checkbox').parentNode;if(!m||m.querySelector('.svx-appopt'))return;var l=document.createElement('label');l.className='checkbox';var c=document.createElement('input');c.type='checkbox';c.className='svx-appopt';c.checked=colOn();c.addEventListener('change',function(e){e.stopPropagation();colSet(c.checked)});l.appendChild(c);l.appendChild(document.createTextNode(' '+_KC.labelShort));m.appendChild(l)}
function colBuild(){var hr=document.querySelector('thead tr');if(!hr)return;var th=hr.querySelector('th.svx-appcol');if(!th){th=document.createElement('th');th.className='svapp-header svapp svx-appcol';th.textContent=_KC.labelShort;th.style.textAlign='center';var a=hr.querySelector('th.department-header')||hr.querySelector('th.department')||hr.lastElementChild;hr.insertBefore(th,a)}var j=[].indexOf.call(hr.children,th);var cbs=document.querySelectorAll('input.userChkBox[data-extension]');for(var i=0;i<cbs.length;i++){var tr=cbs[i].closest('tr');if(!tr||tr.querySelector('td.svx-appcol'))continue;var td=document.createElement('td');td.className='svapp svx-appcol';td.style.whiteSpace='nowrap';td.style.textAlign='center';td.setAttribute('data-ext',cbs[i].getAttribute('data-extension'));tr.insertBefore(td,tr.children[j]||null)}colFresh(th);colMenu();colApply();colFill()}
function colRemove(){var e=document.querySelectorAll('.svx-appcol,.svx-appopt');for(var i=0;i<e.length;i++){var n=e[i];if(n.classList.contains('svx-appopt')){var lb=n.closest('label');if(lb)lb.remove()}else n.remove()}}
var _uD={},_uAct=false,_uDom=null,_uOb=0,_uRaf=0,_uBusy=false,_uAge=null,_uT=0;
// Human age of the cached read. A silent wrong answer is worse than a visibly old one -- this column is
// deliberately served from a ~10-minute cache, so it says so rather than presenting stale activation
// state as current.
function ageTxt(s){if(s==null)return '';if(s<45)return 'just now';var m=Math.round(s/60);if(m<60)return m+'m ago';var h=Math.floor(m/60);return h+'h '+(m%60)+'m ago'}
// Server-reported age PLUS the time since we received it, so each RENDER shows the true age rather than
// whatever it was when the data arrived. It does not tick on its own -- colFresh runs from colBuild,
// which runs from the MutationObserver -- so on a page nobody touches the tooltip holds its last value.
function uAgeNow(){return _uAge==null?null:_uAge+Math.floor((Date.now()-_uT)/1000)}
// The 'force' argument sends the NEUTRAL ?refresh=1 -- these bytes are read in devtools by admins of a
// white-labeled deployment, so no vendor name goes in them (same reason the routes are /rapp/*). The
// server decides whether that caller may actually force a re-dig and coalesces it; a refused one simply
// reads the cache, so the worst a client can do by asking is get the same answer back.
function uFetch(d,force){
_uAct=false;_uD={};_uAge=null;_uBusy=true;
jget('/rapp/users?domain='+encodeURIComponent(d)+(force?'&refresh=1':'')).then(function(r){
_uAct=!!(r&&r.active);_uD=(r&&r.users)||{};_uAge=(r&&typeof r.age==='number')?r.age:null;_uT=Date.now();_uBusy=false;uSched()
}).catch(function(){_uAct=false;_uD={};_uAge=null;_uBusy=false;uSched()})}
// The age + refresh affordance on the column header. Re-applied on every render (colBuild runs from a
// MutationObserver), so the label tracks the data instead of the moment the header was created.
function colFresh(th){
var a=uAgeNow();
th.title=_KC.label+(a==null?'':' \u2014 data as of '+ageTxt(a));
var r=th.querySelector('a.svx-rfr');
if(!_AF.refresh){if(r)r.remove();return}
if(!r){r=document.createElement('a');r.className='svx-rfr';r.href='javascript:void(0)';r.textContent='\u27f3';
r.style.cssText='margin-left:6px;text-decoration:none;font-weight:normal;opacity:.6';
r.addEventListener('click',function(e){e.preventDefault();if(_uBusy||!_uDom)return;r.style.opacity='.25';uFetch(_uDom,true)});
th.appendChild(r)}
r.style.opacity=_uBusy?'.25':'.6';
r.title='Refresh '+_KC.label+' data'+(a==null?'':' (currently '+ageTxt(a)+')');
}
function uSched(){if(_uRaf)return;_uRaf=requestAnimationFrame(function(){_uRaf=0;try{usersCol()}catch(e){}})}
function usersCol(){
if(!/^\/portal\/users\/?($|index)/.test(location.pathname))return;
if(!_AF.userStatus){colRemove();return}
if(!_uOb){_uOb=1;new MutationObserver(uSched).observe(document.body,{childList:true,subtree:true})}
var d=dom();if(!d){colRemove();return}
if(_uDom!==d){_uDom=d;uFetch(d,false)}
if(_uBusy)return;
if(_uAct)colBuild();else colRemove();
}
function btn(lbl,kind,ref,d,tip,note){
var a=document.createElement('a');a.href='javascript:void(0)';a.className='helpsy';a.title=tip||'Call Flow Diagram';a.textContent='🔀';a.style.cssText='margin-right:6px;font-size:16px;line-height:1;vertical-align:middle;text-decoration:none';
a.addEventListener('click',function(e){e.preventDefault();a.style.opacity='.5';get(kind,ref,d).then(function(html){box('Call Flow Diagram — '+lbl,html,note)}).catch(function(err){alert('Call Flow unavailable: '+(err&&err.message?err.message:err))}).then(function(){a.style.opacity=''})});
return a;
}
function place(tr,el){var cell=tr.querySelector('td.action-buttons')||tr.lastElementChild;if(cell)cell.insertBefore(el,cell.firstChild)}
function inv(){
var rs=document.querySelectorAll('tr');
for(var i=0;i<rs.length;i++){var tr=rs[i];if(tr.dataset.svx)continue;
var cb=tr.querySelector('input.inventoryChkBox[data-sipnumber]');if(!cb)continue;
var mm=(cb.getAttribute('data-sipnumber')||'').match(/SIP(\d+)@/i);if(!mm)continue;
var d=cb.getAttribute('data-domain-owner')||dom();if(!d)continue;
tr.dataset.svx='1';place(tr,btn(cb.getAttribute('data-formatednumber')||mm[1],'did',mm[1],d));}
// Fallback anchor: the number's own edit link. The checkbox above is a RESELLER inventory-management
// affordance (bulk-assign between domains) and is absent for an Office Manager, so every row bailed on
// the first selector and no DID buttons rendered. The link is present in both views; rows the checkbox
// pass already claimed carry data-svx and are skipped here, so the reseller keeps data-domain-owner —
// which is authoritative when the owning domain isn't the one being viewed. SIP(\d+) yields the same
// ref as data-sipnumber, and the trailing path segment is the domain, matching byLink's (ref,domain).
byLink('a[href*="/portal/inventory/edit/phonenumber/"]',/\/inventory\/edit\/phonenumber\/SIP(\d+)@[^/]*\/([^/?#]+)/,'did');
}
function byLink(sel,re,kind){
var ls=document.querySelectorAll(sel);
for(var i=0;i<ls.length;i++){var a=ls[i],tr=a.closest('tr');if(!tr||tr.dataset.svx)continue;
var m=(a.getAttribute('href')||'').match(re);if(!m)continue;
tr.dataset.svx='1';place(tr,btn((a.textContent||'').trim()||m[1],kind,m[1],m[2]));}
}
function cq(){byLink('a[href*="/portal/callqueues/edit/"]',/\/callqueues\/edit\/(\d+)@([^/?#]+)/,'queue')}
function aa(){
byLink('a[href*="/portal/attendants/edit/"]',/\/attendants\/edit\/(\d+)@([^/?#]+)/,'attendant');
var ss=document.querySelectorAll('td.single-button audio source[src*="object=audio"]');
for(var i=0;i<ss.length;i++){var s=ss[i],tr=s.closest('tr');if(!tr||tr.dataset.svx)continue;
var src=s.getAttribute('src')||'',u=src.match(/[?&]user=(\d+)/),d=src.match(/[?&]domain=([^&]+)/);if(!u||!d)continue;
tr.dataset.svx='1';place(tr,btn(u[1],'attendant',u[1],d[1]));}
}
function aae(){
if(document.querySelector('a.svxaae'))return;
var bar=document.getElementById('navigation-subbar');if(!bar)return;
var s=document.querySelector('audio source[src*="object=audio"]'),src=s?(s.getAttribute('src')||''):'';
var u=src.match(/[?&]user=(\d+)/),d=src.match(/[?&]domain=([^&]+)/),ext=u?u[1]:null;
if(!ext){var q=document.querySelectorAll('span.uneditable-input');for(var k=0;k<q.length;k++){var t=(q[k].textContent||'').trim();if(/^\d{3,6}$/.test(t)){ext=t;break}}}
var domn=d?d[1]:dom();if(!ext||!domn)return;
var name=(document.querySelector('input[name="data[Attendant][name]"]')||{}).value;
var a=btn(name||ext,'attendant',ext,domn,'Call Flow Diagram (last saved state)','reflects last saved configuration');
a.className='btn subbar-btn helpsy svxaae';
var ic=(document.getElementById('pageRefresh')||bar).querySelector('i');
a.style.cssText='text-decoration:none;line-height:1;vertical-align:middle;font-size:'+(ic?(parseFloat(getComputedStyle(ic).fontSize)+2):16)+'px';
bar.appendChild(a);
}
function usr(){
var cbs=document.querySelectorAll('input.userChkBox[data-extension]');
for(var i=0;i<cbs.length;i++){var cb=cbs[i],tr=cb.closest('tr');if(!tr||tr.dataset.svx)continue;
var ext=cb.getAttribute('data-extension'),d=cb.getAttribute('data-domain')||dom();if(!ext||!d)continue;
tr.dataset.svx='1';place(tr,btn(cb.getAttribute('data-username')||ext,'user',ext,d));}
}
function usredit(){
if(document.querySelector('a.svxue'))return;
var bar=document.getElementById('navigation-subbar');if(!bar)return;
var masqb=bar.querySelector('.subbar-btn-masq[data-href*="/mask/"]');if(!masqb)return;
var m=(masqb.getAttribute('data-href')||'').match(/(\d+)@([^/?#]+)/);if(!m)return;
var ct=masqb.getAttribute('data-confirm-title')||'',nm=(ct.match(/Masquerade as (.+?)\??$/)||[])[1]||m[1];
var a=btn(nm,'user',m[1],m[2],'Call Flow Diagram (last saved state)','reflects last saved configuration');
a.className='btn subbar-btn helpsy svxue';
var ic=(document.getElementById('pageRefresh')||masqb).querySelector('i');
a.style.cssText='text-decoration:none;line-height:1;vertical-align:middle;font-size:'+(ic?(parseFloat(getComputedStyle(ic).fontSize)+2):16)+'px';
bar.appendChild(a);
}
function resList(){return !!_AF.orgList&&!masq()}
var _rtMap=null,_rtBusy=false;
function rtTable(){return document.querySelector('table.fixed-table-header')}
function rtHeader(){var t=rtTable();if(!t)return;var hrs=t.querySelectorAll(':scope > thead > tr');for(var i=0;i<hrs.length;i++){var hr=hrs[i];if(hr.querySelector('th.svx-rtcol'))continue;var after=hr.children[1];if(!after)continue;var th=document.createElement('th');th.className='svx-rtcol';th.textContent=_KC.labelShort;th.style.textAlign='center';hr.insertBefore(th,after)}}
function rtFill(){var t=rtTable();if(!t||!_rtMap)return;var rows=t.querySelectorAll(':scope > tbody > tr');for(var i=0;i<rows.length;i++){var tr=rows[i];if(tr.querySelector('td.svx-rtcol'))continue;var dc=tr.children[1];if(!dc)continue;var la=tr.children[0]&&tr.children[0].querySelector('a');var d=la?(la.textContent||'').trim().toLowerCase():'';var td=document.createElement('td');td.className='svx-rtcol';td.style.textAlign='center';td.style.whiteSpace='nowrap';var e=(d&&Object.prototype.hasOwnProperty.call(_rtMap,d))?_rtMap[d]:null,el;if(e){if(_KC.appBase){el=document.createElement('a');el.href=_KC.appBase+'/account/en-US/#/orgs/'+encodeURIComponent(e.orgId)+'/dashboard';el.target='_blank';el.rel='noopener noreferrer';el.style.textDecoration='none'}else{el=document.createElement('span')}el.style.fontSize='16px';if(e.appDomain)el.title='App Domain: '+e.appDomain;el.textContent='☁'}else{el=document.createElement('span');el.textContent='–';el.style.color='#9aa0a6'}td.appendChild(el);tr.insertBefore(td,dc)}}
// rtFill SKIPS any row that already carries a cell, so a forced re-read must drop the old cells or the
// new map lands in memory and nothing on screen changes. Cells only -- the header stays, so the column
// never briefly loses its th and misaligns the row above.
function rtClear(){var e=document.querySelectorAll('td.svx-rtcol');for(var i=0;i<e.length;i++)e[i].remove()}
// force=true re-reads the org list with the server-side directory re-dig (?refresh=1) instead of serving the
// per-page-load memo, and repaints. On a FORCED read that fails we keep the map we already had: blanking a
// good column to '–' would report every domain as not enabled, which is worse than showing it a minute old.
function domCol(force){if(_rtMap&&!force){rtHeader();rtFill();return}if(_rtBusy)return;_rtBusy=true;jget('/rapp/orgs'+(force?'?refresh=1':'')).then(function(r){_rtMap=(r&&r.enabled)||{}}).catch(function(){if(!_rtMap)_rtMap={}}).then(function(){_rtBusy=false;if(force)rtClear();rtHeader();rtFill();var t=rtTable(),tb=t&&t.querySelector(':scope > tbody');if(tb&&!tb._svxRt){tb._svxRt=1;new MutationObserver(function(){rtFill()}).observe(tb,{childList:true})}})}
// The portal's OWN table-reload button (#pageRefresh, present on both the domains and users lists) reloads
// the NS table in place. Piggyback a forced re-read of our data on it, because otherwise the only refresh
// control lives INSIDE the app column -- which is not drawn for a domain that has no org yet, i.e. exactly
// the domain someone is refreshing after enabling one.
//
// Delegated in the CAPTURE phase off document so it survives the portal re-creating the button during its
// own redraw, and needs no ordering against page load. It never interferes with the NS refresh this button
// exists for: no preventDefault, no stopPropagation, and its own failure is swallowed.
function pgRefresh(){
if(pgRefresh._on)return;pgRefresh._on=1;
document.addEventListener('click',function(e){
var t=e.target;if(!t||!t.closest||!t.closest('#pageRefresh'))return;
// Forcing a fleet-wide re-dig is gated on the same key the route enforces. A caller without it would be
// refused server-side, so asking is pointless -- their click stays an ordinary NS table reload.
if(!_AF.refresh)return;
try{
if(/^\/portal\/domains\/?($|index)/.test(location.pathname)){if(resList())domCol(true)}
// The SAME call the column's own refresh control makes -- one intent, one code path, so the two controls
// cannot drift. uFetch runs even when the domain resolves to no org, which is what lets the column APPEAR
// here rather than only refreshing one that is already drawn.
else if(/^\/portal\/users\/?($|index)/.test(location.pathname)){if(_AF.userStatus&&_uDom)uFetch(_uDom,true)}
}catch(x){}
},true);
}
// Pending-change flag: set when WE trigger an activate/deactivate (Save or force); consumed once on the
// reloaded page so it polls-until-flip. Keyed to this ext/domain and expires in 30s.
// NB: this portal patches Date.now() to return a Date-like (JSON-serialized as an ISO string), so use
// new Date().getTime() for a reliable number and parse p.t tolerantly (number OR ISO string).
function setPend(d,ext,want){try{localStorage.setItem('_svxPend',JSON.stringify({d:d,e:ext,w:want,t:new Date().getTime()}))}catch(e){}}
function getPend(d,ext){try{var raw=localStorage.getItem('_svxPend');if(!raw)return null;localStorage.removeItem('_svxPend');var p=JSON.parse(raw);var age=new Date().getTime()-new Date(p.t).getTime();if(p&&p.d===d&&p.e===ext&&age<30000)return !!p.w}catch(e){}return null}
// Poll the live status until it matches the wanted state, then call cb ONCE. Two-phase schedule: every
// ~300ms for the first 3s, then ~1s out to a 10s cap — a slow write (device + app user) still resolves.
// cb always fires exactly once (incl. a hard cap), so the UI never sits on "Loading" forever.
// NB: this portal patches Date.now(); use new Date().getTime().
function pollUntil(d,ext,want,cb){
var t0=new Date().getTime(),fired=false;
function el(){return new Date().getTime()-t0}
function fin(r){if(fired)return;fired=true;try{cb(r)}catch(e){}}
function nap(){return el()<3000?300:1000}
setTimeout(function(){fin(null)},10500);
(function tick(){if(fired)return;jget('/rapp/user?domain='+encodeURIComponent(d)+'&ext='+encodeURIComponent(ext)+'&fresh=1&poll=1').then(function(r2){if(fired)return;var now=!!(r2&&r2.status&&r2.status.activated);if(now===want||el()>=10000){fin(r2)}else{setTimeout(tick,nap())}}).catch(function(){if(fired)return;if(el()>=10000){fin(null)}else{setTimeout(tick,nap())}})})()
}
function profExt(){try{
// The profile page's OWN extension is authoritative for WHOSE profile this is — derive it from the URL
// segment, then the form, FIRST. window.sub_user (the masqueraded identity) is only a fallback for a
// self-profile page that carries no ext (e.g. My Account under masquerade). Using it first made an OM
// who masqueraded and then opened ANOTHER user's profile read/activate/reset THEMSELVES (1042 vs 1045).
var seg=decodeURIComponent((location.pathname.split('/').pop()||''));var m=seg.match(/^([^@]+)@/);if(m)return m[1];
var q=document.querySelectorAll('span.uneditable-input');for(var k=0;k<q.length;k++){var t=(q[k].textContent||'').trim();if(/^\d{3,6}$/.test(t))return t}
if(masq())return window.sub_user!=null?(''+window.sub_user):'';
}catch(e){}return ''}
// Where the App Status block goes: directly before the Profile tab's "Caller ID Information" fieldset.
// No anchor => no block. NS 45 split the profile into Profile and Security tabs that load as separate
// pages, both under .profile-panel-main; the old append-to-panel fallback put a second copy below the
// Security tab's Save bar, and hookSave bound that Save too. Saying less on an unrecognised page beats
// guessing where to write.
function actAnchor(panel){var lgs=panel.querySelectorAll('legend');for(var i=0;i<lgs.length;i++){if(/caller id/i.test(lgs[i].textContent||'')){var a=lgs[i].closest('fieldset')||lgs[i];return a.parentNode?a:null}}return null}
// On Save we only RECORD the intent (a cross-origin POST fired during the Save reload gets cancelled).
// The reloaded page (stable, no navigation) fires the actual write via jpost — see actSection phase 2.
function actSave(d,ext,on){setPend(d,ext,on)}
// Bound once per page load; reads the CURRENT toggle by id at click time (the section may be rebuilt by a
// poll, replacing the checkbox element) + its data-init, so it never goes stale.
function hookSave(d,ext){
function bind(b){if(b&&!b._svxSv){b._svxSv=1;b.addEventListener('click',function(){try{var c=document.getElementById('_svx_act_tgl');if(!c||c.disabled)return;if(c.checked!==(c.getAttribute('data-init')==='1'))actSave(d,ext,c.checked)}catch(e){}})}}
var s=document.querySelector("input.saveBtn[type='submit']");if(s){bind(s);return}
var bs=document.querySelectorAll('button,input[type="submit"],a.btn');
for(var i=0;i<bs.length;i++){var b=bs[i],t=(b.textContent||b.value||'').trim();if(/^save$/i.test(t))bind(b)}
}
// Pending-submission placeholder: we just Saved a change; show "Loading status…" (not the stale cached
// value) while the write + poll resolve, then rebuild with the true status.
function actLoading(panel,d,ext,r,pend){
var fs=document.createElement('div');fs.id='_svx_act';fs.style.marginTop='20px';
var lg=document.createElement('legend');lg.textContent=_KC.label+' Status';fs.appendChild(lg);
var cl=document.createElement('label');cl.className='control-label';cl.textContent='Status';
var cc=document.createElement('div');cc.className='controls';
var wc=document.createElement('label');wc.className='checkbox';
var sp=document.createElement('span');sp.textContent='Loading updated activation status…';sp.style.cssText='color:#888;font-style:italic';
wc.appendChild(sp);cc.appendChild(wc);
fs.appendChild(cl);fs.appendChild(cc);
var anchor=actAnchor(panel);if(!anchor)return;anchor.parentNode.insertBefore(fs,anchor);
hookSave(d,ext);
function done(r2){rebuildAct(panel,d,ext,r2?{active:r2.active,status:r2.status,eligibility:r&&r.eligibility,hasEmail:r&&r.hasEmail}:r)}
jpost('/rapp/activate',{domain:d,ext:ext,activate:pend}).then(function(){pollUntil(d,ext,pend,done)}).catch(function(){done(null)});
}
// One-shot outcome of a repair, shown by the NEXT render of this user's block: a repair ends in
// rebuildAct, which throws the old block away, so a note written into it would vanish with it.
var _repNote=null;
function actSection(panel,d,ext,r,noRefresh){
if(document.getElementById('_svx_act'))return;
// No app org bound to this domain ⇒ render NOTHING. On /rapp/user, active means "org present" (NOT
// "user activated"), so a domain that doesn't run the app was still getting a full App Status block
// reading "Inactive" — an app it cannot have, offered to whoever could see the profile. A degraded
// org read lands here too, which is the right way to fail: say less rather than claim a state.
if(!r||!r.active)return;
if(!noRefresh){var _p=getPend(d,ext);if(_p!==null&&(!!(r&&r.status&&r.status.activated))!==_p){actLoading(panel,d,ext,r,_p);return}}
var active=!!(r&&r.status&&r.status.activated),canAct=!!_AF.activate,canReset=!!_AF.resetPassword;
// Only when we KNOW it will provision: a not-activated user whose app-access mode resolved to 'sso'
// means SSO is on AND create-on-login is enabled AND they're eligible (see resolveAppAccess). Absent
// projection / any other mode ⇒ leave a plain 'Inactive'.
var willAuto=!!(r&&r.appAccess&&r.appAccess.mode==='sso'&&!active);
var fs=document.createElement('div');fs.id='_svx_act';fs.style.marginTop='20px';
var lg=document.createElement('legend');lg.textContent=_KC.label+' Status';fs.appendChild(lg);
var cl=document.createElement('label');cl.className='control-label';cl.textContent='Status';
var cc=document.createElement('div');cc.className='controls';
var wc=document.createElement('label');wc.className='checkbox';
var chk=document.createElement('input');chk.type='checkbox';chk.id='_svx_act_tgl';chk.checked=active;chk.setAttribute('data-init',active?'1':'0');var init=active;
var st=document.createElement('span');st.style.fontWeight='bold';st.style.marginLeft='8px';
function setL(){if(chk.checked){st.textContent=(chk.checked===init)?'Activated':'Activate on Save (creates and emails a new password)';st.style.color='green'}else if(chk.checked===init){st.textContent=willAuto?'Inactive (will auto-activate on login)':'Inactive';st.style.color=''}else{st.textContent='Deactivate on Save (reactivation creates and emails a new password)';st.style.color='#c0392b'}}
setL();
var hasEmail=(r&&typeof r.hasEmail==='boolean')?r.hasEmail:null;
var elig=r&&r.eligibility,dis=false,tip='',showForce=false;
if(!canAct){dis=true;tip='Contact an administrator to change this.'}
else if(masq()){dis=true;tip='Cannot change activation while masquerading.'}
else if(hasEmail===false&&!active){dis=true;tip='An email address is required to activate.'}
else if(!active&&elig&&!elig.activatable){dis=true;tip=(elig.reasons&&elig.reasons.length)?elig.reasons.join('; '):'This user is not eligible for activation.';if(elig.tier==='soft'&&_isRes())showForce=true}
if(dis){chk.disabled=true;wc.style.opacity='.6';st.style.opacity='.6';wc.title=tip}
chk.addEventListener('change',setL);
wc.appendChild(chk);wc.appendChild(st);cc.appendChild(wc);
// Repair: recreate the <ext><suffix> device and fix the app record in place (the server recreates the
// record only if a read-back shows the fix did not take). Reseller-only by default; the route enforces
// ringotel.repair on its own, so hiding the button is presentation, not the gate. Only for an ACTIVATED
// user -- activation itself stays with the checkbox. Orange outline when the health check calls it broken.
if(_AF.repair&&_isRes()&&active){
var pb=document.createElement('button');pb.type='button';pb.className='btn btn-default';pb.textContent='Repair '+_KC.label;pb.style.cssText='display:block;margin-top:8px';
if(r&&r.status&&r.status.health&&r.status.health.severity==='broken')pb.style.border='1px solid #e8930c';
var pw=document.createElement('span');pw.style.display='block';
if(masq()){var ptip='Cannot repair while masquerading.';pb.disabled=true;pb.title=ptip;pw.title=ptip;pw.style.opacity='.6'}
pb.addEventListener('click',function(){if(!confirm('Repair '+_KC.label+' for this user? The app disconnects for a moment while its device is recreated.'))return;pb.disabled=true;pb.textContent='Repairing…';
jpost('/rapp/repair',{domain:d,ext:ext}).then(function(x){
var t=x.record==='recreated'?'Repaired: device and record recreated.':'Repaired: device recreated, record updated.';
if(x.emailed)t+=' A new app password was emailed.';
var bad=!!x.duplicateRemains||x.verified===false;
if(x.duplicateRemains)t+=' A duplicate record could not be removed.';
if(x.verified===false)t+=' The record could not be confirmed. Check it before the user signs in.';
_repNote={ext:ext,text:t,bad:bad};rebuildAct(panel,d,ext,r)
}).catch(function(e){var b=e&&e.body,c=b&&b.code,s=e&&e.status;
// Fixed panel text chosen by status/code. The server's message names the vendor and internals; it stays
// in the response for whoever reads the network log, never on the page (same rule as Reset's text).
var m=c==='vendor-brick'?'This app record cannot be edited. Contact the app provider to remove it.'
:c==='partial'?'Repair did not finish. Run Repair again.'
:c==='inactive'?"This user's app is not active. Use the activation checkbox."
:s===409?'This user has more than one app record with the same sign-in, so Repair cannot choose one.'
:s===404?'No app record was found for this user.'
:s===403?'This user is not eligible for the app, or you cannot repair it.'
:'Repair failed.';
if(c==='partial'){_repNote={ext:ext,text:m,bad:true};rebuildAct(panel,d,ext,r);return}
pb.disabled=c==='vendor-brick';pb.textContent='Repair '+_KC.label;
var bn=document.createElement('div');bn.style.cssText='font-size:12px;margin-top:6px;color:#c0392b';bn.textContent=m;pw.appendChild(bn)})});
pw.appendChild(pb);cc.appendChild(pw);
}
if(_repNote&&_repNote.ext===ext){var rn=document.createElement('div');rn.style.cssText='font-size:12px;margin-top:6px;color:'+(_repNote.bad?'#c0392b':'#3a7d3a');rn.textContent=_repNote.text;cc.appendChild(rn);_repNote=null}
// Shown while masquerading, but DISABLED — matching the activation checkbox above rather than
// vanishing. Two reasons it must not just disappear: a control that silently absents itself reads as
// "this user cannot be reset" instead of "you cannot do this from here", and under a mask the NS read
// can come back narrowed, so hasEmail is absent because the address is UNREADABLE, not unset — the
// 'requires an email' wording below would be an outright wrong explanation. Mask check therefore comes
// FIRST, and only an explicit hasEmail===false blocks. hasEmail comes from /rapp/user's NS record, not
// the page: NS 45 moved the editable email inputs to the Security tab, so a scrape of the Profile tab
// read every user as having no email.
if(canReset&&active){
var rb=document.createElement('button');rb.type='button';rb.className='btn btn-default';rb.textContent='Reset '+_KC.label+' Password';rb.style.cssText='display:block;margin-top:8px';
// The tooltip goes on a WRAPPER, not on the button: a disabled control receives no mouse events, so its
// own title never renders. Same trick the activation checkbox uses (title on the enclosing label, not on
// the disabled input) — without it the greyed button would explain nothing on hover.
var rw=document.createElement('span');rw.style.display='block';var rtip='';
if(masq()){rtip='Cannot reset the password while masquerading.'}
else if(hasEmail===false){rtip='An email address is required.'}
if(rtip){rb.disabled=true;rb.title=rtip;rw.title=rtip;rw.style.opacity='.6'}
rb.addEventListener('click',function(){if(!confirm('Reset the '+_KC.label+' password and email a new one to the user?'))return;rb.disabled=true;rb.textContent='Resetting…';jpost('/rapp/resetPassword',{domain:d,ext:ext}).then(function(){rb.textContent='Password reset — emailed'}).catch(function(){rb.textContent='Reset failed';rb.disabled=false})});
rw.appendChild(rb);cc.appendChild(rw);
}
if(showForce){
var fb=document.createElement('button');fb.type='button';fb.textContent='Force-activate App';fb.title=tip;
fb.style.cssText='display:block;margin-top:8px;background:#f5f5f5;color:#333;border:1px solid #e8930c;border-radius:4px;padding:4px 10px;cursor:pointer';
fb.addEventListener('click',function(){if(!confirm('Force-activate '+_KC.label+' for this user, overriding the exclusion?'))return;fb.disabled=true;fb.textContent='Activating…';jpost('/rapp/activate',{domain:d,ext:ext,activate:true,force:true}).then(function(){pollUntil(d,ext,true,function(r2){if(r2&&r2.status&&r2.status.activated){rebuildAct(panel,d,ext,{active:r2.active,status:r2.status,eligibility:r&&r.eligibility,hasEmail:r&&r.hasEmail})}else{fb.textContent='Activated — reload to refresh'}})}).catch(function(e){fb.disabled=false;fb.textContent='Force-activate App';alert('Force-activate failed: '+(e&&e.message?e.message:e))})});
cc.appendChild(fb);
}
// Which app connection this record sits on -- an operator looking at a user who cannot sign in needs
// this before anything else makes sense. A conflict (records on two DIFFERENT connections) reads as a
// problem, same red as the disabled-control messaging above; a plain connection name is neutral info.
if(r&&r.status&&(r.status.warning||r.status.connection)){
var cn=document.createElement('div');cn.style.cssText='font-size:12px;margin-top:6px;color:'+(r.status.warning?'#c0392b':'#6b747c');
cn.textContent=r.status.warning?'Connection conflict — this extension has records on more than one connection.':'Connection: '+r.status.connection;
cc.appendChild(cn);
}
fs.appendChild(cl);fs.appendChild(cc);
// User-visible app sign-in message — the SAME projection + verbiage the user sees (r.appAccess from
// /rapp/user, rendered via the shared aaModel), so the operator sees a masqueraded copy. Gated on
// ringotel.profileAppAccess. Absent when the write-poll reconstructs r (r.appAccess dropped) ⇒ hidden
// until reload rather than showing a stale message.
if(_AF.profileAppAccess&&r&&r.appAccess&&r.appAccess.present){var aa=r.appAccess,AL=_KC.label;
var hd=document.createElement('div');hd.textContent='User-visible '+AL+' sign-in message:';
hd.style.cssText='margin-top:12px;font-size:11px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:#8a9199';
// Align with the form's value column (.controls indents past the label column), and frame the message
// in a light border so it reads as "the user's own view", distinct from the operator's controls above.
var actl=document.createElement('div');actl.className='controls';actl.appendChild(hd);
var abox=document.createElement('div');abox.style.cssText='display:inline-block;border:1px solid #d5d9dd;border-radius:5px;padding:9px 12px;background:#fafbfc;min-width:240px;margin-top:4px';
var awrap=document.createElement('div');awrap.style.cssText='display:grid;gap:10px;text-align:left';
var amdl=aaModel(aa,AL);
if(amdl.signable){amdl.fields.forEach(function(f){var dd=document.createElement('div');
var kk=document.createElement('div');kk.textContent=f.k;kk.style.cssText='font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:#8a9199';
var vr=document.createElement('div');vr.style.cssText='display:flex;align-items:center;gap:6px;margin-top:1px';
var vv=document.createElement('span');vv.textContent=f.v;vv.style.cssText='font-size:13.5px;color:#1a1d21;word-break:break-all';vr.appendChild(vv);
if(f.copy&&f.v)vr.appendChild(copyBtn(f.v,f.k));
dd.appendChild(kk);dd.appendChild(vr);
if(f.hint){var hh=document.createElement('div');hh.textContent=f.hint;hh.style.cssText='font-size:12px;margin-top:2px;color:'+(f.warn?'#8a6d3b':'#6b747c');dd.appendChild(hh)}
awrap.appendChild(dd)})}
else if(amdl.advisory){var av=document.createElement('div');av.textContent=amdl.advisory.t;av.style.cssText='font-size:12.5px;color:#8a6d3b';awrap.appendChild(av)}
abox.appendChild(awrap);
var adv=document.createElement('div');adv.style.cssText='display:flex;gap:12px;flex-wrap:wrap;margin-top:8px';aaDownloads(adv,true);if(adv.children.length)abox.appendChild(adv);
actl.appendChild(abox);fs.appendChild(actl)}
var anchor=actAnchor(panel);if(!anchor)return;anchor.parentNode.insertBefore(fs,anchor);
hookSave(d,ext);
}
// After a write settles, re-read the section from /rapp/user (non-fresh: the activate/reset write
// invalidated the org-users cache, so this returns the TRUE post-write status AND the app-access
// projection). Gives the operator the updated user-visible message without a page reload; on a read
// failure it falls back to the reconstructed r (status only, no message — the pre-fix behavior).
function rebuildAct(panel,d,ext,fallback){
function show(rr){var s=document.getElementById('_svx_act');if(s)s.remove();actSection(panel,d,ext,rr,true)}
jget('/rapp/user?domain='+encodeURIComponent(d)+'&ext='+encodeURIComponent(ext)).then(show,function(){show(fallback)})}
var _actSched=false;
function profileActivation(){
if(!_AF.profileStatus)return;
if(_actSched||document.getElementById('_svx_act'))return;
var panel=document.querySelector('.profile-panel-main');if(!panel)return;
var d=dom();if(!d)return;var ext=profExt();if(!ext)return;
if(!actAnchor(panel))return;
_actSched=true;
// FRESH on load, not cached. The cached org-user list is ~10 minutes old and is invalidated only by
// OUR OWN writes -- so a plain reload, or any change made elsewhere (in the Ringotel admin, or by the
// SSO worker provisioning a user on first login), showed the pre-change state here for up to the TTL.
// Bounded cost: one getUsers per profile view, which is precisely the page where someone is mid-change.
// The bulk users LIST deliberately stays cached; it gets a visible age + refresh control instead.
// poll=1 is NOT set, so the eligibility + app-access reads still happen -- see the two flags in
// worker.ts's /rapp/user route.
jget('/rapp/user?domain='+encodeURIComponent(d)+'&ext='+encodeURIComponent(ext)+'&fresh=1').then(function(r){_actSched=false;actSection(panel,d,ext,r)}).catch(function(){_actSched=false});
}
// ── The portal's own domain-record controls: create, edit, delete ────────────────────────────────────
//
// Gated REMOVAL, which inverts two habits that hold everywhere else in this bundle.
//
// 1. There is no route of ours behind these. The portal's forms post to the NetSapiens core and we are
//    not in that path, so removing a control removes the way in, not the ability. Never describe this as
//    a permission.
// 2. It therefore fails OPEN. A renamed class or id means the control stays, and a quiet page is not
//    evidence the removal ran. That is the honest trade for touching DOM we do not own, and it is why
//    the click guard below exists: it does not depend on having found the node.
//
// THE domain-record predicate. The second argument is the domain the control would act on -- available
// on every one of them, since each control's href carries it. It is ignored today: the gates are
// reader-side only. It is threaded through anyway so that per-domain targeting, when it comes, lands in
// this function alone instead of in every call site. A bare _AF.domainEdit read at each call site would
// have to be torn out.
// (No backticks anywhere below: this whole body is a template literal, and one would end it.)
function mayDomain(flag,d){return !!_AF[flag]}
// Is there anything for this reader to do at all? Today that is "any of the three flags is off". When
// per-domain targeting lands it must ALSO be true whenever a narrowing exists for this reader, or these
// surfaces will skip work they need -- which is why it is a function beside mayDomain rather than an
// inline check at each call site, where the second half would have to be remembered three times.
function domAny(){return !(_AF.domainCreate&&_AF.domainEdit&&_AF.domainDelete)}
// href -> [flag, domain] for the two row controls. One regex, so the click guard and the removal cannot
// disagree about which verb a link is.
function domVerb(href){var m=String(href||'').match(/\/portal\/domains\/(edit|delete)\/([^/?#]+)/);return m?[m[1]==='edit'?'domainEdit':'domainDelete',m[2]]:null}
// WHERE a control keeps its target, which is not one place. The row controls are anchors carrying an
// href; the context bar's Edit Domain is a BUTTON with no href at all, whose target sits in
// data-modal-path and is opened by the portal's own handler rather than by loadModal. Reading both here
// is what lets one selector list and one decoder cover both shapes -- and it is why the click guard,
// which was written for hrefs, does not quietly skip the bar.
function domHref(el){return (el&&(el.getAttribute('href')||el.getAttribute('data-modal-path')))||''}
// Every control that opens a domain-record form, in either shape. One list, shared by the removal and
// the click guard, so the two cannot come to disagree about what counts.
var DOM_SEL='a[href*="/portal/domains/edit/"],a[href*="/portal/domains/delete/"],[data-modal-path*="/portal/domains/edit/"],[data-modal-path*="/portal/domains/delete/"]';
function domDrop(el){if(el&&el.parentNode)el.parentNode.removeChild(el)}
// The domains list. Add Domain carries a literal id (no domain mangling), so it is the one stable
// selector here; the row controls are matched on class AND href, since the edit/delete classes alone are
// generic enough to exist elsewhere in a portal we do not control.
function domList(){
if(!domAny())return;
if(!mayDomain('domainCreate',null))domDrop(document.getElementById('ButtonAddDomainWriteDomain'));
var as=document.querySelectorAll('td.action-buttons a.edit[href*="/portal/domains/edit/"],td.action-buttons a.delete[href*="/portal/domains/delete/"]');
for(var i=0;i<as.length;i++){var a=as[i],v=domVerb(a.getAttribute('href'));if(v&&!mayDomain(v[0],v[1]))domDrop(a)}
}
// ⚠️ THE REMOVAL HAS TO OUTLIVE run()'s OBSERVER, and outlive the table itself.
//
// run()'s shared observer disconnects after 8 seconds. This list sorts and paginates long after that, so
// without something persistent every removed control comes back. An observer keyed to the tbody found at
// install time is not enough either: a filter or a soft navigation can replace the TABLE rather than its
// rows, which orphans it silently -- and the controls that come back are anchors, which can be opened by
// a middle click that the click guard's click listener never sees.
//
// So watch the document, which cannot be replaced out from under us; rAF-throttle it, as run() does; and
// install it ONLY for a reader who is denied something, so nobody else pays for it. It converges: the
// only mutations it causes are removals, and a second pass finds nothing left to remove.
function domWatch(){
if(!domAny()||domWatch._on)return;domWatch._on=1;
var raf=0;
new MutationObserver(function(){
if(raf)return;
raf=requestAnimationFrame(function(){raf=0;try{domList();domBar()}catch(e){}});
}).observe(document.documentElement,{childList:true,subtree:true});
}
// The domain-context bar ("You are viewing the ... domain") carries an Edit Domain button, on a page
// that is not the domains list -- /portal/home while managing a domain, among others. Two passes,
// because the button declares its target but a portal that differs may not.
function domBar(){
// Precise first: it names its own target in data-modal-path, so this is the SAME decision the row
// controls get, made on the same data, and it carries the domain for when targeting is per-domain.
var bs=document.querySelectorAll('[data-modal-path*="/portal/domains/edit/"]');
for(var i=0;i<bs.length;i++){var v=domVerb(domHref(bs[i]));if(v&&!mayDomain(v[0],v[1]))domDrop(bs[i])}
// Then the LABEL, the technique menus.ts uses for the Management dropdown. Deliberately NOT scoped to
// the container the button sits in today: the only case this pass exists for is a portal whose markup
// differs, and in that case the container is exactly as likely to have been renamed as the button.
if(mayDomain('domainEdit',dom()))return;
var cs=document.querySelectorAll('a.btn,button.btn');
for(var j=0;j<cs.length;j++){if(/^edit domain$/i.test((cs[j].textContent||'').trim()))domDrop(cs[j])}
}
// The second line, and the one that does not depend on having FOUND the control. Every one of them
// opens its form on click -- the row controls and Add Domain through the portal's loadModal(...), the
// context bar through its own NSDomainSettings handler -- so refusing the click refuses the form,
// including on a control we failed to remove or one the portal redrew between observer callbacks.
//
// Refusing the click, not patching the handler. Replacing NSDomainSettings.clickedSettingsButton would
// cover a programmatic call this cannot, and would cost far more than it buys: that function's name says
// "settings button", not "domain edit", so we would be sitting in the path of portal behaviour we do not
// understand, on every click that uses it, with our mistakes breaking the portal for everyone rather
// than only declining something for one reader. It would also lose silently if the portal defined or
// redefined the object after us. Neither is worth it for a guardrail that cannot enforce anything
// anyway -- a patched function is exactly as reversible from a console as a removed node.
//
// Capture phase on document, so it runs before the inline onclick and before the delegated Bootstrap
// modal handler, and needs no ordering against page load. It acts ONLY on a denied verb: every other
// click, including the Manage dropdown sharing that cell, passes through untouched.
function domClicks(){
if(!domAny())return; // nothing is denied for this reader -- do not put a listener on every click
if(domClicks._on)return;domClicks._on=1;
function guard(e){
try{
var t=e.target;if(!t||!t.closest)return;
var flag=null,d=null,a=t.closest(DOM_SEL);
if(a){var v=domVerb(domHref(a));if(v){flag=v[0];d=v[1]}}
else if(t.closest('#ButtonAddDomainWriteDomain'))flag='domainCreate';
if(!flag||mayDomain(flag,d))return;
// stopImmediatePropagation as well as stopPropagation: the latter never silences another listener on
// THIS node, and document is a node anything may listen on. No such listener exists in the portal we
// captured, so this is hardening rather than a fix -- but it costs nothing and the alternative is
// relying on a property of someone else's code that nothing here can hold still.
e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();
}catch(x){}
}
// BOTH events. The row controls are anchors, and a middle click or a "open in new tab" opens one without
// ever firing a click event -- preventDefault on click does not stop that, and the form it opens is the real
// one. auxclick is where a middle click's default action lives, so it is where it can be refused.
document.addEventListener('click',guard,true);
document.addEventListener('auxclick',guard,true);
}
var F=[
{p:/^\//,m:banner},
{p:/^\/portal\/inventory/,m:inv,a:cfAud},
{p:/^\/portal\/callqueues/,m:cq,a:cfAud},
{p:/^\/portal\/attendants\/edit/,m:aae,a:cfAud},
{p:/^\/portal\/attendants\/?($|index)/,m:aa,a:cfAud},
{p:/^\/portal\/users\/?($|index)/,m:usr,a:cfAud},
{p:/^\/portal\/users\/?($|index)/,m:usersCol},
{p:/^\/portal\/(users|answerrules|phones)/,m:usredit,a:cfAud},
{p:/^\/portal\/domains\/?($|index)/,m:domCol,a:resList},
// The domain-record controls. No activation gate on any of the three: each decides per CONTROL, because the
// three verbs can be gated independently and a single answer for the page would be the wrong one for
// two of them. Same reasoning as pgRefresh below -- a flag read once at install time cannot go stale
// against the page it fires on.
{p:/^\/portal\/domains\/?($|index)/,m:domList},
{p:/^\/portal\//,m:domBar},
{p:/^\/portal\//,m:domClicks},
{p:/^\/portal\//,m:domWatch},
// Installed on both list pages, once (self-guarded). No activation gate here -- the handler decides per click, so a
// policy flag read at install time can't go stale against the page it fires on.
{p:/^\/portal\/(domains|users)\/?($|index)/,m:pgRefresh},
{p:/^\/portal\//,m:profileActivation,a:function(){return !!_AF.profileStatus}}
];
function run(){for(var i=0;i<F.length;i++){try{var f=F[i];if(f.p.test(location.pathname)&&(!f.a||f.a()))f.m()}catch(e){}}}
var raf=0;function sched(){if(raf)return;raf=requestAnimationFrame(function(){raf=0;run()})}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run);else run();
var ob=new MutationObserver(sched);ob.observe(document.documentElement,{childList:true,subtree:true});
setTimeout(function(){ob.disconnect()},8000);`;

/** The SELF feature body: own-account features. Neutral — the label comes from `_KC` (post-auth), every
 * gate is an `_AF.<flag>` flag, selectors are generic Manager-Portal DOM. `me.appStatus` renders the
 * home widget (status + `me.appAccess` sign-in details/downloads, reusing `aaFetch`) and `me.appAccess`
 * also renders the Apps-menu rows; `me.devices`/`me.resetPassword` are server-only until exposed. */
const KIT_SELF_BODY = String.raw`
function homeStatus(){
if(!_AF.appStatus)return;
if(document.getElementById('_svx_home'))return;
if(!/^\/portal\/home/.test(location.pathname))return;
var panel=document.querySelector('.phones-panel-home');if(!panel)return;
if(homeStatus._p)return;homeStatus._p=1;
jget('/me/status').then(function(r){
homeStatus._p=0;
if(!r||!r.present)return;
if(document.getElementById('_svx_home'))return;
var panel2=document.querySelector('.phones-panel-home');if(!panel2)return;
var card=document.createElement('div');card.id='_svx_home';card.className='softphone-panel-home rounded show';card.style.marginTop='10px';
var h=document.createElement('h6');h.textContent=_KC.label+' Status';
var bd=document.createElement('div');bd.style.cssText='display:flex;align-items:center;justify-content:center;min-height:50px';
var pp=document.createElement('p');var st=document.createElement('strong');
if(r.active){st.textContent='Activated';st.style.color='green'}else{st.textContent='Inactive';st.style.color='black'}
pp.appendChild(st);bd.appendChild(pp);card.appendChild(h);card.appendChild(bd);
panel2.parentNode.insertBefore(card,panel2.nextSibling);
if(_AF.appAccess){aaFetch(function(r2){
if(!r2||!r2.present)return;
if(document.getElementById('_svx_home')!==card)return;
// Not activated but the mode resolved to 'sso' ⇒ SSO + create-on-login: it activates on first sign-in,
// so 'Inactive' alone is misleading. (Same signal the profile view uses.)
if(!r.active&&r2.mode==='sso'){st.textContent='Inactive (will auto-activate on login)'}
var wrap=document.createElement('div');wrap.style.cssText='display:grid;gap:11px;margin:12px 0 14px;text-align:left';
function fld(k,v,hint,warn){var d=document.createElement('div');
var kk=document.createElement('div');kk.textContent=k;
kk.style.cssText='font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:#8a9199';
var vv=document.createElement('div');vv.textContent=v;
vv.style.cssText='font-size:13.5px;color:#1a1d21;word-break:break-all;margin-top:1px';
d.appendChild(kk);d.appendChild(vv);
if(hint){var hh=document.createElement('div');hh.textContent=hint;
hh.style.cssText='font-size:12px;margin-top:2px;color:'+(warn?'#8a6d3b':'#6b747c');d.appendChild(hh)}
return d}
var mdl=aaModel(r2,_KC.label);
if(mdl.signable){mdl.fields.forEach(function(f){wrap.appendChild(fld(f.k,f.v,f.hint,f.warn))});card.appendChild(wrap)}
if((_KC.dl||[]).length){var br=document.createElement('div');br.style.cssText='display:flex;gap:12px;flex-wrap:wrap;justify-content:center';
aaDownloads(br,true);card.appendChild(br)}
})}
}).catch(function(){homeStatus._p=0});
}
var _aaP=null,_aaR=null;
// Memoise the IN-FLIGHT PROMISE, not the resolved value: two callers arriving before the first
// response (the Apps menu + the home card both call this on /portal/home) must share ONE request —
// /me/app-access makes three uncached upstream calls, so a duplicate is expensive. On failure,
// null out _aaP so the next call retries (a transient error shouldn't wedge this open forever);
// callers attached to the failed promise are swallowed, same as before.
// The RESOLVED body is kept too (_aaR), so a synchronous pass -- the hides, which run on every mutation
// and on the late timers -- can read the plan without attaching another handler to the promise each time.
function aaFetch(cb){if(!_aaP)_aaP=jget('/me/app-access').catch(function(e){_aaP=null;throw e});
_aaP.then(function(r){_aaR=r;cb(r)},function(){})}
// The hide/add plan for one menu, or null until the response arrives. The apps menu falls back to the
// standalone hide list (PORTAL_APPS_HIDE) exactly as appsMenu does, so the two cannot resolve differently.
function menuPlan(which){if(!_aaR)return null;
var m=_aaR.menus&&_aaR.menus[which];if(m)return m;
return which==='apps'?{hide:(_aaR.hide||[]),add:[],rename:[]}:null}
// HIDES RE-RUN ON EVERY PASS; adds stay one-shot (item 37). The dataset guards below make the ADD pass
// happen once per <ul> -- repeating it would duplicate entries -- and this runs beside them for the half
// that is idempotent. Without it, an entry that any source appends after our single pass is never hidden:
// load-order dependent, so it works whenever you test it and fails intermittently in production.
// Gates match the add pass exactly, per menu, so hiding can never reach a menu adding could not.
// The idempotent half of menu handling: hides AND renames. Both are safe to run any number of times and
// both have to keep running, because a menu fills from several async sources and an entry the operator
// named can arrive after the pass that would have acted on it. Adds stay one-shot -- repeating one
// duplicates an entry.
function menuHides(){
if(_AF.menuConfig){var a=acctUl();if(a){var ap=menuPlan('account');menuHide(a,ap);menuRename(a,ap)}
var g=mgmtUl();if(g){var gp=menuPlan('management');menuHide(g,gp);menuRename(g,gp)}}
if(_AF.appAccess||_AF.menuConfig){var p=appsUl();if(p){var pp=menuPlan('apps');menuHide(p,pp);menuRename(p,pp)}}}
function row(k,v,hint,copy){
var li=document.createElement('li');li.className='_svxrow';
li.style.cssText='display:grid;grid-template-columns:62px 1fr 20px;gap:8px;align-items:baseline;padding:2px 14px 2px 16px;font-size:12.5px';
var ks=document.createElement('span');ks.textContent=k;ks.style.color='#999';
var vs=document.createElement('span');vs.textContent=v;vs.style.cssText='color:#1a1d21;word-break:break-all'+(copy?';font-family:monospace':'');
li.appendChild(ks);li.appendChild(vs);
if(copy){li.appendChild(copyBtn(v,k))}else{li.appendChild(document.createElement('span'))}
return li}
function note(t,warn){var li=document.createElement('li');li.className='_svxrow';
li.style.cssText='padding:1px 16px 6px;font-size:11.5px;color:'+(warn?'#8a6d3b':'#8a9199');
li.textContent=t;return li}
function sep(){var li=document.createElement('li');li.className='divider _svxrow';return li}
// The user's own name dropdown in the toolbar. Unlike the Apps menu it has NO id and wears a generic
// Bootstrap class (dropdown-menu pull-right) that other dropdowns share, so it is identified by CONTENT:
// the toolbar dropdown holding the profile link, or failing that a Log Out entry. Its items vary by scope
// and mode (My Account / Profile / Messages, plus whatever a vendor add-on injects for admins), which
function accountMenu(){
if(!_AF.menuConfig)return;
var ul=acctUl();if(!ul||ul.dataset.svxacct)return;
aaFetch(function(r){
var plan=r&&r.menus&&r.menus.account;if(!plan)return;
if(!(plan.hide||[]).length&&!(plan.add||[]).length&&!(plan.rename||[]).length)return;
var u=acctUl();if(!u||u.dataset.svxacct)return;u.dataset.svxacct='1';
// This guard makes the ADD pass one-shot, which is what it is for -- repeating an add duplicates the
// entry. The hides are not gated by it: menuHides re-runs them on every pass and on the late timers,
// which is what covers an entry that arrives after this one (item 37, fixed 2026-08-09).
// Insert into the FIRST group — above the divider that precedes Log Out — rather than after it.
var lo=null,ch=u.children;
for(var i=0;i<ch.length;i++){if(isSignOut(ch[i])){lo=ch[i];break}}
var before=lo;
if(before&&before.previousElementSibling&&/divider/.test(before.previousElementSibling.className||''))before=before.previousElementSibling;
menuApply(u,plan,before)})}
// Link-less Management rows (li.admin-menu-list-item, added by a third-party portal add-on on NS 45)
// sit flush left: Bootstrap pads a row's <a>, and these rows have none. Copy the padding a sibling LINK
// actually renders with, rather than hardcode Bootstrap's, so the rows line up under whatever the portal's
// theme is. Rows that gain a link of their own are left alone. Cosmetic: a miss leaves the row as NS drew it.
function mgmtIndent(){
var u=mgmtUl();if(!u)return;
var ref=null,k=u.children;for(var i=0;i<k.length;i++){var x=k[i].querySelector&&k[i].querySelector('a');if(x&&!/_svx/.test(k[i].className||'')){ref=x;break}}
if(!ref)return;var cs=getComputedStyle(ref);
for(var j=0;j<k.length;j++){var li=k[j];if(li.getAttribute('data-svxind')||!/admin-menu-list-item/.test(li.className||'')||(li.querySelector&&li.querySelector('a')))continue;
li.setAttribute('data-svxind','1');li.style.padding=cs.paddingTop+' '+cs.paddingRight+' '+cs.paddingBottom+' '+cs.paddingLeft;li.style.lineHeight=cs.lineHeight;li.style.whiteSpace='nowrap'}
if(!document.getElementById('svx-mgmtind')&&u.querySelector('li[data-svxind]')){var h=ddHover(),st=document.createElement('style');st.id='svx-mgmtind';
st.textContent='#admin-menu-list>li[data-svxind]{cursor:pointer}#admin-menu-list>li[data-svxind]:hover{background-color:'+h.bg+';color:'+h.fg+'}';document.head.appendChild(st)}}
// Those rows click via a handler on the li, and where no stylesheet styles them they show a text cursor and no hover; borrow the theme's a:hover colors.
function ddHover(){var bg='#f5f5f5',fg='#262626',ss=document.styleSheets;for(var i=0;i<ss.length;i++){var rs;try{rs=ss[i].cssRules}catch(e){continue}if(!rs)continue;
for(var j=0;j<rs.length;j++){var t=rs[j].selectorText||'';if(/dropdown-menu\s*>\s*li\s*>\s*a:hover/.test(t)&&rs[j].style){if(rs[j].style.backgroundColor)bg=rs[j].style.backgroundColor;if(rs[j].style.color)fg=rs[j].style.color}}}return{bg:bg,fg:fg}}
function managementMenu(){
if(!_AF.menuConfig)return;
var ul=mgmtUl();if(!ul||ul.dataset.svxmgmt)return;
aaFetch(function(r){
var plan=r&&r.menus&&r.menus.management;if(!plan)return;
if(!(plan.hide||[]).length&&!(plan.add||[]).length&&!(plan.rename||[]).length)return;
var u=mgmtUl();if(!u||u.dataset.svxmgmt)return;u.dataset.svxmgmt='1';
// Appended at the END: this menu has no trailing sign-out to sit above, and an added tool belongs
// after the portal's own entries rather than jumping ahead of them.
menuApply(u,plan,null)})}
function appsMenu(){
// Two independent surfaces share this menu: menu customization (menuConfig) and the sign-in panel
// (appAccess). Either alone is a reason to touch the menu.
if(!_AF.appAccess&&!_AF.menuConfig)return;
var ul=appsUl();if(!ul||ul.dataset.svx)return;
aaFetch(function(r){
if(!ul||ul.dataset.svx)return;ul.dataset.svx='1';
// ONE guard on the <ul>, not per row. Bootstrap's dropdown closes on a document-level click, and a
// click's target is the nearest common ancestor of mousedown and mouseup — so selecting text inside a
// row and releasing outside it resolves the target to the <ul>, ABOVE any per-row listener, and the
// menu closes. Verified live 2026-07-21. Stock items are all <a href> and SHOULD close+navigate;
// everything else (our rows, the copy buttons, an ancestor-resolved click) is swallowed.
ul.addEventListener('click',function(e){if(!e.target.closest('a[href]'))e.stopPropagation()});
// Menu customization is independent of whether the domain runs the app — a domain served by another
// app, or none, still gets its curated menu. The server resolved which entries apply to THIS user.
var plan=(r.menus&&r.menus.apps)||{hide:(r.hide||[]),add:[],rename:[]};
// Divider before any appended group, so added entries read as ours rather than stock ones.
if((plan.add||[]).length)ul.appendChild(sep());
menuApply(ul,plan,null);
if(!_AF.appAccess||!r.present)return;
var L=_KC.label;
// Widen the dropdown: the stock menu is sized for one-word labels, so a username like
// 100@acme wraps mid-token at Bootstrap's default width. 300px fits a typical login; a very
// long NS login still word-breaks rather than overflowing. Only when we add sign-in content.
ul.style.minWidth='300px';
// Download FIRST — getting the app is the common errand.
if((_KC.dl||[]).length){ul.appendChild(sep());aaDownloads(ul,false)}
ul.appendChild(sep());
var h=document.createElement('li');h.className='_svxrow';
h.style.cssText='padding:6px 16px 3px;font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#999';
h.textContent='Sign in to '+L;ul.appendChild(h);
var mdl=aaModel(r,L);
if(mdl.signable){mdl.fields.forEach(function(f){ul.appendChild(row(f.k,f.v,null,f.copy));ul.appendChild(note(f.hint,f.warn))})}
else{ul.appendChild(note(mdl.advisory.t,true))}
})}
// ── The service notice (portal.serviceNotice) ──
// A FLEET-WIDE notice from a public feed — the operator's own service status, the same notice their website
// shows — not a message for this caller. That is why it is separate from the status banner below: nothing
// about the reader is sent (a plain GET, credentials omitted, no token), and every signed-in user sees the
// same bar. Contract: {notices:[{state,summary,url,until,contacts}]}, at most one notice, notices:[] when
// none is up.
//
// A bar at the TOP OF <body>, in normal flow, pushing the whole portal down — deliberately unlike the
// status banner, which overlays the header. A service notice is the one thing that should move the page.
//
// TEXT only. The feed is remote, so its strings go in through textContent and its hrefs are held to a
// scheme rule (https for the incident page; tel:/mailto: for contacts).
var SN_K='__svxNoticeFeed',SN_MAXAGE=15*60e3,SN_TIMEOUT=5000;
// Material Icons paths (Apache-2.0). Inline rather than an icon font: the portal's own assets are not ours
// to depend on, and a missing font would draw a box where the warning sign should be.
var SN_ICON={warn:'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z',
ok:'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z',
phone:'M20.01 15.38c-1.23 0-2.42-.2-3.53-.56a.977.977 0 0 0-1.01.24l-1.57 1.97c-2.83-1.35-5.48-3.9-6.89-6.83l1.95-1.66c.27-.28.35-.67.24-1.02-.37-1.11-.56-2.3-.56-3.53 0-.54-.45-.99-.99-.99H4.19C3.65 3 3 3.24 3 3.99 3 13.28 10.73 21 20.01 21c.71 0 .99-.63.99-1.18v-3.45c0-.54-.45-.99-.99-.99z',
email:'M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z'};
// The site's own look, copied: yellow while ongoing, green once resolved, no dark variant. Scoped to the
// bar's id so the portal's stylesheet cannot reach in and ours cannot leak out. A stylesheet rather than
// inline styles because hover and focus-visible have no inline form.
var SN_CSS='#_svxnotice{--svxn-bg:#ffc400;--svxn-ink:#1a1612;display:block;position:relative;z-index:1000;margin:0;padding:0;background:var(--svxn-bg);color:var(--svxn-ink);border-bottom:1px solid rgba(26,22,18,.15);font-size:14px;line-height:1.45;text-align:left}'+
'#_svxnotice.is-resolved{--svxn-bg:#17733a;--svxn-ink:#fff;border-bottom-color:rgba(0,0,0,.15)}'+
'#_svxnotice p,#_svxnotice a{font-family:inherit;font-size:inherit;line-height:inherit;letter-spacing:normal}'+
'#_svxnotice ._svxn-c{box-sizing:border-box;display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;width:100%;max-width:1180px;margin:0 auto;padding:10px 16px;padding:10px clamp(16px,4vw,32px)}'+
'#_svxnotice svg{width:18px;height:18px;flex:none;fill:currentColor}'+
'#_svxnotice ._svxn-t{flex:1 1 320px;margin:0;padding:0;font-weight:600}'+
'#_svxnotice ._svxn-a{display:flex;flex-wrap:wrap;align-items:center;gap:6px 16px;margin:0;padding:0}'+
'#_svxnotice a,#_svxnotice a:hover,#_svxnotice a:focus,#_svxnotice a:visited{color:var(--svxn-ink);font-weight:700;text-decoration:underline;text-underline-offset:2px}'+
'#_svxnotice ._svxn-t a,#_svxnotice ._svxn-t a:visited{font-weight:600;text-decoration:none}'+
'#_svxnotice ._svxn-t a:hover{text-decoration:underline}'+
'#_svxnotice ._svxn-a a{display:inline-flex;align-items:center;gap:5px}'+
'#_svxnotice ._svxn-a svg{width:15px;height:15px}'+
'#_svxnotice a._svxn-m,#_svxnotice a._svxn-m:hover,#_svxnotice a._svxn-m:visited{background:var(--svxn-ink);color:var(--svxn-bg);text-decoration:none;border-radius:4px;padding:4px 10px}'+
'#_svxnotice a:focus-visible{outline:2px solid var(--svxn-ink);outline-offset:2px}';
// The feed's notice, normalised, or null for "show nothing". Every rule here is the feed's contract:
// a past until is gone, a blank summary is nothing, and a link is only ever one of the schemes above.
function snPick(j,now){
var a=j&&typeof j==='object'&&j.notices;if(!a||!a.length)return null;
var n=a[0];if(!n||typeof n!=='object')return null;
var s=typeof n.summary==='string'?n.summary.trim():'';if(!s)return null;
// An until that cannot be read counts as passed: a notice that never comes down is worse than one that
// comes down early, and the feed's own page still carries it.
// NEVER Date.parse in injected code: the portal bundles Datejs, which replaces it with one that returns a
// Date or null, and null for the feed's own ISO-with-milliseconds stamps. The Date constructor is untouched.
if(n.until!=null){var u=new Date(String(n.until)).getTime();if(isNaN(u)||now>u)return null}
var url=typeof n.url==='string'&&/^https:\/\//i.test(n.url)?n.url:'';
var cs=[],c=Array.isArray(n.contacts)?n.contacts:[];
for(var i=0;i<c.length;i++){var x=c[i];
if(!x||typeof x.href!=='string'||typeof x.label!=='string'||!x.label.trim())continue;
if(!/^(tel:|mailto:)/i.test(x.href))continue;
cs.push({m:(x.method==='email'||/^mailto:/i.test(x.href))?'email':'phone',l:x.label.trim(),h:x.href})}
return {s:s,r:n.state==='resolved',u:url,c:cs,until:typeof n.until==='string'?n.until:null}}
function snIcon(k){
var NS='http://www.w3.org/2000/svg',s=document.createElementNS(NS,'svg'),p=document.createElementNS(NS,'path');
s.setAttribute('viewBox','0 0 24 24');s.setAttribute('width','18');s.setAttribute('height','18');s.setAttribute('aria-hidden','true');s.setAttribute('focusable','false');
p.setAttribute('d',SN_ICON[k]);s.appendChild(p);return s}
function snEl(tag,cls){var e=document.createElement(tag);if(cls)e.setAttribute('class',cls);return e}
function snLink(href,tab){var a=document.createElement('a');a.setAttribute('href',href);
// The incident page opens in a new tab: following it should not navigate the reader out of the portal.
if(tab){a.setAttribute('target','_blank');a.setAttribute('rel','noopener noreferrer')}return a}
function snBuild(n){
var d=snEl('aside',n.r?'is-resolved':'');d.id='_svxnotice';d.setAttribute('aria-label','Service notice');
var c=snEl('div','_svxn-c');d.appendChild(c);
c.appendChild(snIcon(n.r?'ok':'warn'));
var t=snEl('p','_svxn-t');c.appendChild(t);
if(n.u){var a=snLink(n.u,1);a.textContent=n.s;t.appendChild(a)}else t.textContent=n.s;
if(n.c.length||n.u){var g=snEl('p','_svxn-a');c.appendChild(g);
for(var i=0;i<n.c.length;i++){var k=snLink(n.c[i].h,0);k.appendChild(snIcon(n.c[i].m));k.appendChild(document.createTextNode(n.c[i].l));g.appendChild(k)}
// The pill repeats the summary's link, so it is hidden from assistive tech and the tab order — the same
// choice the website makes, for the same reason: one destination, one stop.
if(n.u){var m=snLink(n.u,1);m.setAttribute('class','_svxn-m');m.setAttribute('aria-hidden','true');m.setAttribute('tabindex','-1');m.textContent='See updates \u2192';g.appendChild(m)}}
return d}
var _snCur=null,_snKey='';
// THE PORTAL'S OWN FIXED TOP BARS. Viewing a domain (and masquerading) puts a position:fixed bar across
// the top — "You are viewing the … domain" — with the page padded down beneath it. An in-flow notice at
// the top of <body> lands UNDER that bar (David, 2026-11-18, screenshot). So when one is there, the notice
// becomes fixed at the very top itself, each portal bar moves down by the notice's height, and the body's
// padding grows by the same amount: the stack reads notice, portal bar, page, and stays that way while
// scrolling. With no such bar the notice stays in the flow, which is the case that already looked right.
//
// Found by what is at the top of the viewport (elementsFromPoint lists every layer, including what our own
// fixed bar covers), not by the portal's class names — so the masquerade bar and any later variant are
// handled the same way. A full-height fixed layer is a modal or backdrop, not a bar, and is left alone.
// Everything moved is recorded with its original value and restored when the notice comes down.
var _snMoved=[],_snPad=null;
function snPx(v){var n=parseFloat(v);return isNaN(n)?0:n}
function snFixedAt(el,bar){
for(var e=el;e&&e!==document.body&&e!==document.documentElement;e=e.parentNode){
if(e===bar||(bar&&bar.contains&&bar.contains(e)))return null;
var cs=getComputedStyle(e);if(cs&&(cs.position==='fixed'||cs.position==='sticky'))return e}
return null}
function snUnfit(bar){
for(var i=0;i<_snMoved.length;i++)_snMoved[i].el.style.top=_snMoved[i].top;
_snMoved=[];
if(_snPad&&document.body){document.body.style.paddingTop=_snPad.inl;_snPad=null}
if(bar){bar.style.position='';bar.style.top='';bar.style.left='';bar.style.right='';bar.style.zIndex=''}}
function snFit(){try{
var bar=document.getElementById('_svxnotice'),b=document.body;
if(!bar||!b){snUnfit(null);return}
var h=bar.offsetHeight||0,W=window.innerWidth||0,H=window.innerHeight||0,found=[];
var add=function(e){if(e&&found.indexOf(e)<0)found.push(e)};
for(var i=0;i<_snMoved.length;i++)if(_snMoved[i].el.parentNode)add(_snMoved[i].el);
var hs=document.elementsFromPoint?document.elementsFromPoint(Math.floor(W/2),1):[];
for(var j=0;j<hs.length;j++){var f=snFixedAt(hs[j],bar);if(!f)continue;
var r=f.getBoundingClientRect();if(r.top<=1&&r.height<H/2&&r.width>=W/2)add(f)}
if(!found.length){snUnfit(bar);return}
bar.style.position='fixed';bar.style.top='0px';bar.style.left='0px';bar.style.right='0px';bar.style.zIndex='2147483000';
var kept=[];
for(var k=0;k<found.length;k++){var el=found[k],m=null;
for(var q=0;q<_snMoved.length;q++)if(_snMoved[q].el===el)m=_snMoved[q];
if(!m)m={el:el,top:el.style.top||'',base:snPx(getComputedStyle(el).top)};
el.style.top=(m.base+h)+'px';kept.push(m)}
_snMoved=kept;
if(!_snPad)_snPad={inl:b.style.paddingTop||'',base:snPx(getComputedStyle(b).paddingTop)};
b.style.paddingTop=(_snPad.base+h)+'px'}catch(e){}}
function snDraw(n){
var old=document.getElementById('_svxnotice');
// Re-checked here, not only in snPick: a remembered notice must not outlive its window either.
if(n&&n.until!=null){var u=new Date(String(n.until)).getTime();if(isNaN(u)||Date.now()>u)n=null}
_snCur=n||null;
if(!n){_snKey='';snUnfit(old);if(old&&old.parentNode)old.parentNode.removeChild(old);return}
var key=JSON.stringify(n);if(old&&key===_snKey){snFit();return}
var b=document.body;if(!b)return;
if(!document.getElementById('_svxnotice_css')){var st=document.createElement('style');st.id='_svxnotice_css';st.textContent=SN_CSS;(document.head||document.documentElement).appendChild(st)}
var d=snBuild(n);_snKey=key;
if(old&&old.parentNode)old.parentNode.replaceChild(d,old);else b.insertBefore(d,b.firstChild);
snFit()}
// A sample for checking the look when nothing is up: ?svxnotice=ongoing or ?svxnotice=resolved on any
// portal page. Fixed text and placeholder contacts; nothing from the URL is rendered, nothing is fetched,
// and nothing is remembered, so it shows only on that one page load for whoever typed it.
function snPreview(){
var m=/[?&]svxnotice=(ongoing|resolved)(?:&|$)/.exec((location&&location.search)||'');if(!m)return null;
var r=m[1]==='resolved';
return {s:r?'Sample notice: the service problem is resolved. This is a preview, not a real notice.':'Sample notice: some customers may have trouble placing calls. This is a preview, not a real notice.',
r:r,u:'https://www.example.com/',c:[{m:'phone',l:'555-0100',h:'tel:+15550100'},{m:'email',l:'support@example.com',h:'mailto:support@example.com'}],until:null}}
function serviceNotice(){
if(!_KC.sn)return;
// Once per page load. Later passes only put a bar back that a portal re-render removed, and drop one
// whose until has passed while the page sat open.
if(window.__svxNoticeAsked){if(_snCur)snDraw(_snCur);return}
window.__svxNoticeAsked=1;
// The bar's height changes as the window narrows and the text wraps; the moved portal bars must follow.
if(typeof window.addEventListener==='function')window.addEventListener('resize',snFit);
var pv=snPreview();if(pv){snDraw(pv);return}
// DRAW THE LAST ANSWER FIRST. The portal is a full page load per click, so a bar that waited for the
// network would push every page down a moment after it painted. What is remembered is the RAW feed with
// the time it arrived, and it goes back through snPick: a remembered answer is held to every rule a
// fetched one is (shape, link schemes, until), and an old or malformed entry is simply not drawn. An
// answer older than SN_MAXAGE is not drawn either — a tab left overnight should not repaint last
// night's outage before the fetch corrects it.
try{var c=JSON.parse(sessionStorage.getItem(SN_K)||'null');
if(c&&typeof c.t==='number'&&Date.now()-c.t<SN_MAXAGE){var cn=snPick(c.j,Date.now());if(cn)snDraw(cn)}}catch(e){}
var done=function(j){try{if(j)sessionStorage.setItem(SN_K,JSON.stringify({t:Date.now(),j:j}));else sessionStorage.removeItem(SN_K)}catch(e){}
try{snDraw(j?snPick(j,Date.now()):null)}catch(e){}};
// A failed, unreadable or slow fetch shows nothing — the feed's own rule. Slow means SN_TIMEOUT: a hung
// feed host must not leave a remembered bar on every page until the browser gives up.
var ac=typeof AbortController==='function'?new AbortController():null;
var to=ac?setTimeout(function(){try{ac.abort()}catch(e){}},SN_TIMEOUT):0;
// No referrer: the page address can name the user being viewed, and the feed has no use for it.
var init={credentials:'omit',referrerPolicy:'no-referrer'};if(ac)init.signal=ac.signal;
fetch(_KC.sn,init)
.then(function(r){return r&&r.ok?r.json():null})
.then(function(j){if(to)clearTimeout(to);done(j&&typeof j==='object'?j:null)})
.catch(function(){if(to)clearTimeout(to);done(null)})}
// ── The status banner (portal.statusBanner) ──
// The message comes from an endpoint the OPERATOR hosts, asked once per page load. The kit holds no
// message store and makes no eligibility decision — it sends who is asking and shows what comes back.
//
// TEXT, never markup. The content is remote and it renders for every signed-in user, which is the exact
// shape where an innerHTML would be an injection vector reachable by whoever controls (or compromises) that
// endpoint. No sanitizer is as safe as not parsing HTML at all, and this repo already forbids innerHTML in
// injected code. A banner that cannot be bold is a fair price.
//
// The request carries the caller's own ns_t so the endpoint can decide what this person should see. That is
// a live credential leaving for a configured URL, which is why the Worker refuses a non-https endpoint and
// why the setting's documentation says to point it only at something you control.
// Render a status message that MAY contain HTML, without ever handing markup to innerHTML.
//
// The operator controls this endpoint, so the content is as trusted as their own config — that is David's
// argument and it holds. But his own code already sanitized rather than trusting the response raw, and this
// is the better version of that instinct: parse in an INERT document, then copy across only the tags and
// attributes a support message needs. Script cannot execute because nothing script-bearing is ever copied,
// which makes the guarantee structural rather than a matter of everyone remembering the rule.
//
// DOMParser does not run scripts and does not fire load handlers, so the parse itself is safe; the danger
// would be adopting parsed nodes wholesale, since an onerror attribute becomes live the moment its node
// enters the document. Copying attribute-by-attribute is what avoids that.
var BAN_TAGS={A:1,B:1,STRONG:1,I:1,EM:1,U:1,BR:1,SPAN:1,P:1,SMALL:1,CODE:1};
function bannerHtml(host,html){
var doc=null;try{doc=new DOMParser().parseFromString(String(html),'text/html')}catch(e){}
if(!doc||!doc.body){host.textContent=String(html);return}
(function copy(from,to){
for(var n=from.firstChild;n;n=n.nextSibling){
if(n.nodeType===3){to.appendChild(document.createTextNode(n.nodeValue));continue}
if(n.nodeType!==1)continue;
if(!BAN_TAGS[n.tagName]){
// An unknown tag is UNWRAPPED, not dropped: the words inside it are the message, and silently losing
// half a sentence is worse than losing its formatting.
copy(n,to);continue}
var el=document.createElement(n.tagName.toLowerCase());
if(n.tagName==='A'){
var href=n.getAttribute('href')||'';
// Same scheme rule the menu entries use — https or mailto, nothing else can be an href here.
if(/^(https:\/\/|mailto:)/i.test(href)){el.setAttribute('href',href);el.setAttribute('target','_blank');el.setAttribute('rel','noopener noreferrer')}}
var ttl=n.getAttribute&&n.getAttribute('title');if(ttl)el.setAttribute('title',ttl);
copy(n,el);to.appendChild(el)}
}(doc.body,host))}
function statusBanner(){
if(!_KC.bw)return;
if(document.getElementById('_svxbanner'))return;
var t=tok();if(!t)return;
// Guarded once per page: this is a network call on every portal page, and a re-entrant observer pass
// would multiply it. The element check above cannot cover the in-flight window.
if(window.__svxBannerAsked)return;window.__svxBannerAsked=1;
var body={validate:t,path:location.pathname,
domain:(typeof window.current_domain!=='undefined'&&window.current_domain)||null,
scope_mode:(typeof window.scope_mode!=='undefined'&&window.scope_mode)||null,
sub_scope:(typeof window.sub_scope!=='undefined'&&window.sub_scope)||null,
user:(typeof window.sub_user!=='undefined'&&window.sub_user)||null};
fetch(_KC.bw,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
.then(function(r){return r.ok?r.text():''})
.then(function(raw){
if(!raw)return;
var msg='';
// Accept either a bare string or {message|text|banner}. An endpoint returning plain text is the
// simplest thing an operator can write, and refusing it would make the easy case the unsupported one.
// banner_message is in this list because a real endpoint returns it — accepting only the keys that
// seemed obvious meant a working webhook produced a blank banner and no error anywhere. (No backticks in
// this file's injected bodies: they live inside a template literal and one ends it.)
try{var j=JSON.parse(raw);msg=(j&&(j.message||j.banner_message||j.text||j.banner))||(typeof j==='string'?j:'')}catch(e){msg=raw}
msg=String(msg||'').trim();if(!msg)return;
if(document.getElementById('_svxbanner'))return;
var d=document.createElement('div');d.id='_svxbanner';
// Inside the portal's own header when there is one: that band is where a notice belongs on this portal,
// and pinning it to the top of <body> instead pushed the whole page down and read as a browser chrome bar.
// Normal flow rather than absolute positioning — a hand-tuned coordinate is a layout that breaks on the
// next portal change, and centred text in the header reads the same without the arithmetic.
// WHERE it goes — OVERLAID in the header, not inserted into the flow.
//
// Normal flow was the first attempt and it was wrong for a concrete reason: it adds height, so every page
// shifts down by the banner. That is worse than the arithmetic it avoided, and it is why this portal's own
// banner is absolutely positioned. The header already contains a blank strip; using it costs no layout.
//
// ONE measurement, not five. The portal's own version computes against the logo, the user menu, the nav and
// its first and last items to centre between them; centring across the full width lands in the same place
// to the eye and needs only the logo's lower edge. Fewer rects is fewer things that move under us.
//
// If the header is missing entirely — a portal shaped differently — fall back to a normal-flow bar at the
// top of the page. Shifting a page we do not recognise is better than overlaying something unknown.
var head=document.getElementById('header');
if(head){
if(getComputedStyle(head).position==='static')head.style.position='relative';
// No line clamp and no max-height: those truncate at two lines, which would fire before the shrink loop
// below ever got a chance. Shrinking to fit beats clipping a sentence.
d.style.cssText='position:absolute;z-index:2;padding:0 12px;font-weight:700;font-size:14px;line-height:1.2;color:#a11d2f;text-align:center;pointer-events:auto';
bannerHtml(d,msg);
head.appendChild(d);
// TWO PLACEMENTS, chosen by measurement, because the blank strip is not always there.
//
// Measured on the real portal at three widths (David, 2026-08-09), local to #header:
//
//   1248 wide   logo y 0..90   user y  0..60    nav y  90..199   → strip 60..90  (30px)
//   1135 wide   logo y 0..90   user y  0..60    nav y  90..199   → strip 60..90  (30px)
//    687 wide   logo y 0..90   user y 90..150   nav y 150..259   → strip is ZERO
//
// Below roughly 700px the user menu wraps onto its own row and the header stacks with nothing spare. That
// is why every fixed approach collided with something: overlay-always has nowhere to go when narrow, and
// flow-always shifts the page when there was room all along.
//
// So: OVERLAY when the message fits the strip — no layout change, the common case — and fall back to
// NORMAL FLOW when it does not, pushing the buttons down rather than striking through them. The layout
// only moves in the case that genuinely has no room.
var flowed=false;
var place=function(){try{
var hb=head.getBoundingClientRect();
var lg=document.getElementById('header-logo'),hu=document.getElementById('header-user');
var nav=document.getElementById('navigation')||document.getElementById('nav-buttons');
var top=hu?(hu.getBoundingClientRect().bottom-hb.top):0;
var strip=nav?((nav.getBoundingClientRect().top-hb.top)-top):0;
// Measure the message at the width it would occupy, not at whatever width it currently has.
// SYMMETRIC margins, both set by the logo's width. Anchoring the left to the logo and the right to the
// page edge centred the text in that lopsided box, so it read visibly off-centre — and it was: the box's
// middle was not the header's middle. Mirroring the inset makes the box centred on the header, so the text
// is centred on the PAGE, it still cannot reach the logo, and as the window narrows the box narrows evenly
// and the message wraps to a second line instead of drifting or colliding. One change, three symptoms.
var left=lg?Math.max(0,lg.getBoundingClientRect().right-hb.left+14):12;
if(!flowed){d.style.left=left+'px';d.style.right=left+'px'}
// A CONSTANT, never the element's own height. Measuring d.offsetHeight fed the decision with a value that
// DEPENDS on the decision — the flowed element is 12.5px and full width, the overlaid one 14px and inset,
// so each mode measured a different requirement, flipped, and measured again. That is what made it stutter
// during a resize and settle on whichever mode the drag happened to stop in.
//
// The strip itself is a stable input: our element sits inside #navigation when flowed, so it changes that
// element's HEIGHT but never its top, and the strip is measured from that top.
//
// HYSTERESIS, so the two thresholds cannot touch. Dropping into flow at 20 and returning to overlay only
// above 30 means a width that sits exactly on the boundary picks one and stays there.
var need=20;
if(nav&&(flowed?strip<30:strip<need+2)){
// No room: move into the flow ahead of the navigation. Idempotent — only re-parents on a change, so a
// resize storm does not thrash the DOM.
if(!flowed){flowed=true;
// NO clear:both. This header is float-based, and clearing pushed the banner below every float, inflating
// the header and shoving the whole thing down — the "weird bump" at the narrowest width. Inserted INSIDE
// the navigation, above the buttons, rather than before the nav block: that container is already a block,
// so a plain div stacks above the button row without interacting with the floats at all.
// Smaller when it lands here: this only happens at widths where the button row is already being clipped,
// so a slightly smaller message is the cheaper compromise — the same trade the portal's own banner makes.
// Full width too, with no left offset for the logo: at this vertical position the logo is a row above, so
// reserving space beside it would waste the width that lets the text stay on one line.
// Pulled UP into the whitespace that already sits above this row, so a second line grows into space the
// page was not using rather than shoving the buttons down. Deliberately NOT clamped to one line here:
// David would rather it wrap than be truncated at these widths, and wrapping upward costs nothing.
d.style.cssText='margin-top:-12px;padding:0 8px 2px;font-weight:700;font-size:12.5px;line-height:1.2;color:#a11d2f;text-align:center';
var btns=document.getElementById('nav-buttons');
if(btns&&btns.parentNode)btns.parentNode.insertBefore(d,btns);
else if(nav.parentNode)nav.parentNode.insertBefore(d,nav)}
return}
if(flowed){flowed=false;
// No line clamp and no max-height: those truncate at two lines, which would fire before the shrink loop
// below ever got a chance. Shrinking to fit beats clipping a sentence.
d.style.cssText='position:absolute;z-index:2;padding:0 12px;font-weight:700;font-size:14px;line-height:1.2;color:#a11d2f;text-align:center;pointer-events:auto';
head.appendChild(d);d.style.left=left+'px';d.style.right='12px'}
// EIGHT PIXELS ABOVE the strip's nominal top, which is deliberate rather than a fudge. The strip measures
// ~30px (menu row ends at 60, buttons begin at 90) and a two-line message needs ~34, so anchored at 60 it
// ends at 94 and clips the buttons. The menu row's own text does not reach its lower edge, so borrowing
// that slack fits two lines at 52..86 — clear of the buttons — and lifts the one-line case a touch too,
// which is where it looked low.
d.style.top=Math.max(0,top-8)+'px';
// SHRINK TO FIT rather than clip. Two lines fit the borrowed strip at 14px; a longer message needs three,
// and truncating a status notice mid-sentence is the one outcome a status notice must not have.
//
// Safe to measure the element here, even though measuring it is exactly what caused the resize stutter
// earlier: that fed the element's height into the MODE decision, so the decision changed its own input.
// This only chooses a font size WITHIN a mode — the mode is already settled from the strip and a constant —
// so there is no path back. Reset to 14 first, or it ratchets down and never recovers on a widen.
var room=nav?((nav.getBoundingClientRect().top-hb.top)-(Math.max(0,top-8))):999;
d.style.fontSize='14px';
for(var fs=14;fs>10&&d.offsetHeight>room;fs--)d.style.fontSize=fs+'px'}catch(e){}};
place();
// Re-measured on resize because the strip appears and disappears with the wrap.
window.addEventListener('resize',place)}
else{
d.style.cssText='padding:8px 14px;background:#e8f2fb;border-bottom:1px solid #b8d4ea;color:#123;font-weight:700;font-size:14px;line-height:1.4;text-align:center';
bannerHtml(d,msg);
// Below the service notice when there is one: that bar is the top band of every page.
var b=document.body;if(b){var sn=document.getElementById('_svxnotice');b.insertBefore(d,sn?sn.nextSibling:b.firstChild)}}})
.catch(function(){})}
// ── The footer version line (portal.versionLine) ──
// Joined onto the footer's LAST paragraph with the same separator the platform's own version entries use,
// rather than added as a line of its own: this is one more entry in an existing row, and a portal footer
// is not worth another line of page height. The last paragraph is the version row whether or not a vendor
// add-on has put its own entry there — the platform's version sits on it either way.
// Our content is one <span> so the whole entry can be found, and so a vendor re-render that replaces the
// paragraph simply drops it and the observer puts it back, rather than leaving a half-entry behind.
// The link is absent from the page for anyone below reseller — not disabled, so there is nothing to
// re-enable — and absent for everyone when the deployment has declared PORTAL_RELEASE_NOTES_URL empty.
// No footer, or no version config, means nothing is added: the least consequential thing the kit does
// should be the quietest to fail.
// REMOVE A FOSSIL OF OUR OWN ENTRY, which is what the reported "duplicate version line" actually was.
// Mechanism, from a live footer capture (2026-08-09): we append our span to the platform's version row,
// and the vendor's release-notes widget LATER rebuilds that row from its textContent. That inlines our
// words into the vendor's own anchor as plain characters and destroys our span, so what remains has no
// class on it and the dedupe below cannot see it. The next pass finds zero entries and adds a fresh one
// to the new last version row, leaving one live entry plus a fossil that reads exactly like a duplicate.
// The capture named itself: the fossil's separator was our box-drawing bar while the platform's own is a
// pipe, and only we emit the former.
//
// We put those characters on the page, so taking them back out is repairing our own damage rather than
// editing someone else's content. The match is anchored on our exact product name and version, which
// nothing else on the page emits, and it takes the separator with it. Both separators are matched: a
// page rendered before this version fossilised the old bar, and it should still heal.
//
// This is also what makes writing early SAFE. The alternative was to defer until the footer settled,
// which trades a duplicate for a race against a vendor whose timing we do not control -- and would show
// nothing at all on a portal where that vendor never loads. Clean-then-ensure is idempotent, so the
// early write can simply be corrected.
function vlFossil(f,txt){
// '$' sits at the END of this character class on purpose. A dollar immediately followed by an open
// brace opens a template substitution inside a String.raw body, so writing the class in its natural
// order breaks the file -- and TypeScript then reports it dozens of lines away, never at the cause.
// Same family as a backtick in one of these bodies. Writing THIS comment cost a compile too: the
// sequence breaks the literal from inside a comment just as readily, which is why it is described
// here in words instead of quoted.
var esc=txt.replace(/[.*+?^{}()|[\]\\$]/g,'\\$&');
var re=new RegExp('[\\s\\u00a0]*[|\\u2502][\\s\\u00a0]*'+esc,'g');
var w=document.createTreeWalker(f,NodeFilter.SHOW_TEXT,null,false),n,hit=[];
while((n=w.nextNode())){
// Never touch text inside our own span -- that one IS the live entry.
var own=false;
for(var q=n.parentNode;q&&q!==f;q=q.parentNode){
if(q.className&&String(q.className).indexOf('_svxver')>=0){own=true;break}}
re.lastIndex=0;
if(!own&&re.test(n.nodeValue||'')){hit.push(n)}}
for(var h=0;h<hit.length;h++){re.lastIndex=0;hit[h].nodeValue=hit[h].nodeValue.replace(re,'')}}
function verLine(){
var f=document.getElementById('footer');if(!f)return;
var v=_KC.vl;if(!v)return;
// Clean before measuring: a fossil carries a version pair, so leaving it in place would let a row that
// only LOOKS like a version row win the host election below.
vlFossil(f,v.name+': '+v.ver);
// TARGET THE VERSION ROW, not "the last paragraph". The old heuristic produced a DUPLICATE line in
// production, and the race behind it is worth remembering: a vendor add-on appends its own version row
// asynchronously, so "the last paragraph" resolves to the Powered-by line when we run first and to the
// version row when we run second. One rule, two destinations, decided by load order. A version row is
// identified by CARRYING a version pair, which is what that row is, rather than by where it sits.
var ps=f.getElementsByTagName('p'),host=null;
for(var i=ps.length-1;i>=0;i--){if(/:\s*\d+\.\d+/.test(ps[i].textContent||'')){host=ps[i];break}}
// SELF-HEALING, and document-wide rather than scoped to the row we picked: whatever produced a duplicate,
// the invariant is ONE entry on the page. If exactly one exists and it is already in the right row, leave
// it alone; otherwise remove every instance and insert one. A stray copy is then corrected on the next
// observer pass instead of persisting until reload.
var old=f.querySelectorAll('._svxver');
if(old.length===1&&host&&old[0].parentNode===host)return;
for(var k=0;k<old.length;k++){if(old[k].parentNode)old[k].parentNode.removeChild(old[k])}
// No version row yet? Do nothing and let the observer try again. Falling back to the Powered-by line is
// what stranded the entry in the wrong paragraph in the first place.
if(!host)return;
var txt=v.name+': '+v.ver,inner;
// Below reseller this is a text node, not a link -- absent from the page rather than disabled, which
// matches the platform: an Office Manager's own version row is plain text there too.
if(v.url&&_isRes()){inner=document.createElement('a');inner.href=v.url;inner.target='_blank';inner.rel='noopener noreferrer';inner.textContent=txt}
else{inner=document.createTextNode(txt)}
var sp=document.createElement('span');sp.className='_svxver';
// The platform's own separator, byte for byte: NBSP, pipe, NBSP -- it renders '&nbsp;|&nbsp;' between its
// footer entries, confirmed from a live capture. This used to emit '\u2502' (BOX DRAWINGS LIGHT VERTICAL)
// with ordinary spaces while the comment above claimed it matched the platform; on a real footer the
// mismatch was plain, our taller heavier bar beside the portal's thin pipe in the same row. An entry
// appended to someone else's row should be indistinguishable from the entries already there.
// Written as escapes, not literals, so the emitted bundle stays pure ASCII and decodes identically
// whatever charset the response or host page is read as -- a literal did not (a mock server without
// charset=utf-8 rendered it as mojibake). NBSP also stops the separator wrapping to its own line.
// MATCH THE PORTAL'S OWN SEPARATOR, by reading it off the page rather than pinning values. Measured on
// a live footer: ours inherited the version row's 10px #a2a2a2 while the portal's separator between
// entries is 13px #333, because theirs is a SIBLING of the paragraphs and ours is inside one. Two pipes
// a few characters apart, visibly different weights. These are the operator's portal styles; hardcoding
// them here would bake one deployment's theme into a kit that ships to others, and would go stale the
// first time they restyle a footer.
//
// Found structurally, not by id: a sibling element whose ENTIRE text is a separator. Keying off the
// vendor container's name would couple this to one add-on and break on a portal without it.
var bar=document.createElement('span');
bar.appendChild(document.createTextNode('\u00a0|\u00a0'));
sp.appendChild(bar);sp.appendChild(inner);host.appendChild(sp);
// STYLE AFTER INSERTION, because the reference has to be measured in place -- and which reference is
// right depends on what else is in the row.
//
// With the vendor add-on present the row already contains a separator of its own, and ours should be
// indistinguishable from it: copy both colour and size. Without the add-on there is no separator to
// match, and the row is the platform's PLAIN TEXT while our entry is a link -- which the portal styles
// larger. Inheriting the row then rendered a 10px pipe against our own 13px link and read as a mistake.
//
// With no separator to copy, the size is scaled RELATIVELY and the colour is left alone. Inheriting the
// row outright produced a 10px pipe beside our own 13px link and read as a bug; the stock portal's own
// separator is 1.3x its row, so that ratio is the fallback. Relative rather than pinned pixels, so it
// tracks whatever base size the operator's footer uses instead of assuming ours. Colour stays inherited
// on purpose: a pinned one is the value that goes wrong on a portal themed unlike the stock one, and
// punctuation reading as body text is right on every theme.
var BAR_SCALE='130%';
var par=host.parentNode,kids=par?par.children:null,ref=null;
for(var r=0;kids&&r<kids.length;r++){
if(kids[r].tagName==='SPAN'&&/^[\s\u00a0]*[|\u2502][\s\u00a0]*$/.test(kids[r].textContent||'')){ref=kids[r];break}}
var cs=ref?getComputedStyle(ref):null;
if(cs){bar.style.color=cs.color;bar.style.fontSize=cs.fontSize}else{bar.style.fontSize=BAR_SCALE}}
var F=[{p:/^\/portal\/home/,m:homeStatus,a:function(){return !!_AF.appStatus}},
{p:/^\//,m:menuHides,a:function(){return !!_AF.appAccess||!!_AF.menuConfig}},
{p:/^\//,m:appsMenu,a:function(){return !!_AF.appAccess||!!_AF.menuConfig}},
{p:/^\//,m:accountMenu,a:function(){return !!_AF.menuConfig}},
{p:/^\//,m:managementMenu,a:function(){return !!_AF.menuConfig}},
{p:/^\//,m:mgmtIndent,a:function(){return !!_AF.menuConfig}},
{p:/^\//,m:verLine,a:function(){return !!_AF.versionLine}},
// EVERY portal page. The predecessor this replaced gated client-side to six paths — /portal/home,
// /portal/users*, /portal/domains, /portal/siptrunks, /portal/callhistory, /portal/inventory — and David's
// recollection (2026-08-09) is that this was "maybe not bothering with the other pages", not a decision
// worth preserving. A status notice that appears on some pages and not others is the kind of inconsistency
// people learn to distrust, so it now runs everywhere and the endpoint decides.
//
// The trade, recorded because it is real: one webhook call per portal page load rather than six page types.
// If that volume ever matters, the endpoint already receives the path and can answer empty, or the six
// above are here to be turned into a setting.
{p:/^\//,m:serviceNotice,a:function(){return !!_AF.serviceNotice}},
{p:/^\//,m:statusBanner,a:function(){return !!_AF.statusBanner}}];
function run(){for(var i=0;i<F.length;i++){try{var f=F[i];if(f.p.test(location.pathname)&&(!f.a||f.a()))f.m()}catch(e){}}}
var raf=0;function sched(){if(raf)return;raf=requestAnimationFrame(function(){raf=0;run()})}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',run);else run();
var ob=new MutationObserver(sched);ob.observe(document.documentElement,{childList:true,subtree:true});
setTimeout(function(){ob.disconnect()},8000);
// THE FOOTER OUTLIVES THE OBSERVER, so the version line gets its own late passes.
// The vendor's release-notes widget rebuilds the footer whenever it happens to finish, and when that
// lands after the 8s disconnect above, nothing runs again and the fossil it makes of our entry stays
// until reload. That is the state the reported duplicate was captured in.
//
// MENU HIDES OUTLIVE IT TOO, for the same reason and on the same schedule: a vendor add-on that appends
// to a menu after the disconnect leaves an entry the operator asked to hide sitting there until reload.
//
// Only the idempotent halves re-run. verLine cleans then ensures exactly one entry; menuHides only sets
// display:none on entries the plan names. Either is safe to run any number of times, so a late pass
// changes nothing or repairs something. The menu ADDS and the banner stay one-shot -- repeating an add
// duplicates it -- which is why the window is widened per behaviour rather than for the whole registry.
var VLT=[2000,5000,12000,25000];
for(var vi=0;vi<VLT.length;vi++)setTimeout(function(){
try{if(_AF.versionLine)verLine()}catch(e){}
try{if(_AF.serviceNotice)serviceNotice()}catch(e){}
try{if(_AF.menuConfig||_AF.appAccess)menuHides()}catch(e){}},VLT[vi]);`;

/** Shared bundle preamble: the `(function(){ _AF; _KC; base; <body> }())` wrapper. `featureKeys` is the
 * flag↔key map for THIS bundle (admin vs self); `allowedKeys` is already `can()`-filtered by the caller,
 * so this is a pure fn of its inputs and the per-tier cache key covers everything. Label rides `_KC`
 * (post-auth) — never a literal, so the served bytes stay neutral/mirror-safe. `appBase` requires https
 * so a misconfigured value can't inject a `javascript:` href. */
/** Strip whole-line comment lines from the injected body before serving. Source keeps its comments for
 * maintainability; the client does not need the prose. Only lines whose first non-space characters are a
 * line comment are dropped — never a trailing comment — so a mid-line double-slash inside a string,
 * regex, or URL is left untouched. Blank runs left behind collapse. Not a minifier: no rename or join. */
/**
 * EVERY COMMENT OUT OF AN EMITTED BODY, and nothing else touched.
 *
 * This used to drop whole-line `//` comments only, which left block comments and trailing comments in
 * the bytes — 5% of the admin bundle, 20% of the console one, in a file whose whole point is that it is
 * the thing sent to a customer's browser. Stripping comments and then shipping most of them is the
 * control disagreeing with its own purpose.
 *
 * ⚠️ IT HAS TO KNOW WHAT A STRING IS. A bundle body contains urls — `https://…` — and a line-based rule
 * got away with ignoring that only because it never removed anything mid-line. The moment trailing
 * comments are in scope, an unaware scanner eats the rest of every line holding a url.
 *
 * ⚠️ AND IT HAS TO HONOUR A BACKSLASH OUTSIDE A STRING TOO. `/^\//` — a path regex, and there are a
 * dozen of them — is the characters slash, caret, backslash, slash, slash: the escaped slash and the
 * literal's own closing delimiter sit next to each other, so a scanner that only escapes inside strings
 * reads that pair as a line comment and eats the rest of the line. It shipped a bundle that would not
 * parse, and `[bundle] emitted JS compiles` caught it on the first run. A backslash outside a string is
 * only ever an escape (a bare one is not valid JavaScript), so the pair is copied opaquely.
 *
 * What it still does NOT model is a regular-expression literal as such, and that is a checked bet rather
 * than an oversight: a regex can only confuse this now if its own body holds an UNESCAPED `//` or `/*`,
 * which means a character class like `/[/*]/` and nothing else. There is none in any body today, and
 * `kit.selftest.ts` proves the whole strip against a real JavaScript parser on every bundle — so the day
 * someone writes one it fails a test instead of shipping a corrupted bundle to every reader.
 *
 * Template literals are handled for completeness only: a body cannot contain a backtick at all, because
 * these bodies ARE template literals (see the guard in templates.selftest.ts).
 */
export function stripComments(js: string): string {
  let out = '';
  for (let i = 0; i < js.length;) {
    const c = js[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < js.length) {
        if (js[j] === '\\') { j += 2; continue; }
        if (js[j] === c) { j++; break; }
        j++;
      }
      out += js.slice(i, j);
      i = j;
    } else if (c === '\\') {
      // An escape and whatever it escapes, opaquely — see the regex note above.
      out += js.slice(i, i + 2);
      i += 2;
    } else if (c === '/' && js[i + 1] === '/') {
      // To the newline, which is KEPT: dropping it would join two statements and hand the result to
      // automatic semicolon insertion.
      while (i < js.length && js[i] !== '\n') i++;
    } else if (c === '/' && js[i + 1] === '*') {
      const end = js.indexOf('*/', i + 2);
      i = end < 0 ? js.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // Whitespace-only lines are what the removals leave behind; collapse them rather than ship a bundle
  // that is a third blank.
  return out.split('\n').map((ln) => (ln.trim() ? ln.replace(/\s+$/, '') : '')).join('\n')
    .replace(/\n{2,}/g, '\n');
}

function wrapBundle(featureKeys: ReadonlyArray<{ flag: string; key: string }>, allowedKeys: string[], env: KitEnv, body: string): string {
  const af = featureKeys.map((f) => `${f.flag}:${allowedKeys.includes(f.key)}`).join(',');
  const label = (env.RINGOTEL_LABEL ?? '').trim() || 'Ringotel';
  const labelShort = (env.RINGOTEL_LABEL_SHORT ?? '').trim() || label;
  const appBaseRaw = (env.RINGOTEL_APP_BASE_URL ?? '').trim();
  const appBase = /^https:\/\//i.test(appBaseRaw) ? appBaseRaw : '';
  // The version line's own config, and ONLY when this caller's tier actually carries the feature — same
  // reasoning as buildSelfBundle stripping appBase: bytes a bundle will not use have no business in it.
  // `url` is '' when the deployment declared PORTAL_RELEASE_NOTES_URL empty, which the body reads as
  // "text only". Whether the reader is senior enough for a link is decided in the browser from their own
  // token, because two callers with the same allowed-key set share these cached bytes.
  // The banner endpoint, only for a tier that carries the feature. https required: this request carries the
  // caller's ns_t, and sending a live credential over plain http is not a mistake worth supporting.
  const bwRaw = (env.STATUS_BANNER_WEBHOOK ?? '').trim();
  const bw = allowedKeys.includes('portal.statusBanner') && /^https:\/\//i.test(bwRaw) ? { bw: bwRaw } : {};
  // The service-notice feed, same rule: only for a tier that carries the feature, and https only.
  const snRaw = (env.SERVICE_NOTICE_URL ?? '').trim();
  const sn = allowedKeys.includes('portal.serviceNotice') && /^https:\/\//i.test(snRaw) ? { sn: snRaw } : {};
  const vl = allowedKeys.includes('portal.versionLine')
    ? { vl: { name: productName(env), ver: VERSION, url: releaseNotesUrl(env) ?? '' } }
    : {};
  const cfg = JSON.stringify({ label, labelShort, appBase, dl: parseDownloads(env), ...vl, ...bw, ...sn });
  return `(function(){
"use strict";
var _AF={${af}};
var _KC=${cfg};
window.__kitCfg=window.__kitCfg||{};window.__kitCfg.af=_AF;window.__kitCfg.kc=_KC;
var B=window.__kitCfg.base;
if(!B)return;
${body}
}());
`;
}

/**
 * ── THE BODIES, COMMENT-FREE, COMPUTED ONCE ────────────────────────────────────────────────────────
 *
 * Stripping used to happen inside wrapBundle, which runs on every bundle BUILD — and a build is every
 * Cache API miss, not once per version: the tier entry carries `max-age=60`, so each tier rebuilds about
 * once a minute in every colo that serves it. The strip depends on nothing but the body, so it belongs
 * where the body does. Module scope runs once per isolate, which makes how THOROUGH the strip is free:
 * the request path no longer pays for it at all.
 *
 * Composed here rather than at each call site so the composition and the strip cannot drift apart —
 * stripping the two halves separately would work today and stop working the moment a body ended
 * mid-comment.
 */
const KIT_ADMIN_JS = stripComments(KIT_COMMON + KIT_ADMIN_BODY);
const KIT_SELF_JS = stripComments(KIT_COMMON + KIT_SELF_BODY);

/** The gated ADMIN bundle (unchanged behavior — same feature body, same FEATURE_KEYS). */
export function buildKitBundle(allowedKeys: string[], env: KitEnv): string {
  return wrapBundle(FEATURE_KEYS, allowedKeys, env, KIT_ADMIN_JS);
}

/** The minimal SELF bundle (own-account features only). Strips `RINGOTEL_APP_BASE_URL` from `_KC` — the
 * self body never uses `appBase` (only `_KC.label`), so the admin-dashboard URL must not ride a bundle
 * served to every ns_t (portal.self defaults `all`). */
export function buildSelfBundle(allowedKeys: string[], env: KitEnv): string {
  return wrapBundle(SELF_FEATURE_KEYS, allowedKeys, { ...env, RINGOTEL_APP_BASE_URL: '' }, KIT_SELF_JS);
}

/** Flag↔key map for the SPK bundle. One entry — but keep the shape so wrapBundle stays uniform. */
export const SPK_FEATURE_KEYS = [
  { flag: 'status', key: 'kit.status' },
  // Rides the same bundle because it shares its machinery (the menu finders, the reader), and because a
  // fourth delivery path for one menu item would be a route, a cache tier and a gate for nine lines. It
  // is a SEPARATE key, though: the two are never held by the same principal at the same moment — one
  // requires masking to be off in practice, the other requires it to be on.
  { flag: 'capture', key: 'kit.captureMenus' },
  // The OneBill links page's Management entry. Same trade as `capture`: the finders and `box()` are
  // already here, so a fourth delivery path for one menu item would be a route, a cache tier and a
  // gate for a handful of lines. The flag is carried now — `onebill.view` is a WIDER audience than the
  // console's, so the bundle already ships to them — and the entry that reads it lands with the page.
  { flag: 'onebill', key: 'onebill.view' },
  // The Ringotel Integration page's Management entry, on the same trade as `onebill` above: the finders
  // and `box()` are already in this bundle, so a separate delivery path for one menu item would be a
  // route, a cache tier and a gate for a handful of lines. The flag is carried from here; the entry that
  // reads it lands with the page. `ringotel.provision.write` deliberately has NO flag — it gates a route,
  // and the page is drawn from the answer the server already gave (see CONSOLE_KEYS_WITHOUT_FLAG).
  { flag: 'provision', key: 'ringotel.provision.view' },
] as const;
export const spkFeaturePolicyKeys = (): string[] => SPK_FEATURE_KEYS.map((f) => f.key);

const SPK_BODY = String.raw`
if(!_AF.status&&!_AF.capture&&!_AF.onebill&&!_AF.provision)return;
// ── the captured stock menus, per role ──────────────────────────────────────────────────────────────
// WHY THIS EXISTS: the editor draws each menu the way the audience you pick would see it, and it gets
// the RULES right because the Worker resolves them. The stock entries it starts from are whatever was on
// the page the console was opened from, read as whoever opened it -- so previewing another role is an
// approximation, and no amount of care in the console changes that. A browser can only be one identity
// at a time, so there is no loading another role's page beside your own.
//
// What there IS: the operator already masquerades. While masked, this bundle offers ONE menu entry that
// stores that role's menu labels here, in the portal page's own localStorage. Un-masqueraded, the
// console reads them back over the bridge and draws from them instead of from your own menus.
//
// Capture, not impersonation. Nothing is sent anywhere and nothing is configured; the whole capability
// is "write down what is already on this screen".
// ⚠️ NAMESPACED PER DEPLOYMENT. The portal is ONE origin, so dev and prod share its localStorage — a
// capture taken while the dev bundle was loaded would otherwise appear in the prod console, and the
// operator would be reading one deployment's menus while editing the other's config. That is exactly the
// class of confusion this feature exists to remove, so it must not introduce one. B is the Worker base
// this bundle was served from, which is the only thing on the page that distinguishes them.
var SK='_svxStock:'+B;
function stockAll(){try{var r=localStorage.getItem(SK);var v=r?JSON.parse(r):null;return(v&&typeof v==='object'&&!Array.isArray(v))?v:{}}catch(e){return{}}}
function stockPut(all){try{localStorage.setItem(SK,JSON.stringify(all));return true}catch(e){return false}}
/**
 * CAPTURE MODE — armed from the console, which is to say from OUTSIDE the masquerade, because that is
 * the only place you can be before you start one.
 *
 * ⚠️ IT HAS NO EXPIRY, AND THAT IS A CONSEQUENCE OF THE DESIGN RATHER THAN AN OVERSIGHT. An earlier
 * sketch captured automatically on entering each masquerade; that needed a timeout, because a mode that
 * writes in the background silently rewrites captures for months and a stale capture is the confusion
 * this feature exists to remove. It also had to decide when a menu was FINISHED, which is not knowable
 * -- our own hide pass re-runs on late timers past the 8s observer disconnect precisely because entries
 * arrive after everything looks settled -- so it would have stored half-built menus that then read as
 * authoritative.
 *
 * Capture on a CLICK dissolves both. The operator confirms the page looks right, and this mode has no
 * ambient behaviour left to go stale: all it decides is whether the button is offered. Its worst failure
 * is an unused button. A mode with no failure state does not need a timeout.
 */
var MODEK='__mode';
function capOn(){var a=stockAll();return !!(a[MODEK]&&a[MODEK].on)}
function capSet(on){var a=stockAll();a[MODEK]={on:!!on,at:new Date().getTime()};return stockPut(a)}
// The DOMAIN this capture was taken in, from the same unverified token decode as the scope, and for the
// same reason: it labels a capture and authorizes nothing.
function myDomain(){try{
var t=tok();if(!t)return'';
var p=t.split('.')[1];if(!p)return'';
var j=JSON.parse(atob(p.replace(/-/g,'+').replace(/_/g,'/')));
return String(j.domain||'').trim()}catch(e){return''}}
// WAS THE APP INTEGRATION SHOWING ON THAT PAGE? The kit's own sign-in and download rows are appended to
// the Apps menu only when the app is active for that user, so their presence is direct evidence. Their
// ABSENCE is weaker — the masked user's self bundle may simply not have loaded — so this reports what it
// saw rather than a verdict, and the console says which it is instead of quietly assuming.
function appRowsSeen(){try{
var ul=appsUl();if(!ul)return false;
for(var i=0;i<ul.children.length;i++){
var c=ul.children[i];
if(c.className&&String(c.className).indexOf('_svxrow')>=0)return true}
return false}catch(e){return false}}
// The scope is read out of the reader's OWN token, unverified, and that is fine because nothing is
// authorized by it: it is a LABEL on a capture. The gate that decides whether capture is available at
// all was decided server-side before this bundle was handed over.
function myScope(){try{
var t=tok();if(!t)return'';
var p=t.split('.')[1];if(!p)return'';
var j=JSON.parse(atob(p.replace(/-/g,'+').replace(/_/g,'/')));
return String(j.user_scope||j.scope||'').trim()}catch(e){return''}}
function stockSave(){
var sc=myScope();
if(!sc){alert('Could not tell which role this session is — nothing captured.');return false}
var all=stockAll();
// The CONTEXT travels with the entries. Without it the console pairs a role's real menus with whatever
// the persona bar happened to be set to — David, reading his own capture: a Basic User on a domain with
// no app still had the app's entry struck through, because the toggles defaulted to on.
var seen=[];try{seen=(window.__kitCfg&&window.__kitCfg.seen)||[]}catch(e){}
all[sc.toLowerCase()]={scope:sc,at:new Date().getTime(),domain:myDomain(),appRows:appRowsSeen(),bases:seen.slice(),menus:spkMenus()};
if(!stockPut(all)){alert('This browser refused to store the capture.');return false}
return {scope:sc,n:((all[sc.toLowerCase()].menus.apps||{}).entries||[]).length
  +((all[sc.toLowerCase()].menus.account||{}).entries||[]).length
  +((all[sc.toLowerCase()].menus.management||{}).entries||[]).length}}
var _spkFrame=null;
// The console runs in box()'s sandboxed iframe: opaque origin, no localStorage, so it cannot fetch the
// Worker itself. It asks US, and we hand back only probe results — never the token.
// What is actually loaded on THIS page. Free to compute — the console's own bundle runs in the portal
// page, so chain loading was never unverifiable; it was unverifiable from inside the sandboxed iframe,
// which is a different claim. Hosts rather than full URLs: an unexpected host is the diagnostic, and a
// list of every script URL on a portal page is noise the reader has to filter.
function spkPage(){
var ho=(window.__kitCfg&&window.__kitCfg.ho)||{};
var present=false,hm={},hosts=[];
try{var hs=document.getElementsByTagName('script');
for(var i=0;i<hs.length;i++){var sc=hs[i].src;if(!sc)continue;
if(ho.u&&sc===ho.u)present=true;
// blob:/data: are how the primary injects the gated bundles — their host is the empty string, which
// rendered as a phantom nameless entry in the list. They are also this kit's own code, so naming them
// would answer a question nobody asked with the one host the reader already knows about.
try{var uu=new URL(sc,location.href);if(uu.protocol==='blob:'||uu.protocol==='data:')continue;if(uu.host)hm[uu.host]=1}catch(x){}}
hosts=Object.keys(hm).sort()}catch(x){}
return {declared:!!ho.u,missing:!!ho.m,preexisting:!!ho.pre,addedByKit:!!ho.add,present:present,hosts:hosts}}
// The portal's own menus as they stand right now, read through the SHARED finders in KIT_COMMON so the
// builder offers to hide exactly the elements the appliers act on. Entries this kit already added are
// skipped (any _svx* class): offering to hide your own addition would be offering to write a config that
// contradicts itself, and the hide would not work anyway — hides run before adds.
function spkMenus(){
var out={};
['apps','account','management'].forEach(function(n){
var ul=null;try{ul=menuUl(n)}catch(x){}
if(!ul){out[n]={present:false,entries:[]};return}
var seen={},entries=[];
for(var i=0;i<ul.children.length;i++){var li=ul.children[i];
if(li.className&&String(li.className).indexOf('_svx')>=0)continue;
// The FIRST label menuHide would match, so what the editor offers to hide is always something hiding
// can actually act on. Reporting a row the hider cannot match would be worse than omitting it: the
// operator ticks a box, pastes the config, and nothing happens anywhere.
var t=menuLabels(li)[0];
// A divider has no text of either kind. Nothing else legitimately reaches here empty.
if(!t||seen[t.toLowerCase()])continue;
seen[t.toLowerCase()]=1;entries.push(t)}
out[n]={present:true,entries:entries}});
return out}
window.addEventListener('message',function(e){
if(!_spkFrame||e.source!==_spkFrame.contentWindow)return;
var d=e.data;if(!d)return;
// Hoisted here so the OneBill, account and baseline handlers below can all use it -- it used to live
// inside the OneBill block alone, which meant the other two would have had to redeclare it or do
// without the route's own words in a failure message.
var owhy=function(e){return (e&&e.body&&e.body.error)?e.body.error:('HTTP '+((e&&e.message)||'request failed'))};
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.pageRequest}'){
try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.pageResponse}',${SPK_BRIDGE.pageKey}:spkPage()},'*')}catch(x){}
return}
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.menusRequest}'){
try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.menusResponse}',${SPK_BRIDGE.menusKey}:spkMenus()},'*')}catch(x){}
return}
// The captures, read back out of THIS page's localStorage -- the console's own frame has none, which is
// the whole reason this pair exists rather than the frame reading them itself.
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.stockRequest}'){
// An optional instruction on the way in: arm or disarm capture. The console cannot write this itself --
// its frame has no storage -- and it is the only surface that exists BEFORE a masquerade, which is when
// arming has to happen.
var q=d.${SPK_BRIDGE.stockKey};
if(q&&typeof q==='object'&&typeof q.mode==='boolean')capSet(q.mode);
// FORGET THE CAPTURES, keep the arming. The captures are data the operator gathered; the toggle is a
// preference about how the tool behaves, and clearing one is not asking to undo the other. Rewritten
// rather than removeItem'd for the same reason.
if(q&&typeof q==='object'&&q.clear===true){var keep=stockAll()[MODEK];var fresh={};if(keep)fresh[MODEK]=keep;stockPut(fresh)}
try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.stockResponse}',${SPK_BRIDGE.stockKey}:stockAll()},'*')}catch(x){}
return}
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.checkRequest}'){
// The candidate rides the query string, so bound it: a URL the edge refuses would come back as an
// opaque failure, and "could not check" must never be shown as "valid".
var c=String(d.${SPK_BRIDGE.checkKey}==null?'':d.${SPK_BRIDGE.checkKey});
// The asker's id, echoed verbatim: two of these can be in flight at once and the frame has to know which
// answer it is holding. We never interpret it.
var cid=d.${SPK_BRIDGE.idKey};
var reply=function(v){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.checkResponse}',${SPK_BRIDGE.idKey}:cid,${SPK_BRIDGE.checkKey}:v},'*')}catch(x){}};
if(c.length>8000){reply({ok:false,error:null,unchecked:'This config is too large to validate from here. Your deployment still validates it at startup, loudly.'});return}
jget('/kit/menus/check?c='+encodeURIComponent(c))
// WARNINGS RIDE ALONG. Accepted-and-still-wrong is a real verdict -- this deployment will take the config
// and some of it will reach nobody -- and the console renders it as neither valid nor rejected. Dropping
// the field here made that whole branch dead code with nothing failing anywhere: the route computed the
// warnings, the page had the wording, and the wire between them carried two fields out of three.
.then(function(r){reply({ok:!!(r&&r.ok),error:(r&&r.error)||null,warnings:(r&&r.warnings)||[]})})
.catch(function(){reply({ok:false,error:null,unchecked:'Could not reach this deployment to validate. Nothing is wrong with the config yet — this check just did not run.'})});
return}
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.resolveRequest}'){
// The preview. Same bound as the check pair and for the same reason -- both ride the query string, and a
// config that previews but will not validate, or the reverse, is a worse state than either refusing.
var q=d.${SPK_BRIDGE.resolveKey}||{};
// Echoed verbatim -- see idKey. A slow answer for the config the operator has already edited past must be
// recognisable AS that, or it lands as the answer to the question now on screen.
var qid=d.${SPK_BRIDGE.idKey};
var rr=function(v){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.resolveResponse}',${SPK_BRIDGE.idKey}:qid,${SPK_BRIDGE.resolveKey}:v},'*')}catch(x){}};
var cc=String(q.c==null?'':q.c);
if(cc.length>8000){rr({unavailable:'This config is too large to preview from here.'});return}
var qs='c='+encodeURIComponent(cc)
+'&domain='+encodeURIComponent(String(q.domain||''))
+(q.scope?'&scope='+encodeURIComponent(String(q.scope)):'')
+(q.user?'&user='+encodeURIComponent(String(q.user)):'');
var aa=q.apps||[];for(var ai=0;ai<aa.length;ai++)qs+='&app='+encodeURIComponent(String(aa[ai]));
jget('/kit/menus/resolve?'+qs)
// ok:false is a config the operator is mid-typing, not a broken preview -- pass the reason through and
// let the page say which of the two it is. UNAVAILABLE is only for "we could not ask".
// EVERY field the page needs, named. This whitelist has dropped one before -- warnings, three lines
// up -- and the failure is silent on both ends: the route computes it, the page has the wording, and
// the wire carries a subset. rawRenames is the rename half's equivalent.
.then(function(r){if(r&&r.ok)rr({plan:r.plan,matched:r.matched,rawAdds:r.rawAdds,rawRenames:r.rawRenames,appsHide:r.appsHide});
else rr({invalid:(r&&r.error)||'This config cannot be resolved.'})})
.catch(function(){rr({unavailable:'Could not reach this deployment to build the preview. Nothing here is a report about your config.'})});
return}
// The OneBill page. It has no ns_t of its own -- sandboxed srcdoc, no origin -- so every read and every
// write it does comes through here. Two operations on one message pair: they answer to the same page and
// share its correlation id, and a second pair would be a second protocol for one screen.
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.onebillRequest}'){
var oq=d.${SPK_BRIDGE.onebillKey}||{};var oid=d.${SPK_BRIDGE.idKey};
var orr=function(v){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.onebillResponse}',${SPK_BRIDGE.idKey}:oid,${SPK_BRIDGE.onebillKey}:v},'*')}catch(x){}};
// EVERY field the page reads, named. The whitelist one branch up has dropped a field before (warnings),
// and the failure is silent on both ends -- so results, and only results, come across for an apply.
// The route's OWN words when it gave any -- a refused apply names the link it would not write, and
// "400" does not. (owhy is declared once, above, for this and the two handlers that follow.)
if(oq.op==='apply'){jpost('/kit/onebill/apply',{ops:oq.ops||[]}).then(function(r){orr({results:(r&&r.results)||[]})}).catch(function(e){orr({unavailable:'The apply did not run: '+owhy(e)+'. Nothing here is a report about what changed.'})});return}
jget('/kit/onebill/links?mode='+(oq.mode==='full'?'full':'quick')+(oq.refresh?'&refresh=1':'')).then(function(r){orr({report:r})}).catch(function(e){orr({unavailable:'Could not load the OneBill report from this deployment: '+owhy(e)+'.'})});
return}
// The account panel. Same page, same ns_t, a separate message pair -- see spkBridge.ts for why.
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.accountRequest}'){
var aq=d.${SPK_BRIDGE.accountKey}||{};var aid=d.${SPK_BRIDGE.idKey};
var arr=function(v){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.accountResponse}',${SPK_BRIDGE.idKey}:aid,${SPK_BRIDGE.accountKey}:v},'*')}catch(x){}};
// EITHER selector, never both -- the route refuses two subjects at once, so sending one is the parent's
// job. ?account= is the only way to open a site row's account; ?domain= is the row the operator clicked.
if(!aq.domain&&!aq.account){arr({unavailable:'Nothing was named, so nothing was loaded.'});return}
var q=aq.account?'account='+encodeURIComponent(aq.account):'domain='+encodeURIComponent(aq.domain||'');
jget('/kit/onebill/account?'+q+(aq.refresh?'&refresh=1':''))
.then(function(r){arr({report:r})})
.catch(function(e){arr({unavailable:'Could not load this account from this deployment: '+owhy(e)+'.'})});
return}
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.baselineRequest}'){
var bq=d.${SPK_BRIDGE.baselineKey}||{};var bid=d.${SPK_BRIDGE.idKey};
var brr=function(v){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.baselineResponse}',${SPK_BRIDGE.idKey}:bid,${SPK_BRIDGE.baselineKey}:v},'*')}catch(x){}};
// EVERY field the route accepts, named. decidedBy is NOT forwarded even if the page sent one, and the
// subject is the ACCOUNT the panel is showing -- a domain would resolve to its whole-domain holder,
// which on a site-linked panel is a different account. The route still resolves the number itself.
jpost('/kit/onebill/baseline',{account:bq.account,group:bq.group,action:bq.action,items:bq.items,all:bq.all,shortfall:bq.shortfall,note:bq.note,offer:bq.offer})
.then(function(r){brr({row:(r&&r.row)||null})})
.catch(function(e){brr({unavailable:'Nothing was recorded: '+owhy(e)+'.'})});
return}
// Moving one item to another account. Same page, same ns_t, its own message pair -- see spkBridge.ts.
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.assignRequest}'){
var gq=d.${SPK_BRIDGE.assignKey}||{};var gid=d.${SPK_BRIDGE.idKey};
var grr=function(v){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.assignResponse}',${SPK_BRIDGE.idKey}:gid,${SPK_BRIDGE.assignKey}:v},'*')}catch(x){}};
// EVERY field the route accepts, named. decidedBy is NOT forwarded even if the page sent one, and
// accountNumber goes across EXACTLY as sent: null is "hand it back to the automatic rule", absent is a
// page bug, and turning the second into the first here would write a decision nobody made. remove is
// forwarded the same way -- true takes ONE account out of an address's set, and the route refuses it on
// any other kind rather than doing the whole-item clear it resembles.
jpost('/kit/onebill/assign?viewing='+encodeURIComponent(String(gq.viewing||'')),{domain:gq.domain,key:gq.key,accountNumber:gq.accountNumber,remove:gq.remove,note:gq.note})
.then(function(r){grr({report:(r&&r.report)||null})})
.catch(function(e){grr({unavailable:'Nothing was moved: '+owhy(e)+'.'})});
return}
// The Ringotel Integration page. Same trade as OneBill above: no ns_t of its own, so every read and
// every write it does comes through here. Three ops on one message pair, unlike the OneBill family --
// SPK_BRIDGE only pins the ENVELOPE (mis-tagging is what idKey/correlation prevents); the page's own
// deliver() (ringotelProvisionPage.ts) decides the PAYLOAD shape per op, and that is pinned by the
// selftest instead: fleet under 'fleet', a domain read under 'checklist' -- the routes return those
// documents BARE, so each branch wraps its own before replying rather than forwarding the raw JSON.
if(d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.provisionRequest}'){
var pq=d.${SPK_BRIDGE.provisionKey}||{};var pid=d.${SPK_BRIDGE.idKey};
var prr=function(v){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.provisionResponse}',${SPK_BRIDGE.idKey}:pid,${SPK_BRIDGE.provisionKey}:v},'*')}catch(x){}};
if(pq.op==='domain'){jget('/kit/ringotel/domain?domain='+encodeURIComponent(pq.domain||'')).then(function(r){prr({checklist:r})}).catch(function(e){prr({unavailable:'Could not load this domain from this deployment: '+owhy(e)+'.'})});return}
// enable's route already answers {outcomes, stoppedAt?, report} -- the page reads v.report, so this one
// forwards unwrapped, unlike its two siblings.
if(pq.op==='enable'){jpost('/kit/ringotel/enable',{domain:pq.domain,step:pq.step,choice:pq.choice||{}}).then(function(r){prr(r)}).catch(function(e){prr({unavailable:'The step did not run: '+owhy(e)+'.'})});return}
jget('/kit/ringotel/fleet'+(pq.refresh?'?refresh=1':'')).then(function(r){prr({fleet:r})}).catch(function(e){prr({unavailable:'Could not load the fleet from this deployment: '+owhy(e)+'.'})});
return}
if(d.${SPK_BRIDGE.tag}!=='${SPK_BRIDGE.request}')return;
jget('/kit/status?format=json&probe=1').then(function(r){
try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.response}',${SPK_BRIDGE.dataKey}:(r&&r.probes)||[]},'*')}catch(x){}
}).catch(function(){try{_spkFrame.contentWindow.postMessage({${SPK_BRIDGE.tag}:'${SPK_BRIDGE.response}',${SPK_BRIDGE.errorKey}:1},'*')}catch(x){}})});
function spkOpen(){
var j=tok();if(!j)return;
// Drop the previous frame reference BEFORE opening: box() removes any existing #_svx, so a stale
// contentWindow here would leave the message handler holding a detached frame. Hygiene, not a hole —
// the event.source=== guard already refuses anything else — but a dangling frame ref invites the next
// reader to assume the guard is weaker than it is.
_spkFrame=null;
fetch(B+'/kit/status',{headers:{Authorization:'Bearer '+j}}).then(function(x){if(!x.ok)throw new Error(x.status);return x.text()})
.then(function(html){box('Super Portal Kit - Integration Console',html,'');
var o=document.getElementById('_svx');_spkFrame=o&&o.querySelector('iframe')})
.catch(function(){alert('Super Portal Kit is unavailable right now.')})}
// The OneBill page, opened the same way and into the same single frame slot: box() removes any existing
// #_svx, so only one of these two pages can be on screen at a time and _spkFrame must point at whichever
// it is. Dropping the reference BEFORE the fetch keeps the handler from answering a detached frame.
function onebillOpen(){
var j=tok();if(!j)return;
_spkFrame=null;
// The domain the portal is already inside, if any — the route re-validates it against this caller's
// own visible domain set (see worker.ts), so appending it here is an offer, not a grant.
var d=dom(),u=B+'/kit/onebill'+(d?'?domain='+encodeURIComponent(d):'');
fetch(u,{headers:{Authorization:'Bearer '+j}}).then(function(x){if(!x.ok)throw new Error(x.status);return x.text()})
.then(function(html){box('OneBill Integration',html,'');
var o=document.getElementById('_svx');_spkFrame=o&&o.querySelector('iframe')})
.catch(function(){alert('The OneBill page is unavailable right now.')})}
// The Ringotel Integration page, opened the same way and into the same single frame slot: box() removes
// any existing #_svx, so only one of these pages can be on screen at a time and _spkFrame must point at
// whichever it is. Dropping the reference BEFORE the fetch keeps the handler from answering a detached
// frame.
function provisionOpen(){
var j=tok();if(!j)return;
_spkFrame=null;
// The domain the portal is already inside, if any — the route re-validates it against this caller's
// own visible domain set (see worker.ts), so appending it here is an offer, not a grant.
var d=dom(),u=B+'/kit/ringotel'+(d?'?domain='+encodeURIComponent(d):'');
fetch(u,{headers:{Authorization:'Bearer '+j}}).then(function(x){if(!x.ok)throw new Error(x.status);return x.text()})
.then(function(html){box(_KC.label+' Integration',html,'');
var o=document.getElementById('_svx');_spkFrame=o&&o.querySelector('iframe')})
.catch(function(){alert('The '+_KC.label+' Integration page is unavailable right now.')})}
/**
 * The masquerade bar. masq() already knew both handles it has — a mask-bar class, or the End
 * Masquerade anchor — because the app-status features had to suppress themselves under a mask. Reusing
 * that rather than inventing a third way to recognise the same bar.
 */
function masqEnd(){try{
// The End Masquerade control itself, by href or by its own words. Its PARENT is the inline row, which is
// the only thing that puts our button beside it rather than under it.
var a=document.querySelector('a[href*="endMasquerade"],a[href*="endMask"],button[onclick*="endMasquerade"]');
if(a)return a;
var c=document.querySelectorAll('.mask-bar a,.mask-bar button,.mask-bar input[type="submit"]');
for(var i=0;i<c.length;i++){
var t=(c[i].textContent||c[i].value||'').trim();
if(/^end\s+masquerad/i.test(t))return c[i]}
return null}catch(e){return null}}
function masqBar(){try{
var e=masqEnd();
if(e&&e.parentNode)return e.parentNode;
return document.querySelector('.mask-bar')}catch(e2){return null}}
/**
 * CAPTURE, BESIDE THE CONTROL YOU WERE ALREADY REACHING FOR. The operator's next action after looking at
 * a masqueraded page is End Masquerade; the capture belongs on the way there, not behind a dropdown.
 * That header region exists ONLY while masquerading, so the control cannot appear anywhere it would be
 * nonsense — which is also why the account-menu entry stays as the fallback rather than the primary.
 *
 * OUR OWN ELEMENT, never a restyle of theirs. Repainting the vendor's bar means fighting their CSS on a
 * live page, and when that goes wrong it reads as "the portal is broken" rather than "this feature is
 * on".
 */
function capBtn(){
if(!(!_AF.status&&_AF.capture)||!capOn())return;
var bar=masqBar();if(!bar||bar.querySelector('._svxcap'))return;
var end=masqEnd();
// ⚠️ IT LOOKS LIKE THEIR BUTTON, FULL STOP -- no colour of our own at all.
//
// Three attempts, and the shape of the mistake is the same each time. Styled from scratch it sat at a
// different height with a different baseline and read as broken. Given their classes but repainted
// purple it read WORSE: their class carries padding, weight, radius and often a gradient or text-shadow,
// and a flat override lands on top of all of it. A control that shouts is only useful if the shouting is
// accurate, and here it was just loud.
//
// The bar it sits in is already unmistakable -- the portal is telling you in orange that you are
// masquerading -- and the label names the role. That is the distinction; it does not need a second one.
// Same tag as the neighbour, because an <a> styled as a button will not take a <button>'s CSS.
var tag=(end&&end.tagName==='A')?'a':'button';
var b=document.createElement(tag);
if(tag==='a')b.href='javascript:void(0)';else b.type='button';
b.className='_svxcap'+((end&&end.className)?' '+end.className:'');
// Spacing only. Anything else is us disagreeing with their stylesheet about their own bar.
b.style.marginRight='8px';b.style.whiteSpace='nowrap';
var sc=myScope();
b.textContent='Remember this role'+(sc?' ('+sc+')':'');
b.title='Store the menus this role sees, in your own browser, for the menu editor to draw.';
b.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();capDo(b)});
// ⚠️ BEFORE the End Masquerade control, IN ITS OWN ROW — appending to the bar put the button on a second
// line under it (David's screenshot), because the bar is a block whose contents are one inline row and
// an appended child starts a new one. Inserting beside the control is also what the placement is FOR:
// the two things you do at the end of looking at a user, next to each other.
if(end&&end.parentNode===bar)bar.insertBefore(b,end);else bar.appendChild(b)}
/** One place decides what a capture SAYS, so the bar button and the menu entry cannot report it
 *  differently. The COUNT is the point: a capture of two entries where you expected nine is the failure
 *  mode a success message without one hides. */
/**
 * @param el        the control that was clicked, which becomes the confirmation
 * @param transient true when that control is about to disappear — a dropdown item, whose menu closes on
 *                  the click that triggered this
 *
 * ⚠️ FEEDBACK HAS TO OUTLIVE THE SURFACE IT IS ON. On the masquerade bar the button stays put, so the
 * label IS the confirmation and a modal would just cost a second click. In the account-menu fallback the
 * dropdown closes the instant you click, taking the label with it — so the capture succeeded and looked
 * like nothing happened at all (observed live, on the fallback entry). There the modal is the only thing that
 * survives, which is the opposite conclusion from the same principle rather than a reversal of it.
 */
function capDo(el,transient){
var r=stockSave();
if(!r)return;
if(transient){alert('Remembered '+r.scope+': '+r.n+' menu entries.\n\nIf that number looks wrong the page '
+'may still have been loading — capture again.\n\nStop masquerading and open Super Portal Kit; the Menus '
+'tab will draw '+r.scope+' from this.');return}
if(!el)return;
// ⚠️ NO alert(). The confirmation belongs ON the control that was just clicked, where the operator is
// already looking — a modal makes them click twice to learn something they can read in place, and this
// is a button they may press several times in a row while walking through roles.
//
// The COUNT is the load-bearing part and it goes in the label: a capture of two entries where you
// expected nine is how you notice you clicked while the page was still loading. What to do about that,
// and where the capture surfaces, are secondary — they ride the tooltip, and the console's own panel
// says both again beside every capture it lists.
el.textContent='\u2713 Remembered '+r.scope+' \u00b7 '+r.n+' entries';
el.title='Stored the menus this role sees. If that number looks wrong the page may still have been '
+'loading — click again to recapture. Stop masquerading and open Super Portal Kit to use it: the Menus '
+'tab will draw '+r.scope+' from this instead of from your own menus.'}

function spkMenu(){
// Management FIRST, account as the FALLBACK — and the fallback is the point, not politeness.
//
// mgmtUl() finds that menu by its toggle's own label, which is the only stable handle it has: it carries
// no id and no href. So it misses on a portal that renames it, on one that does not have it at all, and
// for any scope the portal does not show it to. Until this fallback, every one of those cases left the
// console with NO entry point whatsoever — the bundle shipped, the routes answered, and there was
// nothing to click. It has never bitten us because our portal has the menu; that is exactly the shape of
// bug a single-deployment test never finds.
//
// The account menu is the better fallback because acctUl() does not depend on a NAME: it keys on a
// sign-out entry plus the user's own profile link, and a portal without either is not a portal. Same
// gate either way (kit.status), so which menu carries the entry changes nothing about who can see it.
//
// TWO ENTRIES, ONE PASS. The once-guard is on the <ul>, so a second pass adds nothing -- which means both
// entries have to be decided here or the second one never lands at all. They are separate keys with
// different audiences: onebill.view is the wider one, so a caller can hold it WITHOUT kit.status and must
// still get their entry.
var CAP=!_AF.status&&_AF.capture;
// Never inside a mask. The report names every domain the CALLER can see, and a masked session is not the
// caller -- offering the page there invites reading it as the masked user's own.
var OB=!!_AF.onebill&&!masq();
// Same rule as OB, one key over: the fleet table names every domain the CALLER can see, and a masked
// session is not the caller.
var RP=!!_AF.provision&&!masq();
// ⚠️ THE CAPTURE ENTRY GOES TO THE ACCOUNT MENU, NOT MANAGEMENT-WITH-A-FALLBACK. The console prefers
// Management because that is where an operator tool belongs for an operator. Capture only ever appears
// while masqueraded as someone lower, and those users have no Management menu — so the preference would
// resolve to the fallback every single time, and the primary branch would be dead code pretending to be
// a choice. And it is only the fallback for capture at all: the bar button above is the real home, and
// this is what happens when the bar cannot be found.
// Capture with capture disarmed has nothing to draw -- but that says nothing about the OneBill entry,
// which is a different key on a different surface. Same for the menu CHOICE below: capture prefers the
// account menu because a masked user has no Management menu, and OneBill prefers Management because an
// operator tool belongs there. With both live it is Management-first, which is the OneBill rule.
if(CAP&&!capOn()&&!OB&&!RP)return;
if(!_AF.status&&!CAP&&!OB&&!RP)return;
var ul=(CAP&&!OB&&!RP)?acctUl():mgmtUl(),fallback=false;
if(!ul){ul=acctUl();fallback=!!ul}
// A FALLBACK IS PROVISIONAL. On NS 45 the Management dropdown can render AFTER the first pass, so a pass
// that found no Management menu put the entries in the account menu, and a later pass (the observer runs
// for 8s) found Management and added them there too: both menus carried them (David, 2026-11-30). Once
// the preferred menu exists, withdraw the fallback copy before drawing. Only rows WE marked as a fallback
// are removed -- the capture entry's deliberate account-menu home is not a fallback and is never touched.
if(ul&&!fallback&&!(CAP&&!OB&&!RP)){var fu=acctUl();if(fu&&fu!==ul&&fu.dataset.svxspkfb){var fr=fu.querySelectorAll('li._svxspk');for(var k=0;k<fr.length;k++)fr[k].remove();delete fu.dataset.svxspkfb;delete fu.dataset.svxspk}}
if(!ul||ul.dataset.svxspk)return;
// ⚠️ "CAN the bar take it", not "HAS it taken it". Asking whether the button is already there is a
// question about ORDER, and this pass runs before capBtn in _spkF — so the menu added its own copy and
// the bar then added the button, and both showed (David's screenshot). Asking whether the bar EXISTS is
// order-independent, which matters because both run again on every mutation and the interleaving is not
// ours to control.
if(CAP&&!OB&&!RP&&masqEnd())return;
ul.dataset.svxspk='1';if(fallback)ul.dataset.svxspkfb='1';
// ONE BUILDER FOR BOTH ENTRIES, so they cannot end up styled, marked or positioned differently. Bold,
// because these are operator tools sitting among ordinary per-customer entries and should not read as
// one of them; marked _svxspk so anything walking this menu can tell OUR rows from the portal's (the
// menu builder skips them -- offering to hide our own link would compose a config that contradicts
// itself, and the hide would not work anyway, since hides run before adds).
//
// PREPEND, not append. Two reasons. They belong at the top as the operator entries. And appending made
// the position NON-DETERMINISTIC: managementMenu() (PORTAL_MENUS additions, in the self bundle) also
// appends to this same <ul>, so whichever bundle's fetch resolved first won — observed live moving
// between reloads. insertBefore(firstChild) is stable regardless of which runs first.
var ent=function(label,title,fn){
var li=document.createElement('li');li.className='_svxspk';
var a=document.createElement('a');a.href='javascript:void(0)';a.textContent=label;
a.style.fontWeight='600';
if(title)a.title=title;
a.addEventListener('click',function(e){e.preventDefault();fn(a)});
li.appendChild(a);
ul.insertBefore(li,ul.firstChild);
return a};
// FIRST, so the console lands on top of it (David, 2026-09-02): prepend order is last-wins, and the
// operator's own console stays the first entry. For a caller holding only onebill.view this is the sole entry.
// RP is coded immediately before OB, on the same prepend rule: with both live the screen reads OneBill,
// Ringotel, console.
if(RP)ent(_KC.label+' Integration','Enable a domain for the app and audit every organization against the connection template.',provisionOpen)
if(OB)ent('OneBill Integration','Which OneBill billing account each domain and site is linked to.',onebillOpen)
// SECOND, on top. The console, or -- masked in, where the console's own gate refuses the effective identity -- the
// capture entry. Never both: those two gates are mutually exclusive in practice. Naming the role in the
// capture label is the point, it is the one confirmation that the masquerade is actually in effect
// before you store anything.
if(_AF.status||(CAP&&capOn()))ent(CAP?('Remember this role\u2019s menus'+(myScope()?' ('+myScope()+')':'')):'Super Portal Kit',
// In the account menu it sits among the reader's OWN account entries, where an operator tool is more out
// of place than it is in Management. Say where it landed rather than let it read as one of them.
fallback?'Operator console. Shown here because this portal has no Management menu.':'',
// TRANSIENT: the capture entry lives in a dropdown that closes on the click, so its confirmation has to
// outlive the control.
function(a){if(!CAP){spkOpen();return}capDo(a,true)})}
var _spkF=[{p:/^\//,m:capBtn},{p:/^\//,m:spkMenu}];
function spkRun(){for(var i=0;i<_spkF.length;i++){try{if(_spkF[i].p.test(location.pathname))_spkF[i].m()}catch(e){}}}
var _spkRaf=0;function spkSched(){if(_spkRaf)return;_spkRaf=requestAnimationFrame(function(){_spkRaf=0;spkRun()})}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',spkRun);else spkRun();
var _spkOb=new MutationObserver(spkSched);_spkOb.observe(document.documentElement,{childList:true,subtree:true});
setTimeout(function(){_spkOb.disconnect()},8000);
`;

/** The operator console bundle. Its own file, not a flag inside the admin bundle: folding it in would
 *  ship these bytes to every Office Manager behind a cosmetic self-hide. Strips RINGOTEL_APP_BASE_URL
 *  for the same reason buildSelfBundle does — this body never uses it.
 *
 *  It ALSO strips `PORTAL_APP_DOWNLOADS`, which is not about bytes but about reachability: `wrapBundle`
 *  calls `parseDownloads`, which THROWS on malformed JSON, and `/kit/spk.js` is served ahead of the
 *  Group-2 validator (`appAccessConfigError`) that would otherwise have caught it. A thrown
 *  `AppAccessConfigError` is not an `HttpError`, so the console route's catch answers a bare
 *  `{"error":"Request failed"}`, the injected primary silently drops the non-200, and the operator loses
 *  the Management-menu entry that leads to the one page that names the broken setting. The console must
 *  survive exactly the class of config it exists to report — and this body never reads `_KC.dl`. */
/** Same once-per-isolate treatment as the other two; declared here because SPK_BODY is declared below
 *  them and a `const` is not hoisted. */
const SPK_JS = stripComments(KIT_COMMON + SPK_BODY);

export function buildSpkBundle(allowedKeys: string[], env: KitEnv): string {
  return wrapBundle(SPK_FEATURE_KEYS, allowedKeys, { ...env, RINGOTEL_APP_BASE_URL: '', PORTAL_APP_DOWNLOADS: '' }, SPK_JS);
}
