# Architecture

How `ns-portal-kit` fits together, and the non-obvious things that will bite you.

This repo is the **host layer**. The portable core — the flow model, resolver, Mermaid/HTML renderers,
themes, `ns_t` validation, and the NetSapiens API clients — lives in
[`@dszp/netsapiens-lib`](https://github.com/dszp/netsapiens-lib), so the same code runs here, in a
CLI, or in a browser. Its client surface is **split by capability**: a read-only `NsClient` (holding one, you
*cannot* write) plus a small, **separate** `NsWriteClient` (device provisioning for activation) — so reads
stay read-only by construction. Ringotel reads and writes go through
[`@dszp/ringotel-lib`](https://github.com/dszp/ringotel-lib), which models the same read/write split.

| File | Role |
|---|---|
| `worker.ts` | Cloudflare Worker entry: delegated auth, the route table + sensitivity map, per-tier bundle serving, `CacheApiVerdictCache`. Worker-only APIs. |
| `kit.ts` | The **Worker-served injection**: the neutral public **primary** bootstrap, the per-tier gated **bundles** (admin `/kit/portal.js` + self-service `/kit/self.js`), the `PORTAL_SECONDARIES` manifest, and `/kit/asset` secondaries. |
| `features.ts` | **Feature gating**: the LEVELS scope vocabulary, the `FEATURE_REGISTRY` (defaults), and `resolveFeaturePolicies(env)` from `PORTAL_FEATURES` / `PORTAL_SUPERADMINS`. |
| `viewerApp.ts` | the viewer SPA the Worker serves (`viewerHtml`). |
| `brand.ts` | deploy-time branding → a theme layered onto the neutral registry. |
| `ringotel.ts` | the optional Ringotel integration (org/user status **reads**), behind one gate. |
| `eligibility.ts` | Ringotel **activation eligibility** (HARD / SOFT / precondition tiers) + `RINGOTEL_*` config resolution. |
| `ringotelActivation.ts` | activate / deactivate / reset **orchestration** (provision the NS device, copy SIP creds to the app user), incl. duplicate-extension self-heal. |
| `nsDevices.ts` | optional desk-phone model + registration enrichment (on the diagrams). |
| `setup.ts` | the unconfigured-deployment checklist: which settings are unset, and the fix for each. Presence only, never values. |
| `pageShell.ts` | the shared HTML shell + `esc()` used by the setup / exposure / portal-info pages. |
| `portalInfo.ts` | the terse 404 a portal-backend-mode deployment returns at `/`. Deliberately static — no config, no branding. |
| `cli.ts` | dev CLI over snapshot files (Node-only). |
| `*.selftest.ts` | offline suites; stub `caches` + `fetch`. |

## Auth

**Delegated only, and structurally so.** This Worker stores no NetSapiens credential for user traffic —
not by configuration but because there is no code left that reads one. The standalone viewer that did
hold one moved to its own project in 0.3.0, and with it went the Cloudflare Access gate and the
stored-credential exposure gate that existed to protect it. There is no setting that brings any of that
back. Every request runs
`verify → toPrincipal → can(feature)`. A valid `ns_t` **always** yields a policy-gated principal (there is
no "delegated but unpoliced" path). `portal.access` is the entry gate; a reseller unlocks cross-domain
reads, everyone else is domain-locked to their own. Two systems sit on top — **feature gating** and the
**self-service tier** (below, after `ns_t` validation).

### `ns_t` validation, and why it looks paranoid

`ns_t` is HS256, signed with a secret only the NetSapiens core holds — there is no public JWKS. So the
signature **cannot** be checked locally, and the live `GET /jwt` call *is* the signature authority (it
also catches logout). Consequences:

- **Don't call `/jwt` per request.** `verify()` gates on a cheap local check first (structure, `exp`,
  `aud`, `iss`), then serves a **cached** verdict keyed by a hash of the token, TTL capped by the
  token's own `exp`. A bad, expired, or wrong-issuer token never reaches the server.
- **Only a literal 200 means valid.** 401/403 ⇒ invalid; 3xx/5xx/timeout ⇒ error → fail closed and
  uncached.
- **Revocation gap.** Logout is server-side with no evict event, so a cached "valid" can survive up to
  the TTL. Sensitive/write routes pass `forceFresh`. Every route is classified with `CallSensitivity`,
  and the `satisfies` on the route table makes an unclassified route a **compile error** — that's the
  point: you can't add a route and forget.
- **`NS_PORTAL_ISS` is required and has no default.** A default issuer would accept tokens minted by a
  portal you don't control. Unset ⇒ fails closed with an actionable message, not a mystifying 401.

The verdict cache uses the **Cache API** (per-colo). Cloudflare Anycast keeps a user on a stable colo,
so the hit rate is high and the worst case is one `/jwt` per colo per token per TTL. KV/DO would only
earn their overhead for cross-colo sharing.

### Feature gating

Portal-mode features are gated by a small policy engine, not hardcoded scope checks. `features.ts` holds a
**LEVELS** vocabulary (an `office_manager ⊃ site_manager ⊃ … basic_user` scope ladder, plus orthogonal
call-center levels) and a `FEATURE_REGISTRY` whose defaults reproduce the built-in per-scope matrix.
`resolveFeaturePolicies(env)` folds in operator overrides from `PORTAL_FEATURES` (a per-feature gate: a
level, a union of levels, `levels + users`, raw rules, or `off` as a kill-switch) and `PORTAL_SUPERADMINS`
(an account-based tier unioned into every gate). A bad key/level is a **loud 500**, never a silent allow.
The *same* key gates the server-side data route and the cosmetic `_AF` self-hide flag in the bundle — the
flag can never grant more than the route.

### The self-service tier

Orthogonal to the admin ladder: a user acting on **their own** account. `portal.self` (default `all`) is a
second entry gate — a valid `ns_t` that fails `portal.access` is admitted as a **self principal**, *fenced*
to `/me/*` + `/kit/self.js` (portal-mode only; a self principal 403s on every admin route). Every `/me/*`
route derives identity from the NetSapiens **`~` self-wildcard** (`GET /domains/~/users/~`), resolved
server-side from the bearer — so a caller can only ever read or write their **own** account (client-supplied
ext/domain are ignored; IDOR-proof by construction). `me.appStatus` (own home app-status) is exposed;
`me.devices` + `me.resetPassword` ship gated `off`.

**Two independent surfaces ride one self route.** `/me/app-access` carries both the **sign-in details**
(`me.appAccess`) and the resolved **menu plan** (`me.menuConfig`), because both need the same organization
read; each is gated on its own key, so either may run without the other and neither permitted is a `403`.
A menus-only caller receives no sign-in fields at all — the surfaces are separated in the response, not
merely unused by the client.

**One decision, two viewers.** The sign-in decision (which mode, which username, which password source)
is computed by a single projection shared by the self route and the admin profile view, and rendered from
a single client-side model shared by all three surfaces. The operator therefore sees exactly what the user
sees: the wording cannot drift, because there is only one copy of it. Advisory outcomes structurally carry
no username or app domain, so a client keying "show credentials" off their presence cannot show them to
someone who should not sign in.

**Menu config is resolved server-side, per user.** The client is never handed the fleet's configuration —
only the outcome for its own caller. Targeting is one rule (a default plus specific overrides, most
specific winning: domain → app state → `*`), which expresses "everywhere", "everywhere except these" and
"only these" without separate include/exclude syntax. Added entries are static and may interpolate the
caller's **own** fields; a variable may not appear in a URL's host, so a value can never choose the
destination. Hiding is cosmetic and fail-open — an entry that cannot be found is skipped, never an error.

**A handoff entry is the one menu item that carries a credential, and it is drawn as a form.** An `add`
entry marked `"handoff": "ns_t"` renders as `<form method="POST" target="_blank">` with a single hidden
`ns_t` field; the injected bundle fills the field from the page's own storage inside the submit handler
and clears it on the next tick, so the token is never in the DOM at rest and never in a URL. The server
emits such an entry only when the url's origin is also listed in `PORTAL_HANDOFF_ORIGINS` — two settings,
so a menu edit cannot re-aim the token — and only to a caller who presented a token, since the menu plan
is fetched with it. Verifying the token and its issuer is the receiver's job, not this kit's.

## Worker-served injection

Portal-backend mode serves its own client JS, **per tier**, instead of shipping a static file (`kit.ts`):

- **Primary** (`/<PRIMARY_BASENAME>.js`) — a neutral, public bootstrap. Host-neutral (derives its API base
  from its own `currentScript.src`), carries **nothing sensitive** (labels ride the gated bundle, not here),
  safe to cache-in-front. It reads the `ns_t`, then fetches whichever gated bundles the caller is entitled to.
- **Bundles** — `buildKitBundle` (admin) and `buildSelfBundle` (self) wrap a shared `KIT_COMMON` + a
  per-tier body. `allowedKeys` is `can()`-filtered by the caller *before* the bundle is built, so a bundle is
  a **pure function of (allowed keys, env)** — no per-user field can enter a shared tier's bytes. Served
  `private` + `Vary: Origin, Authorization`, cached **inside the Worker** per tier (key = host + tier hash +
  VERSION). The version in that key is what makes a **release** replace every tier at once. ⚠ A deploy that
  does *not* bump the version — a config-only change such as editing `PORTAL_MENUS` — leaves the key
  identical, so the previous bundle is served until the entry's `max-age=60` expires, plus up to
  `max-age=120` more in the browser. Self-healing, no purge; just don't read a stale menu right after a
  config deploy as the config having failed to land.
  - **The bodies are emitted comment-free**, stripped once per isolate rather than per build (a build is
    every cache miss). `kit.selftest.ts` proves that strip against a real JavaScript parser on every
    bundle, so a scanner bug fails a test rather than shipping corrupted JS to every reader.
- **Secondaries** (`PORTAL_SECONDARIES`) — a manifest of extra scripts: `url:` (external, loaded
  client-side) or `r2:` (a file in a private R2 bucket bound as `ASSETS`, which the Worker serves + gates at
  `/kit/asset/<name>.js`). The gate reuses the same LEVELS vocabulary.

**Don't front a gated bundle with edge caching** — a cache hit would skip the Worker and its gate. The tier
cache lives *inside* the Worker; the neutral primary is the only injection artifact safe to cache-in-front.

## The integration-gate convention

Every optional integration lives in its own module behind **one predicate** — for Ringotel,
`ringotelEnabled(env)` (is a key configured?). When false: no network calls, no enrichment, its routes
404, and the Worker is behaviorally identical to the NetSapiens-only baseline. That's a **tested
invariant**, not a convention. Copy this shape for new integrations.

## Ringotel writes — activation & password reset

The Worker's writes all flow through one orchestration (`ringotelActivation.ts`), across two surfaces: the
**admin** profile-page controls (`/rapp/activate`, `/rapp/resetPassword`) and the **self-service**
reset (`/me/resetPassword`, the self tier). It runs **activate / deactivate / reset** over two portable
clients: `@dszp/netsapiens-lib`'s `NsWriteClient` (provision the NS softphone device
`<ext><suffix>`, read its generated SIP password) and `@dszp/ringotel-lib`'s write client (create/attach/
deactivate the app user, reset password). `eligibility.ts` decides *who* may be activated — **HARD**
(system/structural, never overridable) → **SOFT** (name/ext/no-device heuristics, reseller-overridable) → an
**email precondition**. Every write is gated three ways: the feature policy
(`ringotel.activate`/`ringotel.resetPassword`, or the self-tier `me.resetPassword`), a forced fresh `/jwt`
re-validation (`needsFreshAuth('write')` closes the revocation gap), and the **`RINGOTEL_WRITE_DOMAINS`
rail** — empty ⇒ all writes refused (fail-closed), `*` ⇒ every in-scope domain. A write also **self-heals a
duplicate extension** (keeps the real provisioned record, best-effort deletes the rest) so a stale app record
can't hijack a login.

