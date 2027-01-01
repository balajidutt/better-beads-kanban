/**
 * Pure helper that groups and counts the related issues shown in the detail
 * dialog's Structure section. Free of DOM and `vscode` access so it can be
 * unit-tested directly under mocha.
 */

export interface RelatedIssueLike {
  id: string;
  title?: string;
  status?: string;
  direct_blockers?: number;
}

export interface RelatedRow {
  id: string;
  title: string;
  glyph: string;
  statusLabel: string;
  statusClass: string;
  /** Null for closed issues, whose blockers bd does not report. */
  blockersLabel: string | null;
}

export interface RelatedGroup {
  key: 'not_closed' | 'unknown' | 'closed';
  heading: string;
  rows: RelatedRow[];
}

export interface RelationshipSummary {
  totals: string;
  breakdown: string;
  blockers: string;
  /** Set when bd reported links it did not return, so the counts are not totals. */
  incomplete: string;
  groups: RelatedGroup[];
}

const STATUSES: Record<string, { label: string; glyph: string; cls: string }> = {
  open: { label: 'Open', glyph: '○', cls: 'related-status-open' },
  in_progress: { label: 'In progress', glyph: '◐', cls: 'related-status-in-progress' },
  blocked: { label: 'Blocked', glyph: '⊘', cls: 'related-status-blocked' },
  deferred: { label: 'Deferred', glyph: '◌', cls: 'related-status-deferred' },
  closed: { label: 'Closed', glyph: '●', cls: 'related-status-closed' }
};
const NOT_CLOSED = ['open', 'in_progress', 'blocked', 'deferred'];

const isKnown = (status: string | undefined): status is string =>
  status !== undefined && Object.prototype.hasOwnProperty.call(STATUSES, status);

function toRow(issue: RelatedIssueLike): RelatedRow {
  const known = isKnown(issue.status) ? STATUSES[issue.status] : undefined;
  return {
    id: issue.id,
    title: issue.title || '',
    glyph: known?.glyph ?? '?',
    statusLabel: known?.label ?? (issue.status ? `Unknown status: ${issue.status}` : 'Unknown status'),
    statusClass: known?.cls ?? 'related-status-unknown',
    blockersLabel: issue.status === 'closed' ? null : `Direct blockers: ${issue.direct_blockers ?? 'Unknown'}`
  };
}

function summarizeBlockers(notClosed: RelatedIssueLike[]): string {
  const withBlockers = notClosed.filter(issue => (issue.direct_blockers ?? 0) > 0).length;
  const unknown = notClosed.filter(issue => issue.direct_blockers === undefined).length;
  const parts: string[] = [];
  if (withBlockers > 0) { parts.push(withBlockers === 1 ? '1 issue has blockers' : `${withBlockers} issues have blockers`); }
  if (unknown > 0) { parts.push(unknown === 1 ? '1 blocker count unknown' : `${unknown} blocker counts unknown`); }
  return parts.join(' · ');
}

export function summarizeRelationship(issues: RelatedIssueLike[], incomplete: boolean): RelationshipSummary {
  const notClosed = issues.filter(issue => NOT_CLOSED.includes(issue.status ?? ''));
  const closed = issues.filter(issue => issue.status === 'closed');
  const unknown = issues.filter(issue => !isKnown(issue.status));

  let totals = 'None';
  if (issues.length > 0) {
    totals = [
      `${issues.length} ${incomplete ? 'loaded' : 'related'} ${issues.length === 1 ? 'issue' : 'issues'}`,
      `${notClosed.length} not closed`,
      `${closed.length} closed`,
      ...(unknown.length > 0 ? [`${unknown.length} unknown status`] : [])
    ].join(' · ');
  } else if (incomplete) {
    totals = 'Not loaded';
  }

  const groups: RelatedGroup[] = [
    { key: 'not_closed' as const, heading: `Not closed (${notClosed.length})`, rows: notClosed.map(toRow) },
    { key: 'unknown' as const, heading: `Unknown status (${unknown.length})`, rows: unknown.map(toRow) },
    { key: 'closed' as const, heading: `Closed (${closed.length})`, rows: closed.map(toRow) }
  ];
  return {
    totals,
    breakdown: NOT_CLOSED
      .map(status => ({ label: STATUSES[status].label, count: issues.filter(issue => issue.status === status).length }))
      .filter(entry => entry.count > 0)
      .map(entry => `${entry.label} ${entry.count}`)
      .join(' · '),
    blockers: summarizeBlockers(notClosed),
    incomplete: incomplete ? 'bd reported more links than it returned, so this list may be missing issues.' : '',
    groups: groups.filter(group => group.rows.length > 0)
  };
}

/**
 * Where focus goes after an unlink: the control now in the removed one's place,
 * or the last one when it was at the end. -1 means none is left.
 */
export function nextUnlinkIndex(removedIndex: number, remaining: number): number {
  return Math.min(Math.max(removedIndex, 0), remaining - 1);
}
