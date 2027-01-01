import * as assert from 'assert';
import * as sinon from 'sinon';
import type * as vscode from 'vscode';
import { BLOCKER_COUNTS_CACHE_MS, BLOCKER_COUNTS_TIMEOUT_MS, DaemonBeadsAdapter } from '../../daemonBeadsAdapter';

suite('Direct blocker counts on issue details', () => {
    let adapter: DaemonBeadsAdapter;
    let calls: Array<{ args: string[]; timeoutMs?: number }>;
    let logs: string[];
    let blockerStatus: string;
    let blocked: () => unknown;
    let show: () => void;
    let parent: string | undefined;
    let clock: sinon.SinonFakeTimers;

    const blockedCalls = () => calls.filter(call => call.args[0] === 'blocked').length;
    const openCount = async () => (await adapter.getIssueFull('fx-1')).blocked_by?.[0].direct_blockers;

    setup(() => {
        clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        calls = [];
        logs = [];
        blockerStatus = 'open';
        show = () => undefined;
        parent = 'fx-7';
        blocked = () => [{ id: 'fx-2', blocked_by: ['fx-7', 'fx-8'] }];
        adapter = new DaemonBeadsAdapter('/unused', { appendLine: (line: string) => logs.push(line) } as unknown as vscode.OutputChannel);
        (adapter as any).ensureStoreReady = async () => ({});
        (adapter as any).execBd = async (args: string[], timeoutMs?: number) => {
            calls.push({ args, timeoutMs });
            switch (args[0]) {
                case 'show': show(); return [{ id: 'fx-1', status: 'open', dependencies: [{ id: 'fx-2', title: 'Two', status: blockerStatus, dependency_type: 'blocks' }] }];
                case 'list': return [{ id: 'fx-1', status: 'open' }, { id: 'fx-2', status: 'open', parent }];
                case 'blocked': return blocked();
                default: return [];
            }
        };
    });

    teardown(() => { sinon.restore(); clock.restore(); });

    test('details carry the count from one bounded bd blocked call', async () => {
        assert.strictEqual(await openCount(), 2);
        assert.deepStrictEqual(calls.map(call => call.args[0]), ['show', 'blocked']);
        assert.deepStrictEqual(calls[1], { args: ['blocked', '--json'], timeoutMs: BLOCKER_COUNTS_TIMEOUT_MS });
        assert.ok(BLOCKER_COUNTS_TIMEOUT_MS < 30000);
    });

    test('bd blocked is skipped when every related issue is closed', async () => {
        blockerStatus = 'closed';
        assert.strictEqual(await openCount(), undefined);
        assert.strictEqual(blockedCalls(), 0);
    });

    test('a failed or malformed bd blocked leaves the count unknown and still opens the issue', async () => {
        for (const failing of [() => { throw new Error('offline'); }, () => ({})]) {
            blocked = failing;
            clock.tick(BLOCKER_COUNTS_CACHE_MS);
            const card = await adapter.getIssueFull('fx-1');
            assert.strictEqual(card.id, 'fx-1');
            assert.ok(!('direct_blockers' in card.blocked_by![0]));
        }
        assert.strictEqual(logs.filter(line => line.includes('Direct blocker counts are unknown for fx-1')).length, 2);
    });

    test('a parent changed since the board loaded is read again, not taken from the board', async () => {
        parent = undefined;
        await adapter.getBoardMinimal();
        parent = 'fx-7';
        blocked = () => [{ id: 'fx-2', blocked_by: ['fx-7'] }];
        assert.strictEqual(await openCount(), 0);
        assert.deepStrictEqual(calls.slice(-1)[0], { args: ['list', '--json', '--all', '--limit', '0', '--id', 'fx-2'], timeoutMs: BLOCKER_COUNTS_TIMEOUT_MS });
    });

    test('a shared result without parents is read again when an issue needs them', async () => {
        blockerStatus = 'closed';
        (adapter as any).blockerCounts = { settledAt: Date.now(), result: Promise.resolve({ counts: new Map([['fx-2', null]]), parentsRead: false }) };
        await openCount();
        assert.strictEqual(blockedCalls(), 0);
        blockerStatus = 'open';
        parent = undefined;
        blocked = () => [{ id: 'fx-2', blocked_by: ['fx-7'] }];
        assert.strictEqual(await openCount(), 1);
        await openCount();
        assert.strictEqual(blockedCalls(), 1);
    });

    test('nearby reads share one result, until it ages out', async () => {
        await openCount();
        await openCount();
        assert.strictEqual(blockedCalls(), 1);
        clock.tick(BLOCKER_COUNTS_CACHE_MS);
        await openCount();
        assert.strictEqual(blockedCalls(), 2);
    });

    test('reads that overlap share one bd blocked call', async () => {
        assert.deepStrictEqual(await Promise.all([openCount(), openCount(), openCount()]), [2, 2, 2]);
        assert.strictEqual(blockedCalls(), 1);
    });

    test('a write, a board load and a repository switch each drop the shared result', async () => {
        await openCount();
        await adapter.removeDependency('fx-2', 'fx-8');
        blocked = () => [{ id: 'fx-2', blocked_by: ['fx-6', 'fx-7', 'fx-8'] }];
        assert.strictEqual(await openCount(), 3);
        await adapter.getBoardMinimal();
        await openCount();
        assert.strictEqual(blockedCalls(), 3);
        adapter.setWorkspaceRoot('/other');
        await openCount();
        assert.strictEqual(blockedCalls(), 4);
    });

    test('a result that arrives after a repository switch is not used', async () => {
        blocked = () => { adapter.setWorkspaceRoot('/other'); return [{ id: 'fx-2', blocked_by: ['fx-7', 'fx-8'] }]; };
        assert.strictEqual(await openCount(), undefined);
    });

    test('a repository switch during bd show leaves the count unknown', async () => {
        show = () => adapter.setWorkspaceRoot('/other');
        assert.strictEqual(await openCount(), undefined);
        assert.strictEqual(blockedCalls(), 0);
    });

    test('a slow failure is shared from when it settles, not from when it started', async () => {
        blocked = () => { clock.tick(BLOCKER_COUNTS_CACHE_MS * 2); throw new Error('timed out'); };
        await openCount();
        await openCount();
        assert.strictEqual(blockedCalls(), 1);
    });

    test('reading the counts is recorded as our own interaction, so its journal write is not taken for an outside change', async () => {
        blocked = () => { clock.tick(1000); return []; };
        await openCount();
        assert.strictEqual((adapter as any).lastInteractionTime, Date.now());
    });

    test('loading the board does not call bd blocked', async () => {
        await adapter.getBoardMinimal();
        assert.strictEqual(blockedCalls(), 0);
    });
});