Two adjacent write surfaces share that orchestration. **Activation rotates the SIP password of a device it
did not create** (`RINGOTEL_ROTATE_SIP_ON_ACTIVATE`, default on): reusing the stored one would leave any
other endpoint still holding it able to register as the same address-of-record, and the two would trade the
registration back and forth. Rotation is an in-place `PUT` — deleting and recreating the device would
discard its emergency caller id, provisioning link and transport settings — and it is best-effort, so a
release lacking that endpoint still activates. **Directory pre-population** (`ringotelPrepop.ts`,
`ringotel.prepop`) creates *inactive* directory entries for users who have none, planning and applying as
separate steps so a domain-wide change can be previewed. Its placeholders carry no `username`/`authname`,
because a record owning the `<ext><suffix>` SIP identity is precisely what collides when an extension is
later reassigned.

**The reconcile is one rule behind four doors.** `planExtensionReconcile` grades a single extension — the
NetSapiens user, or its absence, against every app record carrying that extension — and is the only place a
create / update / remove decision is made. `planDirectoryReconcile` folds it over a domain behind abort
guards, so a listing that came back unusable produces no plan rather than a plan full of deletions, and
`applyDirectoryReconcile` performs it. `reconcileDomainDirectory` is the single entry point and holds a
per-domain lock, so the four doors can never act on one domain at once: the `subscriber` event tier
(immediate), the hourly cron (`runDirectoryReconcile`, the catch-up for events that never fired and users
that predate switch-on), `/rapp/prepop/preview` and `/rapp/prepop/apply` (which re-plan server-side — the
caller names a *domain*, never an individual change), and the refresh control on the Domains and Users
pages, which kicks a reconcile after the response on a freshly re-validated token. `RINGOTEL_PREPOP_AUTO`
says which domains run on their own, always intersected with the write rail, and the cron and event doors
read NetSapiens through the stored service identity because neither has a caller to act as. Two evidence
rules bound the blast radius: a removal inferred from a user's *absence* is re-read against NetSapiens for
that one extension immediately before it happens (`ReconcileWriter.confirmGone`), so a short or filtered
listing cannot become a deletion; and a record that was ever active is never touched here — offboarding
owns those.

