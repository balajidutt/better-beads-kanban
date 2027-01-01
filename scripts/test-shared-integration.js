'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createScratchWorkspace, BD, SPAWN_DEFAULTS } = require('./lib/bd-scratch-workspace');
const { buildSharedTests } = require('./lib/shared-test-build');

async function main() {
  const version = spawnSync(BD, ['version'], SPAWN_DEFAULTS);
  if (version.error || version.status !== 0) {
    throw new Error(`Real bd is required: ${version.error?.message || version.stderr}`);
  }
  console.log(version.stdout.trim());
  const build = buildSharedTests(false);
  let workspace;
  try {
    const { BeadsReader, applyDirectBlockers, executeBd, readDirectBlockerCounts, relatedIdsNeedingCounts } = require(path.join(build.output, 'shared/node.js'));
    assert.equal(typeof executeBd, 'function', 'Public Node entry must export executeBd');
    workspace = createScratchWorkspace('shared');
    const seed = (...args) => {
      const result = spawnSync(BD, [...workspace.bdArgs, '--sandbox', ...args], {
        ...SPAWN_DEFAULTS, cwd: workspace.dir
      });
      if (result.error || result.status !== 0) {
        throw new Error(`Scratch fixture setup failed (${args[0]}): ${result.error?.message || result.stderr}`);
      }
      return result.stdout.trim();
    };
    const create = (title, ...args) => seed('create', '--title', title, '--silent', ...args);
    const description = 'First paragraph with unicode: café.\n\nSecond paragraph with **Markdown**, "quotes" and a literal $HOME.';
    const design = 'Design line one\nDesign line two';
    const acceptance = 'Acceptance line one\nAcceptance line two';
    const notes = 'Notes with `code` and an ampersand &.';
    const comment = 'Shared integration comment\nwith a second line.';
    const parent = create('Parent fixture', '--type', 'epic');
    const blocker = create('Blocking fixture');
    const child = create('Child fixture', '--parent', parent,
      '--description', description, '--design', design, '--acceptance', acceptance,
      '--notes', notes, '--labels', 'shared-fixture,read-contract');
    seed('dep', 'add', child, blocker);
    seed('comments', 'add', child, comment);
    const seededComments = JSON.parse(seed('comments', child, '--json'));
    assert.deepEqual(seededComments.map(value => ({ text: value.text, issue_id: value.issue_id })),
      [{ text: comment, issue_id: child }]);
    const closedParent = create('Closed parent fixture', '--type', 'epic');
    seed('close', closedParent, '--reason', 'Closed parent fixture');
    const activeChild = create('Active child fixture', '--parent', closedParent);
    const calls = [];
    const responses = [];
    const reader = new BeadsReader(async args => {
      calls.push(args);
      assert.ok(args[0] === 'list' || args[0] === 'show', 'Reader must issue only list/show');
      const result = await executeBd(['--sandbox', '--readonly', '--dolt-auto-commit', 'off', ...args], {
        executable: BD, cwd: workspace.dir, timeoutMs: 30000, jsonPolicy: 'strict'
      });
      responses.push(result);
      return result;
    }, { strict: true });

    const board = await reader.getBoardMinimal(100);
    assert.deepEqual(calls[0], ['list', '--json', '--all', '--limit', '100']);
    assert.deepEqual(board.map(card => card.id).sort(), [parent, blocker, child, closedParent, activeChild].sort());
    const listed = id => {
      const card = board.find(card => card.id === id);
      assert.ok(card, `Expected board issue ${id}`);
      return card;
    };
    assert.equal(listed(child).parent?.id, parent);
    assert.ok(listed(child).blocked_by.some(ref => ref.id === blocker));
    assert.ok(listed(blocker).blocks.some(ref => ref.id === child));
    assert.ok(listed(parent).children.some(ref => ref.id === child));
    assert.deepEqual([...listed(child).labels].sort(), ['read-contract', 'shared-fixture']);
    assert.equal(listed(closedParent).status, 'closed');
    assert.equal(listed(activeChild).status, 'open');
    assert.equal(listed(activeChild).parent?.id, closedParent);

    const full = await reader.getIssueFull(child);
    assert.deepEqual(calls[1], ['show', '--json', child]);
    assert.equal(full.id, child);
    assert.equal(full.description, description);
    assert.equal(full.design, design);
    assert.equal(full.acceptance_criteria, acceptance);
    assert.equal(full.notes, notes);
    assert.deepEqual([...full.labels].sort(), ['read-contract', 'shared-fixture']);
    assert.equal(full.parent?.id, parent);
    assert.deepEqual(full.blocked_by.map(ref => ref.id), [blocker]);
    if (responses[1][0].comments === undefined) {
      assert.deepEqual(full.comments, []);
      console.log('CLI contract limitation: show omits comment bodies; seeded comment verified separately during fixture setup');
    } else {
      assert.deepEqual(full.comments.map(value => ({ text: value.text, issue_id: value.issue_id })),
        [{ text: comment, issue_id: child }]);
    }
    const fullParent = await reader.getIssueFull(parent);
    const fullBlocker = await reader.getIssueFull(blocker);
    const fullClosedParent = await reader.getIssueFull(closedParent);
    assert.equal(fullClosedParent.status, 'closed');
    for (const [index, refs, expected] of [
      [2, fullParent.children, child], [3, fullBlocker.blocks, child],
      [4, fullClosedParent.children, activeChild]
    ]) {
      if (responses[index][0].dependents === undefined) {
        assert.deepEqual(refs, []);
        console.log('CLI contract limitation: show omits reverse-edge details; list snapshot relationships verified');
      } else {
        assert.ok(refs.some(ref => ref.id === expected));
      }
    }
    const fullActiveChild = await reader.getIssueFull(activeChild);
    assert.equal(fullActiveChild.status, 'open');
    assert.equal(fullActiveChild.parent?.id, closedParent);
    assert.deepEqual(calls, [
      ['list', '--json', '--all', '--limit', '100'],
      ...[child, parent, blocker, closedParent, activeChild].map(id => ['show', '--json', id])
    ]);

    const relatedCalls = [];
    const related = new BeadsReader(async args => {
      relatedCalls.push(args);
      return executeBd(['--sandbox', '--readonly', '--dolt-auto-commit', 'off', ...args], {
        executable: BD, cwd: workspace.dir, timeoutMs: 30000, jsonPolicy: 'strict'
      });
    }, { strict: true, includeRelated: true });
    const relatedChild = await related.getIssueFull(child);
    assert.deepEqual(relatedChild.comments.map(value => ({ text: value.text, issue_id: value.issue_id })),
      [{ text: comment, issue_id: child }]);
    assert.ok(typeof relatedChild.comments[0].id === 'string' && relatedChild.comments[0].id.length > 0,
      'comment ids are passed through unparsed');
    assert.deepEqual((await related.getIssueFull(parent)).children.map(ref => ref.id), [child]);
    assert.deepEqual((await related.getIssueFull(blocker)).blocks.map(ref => ref.id), [child]);
    assert.deepEqual((await related.getIssueFull(closedParent)).children.map(ref => ref.id), [activeChild]);
    assert.deepEqual(relatedCalls, [child, parent, blocker, closedParent].map(id =>
      ['show', '--json', '--include-comments', '--include-dependents', id]));

    // What the direct blocker counts rely on: which issues bd blocked lists, and
    // that an issue held up only by its parent names that parent as its blocker.
    const grandparent = create('Blocked grandparent', '--type', 'epic');
    const middle = create('Inherits from grandparent', '--type', 'epic', '--parent', grandparent);
    const inheriting = create('Inherits from middle', '--parent', middle);
    const both = create('Inherits and has its own blockers', '--parent', middle);
    const epicBlocker = create('Epic blocker', '--type', 'epic');
    const [openBlocker, startedBlocker, deferredBlocker, closedBlocker] =
      ['Open', 'Started', 'Deferred', 'Closed'].map(name => create(`${name} blocker`));
    seed('dep', 'add', grandparent, epicBlocker);
    for (const id of [openBlocker, startedBlocker, deferredBlocker, closedBlocker]) { seed('dep', 'add', both, id); }
    seed('update', startedBlocker, '--status', 'in_progress');
    seed('update', deferredBlocker, '--status', 'deferred');
    seed('close', closedBlocker, '--reason', 'Resolved blocker');
    const byStatus = {};
    for (const status of ['in_progress', 'blocked', 'deferred']) {
      byStatus[status] = create(`Blocked while ${status}`);
      seed('dep', 'add', byStatus[status], openBlocker);
      seed('update', byStatus[status], '--status', status);
    }
    const unblocked = create('Marked blocked with no blocker');
    seed('update', unblocked, '--status', 'blocked');
    const closedWithBlocker = create('Closed with a live blocker');
    seed('close', closedWithBlocker, '--reason', 'Closed first');
    seed('dep', 'add', closedWithBlocker, openBlocker);

    const run = args => executeBd(['--sandbox', '--readonly', '--dolt-auto-commit', 'off', ...args], {
      executable: BD, cwd: workspace.dir, timeoutMs: 30000, jsonPolicy: 'strict'
    });
    const blocked = await run(['blocked', '--json']);
    const blockersOf = id => blocked.find(issue => issue.id === id)?.blocked_by?.slice().sort();
    assert.deepEqual(blockersOf(grandparent), [epicBlocker]);
    assert.deepEqual(blockersOf(middle), [grandparent], 'an inherited block names the parent');
    assert.deepEqual(blockersOf(inheriting), [middle], 'a deeper inherited block names the immediate parent');
    assert.deepEqual(blockersOf(both), [openBlocker, startedBlocker, deferredBlocker].sort(),
      'unresolved direct blockers only: not the parent, not the closed blocker');
    for (const [status, id] of Object.entries(byStatus)) { assert.deepEqual(blockersOf(id), [openBlocker], `${status} issues are listed`); }
    assert.equal(blockersOf(unblocked), undefined, 'a stored blocked status alone is not listed');
    assert.equal(blockersOf(closedWithBlocker), undefined, 'closed issues are not listed');

    const counted = async id => {
      const card = await related.getIssueFull(id);
      applyDirectBlockers(card, await readDirectBlockerCounts(run, relatedIdsNeedingCounts(card)));
      return card;
    };
    const count = (refs, id) => refs.find(ref => ref.id === id).direct_blockers;
    const middleCard = await counted(middle);
    assert.equal(middleCard.parent.direct_blockers, 1);
    assert.equal(count((await counted(grandparent)).children, middle), 0);
    assert.equal(count(middleCard.children, inheriting), 0);
    assert.equal(count(middleCard.children, both), 3);
    const openBlockerCard = await counted(openBlocker);
    assert.equal(count(openBlockerCard.blocks, closedWithBlocker), undefined);
    assert.equal(count(openBlockerCard.blocks, byStatus.deferred), 1);
    assert.equal(openBlockerCard.blocks.find(ref => ref.id === closedWithBlocker).status, 'closed');
    assert.equal(openBlockerCard.incomplete_links, undefined);
    const onePerPair = spawnSync(BD, [...workspace.bdArgs, '--sandbox', 'dep', 'add', middle, grandparent], { ...SPAWN_DEFAULTS, cwd: workspace.dir });
    assert.notEqual(onePerPair.status, 0, 'bd refuses a blocking link from a child to its parent');

    console.log('Shared real-bd integration passed: exact list/show, relationships, closed parent/active child, labels, comments and full text; related reads return comments, children and blocks; bd blocked supplies direct blocker counts');
  } finally {
    workspace?.destroy();
    build.cleanup();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
