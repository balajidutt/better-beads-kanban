import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  BoardData,
  BoardColumn,
  BoardCard,
  EnrichedCard,
  FullCard,
  IssueStatus,
  DependencyInfo,
  Comment
} from './types';
import {
  BeadsReader, validateIssueId, executeBd, sanitizeCliArg,
  readBoolFromMetadata, mapBdListIssuesToEnrichedCards,
  extractParentDependency, extractChildrenDependencies,
  extractBlocksDependencies, extractBlockedByDependencies,
  DirectBlockerCounts, applyDirectBlockers, readDirectBlockerCounts, relatedIdsNeedingCounts,
  BdCapabilities, BdVersion, MIN_SUPPORTED_BD_VERSION, capabilitiesFor, compareBdVersions,
  isBelowMinimumBdVersion, mayMigrateOnOpen, parseBdVersion
} from './shared/node';

/** bd migrates a store on its first open after an upgrade; 1.2.2 to 1.3 can take minutes. */
export const STORE_MIGRATION_TIMEOUT_MS = 10 * 60 * 1000;

/** How long a `bd version` result is reused for the same executable and repository. */
export const BD_VERSION_CACHE_MS = 5000;

/** How long finished blocker counts are shared; the Graph view loads every issue's details in a row. */
export const BLOCKER_COUNTS_CACHE_MS = 5000;

/** Per command, and shorter than the default because the issue opens only once the counts settle. */
export const BLOCKER_COUNTS_TIMEOUT_MS = 5000;

/**
 * BeadsAdapter that shells out to the bd CLI for all issue operations.
 */
export class DaemonBeadsAdapter {
  private workspaceRoot: string;
  private output: vscode.OutputChannel;
  private lastMutationTime: number = 0;
  private lastInteractionTime: number = 0;

  // Circuit breaker state for batch failure recovery
  private circuitBreakerState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private consecutiveFailures: number = 0;
  private circuitOpenedAt: number = 0;
  private circuitRecoveryTimer: NodeJS.Timeout | null = null;
  private circuitAutoRetryCount: number = 0;
  private readonly CIRCUIT_FAILURE_THRESHOLD = 5;
  private readonly CIRCUIT_RESET_TIMEOUT_MS = 60000; // 1 minute
  private readonly MAX_AUTO_RETRIES = 3;

  // Column data cache for pagination optimization
  // WORKAROUND: bd CLI doesn't support --offset, so we cache large result sets
  // and slice them in memory to avoid repeatedly fetching the same data
  private columnDataCache: Map<string, { data: unknown[]; timestamp: number }> = new Map();
  private readonly COLUMN_CACHE_TTL_MS = 30000; // 30 seconds
  private readonly COLUMN_CACHE_MAX_SIZE = 1000; // Max items to cache per column

  private storeCheckInFlight: Promise<BdCapabilities> | undefined;
  private readyIds: Set<string> | undefined;
  private blockerCounts: { settledAt?: number; result: Promise<DirectBlockerCounts> } | undefined;
  private readyFailureWarnedFor: string | undefined;
  private lastCapabilities: BdCapabilities | undefined;
  private storeOpenedKey: string | undefined;
  private versionCache: { key: string; at: number; version: BdVersion | undefined } | undefined;
  private belowMinimumWarnedFor: string | undefined;

  constructor(workspaceRoot: string, output: vscode.OutputChannel) {
    this.workspaceRoot = workspaceRoot;
    this.output = output;
  }

  /**
   * Checks the installed bd before every board load and mutation, since bd can be
   * upgraded while the board stays open; a version read in the last
   * BD_VERSION_CACHE_MS is reused. `bd version --json` opens no store; when
   * bd may migrate the store, the first open gets a long timeout so the migration
   * is not killed by the 30s default. Concurrent callers share one check.
   */
  private ensureStoreReady(): Promise<BdCapabilities> {
    if (!this.storeCheckInFlight) {
      const pending = this.checkStore();
      this.storeCheckInFlight = pending;
      const clear = () => {
        if (this.storeCheckInFlight === pending) { this.storeCheckInFlight = undefined; }
      };
      pending.then(clear, clear);
    }
    return this.storeCheckInFlight;
  }

  /** Capabilities from the most recent store check, without running bd again. */
  public getLastCapabilities(): BdCapabilities | undefined {
    return this.lastCapabilities;
  }

  /** The bd executable this adapter runs, for processes it does not own such as the events feed. */
  public getBdExecutable(): string {
    return this.getBdCommand();
  }

  /** True when bd supports the events journal and this workspace has it turned on. */
  public async isEventsJournalEnabled(): Promise<boolean> {
    const capabilities = await this.ensureStoreReady();
    if (!capabilities.eventsJournal) { return false; }
    const result = await this.execBd(['config', 'get', 'events-journal', '--json']);
    const value = (result as { value?: unknown } | null)?.value;
    return value === 'true' || value === true;
  }

  /** Which 1.3-only flags the installed bd accepts. */
  public getCapabilities(): Promise<BdCapabilities> {
    return this.ensureStoreReady();
  }

