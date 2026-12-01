/** Offline tests for the orphan-sweep planner — including the two abort guards, which are the
 *  highest-risk logic in the offboarding feature. pnpm test:offboard */
import { planOrphanSweep, planDomainSweep } from './nsOffboard.js';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { c ? pass++ : fail++; console.log(`${c ? '✓' : '✗ FAIL'} ${m}`); };

const rt = (o: { id: string; ext: string; status?: number; branchid?: string }) => ({
  id: o.id, extension: o.ext, status: o.status ?? 1, branchid: o.branchid ?? 'B1',
});

// ── the abort guards ──────────────────────────────────────────────────────────
{
  const p = planOrphanSweep({ nsExtensions: null, resetExtensions: [], rtUsers: [rt({ id: 'U1', ext: '100' })], branchid: 'B1', max: 200 });
  ok(p.status === 'abort' && p.reason === 'ns-list-unavailable', 'a FAILED NS list aborts — "could not read" must never look like "nobody exists"');
}
{
  const p = planOrphanSweep({ nsExtensions: [], resetExtensions: [], rtUsers: [rt({ id: 'U1', ext: '100' })], branchid: 'B1', max: 200 });
  ok(p.status === 'abort' && p.reason === 'ns-list-empty', 'an EMPTY NS list aborts — otherwise one odd read deactivates an entire domain');
}

