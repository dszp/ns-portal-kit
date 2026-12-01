/**
 * Offline test for the Worker-served injection routes (no workerd): stubs `caches` + `fetch`, mocks the
 * ASSETS (R2) binding, and drives worker.fetch. Mirrors portal.selftest.ts.
 *   pnpm test:kit
 */
import { Script, runInNewContext } from 'node:vm';
import { buildKitBundle, buildSelfBundle, buildSpkBundle, featurePolicyKeys, selfFeaturePolicyKeys, primaryJs, SELF_FEATURE_KEYS, SPK_FEATURE_KEYS, FEATURE_KEYS } from './kit.js';
import { keysDeliveredBy, FEATURE_REGISTRY } from './features.js';
import { parseManifest, kitGateAllows, kitConfigError, stripComments } from './kit.js';
import * as esbuild from 'esbuild';
import { VERSION } from './brand.js';
import { SPK_BRIDGE } from './spkBridge.js';
import { ringotelProvisionHtml, type ProvisionDoc } from './ringotelProvisionPage.js';
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ISS = 'portal.example.com'; // NOT 'manage.example.com' — that's setup.ts's placeholder (would trip /health)
const ORIGIN = 'https://manage.example.com';
const mkTok = (claims: Record<string, unknown>) =>
  `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ aud: 'ns', iss: ISS, exp: Math.floor(Date.now() / 1000) + 3600, ...claims })}.sig`;

class MemoryCache {
  store = new Map<string, Response>();
  async match(req: Request) { const r = this.store.get(req.url); return r ? r.clone() : undefined; }
  async put(req: Request, res: Response) { this.store.set(req.url, res.clone()); }
}
(globalThis as any).caches = { default: new MemoryCache() };

(globalThis as any).fetch = async (input: string) => {
  const u = new URL(String(input));
  const path = u.pathname.replace(/^\/ns-api\/v2/, '');
  if (path === '/jwt') return new Response('{}', { status: 200 }); // live-check: any valid-local token is "valid"
  return new Response('[]', { status: 404 });
};

// A minimal R2-like ASSETS binding: get(key) → { text() } for known keys, else null.
const ASSET_KEYS = new Set(['pub', 'authed', 'adm', 'sadm']);
const makeAssets = () => ({
  async get(key: string) {
    return ASSET_KEYS.has(key) ? { text: async () => `/*asset:${key}*/` } : null;
  },
});

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗ FAIL'} ${m}`); };

const MANIFEST = JSON.stringify([
  { name: 'pub', from: 'r2:pub', auth: 'public' },
  { name: 'authed', from: 'r2:authed', auth: 'all' },
  { name: 'adm', from: 'r2:adm', auth: 'office_manager' },
  { name: 'sadm', from: 'r2:sadm', auth: 'reseller' },
  { name: 'ext', from: 'url:https://cdn.example.com/x.js', auth: 'public' },
]);

// Identities
const reseller = mkTok({ sub: 'admin@0000.12345.service', user_scope: 'Reseller', domain: '0000.12345.service' });
const reseller2 = mkTok({ sub: 'other@0000.12345.service', user_scope: 'Reseller', domain: '0000.12345.service' });
const realOM = mkTok({ sub: '105@acme.example', user_scope: 'Office Manager', domain: 'acme.example' });
const basic = mkTok({ sub: '100@acme.example', user_scope: 'Basic User', domain: 'acme.example' });

