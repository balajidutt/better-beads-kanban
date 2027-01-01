import * as assert from 'assert';
import { RelatedIssueLike, nextUnlinkIndex, summarizeRelationship } from '../../webview/structureSummary';

const issues = (status: string | undefined, counts: Array<number | undefined>): RelatedIssueLike[] =>
    counts.map((direct_blockers, n) => ({ id: `fx-${status}-${n}`, title: `Issue ${n}`, status, direct_blockers }));
const closed = (n: number) => issues('closed', Array(n).fill(undefined));

suite('Structure section summaries', () => {
    test('33 blockers with 3 open: totals, blockers and groups', () => {
        const summary = summarizeRelationship([...issues('open', [2, 0, undefined]), ...closed(30)], false);
        assert.strictEqual(summary.totals, '33 related issues · 3 not closed · 30 closed');
        assert.strictEqual(summary.breakdown, 'Open 3');
        assert.strictEqual(summary.blockers, '1 issue has blockers · 1 blocker count unknown');
        assert.deepStrictEqual(summary.groups.map(g => g.heading), ['Not closed (3)', 'Closed (30)']);
        assert.deepStrictEqual(summary.groups[0].rows.map(r => r.blockersLabel),
            ['Direct blockers: 2', 'Direct blockers: 0', 'Direct blockers: Unknown']);
    });

    test('24 children across every status', () => {
        const summary = summarizeRelationship([
            ...issues('open', [2, 0, undefined, 0, 1, 0, 0]), ...issues('in_progress', [1, 0, undefined, 0]),
            ...issues('blocked', [0, 2, undefined]), ...issues('deferred', [0, 0]), ...closed(8)
        ], false);
        assert.strictEqual(summary.totals, '24 related issues · 16 not closed · 8 closed');
        assert.strictEqual(summary.breakdown, 'Open 7 · In progress 4 · Blocked 3 · Deferred 2');
        assert.strictEqual(summary.blockers, '4 issues have blockers · 3 blocker counts unknown');
    });

    test('closed rows carry no blocker count and are left out of the blocker summary', () => {
        const summary = summarizeRelationship(closed(2), false);
        assert.strictEqual(summary.blockers, '');
        assert.deepStrictEqual(summary.groups.map(g => g.key), ['closed']);
        assert.ok(summary.groups[0].rows.every(row => row.blockersLabel === null));
    });

    test('missing and unrecognized statuses form their own group', () => {
        const summary = summarizeRelationship([...issues(undefined, [undefined]), ...issues('reviewing', [undefined]), ...issues('toString', [undefined])], false);
        assert.strictEqual(summary.totals, '3 related issues · 0 not closed · 0 closed · 3 unknown status');
        assert.deepStrictEqual(summary.groups.map(g => g.heading), ['Unknown status (3)']);
        assert.deepStrictEqual(summary.groups[0].rows.map(r => r.statusLabel),
            ['Unknown status', 'Unknown status: reviewing', 'Unknown status: toString']);
    });

    test('an empty list is distinct from one that did not load', () => {
        assert.strictEqual(summarizeRelationship([], false).totals, 'None');
        assert.strictEqual(summarizeRelationship([], false).incomplete, '');
        assert.strictEqual(summarizeRelationship([], true).totals, 'Not loaded');
        assert.notStrictEqual(summarizeRelationship([], true).incomplete, '');
    });

    test('a partial list reports what loaded, not a total', () => {
        const summary = summarizeRelationship(issues('open', [0]), true);
        assert.strictEqual(summary.totals, '1 loaded issue · 1 not closed · 0 closed');
        assert.match(summary.incomplete, /more links than it returned/);
    });

    test('IDs and titles pass through whole', () => {
        const id = 'custom.delivery.2026-phase-a.child.01';
        const title = 'x'.repeat(300);
        const [row] = summarizeRelationship([{ id, title, status: 'open' }], false).groups[0].rows;
        assert.strictEqual(row.id, id);
        assert.strictEqual(row.title, title);
    });

    test('focus after an unlink stays in place, falls back to the last button, then to none', () => {
        assert.strictEqual(nextUnlinkIndex(0, 2), 0);
        assert.strictEqual(nextUnlinkIndex(2, 2), 1);
        assert.strictEqual(nextUnlinkIndex(0, 0), -1);
        assert.strictEqual(nextUnlinkIndex(-1, 3), 0);
    });
});
