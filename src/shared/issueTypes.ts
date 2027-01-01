export type IssueStatus = "open" | "in_progress" | "blocked" | "deferred" | "closed";

export interface MinimalCard {
  id: string;
  title: string;
  description: string;
  status: string;
  priority: number;
  issue_type: string;
  created_at: string;
  created_by: string;
  updated_at: string;
  closed_at?: string | null;
  close_reason?: string | null;
  dependency_count: number;
  dependent_count: number;
}

export interface EnrichedCard extends MinimalCard {
  assignee?: string | null;
  estimated_minutes?: number | null;
  labels?: string[];
  external_ref?: string | null;
  pinned?: boolean;
  blocked_by_count?: number;
  is_ready?: boolean;
  parent?: DependencyInfo;
  children?: DependencyInfo[];
  blocks?: DependencyInfo[];
  blocked_by?: DependencyInfo[];
  /** The creator's identity; bd keeps it separate from the assignee. */
  owner?: string;
  due_at?: string | null;
  defer_until?: string | null;
  started_at?: string;
  lease_expires_at?: string;
  heartbeat_at?: string;
}

export interface FullCard extends EnrichedCard {
  acceptance_criteria: string;
  design: string;
  notes: string;
  is_ready?: boolean;
  is_template?: boolean;
  ephemeral?: boolean;
  event_kind?: string | null;
  actor?: string | null;
  target?: string | null;
  payload?: string | null;
  sender?: string | null;
  mol_type?: string | null;
  role_type?: string | null;
  rig?: string | null;
  agent_state?: string | null;
  last_activity?: string | null;
  hook_bead?: string | null;
  role_bead?: string | null;
  await_type?: string | null;
  await_id?: string | null;
  timeout_ns?: number | null;
  waiters?: string | null;
  parent?: DependencyInfo;
  children?: DependencyInfo[];
  blocks?: DependencyInfo[];
  blocked_by?: DependencyInfo[];
  /** Link directions for which bd counted more links than it returned. */
  incomplete_links?: LinkDirection[];
  comments?: Comment[];
}

export type LinkDirection = 'dependencies' | 'dependents';

export interface DependencyInfo {
  id: string;
  title: string;
  created_at?: string;
  created_by?: string;
  /** Stored status; absent when bd did not report one. */
  status?: string;
  /** Unresolved direct blockers of this related issue; absent means unknown, never zero. */
  direct_blockers?: number;
}

export interface Comment {
  id: string;
  issue_id: string;
  author: string;
  text: string;
  created_at: string;
}

export const ISSUE_ID_PATTERN = /^([a-z0-9]+([._-][a-z0-9]+)*\.)?[a-z0-9]+-[a-z0-9]+([._-][a-z0-9]+)*$/i;

export function validateIssueId(issueId: string): void {
  if (typeof issueId !== 'string' || !issueId) {
    throw new Error('Issue ID must be a non-empty string');
  }
  if (issueId.startsWith('-')) {
    throw new Error(`Invalid issue ID: cannot start with hyphen (${issueId})`);
  }
  if (issueId.includes(' ') || issueId.includes('\t') || issueId.includes('\n') || issueId.includes('\r')) {
    throw new Error(`Invalid issue ID: whitespace not allowed (${issueId})`);
  }
  if (!ISSUE_ID_PATTERN.test(issueId)) {
    throw new Error(`Invalid issue ID format: ${issueId}. Expected format: prefix-xxxx or project.prefix-xxxx`);
  }
  if (/[;&|`$(){}[\]<>\\'"]/.test(issueId)) {
    throw new Error(`Invalid issue ID: contains dangerous characters (${issueId})`);
  }
}