## OneBill account reconciliation

The [OneBill](https://www.onebillsoftware.com/) integration lines up billing accounts against
NetSapiens domains and, for a rulebook-mapped subset of a domain's inventory, compares what an account
is billed for against what NetSapiens actually holds. It follows the integration-gate convention above:
`onebillEnabled(env)` requires all four `ONEBILL_*` credentials, and every route, cache entry and menu
item is conditioned on it.

| File | Role |
|---|---|
| `onebill.ts` | config, the two OneBill clients, and `buildLinkReport` — the pure join of OneBill accounts against NetSapiens domains that both the links page and the account panel read. |
| `onebillPage.ts` | the links page and the account panel, drawn twice (server TypeScript + an ES5 client string) and mirror-tested against each other, the same convention as `kit.ts`'s bundles. |
| `onebillCatalog.ts` | the OneBill product catalogue as a cached plan-name → code index, for rulebook entries keyed by `planCode`/`productCode`. |
| `onebillBaseline.ts` | the baseline store (migration `0002`): which billing-vs-inventory items and groups an operator has accepted, with append-only history. |
| `onebillScope.ts` | the account graph over the link report, account resolution by domain or account number, item→account attribution, and the scoped inventory an account's panel is compared against. |
| `onebillAssignment.ts` | the manual item→account assignment store (migrations `0003`, `0005`) — statement builders only, composed with `onebillBaseline.ts`'s into one batch by `onebillAccount.ts`. |
| `onebillAccount.ts` | assembles one account's report: resolves its scope, reads and caches each domain it touches plus the account's own subscriptions, merges baselines and assignments, and applies a baseline or assignment write. |

**Six routes, three of them writes.** All six require a delegated principal, then `onebill.view`, then
`requireFleetRead` — the report names every domain in the fleet, so a principal locked to one domain is
refused even with the feature. The three writes add `onebill.write` and a forced fresh `/jwt`
re-validation: they call `requireFreshAuth` **unconditionally**, not behind `needsFreshAuth`, so a
server-side logout cannot leave a cached verdict good enough to change a billing link.

| Route | Method | What |
|---|---|---|
| `/kit/onebill` | GET | the links page itself (an iframe document) |
| `/kit/onebill/links` | GET | the link report the page renders |
| `/kit/onebill/account` | GET | one account's scoped report — inventory, comparison, items |
| `/kit/onebill/apply` | POST | set, edit or clear an account's links (**write**) |
| `/kit/onebill/baseline` | POST | accept or clear items, a whole group, or a shortfall (**write**) |
| `/kit/onebill/assign` | POST | assign an item to an account, or hand it back (**write**) |

The page runs in a sandboxed iframe and reaches those routes through four `spkBridge` message pairs —
`onebill`/`onebill-result`, `account:load`/`account:report`, `baseline:accept`/`baseline:saved`,
`assign:set`/`assign:saved` — rather than one pair with an `op` discriminator. A link report, an account
report and a single comparison row are three documents with three shapes, and a reply rendered into the
wrong surface empties the page rather than failing. Every reply can carry `unavailable`, which renders as
a failed load or a failed write and **never** as an empty table: "OneBill has no links to show" is a
confident answer to a question that was never asked.

**A write never trusts what the page names.** `decidedBy` is taken from the caller's own `ns_t`, never from
the payload — a page-supplied name is exactly the field an audit trail must not accept. An account number
in a body is resolved through the *caller's own* link report and refused if the resulting scope touches a
domain they cannot see, before a single per-domain read. And a write re-reads the account it is about to
touch, so a link the cheap quick view never noticed cannot be deleted by a "make this account match" write.

**A fax line is a DID with a dial rule.** NetSapiens has no fax endpoint, so `NS_FAX_SERVER_HOSTS` supplies
the destination hosts that make a number `dids.fax` instead of `dids.total`; unset, nothing is a fax line
and every count is what it was. Matching is on the dial rule's destination host alone — never on the
description, which an operator can edit.

**The unit of reconciliation is the account, not the domain.** An account can hold a whole domain,
several sites of one domain, or sites across several domains; `onebillScope.ts` derives that graph from
the same link report already cached for the links table, so the panel and the table can never disagree
about who holds what. Every item on a domain is attributed to exactly one account or to a visible
Unassigned list — first a manual assignment (`onebillAssignment.ts`, keyed by domain, the item's BARE
key and the account, because the assignment is a fact about the item), then the item's site link,
then the domain's whole-domain link, else Unassigned.

**The three E911 kinds are the exception, because each is a fact about a place.** Users at several sites
of a split domain can reference one, and each of their accounts can legitimately buy an E911 line for it,
so one is placed on the SET of accounts holding its referencing sites — each once — plus the whole-domain
holder when a referencing site is unheld or the users have no site. `isSharedKind` in `onebillScope.ts`
is the single test for which kinds those are, read by the scoping, by `applyAssignment` and by the page's
controls. `attributeDomainInventory` in `@dszp/netsapiens-lib` 0.6.0 carries every such site in
`ItemAttribution.sites`, and the old `unattributed:shared-across` reason is gone, because a multi-site
item is placed rather than unplaceable. A manual assignment on one JOINS that set — migration `0005`
widens the primary key to include the account — and is removed per account; every other kind keeps the
one-account rule, which the ROUTE now enforces rather than the schema. `AccountReport.coBilled` runs the
same rulebook over each co-holder's own subscriptions with an EMPTY inventory — their bill is a thing
this report may read, their inventory slice is not — so the page can say whether an account sharing an
item bills for it too.

**Which of the three is billable is not the one the page led with.** `@dszp/netsapiens-lib` 0.9.0 reads
`/domains/{d}/addresses/endpoints` beside the addresses and counts `e911Endpoints`: an Emergency Endpoint
is the callback number the E911 carrier routes on and charges per, while an address is a location
responders are sent to and several of them can sit under one endpoint. `e911Legacy` counts the distinct
emergency caller IDs on a domain that predates endpoints, where there is no API object for them at all,
so one retail E911 rule counting both dimensions pays for either model. `e911Addresses` is still counted
and still assignable — it is information, not the bill.

Because one account's scope can span domains, an
item inside its scoped comparison is re-keyed `<domain>/<bare key>` (`scopedKey`/`splitScopedKey` in
`onebillScope.ts`); an `Assignment` stays keyed by the bare key plus its own `domain` column, since it
names one domain's item, never the account-scoped view built over it.

**Two cache kinds, because neither half belongs to the pair.** `onebillAccount.ts` caches a `domain`
entry — one domain's inventory read and site attribution, shareable across every account that touches
it — separately from a `subs` entry — one account's subscriptions, not tied to any domain. Keying either
by "account + domain" would re-read a shared domain once per account holding it, and re-read an
account's subscriptions once per domain it holds. Baselines and assignments are read fresh on every load
and merged in after the cache, so an operator's own accept or assign is visible on the page they land on.

## NetSapiens event subscriptions — the inbound half

`nsEvents.ts` receives NetSapiens change events and `worker.ts`'s `scheduled()` keeps the subscriptions
themselves correct. Two properties carry the design.

**The payload is a trigger, not truth.** The receiver extracts only *which user changed*, then re-reads
that user from the API and syncs from the response. A pushed value is never consumed. That keeps the
three-state identity contract intact (a field absent from a payload cannot be mistaken for a field that was
cleared), makes a replayed delivery a no-op, and — not incidentally — means the event payload's field
spellings are not a correctness dependency. They differ from the record we read: the event is v1
`snake_case` (`email_address`, `firstname`, `subscriber_group`) while the v2 user record is hyphenated.

**The receiver is unauthenticated by nature, so it is gated by configuration alone.** The feature-policy
helpers cannot help here — with no principal, the read-side gate *returns* rather than throws, i.e. it fails
open. Instead: a per-domain path token derived as `HMAC-SHA256(secret, domain)`, so one leaked callback URL
exposes one tenant; a strict domain grammar applied *before* the value reaches any API path (NetSapiens
treats `~` as a self-reference wildcard, and percent-encoding is no defence since `encodeURIComponent`
leaves `~` untouched); an explicit domain allowlist that can never exceed `RINGOTEL_WRITE_DOMAINS`; and an
always-on in-isolate rate limiter ahead of verification. Anything unverifiable is dropped, never applied.

The sync writer is deliberately narrow, and everything it may do is named by a setting. Always: **update
identity** on an existing app record. With `NS_EVENTS_OFFBOARD` on: **deactivate** the record of a
user NetSapiens has deleted or reset — or, in `delete` mode, **delete** the records of a deleted user or of a
reset one with no name, and only deactivate a reset one already named for the next hire — on a re-read of
that user rather than on the payload.
With `RINGOTEL_PREPOP_AUTO` armed for the domain: create, rename and remove **placeholders**, through the
same `reconcileDomainDirectory` the cron uses, and only ever records that were never active. What it never
does is **activate** a user or de-duplicate records — because an SSO integration running beside this Worker
is a concurrent writer with no shared lock, and two writers both re-resolving and deleting duplicates can
delete the record the other just activated. Provisioning a person stays a deliberate act, never a side
effect of a field edit. Device self-heal (`NS_EVENTS_DEVICE_REPAIR`) writes on the NetSapiens side rather
than the app's, and only for a user NetSapiens reports as `account-status: standard`: an account mid-setup
or stripped by a reset has no settled device layout to re-assert.

Reconciliation is a pure planner over the API's own listing — there is no local registry, so a failed read
**aborts the run** rather than degrading into "nothing exists" and mass-creating. Subscriptions whose URL
is not ours are reported and never modified: other integrations legitimately subscribe to the same domains.

## Branding is deploy config

`@dszp/netsapiens-lib` ships vendor-neutral themes only — a brand baked into a shared library would
ship one deployment's colors to everyone. `brand.ts` layers a theme from `BRAND_ACCENT` / `BRAND_NAME`
at request time and **returns a new object** rather than mutating the imported registry: module scope
is shared across requests in a Worker, so mutating it would leak one request's branding into every
other. The accent is validated as hex before it reaches CSS.

## NetSapiens routing model (what the resolver decodes)

- **DID** (`phonenumbers[]`): `dial-rule-application` → `to-user[-residential]`, `to-callqueue`,
  `to-voicemail`, `to-connection*`.
- Every "extension" is a **user record**; some are virtual: a queue, an auto attendant, a time-of-day
  router, a shared mailbox.
- **User routing** = answer rules per time-frame, by `ordinal-priority`: `forward-always` |
  `simultaneous-ring`/`<OwnDevices>` then `forward-no-answer` | `forward-on-busy` |
  `forward-when-unregistered`.
- **Queue "Stay in queue" is a state, not an absence.** A `forward-no-answer` block that is
  `{enabled:'no', parameters:[]}` means the caller re-queues and agents ring again — they are NOT
  dropped to voicemail. The resolver draws that explicitly rather than rendering nothing.
- **Auto-attendant menus are not in a backup.** The authoritative menu lives in the AA's own dialplan
  (`<domain>_<ext>`): `Prompt_<id>.Default` is no-key/timeout, `.*` the catch-all, `.<digit>` a
  keypress. The `/autoattendants/{prompt}` detail omits the no-key/star routing.
- **A NetSapiens domain is opaque.** It may be bare (`acme`) or carry a territory suffix
  (`acme.12345.service`), and both coexist in one scope — domains keep their original name when they
  move, so the suffix says where a domain was created, not who holds it. Never infer scope from it.

## Deployment notes

**Minimal bindings.** Caching is the Workers Cache API (no KV/D1/DO), so a default fork provisions nothing.
The one optional binding is an **`ASSETS` R2 bucket** — needed *only* to serve `r2:` secondaries
(`PORTAL_SECONDARIES`); deployments without them need no binding at all.

**Don't put a gated response behind cache-in-front.** A cache hit skips the Worker, and therefore the
auth gate. Cache *inside* the Worker (`caches.default`), keyed per tier.

**Verify in real workerd.** The offline suites run under Node's lenient undici and miss Workers
`this`-binding traps: a global like `fetch` called as `this.x(...)` throws "Illegal invocation" in
workerd but passes in Node. Always call such globals as free functions, and hit `/health` plus one real
endpoint on a deploy before trusting it.

**A var in both `wrangler.jsonc` and `.dev.vars` is shadowed by the config value** during
`wrangler dev` — which silently disables an allowlist declared in both. Pick one place.
