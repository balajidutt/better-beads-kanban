import * as assert from 'assert';
import { applyDirectBlockers, readDirectBlockerCounts, relatedIdsNeedingCounts } from '../../shared/directBlockers';
import { mapBdShowIssueToFullCard } from '../../shared/issueMapping';
import { DependencyInfo, FullCard } from '../../shared/issueTypes';
import { RECORDED_BD_VERSIONS, SeededIds, loadFixture } from './bdFixtures';

const related = (id: string, status: string | undefined, dependency_type: string) => ({ id, title: id, status, dependency_type });

function cardWith(issue: Record<string, unknown>): FullCard {
  return mapBdShowIssueToFullCard({ id: 'fx-1', status: 'open', ...issue }, 'fx-1');
}

suite('Related issue status and link completeness', () => {
  for (const version of RECORDED_BD_VERSIONS) {
    test(`recorded bd ${version} statuses reach every relationship`, () => {
      const ids = loadFixture<SeededIds>(version, 'ids.json');
      const raw = loadFixture<Record<string, unknown>[]>(version, 'show-full.json');
      const show = (id: string) => mapBdShowIssueToFullCard(raw.find(i => i.id === id) as Record<string, unknown>, id);
      const status = (id: string) => raw.find(i => i.id === id)?.status;
      assert.strictEqual(show(ids.child).parent?.status, status(ids.parent));
      assert.deepStrictEqual(show(ids.parent).children?.map(c => c.status), [status(ids.child)]);
      assert.deepStrictEqual(show(ids.blocked).blocked_by?.map(c => c.status), [status(ids.blocker)]);
      assert.deepStrictEqual(show(ids.blocker).blocks?.map(c => c.status), [status(ids.blocked)]);
      for (const id of Object.values(ids)) { assert.ok(!('incomplete_links' in show(id)), `${id} is complete`); }
    });
  }

  test('a missing status stays absent and an unrecognized one is kept', () => {
    const children = cardWith({ dependents: [related('fx-2', undefined, 'parent-child'), related('fx-3', 'reviewing', 'parent-child')] }).children;
    assert.ok(children && !('status' in children[0]));
    assert.strictEqual(children[1].status, 'reviewing');
  });

  test('links bd counted but did not return mark that direction incomplete', () => {
    const blocker = related('fx-2', 'open', 'blocks');
    assert.deepStrictEqual(cardWith({ dependency_count: 2, dependencies: [blocker] }).incomplete_links, ['dependencies']);
    assert.deepStrictEqual(cardWith({ dependent_count: 1 }).incomplete_links, ['dependents']);
    assert.ok(!('incomplete_links' in cardWith({ dependency_count: 1, dependencies: [blocker], dependent_count: 0 })));
  });
});

suite('Direct blocker counts from bd blocked', () => {
  let calls: string[][];
  const counts = (refs: DependencyInfo[] | undefined) => (refs ?? []).map(ref => ref.direct_blockers);
  const apply = async (card: FullCard, blocked: unknown, listed: unknown = []) => {
    calls = [];
    const read = await readDirectBlockerCounts(async args => {
      calls.push(args);
      return args[0] === 'blocked' ? blocked : listed;
    }, relatedIdsNeedingCounts(card));
    applyDirectBlockers(card, read);
    return card;
  };
  const blockedBy = (...ids: string[]) => cardWith({ dependencies: ids.map(id => related(id, 'open', 'blocks')) });

  test('counts several listed blockers, and zero for a covered status bd leaves out, without reading parents', async () => {
    const card = await apply(cardWith({ dependencies: [
      related('fx-2', 'open', 'blocks'), related('fx-3', 'in_progress', 'blocks'),
      related('fx-4', 'blocked', 'blocks'), related('fx-5', 'deferred', 'blocks')
    ] }), [{ id: 'fx-2', blocked_by: ['fx-8', 'fx-9'] }, { id: 'fx-other', blocked_by: ['fx-7'] }]);
    assert.deepStrictEqual(counts(card.blocked_by), [2, 0, 0, 0]);
    assert.deepStrictEqual(calls, [['blocked', '--json']]);
  });

  test('a lone blocker counts unless it is the parent, read for every such issue at once', async () => {
    const card = await apply(blockedBy('fx-2', 'fx-3'),
      [{ id: 'fx-2', blocked_by: ['fx-7'] }, { id: 'fx-3', blocked_by: ['fx-7'] }, { id: 'fx-4', blocked_by: ['fx-7'] }],
      [{ id: 'fx-2', parent: 'fx-7' }, { id: 'fx-3', parent: 'fx-6' }, { id: 'fx-4' }]);
    assert.deepStrictEqual(counts(card.blocked_by), [0, 1]);
    assert.deepStrictEqual(calls, [['blocked', '--json'], ['list', '--json', '--all', '--limit', '0', '--id', 'fx-2,fx-3,fx-4']]);
  });

  test('a child held up only by this parent has no direct blocker', async () => {
    const card = await apply(cardWith({ dependents: [related('fx-2', 'open', 'parent-child')] }),
      [{ id: 'fx-2', blocked_by: ['fx-1'] }], [{ id: 'fx-2', parent: 'fx-1' }]);
    assert.deepStrictEqual(counts(card.children), [0]);
  });

  test('a lone blocker stays unknown when bd does not return the issue', async () => {
    const card = await apply(blockedBy('fx-2'), [{ id: 'fx-2', blocked_by: ['fx-7'] }], [{ id: 'fx-9' }]);
    assert.ok(!('direct_blockers' in card.blocked_by![0]));
  });

  test('very many lone blockers are read without an ID list', async () => {
    const many = Array.from({ length: 1000 }, (_, n) => ({ id: `fx-${n}`, blocked_by: ['fx-x'] }));
    await apply(blockedBy('fx-2'), many, [{ id: 'fx-2' }]);
    assert.deepStrictEqual(calls[1], ['list', '--json', '--all', '--limit', '0']);
  });

  test('closed, missing and unrecognized statuses never become zero', async () => {
    const card = await apply(cardWith({ dependencies: [
      related('fx-2', 'closed', 'blocks'), related('fx-3', undefined, 'blocks'), related('fx-4', 'reviewing', 'blocks')
    ] }), [{ id: 'fx-2', blocked_by: ['fx-7', 'fx-8'] }]);
    for (const ref of card.blocked_by ?? []) { assert.ok(!('direct_blockers' in ref), ref.id); }
  });

  test('a malformed blocker list stays unknown for that issue only', async () => {
    const card = await apply(blockedBy('fx-2', 'fx-3'), [{ id: 'fx-2', blocked_by: null }, { id: 'fx-3', blocked_by: ['fx-8', 'fx-9'] }]);
    assert.deepStrictEqual(counts(card.blocked_by), [undefined, 2]);
  });

  test('an unusable response is rejected before any count is set', async () => {
    for (const blocked of [null, {}, [null], [{ blocked_by: [] }]]) {
      const card = blockedBy('fx-2');
      await assert.rejects(apply(card, blocked), /bd blocked/);
      assert.ok(!('direct_blockers' in card.blocked_by![0]));
    }
    await assert.rejects(apply(blockedBy('fx-2'), [{ id: 'fx-2', blocked_by: ['fx-7'] }], {}), /bd list/);
  });

  test('counts are needed only for related issues that are not closed', () => {
    assert.deepStrictEqual(relatedIdsNeedingCounts(cardWith({
      dependencies: [related('fx-2', 'closed', 'parent-child'), related('fx-3', 'open', 'blocks')],
      dependents: [related('fx-4', undefined, 'blocks')]
    })), ['fx-3', 'fx-4']);
  });
});