  private async checkStore(): Promise<BdCapabilities> {
    const root = this.workspaceRoot;
    const version = await this.readBdVersion(root);
    const capabilities = capabilitiesFor(version);
    if (this.workspaceRoot !== root) { return this.ensureStoreReady(); }
    this.lastCapabilities = capabilities;
    this.warnIfBelowMinimum(version, root);

    const localVersion = this.readLocalVersion(root);
    const openedKey = `${root}\n${version?.raw ?? ''}\n${localVersion ?? ''}`;
    if (!mayMigrateOnOpen(version, localVersion) || this.storeOpenedKey === openedKey) { return capabilities; }

    const open = () => this.execBd(['stats', '--json'], STORE_MIGRATION_TIMEOUT_MS);
    const local = localVersion === null ? undefined : parseBdVersion(localVersion);
    if (!local) {
      this.output.appendLine(`[DaemonBeadsAdapter] No readable .beads/.local_version under ${root}; opening the store with the migration timeout`);
      await open();
    } else {
      this.output.appendLine(`[DaemonBeadsAdapter] Store last opened by bd ${local.raw}; bd ${version?.raw ?? 'unknown'} may migrate it`);
      const title = version && compareBdVersions(version, local) > 0
        ? `Upgrading the Beads database from bd ${local.raw} to ${version.raw}…`
        : version ? `Opening the Beads database with bd ${version.raw}…` : 'Opening the Beads database…';
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, open);
    }
    if (this.workspaceRoot !== root) { return this.ensureStoreReady(); }
    this.storeOpenedKey = `${root}\n${version?.raw ?? ''}\n${this.readLocalVersion(root) ?? ''}`;
    return capabilities;
  }

  private async readBdVersion(root: string): Promise<BdVersion | undefined> {
    const key = `${this.getBdCommand()}\n${root}`;
    const cached = this.versionCache;
    const age = cached ? Date.now() - cached.at : -1;
    if (cached && cached.key === key && age >= 0 && age < BD_VERSION_CACHE_MS) { return cached.version; }
    const version = parseBdVersion(await this.execBd(['version', '--json']));
    this.versionCache = { key, at: Date.now(), version };
    return version;
  }

  private warnIfBelowMinimum(version: BdVersion | undefined, root: string): void {
    if (!version || !isBelowMinimumBdVersion(version)) { return; }
    const key = `${root}\n${version.raw}`;
    if (this.belowMinimumWarnedFor === key) { return; }
    this.belowMinimumWarnedFor = key;
    void vscode.window.showWarningMessage(
      `bd ${version.raw} is older than ${MIN_SUPPORTED_BD_VERSION}, the oldest version Better Beads Kanban supports. Some board actions may fail until bd is upgraded.`
    );
  }

  private readLocalVersion(root: string): string | null {
    try {
      const file = path.join(root, '.beads', '.local_version');
      if (fs.statSync(file).size > 256) { return null; }
      return fs.readFileSync(file, 'utf8').trim();
    } catch {
      return null;
    }
  }

  /**
   * Resolve the bd CLI executable path from folder/workspace/user settings, falling back to PATH
   */
  private getBdCommand(): string {
    const config = vscode.workspace.getConfiguration('beadsKanban', vscode.Uri.file(this.workspaceRoot));
    const bdPath = config.get<string>('bdPath', '');
    return bdPath || 'bd';
  }

  /**
   * Sanitize CLI argument to prevent command injection and parsing issues
   * Removes null bytes which can cause command truncation
   *
   * Note: We preserve newlines and whitespace to maintain markdown formatting.
   * This is safe because:
   * 1. We use shell:false when spawning processes (no shell interpretation)
   * 2. We use '--' separators to prevent flag injection
   * 3. We use validateFlagValue() to check for flag injection attempts
   */
  private sanitizeCliArg(arg: string): string {
    return sanitizeCliArg(arg);
  }

  /**
   * Validates issue ID to prevent command injection
   * @param issueId Issue ID to validate
   * @throws Error if issue ID is invalid or potentially dangerous
   */
  private validateIssueId(issueId: string): void {
    validateIssueId(issueId);
  }

  /**
   * Validates a CLI flag value to prevent flag injection attacks
   * @param value Value to validate
   * @param fieldName Name of the field for error messages
   * @throws Error if value starts with hyphen (could be interpreted as CLI flag)
   */
  private validateFlagValue(value: string | null | undefined, fieldName: string): void {
    if (value && typeof value === 'string' && value.startsWith('-')) {
      throw new Error(`${fieldName} cannot start with hyphen (possible flag injection attempt)`);
    }
  }

  /**
   * Check if the circuit breaker is currently open.
   * Automatically transitions from OPEN to HALF_OPEN after timeout.
   */
  private isCircuitOpen(): boolean {
    if (this.circuitBreakerState === 'CLOSED') {
      return false;
    }

    if (this.circuitBreakerState === 'OPEN') {
      // Check if timeout has elapsed to transition to HALF_OPEN
      const now = Date.now();
      if (now - this.circuitOpenedAt >= this.CIRCUIT_RESET_TIMEOUT_MS) {
        this.circuitBreakerState = 'HALF_OPEN';
        this.output.appendLine('[DaemonBeadsAdapter] Circuit breaker: Transitioning to HALF_OPEN (testing recovery)');
        return false; // Allow the request through
      }
      return true; // Still open, block the request
    }

    // HALF_OPEN state - allow request through to test recovery
    return false;
  }

  /**
   * Record a successful batch operation.
   * Closes the circuit if in HALF_OPEN state, resets failure counter.
   */
  private recordCircuitSuccess(): void {
    if (this.circuitBreakerState === 'HALF_OPEN') {
      this.output.appendLine('[DaemonBeadsAdapter] Circuit breaker: Recovery successful, closing circuit');
      this.circuitBreakerState = 'CLOSED';
      this.cancelCircuitRecovery();
    }
    this.consecutiveFailures = 0;
    this.circuitAutoRetryCount = 0; // Reset retry counter on successful recovery
  }

  /**
   * Record a failed batch operation.
   * Opens the circuit after threshold failures, shows user-friendly error.
   */
  private recordCircuitFailure(): void {
    this.consecutiveFailures++;

    if (this.circuitBreakerState === 'HALF_OPEN') {
      // Failed during recovery test - reopen circuit
      this.circuitBreakerState = 'OPEN';
      this.circuitOpenedAt = Date.now();
      this.output.appendLine('[DaemonBeadsAdapter] Circuit breaker: Recovery test failed, reopening circuit');
      this.scheduleCircuitRecovery();
      return;
    }

    if (this.consecutiveFailures >= this.CIRCUIT_FAILURE_THRESHOLD) {
      this.circuitBreakerState = 'OPEN';
      this.circuitOpenedAt = Date.now();
      this.output.appendLine(`[DaemonBeadsAdapter] Circuit breaker: OPENED after ${this.consecutiveFailures} consecutive failures`);

      // Schedule automatic recovery attempt
      this.scheduleCircuitRecovery();

      // Show user-friendly error with actionable guidance
      vscode.window.showErrorMessage(
        'Beads: Unable to load issues due to repeated errors. The system will retry automatically in 1 minute.',
        'View Logs',
        'Reload Now'
      ).then(action => {
        if (action === 'View Logs') {
          this.output.show();
        } else if (action === 'Reload Now') {
          // Force reset circuit breaker and try again
          this.circuitBreakerState = 'CLOSED';
          this.consecutiveFailures = 0;
          this.cancelCircuitRecovery();
          vscode.commands.executeCommand('beads.refresh');
        }
      });
    }
  }

  /**
   * Schedule automatic circuit recovery attempt after timeout.
   * This ensures the circuit breaker transitions to HALF_OPEN even if no requests come in.
   */
  private scheduleCircuitRecovery(): void {
    // Check if we've exceeded maximum auto-retry attempts
    if (this.circuitAutoRetryCount >= this.MAX_AUTO_RETRIES) {
      this.output.appendLine(`[DaemonBeadsAdapter] Circuit breaker: Max auto-retries (${this.MAX_AUTO_RETRIES}) reached, giving up automatic recovery`);
      vscode.window.showWarningMessage(
        'Beads: Unable to auto-recover from errors. Please check the logs and manually reload when ready.',
        'View Logs',
        'Reload Now'
      ).then(action => {
        if (action === 'View Logs') {
          this.output.show();
        } else if (action === 'Reload Now') {
          // Allow manual reload to bypass retry limit
          this.circuitBreakerState = 'CLOSED';
          this.consecutiveFailures = 0;
          this.circuitAutoRetryCount = 0;
          this.cancelCircuitRecovery();
          vscode.commands.executeCommand('beads.refresh');
        }
      });
      return;
    }

    // Clear any existing timer
    this.cancelCircuitRecovery();

    // Increment retry counter
    this.circuitAutoRetryCount++;

    // Schedule recovery attempt after timeout
    this.circuitRecoveryTimer = setTimeout(() => {
      if (this.circuitBreakerState === 'OPEN') {
        this.output.appendLine(`[DaemonBeadsAdapter] Circuit breaker: Automatic recovery attempt ${this.circuitAutoRetryCount}/${this.MAX_AUTO_RETRIES} triggered`);
        // Trigger a board reload which will check the circuit and transition to HALF_OPEN
        vscode.commands.executeCommand('beads.refresh');
      }
    }, this.CIRCUIT_RESET_TIMEOUT_MS);

    this.output.appendLine(`[DaemonBeadsAdapter] Circuit breaker: Scheduled automatic recovery ${this.circuitAutoRetryCount}/${this.MAX_AUTO_RETRIES} in ${this.CIRCUIT_RESET_TIMEOUT_MS / 1000}s`);
  }

  /**
   * Cancel any pending circuit recovery timer.
   */
  private cancelCircuitRecovery(): void {
    if (this.circuitRecoveryTimer) {
      clearTimeout(this.circuitRecoveryTimer);
      this.circuitRecoveryTimer = null;
    }
  }

  /**
   * Execute a bd CLI command and return parsed JSON output
   * @param args Command arguments to pass to bd (will be sanitized)
   * @param timeoutMs Timeout in milliseconds (default: 30000ms = 30s)
   */
  private async execBd(args: string[], timeoutMs: number = 30000): Promise<unknown> {
    return executeBd(args, {
      executable: this.getBdCommand(), cwd: this.workspaceRoot, timeoutMs,
      log: message => this.output.appendLine(`[DaemonBeadsAdapter] ${message}`)
    });
  }

  /**
   * Probe the bd CLI with `bd stats --json` to confirm it's reachable and the
   * workspace database is readable. bd >= 1.0 removed the daemon subsystem, so
   * this is now a simple CLI smoke test, not a connection check.
   */
  public async ensureConnected(): Promise<void> {
    try {
      await this.ensureStoreReady();
      await this.execBd(['stats', '--json']);
      this.output.appendLine('[DaemonBeadsAdapter] bd CLI reachable');
    } catch (error) {
      const msg = `bd CLI not reachable: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  /**
   * Get the workspace root path
   */
  public getConnectedDbPath(): string | null {
    return this.workspaceRoot;
  }

  /**
   * Reload database (no-op for daemon adapter, always reads from daemon)
   */
  public async reloadDatabase(): Promise<void> {
    // Database reload - daemon automatically provides fresh data
    this.output.appendLine('[DaemonBeadsAdapter] Database reload requested');
  }

  /**
   * Track that a mutation occurred and invalidate cache
   */
  private trackMutation(): void {
    this.lastMutationTime = Date.now();
    // Invalidate column data cache on mutation
    this.columnDataCache.clear();
    this.blockerCounts = undefined;
  }

  /**
   * Track that an interaction (read or write) occurred that might touch the DB file
   */
  private trackInteraction(): void {
    this.lastInteractionTime = Date.now();
  }

  /** True for a short while after this adapter wrote to bd, whose own journal events then need no reload. */
  public isRecentSelfMutation(windowMs: number = 2000): boolean {
    return Date.now() - this.lastMutationTime < windowMs;
  }

  /**
   * Check if we recently modified or interacted with the DB
   * This is used to suppress file watcher loops
   */
  public isRecentSelfSave(): boolean {
    // Consider a mutation/interaction "recent" if it happened within the last 5 seconds
    const now = Date.now();
    const mutationDiff = now - this.lastMutationTime;
    const interactionDiff = now - this.lastInteractionTime;
    
    const isRecent = (mutationDiff < 5000) || (interactionDiff < 5000);
    
    if (isRecent) {
       this.output.appendLine(`[DaemonBeadsAdapter] isRecentSelfSave: TRUE (mutation: ${mutationDiff}ms, interaction: ${interactionDiff}ms)`);
    }
    
    return isRecent;
  }

  /**
   * Get board data from bd daemon
   */
  public async getBoard(): Promise<BoardData> {
    this.trackInteraction();
    // Load fresh data from daemon

    // Read pagination limit from configuration
    const maxIssues = vscode.workspace.getConfiguration('beadsKanban').get<number>('maxIssues', 1000);

    try {
      await this.ensureStoreReady();
      // Step 1: Get limited issues (basic data)
      // Request maxIssues + 1 to detect if there are more
      const basicIssues = await this.execBd(['list', '--json', '--all', '--limit', String(maxIssues + 1)]);
      
      if (!Array.isArray(basicIssues) || basicIssues.length === 0) {
        // Return empty board if no issues
        const emptyBoard: BoardData = {
          columns: [
            { key: 'ready', title: 'Ready' },
            { key: 'in_progress', title: 'In Progress' },
            { key: 'blocked', title: 'Blocked' },
            { key: 'closed', title: 'Closed' }
          ],
          cards: []
        };
        return emptyBoard;
      }

      // Check if we hit the pagination limit
      const hasMoreIssues = basicIssues.length > maxIssues;
      if (hasMoreIssues) {
        // Trim to the actual limit
        basicIssues.length = maxIssues;
        this.output.appendLine(`[DaemonBeadsAdapter] Loaded ${maxIssues} issues (more available). Increase beadsKanban.maxIssues setting to show more.`);
        vscode.window.showInformationMessage(
          `Beads Kanban: Showing ${maxIssues} most recent issues. Increase the maxIssues setting to show more.`,
          'Open Settings'
        ).then(action => {
          if (action === 'Open Settings') {
            vscode.commands.executeCommand('workbench.action.openSettings', 'beadsKanban.maxIssues');
          }
        });
      }

      // Step 2: Get full details for all issues (includes dependents/relationships)
      // Batch the requests to avoid command-line length overflow on Windows (~8191 chars)
      const issueIds = basicIssues.map((issue: unknown) => (issue as { id: string }).id);
      const BATCH_SIZE = 50; // Conservative batch size to stay well under CLI limits
      const detailedIssues: unknown[] = [];

      for (let i = 0; i < issueIds.length; i += BATCH_SIZE) {
        const batch = issueIds.slice(i, i + BATCH_SIZE);
        
        try {
          const batchResults = await this.execBd(['show', '--json', ...batch]);

          if (!Array.isArray(batchResults)) {
            throw new Error('Expected array from bd show --json <ids>');
          }

          detailedIssues.push(...batchResults);
          
          // Record successful batch
          this.recordCircuitSuccess();
        } catch (error) {
          // Check circuit breaker before retrying
          if (this.isCircuitOpen()) {
            this.recordCircuitFailure();
            throw new Error('Circuit breaker is open - too many consecutive failures. System will retry automatically in 1 minute.');
          }

          // If batch fails (likely due to missing/invalid ID), try each issue individually
          // Use parallel execution to avoid N+1 sequential query problem (50 issues: 50ms vs 2500ms)
          this.output.appendLine(`[DaemonBeadsAdapter] Batch show failed, retrying ${batch.length} issues in parallel: ${error instanceof Error ? error.message : String(error)}`);

          const individualResults = await Promise.allSettled(
            batch.map(id => this.execBd(['show', '--json', id]))
          );

          let batchFailureCount = 0;
          for (const result of individualResults) {
            if (result.status === 'fulfilled' && Array.isArray(result.value) && result.value.length > 0) {
              detailedIssues.push(...result.value);
            } else {
              batchFailureCount++;
              // Skip this issue - it may have been deleted or is invalid
              if (result.status === 'rejected') {
                this.output.appendLine(`[DaemonBeadsAdapter] Skipping missing issue: ${result.reason}`);
              }
            }
          }

          // Record batch result based on failure rate
          if (batchFailureCount === batch.length) {
            // Entire batch failed - record as circuit failure
            this.recordCircuitFailure();
          } else if (batchFailureCount > 0) {
            // Partial failure - don't count as full failure
            this.consecutiveFailures = Math.max(0, this.consecutiveFailures - 1);
          } else {
            // All succeeded on retry - record success
            this.recordCircuitSuccess();
          }
        }
      }

      const boardData = this.mapIssuesToBoardData(detailedIssues);
      
      return boardData;
    } catch (error) {
      throw new Error(`Failed to get board data: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  /**
   * NEW: Get minimal board data for fast initial load (Tier 1)
   * Uses single bd list query without bd show - expected 100-300ms for 400 issues
   * Returns only essential fields for displaying cards in kanban columns
   */
  /**
   * Get minimal board data for fast initial load
   * @param limit Maximum number of issues to load (default: 5000 to stay under 10MB buffer)
   */
  public async getBoardMinimal(limit: number = 5000): Promise<EnrichedCard[]> {
    try {
      this.trackInteraction();
      await this.ensureStoreReady();
      let nonArray = false;
      const reader = new BeadsReader(args => this.execBd(args), {
        onNonArrayList: () => {
          nonArray = true;
          this.output.appendLine('[DaemonBeadsAdapter] getBoardMinimal: bd list returned non-array');
        }
      });
      // bd ready runs first: it writes the wake-up of an issue whose defer date
      // has passed, and the list read after it then sees that issue as open.
      const readyIds = await this.readReadyIds();
      const enrichedCards = await reader.getBoardMinimal(limit);
      this.blockerCounts = undefined;
      if (readyIds) {
        for (const card of enrichedCards) { card.is_ready = card.status === 'open' && readyIds.has(card.id); }
      }
      if (!nonArray) {
        this.output.appendLine(`[DaemonBeadsAdapter] getBoardMinimal: Loaded ${enrichedCards.length} enriched cards`);
      }
      return enrichedCards;
    } catch (error) {
      throw new Error(`Failed to get minimal board data: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  /**
   * `bd list --json` has blocking edges but not whether they still block, so
   * readiness comes from `bd ready`. Returns undefined when that call fails,
   * leaving the list mapper's readiness in place behind a one-time warning.
   */
  private async readReadyIds(): Promise<Set<string> | undefined> {
    const root = this.workspaceRoot;
    let readyIds: Set<string> | undefined;
    try {
      const ready = await this.execBd(['ready', '--json', '--limit', '0']);
      if (!Array.isArray(ready)) { throw new Error('bd ready did not return an array'); }
      readyIds = new Set(ready
        .map(issue => (issue as { id?: unknown }).id)
        .filter((id): id is string => typeof id === 'string'));
    } catch (error) {
      this.output.appendLine(`[DaemonBeadsAdapter] bd ready failed; readiness falls back to list data: ${error instanceof Error ? error.message : String(error)}`);
      if (this.workspaceRoot === root && this.readyFailureWarnedFor !== root) {
        this.readyFailureWarnedFor = root;
        void vscode.window.showWarningMessage(
          'bd ready failed, so the Ready column may include blocked issues until the next refresh. See the Beads Kanban output for details.'
        );
      }
    }
    // Reads rewrite the embedded journal; restamp so this one's own write is not taken for an outside change.
    this.trackInteraction();
    if (this.workspaceRoot === root) { this.readyIds = readyIds; }
    return readyIds;
  }

  /**
   * Map raw `bd list --json --all` output to EnrichedCard[], populating the
   * four relationship fields (parent, children, blocked_by, blocks) from
   * the per-issue top-level `parent` string and `dependencies` edge array.
   * `bd list` output uses a different shape than `bd show` — edges carry
   * `{ issue_id, depends_on_id, type }` and there is no `dependents` field —
   * so children / blocks are derived by reverse-indexing all issues' own
   * `dependencies` arrays.
   */
  private mapBdListIssuesToEnrichedCards(issuesRaw: unknown[]): EnrichedCard[] {
    return mapBdListIssuesToEnrichedCards(issuesRaw);
  }

  /**
   * NEW: Get full details for a single issue on-demand (Tier 3)
   * Uses single bd show query - expected 50ms per issue
   * Returns all fields including relationships, comments, and event/agent metadata
   */
  public async getIssueFull(issueId: string): Promise<FullCard> {
    try {
      this.validateIssueId(issueId);
      await this.ensureStoreReady();
      this.trackInteraction();

      const root = this.workspaceRoot;
      const fullCard = await new BeadsReader(args => this.execBd(args), { includeRelated: true }).getIssueFull(issueId);
      if (this.readyIds) { fullCard.is_ready = fullCard.status === 'open' && this.readyIds.has(fullCard.id); }
      await this.addDirectBlockers(fullCard, root);

      this.output.appendLine(`[DaemonBeadsAdapter] getIssueFull: Loaded full details for ${issueId}`);
      return fullCard;
    } catch (error) {
      throw new Error(`Failed to get full issue details: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  /** Leaves the counts unset, which the dialog shows as Unknown, when they cannot be read or the card's repository is no longer current. */
  private async addDirectBlockers(card: FullCard, root: string): Promise<void> {
    const ids = relatedIdsNeedingCounts(card);
    if (ids.length === 0 || this.workspaceRoot !== root) { return; }
    try {
      const counts = await this.readBlockerCounts(ids);
      if (this.workspaceRoot === root) { applyDirectBlockers(card, counts); }
    } catch (error) {
      this.output.appendLine(`[DaemonBeadsAdapter] Direct blocker counts are unknown for ${card.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async readBlockerCounts(ids: string[]): Promise<DirectBlockerCounts> {
    const shared = this.blockerCounts;
    if (shared && (shared.settledAt === undefined || Date.now() - shared.settledAt < BLOCKER_COUNTS_CACHE_MS)) {
      const result = await shared.result;
      if (result.parentsRead || !ids.some(id => result.counts.get(id) === null)) { return result; }
    }
    const entry: NonNullable<typeof this.blockerCounts> = {
      result: readDirectBlockerCounts(args => this.execBd(args, BLOCKER_COUNTS_TIMEOUT_MS), ids).finally(() => {
        entry.settledAt = Date.now();
        this.trackInteraction();
      })
    };
    this.blockerCounts = entry;
    return entry.result;
  }

  /**
   * Extract parent dependency from issue data
   * NOTE: Parent is in "dependencies" (issues THIS issue depends on)
   */
  private extractParentDependency(issue: Record<string, unknown>): DependencyInfo | undefined {
    return extractParentDependency(issue);
  }

  /**
   * Extract children dependencies from issue data
   */
  private extractChildrenDependencies(issue: Record<string, unknown>): DependencyInfo[] {
    return extractChildrenDependencies(issue);
  }

  /**
   * Extract blocks dependencies from issue data
   */
  private extractBlocksDependencies(issue: Record<string, unknown>): DependencyInfo[] {
    return extractBlocksDependencies(issue);
  }

  /**
   * Extract blocked_by dependencies from issue data
   * NOTE: Blockers are in "dependencies" (issues THIS issue depends on)
   */
  private extractBlockedByDependencies(issue: Record<string, unknown>): DependencyInfo[] {
    return extractBlockedByDependencies(issue);
  }

  /**
   * Get board metadata (columns only, no cards) for incremental loading
   */
  public async getBoardMetadata(): Promise<BoardData> {
    const columns: BoardColumn[] = [
      { key: 'ready', title: 'Ready' },
      { key: 'in_progress', title: 'In Progress' },
      { key: 'blocked', title: 'Blocked' },
      { key: 'closed', title: 'Closed' }
    ];

    // Return only columns, no cards - cards will be loaded via getColumnData
    return { columns, cards: [] };
  }

  /**
   * Get comments for a specific issue (lazy-loaded on demand).
   * This method is called when the user opens the detail dialog for an issue.
   */
  public async getIssueComments(issueId: string): Promise<Comment[]> {
    try {
      this.validateIssueId(issueId);
      await this.ensureStoreReady();
      this.trackInteraction();
      // Fetch full issue details including comments
      const result = await this.execBd(['show', '--json', issueId]);

      if (!Array.isArray(result) || result.length === 0) {
        return [];
      }

      const issue = result[0] as Record<string, unknown>;

      // Extract and map comments
      if (issue.comments && Array.isArray(issue.comments)) {
        return issue.comments.map((c: unknown) => {
          const comment = c as Record<string, unknown>;
          return {
            id: comment.id === undefined || comment.id === null ? '' : String(comment.id),
            issue_id: issueId,
            author: (comment.author as string) || 'unknown',
            text: (comment.text as string) || '',
            created_at: comment.created_at as string
          };
        });
      }

      return [];
    } catch (error) {
      this.output.appendLine(`[DaemonBeadsAdapter] Failed to get comments for ${issueId}: ${error}`);
      return [];
    }
  }

  /**
   * Get the count of issues in a specific column.
   * Uses bd stats for O(1) performance instead of loading all issues.
   */
  public async getColumnCount(column: string): Promise<number> {
    try {
      await this.ensureStoreReady();
      this.trackInteraction();
      // Use bd stats --json for instant counts (no issue loading required)
      const statsResult = await this.execBd(['stats', '--json']);
      const stats = statsResult as { summary?: { ready_issues?: number; in_progress_issues?: number; blocked_issues?: number; closed_issues?: number; open_issues?: number } } | null;

      if (!stats || !stats.summary) {
        this.output.appendLine('[DaemonBeadsAdapter] bd stats returned invalid data, falling back to list queries');
        return this.getColumnCountFallback(column);
      }

      const summary = stats.summary;

      switch (column) {
        case 'ready':
          return summary.ready_issues || 0;

        case 'in_progress':
          return summary.in_progress_issues || 0;

        case 'blocked':
          return summary.blocked_issues || 0;

        case 'closed':
          return summary.closed_issues || 0;

        case 'open':
          return summary.open_issues || 0;

        default:
          throw new Error(`Unknown column: ${column}`);
      }
    } catch (error) {
      this.output.appendLine(`[DaemonBeadsAdapter] bd stats failed: ${error}, falling back to list queries`);
      return this.getColumnCountFallback(column);
    }
  }

  /**
   * Fallback method for getColumnCount when bd stats is unavailable
   * (for older bd versions or when stats fails)
   */
  private async getColumnCountFallback(column: string): Promise<number> {
    try {
      let result: unknown;

      switch (column) {
        case 'ready':
          result = await this.execBd(['ready', '--json', '--limit', '0']);
          break;

        case 'in_progress':
          result = await this.execBd(['list', '--status=in_progress', '--json', '--limit', '0']);
          break;

        case 'blocked':
          result = await this.execBd(['list', '--status=blocked', '--json', '--limit', '0']);
          break;

        case 'closed':
          result = await this.execBd(['list', '--status=closed', '--json', '--limit', '0']);
          break;

        case 'open':
          result = await this.execBd(['list', '--status=open', '--json', '--limit', '0']);
          break;

        default:
          throw new Error(`Unknown column: ${column}`);
      }

      return Array.isArray(result) ? result.length : 0;
    } catch (error) {
      this.output.appendLine(`[DaemonBeadsAdapter] Failed to get column count for ${column}: ${error}`);
      return 0;
    }
  }

  /**
   * Get paginated issues for a specific column.
   * Returns BoardCard[] matching the same format as getBoard().
   * OPTIMIZATION: Uses column-level caching to avoid repeated fetches for pagination.
   */
  public async getColumnData(
    column: string,
    offset: number = 0,
    limit: number = 50
  ): Promise<BoardCard[]> {
    try {
      await this.ensureStoreReady();
      this.trackInteraction();

      // Check if we have valid cached data that covers this range
      const cached = this.columnDataCache.get(column);
      const now = Date.now();

      if (cached &&
          now - cached.timestamp < this.COLUMN_CACHE_TTL_MS &&
          cached.data.length >= offset + limit) {
        // Cache hit - slice from cached data
        this.output.appendLine(`[DaemonBeadsAdapter] Cache hit for ${column} (offset=${offset}, limit=${limit})`);
        const basicIssues = cached.data.slice(offset, offset + limit);

        if (basicIssues.length === 0) {
          return [];
        }
        // Skip to enrichment step below (after the switch statement)
        return this.enrichColumnIssues(basicIssues);
      }

      // Cache miss - fetch data
      // Strategy: Fetch a larger chunk (up to COLUMN_CACHE_MAX_SIZE) to serve future pagination requests
      // This turns O(N*M) performance (where N=pages, M=page number) into O(1) for cached pages
      const fetchLimit = Math.min(
        Math.max(offset + limit, this.COLUMN_CACHE_MAX_SIZE),
        this.COLUMN_CACHE_MAX_SIZE
      );

      this.output.appendLine(`[DaemonBeadsAdapter] Cache miss for ${column}, fetching ${fetchLimit} items (offset=${offset}, limit=${limit})`);

      let basicIssues: unknown[];

      switch (column) {
        case 'ready': {
          // Use bd ready - it returns issues with no blockers
          // WORKAROUND: bd ready doesn't support --offset, so we fetch a large chunk and cache it
          // This eliminates the O(N) performance issue for subsequent page requests
          const readyResult = await this.execBd(['ready', '--json', '--limit', String(fetchLimit)]);
          basicIssues = Array.isArray(readyResult) ? readyResult : [];
          break;
        }

        case 'in_progress': {
          // Use bd list with status filter
          const inProgressResult = await this.execBd(['list', '--status=in_progress', '--json', '--limit', String(fetchLimit)]);
          basicIssues = Array.isArray(inProgressResult) ? inProgressResult : [];
          break;
        }

        case 'blocked': {
          // Use bd list --status=blocked for efficient pagination
          const blockedResult = await this.execBd(['list', '--status=blocked', '--json', '--limit', String(fetchLimit)]);
          basicIssues = Array.isArray(blockedResult) ? blockedResult : [];
          break;
        }

        case 'closed': {
          // Use bd list with status filter (supports --limit)
          const closedResult = await this.execBd(['list', '--status=closed', '--json', '--limit', String(fetchLimit)]);
          basicIssues = Array.isArray(closedResult) ? closedResult : [];
          break;
        }

        case 'open': {
          // Use bd list with status filter (supports --limit)
          const openResult = await this.execBd(['list', '--status=open', '--json', '--limit', String(fetchLimit)]);
          basicIssues = Array.isArray(openResult) ? openResult : [];
          break;
        }

        default:
          throw new Error(`Unknown column: ${column}`);
      }

      // Cache the fetched data for future requests
      this.columnDataCache.set(column, {
        data: basicIssues,
        timestamp: now
      });

      // Slice to get the requested page
      const pageData = basicIssues.slice(offset, offset + limit);

      if (pageData.length === 0) {
        return [];
      }

      // Enrich the page data with full issue details
      return this.enrichColumnIssues(pageData);
    } catch (error) {
      this.output.appendLine(`[DaemonBeadsAdapter] Failed to get column data for ${column}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /**
   * Helper method to enrich basic issue data with full details.
   * Used by getColumnData to fetch complete issue information.
   */
  private async enrichColumnIssues(basicIssues: unknown[]): Promise<BoardCard[]> {
    // Step 2: Get full details for all issues using bd show (in batches)
    const issueIds = basicIssues.map((issue: unknown) => (issue as { id: string }).id);
    const BATCH_SIZE = 50;
    const detailedIssues: unknown[] = [];

    for (let i = 0; i < issueIds.length; i += BATCH_SIZE) {
      const batch = issueIds.slice(i, i + BATCH_SIZE);

      try {
        const batchResults = await this.execBd(['show', '--json', ...batch]);

        if (!Array.isArray(batchResults)) {
          throw new Error('Expected array from bd show --json <ids>');
        }

        detailedIssues.push(...batchResults);

        // Record successful batch
        this.recordCircuitSuccess();
      } catch (error) {
        // Check circuit breaker before retrying
        if (this.isCircuitOpen()) {
          this.recordCircuitFailure();
          throw new Error('Circuit breaker is open - too many consecutive failures. System will retry automatically in 1 minute.');
        }

        // If batch fails, try each issue individually
        // Use parallel execution to avoid N+1 sequential query problem (50 issues: 50ms vs 2500ms)
        this.output.appendLine(`[DaemonBeadsAdapter] Batch show failed, retrying ${batch.length} issues in parallel: ${error instanceof Error ? error.message : String(error)}`);

        const individualResults = await Promise.allSettled(
          batch.map(id => this.execBd(['show', '--json', id]))
        );

        let batchFailureCount = 0;
        for (const result of individualResults) {
          if (result.status === 'fulfilled' && Array.isArray(result.value) && result.value.length > 0) {
            detailedIssues.push(...result.value);
          } else {
            batchFailureCount++;
            // Skip this issue - it may have been deleted or is invalid
            if (result.status === 'rejected') {
              this.output.appendLine(`[DaemonBeadsAdapter] Skipping missing issue: ${result.reason}`);
            }
          }
        }

        // Record batch result based on failure rate
        if (batchFailureCount === batch.length) {
          // Entire batch failed - record as circuit failure
          this.recordCircuitFailure();
        } else if (batchFailureCount > 0) {
          // Partial failure - don't count as full failure
          this.consecutiveFailures = Math.max(0, this.consecutiveFailures - 1);
        } else {
          // All succeeded on retry - record success
          this.recordCircuitSuccess();
        }
      }
    }

    // Map to BoardCard format using existing helper
    const boardData = this.mapIssuesToBoardData(detailedIssues);
    return boardData.cards || [];
  }

    /**
     * Get paginated table data with server-side filtering and sorting.
     * For daemon adapter, we fetch and filter in memory but on the server side.
     * 
     * @param filters Object containing filter criteria
     * @param sorting Array of { id: string, dir: 'asc'|'desc' } for sorting
     * @param offset Starting row index (0-based)
     * @param limit Number of rows to return
     * @returns Object containing filtered/sorted cards and total count
     */
    public async getTableData(
        filters: {
            search?: string;
            priority?: string;
            type?: string;
            status?: string;
            assignee?: string;
            labels?: string[];
        },
        sorting: Array<{ id: string; dir: 'asc' | 'desc' }>,
        offset: number,
        limit: number
    ): Promise<{ cards: BoardCard[]; totalCount: number }> {
        await this.ensureConnected();
        this.trackInteraction();

        this.output.appendLine(`[DaemonBeadsAdapter] getTableData: offset=${offset}, limit=${limit}, filters=${JSON.stringify(filters)}, sorting=${JSON.stringify(sorting)}`);

        // Get all issues from board (uses cache if available)
        const board = await this.getBoard();
        let allCards = board.cards || [];

        this.output.appendLine(`[DaemonBeadsAdapter] Fetched ${allCards.length} total cards from board`);

        // Apply filters
        if (filters.search || filters.priority || filters.type || filters.status || filters.assignee || filters.labels) {
            allCards = allCards.filter(card => {
                // Search filter
                if (filters.search) {
                    const searchLower = filters.search.toLowerCase();
                    const matchesSearch = 
                        card.title.toLowerCase().includes(searchLower) ||
                        card.id.toLowerCase().includes(searchLower) ||
                        (card.description && card.description.toLowerCase().includes(searchLower));
                    if (!matchesSearch) {return false;}
                }

                // Priority filter
                if (filters.priority && String(card.priority) !== filters.priority) {
                    return false;
                }

                // Type filter
                if (filters.type && card.issue_type !== filters.type) {
                    return false;
                }

                // Status filter
                if (filters.status) {
                    if (filters.status === 'not_closed') {
                        if (card.status === 'closed') {return false;}
                    } else if (filters.status === 'active') {
                        if (card.status !== 'in_progress' && card.status !== 'open') {return false;}
                    } else if (filters.status === 'blocked') {
                        if (card.status !== 'blocked') {return false;}
                    } else if (filters.status !== 'all') {
                        if (card.status !== filters.status) {return false;}
                    }
                }

                // Assignee filter
                if (filters.assignee) {
                    if (filters.assignee === 'unassigned') {
                        if (card.assignee) {return false;}
                    } else {
                        if (card.assignee !== filters.assignee) {return false;}
                    }
                }

                // Labels filter (must have ALL specified labels)
                if (filters.labels && filters.labels.length > 0) {
                    if (!card.labels || card.labels.length === 0) {return false;}
                    const hasAllLabels = filters.labels.every(label => 
                        card.labels.includes(label)
                    );
                    if (!hasAllLabels) {return false;}
                }

                return true;
            });

            this.output.appendLine(`[DaemonBeadsAdapter] After filtering: ${allCards.length} cards`);
        }

        // Apply sorting
        if (sorting && sorting.length > 0) {
            allCards.sort((a, b) => {
                for (const sortSpec of sorting) {
                    let cmp = 0;
                    
                    switch (sortSpec.id) {
                        case 'id':
                            cmp = a.id.localeCompare(b.id);
                            break;
                        case 'title':
                            cmp = a.title.localeCompare(b.title);
                            break;
                        case 'status':
                            cmp = a.status.localeCompare(b.status);
                            break;
                        case 'priority':
                            cmp = a.priority - b.priority;
                            break;
                        case 'type':
                            cmp = a.issue_type.localeCompare(b.issue_type);
                            break;
                        case 'assignee': {
                            const aAssignee = a.assignee || '';
                            const bAssignee = b.assignee || '';
                            cmp = aAssignee.localeCompare(bAssignee);
                            break;
                        }
                        case 'created': {
                            const aCreated = new Date(a.created_at).getTime();
                            const bCreated = new Date(b.created_at).getTime();
                            cmp = aCreated - bCreated;
                            break;
                        }
                        case 'updated': {
                            const aUpdated = a.updated_at ? new Date(a.updated_at).getTime() : 0;
                            const bUpdated = b.updated_at ? new Date(b.updated_at).getTime() : 0;
                            cmp = aUpdated - bUpdated;
                            break;
                        }
                        case 'closed': {
                            const aClosed = a.closed_at ? new Date(a.closed_at).getTime() : 0;
                            const bClosed = b.closed_at ? new Date(b.closed_at).getTime() : 0;
                            cmp = aClosed - bClosed;
                            break;
                        }
                        default: {
                            // Fallback to updated_at
                            const aTime = a.updated_at ? new Date(a.updated_at).getTime() : 0;
                            const bTime = b.updated_at ? new Date(b.updated_at).getTime() : 0;
                            cmp = aTime - bTime;
                        }
                    }

                    if (cmp !== 0) {
                        return sortSpec.dir === 'desc' ? -cmp : cmp;
                    }
                }

                // Fallback: sort by updated_at desc
                const aTime = a.updated_at ? new Date(a.updated_at).getTime() : 0;
                const bTime = b.updated_at ? new Date(b.updated_at).getTime() : 0;
                return bTime - aTime;
            });
        } else {
            // Default sort: updated_at desc
            allCards.sort((a, b) => {
                const aTime = a.updated_at ? new Date(a.updated_at).getTime() : 0;
                const bTime = b.updated_at ? new Date(b.updated_at).getTime() : 0;
                return bTime - aTime;
            });
        }

        const totalCount = allCards.length;

        // Apply pagination
        const paginatedCards = allCards.slice(offset, offset + limit);

        this.output.appendLine(`[DaemonBeadsAdapter] Returning ${paginatedCards.length} cards (page ${Math.floor(offset / limit) + 1}, total: ${totalCount})`);

        return { cards: paginatedCards, totalCount };
    }

  /**
   * Map daemon issue data to BoardData format
   * This implements the data mapping task (beads-nm3)
   */
  private mapIssuesToBoardData(issues: unknown[]): BoardData {
    const cards: BoardCard[] = [];

    // Derive each card's relationships from its OWN dependencies/dependents
    // arrays (the same source getIssueFull uses). Cross-issue maps would
    // miss relationships whose other side is in a different column slice.
    for (const i of issues) {
      const issue = i as Record<string, unknown>;

      const parent = this.extractParentDependency(issue);
      const children = this.extractChildrenDependencies(issue);
      const blockedBy = this.extractBlockedByDependencies(issue);
      const blocks = this.extractBlocksDependencies(issue);

      const isReady = issue.status === 'open' && blockedBy.length === 0;

      // Map labels
      let labels: string[] = [];
      if (issue.labels && Array.isArray(issue.labels)) {
        labels = issue.labels.map((l: unknown) => typeof l === 'string' ? l : (l as { label: string }).label);
      }

      // Comments are lazy-loaded on demand (see getIssueComments method)
      // bd show returns comments, but we don't include them in board data
      const comments: Comment[] = [];

      const card: BoardCard = {
        id: issue.id as string,
        title: issue.title as string,
        description: (issue.description as string) || '',
        status: issue.status as IssueStatus,
        priority: (issue.priority as number) ?? 2,
        issue_type: (issue.issue_type as string) || 'task',
        assignee: (issue.assignee as string | null) || null,
        estimated_minutes: (issue.estimated_minutes as number | null) || null,
        created_at: issue.created_at as string,
        updated_at: issue.updated_at as string,
        closed_at: (issue.closed_at as string | null) || null,
        external_ref: (issue.external_ref as string | null) || null,
        is_ready: isReady,
        blocked_by_count: blockedBy.length,
        acceptance_criteria: (issue.acceptance_criteria as string) || '',
        design: (issue.design as string) || '',
        notes: (issue.notes as string) || '',
        due_at: (issue.due_at as string | null) || null,
        defer_until: (issue.defer_until as string | null) || null,
        labels,
        pinned: readBoolFromMetadata(issue, 'pinned'),
        is_template: readBoolFromMetadata(issue, 'template'),
        ephemeral: issue.ephemeral === true || issue.ephemeral === 1,
        event_kind: (issue.event_kind as string | null) || null,
        actor: (issue.actor as string | null) || null,
        target: (issue.target as string | null) || null,
        payload: (issue.payload as string | null) || null,
        sender: (issue.sender as string | null) || null,
        mol_type: (issue.mol_type as string | null) || null,
        role_type: (issue.role_type as string | null) || null,
        rig: (issue.rig as string | null) || null,
        agent_state: (issue.agent_state as string | null) || null,
        last_activity: (issue.last_activity as string | null) || null,
        hook_bead: (issue.hook_bead as string | null) || null,
        role_bead: (issue.role_bead as string | null) || null,
        await_type: (issue.await_type as string | null) || null,
        await_id: (issue.await_id as string | null) || null,
        timeout_ns: (issue.timeout_ns as number | null) || null,
        waiters: (issue.waiters as string | null) || null,
        parent,
        children: children.length > 0 ? children : undefined,
        blocked_by: blockedBy.length > 0 ? blockedBy : undefined,
        blocks: blocks.length > 0 ? blocks : undefined,
        comments
      };

      cards.push(card);
    }

    const columns: BoardColumn[] = [
      { key: 'ready', title: 'Ready' },
      { key: 'in_progress', title: 'In Progress' },
      { key: 'blocked', title: 'Blocked' },
      { key: 'closed', title: 'Closed' }
    ];

    return { columns, cards };
  }

  /**
   * Create a new issue using bd CLI
   */
  public async createIssue(input: {
    title: string;
    description?: string;
    status?: IssueStatus;
    priority?: number;
    issue_type?: string;
    assignee?: string | null;
    estimated_minutes?: number | null;
    acceptance_criteria?: string;
    design?: string;
    notes?: string;
    external_ref?: string | null;
    due_at?: string | null;
    defer_until?: string | null;
    labels?: string[];
    pinned?: boolean;
    is_template?: boolean;
    ephemeral?: boolean;
    parent_id?: string;
    blocked_by_ids?: string[];
    children_ids?: string[];
  }): Promise<{ id: string }> {
    const title = (input.title ?? '').trim();
    if (!title) {
      throw new Error('Title is required');
    }

    // Validate all string fields to prevent flag injection
    this.validateFlagValue(title, 'title');
    this.validateFlagValue(input.description, 'description');
    this.validateFlagValue(input.issue_type, 'issue_type');
    this.validateFlagValue(input.assignee, 'assignee');
    this.validateFlagValue(input.acceptance_criteria, 'acceptance_criteria');
    this.validateFlagValue(input.design, 'design');
    this.validateFlagValue(input.external_ref, 'external_ref');
    this.validateFlagValue(input.notes, 'notes');
    this.validateFlagValue(input.due_at, 'due_at');
    this.validateFlagValue(input.defer_until, 'defer_until');
    this.validateFlagValue(input.status, 'status');

    // Validate parent and dependency IDs
    if (input.parent_id) {this.validateIssueId(input.parent_id);}
    if (input.blocked_by_ids) {
      input.blocked_by_ids.forEach(id => this.validateIssueId(id));
    }
    if (input.children_ids) {
      input.children_ids.forEach(id => this.validateIssueId(id));
    }

    // Validate labels don't start with '-'
    if (input.labels) {
      input.labels.forEach(label => this.validateFlagValue(label, 'label'));
    }

    // Build bd create command args
    const args = ['create', '--title', title];

    if (input.description) {args.push('--description', input.description);}
    // NOTE: bd create doesn't support --status, issues are always created as "open"
    // If a different status is needed, it must be updated after creation
    if (input.priority !== undefined) {args.push('--priority', String(input.priority));}
    if (input.issue_type) {args.push('--type', input.issue_type);}
    if (input.assignee) {args.push('--assignee', input.assignee);}
    if (input.estimated_minutes !== null && input.estimated_minutes !== undefined) {
      args.push('--estimate', String(input.estimated_minutes));
    }
    if (input.acceptance_criteria) {args.push('--acceptance', input.acceptance_criteria);}
    if (input.design) {args.push('--design', input.design);}
    if (input.notes) {args.push('--notes', input.notes);}
    if (input.external_ref) {args.push('--external-ref', input.external_ref);}
    if (input.due_at) {args.push('--due', input.due_at);}
    if (input.defer_until) {args.push('--defer', input.defer_until);}
    if (input.labels && input.labels.length > 0) {args.push('--labels', input.labels.join(','));}
    if (input.ephemeral) {args.push('--ephemeral');}
    // Note: bd create doesn't support --pinned or --template flags yet
    // These would need to be set after creation if needed
    
    // Build dependencies string for --deps flag
    const deps: string[] = [];
    if (input.parent_id) {
      deps.push(`parent-child:${input.parent_id}`);
    }
    if (input.blocked_by_ids && input.blocked_by_ids.length > 0) {
      for (const blockerId of input.blocked_by_ids) {
        deps.push(`blocks:${blockerId}`);
      }
    }
    if (deps.length > 0) {
      args.push('--deps', deps.join(','));
    }

    args.push('--json');

    try {
      await this.ensureStoreReady();
      const result = await this.execBd(args);

      // Track mutation and invalidate cache
      this.trackMutation();

      // bd create returns the created issue with id
      let issueId: string;
      const resultObj = result as { id?: string } | { id?: string }[] | null;
      if (resultObj && !Array.isArray(resultObj) && resultObj.id) {
        issueId = resultObj.id;
      } else if (resultObj && Array.isArray(resultObj) && resultObj[0]?.id) {
        issueId = resultObj[0].id;
      } else {
        throw new Error('bd create did not return issue id');
      }

      // If a non-default status was requested, update it after creation
      if (input.status && input.status !== 'open') {
        await this.setIssueStatus(issueId, input.status);
      }
      
      // bd >= 1.0 removed the --pinned/--template flags; persist these
      // booleans as structured metadata instead.
      const metadataArgs: string[] = [];
      if (input.pinned) {metadataArgs.push('--set-metadata', 'pinned=true');}
      if (input.is_template) {metadataArgs.push('--set-metadata', 'template=true');}

      if (metadataArgs.length > 0) {
        await this.execBd(['update', issueId, ...metadataArgs]);
        this.trackMutation();
      }

      // Set children (add parent-child relationship from child side)
      if (input.children_ids && input.children_ids.length > 0) {
        for (const childId of input.children_ids) {
          try {
            await this.execBd(['dep', 'add', '--type', 'parent-child', '--', childId, issueId]);
            this.trackMutation();
          } catch (childErr) {
            this.output.appendLine(`[DaemonBeadsAdapter] WARNING: Failed to set parent on child ${childId}: ${childErr}`);
            // Don't fail the whole operation if a child link fails
          }
        }
      }

      return { id: issueId };
    } catch (error) {
      const msg = `Failed to create issue: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  /**
   * Update issue status using bd CLI. `force` overrides bd 1.3's close policy
   * and is only ever sent on an explicit user request. `ifStatus` makes the
   * update a compare-and-set on bd 1.3 (exit 13 when the status has moved on).
   */
  public async setIssueStatus(
    id: string, toStatus: IssueStatus, options: { force?: boolean; ifStatus?: string } = {}
  ): Promise<void> {
    try {
      this.validateIssueId(id);
      if (options.ifStatus !== undefined) { this.validateFlagValue(options.ifStatus, 'ifStatus'); }
      const capabilities = await this.ensureStoreReady();
      const args = ['update', id, '--status', toStatus];
      if (options.force && toStatus === 'closed' && capabilities.closePolicy) { args.push('--force'); }
      if (options.ifStatus && capabilities.ifStatus) { args.push('--if-status', options.ifStatus); }
      await this.execBd(args);

      // Track mutation and invalidate cache
      this.trackMutation();
    } catch (error) {
      const msg = `Failed to update status: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  /**
   * Update issue fields using bd CLI. When the update sets a status, `ifStatus`
   * makes it a compare-and-set on bd 1.3: bd refuses the whole update (exit 13)
   * if the stored status is no longer `ifStatus`.
   */
  public async updateIssue(id: string, updates: {
    title?: string;
    description?: string;
    priority?: number;
    issue_type?: string;
    assignee?: string | null;
    estimated_minutes?: number | null;
    acceptance_criteria?: string;
    design?: string;
    external_ref?: string | null;
    notes?: string;
    due_at?: string | null;
    defer_until?: string | null;
    status?: string;
    pinned?: boolean;
    is_template?: boolean;
    ephemeral?: boolean;
  }, options: { force?: boolean; ifStatus?: string } = {}): Promise<void> {
    this.validateIssueId(id);
    if (options.ifStatus !== undefined) { this.validateFlagValue(options.ifStatus, 'ifStatus'); }

    // Validate all string fields to prevent flag injection
    this.validateFlagValue(updates.title, 'title');
    this.validateFlagValue(updates.description, 'description');
    this.validateFlagValue(updates.issue_type, 'issue_type');
    this.validateFlagValue(updates.assignee, 'assignee');
    this.validateFlagValue(updates.acceptance_criteria, 'acceptance_criteria');
    this.validateFlagValue(updates.design, 'design');
    this.validateFlagValue(updates.external_ref, 'external_ref');
    this.validateFlagValue(updates.notes, 'notes');
    this.validateFlagValue(updates.due_at, 'due_at');
    this.validateFlagValue(updates.defer_until, 'defer_until');
    this.validateFlagValue(updates.status, 'status');

    const args = ['update', id];

    if (updates.title !== undefined) {args.push('--title', updates.title);}
    if (updates.description !== undefined) {args.push('--description', updates.description);}
    if (updates.priority !== undefined) {args.push('--priority', String(updates.priority));}
    if (updates.issue_type !== undefined) {args.push('--type', updates.issue_type);}
    if (updates.assignee !== undefined) {
      if (updates.assignee) {
        args.push('--assignee', updates.assignee);
      } else {
        args.push('--assignee', '');
      }
    }
    if (updates.estimated_minutes !== undefined) {
      args.push('--estimate', String(updates.estimated_minutes || 0));
    }
    if (updates.acceptance_criteria !== undefined) {args.push('--acceptance', updates.acceptance_criteria);}
    if (updates.design !== undefined) {args.push('--design', updates.design);}
    if (updates.external_ref !== undefined) {
      if (updates.external_ref) {
        args.push('--external-ref', updates.external_ref);
      }
    }
    if (updates.notes !== undefined) {args.push('--notes', updates.notes);}
    if (updates.due_at !== undefined) {
      if (updates.due_at) {
        args.push('--due', updates.due_at);
      }
    }
    if (updates.defer_until !== undefined) {
      if (updates.defer_until) {
        args.push('--defer', updates.defer_until);
      }
    }
    if (updates.status !== undefined) {args.push('--status', updates.status);}

    // bd >= 1.0 has no --pinned/--template flags; these live in issue metadata,
    // matching how createIssue persists them and how readBoolFromMetadata reads
    // them back. Unset rather than writing false, so no stale keys accumulate.
    if (updates.pinned !== undefined) {
      args.push(...(updates.pinned
        ? ['--set-metadata', 'pinned=true']
        : ['--unset-metadata', 'pinned']));
    }
    if (updates.is_template !== undefined) {
      args.push(...(updates.is_template
        ? ['--set-metadata', 'template=true']
        : ['--unset-metadata', 'template']));
    }
    // 'update <id>' with no flags is a no-op call; only run it if something set one.
    if (args.length > 2) {
      try {
        const capabilities = await this.ensureStoreReady();
        if (options.force && updates.status === 'closed' && capabilities.closePolicy) { args.push('--force'); }
        if (options.ifStatus && updates.status !== undefined && capabilities.ifStatus) { args.push('--if-status', options.ifStatus); }
        await this.execBd(args);

        // Track mutation and invalidate cache
        this.trackMutation();
      } catch (error) {
        const msg = `Failed to update issue: ${error instanceof Error ? error.message : String(error)}`;
        this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
        throw new Error(msg, { cause: error });
      }
    }

    // ephemeral is a first-class bd field rather than metadata, toggled with
    // --ephemeral and its documented inverse --persistent.
    //
    // It goes in a separate bd call on purpose. bd's wisp demotion path can fail
    // inside bd itself - observed as "Unknown column 'id' in 'wisp_dependencies'"
    // on one long-lived database, while a freshly initialised one handles the same
    // operation fine. Whether that column is missing because of an upstream schema
    // bug or because of past manual recovery on that particular database is not
    // established, so treat it as "bd can fail here", not as a known defect.
    //
    // Either way the split is what matters: bundled into the call above, any
    // bd-side failure on this flag would discard every other field in the save.
    if (updates.ephemeral !== undefined) {
      try {
        if (args.length <= 2) { await this.ensureStoreReady(); }
        await this.execBd(['update', id, updates.ephemeral ? '--ephemeral' : '--persistent']);
        this.trackMutation();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const msg = `Ephemeral could not be changed (all other fields saved): ${detail}`;
        this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
        throw new Error(msg, { cause: error });
      }
    }
  }

  /**
   * Add a comment to an issue
   */
  public async addComment(issueId: string, text: string, author: string): Promise<void> {
    try {
      this.validateIssueId(issueId);

      // Validate author doesn't start with '-' to prevent flag injection
      if (author.startsWith('-')) {
        throw new Error('Author name cannot start with hyphen');
      }

      // Use '--' separator before user-controlled text to prevent flag injection
      // bd comments add expects text as positional argument, not --text flag
      await this.ensureStoreReady();
      await this.execBd(['comments', 'add', issueId, '--author', author, '--', text]);

      // Track mutation and invalidate cache
      this.trackMutation();
    } catch (error) {
      const msg = `Failed to add comment: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  /**
   * Add a label to an issue
   */
  public async addLabel(issueId: string, label: string): Promise<void> {
    try {
      this.validateIssueId(issueId);

      // Use '--' separator before user-controlled label to prevent flag injection
      await this.ensureStoreReady();
      await this.execBd(['label', 'add', issueId, '--', label]);

      // Track mutation and invalidate cache
      this.trackMutation();
    } catch (error) {
      const msg = `Failed to add label: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  /**
   * Remove a label from an issue
   */
  public async removeLabel(issueId: string, label: string): Promise<void> {
    try {
      this.validateIssueId(issueId);

      // Use '--' separator before user-controlled label to prevent flag injection
      await this.ensureStoreReady();
      await this.execBd(['label', 'remove', issueId, '--', label]);

      // Track mutation and invalidate cache
      this.trackMutation();
    } catch (error) {
      const msg = `Failed to remove label: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  /**
   * Add a dependency between issues
   */
  public async addDependency(issueId: string, dependsOnId: string, type: 'parent-child' | 'blocks' = 'blocks'): Promise<void> {
    try {
      this.validateIssueId(issueId);
      this.validateIssueId(dependsOnId);

      // Validate type is one of the allowed values to prevent injection
      if (type !== 'parent-child' && type !== 'blocks') {
        throw new Error('Invalid dependency type');
      }

      // bd treats everything after '--' as positional; keep flags before it.
      await this.ensureStoreReady();
      await this.execBd(['dep', 'add', '--type', type, '--', issueId, dependsOnId]);

      // Track mutation and invalidate cache
      this.trackMutation();
    } catch (error) {
      const msg = `Failed to add dependency: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  /**
   * Remove a dependency between issues
   */
  public async removeDependency(issueId: string, dependsOnId: string): Promise<void> {
    try {
      this.validateIssueId(issueId);
      this.validateIssueId(dependsOnId);

      // Use '--' separator before issue IDs for defense in depth
      await this.ensureStoreReady();
      await this.execBd(['dep', 'remove', '--', issueId, dependsOnId]);

      // Track mutation and invalidate cache
      this.trackMutation();
    } catch (error) {
      const msg = `Failed to remove dependency: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }
  /**
   * bd 1.3 claim leases. bd itself refuses to claim, heartbeat or release a
   * claim another actor holds, so none of these pass --force.
   */
  private async runLeaseCommand(id: string, args: string[], failure: string): Promise<void> {
    try {
      this.validateIssueId(id);
      const capabilities = await this.ensureStoreReady();
      if (!capabilities.leases) { throw new Error('Claim leases need bd 1.3.0 or later.'); }
      await this.execBd(args);
      this.trackMutation();
    } catch (error) {
      const msg = `${failure}: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }

  public claimIssue(id: string): Promise<void> {
    return this.runLeaseCommand(id, ['update', '--claim', '--', id], 'Failed to claim issue');
  }

  public unclaimIssue(id: string): Promise<void> {
    return this.runLeaseCommand(id, ['unclaim', '--', id], 'Failed to release claim');
  }

  public heartbeatIssue(id: string): Promise<void> {
    return this.runLeaseCommand(id, ['heartbeat', '--', id], 'Failed to extend lease');
  }

  /** Returns how many claims bd reclaimed. `olderThan` is a bd duration such as 30m or 4h. */
  public async reclaimStaleClaims(olderThan: string): Promise<number> {
    try {
      if (!/^\d{1,4}[mh]$/.test(olderThan)) { throw new Error(`Invalid reclaim window: ${olderThan}`); }
      const capabilities = await this.ensureStoreReady();
      if (!capabilities.leases) { throw new Error('Claim leases need bd 1.3.0 or later.'); }
      const result = await this.execBd(['reclaim', '--older-than', olderThan, '--json']);
      this.trackMutation();
      const count = (result as { count?: unknown } | null)?.count;
      return typeof count === 'number' ? count : 0;
    } catch (error) {
      const msg = `Failed to reclaim stale claims: ${error instanceof Error ? error.message : String(error)}`;
      this.output.appendLine(`[DaemonBeadsAdapter] ERROR: ${msg}`);
      throw new Error(msg, { cause: error });
    }
  }


  /**
   * Update the workspace root path (for switching repositories)
   * @param newWorkspaceRoot New workspace root path
   */
  public setWorkspaceRoot(newWorkspaceRoot: string): void {
    if (!newWorkspaceRoot || typeof newWorkspaceRoot !== 'string') {
      throw new Error('Invalid workspace root: must be a non-empty string');
    }
    if (newWorkspaceRoot.includes('..')) {
      throw new Error('Invalid workspace root: path traversal sequences not allowed');
    }
    // eslint-disable-next-line no-control-regex
    if (/[\0-\x1F\x7F]/.test(newWorkspaceRoot)) {
      throw new Error('Invalid workspace root: path contains control characters');
    }
    const rootChanged = this.workspaceRoot !== newWorkspaceRoot;
    this.workspaceRoot = newWorkspaceRoot;
    this.columnDataCache.clear();
    if (rootChanged) {
      this.readyIds = undefined;
      this.blockerCounts = undefined;
      this.lastCapabilities = undefined;
      this.storeOpenedKey = undefined;
      this.storeCheckInFlight = undefined;
      this.versionCache = undefined;
    }
    this.output.appendLine(`[DaemonBeadsAdapter] Workspace root changed to: ${newWorkspaceRoot}`);
    // Reset circuit breaker state for new repository
    this.circuitBreakerState = 'CLOSED';
    this.consecutiveFailures = 0;
    this.cancelCircuitRecovery();
  }

  /**
   * Cleanup resources
   */
  public dispose(): void {
    this.cancelCircuitRecovery();
    this.output.appendLine('[DaemonBeadsAdapter] Disposed');
  }
}
