import { DependencyInfo, FullCard } from './issueTypes';
import { mapBdListIssuesToEnrichedCards } from './issueMapping';
import type { BeadsReadExecutor } from './beadsReader';

/** The statuses `bd blocked` always covers, so an issue it leaves out has no unresolved blocker. */
const COVERED_STATUSES = new Set(['open', 'in_progress', 'blocked', 'deferred']);

/** Keeps the parent lookup's command line under the Windows limit of about 8191 characters. */
const MAX_ID_LIST_LENGTH = 6000;

export interface DirectBlockerCounts {
  /** Counts for the issues `bd blocked` lists; null when the count could not be settled. */
  counts: Map<string, number | null>;
  parentsRead: boolean;
}

function relatedIssues(card: FullCard): DependencyInfo[] {
  return [...(card.parent ? [card.parent] : []), ...(card.blocked_by ?? []), ...(card.blocks ?? []), ...(card.children ?? [])];
}

/** The related issues that can have a count. `bd blocked` does not report closed issues. */
export function relatedIdsNeedingCounts(card: FullCard): string[] {
  return relatedIssues(card).filter(ref => ref.status !== 'closed').map(ref => ref.id);
}

/**
 * Reads unresolved direct blocker counts from `bd blocked --json`.
 *
 * bd names an issue's parent as its only blocker when the issue is held up by
 * that parent alone, and allows one link per pair, so a lone blocker is direct
 * unless it is the parent. `bd blocked` does not report parents; they are read
 * straight after it, and only when one of `ids` has a lone blocker.
 */
export async function readDirectBlockerCounts(execute: BeadsReadExecutor, ids: string[]): Promise<DirectBlockerCounts> {
  const blocked = await execute(['blocked', '--json']);
  if (!Array.isArray(blocked)) { throw new Error('bd blocked did not return an array'); }
  const counts = new Map<string, number | null>();
  const loneBlockers = new Map<string, string>();
  for (const entry of blocked) {
    const issue = entry as { id?: unknown; blocked_by?: unknown } | null;
    if (typeof issue?.id !== 'string') { throw new Error('bd blocked returned an issue without an id'); }
    const blockers = issue.blocked_by;
    if (!Array.isArray(blockers) || blockers.some(id => typeof id !== 'string')) {
      counts.set(issue.id, null);
    } else if (blockers.length === 1) {
      counts.set(issue.id, null);
      loneBlockers.set(issue.id, blockers[0]);
    } else {
      counts.set(issue.id, new Set(blockers).size);
    }
  }
  if (!ids.some(id => loneBlockers.has(id))) { return { counts, parentsRead: false }; }

  const idList = [...loneBlockers.keys()].join(',');
  const listed = await execute(['list', '--json', '--all', '--limit', '0', ...(idList.length <= MAX_ID_LIST_LENGTH ? ['--id', idList] : [])]);
  if (!Array.isArray(listed)) { throw new Error('bd list did not return an array'); }
  for (const issue of mapBdListIssuesToEnrichedCards(listed)) {
    const blocker = loneBlockers.get(issue.id);
    if (blocker !== undefined) { counts.set(issue.id, issue.parent?.id === blocker ? 0 : 1); }
  }
  return { counts, parentsRead: true };
}

/** Sets `direct_blockers` on the card's related issues, leaving it absent where the count is not known. */
export function applyDirectBlockers(card: FullCard, { counts }: DirectBlockerCounts): void {
  for (const ref of relatedIssues(card)) {
    if (ref.status === 'closed') { continue; }
    const count = counts.get(ref.id);
    if (typeof count === 'number') {
      ref.direct_blockers = count;
    } else if (count === undefined && ref.status && COVERED_STATUSES.has(ref.status)) {
      ref.direct_blockers = 0;
    }
  }
}