(async () => {
  const { default: worker } = await import('./worker.js');
  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;

  const baseEnv = {
    NS_SERVER: 'mock.local', PORTAL_MODE: '1', NS_PORTAL_ISS: ISS, ALLOWED_ORIGINS: 'https://manage.example.com',
    PORTAL_HANDOFF_URL: 'https://vendor.example.com/router.js', PORTAL_SECONDARIES: MANIFEST,
    RINGOTEL_LABEL: 'App', RINGOTEL_APP_BASE_URL: 'https://app.example.com',
  };
  const env = { ...baseEnv, ASSETS: makeAssets() };
  const call = (path: string, tok?: string, e: any = env) => {
    const headers: Record<string, string> = { Origin: ORIGIN };
    if (tok) headers.Authorization = `Bearer ${tok}`;
    return worker.fetch(new Request(`https://svc.dev${path}`, { headers }), e, ctx);
  };

  // ── Public primary ───────────────────────────────────────────────────────────────
  {
    const r = await call('/p.js'); // default basename, no auth
    ok(r.status === 200, '[primary] default /p.js → 200 no-auth');
    ok((r.headers.get('content-type') || '').includes('text/javascript'), '[primary] served as text/javascript');
    ok((r.headers.get('cache-control') || '').includes('public'), '[primary] public cache');
    const body = await r.text();
    ok(body.includes('/kit/portal.js') && body.includes('currentScript'), '[primary] bootstrap fetches gated bundle, derives base from currentScript');
    ok(!body.includes('"App"'), '[primary] public primary carries NO white-label label');
    let pOk = true; try { new Script(body); } catch (e) { pOk = false; }
    ok(pOk, '[primary] emitted primary compiles');
    ok(body.includes('__kitCfg.loaded'), '[primary] once-guard present (idempotent — no double handoff on reload/Load-now)');
  }
  // Handoff nag: reseller-only, fires only when PORTAL_HANDOFF_URL is ABSENT (not "").
  {
    const missing = primaryJs({});                          // no PORTAL_HANDOFF_URL → absent
    const silent = primaryJs({ PORTAL_HANDOFF_URL: '' });   // present-empty → intentional none
    ok(missing.includes('HANDOFF_MISSING=true') && silent.includes('HANDOFF_MISSING=false'), '[nag] absent handoff → HANDOFF_MISSING=true; "" → false (silent)');
    ok(missing.includes('function kitNag') && missing.includes('if(!_isReseller(_scope()))return'), '[nag] reseller gate present (no TEMP bypass shipped)');
    ok(!missing.includes('TEMP-VISUAL-TEST'), '[nag] no TEMP-VISUAL-TEST scaffolding in the served primary');
    let nOk = true; try { new Script(missing); } catch (e) { nOk = false; }
    ok(nOk, '[nag] primary with the nag compiles');
  }
  ok((await call('/custom.js', undefined, { ...env, PRIMARY_BASENAME: 'custom' })).status === 200, '[primary] overridden basename /custom.js → 200');
  ok((await call('/p.js', undefined, { ...env, PRIMARY_BASENAME: 'custom' })).status !== 200, '[primary] non-configured basename /p.js not served when basename=custom (falls through)');

  // ── Gated bundle /kit/portal.js ────────────────────────────────────────────────────
  ok((await call('/kit/portal.js')).status === 401, '[bundle] no bearer → 401');
  ok((await call('/kit/portal.js', basic)).status === 403, '[bundle] Basic User (no portal.access) → 403');
  {
    const r = await call('/kit/portal.js', reseller);
    ok(r.status === 200, '[bundle] reseller → 200');
    ok((r.headers.get('cache-control') || '').includes('private') && (r.headers.get('vary') || '').includes('Authorization'), '[bundle] private,max-age + Vary: Authorization');
    ok((r.headers.get('access-control-allow-origin') || '') === 'https://manage.example.com', '[bundle] CORS spread by hand');
    const body = await r.text();
    ok(body.includes('callflow:true') && body.includes('orgStatus:true') && body.includes('userStatus:true') && body.includes('orgList:true'), '[bundle] reseller _AF: all features on');
    ok(body.includes('profileStatus:true') && body.includes('activate:true') && body.includes('resetPassword:true'), '[bundle] reseller _AF: profile activation features on');
    // Compile-only (never run): validates the emitted bundle parses, proving String.raw preserved the
    // regex backslashes (a collapsed `/^\/portal/` → `/^/portal/` would be a SyntaxError here).
    let syntaxOk = true; try { new Script(body); } catch (e) { syntaxOk = false; }
    ok(syntaxOk, '[bundle] emitted JS compiles (String.raw kept the regex backslashes intact)');
    ok(body.includes('user-toolbar') && body.includes('/rapp/org') && body.includes('svx-appcol') && body.includes('Call Flow Diagram'), '[bundle] folded features present (banner + columns + call-flow)');
    ok(body.includes('/rapp/activate') && body.includes('/rapp/resetPassword') && body.includes('profile-panel-main') && body.includes('jpost'), '[bundle] profile activation feature folded (activate + reset + jpost)');
    ok(body.includes('force:true') && body.includes('Force-activate') && body.includes('_isRes'), '[bundle] reseller runtime force-activate override present');
    ok(!body.includes('UserEmailAddress') && body.includes('hasEmail===false'), '[bundle] activation reads hasEmail from /rapp/user, not the page (NS 45 moved the email inputs to the Security tab)');
    ok(!body.includes('panel.appendChild(fs)') && body.includes('function actAnchor('), '[bundle] App Status renders only before the Caller ID fieldset — no fallback append, so the Security tab gets no copy');
    ok(body.includes('repair:true') && body.includes('/rapp/repair'), '[bundle] reseller _AF: repair on, route folded');
    ok(body.includes("'Repair '+_KC.label"), '[bundle] repair button is white-labeled through _KC.label');
    ok(!/Repair failed: '\+\(\(b&&b\.error/.test(body) && body.includes('Repair did not finish. Run Repair again.'), '[bundle] repair failures show neutral panel text, never the server message');
    ok(/_AF\.repair[^\n]*_isRes\(\)/.test(body) && /repair while masquerading/.test(body), '[bundle] repair is reseller-gated client-side and disabled under a mask');
    ok(body.includes('"label":"App"'), '[bundle] gated bundle carries the deployment label from RINGOTEL_LABEL');
    ok(body.includes('"appBase":"https://app.example.com"'), '[bundle] https app-base carried into _KC');
    // The toolbar item's shape, asserted per claim rather than as one merged grep: the DOMAIN carries the
    // dashboard link now, and the SSO pill is drawn from the server's `sso` verdict (both states), never
    // from the client re-deriving the service-name comparison it cannot see the config for.
    ok(body.includes('NS SSO off'), '[bundle] banner carries the SSO-off pill text');
    ok(body.includes('r.sso===true'), '[bundle] banner branches on the SERVER-graded r.sso (no client-side re-derivation)');
    ok(/appDomain[^\n]*href/.test(body), '[bundle] the app domain is the anchor that carries the dashboard href');
  }
  {
    const r = await call('/kit/portal.js', realOM);
    ok(r.status === 200, '[bundle] OM → 200');
    const body = await r.text();
    ok(body.includes('callflow:false') && body.includes('orgStatus:false') && body.includes('userStatus:true') && body.includes('orgList:false'), '[bundle] OM _AF: only userStatus on (per the feature registry defaults)');
    ok(body.includes('profileStatus:true') && body.includes('activate:true') && body.includes('resetPassword:true'), '[bundle] OM _AF: profile activation features on (office_manager default)');
    ok(body.includes('repair:false'), '[bundle] OM _AF: repair off (reseller default)');
  }
  {
    const a = await (await call('/kit/portal.js', reseller)).text();
    const b = await (await call('/kit/portal.js', reseller2)).text();
    ok(a === b, '[bundle] same-tier byte-identity (two distinct resellers → identical bytes)');
  }
  // Source neutrality (unit-level, bypassing the per-tier cache which keys on host+tier+VERSION, not
  // labels): buildKitBundle with NO white-label env defaults to 'Ringotel' and carries no SV specifics —
  // proves the mirror-bound KIT_FEATURE_BODY has no deployment literals.
  {
    // Tests the INVARIANT rather than a list of historical brand words: a white-label value reaches the
    // bundle only via env, so a bundle built with no env must not contain it. That can't go stale when a
    // new brand term appears, and it keeps deployment-specific strings out of this (mirror-bound) file.
    const BRAND_PROBE = 'ZZ-BRAND-PROBE-9137';
    const branded = buildKitBundle(featurePolicyKeys(), { RINGOTEL_LABEL: BRAND_PROBE });
    ok(branded.includes(BRAND_PROBE), '[neutral] a white-label value DOES reach the bundle when set in env');
    const neutral = buildKitBundle(featurePolicyKeys(), {});
    ok(neutral.includes('"label":"Ringotel"'), '[neutral] no RINGOTEL_LABEL → label defaults to "Ringotel"');
    ok(!neutral.includes(BRAND_PROBE), '[neutral] and no white-label value is baked into the source (mirror-safe)');
    let ok2 = true; try { new Script(neutral); } catch (e) { ok2 = false; }
    ok(ok2, '[neutral] neutral bundle also compiles');
  }
  // ⚠️ TWO ASSERTION-FREE BLOCKS WERE DELETED HERE (2026-08-11, found by review). They built an env and
  // called a route and then asserted NOTHING — the response was never read, and the second one did not
  // even make the call. They dated from before the 0.3.0 split, when a non-portal mode existed: the
  // property they described ("a non-portal env must not serve the gated bundle") went away with
  // PORTAL_MODE and ALLOW_UNGATED_SERVICE_TOKEN, and the husks stayed behind reading as coverage for a
  // security property that no longer has a mode to be violated in.
  //
  // Deleted rather than given assertions, deliberately: writing a test for a mode this Worker no longer
  // has would be inventing coverage twice over. What replaces them is nothing, and that is the honest
  // state — the delivery gates that DO exist are covered by the [self-route] and [fence] blocks below.

  // ── Self bundle builder + primary fetch (Task 2, 2026-07-18) ──────────────────────
  {
    const prim = primaryJs(baseEnv);
    ok(prim.includes('/kit/self.js') && prim.includes('/kit/portal.js'), '[primary] fetches both self and admin bundles');
    ok(!prim.includes('"App"'), '[primary] still carries NO label after adding the self fetch');
    const allSelf = buildSelfBundle(selfFeaturePolicyKeys(), baseEnv);
    ok(allSelf.includes('appStatus:true') && allSelf.includes('devices:true') && allSelf.includes('resetPassword:true'), '[self] all me.* _AF on when allowed');
    ok(allSelf.includes('phones-panel-home') && allSelf.includes('/me/status') && allSelf.includes('softphone-panel-home'), '[self] home widget present (panel + /me/status + card class)');
    ok(allSelf.includes('"label":"App"'), '[self] self bundle carries the deployment label from RINGOTEL_LABEL (post-auth)');
    ok(allSelf.includes('"appBase":""'), '[self] appBase STRIPPED from the self bundle (KIT_SELF_BODY never uses it; not disclosed to every ns_t)');
    let sOk = true; try { new Script(allSelf); } catch { sOk = false; }
    ok(sOk, '[self] emitted self bundle compiles (String.raw kept regex backslashes)');
    ok(allSelf.includes('function mgmtIndent(') && allSelf.includes('m:mgmtIndent') && allSelf.includes("getElementById('admin-menu-list')"), '[bundle] Management menu found by its NS 45 id, and its link-less portal rows get a sibling link\'s padding');
    ok(allSelf.includes('function ddHover(') && allSelf.includes('#admin-menu-list>li[data-svxind]{cursor:pointer}') && allSelf.includes('li[data-svxind]:hover'), '[bundle] link-less Management rows get a pointer cursor and the theme\'s dropdown hover colors');
    const minSelf = buildSelfBundle(['me.appStatus'], baseEnv);
    ok(minSelf.includes('appStatus:true') && minSelf.includes('devices:false') && minSelf.includes('resetPassword:false'), '[self] appStatus-only tier: devices/reset off');
    const SELF_BRAND_PROBE = 'ZZ-SELF-BRAND-PROBE-4482';
    const brandedSelf = buildSelfBundle(selfFeaturePolicyKeys(), { RINGOTEL_LABEL: SELF_BRAND_PROBE });
    const neutralSelf = buildSelfBundle(selfFeaturePolicyKeys(), {});
    ok(brandedSelf.includes(SELF_BRAND_PROBE), '[self] a white-label value reaches the self bundle from env');
    ok(neutralSelf.includes('"label":"Ringotel"') && !neutralSelf.includes(SELF_BRAND_PROBE), '[self] neutral source (mirror-safe)');
    const adm = buildKitBundle(featurePolicyKeys(), baseEnv);
    ok(adm.includes('callflow:true') && adm.includes('resetPassword:true') && adm.includes('repair:true') && adm.includes('profileAppAccess:true') && !adm.includes('appStatus:'), '[admin] admin bundle carries the admin flags incl. repair + profileAppAccess, no me.* flag');
  }

  // ── Self entry + fence + /kit/self.js route (Task 3, 2026-07-18) ──────────────────
  {
    ok((await call('/kit/self.js')).status === 401, '[self-route] no bearer → 401');
    {
      const r = await call('/kit/self.js', basic); // Basic User: passes portal.self (all), fails portal.access
      ok(r.status === 200, '[self-route] Basic User → 200 (self tier admits them)');
      const body = await r.text();
      ok(body.includes('appStatus:true') && body.includes('devices:false') && body.includes('resetPassword:false'), '[self-route] Basic tier: appStatus on, off-defaults off');
      ok((r.headers.get('cache-control') || '').includes('private'), '[self-route] private cache');
    }
    ok((await call('/kit/self.js', reseller)).status === 200, '[self-route] reseller also gets the self bundle (own home widget)');
    // Fence: a self principal (Basic) is refused on every admin surface.
    ok((await call('/kit/portal.js', basic)).status === 403, '[fence] Basic → admin bundle 403 (unchanged)');
    ok((await call('/domains', basic)).status === 403, '[fence] Basic → /domains 403 (fenced)');
    ok((await call('/flow?domain=acme.example&kind=user&ref=100', basic)).status === 403, '[fence] Basic → /flow 403');
  }

  // ── Secondary manifest /kit/asset/<name>.js ─────────────────────────────────────────
  {
    const r = await call('/kit/asset/pub.js'); // public, no auth
    ok(r.status === 200, '[asset] public served no-auth → 200');
    ok((r.headers.get('cache-control') || '').includes('public'), '[asset] public → public cache');
  }
  ok((await call('/kit/asset/authed.js')).status === 401, '[asset] all level, no ns_t → 401');
  {
    const r = await call('/kit/asset/authed.js', basic); // any valid ns_t
    ok(r.status === 200, '[asset] all level, any valid ns_t → 200');
    ok((r.headers.get('cache-control') || '').includes('private') && (r.headers.get('vary') || '').includes('Authorization'), '[asset] gated → private + Vary');
  }
  ok((await call('/kit/asset/adm.js', basic)).status === 403, '[asset] office_manager level, Basic User → 403');
  ok((await call('/kit/asset/adm.js', realOM)).status === 200, '[asset] office_manager level, OM → 200');
  ok((await call('/kit/asset/sadm.js', realOM)).status === 403, '[asset] reseller level, OM (not reseller) → 403');
  ok((await call('/kit/asset/sadm.js', reseller)).status === 200, '[asset] reseller level, reseller → 200');
  ok((await call('/kit/asset/nope.js', reseller)).status === 404, '[asset] unknown name → 404');
  ok((await call('/kit/asset/ext.js', reseller)).status === 404, '[asset] url: entry not Worker-served → 404');

  // r2: entry but ASSETS binding absent → loud 500
  ok((await call('/kit/asset/pub.js', undefined, { ...baseEnv })).status === 500, '[asset] r2: entry with no ASSETS binding → 500 loud');

  // ── kitConfigError: loud 500 on bad static config ───────────────────────────────────
  ok((await call('/kit/portal.js', reseller, { ...env, PRIMARY_BASENAME: 'Bad Name!' })).status === 500, '[cfg] bad PRIMARY_BASENAME → 500');
  ok((await call('/kit/portal.js', reseller, { ...env, PORTAL_SECONDARIES: '{not json' })).status === 500, '[cfg] bad PORTAL_SECONDARIES → 500');
  // A secondary with an unknown/legacy auth level fails LOUD at config time (uniform pre-auth 500), not
  // per-request. `admin` was a dropped preset; it's now an unknown level.
  ok((await call('/kit/portal.js', reseller, { ...env, PORTAL_SECONDARIES: JSON.stringify([{ name: 'x', from: 'r2:x', auth: 'admin' }]) })).status === 500, '[cfg] secondary unknown/legacy auth level → 500');
  ok((await call('/kit/portal.js', undefined, { ...env, PORTAL_SECONDARIES: JSON.stringify([{ name: 'x', from: 'r2:x', auth: 'wizard' }]) })).status === 500, '[cfg] secondary unknown auth level → 500 pre-auth (no bearer)');
  ok((await call('/kit/portal.js', reseller, { ...env, PORTAL_HANDOFF_URL: 'http://insecure.example' })).status === 500, '[cfg] non-https PORTAL_HANDOFF_URL → 500');
  ok((await call('/kit/portal.js', reseller, { ...env, RINGOTEL_APP_BASE_URL: 'javascript:alert(1)' })).status === 500, '[cfg] non-https RINGOTEL_APP_BASE_URL → 500');
  ok(buildKitBundle(featurePolicyKeys(), { RINGOTEL_APP_BASE_URL: 'javascript:alert(1)' }).includes('"appBase":""'), '[neutral] buildKitBundle defensively drops a non-https appBase (no javascript: href)');

  // ── /health still works + reflects PORTAL_HANDOFF_URL signal under portal mode ──────
  {
    const configured = async (e: any) => (await (await call('/health', undefined, e)).json() as any).configured;
    ok((await configured(env)) === true, '[health] handoff set → configured:true');
    const { PORTAL_HANDOFF_URL: _drop, ...noHandoff } = env as any;
    ok((await configured(noHandoff)) === false, '[health] portal mode + handoff ABSENT → configured:false');
  }

  // ── health markers in the users column (Task 4, 2026-07-19) ────────────────────────
  {
    const src = buildKitBundle(featurePolicyKeys(), {});
    ok(src.indexOf('health') !== -1, '[kit] colFill reads the health field');
    ok(src.indexOf('broken') !== -1, '[kit] colFill distinguishes broken severity');
    ok(/var\s+_h\s*=/.test(src), '[kit] health marker uses a var (ES5 style, matches bundle)');
    new Script(src); // throws SyntaxError if the hand-written browser JS is malformed
    ok(true, '[kit] bundle with health markers still parses');
  }

  // ── the connection name / conflict warning reach the Users-column tooltip (Task 12 fix round) ──
  {
    const src = buildKitBundle(featurePolicyKeys(), {});
    ok(src.indexOf('s.connection') !== -1, '[kit] colFill reads the connection field');
    ok(src.indexOf('s.warning') !== -1, '[kit] colFill reads the warning field');
    // Pin the EXACT construct, not just substring presence: a conflict must be checked in the SAME
    // if/else-if as the connection name, warning branch FIRST — otherwise a later edit could show both,
    // or show the name and silently drop the warning. Also pins that a conflict is marked 'broken', the
    // same red the pre-existing health.severity==='broken' path already uses (one visual language for
    // "something is wrong here"), and that it does NOT reuse the health tooltip's ' · ' join blindly
    // without also being reachable when s.activated is false (no leading `&&s.activated` gate).
    const WARN_THEN_NAME = "if(s&&s.warning){ti=(ti?ti+' · ':'')+'connection conflict';st=st?st+' broken':'broken'}else if(s&&s.connection){ti=(ti?ti+' · ':'')+s.connection}";
    ok(src.includes(WARN_THEN_NAME), '[kit] colFill checks warning BEFORE connection, in one if/else-if (conflict outranks the name)');
    new Script(src);
    ok(true, '[kit] bundle with connection/warning markers still parses');
  }

  // ── Apps-menu rendering in the self bundle (Task 6, 2026-07-21) ─────────────────────
  {
    const b = buildSelfBundle(['me.appAccess', 'portal.self'], {} as any);
    ok(b.includes('app-menu-list'), '[kit] self bundle targets the Apps menu');
    // Whole-bundle substring checks on 'app-menu-list'/'stopPropagation' alone would stay green even
    // if the guard were moved BACK into the per-row builders (row()/link()) — the exact regression
    // this design guards against (a click's target is the nearest common ancestor of mousedown and
    // mouseup, so drag-selecting text and releasing outside a row resolves to the <ul>, above any
    // per-row listener — verified live on the production portal). Pin two properties instead:
    // 1) the exact <ul>-level guard string is present (including its anchor exception), and
    // 2) stopPropagation appears EXACTLY ONCE in this bundle. Moving it into row()/link() either
    // removes this exact string or raises the count, so either mutation fails.
    const UL_GUARD = "ul.addEventListener('click',function(e){if(!e.target.closest('a[href]'))e.stopPropagation()});";
    ok(b.includes(UL_GUARD), '[kit] click guard is on the <ul>, not per row');
    const stopPropCount = (b.match(/stopPropagation/g) || []).length;
    ok(stopPropCount === 1, '[kit] click guard is on the <ul>, not per row');
    // Assert the ABSENCE of branding without naming a brand — this file is published, so spelling the
    // white-label name here would be the very leak the assertion exists to prevent. With no
    // RINGOTEL_LABEL configured the bundle must carry the neutral vendor default and nothing else.
    ok(b.includes('"label":"Ringotel"'), '[kit] unbranded env ⇒ neutral default label, no white-label literal');
    let aaOk = true; try { new Function(b); } catch (e) { aaOk = false; }
    ok(aaOk, '[kit] self bundle with app-access still parses');
    // aaFetch must memoise the IN-FLIGHT PROMISE, not the resolved value — the old pattern
    // (`if(_aa){cb(_aa);return}` gated on a value only set inside the .then) let two callers arriving
    // before the first response each fire their own request. Pin both directions: the new dispatch
    // is present, and the old resolve-only-memo dispatch string is gone (a revert reintroduces it).
    ok(b.includes('_aaP'), '[kit] aaFetch memoises the in-flight promise (not just the resolved value)');
    ok(!b.includes('if(_aa){cb(_aa);return}'), '[kit] aaFetch memoises the in-flight promise (not just the resolved value)');
  }

  // ── Home-card sign-in details (Task 7, 2026-07-21) ──────────────────────────────
  {
    const b = buildSelfBundle(['me.appAccess', 'me.appStatus', 'portal.self'], {} as any);
    ok(b.includes('_svx_home'), '[kit] home card still built');
    // The sign-in verbiage now lives in ONE place — aaModel — so the menu, home card, and admin block
    // share it and cannot fork. The domain helper text (and each per-mode string) therefore appears
    // EXACTLY ONCE in the bundle. A revert that re-inlines the strings into a surface raises the count
    // and fails this; a surface that stops sourcing aaModel drops the aaModel reference below.
    ok((b.match(/The same for everyone in your organization\./g) || []).length === 1, '[kit] domain helper text lives once (aaModel), not forked per surface');
    ok((b.match(/Your portal password/g) || []).length === 1, '[kit] password verbiage lives once (aaModel)');
    // The password's location is a per-org setting; when the server could read it we say the true thing,
    // and when it could not we keep the hedge rather than assert either case.
    ok(b.includes('function pwHint(r)') && b.includes('r.hPIE===false') && b.includes('r.hPIE===true'),
      '[kit] the password hint branches on the org\'s reported setting');
    ok(b.includes('In the email itself, or behind the one-time link in it.'),
      '[kit] ...and still hedges when the setting is unknown');
    ok(b.includes('function aaModel(') && b.includes('function copyBtn(') && b.includes('function aaDownloads('), '[kit] shared sign-in helpers present');
    ok((b.match(/aaModel\(/g) || []).length >= 3, '[kit] both self surfaces (menu + home) source the shared aaModel (call + 2 uses)');
    ok(b.includes("b.title='Click to copy'"), '[kit] copy button carries a Click to copy tooltip');
    ok(b.includes('_KC.dl'), '[kit] downloads render from _KC.dl via aaDownloads');
    // Absence of branding, asserted without naming a brand — see the note above.
    ok(b.includes('"label":"Ringotel"'), '[kit] home card: unbranded env ⇒ neutral default label');
    let hcOk = true; try { new Function(b); } catch (e) { hcOk = false; }
    ok(hcOk, '[kit] self bundle with home-card sign-in details still parses');
  }

  // ── Menu config: static add/hide, independent of the sign-in surface (2026-07-22) ──
  {
    const b = buildSelfBundle(['me.menuConfig', 'portal.self'], {} as any);
    ok(b.includes('menuConfig:true') && b.includes('appAccess:false'), '[menus] menuConfig-only tier: menu flag on, sign-in flag off');
    ok(b.includes('!_AF.appAccess&&!_AF.menuConfig'), '[menus] the Apps menu runs when EITHER surface is enabled');
    // The internal guard is unreachable unless the DISPATCHER also admits menuConfig — asserting only the
    // guard string let a menus-only deployment silently do nothing while every test still passed.
    ok(b.includes('return !!_AF.appAccess||!!_AF.menuConfig'), '[menus] the dispatcher gate admits a menuConfig-only tier (not just the inner guard)');
    ok(b.includes('r.menus&&r.menus.apps'), '[menus] the client consumes the server-resolved per-menu plan');
    ok(b.includes('_svxadd'), '[menus] added entries carry a marker class (idempotency + identifiable)');
    ok(b.includes("a.rel='noopener noreferrer'") && b.includes('a.textContent=fillRaw('), '[menus] added anchors are noopener+noreferrer and set text via textContent (never innerHTML)');
    // {page} is the one variable the server cannot fill; the client substitutes the PATH only — never the
    // query, which can carry identifiers and this link may leave for a third party.
    ok(b.includes("split('{page}').join(pg)") && b.includes('encodeURIComponent(location.pathname)'),
      '[menus] {page} is filled client-side from the path only, percent-encoded');
    // The service-notice preview is the one reader of the query string, and it only TESTS it against a fixed
    // word — nothing from it is rendered or sent. Exclude exactly that function; everything else stays held.
    const pvAt = b.indexOf('function snPreview('), pvEnd = b.indexOf('function serviceNotice(');
    const noPreview = pvAt > -1 && pvEnd > pvAt ? b.slice(0, pvAt) + b.slice(pvEnd) : b;
    ok(!noPreview.includes('location.search'), '[menus] the portal query string is never interpolated into an added link');
    ok(pvAt < 0 || /var m=\/\[\?&\]svxnotice=\(ongoing\|resolved\)/.test(b.slice(pvAt, pvEnd)),
      '[menus] and the notice preview only matches it against fixed words');
    // A label/title is read by a human; only the URL needs encoding.
    ok(b.includes('function fillRaw(') && b.includes('a.textContent=fillRaw('), '[menus] {page} renders as a plain path in label/title, encoded only in the href');
    // The Referer on an outbound click carries the full portal URL incl. its query — the very thing
    // {page} deliberately excludes. noreferrer closes that back door.
    ok(!/rel='noopener'/.test(b), '[menus] outbound links are noreferrer too, not just noopener');
    ok(b.includes('if(!_AF.appAccess||!r.present)return'), '[menus] the sign-in section stays gated on its own flag after menu work is applied');
    // The account dropdown has no id and shares a generic class, so it is found by CONTENT — Log Out is
    // the only entry present in every variant (My Account / Profile / Messages / vendor-injected items).
    ok(b.includes('function acctUl(') && b.includes('function accountMenu('), '[menus] the account dropdown is a supported target');
    ok(b.includes("u.id==='app-menu-list'"), '[menus] ...and never matches the Apps menu by mistake');
    ok(b.includes('svxacct'), '[menus] the account menu has its own idempotency guard');
    // A <ul>'s textContent concatenates children with NO separator, so a JS-injected neighbour ("Partner
    // Central") butts against the next item and any word-boundary test silently matches nothing. The
    // sign-out probe must therefore run PER ITEM, never against the <ul>'s own text.
    ok(b.includes('function hasSignOut(ul)') && b.includes('ul.children'), '[menus] sign-out is detected per item');
    // Either signal alone can appear on some other dropdown; together they identify the account menu.
    ok(b.includes('soOnly') && b.includes('a[href*="/portal/users/edit/profile/"]'),
      '[menus] a menu with BOTH sign-out and the profile link wins over sign-out alone');
    ok(!/log..s\*out..b\/i\.test\(ls\[i\]\.textContent/.test(b), '[menus] ...never against the concatenated <ul> text');
    ok(b.includes('divider'), '[menus] added account entries go above the divider + Log Out, not after them');
    // One add/hide implementation shared by both menus — a second copy is how two menus drift apart.
    // Counts the marker being ASSIGNED, not mentioned: menuReset reads it too, and a second reader is not
    // a second implementation. Pinning every occurrence made the guard fire on the reset being added.
    ok((b.match(/function menuApply\(/g) || []).length === 1
      && (b.match(/className='_svxadd'/g) || []).length === 1,
      '[menus] add/hide is implemented once and reused, not duplicated per menu');
    // And the reset is the only thing that undoes it, for the same reason.
    ok((b.match(/function menuReset\(/g) || []).length === 1,
      '[menus] and undone in exactly one place');
    // The Management dropdown is reseller-level nav with no id and a toggle carrying no href — the only
    // anchor is the toggle's own LABEL, read from the toggle itself (never a container, for the same
    // reason sign-out is tested per item).
    ok(b.includes('function mgmtUl(') && b.includes('function managementMenu('), '[menus] the Management dropdown is a supported target');
    ok(/a\.dropdown-toggle\[data-toggle="dropdown"\]/.test(b), '[menus] ...found via the dropdown toggle, not a positional selector');
    ok(b.includes('t.nextElementSibling') && b.includes("li.querySelector('ul.dropdown-menu')"),
      '[menus] ...accepting both Bootstrap shapes (menu after the toggle, or beside it in the same <li>)');
    ok(b.includes('svxmgmt'), '[menus] the Management menu has its own idempotency guard');
    // Appended, not inserted: this menu has no trailing sign-out to sit above.
    ok(/menuApply\(u,plan,null\)/.test(b), '[menus] Management entries are appended at the end');
    // Every menu surface is dispatched; a target the dispatcher never calls is a feature that silently
    // does nothing (exactly the H1 from the menus review).
    ok(/m:managementMenu,a:function\(\)\{return !!_AF\.menuConfig\}/.test(b), '[menus] managementMenu is actually dispatched, not just defined');
    let mOk = true; try { new Function(b); } catch (e) { mOk = false; }
    ok(mOk, '[menus] self bundle with menu config parses');
  }

  // ── Admin profile-page sign-in block (2026-07-21) ───────────────────────────────
  {
    const b = buildKitBundle(['ringotel.profileStatus', 'ringotel.profileAppAccess'], { RINGOTEL_LABEL: 'App' });
    ok(b.includes('_AF.profileAppAccess'), '[admin] sign-in block is gated on _AF.profileAppAccess');
    ok(b.includes("'User-visible '+AL"), '[admin] framing header interpolates the app label (never a literal)');
    ok(!b.includes('User-visible App sign-in'), '[admin] the label is NOT baked as a literal into the header (mirror-safe)');
    ok(b.includes('r.appAccess') && (b.match(/aaModel\(/g) || []).length >= 2, '[admin] block consumes r.appAccess via the shared aaModel');
    ok(b.includes('amdl.advisory'), '[admin] advisory modes render (admin sees why a user can\'t sign in)');
    let abOk = true; try { new Function(b); } catch (e) { abOk = false; }
    ok(abOk, '[admin] bundle with the sign-in block parses');
  }

  // ── connection name / conflict on the profile App Status panel (Task 12 fix round) ─────────────
  {
    const b = buildKitBundle(['ringotel.profileStatus', 'ringotel.profileAppAccess'], { RINGOTEL_LABEL: 'App' });
    ok(b.includes('r.status.connection') && b.includes('r.status.warning'), '[admin] App Status panel reads r.status.connection/warning (already on r.status via /rapp/user, no new fetch)');
    ok(b.includes('Connection conflict'), '[admin] a conflict gets its own explanatory line, not just the bare word');
    ok(b.includes("'Connection: '+r.status.connection"), '[admin] a clean single connection is named plainly');
    ok(/r\.status\.warning\?[^:]*:'Connection: '\+r\.status\.connection/.test(b), '[admin] the conflict line wins the ternary — never both a name and a warning shown at once');
    let pnOk = true; try { new Function(b); } catch (e) { pnOk = false; }
    ok(pnOk, '[admin] bundle with the profile connection line parses');
  }

  // ── Ringotel cache freshness (2026-07-27) ───────────────────────────────────────
  {
    const b = buildKitBundle(featurePolicyKeys(), { RINGOTEL_LABEL: 'App' });

    // The profile view reads FRESH on load. A change made anywhere else -- in the Ringotel admin, or by
    // the SSO worker provisioning a user on first login -- otherwise showed the pre-change state here
    // until the ~10-minute org-users cache expired, because our own writes are the only thing that
    // invalidates it.
    ok(/rapp\/user\?domain='\+encodeURIComponent\(d\)\+'&ext='\+encodeURIComponent\(ext\)\+'&fresh=1'\)\.then\(function\(r\)\{_actSched=false/.test(b),
      '[fresh] the profile section requests fresh=1 ON LOAD, not only after a write it made');
    // ...and does NOT say poll=1, which is what preserves the eligibility + app-access reads that render
    // the Force button and the sign-in panel. Collapsing these two into one flag is the trap.
    ok(!/&fresh=1&poll=1'\)\.then\(function\(r\)\{_actSched=false/.test(b),
      '[fresh] the profile LOAD is not marked as a poll (so it keeps eligibility + appAccess)');
    ok(b.includes("'&fresh=1&poll=1'"), '[fresh] the post-write repeat poll IS marked poll=1, so it stays cheap');

    // The bulk users list stays cached on purpose: always-fresh would put a getUsers on every page view
    // of a large domain. It shows its age instead.
    ok(/jget\('\/rapp\/users\?domain='\+encodeURIComponent\(d\)\+\(force\?'&refresh=1':''\)\)/.test(b),
      '[fresh] the users-list route is NOT fetched fresh by default — only when the operator forces it');
    // These bytes reach a browser. The refresh capability is spelled NEUTRALLY on the wire for the same
    // reason the routes are /rapp/* and the org flag is hPIE — a white-labeled deployment's admins read
    // this in devtools, and the served bundle carried no vendor name at all before this feature.
    ok(!/ringotel/i.test(b), '[fresh] the served bundle still contains NO vendor name anywhere');
    ok(b.includes('function ageTxt(') && b.includes('function uAgeNow('), '[fresh] the users column renders a human age for its cached data');
    ok(b.includes('if(!_AF.refresh)'), '[fresh] the refresh control is gated on the same key the route enforces');
    ok(b.includes('colFresh(th)'), '[fresh] the age/refresh affordance is applied on every column render, not just on creation');

    // A bundle for a caller WITHOUT ringotel.refresh still contains the code (the body is one shared
    // asset) but flags it off -- the server is the gate, the flag only decides whether to draw it.
    const noRefresh = buildKitBundle(featurePolicyKeys().filter((k) => k !== 'ringotel.refresh'), {});
    ok(noRefresh.includes('refresh:false'), '[fresh] a caller without ringotel.refresh gets _AF.refresh=false');
    ok(b.includes('refresh:true'), '[fresh] a caller with ringotel.refresh gets _AF.refresh=true');

    // The portal's own table-reload button doubles as our refresh. This is the ONLY refresh path that
    // reaches a domain with no org yet, because the column-header control is drawn inside a column that
    // such a domain does not have.
    ok(b.includes("closest('#pageRefresh')"), '[pgrefresh] the portal’s own table-reload button is hooked');
    ok(/document\.addEventListener\('click',function\(e\)\{[\s\S]{0,200}?closest\('#pageRefresh'\)/.test(b) && /\},true\);/.test(b),
      '[pgrefresh] hooked by delegation in the CAPTURE phase, so the button being re-created cannot orphan it');
    ok(/jget\('\/rapp\/orgs'\+\(force\?'\?refresh=1':''\)\)/.test(b),
      '[pgrefresh] a forced domains-list read asks the server to re-dig the directory');
    ok(b.includes('uFetch(_uDom,true)'),
      '[pgrefresh] the users page reuses the column control’s own forced fetch — one intent, one code path');
    ok(b.includes('function rtClear('), '[pgrefresh] a forced read drops the stale cells, so new data actually repaints');
    ok(/\.catch\(function\(\)\{if\(!_rtMap\)_rtMap=\{\}\}\)/.test(b),
      '[pgrefresh] a failed FORCED read keeps the last good map instead of blanking every domain to –');

    let fOk = true; try { new Function(b); } catch (e) { fOk = false; }
    ok(fOk, '[fresh] bundle with the freshness control parses');
  }

  // ── every bundle must PARSE, for every key set that changes its shape ─────────────────────────
  // 2026-09-02: a reorder moved a line that carried the menu function's closing brace, the bundle became a
  // syntax error, and the Management menu went empty on dev while 434 string assertions stayed green.
  // `new Function` parses without running: a SyntaxError here is the whole feature failing to load.
  {
    const parses = (label: string, js: string) => { try { new Function(js); ok(true, `[parse] ${label} parses`); } catch (e) { ok(false, `[parse] ${label}: ${(e as Error).message}`); } };
    for (const keys of [[], ['kit.status'], ['onebill.view'], ['kit.status', 'onebill.view'], ['kit.captureMenus'], ['kit.status', 'kit.captureMenus', 'onebill.view'], ['ringotel.provision.view'], ['onebill.view', 'ringotel.provision.view'], ['kit.status', 'onebill.view', 'ringotel.provision.view']]) {
      parses(`spk bundle with [${keys.join(',')}]`, buildSpkBundle(keys, env as any));
    }
    parses('kit bundle, all keys', buildKitBundle(FEATURE_KEYS.map((f) => f.key), env as any));
    parses('kit bundle, no keys', buildKitBundle([], env as any));
    parses('self bundle, all keys', buildSelfBundle(SELF_FEATURE_KEYS.map((f) => f.key), env as any));
    parses('self bundle, no keys', buildSelfBundle([], env as any));
  }

  // ── the SPK bundle (2026-08-07) ──────────────────────────────────────────────────
  {
    const env = { RINGOTEL_LABEL: 'App', PORTAL_MODE: '1' };
    const js = buildSpkBundle(['kit.status'], env as any);
    ok(js.includes('Super Portal Kit'), '[spk] the bundle carries the menu label');
    // PREPEND, not append. Position must not depend on which bundle's fetch resolves first —
    // managementMenu() (self bundle, PORTAL_MENUS additions) appends to the same <ul>, and appending
    // here made the entry move between reloads. Observed live 2026-08-08.
    // Scoped to spkMenu's own body: KIT_COMMON's menuApply legitimately appends, so asserting over the
    // whole bundle matches the wrong function — which is exactly how a green assertion proves nothing.
    const spkMenuBody = /function spkMenu\(\)\{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
    ok(spkMenuBody.length > 0, '[spk] spkMenu is present in the bundle');
    ok(/ul\.insertBefore\(li,\s*ul\.firstChild\)/.test(spkMenuBody), '[spk] the menu entry is PREPENDED, so its position is deterministic');
    ok(!/ul\.appendChild\(li\)/.test(spkMenuBody), '[spk] and never appended — appending raced managementMenu for position');
    ok(/fontWeight\s*=\s*'600'/.test(spkMenuBody), '[spk] the entry is bold — an operator tool among per-customer entries');
    ok(/if\(fallback\)ul\.dataset\.svxspkfb='1'/.test(spkMenuBody) && /fu\.dataset\.svxspkfb/.test(spkMenuBody) && /querySelectorAll\('li\._svxspk'\)/.test(spkMenuBody),
      '[spk] an account-menu FALLBACK copy is marked and withdrawn once Management renders (NS 45 draws it late, so both menus carried the entries)');
    ok(js.includes('function mgmtUl('), '[spk] it carries the SHARED Management-menu anchor, not a copy');
    ok((js.match(/function mgmtUl\(/g) || []).length === 1, '[spk] exactly one definition of the anchor');
    ok(js.includes('/kit/status'), '[spk] it fetches the console document');
    ok(js.includes(`${SPK_BRIDGE.tag}:'${SPK_BRIDGE.response}'`), '[spk] it posts results under the shared bridge protocol');
    ok(js.includes(`${SPK_BRIDGE.dataKey}:(r&&r.probes)||[]`), '[spk] carrying the probe list under the protocol\'s data key');
    ok(js.includes(`${SPK_BRIDGE.errorKey}:1`), '[spk] and signals a failed run explicitly rather than posting an empty list');
    ok(js.includes('box('), '[spk] it opens the shared modal');
    ok(!js.includes('profileActivation'), '[spk] it does NOT carry admin feature code');
    ok(!js.includes('homeStatus'), '[spk] it does NOT carry self feature code');

    let sOk = true; try { new Function(js); } catch (e) { sOk = false; }
    ok(sOk, '[spk] bundle parses');

    // Denied ⇒ inert bytes. The route should 403 before this, but the body must not act on its own.
    const denied = buildSpkBundle([], env as any);
    ok(/status:false/.test(denied), '[spk] with the key denied the flag is false');

    // ── the OneBill entry, which rides this same bundle on a SEPARATE key ────────────────────────────
    // onebill.view is the wider audience of the two, so the case that matters is a caller who holds it
    // and NOT kit.status: they must still get their entry, and nothing else.
    {
      const ob = buildSpkBundle(['onebill.view'], env as any);
      ok(ob.includes('OneBill Integration'), '[onebill] the bundle carries the entry label');
      ok(/onebill:true/.test(ob) && /status:false/.test(ob), '[onebill] with only that flag on');
      ok(ob.includes('function onebillOpen('), '[onebill] and the opener the entry calls');
      // Task 14: opened pre-filtered to the current domain, when there is one. The route re-validates
      // the value against the caller's own visible domains — this only has to offer it.
      ok(/var d=dom\(\),u=B\+'\/kit\/onebill'\+\(d\?'\?domain='\+encodeURIComponent\(d\):''\)/.test(ob),
        '[onebill] onebillOpen appends ?domain=<current domain> when dom() is non-empty, and nothing when it is not');
      ok(ob.includes(`d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.onebillRequest}'`), '[onebill] and the handler branch the page talks to');
      ok(ob.includes("jget('/kit/onebill/links?mode='"), '[onebill] which forwards a list to the read route');
      ok(/oq\.mode==='full'\?'full':'quick'/.test(ob),
        '[onebill] naming the sweep the page asked for — quick unless it said full, so a mangled value cannot buy the expensive one');
      ok(ob.includes("jpost('/kit/onebill/apply'"), '[onebill] and an apply to the write one');
      // The BASELINE pair's forwarded body, field by field. Read as an exact set out of the jpost call:
      // a field the parent drops is a decision the route never sees, and a field it invents is one the
      // page never made. `account` is the subject now — a domain would resolve to its whole-domain
      // holder, which on a site-linked panel is a different account — and `decidedBy` is deliberately
      // absent, since the Worker takes it from the caller's own ns_t.
      const blBody = /jpost\('\/kit\/onebill\/baseline',\{([^}]*)\}\)/.exec(ob)?.[1] ?? '';
      ok(blBody !== '', '[onebill] the baseline pair posts a literal body the test can read');
      const blFields = blBody.split(',').map((kv) => kv.split(':')[0]!.trim()).sort().join(',');
      ok(blFields === 'account,action,all,group,items,note,offer,shortfall',
        `[onebill] forwarding exactly the fields the baseline route accepts (${blFields})`);
      ok(/account:bq\.account/.test(ob), '[onebill] the account comes off the page message, unmodified');
      ok(/offer:bq\.offer/.test(ob), '[onebill] and the billed-as offer likewise — bounded and validated by the route, never here');
      ok(!/domain:bq\.domain[\s\S]{0,80}shortfall/.test(ob),
        '[onebill] and no domain rides along beside it — the route takes exactly one subject');
      // The early return is the gate that used to ignore this flag entirely: a onebill.view-only caller
      // was handed the bundle and it returned before drawing anything.
      ok(ob.includes('if(!_AF.status&&!_AF.capture&&!_AF.onebill&&!_AF.provision)return;'),
        '[onebill] and the body no longer returns before a onebill-only caller reaches the menu');
      // The console's bytes are in every tier (one shared body), so what has to be true is that nothing
      // DRAWS them: both entries are behind their own flag, in one pass over one <ul>.
      ok(ob.includes('if(_AF.status||(CAP&&capOn()))ent('), '[onebill] the console entry stays behind its own flag');
      let obOk = true; try { new Function(ob); } catch { obOk = false; }
      ok(obOk, '[onebill] bundle parses');

      // ── the refusal reason survives the wire ────────────────────────────────────────────────────
      // Both helpers used to throw the STATUS and drop the body, so the apply route naming the exact link
      // it would not write reached the operator as "400". The message is still the bare status (existing
      // callers compare and render it); the reason rides as e.body.
      ok(/function jerr\(x\)\{return x\.text\(\)/.test(ob), '[onebill] a non-2xx reads its body before throwing');
      ok(/e\.body=JSON\.parse\(t\)/.test(ob) && /e\.body=t/.test(ob), '[onebill] attaching it parsed when it is JSON, raw when it is not');
      ok(/var e=new Error\(x\.status\);e\.status=x\.status/.test(ob), '[onebill] while the message stays the status every other caller already compares');
      ok(ob.includes('(e&&e.body&&e.body.error)?e.body.error:'), '[onebill] and the page is told what the route actually said');
      ok(!/'The apply did not run: '\+\(\(e&&e\.message\)/.test(ob), '[onebill] not just the number');

      // Not in a masked session: the report names every domain the CALLER can see, which the masked user
      // is not.
      ok(/var OB=!!_AF\.onebill&&!masq\(\)/.test(ob), '[onebill] the entry is suppressed inside a masquerade');

      // A console caller gets the flag OFF — the two keys are granted separately.
      ok(/onebill:false/.test(js), '[onebill] a kit.status-only caller has the flag off');
      ok(/onebill:false/.test(denied), '[onebill] and a caller with neither key has it off too');
      // BOTH KEYS AT ONCE. Capture prefers the account menu (a masked user has no Management menu) and
      // OneBill prefers Management-first; with both live the OneBill rule wins, and neither capture guard
      // may return before the OneBill entry is drawn.
      ok(ob.includes('var ul=(CAP&&!OB&&!RP)?acctUl():mgmtUl()'), '[onebill] with OneBill live the menu choice is Management-first');
      ok(ob.includes('if(CAP&&!capOn()&&!OB&&!RP)return;'), '[onebill] and disarmed capture no longer suppresses it');
      ok(ob.includes('if(CAP&&!OB&&!RP&&masqEnd())return;'), '[onebill] nor does a masquerade bar the capture pass would stand down for');

      // The LABEL is in the bytes for every tier (one shared body), but nothing draws it with the flag off.
      ok(denied.includes("if(OB)ent('OneBill Integration'"), '[onebill] the entry is drawn only behind the flag');
    }

    // ── the Ringotel Integration entry, which rides this same bundle on a THIRD key ──────────────────
    // Same trade as onebill.view above: its own audience, and a caller who holds it and NOT kit.status
    // must still get the entry, and nothing else.
    {
      const rp = buildSpkBundle(['ringotel.provision.view'], env as any);
      // The entry is named from _KC.label, so a white-label deployment never sees the vendor's name in
      // its own portal — the literal must NOT be in the bundle.
      ok(rp.includes("_KC.label+' Integration'"), '[provision] the entry is named from the deployment\'s own app label');
      ok(!/'Ringotel Integration'/.test(rp), '[provision] and no hard-coded vendor name reaches the bundle');
      const wl = buildSpkBundle(['ringotel.provision.view'], { ...(env as any), RINGOTEL_LABEL: 'Acme App' });
      ok(/"label":"Acme App"/.test(wl), '[provision] the label the entry reads comes from RINGOTEL_LABEL');
      ok(/provision:true/.test(rp) && /status:false/.test(rp), '[provision] with only that flag on');
      ok(rp.includes('function provisionOpen('), '[provision] and the opener the entry calls');
      ok(/var d=dom\(\),u=B\+'\/kit\/ringotel'\+\(d\?'\?domain='\+encodeURIComponent\(d\):''\)/.test(rp),
        '[provision] provisionOpen appends ?domain=<current domain> when dom() is non-empty, and nothing when it is not');
      ok(rp.includes(`d.${SPK_BRIDGE.tag}==='${SPK_BRIDGE.provisionRequest}'`), '[provision] and the handler branch the page talks to');
      ok(rp.includes("jget('/kit/ringotel/fleet'"), '[provision] which forwards a fleet read to the route');
      ok(rp.includes("jget('/kit/ringotel/domain?domain='"), '[provision] and a domain read to its route');
      ok(rp.includes("jpost('/kit/ringotel/enable'"), '[provision] and an enable step to the write route');

      // The routes answer with the BARE document (FleetReport / DomainReport), not `{fleet}`/`{checklist}`
      // -- so the parent has to wrap it, exactly as the OneBill handlers wrap `{report}`/`{row}`. Fixed
      // 2026-09-14: the first pass forwarded `r` unwrapped and the page's own deliver() reads `v.fleet` /
      // `v.checklist||v.report`, so the fleet table rendered permanently empty and a domain read always
      // said "no checklist" -- silently, because both are 200s. enable is the one branch left unwrapped,
      // because its route already answers {outcomes, stoppedAt?, report}.
      ok(rp.includes('prr({fleet:r})'), '[provision] the fleet reply is wrapped under the key the page reads');
      ok(rp.includes('prr({checklist:r})'), '[provision] and the domain reply is wrapped under the key the page reads');

      // Pinned against the PAGE's own reader, not just against a name we chose independently -- so a
      // future rename on either side (the wrap key here, or the field deliver() reads) fails this
      // assertion instead of silently reintroducing the empty-fleet bug the wrap above fixes.
      const provisionDoc: ProvisionDoc = { canWrite: true, version: '0.0.0', ssoConfigured: true, railSet: true, appLabel: 'Ringotel' };
      const pageHtml = ringotelProvisionHtml(provisionDoc);
      const pageScript = pageHtml.slice(pageHtml.indexOf('<script>') + '<script>'.length, pageHtml.lastIndexOf('</script>'));
      ok(pageScript.includes('v.fleet'), '[provision] the page reads the fleet reply under v.fleet — confirms what the wrap must match');
      ok(pageScript.includes('v.checklist'), '[provision] and the domain/enable reply under v.checklist (or v.report for enable)');

      // The enable step's forwarded body, exactly -- a field the parent drops is a step the route never
      // sees, and a field it invents is one the page never asked for. Matched as a literal (rather than a
      // generic field extraction) because choice's own `||{}` fallback nests a brace pair inside the body.
      ok(rp.includes("jpost('/kit/ringotel/enable',{domain:pq.domain,step:pq.step,choice:pq.choice||{}})"),
        '[provision] forwarding exactly the fields the enable route accepts, unmodified');
      ok(/choice:pq\.choice\|\|\{\}/.test(rp), '[provision] and the choice defaults to an empty object rather than undefined');

      // The early return is the gate that used to ignore this flag entirely.
      ok(rp.includes('if(!_AF.status&&!_AF.capture&&!_AF.onebill&&!_AF.provision)return;'),
        '[provision] and the body no longer returns before a provision-only caller reaches the menu');
      ok(rp.includes('if(_AF.status||(CAP&&capOn()))ent('), '[provision] the console entry stays behind its own flag');
      let rpOk = true; try { new Function(rp); } catch { rpOk = false; }
      ok(rpOk, '[provision] bundle parses');

      // Not in a masked session, same rule as OneBill: the fleet names every domain the CALLER can see.
      ok(/var RP=!!_AF\.provision&&!masq\(\)/.test(rp), '[provision] the entry is suppressed inside a masquerade');

      // A console caller gets the flag OFF -- the two keys are granted separately.
      ok(/provision:false/.test(js), '[provision] a kit.status-only caller has the flag off');
      ok(/provision:false/.test(denied), '[provision] and a caller with neither key has it off too');

      // BOTH FAMILIES AT ONCE: RP folds into the same guards and menu choice OB does, and the RP line is
      // coded immediately before the OB line -- prepend order is last-wins, so with both flags live the
      // screen reads OneBill, Ringotel, console.
      const both = buildSpkBundle(['onebill.view', 'ringotel.provision.view'], env as any);
      const rpIdx = both.indexOf("if(RP)ent(_KC.label+' Integration'");
      const obIdx = both.indexOf("if(OB)ent('OneBill Integration'");
      ok(rpIdx > -1 && obIdx > -1 && rpIdx < obIdx, '[provision] the RP entry is coded immediately before the OB entry');
      ok(rp.includes('var ul=(CAP&&!OB&&!RP)?acctUl():mgmtUl()'), '[provision] with Ringotel live the menu choice is Management-first, folded the same way OB is');
      ok(rp.includes('if(CAP&&!capOn()&&!OB&&!RP)return;'), '[provision] and disarmed capture no longer suppresses it');
      ok(rp.includes('if(CAP&&!OB&&!RP&&masqEnd())return;'), '[provision] nor does a masquerade bar the capture pass would stand down for');

      // The LABEL is in the bytes for every tier (one shared body), but nothing draws it with the flag off.
      ok(denied.includes("if(RP)ent(_KC.label+' Integration'"), '[provision] the entry is drawn only behind the flag');
    }

    // F4: the console bundle must be buildable while PORTAL_APP_DOWNLOADS is malformed. wrapBundle calls
    // parseDownloads, which THROWS — and /kit/spk.js is served ahead of the validator that would have caught
    // it, so a throw here costs the operator the menu entry to the page that names the broken setting. The
    // SPK body never reads _KC.dl, so the value is stripped in the same spread that strips the app base URL.
    {
      const brokenDl = { ...env, PORTAL_APP_DOWNLOADS: '{not json' };
      let threw: unknown;
      let out = '';
      try { out = buildSpkBundle(['kit.status'], brokenDl as any); } catch (e) { threw = e; }
      ok(!threw, `[spk] a malformed PORTAL_APP_DOWNLOADS does not break the console bundle${threw ? ` (threw: ${(threw as Error).message})` : ''}`);
      ok(out.includes('"dl":[]'), '[spk] the download list is simply absent from _KC, not half-parsed');
      ok(!out.includes('not json'), '[spk] and the broken value never reaches the served bytes');
      // The ADMIN and SELF bundles DO use _KC.dl, and both are served behind the validator — so they must
      // still fail loudly rather than quietly shipping an empty list.
      let adminThrew = false;
      try { buildKitBundle(['callflow.view'], brokenDl as any); } catch { adminThrew = true; }
      ok(adminThrew, '[spk] while the admin bundle (which DOES use the download list) still fails loudly');
    }

    // The admin bundle must still work after box() moved to KIT_COMMON. Note: mgmtUl() moved from
    // KIT_SELF_BODY, NOT KIT_ADMIN_BODY as an earlier draft of this brief assumed (verified against
    // the actual source: managementMenu/mgmtUl live only in KIT_SELF_BODY — buildKitBundle's own
    // gated features never touch the Management menu) — so the admin bundle carries mgmtUl's
    // definition (from the now-shared KIT_COMMON) but never calls it, and the "still resolves"
    // half of that check belongs on the self bundle below, where the caller actually lives.
    const admin = buildKitBundle(['callflow.view'], env as any);
    ok(admin.includes('box('), '[spk] the admin bundle still has box()');
    ok((admin.match(/function box\(/g) || []).length === 1, '[spk] and exactly one definition of it');
    ok((admin.match(/function mgmtUl\(/g) || []).length === 1, '[spk] and exactly one definition of mgmtUl (unused here, defined once via KIT_COMMON)');

    // The self bundle is where managementMenu() actually lives and calls mgmtUl() — confirm it still
    // resolves now that mgmtUl() is defined in the shared KIT_COMMON rather than inline in KIT_SELF_BODY.
    const self = buildSelfBundle(selfFeaturePolicyKeys(), env as any);
    ok((self.match(/function mgmtUl\(/g) || []).length === 1, '[spk] the self bundle also carries exactly one mgmtUl');
    ok(self.includes('managementMenu'), '[spk] managementMenu stayed in the self body and still resolves the shared mgmtUl');
  }

  // ── the modal's iframe has an accessible name ──────────────────────────────────
  // It had none, so assistive tech announced every one of these as just "frame". `box()` already takes the
  // title as its first argument, so this is one property — and it fixes every modal the kit opens (the
  // call-flow diagrams included), not only the integration console.
  {
    const b = buildKitBundle(['callflow.view'], { PORTAL_HANDOFF_URL: '' } as any);
    ok(/f\.sandbox=/.test(b), '[a11y] the modal iframe is still sandboxed');
    ok(/f\.title=t;/.test(b), '[a11y] and carries the modal title as its accessible name');
    // Both must be set BEFORE srcdoc: assigning srcdoc first starts the load, and a frame that begins
    // loading unsandboxed is a security bug rather than an accessibility one.
    const i = b.indexOf('f.srcdoc=');
    ok(i > -1 && b.indexOf('f.title=t;') < i && b.indexOf('f.sandbox=') < i,
      '[a11y] both are set before srcdoc, so the document never begins loading unnamed or unsandboxed');
  }

  // ── delivery is DECLARED, and the bundle's flag list has to agree with it ────────────────────────────
  // The contract the `deliveredBy` refactor buys: a feature declares which bundle carries it, and the
  // hand-written flag↔key list for that bundle must be exactly the keys that declare it. Membership is
  // checkable; the short `flag` names are not derivable (`resetPassword` means two different keys in the
  // two bundles), which is why the list stays written down and this assertion exists instead.
  {
    const selfKeys = SELF_FEATURE_KEYS.map((f) => f.key).sort();
    const declaredSelf = keysDeliveredBy('self').sort();
    ok(JSON.stringify(selfKeys) === JSON.stringify(declaredSelf),
      `[delivery] the self bundle's flag list is exactly the keys declaring deliveredBy self (list: ${selfKeys.join(',')} | registry: ${declaredSelf.join(',')})`);

    // The console bundle keeps the EQUALITY guard, with named exemptions: `onebill.write` and
    // `ringotel.provision.write` gate a ROUTE, not a bundle flag — the route decides `canWrite` and the
    // page is rendered accordingly, so a flag would be a second copy of an answer the server already gave.
    const CONSOLE_KEYS_WITHOUT_FLAG = ['onebill.write', 'ringotel.provision.write'];
    const spkKeys = SPK_FEATURE_KEYS.map((f) => f.key).sort();
    const declaredSpk = keysDeliveredBy('console').filter((k) => !CONSOLE_KEYS_WITHOUT_FLAG.includes(k)).sort();
    ok(JSON.stringify(spkKeys) === JSON.stringify(declaredSpk),
      `[delivery] and the console bundle's list is exactly the keys declaring console, less the named exemptions (list: ${spkKeys.join(',')} | registry: ${declaredSpk.join(',')})`);
    // The exemption list is itself checked, so a key that quietly stops being console-delivered — or an
    // exemption left behind after its flag lands — is a failure rather than a silently wider hole.
    const staleExemptions = CONSOLE_KEYS_WITHOUT_FLAG.filter((k) => !keysDeliveredBy('console').includes(k));
    ok(staleExemptions.length === 0,
      `[delivery] every named exemption is still a console key${staleExemptions.length ? ` (stale: ${staleExemptions.join(', ')})` : ''}`);

    // The admin bundle is a SUBSET, not an equality: `ringotel.prepop` is gated by the registry and enforced
    // on its route, but has no `_AF` flag because nothing in the bundle self-hides on it. Asserting equality
    // here would be asserting a fact that is false, so assert the one that is true — no flag may name a key
    // the admin bundle does not carry.
    const strays = FEATURE_KEYS.map((f) => f.key).filter((k) => !keysDeliveredBy('access').includes(k));
    ok(strays.length === 0, `[delivery] no admin flag names a key delivered by another bundle${strays.length ? ` (${strays.join(', ')})` : ''}`);
  }

  // ── the footer version line (portal.versionLine) ─────────────────────────────────────────────────────
  {
    const env = { BRAND_NAME: 'Acme Voice', PORTAL_HANDOFF_URL: '' } as any;
    const on = buildSelfBundle(selfFeaturePolicyKeys(), env);
    ok(/versionLine:true/.test(on), '[verline] the flag is on when the key is allowed');
    ok(/"vl":\{/.test(on), '[verline] and the version config rides the bundle');
    ok(on.includes('Acme Voice Portal Kit'), '[verline] carrying the branded product name');
    ok(on.includes(`"ver":"${VERSION}"`), '[verline] and the running version');
    ok(/getElementById\('footer'\)/.test(on), '[verline] rendered into the portal footer');
    // Joined onto the VERSION ROW — identified by carrying a version pair, not by being last. "Last
    // paragraph" produced a duplicate in production: a vendor add-on appends its version row async, so that
    // rule resolved to the Powered-by line or the version row depending purely on load order.
    ok(/host\.appendChild\(sp\)/.test(on) && /\\d\+\\\.\\d\+/.test(on),
      '[verline] joined onto the row that carries a version, not merely the last paragraph');
    ok(!/ps\[ps\.length-1\]/.test(on), '[verline] and no longer keys off position at all');
    // One entry on the page, whatever produced a stray. Self-healing beats a guard that can only ever
    // decline to add a second — that guard was present when the duplicate appeared.
    ok(/querySelectorAll\('\._svxver'\)/.test(on) && /removeChild\(old\[k\]\)/.test(on),
      '[verline] removing any stray copy rather than only declining to add one');
    // No version row yet means WAIT. Landing in the Powered-by line is what stranded it there.
    ok(/if\(!host\)return;/.test(on), '[verline] and waits for the row rather than settling for another');
    // Asserted as the ESCAPE, not the character: a literal in the served bytes decodes correctly only if
    // the charset says so, and a mock server without one rendered it as mojibake. An escape cannot be
    // garbled by a response header, a proxy, or the host page's own encoding.
    ok(on.includes("createTextNode('\\u00a0|\\u00a0')"),
      '[verline] with the platform\'s own separator byte for byte — NBSP, pipe, NBSP');
    // This assertion used to read `includes('\u2502')`, and it kept passing after the separator changed:
    // the box-drawing escape still appears in the fossil-cleaner's regex, which matches BOTH separators on
    // purpose. A presence check that any other line can satisfy is not a check. Anchor it to the call.
    ok(!/createTextNode\('\\u2502'\)|createTextNode\(' \\u2502 '\)/.test(on),
      '[verline] and no longer emits the box-drawing bar as the separator');
    // The reported "duplicate" was one live entry plus a FOSSIL: the vendor rebuilds the row from its
    // textContent, which inlines our words into its own anchor and destroys our span, leaving text with no
    // class for the dedupe to find. Cleaning runs BEFORE the host election, because a fossil carries a
    // version pair and would otherwise let a row that only looks like a version row win.
    ok(/function vlFossil\(/.test(on) && on.indexOf('vlFossil(f,') < on.indexOf('getElementsByTagName(\'p\')'),
      '[verline] clears a fossil of its own entry, before choosing which row to write to');
    ok(/_svxver/.test(on) && /own=true/.test(on),
      '[verline] and never strips the live entry while doing it');
    // The separator is styled FROM THE PAGE, not from pinned values. Ours sits inside the version row and
    // inherited its 10px grey while the portal's own separator is a sibling at 13px near-black -- two pipes
    // a few characters apart, visibly different. Copying the operator's own values is the only version that
    // does not bake one deployment's theme into a kit that ships to others.
    ok(/if\(cs\)\{bar\.style\.color=cs\.color;bar\.style\.fontSize=cs\.fontSize\}/.test(on),
      '[verline] separator takes its colour and size from the portal\'s own separator');
    // No pinned COLOUR anywhere: that is the value that goes wrong on a portal themed unlike the stock one.
    ok(!/#[0-9a-f]{3,6}|rgb\(/i.test(on.slice(on.indexOf('function verLine'), on.indexOf('var F=['))),
      '[verline] and pins no colour of its own, on any path');
    // NO VENDOR ADD-ON, STILL WORKS. Without it the footer is the platform's own version paragraph and
    // there is no separator span to copy from: the loop simply finds nothing, the entry still appends with
    // inherited styling, and there is no second pipe for it to clash with anyway. The append must therefore
    // sit OUTSIDE the search -- a style lookup that could skip the entry would trade a cosmetic mismatch
    // for a missing version line on every portal without the add-on.
    ok(/sp\.appendChild\(bar\);sp\.appendChild\(inner\);host\.appendChild\(sp\)/.test(on),
      '[verline] appends unconditionally, so a portal with no vendor add-on still gets the line');
    ok(/var par=host\.parentNode,kids=par\?par\.children:null,ref=null;/.test(on),
      '[verline] and tolerates a version row with no parent at all');
    // With no separator on the page there is nothing to copy, and inheriting the row rendered a 10px pipe
    // beside our own 13px link. The fallback is the observed stock appearance instead. Pinned values are a
    // LAST resort by construction -- a separator found on the page always wins.
    // RELATIVE, not pixels: the stock separator is 1.3x its row, and a ratio tracks whatever base size the
    // operator's footer uses. Pinned pixels would assume ours.
    ok(/var BAR_SCALE='130%';/.test(on) && /else\{bar\.style\.fontSize=BAR_SCALE\}/.test(on),
      '[verline] with none to copy, scales the pipe relatively rather than pinning a pixel size');
    ok(!/BAR_SCALE/.test(on.slice(on.indexOf('if(cs)'), on.indexOf('if(cs)')+40)),
      '[verline] and a separator that IS on the page still wins over the fallback');
    // Located structurally. Keying off the vendor container's id would couple this to one add-on.
    ok(/tagName==='SPAN'/.test(on) && !/release-notes/.test(on),
      '[verline] finding that separator by shape rather than by the vendor container name');
    // The footer outlives the 8s observer. Only verLine re-runs: it is idempotent, the menus are not.
    ok(/if\(_AF\.versionLine\)verLine\(\)/.test(on),
      '[verline] re-checked on late passes that outlive the mutation observer');
    // The old fallback (make our own paragraph when none matched) is GONE on purpose: it is what put the
    // entry in the wrong place and left it there. Absent beats misplaced for a version string.
    ok(!/f\.appendChild\(np\)/.test(on), '[verline] with no fallback that strands it in the wrong paragraph');
    ok(/_isRes\(\)/.test(on), '[verline] and the link is gated on the reader\'s own scope');

    // NOT in the bytes at all for a tier that does not carry the feature. Same rule as appBase: a bundle
    // should not ship config it will never read, and the product name carries BRAND_NAME.
    const off = buildSelfBundle(selfFeaturePolicyKeys().filter((k) => k !== 'portal.versionLine'), env);
    ok(/versionLine:false/.test(off), '[verline] the flag is off when the key is not allowed');
    ok(!/"vl":/.test(off), '[verline] and the version config is absent from those bytes entirely');
    ok(!off.includes('Acme Voice'), '[verline] so BRAND_NAME does not ride a bundle that cannot use it');

    // Present-but-empty PORTAL_RELEASE_NOTES_URL ⇒ no URL to link to, at any scope. The body reads '' as
    // "text only", so the anchor is never constructed rather than being built and hidden.
    const noLink = buildSelfBundle(selfFeaturePolicyKeys(), { ...env, PORTAL_RELEASE_NOTES_URL: '' });
    ok(/"url":""/.test(noLink), '[verline] an empty release-notes setting ships an empty url');
    ok(/"vl":\{/.test(noLink), '[verline] while the name and version still ship');

    // The admin bundle has no version line, so it must not carry its config either.
    ok(!/"vl":/.test(buildKitBundle(featurePolicyKeys(), env)), '[verline] the admin bundle carries none of this');
  }

  // ── hides run BEFORE adds, and that order is the contract ───────────────────────────────────────────
  // A hide names a STOCK entry. Applying hides to the menu as the portal shipped it — before any of this
  // config's own entries exist — is what keeps the two lists independent: a hide can never remove one of
  // your own additions, and neither list's meaning depends on the other. Today it holds because of the
  // order of two statements in one function, which is exactly the kind of property a tidy-up silently
  // inverts, so assert it rather than trust it.
  {
    const b = buildSelfBundle(selfFeaturePolicyKeys(), { PORTAL_HANDOFF_URL: '' } as any);
    const body = b.slice(b.indexOf('function menuApply'));
    const hideAt = body.indexOf('menuHide(ul,plan)');
    const addAt = body.indexOf('var add=(plan&&plan.add)');
    ok(hideAt > -1 && addAt > -1 && hideAt < addAt,
      `[order] menuApply hides before it adds (hide@${hideAt}, add@${addAt})`);
    // ── item 37: hides re-run, adds do not ────────────────────────────────────────────────────────────
    // The bug this replaced was one guard covering both halves, so an entry appended by anything after our
    // single pass was never hidden. The tests here can only read the emitted SOURCE — DOM behaviour is not
    // observable from them — so they assert the two structural facts the fix rests on: the hide pass is
    // registered like any other repeating feature, and it survives the observer disconnect.
    ok(/\{p:\/\^\\\/\/,m:menuHides,/.test(b), '[item37] the hide pass is in the feature registry, so it runs on every pass');
    ok(/menuHides\(\)/.test(b.slice(b.indexOf('var VLT='))), '[item37] and on the late timers, past the 8s observer disconnect');
    // The adds keep their one-shot guards — the whole point of splitting them.
    for (const flag of ['svxacct', 'svxmgmt']) {
      ok(b.includes(`dataset.${flag}='1'`), `[item37] the ${flag} add pass is still one-shot`);
    }
    // And the hide pass never reaches a menu the add pass could not: same gate, per menu.
    const hides = b.slice(b.indexOf('function menuHides'), b.indexOf('function accountMenu'));
    ok(/if\(_AF\.menuConfig\)\{var a=acctUl\(\)/.test(hides) && /_AF\.appAccess\|\|_AF\.menuConfig\)\{var p=appsUl\(\)/.test(hides),
      '[item37] gated per menu exactly as the add pass is');

    // The claim the whole fix rests on is BEHAVIOURAL — "running a hide twice is running it once, and a
    // late entry gets hidden by the next pass" — and a source grep cannot see it. Both prior menu
    // regressions passed every test in this file for exactly that reason. So run the real emitted
    // menuHide against a menu stub small enough to be obviously honest: children with a queryable <a> and
    // a style object, which is the entire surface the function touches.
    const menuHideSrc = b.slice(b.indexOf('function labelText('), b.indexOf('function menuApply('));
    const menuHide = runInNewContext(`${menuHideSrc}; menuHide`, {}) as (ul: unknown, plan: unknown) => void;
    // `anchor` is what the row's <a> says; `text` is the row's own, which can differ ("Messages" inside a
    // row reading "Messages 0") or be all there is (a vendor row with no anchor at all).
    const entry = (label: string, className = '', anchor: string | null = label) => {
      // Attributes are real here because menuHide now RECORDS what it hid — the marker menuReset reads
      // to tell a row this config hid from one the portal had hidden all along. A stub that answered
      // hasAttribute() with a constant would make the reset test meaningless.
      const attrs: Record<string, string> = {};
      return {
        className,
        style: { display: '' },
        textContent: label,
        parentNode: null as unknown,
        setAttribute: (k: string, v: string) => { attrs[k] = String(v); },
        getAttribute: (k: string) => (k in attrs ? attrs[k]! : null),
        hasAttribute: (k: string) => k in attrs,
        removeAttribute: (k: string) => { delete attrs[k]; },
        querySelector: (sel: string) => (sel === 'a' && anchor !== null ? { textContent: anchor } : null),
      };
    };
    const stock = entry('Voicemail'), keep = entry('Call History'), late = entry(' voicemail ');
    const ul = { children: [stock, keep] as ReturnType<typeof entry>[] };
    const plan = { hide: ['Voicemail'], add: [] };

    menuHide(ul, plan);
    ok(stock.style.display === 'none' && keep.style.display === '', '[item37] a hide matches by label and leaves the rest alone');
    menuHide(ul, plan);
    ok(stock.style.display === 'none' && keep.style.display === '', '[item37] and running it a second time changes nothing');

    // The bug, reproduced: an entry appended after the first pass. Under the old one-shot guard nothing
    // ran again and this stayed visible until reload.
    ul.children.push(late);
    ok(late.style.display === '', '[item37] a late-arriving entry starts visible');
    menuHide(ul, plan);
    ok(late.style.display === 'none', '[item37] and the next pass hides it — case-insensitively, trimmed');

    // The regression the re-run creates if nothing guards it: hiding the portal's "Voicemail" and adding
    // your own entry with that label is a legitimate config. The old single pass hid before it added, so
    // ours did not exist yet; a repeating pass would find it and hide the operator's own entry on the
    // second run. This is that case, and it must survive every pass.
    const ours = entry('Voicemail', '_svxadd');
    ul.children.push(ours);
    menuHide(ul, plan);
    menuHide(ul, plan);
    ok(ours.style.display === '', '[item37] and it never hides an entry the kit itself added');

    // ── anchorless rows (David's live capture, 2026-08-09) ────────────────────────────────────────────
    // A vendor Management menu renders rows as plain list items with no <a> inside. Both the reader and
    // the hider keyed on the anchor, so those entries were invisible to the builder AND unhidable by
    // config — the operator could not even find out why. Now the row's own text is the fallback.
    const anchorless = entry('Add-on Report', 'admin-menu-list-item', null);
    ul.children.push(anchorless);
    menuHide(ul, { hide: ['Add-on Report'], add: [] });
    ok(anchorless.style.display === 'none', '[anchorless] a row with no <a> can be hidden by its own text');

    // ...without breaking the case existing configs were written against: where a row carries MORE text
    // than its link does, the anchor's text is what a hide names, and it must keep matching.
    const badged = entry('Messages 0', '', 'Messages');
    ul.children.push(badged);
    menuHide(ul, { hide: ['Messages'], add: [] });
    ok(badged.style.display === 'none', '[anchorless] and the anchor text still matches where there is one');

    // ── an unread counter INSIDE the anchor (this portal does exactly that) ───────────────────────────
    // The row's text is "Messages 0", so that is what the console offered to hide — and a config naming
    // it stops matching at one message. An identity that carries live data is not an identity.
    const badgeAttrs: Record<string, string> = {};
    const withBadge = {
      className: '',
      style: { display: '' },
      textContent: 'Messages 0',
      setAttribute: (k: string, v: string) => { badgeAttrs[k] = String(v); },
      getAttribute: (k: string) => (k in badgeAttrs ? badgeAttrs[k]! : null),
      hasAttribute: (k: string) => k in badgeAttrs,
      removeAttribute: (k: string) => { delete badgeAttrs[k]; },
      cloneNode: () => ({
        textContent: 'Messages 0',
        querySelectorAll: () => [{ parentNode: { removeChild: () => {} } }],
      }),
      querySelector: (sel: string) => (sel === 'a' ? {
        textContent: 'Messages 0',
        // The clone the reader takes: badge removed, so the text settles to "Messages".
        cloneNode: () => ({ textContent: 'Messages', querySelectorAll: () => [] }),
      } : null),
    };
    ul.children.push(withBadge as never);
    menuHide(ul, { hide: ['Messages'], add: [] });
    ok(withBadge.style.display === 'none',
      '[badge] a counter inside the anchor is stripped, so the stable name is what matches');

    // ── menuReset: undo OUR effect, and only ours ─────────────────────────────────────────────────────
    // The preview needs it, and the preview is why it has to be exact: applying a draft plan on top of
    // the live one does not produce the draft. menuApply de-duplicates within one call only, so shared
    // entries would draw twice; menuHide never un-hides, so a removal would be invisible. Reset, then
    // apply. What makes running this on a live page safe is that it can tell its own work apart from the
    // portal's — so that is what these assert.
    const menuResetSrc = b.slice(b.indexOf('function menuReset('), b.indexOf('function menuApply('));
    if (!menuResetSrc || menuResetSrc.length > 1200) throw new Error('could not slice menuReset — the guard is broken, not the code');
    const menuReset = runInNewContext(`${menuResetSrc}; menuReset`, {}) as (ul: unknown) => void;
    {
      const ours = entry('Voicemail');
      const theirs = entry('Billing');
      const already = entry('Hidden By Portal');
      already.style.display = 'none';                 // inline-hidden before we ever ran
      const inline = entry('Odd');
      inline.style.display = 'inline-block';          // a row with its own inline display
      const added = entry('Our Entry', '_svxadd');
      const menu = { children: [ours, theirs, already, inline, added] as ReturnType<typeof entry>[] };
      (added as { parentNode: unknown }).parentNode = {
        removeChild: (c: unknown) => { menu.children = menu.children.filter((x) => x !== c); },
      };

      menuHide(menu, { hide: ['Voicemail', 'Hidden By Portal', 'Odd'], add: [] });
      ok(ours.style.display === 'none' && already.style.display === 'none' && inline.style.display === 'none',
        '[reset] all three are hidden by the plan');
      ok(already.getAttribute('data-svxh') === null,
        '[reset] but a row ALREADY inline-hidden is not marked — we did not hide it, so it is not ours to reveal');
      ok(inline.getAttribute('data-svxh') === 'inline-block',
        '[reset] and the marker records the PRIOR display, so the restore is exact rather than a guess at the default');

      menuReset(menu);
      ok(ours.style.display === '' && inline.style.display === 'inline-block',
        '[reset] our hides come back, each to what it was');
      ok(already.style.display === 'none',
        '[reset] and the portal\'s own hidden row stays hidden — the property that makes this safe on a live page');
      ok(theirs.style.display === '' && menu.children.indexOf(theirs) >= 0,
        '[reset] a row nobody touched is untouched');
      ok(menu.children.indexOf(added) < 0, '[reset] and rows we added are removed');
      ok(ours.getAttribute('data-svxh') === null, '[reset] the marker is cleared, so a second reset is a no-op');

      // IDEMPOTENT, because a preview redraw will run it again. A second pass must not reveal the
      // portal's own hidden row, which is the one way this could damage a live page.
      menuReset(menu);
      ok(already.style.display === 'none' && ours.style.display === '',
        '[reset] running it twice changes nothing further');

      // And re-hiding after a reset still works: the marker having been cleared must not make the row
      // unhideable, or one preview would permanently disarm the live config on that page.
      menuHide(menu, { hide: ['Voicemail'], add: [] });
      ok(ours.style.display === 'none' && ours.getAttribute('data-svxh') === '',
        '[reset] and a row can be hidden again afterwards, marker and all');
    }

    // A menu whose plan has not arrived yet must be a no-op, not a throw: menuHides runs on every mutation
    // from the first one, which is long before /me/app-access answers.
    let nullOk = true;
    try { menuHide(ul, null); } catch { nullOk = false; }
    ok(nullOk, '[item37] and a pass before the plan arrives does nothing rather than throwing');
  }

  // ── a `handoff` entry is a FORM POST, and the token leaves only at submit ─────────────────────────
  // The session token must never be in a URL, so an entry that hands it to another tool is drawn as a
  // form with one hidden field, filled inside the submit handler and never at render. The text facts
  // below pin the shape the receiver documents (call-popup-bulk SETUP § "Wire up the portal handoff");
  // the vm run pins the behaviour a grep cannot see: the field is empty until submit, and a page with no
  // token submits nothing.
  {
    const b = buildSelfBundle(selfFeaturePolicyKeys(), { PORTAL_HANDOFF_URL: '' } as any);
    const ho = b.slice(b.indexOf('function menuHandoff('), b.indexOf('function menuRename('));
    ok(ho.length > 0 && ho.length < 2500, '[handoff] the self bundle carries menuHandoff, beside the applier that calls it');
    ok(/document\.createElement\('form'\)/.test(ho) && /\.method='POST'/.test(ho), '[handoff] it builds a form whose method is POST');
    ok(/\.target='_blank'/.test(ho), '[handoff] the receiver is a separate top-level navigation');
    // noopener ONLY. noreferrer sets referrer policy no-referrer, under which a non-GET request carries
    // `Origin: null` — and the receiver exact-matches Origin, so every click would 403.
    ok(/setAttribute\('rel','noopener'\)/.test(ho) && !/noreferrer/.test(ho),
      '[handoff] rel="noopener" on the form, and never noreferrer — that would send Origin: null and the receiver would refuse it');
    ok(/\.type='hidden'/.test(ho) && /\.name='ns_t'/.test(ho), '[handoff] one hidden input named ns_t');
    ok(/createElement\('a'\);b\.href='javascript:void\(0\)'/.test(ho), '[handoff] and the visible row is an anchor like its siblings, so the menu hover applies');
    ok(/requestSubmit\(\)/.test(ho), '[handoff] whose click submits the form');
    const listenAt = ho.indexOf("addEventListener('submit'");
    const tokAt = ho.indexOf('tok()');
    ok(listenAt > -1 && tokAt > listenAt,
      `[handoff] the token is read INSIDE the submit handler, never at render (listener@${listenAt}, tok@${tokAt})`);
    ok((ho.match(/\.href=/g) || []).length === 1 && /b\.href='javascript:void\(0\)'/.test(ho), '[handoff] the only href written is the inert anchor — the token has no URL to ride');
    const applier = b.slice(b.indexOf('function menuApply('), b.indexOf('function menuHandoff('));
    ok(/m\.handoff==='ns_t'/.test(applier) && /menuHandoff\(/.test(applier), '[handoff] menuApply branches on the literal and delegates');
    ok(/a\.href=fill\(m\.url\);a\.target='_blank';a\.rel='noopener noreferrer'/.test(applier), '[handoff] and a plain item still renders as the anchor it always was');
    ok(!/ns_t/.test(applier.replace(/m\.handoff==='ns_t'/g, '')), '[handoff] the applier itself never touches the token');

    // Behaviour, on a DOM stub small enough to be obviously honest: elements are bags of properties with
    // the four methods the code calls, and `tok` is a variable the test flips between runs.
    const helpers = b.slice(b.indexOf('function labelText('), b.indexOf('function menuRename('));
    type El = { tagName: string; children: El[]; parentNode?: El; attrs: Record<string, string>; on: Record<string, (e: unknown) => void>;
      style: Record<string, string>; className: string; textContent?: string; [k: string]: unknown };
    const mk = (tag: string): El => {
      const el: El = { tagName: tag.toUpperCase(), children: [], attrs: {}, on: {}, style: {}, className: '' };
      el.appendChild = (c: El) => { c.parentNode = el; el.children.push(c); };
      el.insertBefore = (c: El, ref: El) => { c.parentNode = el; el.children.splice(el.children.indexOf(ref), 0, c); };
      el.setAttribute = (k: string, v: string) => { el.attrs[k] = v; };
      el.getAttribute = (k: string) => el.attrs[k] ?? null;
      el.hasAttribute = (k: string) => k in el.attrs;
      el.addEventListener = (t: string, f: (e: unknown) => void) => { el.on[t] = f; };
      return el;
    };
    const timers: (() => void)[] = [];
    const warned: string[] = [];
    const sandbox: Record<string, unknown> = {
      document: { createElement: mk },
      location: { pathname: '/portal/users' },
      console: { warn: (m: string) => warned.push(m) },
      setTimeout: (f: () => void) => { timers.push(f); return 1; },
      TOKEN: 'tok.value.here',
    };
    const menuApply = runInNewContext(`function tok(){return TOKEN}; ${helpers}; menuApply`, sandbox) as (ul: El, plan: unknown, before: null) => void;
    const ul = mk('ul');
    menuApply(ul, { hide: [], add: [
      { label: 'Bulk tool', url: 'https://tools.example.com/launch?from={page}', title: 'Opens the tool', handoff: 'ns_t' },
      { label: 'Docs', url: 'https://docs.example.com/x' },
    ] }, null);
    ok(ul.children.length === 2, '[handoff] both entries drawn, one row each');
    const button = ul.children[0]!.children[0]!;
    const form = ul.children[0]!.children[1]!;
    const link = ul.children[1]!.children[0]!;
    ok(button.tagName === 'A' && form.tagName === 'FORM' && link.tagName === 'A',
      '[handoff] the handoff row is an anchor that is the li\'s DIRECT child (Bootstrap styles li > a) with its form beside it');
    ok(form.method === 'POST' && form.action === 'https://tools.example.com/launch?from=%2Fportal%2Fusers' && form.target === '_blank',
      '[handoff] POST to the entry url with {page} filled, in a new tab');
    const hidden = form.children.find((c) => c.tagName === 'INPUT')!;
    ok(!!hidden && hidden.type === 'hidden' && hidden.name === 'ns_t' && hidden.value === '',
      '[handoff] the hidden field is named ns_t and is EMPTY at render');
    ok(!!button && button.tagName === 'A' && button.textContent === 'Bulk tool' && button.title === 'Opens the tool',
      '[handoff] the visible row is an anchor carrying the label and tooltip');
    ok(link.href === 'https://docs.example.com/x' && link.textContent === 'Docs', '[handoff] the plain entry is untouched');

    // Submit with a token: the field is filled for the navigation, then cleared behind it.
    let prevented = 0;
    form.on.submit!({ preventDefault: () => { prevented++; } });
    ok(hidden.value === 'tok.value.here' && prevented === 0, '[handoff] at submit the field holds the token and the submit proceeds');
    timers.splice(0).forEach((f) => f());
    ok(hidden.value === '', '[handoff] and it is cleared again once the navigation has read it');
    // No token: nothing leaves.
    sandbox.TOKEN = '';
    form.on.submit!({ preventDefault: () => { prevented++; } });
    ok(prevented === 1 && hidden.value === '' && warned.length === 1, '[handoff] with no token in the page the submit is cancelled, field still empty, one warning');
  }

  // ── the capture BUTTON sits where the operator already is, and only when armed ───────────────────────
// David: "Masq, capture, exit masq is not much harder than wait-exit and is under operator control."
// The bar region exists only while masquerading, so a control there cannot appear where it would be
// nonsense — and the account-menu entry stops being a Management-with-fallback pretence and becomes the
// genuine fallback for a portal whose bar we cannot find.
{
  const cap = buildSpkBundle(['kit.captureMenus'], { PORTAL_HANDOFF_URL: '' } as any);

  ok(/function masqBar\(\)/.test(cap) && cap.includes("querySelector('.mask-bar')")
    && cap.includes('endMasquerade'),
    '[capbtn] the bar is found by the handles masq() already knew, not by a third invention');
  ok(!/mask-bar[^\n]*\.style/.test(cap),
    '[capbtn] and the button is OUR element, never a restyle of theirs');
  // ⚠️ IT BORROWS THEIR SHAPE. Styled from scratch it sat beside theirs at a different height with a
  // different baseline (David's second screenshot) and read as broken rather than as ours. Same tag as
  // the neighbour — an <a> styled as a button will not take a <button>'s CSS — plus their classes, then
  // colour on top. Agreeing to look like their control is the opposite of repainting it.
  ok(/end&&end\.tagName==='A'/.test(cap) && /b\.className='_svxcap'\+\(\(end&&end\.className\)/.test(cap),
    '[capbtn] taking the neighbour\'s tag and classes so the box geometry is theirs');
  // Scoped to capBtn: `b` is a common local name in this bundle (the copy button, the modal box) and an
  // unscoped search for it found theirs, not ours — a guard that tests the wrong function.
  const capBtnFn = cap.slice(cap.indexOf('function capBtn()'), cap.indexOf('function capDo('));
  ok(capBtnFn.length > 200 && capBtnFn.length < 2000, '[capbtn] (sliced the right function)');
  // ⚠️ NO STYLING OF OUR OWN BEYOND SPACING. Three attempts: from scratch it sat at a different height;
  // with their classes but repainted purple it read worse, because their class carries padding, weight,
  // radius and often a gradient, and a flat override lands on top of all of it. The bar is already
  // unmistakable and the label names the role — that is the distinction, and it does not need a second.
  ok(!/style\.cssText=/.test(capBtnFn) && !/style\.background=/.test(capBtnFn)
    && !/style\.color=/.test(capBtnFn) && !/style\.borderColor=/.test(capBtnFn),
    '[capbtn] and no colour, padding, height or font of our own to disagree with their stylesheet');
  ok(/b\.style\.marginRight=/.test(capBtnFn),
    '[capbtn] only the spacing that keeps it off the control beside it');
  // ⚠️ BESIDE the End Masquerade control, not appended to the bar. Appending put it on a second line
  // under the bar (David's screenshot): the bar is a block whose contents are one inline row, so an
  // appended child starts a new one. Being next to that control is also the point of the placement.
  ok(/function masqEnd\(\)/.test(cap) && /bar\.insertBefore\(b,end\)/.test(cap),
    '[capbtn] and it is inserted before End Masquerade, in that control\'s own row');
  ok(/end&&end\.parentNode===bar/.test(cap) && /else bar\.appendChild\(b\)/.test(cap),
    '[capbtn] falling back to the bar itself only when that control is not where we expect');
  // Found by href OR by its own words, because it carries no id — the same two-handle discipline
  // mgmtUl() and acctUl() already use for menus that cannot be selected directly.
  ok(/end\\s\+masquerad/i.test(cap) || /end\\s\+masquerad/.test(cap),
    '[capbtn] and by its label where the href does not name it');

  // ARMED, or nothing is offered at all. The mode's only job is that decision — which is precisely why
  // it needs no expiry: a mode whose worst failure is an unused button cannot go stale.
  ok(/if\(!\(!_AF\.status&&_AF\.capture\)\|\|!capOn\(\)\)return;/.test(cap),
    '[capbtn] the button appears only for a masked operator with capture armed');
  // The OneBill entry rides this same pass on a different key, so the arming guard is qualified by it --
  // capture being disarmed says nothing about whether THAT entry should be drawn. The capture entry itself
  // is still behind capOn() either way, which the next assertion holds.
  ok(/if\(CAP&&!capOn\(\)&&!OB&&!RP\)return;/.test(cap),
    '[capbtn] and the menu fallback obeys the same arming, so one switch governs both');
  ok(/if\(_AF\.status\|\|\(CAP&&capOn\(\)\)\)ent\(/.test(cap),
    '[capbtn] the capture entry is drawn only while armed, now that the early return can be passed by another key');
  // ⚠️ THE FALLBACK ASKS WHETHER THE BAR EXISTS, not whether the button is in it yet. The first version
  // asked the latter — a question about ORDER — and the menu pass runs first, so it added its own copy
  // and the bar then added the button: both on screen at once (David's screenshot). Both passes re-run
  // on every mutation, so their interleaving is not ours to control and the predicate cannot depend on
  // it. The ordering is fixed too, but the predicate is what makes it correct rather than lucky.
  // Scoped to spkMenu: capBtn has its own ._svxcap check and that one is legitimate — it is how the bar
  // pass stays idempotent across mutations. An unscoped search found it and tested the wrong function.
  const spkMenuFn = cap.slice(cap.indexOf('function spkMenu()'), cap.indexOf('var _spkF='));
  ok(spkMenuFn.length > 400 && spkMenuFn.length < 4000, '[capbtn] (sliced the right function)');
  ok(/if\(CAP&&!OB&&!RP&&masqEnd\(\)\)return;/.test(spkMenuFn) && !/_svxcap/.test(spkMenuFn),
    '[capbtn] the menu fallback stands down when a bar EXISTS, not when the button has already landed');
  ok(cap.indexOf('m:capBtn') < cap.indexOf('m:spkMenu'),
    '[capbtn] and the bar runs first, so the fallback is the pass that happens last');
  ok(!/setTimeout\([^)]*capSet/.test(cap) && !/expire/i.test(cap.slice(cap.indexOf('var MODEK'), cap.indexOf('var MODEK') + 400)),
    '[capbtn] with no expiry, deliberately — see the comment on MODEK for why an automatic mode needed one');

  // The COUNT is what makes a capture taken mid-load visible rather than authoritative.
  // ⚠️ THE CONFIRMATION IS ON THE BUTTON, NOT IN A MODAL. It is a control pressed several times in a
  // row while walking through roles, and an alert() makes the operator click twice to learn something
  // they could have read in place. The COUNT is the load-bearing part — two entries where you expected
  // nine is how you notice you clicked mid-load — so it goes in the label; the remedy rides the tooltip.
  const capDoFn = cap.slice(cap.indexOf('function capDo(el,transient)'), cap.indexOf('function spkMenu()'));
  ok(capDoFn.length > 200 && capDoFn.length < 2400, '[capbtn] (sliced the right function)');
  ok(/r\.n\+' entries'/.test(capDoFn) && /el\.textContent=/.test(capDoFn),
    '[capbtn] success reports how many entries it stored, on the control that was clicked');
  // ⚠️ FEEDBACK MUST OUTLIVE THE SURFACE IT IS ON, which cuts both ways. On the BAR the button stays
  // put, so the label is the confirmation and a modal would only cost a second click. In the account-
  // menu fallback the dropdown closes on the click that triggered it, taking the label with it — so the
  // capture succeeded and looked like nothing happened (David, on that entry). Same principle, opposite
  // conclusion, and the call site says which case it is.
  ok(/if\(transient\)\{alert\(/.test(capDoFn),
    '[capbtn] a control that is about to vanish gets a modal, because nothing else would survive');
  ok(/capDo\(b\)/.test(cap) && /capDo\(a,true\)/.test(cap),
    '[capbtn] and the bar does not — its button is still there to carry the answer');
  ok(!/confirm\(/.test(capDoFn),
    '[capbtn] and neither path asks a question it already has the answer to');
  ok(/looks wrong/.test(capDoFn) && /el\.title=/.test(capDoFn),
    '[capbtn] with what to do about a wrong-looking count kept, on the tooltip');
  ok(cap.indexOf('function capDo') > 0 && (cap.match(/capDo\(/g) || []).length >= 3,
    '[capbtn] and one function says it, so the bar and the menu cannot report a capture differently');

  // FORGETTING keeps the arming. The captures are data the operator gathered by walking around the
  // portal; the toggle is a preference about how the tool behaves, and clearing one is not a request to
  // undo the other. Rewritten rather than removeItem'd for exactly that reason.
  const con2 = buildSpkBundle(['kit.status'], { PORTAL_HANDOFF_URL: '' } as any);
  ok(/q\.clear===true/.test(con2) && /var keep=stockAll\(\)\[MODEK\]/.test(con2)
    && /if\(keep\)fresh\[MODEK\]=keep/.test(con2),
    '[capbtn] forgetting the captures keeps the arming, which is a preference and not part of what was gathered');
  ok(!/removeItem\(SK\)/.test(con2),
    '[capbtn] and rewrites the store rather than dropping the key, so the preference has somewhere to survive');
}

// ── TWO DEPLOYMENTS ON ONE PORTAL PAGE ───────────────────────────────────────────────────────────────
// A staging bundle loaded beside the live one is a real configuration — it is how the harness works — and
// the primary used to handle it almost right: the second one bailed out, but only AFTER assigning
// __kitCfg.base. Bundles read that base when they execute, which is after their fetch resolves, so the
// loser's origin was already sitting there. The deployment whose code was running then called the OTHER
// deployment's Worker: its config, its menu plan, its app rows, and non-deterministic between reloads
// because it turned on which primary parsed first. Run the real emitted primary twice and check.
{
  const primary = primaryJs({ PORTAL_HANDOFF_URL: "" } as any);
  const run = (src: string, ctx: Record<string, unknown>): void => {
    ctx.document = { currentScript: { src }, getElementsByTagName: () => [], createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }), head: { appendChild() {} }, documentElement: { appendChild() {} }, addEventListener() {}, readyState: 'complete' };
    try { runInNewContext(primary, ctx); } catch { /* the fetches and DOM work are not the subject */ }
  };
  const win: Record<string, unknown> = {};
  const ctx: Record<string, unknown> = {
    window: win, console, localStorage: { getItem: () => null, setItem() {} },
    fetch: () => ({ then: () => ({ then: () => ({ catch() {} }) }) }),
    URL: globalThis.URL, Blob: function () {}, location: { pathname: '/' },
    MutationObserver: function () { return { observe() {} }; }, requestAnimationFrame: () => 0,
    setTimeout: () => 0, setInterval: () => 0,
  };
  (ctx as { window: Record<string, unknown> }).window = win;
  run('https://dev.example.com/kit/spk.js', { ...ctx, window: win });
  const afterFirst = (win.__kitCfg as { base?: string } | undefined)?.base;
  run('https://prod.example.com/kit/spk.js', { ...ctx, window: win });
  const afterSecond = (win.__kitCfg as { base?: string; seen?: string[] } | undefined);

  ok(afterFirst === 'https://dev.example.com', `[twobases] the first primary claims the page (${afterFirst})`);
  ok(afterSecond?.base === 'https://dev.example.com',
    `[twobases] and a second deployment's primary changes nothing — not even on its way out (${afterSecond?.base})`);
  ok((afterSecond?.seen ?? []).length === 2,
    `[twobases] but both are RECORDED, so the page can say it happened instead of leaving it unanswerable (${(afterSecond?.seen ?? []).join(', ')})`);
}

// ── the capture entry: one menu item, and only for a masked operator ─────────────────────────────────
// The two gates are mutually exclusive in practice — masked in, the console's own gate refuses you
// because it matches on the effective identity, which is now the masked user. So the same menu slot
// carries whichever one this bundle was built for, and the label names the role, which is the only
// confirmation the operator gets that the masquerade is actually in effect before they store anything.
{
  const cap = buildSpkBundle(['kit.captureMenus'], { PORTAL_HANDOFF_URL: '' } as any);
  const con = buildSpkBundle(['kit.status'], { PORTAL_HANDOFF_URL: '' } as any);

  ok(/capture:true/.test(cap) && !/status:true/.test(cap), '[capture] the capture tier carries only its own flag');
  ok(/status:true/.test(con) && !/capture:true/.test(con), '[capture] and the console tier only its own');

  // Both bundles carry the code (they are one body, tiered by flags) — what differs is which branch can
  // run. Assert the BRANCH, not the presence of the string, or this passes on a bundle that can never
  // take it.
  ok(/var CAP=!_AF\.status&&_AF\.capture;/.test(cap),
    '[capture] the menu entry chooses its role from the flags rather than from a second gate');
  ok(cap.includes('Remember this role'), '[capture] and names what it does');

  // It writes to the PORTAL PAGE's storage. The console frame is a sandboxed srcdoc with an opaque
  // origin where localStorage throws — the same fact that made Copy silently do nothing for months — so
  // a capture written there would vanish and a capture read there would never be found.
  ok(/localStorage\.setItem\(SK,/.test(cap), '[capture] storing in the page that has storage');
  ok(!/fetch\(/.test(cap.slice(cap.indexOf('function stockSave'), cap.indexOf('function stockSave') + 500)),
    '[capture] and sending nothing anywhere — the capability is "write down what is already on this screen"');

  // The scope decoded out of the token is a LABEL. Nothing is authorized by it, and the comment says so;
  // this asserts the code matches the claim by pinning that no gate consults it.
  ok(/function myScope\(\)/.test(cap) && !/if\(myScope\(\)/.test(cap),
    '[capture] the locally-decoded scope labels a capture and gates nothing');
}

// ── the service notice (portal.serviceNotice) ─────────────────────────────────────────────────────────
// A fleet-wide notice from a PUBLIC feed the operator publishes, drawn as a bar at the very top of every
// portal page.
  {
    const FEED = 'https://status.example.com/status/active.json';
    const on = buildSelfBundle(selfFeaturePolicyKeys(), { SERVICE_NOTICE_URL: FEED, PORTAL_HANDOFF_URL: '' } as any);
    ok(/serviceNotice:true/.test(on) && on.includes(`"sn":"${FEED}"`),
      '[notice] the feed URL rides a tier that carries the feature');
    const plain = buildSelfBundle(selfFeaturePolicyKeys(), { SERVICE_NOTICE_URL: 'http://status.example.com/a.json' } as any);
    ok(!plain.includes('status.example.com'), '[notice] a non-https feed is refused, not shipped');
    const unset = buildSelfBundle(selfFeaturePolicyKeys(), { PORTAL_HANDOFF_URL: '' } as any);
    ok(!/"sn":/.test(unset), '[notice] unset ⇒ no feed in the bundle');
    const notMine = buildSelfBundle(selfFeaturePolicyKeys().filter((k) => k !== 'portal.serviceNotice'), { SERVICE_NOTICE_URL: FEED } as any);
    ok(/serviceNotice:false/.test(notMine) && !notMine.includes(FEED), '[notice] and absent from a tier not granted it');
    ok(!/"sn":/.test(buildKitBundle(featurePolicyKeys(), { SERVICE_NOTICE_URL: FEED } as any)), '[notice] the admin bundle carries none of it');

    const err = (env: Record<string, unknown>) => kitConfigError({ PORTAL_MODE: '1', ...env } as any);
    ok(/SERVICE_NOTICE_URL must be an https URL/.test(err({ SERVICE_NOTICE_URL: 'http://x.example/a.json' }) || ''),
      '[notice] a non-https feed is a loud config error');
    ok(err({ SERVICE_NOTICE_URL: FEED }) === null && err({ SERVICE_NOTICE_URL: '' }) === null, '[notice] https and empty are accepted');

    // It runs on every page, BEFORE the webhook banner, so the notice is always the top band.
    const fi = on.indexOf('m:serviceNotice'), bi = on.indexOf('m:statusBanner');
    ok(fi > -1 && bi > -1 && fi < bi, '[notice] registered on every page, ahead of the webhook banner');
    ok(/\{p:\/\^\\\/\/,m:serviceNotice,a:function\(\)\{return !!_AF\.serviceNotice\}\}/.test(on), '[notice] gated on its own flag');
    // The webhook banner's no-header fallback lands BELOW the notice bar, never above it.
    ok(/var sn=document\.getElementById\('_svxnotice'\);b\.insertBefore\(d,sn\?sn\.nextSibling:b\.firstChild\)/.test(on),
      '[notice] the webhook banner fallback inserts after the notice bar');
    // After the 8s observer disconnect only the late timers run; the notice rides them too, so a late
    // re-render gets the bar back and a page left open drops a notice whose until has passed.
    ok(/try\{if\(_AF\.serviceNotice\)serviceNotice\(\)\}catch\(e\)\{\}/.test(on.slice(on.indexOf('var VLT='))), '[notice] re-checked on the late passes');
    ok(/#_svxnotice ._svxn-c\{[^}]*padding:10px 16px;padding:10px clamp/.test(on), '[notice] the padding has a fallback for browsers without clamp()');
    ok(/#_svxnotice p,#_svxnotice a\{font-family:inherit;font-size:inherit;line-height:inherit/.test(on), '[notice] the portal\'s own p and a rules cannot resize the text');
    ok(/s\.setAttribute\('width','18'\);s\.setAttribute\('height','18'\)/.test(on), '[notice] icons carry a size of their own if the stylesheet never loads');

    // ── behaviour, against the real emitted code and a DOM stub small enough to be obviously honest ──
    const src = on.slice(on.indexOf('var SN_K='), on.indexOf('var BAN_TAGS='));
    ok(src.length > 200, '[notice] the notice block is present in the bundle');
    const mkDom = () => {
      const all: any[] = [];
      const node = (tag: string): any => {
        const el: any = {
          tagName: tag.toUpperCase(), attrs: {} as Record<string, string>, children: [] as any[], parentNode: null, _t: '', style: {} as Record<string, string>, _cs: null as any, _rect: null as any, offsetHeight: 0,
          getBoundingClientRect() { return this._rect || { top: 0, height: 0, width: 0 }; },
          setAttribute(k: string, v: unknown) { this.attrs[k] = String(v); },
          getAttribute(k: string) { return k in this.attrs ? this.attrs[k] : null; },
          appendChild(c: any) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; },
          insertBefore(c: any, ref: any) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; i < 0 ? this.children.push(c) : this.children.splice(i, 0, c); return c; },
          removeChild(c: any) { const i = this.children.indexOf(c); if (i > -1) this.children.splice(i, 1); c.parentNode = null; return c; },
          replaceChild(n: any, o: any) { const i = this.children.indexOf(o); if (n.parentNode) n.parentNode.removeChild(n); n.parentNode = this; this.children[i] = n; o.parentNode = null; return o; },
          get firstChild() { return this.children[0] || null; },
          get nextSibling() { const p = this.parentNode; return p ? p.children[p.children.indexOf(this) + 1] || null : null; },
          get textContent() { return this._t + this.children.map((c: any) => c.textContent).join(''); },
          set textContent(v: string) { this._t = String(v); this.children = []; },
          get id() { return this.attrs.id || ''; }, set id(v: string) { this.attrs.id = v; },
        };
        all.push(el); return el;
      };
      const head = node('head'), body = node('body');
      const html = node('html'); html.appendChild(head); html.appendChild(body);
      const find = (el: any, id: string): any => { if (el.attrs.id === id) return el; for (const c of el.children) { const f = find(c, id); if (f) return f; } return null; };
      const document = {
        head, body, documentElement: html,
        createElement: (t: string) => node(t),
        createElementNS: (_ns: string, t: string) => node(t),
        createTextNode: (t: string) => { const n = node('#text'); n._t = t; return n; },
        getElementById: (id: string) => find(html, id),
      };
      return { document, head, body, node };
    };
    const NOTICE = { id: 'm365', title: 'Microsoft 365 outage', state: 'ongoing', summary: 'Email is delayed for some customers.',
      url: 'https://status.example.com/status/m365/', started: '2026-11-12T14:00:00Z', updated: null, until: null,
      contacts: [{ method: 'phone', label: '555-0100', href: 'tel:+15550100' }, { method: 'email', label: 'alt@example.com', href: 'mailto:alt@example.com' }] };
    const run = (opts: { store?: Record<string, string>; feed?: (init: any) => Promise<any>; preexisting?: boolean; search?: string; timers?: boolean; date?: any } = {}) => {
      const dom = mkDom();
      if (opts.preexisting) { const p = dom.node('div'); p.id = 'portal-wrap'; dom.body.appendChild(p); }
      const store: Record<string, string> = { ...(opts.store || {}) };
      const calls: any[] = [];
      const ctx: any = {
        document: dom.document, window: {} as any, JSON, Date: opts.date || Date, Array, isNaN,
        _KC: { sn: FEED },
        sessionStorage: { getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = String(v); }, removeItem: (k: string) => { delete store[k]; } },
        fetch: (url: string, init: any) => { calls.push({ url, init }); return opts.feed ? opts.feed(init) : new Promise(() => {}); },
        location: { search: opts.search || '' },
        AbortController,
        // Timers are inert unless a test asks for them: the fetch timeout must not fire under the others.
        setTimeout: (fn: () => void) => { if (opts.timers) fn(); return 1; }, clearTimeout: () => {},
      };
      const api = runInNewContext(`${src}; ({snPick:snPick,snDraw:snDraw,serviceNotice:serviceNotice})`, ctx) as any;
      return { ...dom, api, store, calls, ctx };
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const bar = (d: any) => d.document.getElementById('_svxnotice');

    // snPick — the contract's rules, one per assertion
    {
      const { api } = run();
      const now = Date.parse('2026-11-18T12:00:00Z');
      ok(api.snPick({ notices: [] }, now) === null, '[notice] notices:[] ⇒ nothing');
      ok(api.snPick(null, now) === null && api.snPick({}, now) === null && api.snPick('x', now) === null, '[notice] a body that is not the contract ⇒ nothing');
      const n = api.snPick({ notices: [NOTICE] }, now);
      ok(n && n.s === NOTICE.summary && n.r === false && n.u === NOTICE.url, '[notice] ongoing: summary, link, not resolved');
      ok(n && n.c.length === 2 && n.c[0].h === 'tel:+15550100' && n.c[1].m === 'email', '[notice] contacts kept in the feed\'s order');
      ok(api.snPick({ notices: [{ ...NOTICE, summary: '  ' }] }, now) === null, '[notice] a blank summary ⇒ nothing');
      ok(api.snPick({ notices: [{ ...NOTICE, summary: 42 }] }, now) === null, '[notice] a non-string summary ⇒ nothing');
      const res = { ...NOTICE, state: 'resolved', until: '2026-11-19T12:00:00Z' };
      ok(api.snPick({ notices: [res] }, now)?.r === true, '[notice] resolved and inside its window ⇒ shown green');
      ok(api.snPick({ notices: [{ ...res, until: '2026-11-18T11:59:59Z' }] }, now) === null, '[notice] past until ⇒ nothing');
      ok(api.snPick({ notices: [{ ...NOTICE, url: 'javascript:alert(1)' }] }, now)?.u === '', '[notice] a non-https url is not linked');
      ok(api.snPick({ notices: [{ ...res, until: 'tomorrow' }] }, now) === null, '[notice] an unreadable until counts as expired, not forever');
      const bad = api.snPick({ notices: [{ ...NOTICE, contacts: [{ method: 'phone', label: 'x', href: 'javascript:alert(1)' }, { method: 'email', label: 'y', href: 'https://evil.example' }, { label: 'z', href: 'tel:1' }] }] }, now);
      ok(bad && bad.c.length === 1 && bad.c[0].h === 'tel:1', '[notice] only tel: and mailto: contact hrefs survive');
      const none = api.snPick({ notices: [{ ...NOTICE, contacts: undefined }] }, now);
      ok(none && Array.isArray(none.c) && none.c.length === 0, '[notice] missing contacts ⇒ []');
    }

    // snDraw — the bar's shape
    {
      const d = run({ preexisting: true });
      const n = d.api.snPick({ notices: [NOTICE] }, Date.now());
      d.api.snDraw(n);
      const b = bar(d);
      ok(!!b && d.body.firstChild === b, '[notice] the bar is the first thing in <body>, above the page');
      ok(b.tagName === 'ASIDE' && b.getAttribute('aria-label') === 'Service notice', '[notice] an aside labelled Service notice');
      ok(!(b.getAttribute('class') || '').includes('is-resolved'), '[notice] ongoing is not styled resolved');
      const text = JSON.stringify(b, (k, v) => (k === 'parentNode' ? undefined : v));
      ok(b.textContent.includes(NOTICE.summary) && !b.textContent.includes(NOTICE.title), '[notice] shows the summary, not the title');
      const links: any[] = []; const walk = (e: any) => { if (e.tagName === 'A') links.push(e); e.children.forEach(walk); }; walk(b);
      ok(links[0]?.getAttribute('href') === NOTICE.url && links[0].textContent === NOTICE.summary, '[notice] the summary links to the incident page');
      ok(links[0]?.getAttribute('target') === '_blank' && /noopener/.test(links[0].getAttribute('rel') || ''), '[notice] in a new tab, without an opener');
      ok(links[1]?.getAttribute('href') === 'tel:+15550100' && links[1].textContent.includes('555-0100'), '[notice] the phone contact');
      ok(links[2]?.getAttribute('href') === 'mailto:alt@example.com' && links[2].getAttribute('target') === null, '[notice] the email contact, not in a new tab');
      const pill = links[3];
      ok(pill && /See updates/.test(pill.textContent) && pill.getAttribute('aria-hidden') === 'true' && pill.getAttribute('tabindex') === '-1',
        '[notice] the "See updates" pill is last, and hidden from the keyboard since the text is the link');
      ok(!!d.document.getElementById('_svxnotice_css'), '[notice] its stylesheet is injected');
      ok(text.length > 0, '[notice] (serialisable)');
      d.api.snDraw(d.api.snPick({ notices: [{ ...NOTICE, state: 'resolved', until: new Date(Date.now() + 3600e3).toISOString() }] }, Date.now()));
      ok(d.body.children.filter((c: any) => c.id === '_svxnotice').length === 1, '[notice] a redraw replaces the bar, never adds a second');
      ok((bar(d).getAttribute('class') || '').includes('is-resolved'), '[notice] resolved switches to the green style');
      ok(d.head.children.filter((c: any) => c.id === '_svxnotice_css').length === 1, '[notice] and the stylesheet is injected once');
      d.api.snDraw(null);
      ok(!bar(d), '[notice] null removes the bar');
      d.api.snDraw({ ...n, until: '2000-01-01T00:00:00Z' });
      ok(!bar(d), '[notice] a notice past its until is not drawn, even from a cache');
    }

    // snFit — the portal's own FIXED top bars ("You are viewing the … domain", the masquerade bar). They
    // are position:fixed at the top with the page padded down beneath them, so an in-flow bar at the top
    // of <body> ends up underneath them. With one present, the notice becomes fixed at the very top, the
    // portal's bars move down by its height, and the page padding grows by the same amount.
    {
      const d = run();
      const portalBar = d.node('div'); portalBar._cs = { position: 'fixed', top: '0px' }; portalBar._rect = { top: 0, height: 95, width: 1200 };
      const inner = d.node('span'); portalBar.appendChild(inner); d.body.appendChild(portalBar);
      const content = d.node('div'); d.body.appendChild(content);
      d.body._cs = { paddingTop: '95px', position: 'static' };
      const contains = (a: any, b: any): boolean => a === b || (b && b.parentNode ? contains(a, b.parentNode) : false);
      for (const el of [d.body, portalBar, inner, content]) el.contains = function (x: any) { return contains(this, x); };
      let hits: any[] = [inner];
      d.ctx.getComputedStyle = (el: any) => ({ position: 'static', top: 'auto', paddingTop: '0px', ...(el._cs || {}) });
      d.ctx.window.innerWidth = 1200; d.ctx.window.innerHeight = 800;
      (d.document as any).elementsFromPoint = () => hits;
      const api = runInNewContext(`${src}; ({snPick:snPick,snDraw:snDraw,snFit:snFit})`, d.ctx) as any;
      api.snDraw(api.snPick({ notices: [NOTICE] }, Date.now()));
      const b = bar(d); b.offsetHeight = 44; b.contains = function (x: any) { return contains(this, x); };
      hits = [b, inner];
      api.snFit();
      ok(b.style.position === 'fixed' && b.style.top === '0px', '[notice] with a fixed portal bar present, the notice is fixed at the very top');
      ok(portalBar.style.top === '44px', '[notice] the portal\'s fixed bar moves down by the notice\'s height');
      ok(d.body.style.paddingTop === '139px', '[notice] and the page padding grows by the same amount');
      api.snFit();
      ok(portalBar.style.top === '44px' && d.body.style.paddingTop === '139px', '[notice] fitting again is idempotent');
      b.offsetHeight = 60; hits = [b]; api.snFit();
      ok(portalBar.style.top === '60px' && d.body.style.paddingTop === '155px', '[notice] a taller bar (narrow window) re-fits the portal bar it already moved');
      api.snDraw(null);
      ok(portalBar.style.top === '' && d.body.style.paddingTop === '', '[notice] taking the notice down restores the portal bar and the padding');

      // A fixed element that is NOT a top bar (a modal backdrop covering the page) is left alone.
      const e = run();
      const backdrop = e.node('div'); backdrop._cs = { position: 'fixed', top: '0px' }; backdrop._rect = { top: 0, height: 800, width: 1200 }; e.body.appendChild(backdrop);
      e.ctx.getComputedStyle = (el: any) => ({ position: 'static', top: 'auto', paddingTop: '0px', ...(el._cs || {}) });
      e.ctx.window.innerWidth = 1200; e.ctx.window.innerHeight = 800;
      (e.document as any).elementsFromPoint = () => [backdrop];
      const api2 = runInNewContext(`${src}; ({snPick:snPick,snDraw:snDraw,snFit:snFit})`, e.ctx) as any;
      api2.snDraw(api2.snPick({ notices: [NOTICE] }, Date.now()));
      const b2 = bar(e); b2.offsetHeight = 44; b2.contains = () => false;
      api2.snFit();
      ok(b2.style.position !== 'fixed' && backdrop.style.top === undefined && !e.body.style.paddingTop, '[notice] no fixed top bar ⇒ the notice stays in the flow and nothing else moves');
    }

    // serviceNotice — fetch, cache, failure
    await (async () => {
      const okFeed = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ updated: 'x', notices: [NOTICE] }) });
      const d = run({ feed: okFeed });
      d.api.serviceNotice();
      ok(d.calls.length === 1 && d.calls[0].url === FEED, '[notice] asks the configured feed');
      const init = d.calls[0].init || {};
      ok(init.credentials === 'omit' && !init.body && !init.headers && (init.method || 'GET') === 'GET',
        '[notice] a plain GET with no credentials, no body and no headers — the token never leaves');
      await tick(); await tick(); await tick();
      ok(!!bar(d), '[notice] the fetched notice is drawn');
      ok(JSON.parse(d.store.__svxNoticeFeed || '{}').j?.notices?.[0]?.summary === NOTICE.summary, '[notice] and the feed remembered for the session');
      d.api.serviceNotice();
      ok(d.calls.length === 1, '[notice] asked at most once per page load');
      d.body.removeChild(bar(d));
      d.api.serviceNotice();
      ok(!!bar(d) && d.calls.length === 1, '[notice] a page re-render that drops the bar gets it back without a refetch');

      const cached = run({ store: { __svxNoticeFeed: JSON.stringify({ t: Date.now(), j: { notices: [NOTICE] } }) } });
      cached.api.serviceNotice();
      ok(!!bar(cached), '[notice] a remembered notice is drawn before the fetch answers, so pages do not jump');

      const gone = run({ store: { __svxNoticeFeed: JSON.stringify({ t: Date.now(), j: { notices: [NOTICE] } }) },
        feed: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ notices: [] }) }) });
      gone.api.serviceNotice(); await tick(); await tick(); await tick();
      ok(!bar(gone) && JSON.parse(gone.store.__svxNoticeFeed || '{}').j?.notices?.length === 0, '[notice] an empty feed takes the bar down');

      const fails = run({ store: { __svxNoticeFeed: JSON.stringify({ t: Date.now(), j: { notices: [NOTICE] } }) },
        feed: () => Promise.reject(new Error('net')) });
      fails.api.serviceNotice(); await tick(); await tick(); await tick();
      ok(!bar(fails) && !('__svxNoticeFeed' in fails.store), '[notice] a failed fetch shows nothing and forgets the feed');

      // The live portal bundles Datejs, which REPLACES Date.parse with one that returns a Date or null —
      // null for an ISO stamp with milliseconds, the exact shape the feed's until takes. A green notice
      // (the only kind with an until) was dropped on every portal page while the preview and the Docs site,
      // neither of which carries Datejs, showed it.
      const DatejsDate: any = function (this: any, ...a: any[]) { return new (Date as any)(...a); };
      DatejsDate.now = Date.now; DatejsDate.UTC = Date.UTC; DatejsDate.parse = () => null;
      const greenFeed = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ notices: [{ ...NOTICE, state: 'resolved',
        updated: '2026-11-20T23:35:51.979Z', until: new Date(Date.now() + 12 * 3600e3).toISOString() }] }) });
      const dj = run({ feed: greenFeed, date: DatejsDate });
      dj.api.serviceNotice(); await tick(); await tick(); await tick();
      ok(bar(dj)?.getAttribute('class') === 'is-resolved', '[notice] a resolved notice with an until is drawn under a page whose Date.parse is Datejs');
      const djPast = run({ date: DatejsDate });
      ok(djPast.api.snPick({ notices: [{ ...NOTICE, until: '2020-01-01T00:00:00.000Z' }] }, Date.now()) === null,
        '[notice] and a passed until still takes it down there');

      ok((d.calls[0].init || {}).referrerPolicy === 'no-referrer', '[notice] the portal page address is not sent as a Referer');
      // A remembered entry is RE-VALIDATED, never trusted: wrong shapes, old formats and bad schemes cannot
      // stop the fetch or reach an href.
      for (const [label, raw] of [['an old-format entry', JSON.stringify({ n: { s: 'x' } })], ['a string', '"x"'], ['garbage', '{not json'],
        ['a wrong-shaped feed', JSON.stringify({ t: Date.now(), j: { notices: 'x' } })]] as const) {
        const m = run({ store: { __svxNoticeFeed: raw, __svxNotice: raw }, feed: okFeed });
        let threw = false; try { m.api.serviceNotice(); } catch { threw = true; }
        await tick(); await tick(); await tick();
        ok(!threw && m.calls.length === 1 && !!bar(m), `[notice] ${label} in storage neither throws nor stops the fetch`);
      }
      const evil = run({ store: { __svxNoticeFeed: JSON.stringify({ t: Date.now(), j: { notices: [{ ...NOTICE, url: 'javascript:alert(1)', contacts: [{ method: 'phone', label: 'x', href: 'javascript:alert(2)' }] }] } }) } });
      evil.api.serviceNotice();
      const hrefs: string[] = []; const hw = (e: any) => { if (e.attrs?.href) hrefs.push(e.attrs.href); (e.children || []).forEach(hw); }; if (bar(evil)) hw(bar(evil));
      ok(!!bar(evil) && hrefs.every((h) => !/^javascript:/i.test(h)), '[notice] a remembered feed is held to the same scheme rules as a fetched one');
      const stale = run({ store: { __svxNoticeFeed: JSON.stringify({ t: Date.now() - 16 * 60e3, j: { notices: [NOTICE] } }) } });
      stale.api.serviceNotice();
      ok(!bar(stale) && stale.calls.length === 1, '[notice] a remembered feed older than 15 minutes is not drawn, only refetched');
      // A hung feed must not leave anything up: the fetch is aborted, and an abort shows nothing.
      const hung = run({ timers: true, store: { __svxNoticeFeed: JSON.stringify({ t: Date.now(), j: { notices: [NOTICE] } }) },
        feed: (init) => new Promise((_r, rej) => { if (init?.signal?.aborted) rej(new Error('abort')); init?.signal?.addEventListener?.('abort', () => rej(new Error('abort'))); }) });
      hung.api.serviceNotice(); await tick(); await tick(); await tick();
      ok(!!hung.calls[0]?.init?.signal && !bar(hung), '[notice] a feed that does not answer is aborted, and shows nothing');

      // PREVIEW: a sample notice on demand, for checking the look when nothing is up. Nothing from the URL
      // is rendered, nothing is fetched, nothing is remembered.
      for (const st of ['ongoing', 'resolved']) {
        const pv = run({ search: `?x=1&svxnotice=${st}`, feed: okFeed });
        pv.api.serviceNotice(); await tick();
        const pb = bar(pv);
        ok(!!pb && pv.calls.length === 0 && Object.keys(pv.store).length === 0, `[notice] ?svxnotice=${st} draws a sample with no fetch and no memory`);
        ok(!!pb && ((pb.getAttribute('class') || '').includes('is-resolved')) === (st === 'resolved'), `[notice] the ${st} sample has the ${st} style`);
        const pl: any[] = []; const pw = (e: any) => { if (e.tagName === 'A') pl.push(e); e.children.forEach(pw); }; if (pb) pw(pb);
        ok(pl.some((a) => /^tel:/.test(a.getAttribute('href'))) && pl.some((a) => /^mailto:/.test(a.getAttribute('href'))), `[notice] the ${st} sample shows both contact kinds`);
      }
      const junk = run({ search: '?svxnotice=<img src=x onerror=alert(1)>', feed: okFeed });
      junk.api.serviceNotice();
      ok(junk.calls.length === 1, '[notice] any other svxnotice value is ignored and the feed is used');

      const http500 = run({ feed: () => Promise.resolve({ ok: false, json: () => Promise.resolve({ notices: [NOTICE] }) }) });
      http500.api.serviceNotice(); await tick(); await tick(); await tick();
      ok(!bar(http500), '[notice] a non-2xx shows nothing');

      const off = run(); off.ctx._KC.sn = undefined; off.api.serviceNotice();
      ok(off.calls.length === 0 && !bar(off), '[notice] no feed configured ⇒ no request, nothing drawn');
    })();
  }

// ── the status banner (portal.statusBanner) ──────────────────────────────────────────────────────────
  {
    const URL_ = 'https://automation.example.com/hook';
    const on = buildSelfBundle(selfFeaturePolicyKeys(), { STATUS_BANNER_WEBHOOK: URL_, PORTAL_HANDOFF_URL: '' } as any);
    ok(/statusBanner:true/.test(on) && on.includes(URL_), '[banner] the endpoint rides a tier that carries the feature');

    // TEXT, never markup. The content is remote and shows to every signed-in user, so innerHTML here would
    // be an injection vector owned by whoever controls that endpoint. This repo already bans innerHTML in
    // injected code; the banner must not be the exception.
    // HTML IS supported — a support message wants links and emphasis, and David's own prior code sanitized
    // rather than refusing markup. What is NOT supported is handing markup to innerHTML: the message is
    // parsed in an inert document and copied across tag by tag, so script cannot execute because nothing
    // script-bearing is ever copied. Structural, not a rule someone has to remember.
    ok(/function bannerHtml/.test(on) && /DOMParser/.test(on), '[banner] markup is parsed inertly, then rebuilt');
    ok(/BAN_TAGS=\{A:1/.test(on), '[banner] from an allow-list of tags a message actually needs');
    ok(/https:\\\/\\\/\|mailto:/.test(on) || on.includes('https:\\/\\/|mailto:'),
      '[banner] with link hrefs held to the same scheme rule menu entries use');
    // ASSIGNMENT, not the word: the bundle legitimately mentions innerHTML in a trailing comment explaining
    // why a copy button uses textContent. A test matching the word failed on the comment, which is a test
    // measuring the wrong thing rather than a finding.
    ok(!/\.innerHTML\s*=/.test(on), '[banner] and nothing in the self bundle assigns innerHTML');

    // https only: this request carries a live ns_t.
    const plain = buildSelfBundle(selfFeaturePolicyKeys(), { STATUS_BANNER_WEBHOOK: 'http://insecure.example.com/h' } as any);
    ok(!plain.includes('insecure.example.com'), '[banner] a non-https endpoint is refused, not shipped');

    // Inert when unset — no request, nothing drawn, and no endpoint in the bytes.
    const off = buildSelfBundle(selfFeaturePolicyKeys(), { PORTAL_HANDOFF_URL: '' } as any);
    ok(!/"bw":/.test(off), '[banner] unset ⇒ no endpoint in the bundle');
    // And absent for a tier that does not carry the feature, even when configured.
    const notMine = buildSelfBundle(selfFeaturePolicyKeys().filter((k) => k !== 'portal.statusBanner'),
      { STATUS_BANNER_WEBHOOK: URL_ } as any);
    ok(!notMine.includes(URL_), '[banner] and absent from a tier that is not granted it');

    // One request per page: the element check cannot cover the in-flight window, so a re-entrant observer
    // pass would multiply a network call on every portal page.
    ok(/__svxBannerAsked/.test(on), '[banner] asked at most once per page load');
    // A plain-text reply is the simplest endpoint someone can write; refusing it would make the easy case
    // the unsupported one.
    // banner_message is named explicitly: a real endpoint returns that key, and a version of this test
    // that only listed the obvious names passed while a working webhook rendered nothing.
    ok(/j\.message\|\|j\.banner_message\|\|j\.text\|\|j\.banner/.test(on),
      '[banner] accepts JSON (message / banner_message / text / banner) or bare text');
    // Mounted in the portal's own header band when there is one — at the top of <body> it pushed the page
    // down and read as browser chrome.
    // Anchored BEFORE the navigation: appending to #header landed it below the page-title bar, because that
    // element wraps more than the top row. Ordered fallbacks, most specific first.
    ok(/getElementById\('header'\)/.test(on), '[banner] anchored to the portal header');
    // OVERLAID, not inserted. Normal flow was tried first and adds height, so every page shifts down by the
    // banner — worse than the arithmetic it avoided, and the reason the portal's own banner is positioned.
    ok(/position:absolute/.test(on) && /head\.style\.position='relative'/.test(on),
      '[banner] overlays the header instead of adding height to the page');
    // Bounded by the logo and user menu, because the slot IS the gap between them — full width lets a
    // narrow window run the text under both.
    // Positioned BELOW the logo, not centred in the header: the header box IS the logo/nav row, so
    // centring in it puts the text level with them. Two attempts got this wrong before the screenshots.
    // TWO bounds at once. Each attempt that used only one landed wrong: left-only ran the text under the
    // logo, top-only put it level with the menus. The safe strip is right-of-logo AND below-nav-row.
    ok(/header-logo/.test(on) && /header-user/.test(on), '[banner] bounded on both axes');
    // TWO placements chosen by measurement. Measured on the real portal: at ~1135px+ there is a 30px strip
    // between the user menu and the navigation; at ~687px the user menu wraps to its own row and the strip
    // is ZERO. Overlay-always therefore has nowhere to go when narrow, and flow-always shifts the page when
    // there was room. Neither is right on its own, which is why three fixed attempts all collided.
    ok(/strip<need\+2/.test(on), '[banner] overlays only when the message actually fits the strip');
    // The decision must not depend on the element it decides about. Using d.offsetHeight fed back into
    // itself — the flowed element is a different size from the overlaid one — so a resize stuttered between
    // modes and settled wherever the drag stopped. A constant plus hysteresis makes the choice stable.
    ok(/var need=20;/.test(on), '[banner] decided from a constant, not the element\'s own height');
    ok(/flowed\?strip<30:strip<need\+2/.test(on),
      '[banner] with separate enter and leave thresholds, so a boundary width settles instead of oscillating');
    // SYMMETRIC insets. Left-from-the-logo and right-from-the-page-edge centres the text in a lopsided box,
    // which reads as off-centre because it IS. Mirroring the inset centres it on the page, keeps it clear of
    // the logo, and makes a narrowing window wrap the message rather than shift or collide with it.
    ok(/d\.style\.left=left\+'px';d\.style\.right=left\+'px'/.test(on),
      '[banner] centred by mirroring the logo inset on both sides');
    // Lifted into the menu row's unused lower edge: the strip is ~30px and two lines need ~34, so anchoring
    // at the strip's top clipped the buttons. Borrowing 8px of slack fits both cases.
    ok(/Math\.max\(0,top-8\)/.test(on), '[banner] lifted 8px so a two-line message clears the buttons');
    ok(/btns\.parentNode\.insertBefore\(d,btns\)/.test(on), '[banner] and falls into the flow when it does not');
    // No clear:both in the flowed style — this header is float-based, and clearing pushed the banner past
    // every float, inflating the header. The flowed path goes INSIDE the navigation block instead, where
    // it stacks above the buttons without touching the floats.
    ok(!/clear:both/.test(on), '[banner] without clearing floats, which inflated the header');
    // Smaller text on the flowed path only. It is reached exactly at the widths where the button row is
    // already clipped, so shrinking the message is cheaper than any of the alternatives — and it uses the
    // full width, because at that vertical position the logo is a row above and reserving space beside it
    // would waste the room that keeps the text on one line.
    ok(/font-size:12\.5px/.test(on), '[banner] shrinks a step when it has to take its own row');
    // Pulled up into whitespace that already exists, so wrapping to a second line grows into unused space
    // instead of pushing the button row further down.
    ok(/margin-top:-12px/.test(on), '[banner] and grows upward into existing whitespace rather than downward');
    // No clamp on this path: at these widths wrapping beats truncating.
    ok(!/margin-top:-12px[^']*-webkit-line-clamp/.test(on), '[banner] with wrapping allowed rather than clipped');
    ok(/if\(!flowed\)\{flowed=true/.test(on) && /if\(flowed\)\{flowed=false/.test(on),
      '[banner] switching both ways, so a resize past the threshold recovers');
    ok(/window\.addEventListener\('resize',place\)/.test(on),
      '[banner] re-measured on resize, because the strip appears and disappears with the wrap');
    // The `font:` SHORTHAND with `inherit` as the family is invalid and the browser drops the whole
    // declaration — the banner rendered 400-weight at 16px and looked close enough to pass a glance.
    // Separate properties, always.
    ok(/font-weight:700;font-size:14px/.test(on), '[banner] weight and size set as separate properties');
    ok(!/font:\s*\d+\s+\d+px\/[\d.]+\s+inherit/.test(on), '[banner] and never via a font shorthand ending in inherit');
    // No header at all ⇒ a normal-flow bar at the top. Shifting a page we do not recognise beats overlaying
    // something unknown, so the fallback deliberately does NOT try to position.
    ok(/b\.insertBefore\(d,b\.firstChild\)/.test(on), '[banner] with a top-of-page fallback for a portal shaped differently');
    // NOT clamped. A clamp truncates at two lines, which would fire before the shrink loop could act, and
    // truncating a status notice mid-sentence is the one outcome it must not have. It shrinks instead.
    ok(!/-webkit-line-clamp/.test(on), '[banner] not clamped, so a third line is not silently cut off');
    ok(/for\(var fs=14;fs>10&&d\.offsetHeight>room;fs--\)/.test(on),
      '[banner] shrinking to fit the available room instead, down to a floor');
    ok(/d\.style\.fontSize='14px';/.test(on),
      '[banner] resetting the size each pass, so widening the window recovers rather than ratcheting down');
    // <br> is in the allow-list, so a message can force its own break.
    ok(/BR:1/.test(on), '[banner] and a message may force a line break with <br>');
  }

  // ── the primary records what it already worked out about the hand-off ───────────────────────────────
  // It has always walked the page's scripts to avoid double-loading; it just threw the answer away. The
  // console reads it back over the bridge, which is why "chain loading is unverifiable" was never true.
  {
    const withHandoff = primaryJs({ PORTAL_HANDOFF_URL: 'https://vendor.example.com/router.js' });
    ok(/window\.__kitCfg\.ho=HO/.test(withHandoff), '[observed] the primary publishes its hand-off facts');
    ok(/HO\.pre=true/.test(withHandoff), '[observed] recording that the script was already on the page');
    ok(/HO\.add=true/.test(withHandoff), '[observed] and, separately, that this kit is what added it');
    // Recorded in all three config states — a block that only publishes when configured would leave the
    // console unable to distinguish "declared none" from "no answer yet".
    ok(/window\.__kitCfg\.ho=HO/.test(primaryJs({ PORTAL_HANDOFF_URL: '' })), '[observed] published when declared as none');
    ok(/window\.__kitCfg\.ho=HO/.test(primaryJs({})), '[observed] and when not configured at all');
    for (const [name, js] of [['configured', withHandoff], ['none', primaryJs({ PORTAL_HANDOFF_URL: '' })], ['absent', primaryJs({})]] as const) {
      let okc = true; try { new Script(js); } catch { okc = false; }
      ok(okc, `[observed] the primary still compiles (${name})`);
    }
  }

  // ── the console's entry point must survive a portal with no Management menu ──────────────────────────
  // mgmtUl() finds that menu by its toggle's LABEL, so it misses on a portal that renames it, one that does
  // not have it, and any scope the portal hides it from. Before the fallback that left the console with no
  // way in at all: bundle served, routes answering, nothing to click. Our portal has the menu, which is why
  // it never showed up — the shape of bug a single-deployment test cannot find.
  {
    const b = buildSpkBundle(['kit.status'], { PORTAL_HANDOFF_URL: '' } as any);
    ok(/mgmtUl\(\),fallback=false/.test(b), '[entry] the console anchors on Management first');
    ok(/if\(!ul\)\{ul=acctUl\(\);fallback=!!ul\}/.test(b),
      '[entry] and falls back to the account menu when there is none');
    // The fallback must key on something NAME-independent, or it inherits the failure it exists to cover.
    ok(b.includes('hasSignOut') || /function acctUl/.test(b),
      '[entry] using the finder that keys on sign-out + profile rather than on a menu name');
    ok(/fallback\?'Operator console\./.test(b), '[entry] and says why it is there when it lands in the account menu');
  }

  // ── a secondary can be gated to named ACCOUNTS, like a feature ───────────────────────────────────────
  // resolveGate has always accepted {levels, users}; parseManifest insisted on a string, so a secondary
  // could be gated to a level but never to named accounts while a feature could. An accident of the parse,
  // not a decision — and the asymmetry mattered as soon as a niche per-customer script needed one.
  {
    const withUsers = JSON.stringify([
      { name: 'pub', from: 'r2:pub', auth: 'public' },
      { name: 'named', from: 'r2:named', auth: { users: ['boss@acme.example'] } },
      { name: 'mixed', from: 'r2:mixed', auth: { levels: ['reseller'], users: ['boss@acme.example'] } },
    ]);
    // ASSETS present: r2: entries require the binding, and this test is about the GATE, not the binding.
    const secEnv = { PORTAL_MODE: '1', PORTAL_SECONDARIES: withUsers, PORTAL_HANDOFF_URL: '', ASSETS: makeAssets() };
    ok(kitConfigError(secEnv as any) === null, '[secgate] a secondary may be gated to named accounts');
    const entries = parseManifest({ PORTAL_SECONDARIES: withUsers } as any);
    const named = entries.find((e) => e.name === 'named')!;
    ok(kitGateAllows(named.auth, { id: 'boss@acme.example', scope: 'Basic User', domain: 'acme.example' } as any, []),
      '[secgate] and the named account passes regardless of scope');
    ok(!kitGateAllows(named.auth, { id: 'other@acme.example', scope: 'Reseller', domain: 'acme.example' } as any, []),
      '[secgate] while an unnamed reseller does not');
    // Still loud on nonsense, and still requires a value.
    ok(kitConfigError({ ...secEnv, PORTAL_SECONDARIES: JSON.stringify([{ name: 'x', from: 'r2:x', auth: { levels: ['nope'] } }]) } as any) !== null,
      '[secgate] an unknown level inside the object is still a config error');
    ok(kitConfigError({ ...secEnv, PORTAL_SECONDARIES: JSON.stringify([{ name: 'x', from: 'r2:x' }]) } as any) !== null,
      '[secgate] and auth is still required');

    // THE LEAK THIS WOULD HAVE OPENED. The primary is public and unauthenticated; it used to carry each
    // entry's auth VALUE, which was merely needless for a level and would publish an account list now.
    // The client's only question is "token or not", so it gets one boolean.
    const pj = primaryJs({ PORTAL_SECONDARIES: withUsers, PORTAL_HANDOFF_URL: '' } as any);
    ok(!pj.includes('boss@acme.example'), '[secgate] the public primary carries no account from a gate');
    // Precisely: no `auth` FIELD at all. (A bare /reseller/ search matches the `_isReseller` helper the nag
    // uses — a false positive that would have made this assertion look meaningful while testing nothing.)
    ok(!/"auth"/.test(pj), '[secgate] nor an auth field of any kind');
    ok(!/"levels"/.test(pj) && !/"users"/.test(pj), '[secgate] nor the shape of a gate');
    ok(/"pub":true/.test(pj) && /"pub":false/.test(pj), '[secgate] only whether each entry needs a token');
    let compiles = true; try { new Script(pj); } catch { compiles = false; }
    ok(compiles, '[secgate] and the primary still compiles');
  }

  // ── the two operator URLs that had no loud validation (Fable review, 2026-08-09) ─────────────────────
  // Both end up in an href or receive a live credential, and both failed SILENTLY: wrapBundle drops a
  // non-https banner endpoint, so the feature read as configured and drew nothing; the release-notes URL
  // was not checked at all, and escaping does not neutralise a javascript: value in an href position.
  {
    const err = (env: Record<string, unknown>) => kitConfigError({ PORTAL_MODE: '1', ...env } as any);
    ok(/STATUS_BANNER_WEBHOOK must be an https URL/.test(err({ STATUS_BANNER_WEBHOOK: 'http://x.example/h' }) || ''),
      '[cfg] a non-https banner endpoint is a loud config error, not a silently inert feature');
    ok(err({ STATUS_BANNER_WEBHOOK: 'https://x.example/h' }) === null, '[cfg] https is accepted');
    ok(err({ STATUS_BANNER_WEBHOOK: '' }) === null, '[cfg] and empty stays the off switch');

    ok(/PORTAL_RELEASE_NOTES_URL must be an https URL/.test(err({ PORTAL_RELEASE_NOTES_URL: 'javascript:alert(1)' }) || ''),
      '[cfg] a javascript: release-notes URL is refused — it would land in an href');
    ok(/PORTAL_RELEASE_NOTES_URL must be an https URL/.test(err({ PORTAL_RELEASE_NOTES_URL: 'notaurl' }) || ''),
      '[cfg] as is a typo, rather than shipping a broken link');
    ok(err({ PORTAL_RELEASE_NOTES_URL: '' }) === null,
      '[cfg] but "" is the deliberate never-link state and must stay valid');
    ok(err({ PORTAL_RELEASE_NOTES_URL: 'https://example.com/releases#v{version}' }) === null,
      '[cfg] and a real value with the {version} placeholder passes');
  }

  // The banner feature card must not contradict the code. It described the SUPERSEDED text-only renderer
  // while the Config row and the shipped bannerHtml allow-list simple HTML — two answers on one console,
  // and the wrong one overstated a safety property.
  {
    const card = FEATURE_REGISTRY.find((f) => f.key === 'portal.statusBanner');
    const detail = (card?.detail ?? []).join(' ');
    ok(!/Text, not markup/.test(detail), '[banner] the feature card no longer claims the reply is rendered as text');
    ok(/allow-list/i.test(detail) && /unwrapped/i.test(detail),
      '[banner] and describes the allow-list rebuild the code actually performs');
  }

  // ── the portal's own domain-record controls (portal.domainCreate/Edit/Delete) ────────────────────────
  // The only flags in this bundle that REMOVE something, and the only ones with no route of ours behind
  // them — so the tests that matter here are about not removing the wrong thing.
  {
    const all = buildKitBundle(featurePolicyKeys(), {} as any);
    ok(/domainCreate:true/.test(all) && /domainEdit:true/.test(all) && /domainDelete:true/.test(all),
      '[domain] all three flags ride the admin bundle when allowed');

    const noEdit = buildKitBundle(featurePolicyKeys().filter((k) => k !== 'portal.domainEdit'), {} as any);
    ok(/domainEdit:false/.test(noEdit) && /domainCreate:true/.test(noEdit) && /domainDelete:true/.test(noEdit),
      '[domain] the three are independent — denying edit leaves create and delete alone');

    // Exercise the SHIPPED href decoder rather than a copy of it: pull the emitted line out of the
    // bundle and run that. A test-local mirror of this regex would keep passing after the real one
    // drifted, which is the failure mode this suite has been bitten by before.
    const line = all.split('\n').find((l) => l.startsWith('function domVerb(href)'));
    ok(!!line, '[domain] the href decoder is emitted as one recognisable line');
    const domVerb = runInNewContext(`${line}; domVerb`, {}) as (h: string) => [string, string] | null;
    ok(JSON.stringify(domVerb('/portal/domains/edit/demo.12345.service')) === '["domainEdit","demo.12345.service"]',
      '[domain] an edit href decodes to the edit flag and the TARGET domain');
    ok(JSON.stringify(domVerb('/portal/domains/delete/demo.12345.service')) === '["domainDelete","demo.12345.service"]',
      '[domain] a delete href decodes to the delete flag');
    // The gear in the same cell opens a navigation menu and grants nothing. Hiding it would break
    // getting INTO a domain while doing nothing about editing one.
    ok(domVerb('/portal/domains/manage/demo.12345.service/Some+Label') === null,
      '[domain] the Manage link is not a verb — it must never be mistaken for one');
    ok(domVerb('/portal/users/edit/100@demo.12345.service') === null,
      '[domain] and an edit link for something that is not a domain is ignored');

    // Selector shape: scoped to the action cell AND the href, because bare .edit/.delete are generic
    // enough to exist elsewhere in a portal we do not control.
    ok(all.includes('td.action-buttons a.edit[href*="/portal/domains/edit/"]')
      && all.includes('td.action-buttons a.delete[href*="/portal/domains/delete/"]'),
      '[domain] row controls are matched on the action cell and the href, not on class alone');
    ok(!/\.manage/.test(all.split('function domList()')[1].split('function domBar()')[0]),
      '[domain] and nothing in the list pass targets the Manage control');
    ok(all.includes('ButtonAddDomainWriteDomain'), '[domain] Add Domain is matched by its literal id');

    // ⚠️ The controls are TWO SHAPES, and the second one has no href. The row controls are anchors; the
    // context bar's Edit Domain is a button carrying data-modal-path, opened by a different handler. A
    // guard written for hrefs alone matches the rows and silently skips the bar — which is what this
    // asserted set of selectors exists to prevent recurring.
    ok(all.includes('[data-modal-path*="/portal/domains/edit/"]'),
      '[domain] the context bar\'s button is matched on data-modal-path, since it carries no href');
    ok(/function domHref\(el\)\{return \(el&&\(el\.getAttribute\('href'\)\|\|el\.getAttribute\('data-modal-path'\)\)\)\|\|''\}/.test(all),
      '[domain] and one reader covers both shapes, so the removal and the click guard cannot diverge');
    const sel = (all.match(/var DOM_SEL='([^']+)'/) ?? [])[1] ?? '';
    ok(/data-modal-path\*="\/portal\/domains\/edit\//.test(sel) && /data-modal-path\*="\/portal\/domains\/delete\//.test(sel)
      && /a\[href\*="\/portal\/domains\/edit\//.test(sel) && /a\[href\*="\/portal\/domains\/delete\//.test(sel),
      '[domain] the shared selector list covers both shapes for both verbs');
    ok(/t\.closest\(DOM_SEL\)/.test(all), '[domain] and the click guard uses that shared list rather than its own');

    // Patching NSDomainSettings.clickedSettingsButton would put us inside portal behaviour we do not
    // understand, on every click that uses it, for a guardrail that cannot enforce anything anyway.
    ok(!/NSDomainSettings\s*[.=]/.test(all.replace(/\/\/[^\n]*/g, '')),
      '[domain] no portal function is monkey-patched — the guard declines the click instead');

    // The click guard is the line that does not depend on a selector. Capture phase, so it runs before
    // the portal's inline onclick and before the delegated modal handler.
    const clicks = all.split('function domClicks()')[1]?.split('var F=[')[0] ?? '';
    ok(/addEventListener\('click',guard,true\)/.test(clicks), '[domain] the click guard listens in the CAPTURE phase');
    // A middle click or "open in new tab" never fires `click`, and the anchor's href is the real form.
    ok(/addEventListener\('auxclick',guard,true\)/.test(clicks), '[domain] and on auxclick, where a middle click can still be refused');
    ok(/e\.preventDefault\(\);e\.stopPropagation\(\);e\.stopImmediatePropagation\(\)/.test(clicks),
      '[domain] a denied click is stopped before it reaches the control, same-node listeners included');
    // ⚠️ Assert the CONDITION, not just the refusal: `if(!flag||mayDomain(flag,d))return` inverted would
    // refuse every allowed click and permit every denied one, while every string assertion above still
    // passed. The guard's early-return is the whole decision.
    ok(/if\(!flag\|\|mayDomain\(flag,d\)\)return;/.test(clicks),
      '[domain] and it returns EARLY for an allowed verb — the refusal is the exception, not the default');

    // The shared observer stops after 8s; the list sorts and paginates long after that, and a filter or a
    // soft navigation can replace the TABLE, orphaning anything keyed to a tbody found at install time.
    const watch = all.split('function domWatch()')[1]?.split('var F=[')[0] ?? '';
    ok(/observe\(document\.documentElement,\{childList:true,subtree:true\}\)/.test(watch),
      '[domain] the persistent observer watches the document, which cannot be replaced under it');
    ok(/if\(!domAny\(\)\|\|domWatch\._on\)return/.test(watch),
      '[domain] and installs only for a reader who is actually denied something');
    ok(/requestAnimationFrame/.test(watch), '[domain] rAF-throttled, like run()\'s own observer');

    // ⚠️ Nothing above proves the feature is REACHED. Delete the three dispatcher entries and every
    // string assertion here still passes, because the functions are still emitted — they just never run.
    const fArray = all.split('var F=[')[1]?.split('];')[0] ?? '';
    for (const fn of ['domList', 'domBar', 'domClicks', 'domWatch']) {
      ok(new RegExp(`m:${fn}\\b`).test(fArray), `[domain] ${fn} is wired into the page dispatcher`);
    }
    ok(/\{p:\/\^\\\/portal\\\/domains\\\/\?\(\$\|index\)\/,m:domList\}/.test(fArray),
      '[domain] domList is scoped to the domains list, not every portal page');
  }


  // ══ RENAMING A STOCK ENTRY ═══════════════════════════════════════════════════════════════════════
  // Behavioural, against the REAL emitted code, because every claim here is about what the DOM ends up
  // looking like and a source grep can see none of it. The stub carries real text nodes and a real deep
  // clone, since labelText's badge-stripping is what decides whether a rename matches at all.
  {
    const b = buildSelfBundle(['me.menuConfig', 'portal.self'], {} as any);
    const src = b.slice(b.indexOf('function labelText('), b.indexOf('function aaDownloads('));
    if (!src || src.length > 9000) throw new Error('could not slice the menu appliers — the guard is broken, not the code');
    const api = runInNewContext(`${src}; ({menuRename:menuRename, menuHide:menuHide, menuReset:menuReset, menuLabels:menuLabels})`,
      { location: { pathname: '/portal/home' } }) as {
        menuRename: (ul: unknown, plan: unknown) => void;
        menuHide: (ul: unknown, plan: unknown) => void;
        menuReset: (ul: unknown) => void;
        menuLabels: (li: unknown) => string[];
      };

    type N = Record<string, unknown>;
    const BADGE = /(^|\s)(badge|label|count|counter)(\s|$)|badge|count/i;
    const txt = (v: string): N => ({ nodeType: 3, nodeValue: v });
    const kidText = (kids: N[]): string =>
      kids.map((k) => (k.nodeType === 3 ? String(k.nodeValue ?? '') : kidText((k.childNodes as N[]) ?? []))).join('');
    const el = (tag: string, cls: string, kids: N[], attrs: Record<string, string> = {}): N => {
      const a: Record<string, string> = { ...attrs };
      const node: N = {
        nodeType: 1, tagName: tag.toUpperCase(), className: cls, childNodes: kids, style: { display: '' },
        setAttribute: (k: string, v: string) => { a[k] = String(v); },
        getAttribute: (k: string) => (k in a ? a[k]! : null),
        hasAttribute: (k: string) => k in a,
        removeAttribute: (k: string) => { delete a[k]; },
        matches: (sel: string) => (tag === 'sup' && sel.includes('sup')) || (!!cls && BADGE.test(cls)),
        querySelector: (sel: string) => (sel === 'a' ? deepFind(node, 'A') : null),
        querySelectorAll: (_sel: string) => deepBadges(node),
        cloneNode: () => clone(node),
      };
      Object.defineProperty(node, 'textContent', { get: () => kidText(node.childNodes as N[]) });
      Object.defineProperty(node, 'title', { get: () => a.title ?? '', set: (v: string) => { a.title = v; } });
      return node;
    };
    const deepFind = (n: N, tag: string): N | null => {
      for (const k of ((n.childNodes as N[]) ?? [])) {
        if (k.nodeType !== 1) continue;
        if (k.tagName === tag) return k;
        const d = deepFind(k, tag); if (d) return d;
      }
      return null;
    };
    const deepBadges = (n: N): N[] => {
      const out: N[] = [];
      for (const k of ((n.childNodes as N[]) ?? [])) {
        if (k.nodeType !== 1) continue;
        if ((k.matches as (s: string) => boolean)('.badge')) out.push(k); else out.push(...deepBadges(k));
      }
      return out;
    };
    const clone = (n: N): N => {
      if (n.nodeType === 3) return txt(String(n.nodeValue ?? ''));
      const c = el(String(n.tagName ?? 'DIV').toLowerCase(), String(n.className ?? ''),
        ((n.childNodes as N[]) ?? []).map(clone));
      // The badge strip walks parentNode.removeChild, so the clone's children must know their parent.
      for (const k of (c.childNodes as N[])) k.parentNode = { removeChild: (x: N) => {
        const kids = c.childNodes as N[]; const i = kids.indexOf(x); if (i >= 0) kids.splice(i, 1);
      } };
      return c;
    };
    /** A menu row: <li><a>[icon]label[badge]</a></li>, or an anchorless <li>label</li>. */
    const row = (label: string, opts: { anchor?: boolean; icon?: boolean; badge?: string; cls?: string; title?: string } = {}): N => {
      const inner: N[] = [];
      if (opts.icon) inner.push(el('i', 'fa fa-chart', []));
      inner.push(txt(label));
      if (opts.badge) inner.push(el('span', 'badge', [txt(opts.badge)]));
      return opts.anchor === false
        ? el('li', opts.cls ?? '', [txt(label)])
        : el('li', opts.cls ?? '', [el('a', '', inner, opts.title ? { title: opts.title } : {})]);
    };
    const anchorOf = (li: N) => (li.querySelector as (s: string) => N | null)('a')!;
    const shown = (li: N) => kidText((anchorOf(li) ? (anchorOf(li)!.childNodes as N[]) : (li.childNodes as N[])));

    // ── the write preserves what textContent would have destroyed ─────────────────────────────────────
    {
      const li = row('SNAPAnalytics', { icon: true, badge: '3' });
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: 'SNAPAnalytics', to: 'Analytics Dashboard' }] });
      const a = anchorOf(li)!;
      ok(shown(li).includes('Analytics Dashboard'), `[rename] the label is replaced (${shown(li)})`);
      ok((a.childNodes as N[]).some((k) => k.nodeType === 1 && k.className === 'fa fa-chart'),
        '[rename] the icon element survives — textContent would have deleted it');
      ok((a.childNodes as N[]).some((k) => k.nodeType === 1 && k.className === 'badge'),
        '[rename] and so does the live counter, which is the reason this writes a text node');
    }

    // ── the anchorless vendor row, which the naive "first text node of the <a>" rule would no-op ──────
    {
      const li = row('Add-on Report', { anchor: false, cls: 'admin-menu-list-item' });
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: 'Add-on Report', to: 'Usage' }] });
      ok(String((li.childNodes as N[])[0]!.nodeValue) === 'Usage',
        `[rename] a row with no <a> is renamed by its own text (${kidText(li.childNodes as N[])})`);
      ok((li.getAttribute as (k: string) => string | null)('data-svxr') === 'Add-on Report',
        '[rename] and records its original');
    }

    // ── an icon-only row: nothing to rename, and NO marker claiming otherwise ─────────────────────────
    {
      const li = el('li', '', [el('a', '', [el('i', 'fa fa-cog', [])])]);
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: '', to: 'X' }, { from: 'anything', to: 'X' }] });
      ok((li.getAttribute as (k: string) => string | null)('data-svxr') === null,
        '[rename] a row with no label to change is left unmarked — a marker would make the console claim a rename nobody can see');
    }

    // ── ⚠️ THE INVARIANT: a renamed row answers to its ORIGINAL name, and ONLY that ───────────────────
    {
      const analytics = row('SNAPAnalytics');
      const reports = row('Reports');
      const ul = { children: [analytics, reports] };
      api.menuRename(ul, { rename: [{ from: 'SNAPAnalytics', to: 'Reports' }] });
      ok(api.menuLabels(analytics).join('|') === 'SNAPAnalytics',
        `[rename] the renamed row still reports its stock name (${api.menuLabels(analytics).join('|')})`);
      // The failure this prevents: menuHide tests EVERY label a row reports and keeps scanning rows, so a
      // hide aimed at the stock "Reports" would have taken the renamed row with it.
      api.menuHide(ul, { hide: ['Reports'], add: [] });
      ok((reports.style as { display: string }).display === 'none',
        '[rename] a hide naming a stock entry hides that entry');
      ok((analytics.style as { display: string }).display === '',
        '[rename] and NOT the unrelated row we happened to rename to the same name');
      // ...while a hide naming the ORIGINAL still works, which is what makes the two operations independent.
      api.menuHide(ul, { hide: ['SNAPAnalytics'], add: [] });
      ok((analytics.style as { display: string }).display === 'none',
        '[rename] a hide keyed on the original still reaches a renamed row');
    }

    // ── ⚠️ A LABEL SPLIT ACROSS TEXT NODES ────────────────────────────────────────────────────────────
    // labelText collapses a subtree, so "Call " + "History" MATCHES as "Call History" -- but the marker
    // stored only the first node's value and blankOtherText then destroyed the rest, so the row went on
    // reporting a truncated "Call". Every later consumer read that: a hide keyed on the real label
    // stopped matching, and a split "Log Out" would have taken acctUl's own detection with it.
    {
      const li = el('li', '', [el('a', '', [txt('Call '), txt('History')])]);
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: 'Call History', to: 'Reports' }] });
      ok(shown(li) === 'Reports', `[split] a label split across nodes is renamed (${JSON.stringify(shown(li))})`);
      ok(api.menuLabels(li).join('|') === 'Call History',
        `[split] and still reports its FULL original, not the first fragment (${api.menuLabels(li).join('|')})`);
      api.menuHide(ul, { hide: ['Call History'], add: [] });
      ok((li.style as { display: string }).display === 'none',
        '[split] so a hide keyed on the real original still reaches it');
    }

    // ── {page} is filled in the TOOLTIP too, not only the label ───────────────────────────────────────
    // The server passes {page} through untouched because the applier is the only thing that knows it,
    // and menuApply fills it for an added entry's title. This wrote r.title raw, so a rename tooltip
    // reading "Support for {page}" reached every reader as the literal token -- having validated and
    // previewed green, because the preview never renders a tooltip.
    {
      const li = row('Support', { title: 'old' });
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: 'Support', to: 'Help on {page}', title: 'You are on {page}' }] });
      ok(!/\{page\}/.test(shown(li)), `[page] the label has no literal token (${shown(li)})`);
      const t = (anchorOf(li)!.getAttribute as (k: string) => string | null)('title') ?? '';
      ok(!/\{page\}/.test(t) && /You are on /.test(t),
        `[page] and neither does the tooltip (${JSON.stringify(t)})`);
    }

    // ── an anchorless row carrying a title: the guard has to agree with the write ──────────────────────
    // curTitle is '' forever with no <a> to read, and the title write needs one -- so a wanted title made
    // the idempotency test permanently false for a write that could not happen anyway, and every pass
    // rewrote the identical text node. Not a loop here (every observer is childList-only), which is
    // exactly why it would have gone unnoticed until one of them gained characterData.
    {
      const li = row('Counts', { anchor: false });
      const ul = { children: [li] };
      const plan = { rename: [{ from: 'Counts', to: 'Totals', title: 'tip' }] };
      api.menuRename(ul, plan);
      const first = li.getAttribute('data-svxr');
      let writes = 0;
      const node = (li.childNodes as N[])[0]!;
      Object.defineProperty(node, 'nodeValue', {
        get() { return 'Totals'; }, set() { writes++; }, configurable: true,
      });
      api.menuRename(ul, plan);
      api.menuRename(ul, plan);
      ok(writes === 0, `[idem] a settled anchorless row is not rewritten on every pass (${writes} writes)`);
      ok(li.getAttribute('data-svxr') === first, '[idem] and keeps the original it recorded');
    }

    // ── no chained renames, whatever the DOM order ────────────────────────────────────────────────────
    {
      const a1 = row('A'), b1 = row('B');
      const ul = { children: [a1, b1] };
      api.menuRename(ul, { rename: [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }] });
      ok(shown(a1) === 'B', `[rename] A became B and stopped there (${shown(a1)})`);
      ok(shown(b1) === 'C', `[rename] and the real B became C (${shown(b1)})`);
    }

    // ── duplicate `from` inside ONE rung: first wins, matching the cross-rung merge ────────────────────
    // resolveMenus only merges when the app tier produced two or more rungs, so this pair arrives intact.
    // Without the guard the LAST would win here while the FIRST wins in the resolver, and the console —
    // which draws the plan — would describe a menu the portal does not have.
    {
      const li = row('Messages');
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: 'Messages', to: 'Inbox' }, { from: 'messages', to: 'Mail' }] });
      ok(shown(li) === 'Inbox', `[rename] the first spelling wins inside a rung too (${shown(li)})`);
    }

    // ── our own rows are never renamed ────────────────────────────────────────────────────────────────
    {
      const ours = row('Support', { cls: '_svxadd' });
      const ul = { children: [ours] };
      api.menuRename(ul, { rename: [{ from: 'Support', to: 'Help' }] });
      ok(shown(ours) === 'Support', '[rename] an entry this kit added is not renamed — change it where it was written');
    }

    // ── idempotency, and the reason it is compare-before-write ────────────────────────────────────────
    {
      const li = row('Voicemail');
      const ul = { children: [li] };
      const plan = { rename: [{ from: 'Voicemail', to: 'Messages' }] };
      api.menuRename(ul, plan);
      const node = (anchorOf(li)!.childNodes as N[]).find((k) => k.nodeType === 3)!;
      let writes = 0;
      const real = node.nodeValue;
      Object.defineProperty(node, 'nodeValue', {
        get: () => real, set: () => { writes++; },
      });
      api.menuRename(ul, plan);
      api.menuRename(ul, plan);
      ok(writes === 0,
        `[rename] a settled row is not written again — an unconditional write inside a mutation pass retriggers itself (${writes} writes)`);
    }

    // ── {page}, which only the client can fill ────────────────────────────────────────────────────────
    {
      const li = row('Help');
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: 'Help', to: 'Help for {page}' }] });
      ok(shown(li) === 'Help for /portal/home', `[rename] {page} is filled by the applier (${shown(li)})`);
    }

    // ── the tooltip's three states, which is where a truthy test would collapse two of them ───────────
    {
      const keep = row('A', { title: 'original' });
      const set = row('B', { title: 'original' });
      const clear = row('C', { title: 'original' });
      const ul = { children: [keep, set, clear] };
      api.menuRename(ul, { rename: [
        { from: 'A', to: 'A2' },
        { from: 'B', to: 'B2', title: 'new tip' },
        { from: 'C', to: 'C2', title: '' },
      ] });
      ok((anchorOf(keep)!.getAttribute as (k: string) => string | null)('title') === 'original',
        '[rename] an absent title leaves the portal tooltip alone');
      ok((anchorOf(set)!.getAttribute as (k: string) => string | null)('title') === 'new tip',
        '[rename] a string sets it');
      ok((anchorOf(clear)!.getAttribute as (k: string) => string | null)('title') === null,
        '[rename] and "" removes it — the state a truthy test would read as "leave alone"');
    }

    // ── the marker holds the row's IDENTITY, which is what every consumer of it needs ─────────────────
    // It used to hold the raw value of the first text node, and this block asserted that byte for byte.
    // That was asserting the implementation, not a requirement: the only reader of the restore value is
    // menuReset, which nothing calls yet — while the marker's OTHER job, being the name menuLabels
    // reports, has three live consumers. Where the two disagree, identity wins.
    {
      const li = row('  Voicemail  ');
      const ul = { children: [li] };
      api.menuRename(ul, { rename: [{ from: 'Voicemail', to: 'Messages' }] });
      ok(shown(li) === 'Messages', '[rename] renamed');
      api.menuReset(ul);
      ok(shown(li).trim() === 'Voicemail',
        `[rename] and reset puts the original label back (${JSON.stringify(shown(li))})`);
      ok((li.getAttribute as (k: string) => string | null)('data-svxr') === null,
        '[rename] with the marker cleared, so a second reset is not a second restore');
    }
  }

  // ── ⚠️ THE STRIP REMOVES COMMENTS AND NOTHING ELSE, PROVEN BY A REAL PARSER ───────────────────────
  // These bundles are the bytes in a customer's browser, and stripComments is a hand-rolled scanner over
  // them. "It parses" is not enough — a scanner can eat a line and still leave valid JavaScript that
  // does something else. So the check is EQUIVALENCE against esbuild, a real JavaScript parser already
  // in the tree: strip with ours, strip with theirs, normalise both the same way, demand they match.
  // Anything our scanner removes that is not a comment shows up here as a difference.
  //
  // It also pins the one bet the scanner takes. It does not model regex literals, so a literal whose
  // body holds an UNESCAPED // or /* — a character class like /[/*]/ — would be misread. There is none
  // today; the day someone writes one, this fails instead of production.
  {
    const senv = { NS_SERVER: 'api.example.com', NS_PORTAL_ISS: 'manage.example.com', PORTAL_MODE: '1',
      PORTAL_HANDOFF_URL: '', PORTAL_SUPERADMINS: 'boss@example.com', CACHE_SCOPE: 'portal' } as never;
    const sall = ['kit.status', 'me.menuConfig', 'me.appAccess', 'portal.self', 'portal.versionLine'];
    const bundles: Record<string, string> = {
      'kit.js': buildKitBundle(sall, senv),
      'self.js': buildSelfBundle(sall, senv),
      'spk.js': buildSpkBundle(sall, senv),
    };
    // The same normaliser on both sides, so only the CONTENT of the two strips is compared.
    const norm = async (js: string): Promise<string> =>
      (await esbuild.transform(js, { loader: 'js', legalComments: 'none', minifyWhitespace: true })).code;

    for (const [name, shipped] of Object.entries(bundles)) {
      ok(shipped.length > 1000, `[strip] ${name} is a real bundle (${shipped.length}B)`);
      // 1. No comment of any kind survives. The old strip left block and trailing comments in — 5% of
      //    the admin bundle, 20% of the console one — while claiming to remove them.
      ok(!shipped.includes('/*'), `[strip] ${name} carries no block comment`);
      // 2. THE EQUIVALENCE: our output and a real parser's differ nowhere. Ours has already been
      //    stripped, so if we removed anything that was not a comment, esbuild's pass over the ORIGINAL
      //    keeps it and the two disagree.
      const oursNorm = await norm(shipped);
      const theirsNorm = await norm((await esbuild.transform(shipped, { loader: 'js', legalComments: 'none' })).code);
      ok(oursNorm === theirsNorm, `[strip] ${name}: our strip and a real parser agree exactly`);
      // 3. And it compiles — subsumed by the above, but it names a scanner bug fastest.
      let compiles = true;
      try { new Script(shipped); } catch { compiles = false; }
      ok(compiles, `[strip] ${name} compiles`);
    }

    // 4. THE SCANNER ITSELF, on the shapes that have bitten or could. In each, one character decides
    //    whether the tail of the line is a comment or code.
    const cases: [string, string, string][] = [
      ['a path regex ends in an escaped slash then its own delimiter — the bug that shipped',
        'var r={p:/^\\//,m:f}; // gone', 'var r={p:/^\\//,m:f};'],
      ['a url in a string is not a comment',
        "var u='https://x.example/a'; // gone", "var u='https://x.example/a';"],
      ['a block comment mid-expression',
        'var a = /* gone */ 1;', 'var a =  1;'],
      ["an apostrophe inside a double-quoted string does not open one",
        'var s="it\'s"; // gone', 'var s="it\'s";'],
      ['a comment marker inside a string survives',
        "var s='/* not a comment */'; // gone", "var s='/* not a comment */';"],
      ['an escaped quote does not end the string',
        "var s='a\\'b'; // gone", "var s='a\\'b';"],
    ];
    for (const [what, input, want] of cases) {
      const got = stripComments(input).trim();
      ok(got === want, `[scan] ${what} | got: ${got} | want: ${want}`);
    }
  }

  // ── the modal iframe must allow confirm(): a sandbox without allow-modals answers false silently ─
{
  const js = buildSpkBundle(['kit.status', 'onebill.view'], env as any);
  ok(js.includes("f.sandbox='allow-scripts allow-popups allow-modals allow-downloads'"), '[box] the modal sandbox allows modals (OneBill confirm(), call-flow print) and downloads (call-flow PNG)');
  ok(!js.includes('allow-same-origin'), '[box] and still never allow-same-origin');
}

console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