// ── the orphan set ────────────────────────────────────────────────────────────
{
  const p = planOrphanSweep({
    nsExtensions: ['100', '101'], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '100' }), rt({ id: 'U2', ext: '999' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 1 && p.orphans[0]!.ext === '999', 'a Ringotel record with no NS user is an orphan');
  ok(p.status === 'ok' && p.scanned === 2, 'scanned counts the branch records considered');
}
{
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '999', status: 0 })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 0, 'an already-INACTIVE record is not an orphan — nothing to free, and re-deactivating is pointless');
}
// ── delete mode: tombstones at a GONE extension become candidates; nothing else changes ──
{
  const p = planOrphanSweep({
    nsExtensions: ['100', '101'], resetExtensions: ['101'],
    rtUsers: [rt({ id: 'U1', ext: '999', status: -1 }), rt({ id: 'U2', ext: '998', status: 1 }), rt({ id: 'U3', ext: '101', status: -1 }), rt({ id: 'U4', ext: '100', status: -1 })],
    branchid: 'B1', max: 200, mode: 'delete',
  });
  const exts = p.status === 'ok' ? p.orphans.map((o) => `${o.ext}:${o.reason}`).join(',') : p.reason;
  ok(exts === '998:ns-gone,999:ns-gone', `delete mode: an INACTIVE record at a GONE extension is a candidate, a reset account's inactive record is not, a known extension never is (got ${exts})`);
}
{
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [{ id: 'U1', extension: '999', status: -1, branchid: 'B1', userid: 'P1' }],
    branchid: 'B1', max: 200, mode: 'delete',
  });
  ok(p.status === 'ok' && p.orphans.length === 0, 'delete mode still never nominates an attached secondary');
}
{
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '999', status: -1 })],
    branchid: 'B1', max: 200, mode: 'deactivate',
  });
  ok(p.status === 'ok' && p.orphans.length === 0, 'deactivate mode (explicit) is unchanged: an inactive record at a gone extension is left alone');
}
{
  const per = planDomainSweep({ nsExtensions: ['100'], resetExtensions: [], rtUsers: [rt({ id: 'U1', ext: '999', status: -1 })], branchids: ['B1'], max: 5, mode: 'delete' });
  ok(per[0]!.plan.status === 'ok' && per[0]!.plan.orphans.length === 1, 'planDomainSweep carries the mode to every connection');
}
{
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [rt({ id: 'U9', ext: '999', branchid: 'OTHER' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 0, 'a record in ANOTHER branch is never this domain’s orphan — the org list spans branches');
}
{
  // Two records at one extension collapse to one deactivation target; deactivateAppOnly handles both.
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '999' }), rt({ id: 'U2', ext: '999' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 1 && p.orphans[0]!.rtUserIds.length === 2, 'records are grouped by extension, carrying every id');
}
{
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '901' }), rt({ id: 'U2', ext: '902' }), rt({ id: 'U3', ext: '903' })],
    branchid: 'B1', max: 2,
  });
  ok(p.status === 'ok' && p.orphans.length === 2 && p.truncated === true, 'the cap bounds a run and reports truncation — never a silent drop');
}
{
  // NS extensions arrive as strings or numbers depending on the record; both must match.
  const p = planOrphanSweep({
    nsExtensions: ['100', ' 101 '], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '101' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 0, 'extension comparison trims whitespace on the NS side');
}
{
  const p = planOrphanSweep({ nsExtensions: ['100'], resetExtensions: [], rtUsers: [{ extension: '999', branchid: 'B1', status: 1 }], branchid: 'B1', max: 200 });
  ok(p.status === 'ok' && p.orphans.length === 0, 'a record with no id is skipped — there is nothing to deactivate');
}

// ── case-insensitive membership (fix-wave F2) ──────────────────────────────────
{
  // NS "100A" and an operator-entered Ringotel "100a" are the same user by a spelling difference, not an
  // orphan. Case-sensitive comparison here was a perpetual deactivate loop: the sweep would plan it as an
  // orphan every hour, deactivateAppOnly would find and deactivate it, and reactivation writes the record
  // straight back.
  const p = planOrphanSweep({
    nsExtensions: ['100A'], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '100a' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 0, 'membership comparison is case-insensitive — a case-variant is known, not orphaned');
}
{
  // A genuine orphan still keeps its ORIGINAL Ringotel casing in the emitted entry — deactivateAppOnly
  // matches via `usersForExt`, which this fix deliberately leaves untouched (case-sensitive).
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '999XYZ' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 1 && p.orphans[0]!.ext === '999XYZ', 'a genuine orphan keeps its original Ringotel casing in the emitted entry, not lowercased');
}

// ── attached secondaries are never swept ──────────────────────────────────────
{
  const p = planOrphanSweep({
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [
      { id: 'S1', extension: '900', branchid: 'B1', status: 2, userid: 'P1' }, // attached secondary, ext absent from NS
      { id: 'U1', extension: '901', branchid: 'B1', status: 1 },               // ordinary orphan
    ],
    branchid: 'B1',
    max: 200,
  });
  ok(p.status === 'ok', 'sweep plans normally alongside a secondary');
  const exts = p.status === 'ok' ? p.orphans.map((o) => o.ext) : [];
  ok(!exts.includes('900'), 'sweep: an attached secondary is NEVER an orphan — its primary owns the seat');
  ok(exts.includes('901'), 'sweep: an ordinary orphan beside a secondary is still swept');
}
{
  // The SAME guard, but with the status predicate unable to save it: `status: 1` (active) is exactly
  // the status an ordinary orphan has, so if `userid != null` were not itself excluded, this record
  // would be planned for deactivation — breaking a live user whose extension exists perfectly well,
  // just not attached to it directly, because its app login is shared with a primary on another
  // connection. The pre-existing `status !== 1` fixture above (status: 2) passes even with the
  // `userid` guard deleted, since that line already excludes it for an unrelated reason — this one
  // does not have that escape hatch.
  const p = planOrphanSweep({
    // the secondary's extension ('900') is absent from NS, same as a real orphan
    nsExtensions: ['100'], resetExtensions: [],
    rtUsers: [{ id: 'S2', extension: '900', branchid: 'B1', status: 1, userid: 'P1' }],
    branchid: 'B1',
    max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 0,
     'sweep: an ACTIVE attached secondary (status: 1) is still never an orphan — the userid guard alone must exclude it');
}

// ── a RESET NetSapiens account is a candidate, exactly like a departed one ─────
// "Reset User" strips the name, email, password and softphone devices and parks the account in setup
// state. The person is gone; only the shell remains. The seat it still holds in the app directory is the
// same waste a deleted user's is, so the planner treats it the same way — and the per-candidate re-read
// in the Worker is what turns a LIST-derived reset into an authorised deactivation.
{
  const p = planOrphanSweep({
    nsExtensions: ['100', '3010'],
    resetExtensions: ['3010'],
    rtUsers: [rt({ id: 'U1', ext: '100' }), rt({ id: 'U2', ext: '3010' })],
    branchid: 'B1', max: 200,
  });
  const o = p.status === 'ok' ? p.orphans : [];
  ok(o.length === 1 && o[0]!.ext === '3010' && o[0]!.rtUserIds[0] === 'U2', 'an extension PRESENT in NS but in reset state is a sweep candidate');
  ok(o[0]?.reason === 'ns-reset', '...tagged ns-reset, not ns-gone — the two candidacies are different evidence and the log must say which');
}
{
  const p = planOrphanSweep({
    nsExtensions: ['100'],
    resetExtensions: [],
    rtUsers: [rt({ id: 'U1', ext: '999' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans[0]?.reason === 'ns-gone', 'an extension ABSENT from NS is still tagged ns-gone');
}
{
  // Case and whitespace are normalised on BOTH lists or the reset set silently misses — the same
  // spelling-difference hazard fix-wave F2 found on the membership test.
  const p = planOrphanSweep({
    nsExtensions: ['100A'],
    resetExtensions: [' 100a '],
    rtUsers: [rt({ id: 'U1', ext: '100A' })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 1 && p.orphans[0]!.ext === '100A', 'the reset set is matched case-insensitively and trimmed, like the membership test beside it');
}
{
  // A reset account whose app record is already inactive is nothing to do — replay-safe, same as a
  // departed one. Without this the sweep would re-plan it every hour forever.
  const p = planOrphanSweep({
    nsExtensions: ['100', '3010'],
    resetExtensions: ['3010'],
    rtUsers: [rt({ id: 'U2', ext: '3010', status: 0 })],
    branchid: 'B1', max: 200,
  });
  ok(p.status === 'ok' && p.orphans.length === 0, 'a reset account whose record is already inactive is not a candidate');
}
{
  // The reset set never widens what the abort guards allow: a failed read is still a refusal, even if
  // some extensions were reported reset by a previous, successful run's state.
  const p = planOrphanSweep({ nsExtensions: null, resetExtensions: ['3010'], rtUsers: [rt({ id: 'U2', ext: '3010' })], branchid: 'B1', max: 200 });
  ok(p.status === 'abort' && p.reason === 'ns-list-unavailable', 'a failed NS list still aborts, reset candidates included');
}
{
  // The domain-wide door carries the reset set to every connection, on the same argument the extension
  // list is carried: a reset account is reset on all of them.
  const plans = planDomainSweep({
    nsExtensions: ['100', '3010', '3011'],
    resetExtensions: ['3010', '3011'],
    rtUsers: [
      { id: 'a', extension: '3010', branchid: 'B1', status: 1 },
      { id: 'b', extension: '3011', branchid: 'B2', status: 1 },
    ],
    branchids: ['B1', 'B2'], max: 200,
  });
  const every = plans.flatMap((p) => (p.plan.status === 'ok' ? p.plan.orphans.map((o) => o.ext) : [])).sort();
  ok(every.join(',') === '3010,3011', 'planDomainSweep carries the reset set to every connection');
}

// ── a VACATED extension (reset AND nameless) is treated like a gone one in delete mode ──
// "Reset User" strips the name; until someone new is named on the extension nothing of a person is left,
// and app users must not keep seeing the old name in the directory. Deactivating (the reset rule) keeps
// the record listed, so in `delete` mode every record there goes, as at a deleted extension.
{
  const rtUsers = [
    rt({ id: 'U1', ext: '3010', status: -1 }), // the departed user's deactivated record
    rt({ id: 'U2', ext: '3011', status: 0 }),  // a never-activated placeholder at a vacated extension
    rt({ id: 'U3', ext: '3012', status: -1 }), // reset but already NAMED for the next hire: left alone
    rt({ id: 'U4', ext: '3013', status: 1 }),  // vacated and still active
  ];
  const input = { nsExtensions: ['100', '3010', '3011', '3012', '3013'], resetExtensions: ['3010', '3011', '3012', '3013'], vacatedExtensions: ['3010', '3011', '3013'], rtUsers, branchid: 'B1', max: 200 };
  const del = planOrphanSweep({ ...input, mode: 'delete' });
  const got = del.status === 'ok' ? del.orphans.map((o) => `${o.ext}:${o.reason}`).join(',') : 'abort';
  ok(got === '3010:ns-vacated,3011:ns-vacated,3013:ns-vacated', `delete mode: every record at a VACATED extension is a candidate, tagged ns-vacated; a named reset's inactive record is not (got ${got})`);
  const deact = planOrphanSweep({ ...input, mode: 'deactivate' });
  const got2 = deact.status === 'ok' ? deact.orphans.map((o) => `${o.ext}:${o.reason}`).join(',') : 'abort';
  ok(got2 === '3013:ns-vacated', `deactivate mode: only the ACTIVE record at a vacated extension is a candidate (got ${got2})`);
  const dom = planDomainSweep({ nsExtensions: input.nsExtensions, resetExtensions: input.resetExtensions, vacatedExtensions: input.vacatedExtensions, rtUsers, branchids: ['B1'], max: 200, mode: 'delete' });
  ok(dom[0]?.plan.status === 'ok' && dom[0].plan.orphans.length === 3, 'planDomainSweep carries the vacated set to each connection');
}
{
  // A vacated extension that is NOT also in the reset set is a contradiction in the inputs; the vacated
  // set never widens candidacy beyond reset, so a mis-built list cannot nominate a live user.
  const p = planOrphanSweep({ nsExtensions: ['3010'], resetExtensions: [], vacatedExtensions: ['3010'], rtUsers: [rt({ id: 'U1', ext: '3010', status: -1 })], branchid: 'B1', max: 200, mode: 'delete' });
  ok(p.status === 'ok' && p.orphans.length === 0, 'a vacated extension outside the reset set is never a candidate');
}

// ── the per-DOMAIN cap is shared across connections ────────────────────────────
{
  const nsExtensions = ['100'];
  const rtUsers = [
    { id: 'a', extension: '901', branchid: 'B1', status: 1 },
    { id: 'b', extension: '902', branchid: 'B1', status: 1 },
    { id: 'c', extension: '903', branchid: 'B2', status: 1 },
  ];

  // Budget of 2 across TWO connections: B1 consumes both, B2 gets none and is reported truncated.
  const plans = planDomainSweep({ nsExtensions, resetExtensions: [], rtUsers, branchids: ['B1', 'B2'], max: 2 });
  const total = plans.reduce((n, p) => n + (p.plan.status === 'ok' ? p.plan.orphans.length : 0), 0);
  ok(total === 2, 'sweep cap: a domain with 2 connections deactivates at most `max` in total, not max PER connection');
  ok(plans.some((p) => p.plan.status === 'ok' && p.plan.truncated), 'sweep cap: exhausting the budget reports truncation');

  // A generous budget sweeps everything on both connections.
  const all = planDomainSweep({ nsExtensions, resetExtensions: [], rtUsers, branchids: ['B1', 'B2'], max: 200 });
  const every = all.flatMap((p) => (p.plan.status === 'ok' ? p.plan.orphans.map((o) => o.ext) : [])).sort();
  ok(every.join(',') === '901,902,903', 'sweep: every connection is swept when the budget allows');

  // An abort on the domain-wide NS read must stop EVERY connection, not just the first.
  const aborted = planDomainSweep({ nsExtensions: null, resetExtensions: [], rtUsers, branchids: ['B1', 'B2'], max: 200 });
  // Assert the REASON, not just that it aborted. Degrading a failed read to `[]` still aborts, via
  // planOrphanSweep's own empty-list guard — so a status-only assertion cannot tell the two apart and
  // would pass with the failed-read propagation removed entirely.
  ok(aborted.every((p) => p.plan.status === 'abort' && p.plan.reason === 'ns-list-unavailable'),
     'sweep: a failed NS read aborts every connection AS a read failure — the list is domain-wide');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
