export interface ContextBands {
  system: number;
  tools: number;
  user: number;
  injected: number;
  assistant: number;
  toolIo: number;
}

export interface MilestoneItem {
  stepIndex: number;
  turn: number;
  kind: 'checkpoint' | 'model' | 'subagent' | 'error';
  label: string;
}

export interface TimelinePoint {
  callIndex: number;
  stepIndex: number;
  turn: number;
  createdAt: string;
  model: string;
  requestedModel?: string;
  responseModel?: string;
  responseModelFull?: string;
  modelEnum?: number | null;
  serviceTier?: string;
  routingKind?: 'matched' | 'variant' | 'mismatch' | 'unknown';
  routingBadge?: string;
  modelDisplayName: string;
  modelColor: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  contextTotal: number;
  maxContextTokens?: number | null;
  modelReferenceMaxContextTokens?: number | null;
  modelReferenceLabel?: string | null;
  hasActualUsage?: boolean;
  deltaContext: number;
  outputTokens: number;
  thinkingOutputTokens: number;
  responseOutputTokens: number;
  cacheHitRate: number | null;
  ttftMs: number;
  streamingMs: number;
  totalModelMs: number;
  tps: number;
  isBufferedTail?: boolean;
  rateStatus?: 'ok' | 'unreliable' | 'missing';
  rateReasons?: string[];
  retryCount?: number;
  errorKind?: string;
  toolCalls: string[];
  bands: ContextBands;
  milestones: MilestoneItem[];
  summary: {
    user: string;
    inLabel: string;
    response: string;
  };
}

export interface SessionAlertWait {
  active: boolean;
  kind: 'first_token' | 'tool' | 'stream_silent' | null;
  elapsedSec: number;
  thresholdSec: number;
}

export interface SessionAlertError {
  stepIndex: number;
  turn: number;
  kind: string;
  subkind?: string;
  retryCount: number;
  retryAfterSec: number | null;
  occurredAtMs: number;
  snippet?: string;
}

export interface HostSafetySummary {
  available?: boolean;
  scannedFiles?: number;
  scannedAt?: string;
  windowMs?: number;
  safetyTriggerCount: number;
  stage2Count?: number;
  stage3Count?: number;
  toolSafetyCount?: number;
  safetyRateLimitCount: number;
  hostRateLimitCount: number;
  recentEvents?: Array<{
    kind: string;
    tsMs: number;
    tag: string;
    correlatedWithSafety: boolean;
    skipped: boolean;
    parentFailed: boolean;
    snippet: string;
  }>;
}

export interface SessionAlertSlow {
  stepIndex: number;
  turn: number;
  kind: 'first_token' | 'tool';
  durationSec: number;
  thresholdSec: number;
}

export interface SessionAlertsData {
  hasAlert: boolean;
  wait: SessionAlertWait | null;
  errors: SessionAlertError[];
  slowRequests?: SessionAlertSlow[];
  safety?: HostSafetySummary;
}

export interface CacheHealthData {
  sessionHitRate: number | null;
  latestHitRate: number | null;
  tier: 'hot' | 'warm' | 'cold' | null;
  firstHitRate: number | null;
  coldStartRecovered: boolean;
  measuredRequests: number;
  turnTrajectory: Array<{ turn: number; hitRate: number; requests: number }>;
}

export interface SessionDetailData {
  found: boolean;
  conversationId: string;
  title: string;
  reason?: string;
  workspaceName?: string;
  workspacePath?: string;
  status?: string;
  lastModifiedMs?: number;
  lsEnriched?: boolean;
  exactOutputSplit?: boolean;
  contextStats?: {
    turns: number;
    steps: number;
    plannerCalls: number;
    currentModel: string;
    modelColor: string;
    modelSwitches: Array<{ stepIndex: number; turn: number; from: string; to: string; createdAt: string }>;
    currentContextTokens: number | null;
    peakContextTokens: number;
    maxContextTokens: number | null;
    maxContextTokensSource?: 'host' | 'unknown';
    modelReferenceMaxContextTokens?: number | null;
    modelReferenceLabel?: string | null;
    pressurePct: number | null;
    postCompaction?: boolean;
    compactedPending?: boolean;
    preCompactUsedTokens?: number | null;
    preCompactPressurePct?: number | null;
    mediaCount: number;
    fileReads: number;
    fileWrites: number;
    fileSearches: number;
    commandCount: number;
    hasFamily: boolean;
    subagentCount: number;
    routingKind?: 'matched' | 'variant' | 'mismatch' | 'unknown';
    routingBadge?: string;
    variantSwitched?: boolean;
    responseModelSummary?: {
      total: number;
      matched: number;
      variant: number;
      mismatch: number;
      unknown: number;
      variantSwitched: boolean;
      breakdown: Array<{ model: string; count: number }>;
    };
  };
  tokenStats?: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    outputTokens: number;
    thinkingOutputTokens: number;
    responseOutputTokens: number;
    totalTokens: number;
    cacheHitRate: number | null;
    latestCacheHitRate?: number | null;
    cacheSavedTokens: number;
    costUsd: number;
    pricedTokens?: number;
    unpricedTokens?: number;
    overrideTokens?: number;
  };
  delegatedTotals?: DelegatedTaskTotals | null;
  timingStats?: {
    activeMs: number;
    ttftTotalMs: number;
    streamingTotalMs: number;
    toolTotalMs: number;
    toolCumulativeMs?: number;
    gapMs: number;
    medianTtftMs: number;
    avgTtftMs?: number | null;
    p50TtftMs?: number | null;
    p90TtftMs?: number | null;
    lastTtftMs?: number | null;
    genuineTtftCount?: number;
    bufferedTtftCount?: number;
    ttftBasis?: 'genuine' | 'buffered' | 'none';
    rateVersion?: number;
    medianTps: number;
    avgTps?: number;
    latestTps?: number | null;
    peakTps?: number;
    latestRateStatus?: 'ok' | 'unreliable' | 'missing';
    excludedRateCount?: number;
    rateBasis?: 'response' | 'all-output';
    timingReasons?: Record<string, number>;
  };
  currentWindow?: {
    totalTokens: number | null;
    maxContextTokens: number | null;
    maxContextTokensSource?: 'host' | 'unknown';
    modelReferenceMaxContextTokens?: number | null;
    modelReferenceLabel?: string | null;
    pressurePct: number | null;
    bands: ContextBands;
    source?: 'host' | 'estimate';
    hostGroups?: Array<{ id: string; name: string; tokens: number }> | null;
    postCompaction?: boolean;
    compactedPending?: boolean;
    preCompactUsedTokens?: number | null;
    preCompactPressurePct?: number | null;
    approximate: boolean;
  };
  promptAuditSummary?: {
    available: boolean;
    systemPromptTokens: number;
    toolSchemaTokens: number;
    toolCount: number;
  };
  alerts?: SessionAlertsData;
  cacheHealth?: CacheHealthData;
  timeline?: TimelinePoint[];
  milestones?: MilestoneItem[];
}

export interface BrowserItem {
  id: string;
  stepIndex: number;
  turn: number;
  category: 'user' | 'injected' | 'skill' | 'assistant' | 'tool_result' | 'event';
  badge: string;
  title: string;
  timestamp: string;
  tokens: number;
  preview: string;
  hasMore: boolean;
  model?: string;
  hasThinking?: boolean;
  hasTools?: boolean;
  hasAnswer?: boolean;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  thinkingPreview?: string;
  toolName?: string | null;
  toolArgs?: Record<string, unknown> | null;
  durationMs?: number | null;
  exitCode?: number | null;
}

export interface SessionStepsData {
  found: boolean;
  conversationId: string;
  upToStep: number | null;
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  maxTurn: number;
  currentTurnDeltaTokens: number;
  previousTurnsTokens: number;
  categories: Record<string, { count: number; tokens: number }>;
  dnaSegments: Array<{
    id: string;
    stepIndex: number;
    turn: number;
    category: string;
    label: string;
    tokens: number;
  }>;
  items: BrowserItem[];
}

export interface StepFullData {
  found: boolean;
  stepIndex?: number;
  type?: string;
  turn?: number;
  toolName?: string | null;
  toolArgs?: Record<string, unknown> | null;
  thinking?: string | null;
  reply?: string | null;
  content?: string | null;
  error?: string | null;
}

export interface PromptAuditData {
  conversationId: string;
  available: boolean;
  reason?: string | null;
  note?: string;
  genMetadataIndex?: number;
  totalGenRows?: number;
  responseModel?: string;
  modelDisplayName?: string;
  blobBytes?: number;
  systemPromptChars?: number;
  systemPromptTokens?: number;
  toolCount?: number;
  toolSchemaTokens?: number;
  totalFixedTokens?: number;
  systemSections?: Array<{ name: string; chars: number; tokens: number; preview: string }>;
  rulesBreakdown?: Array<{
    id: string;
    label: string;
    sourcePath: string | null;
    scope: string;
    chars: number;
    tokens: number;
    preview: string;
  }>;
  skillsBreakdown?: Array<{ name: string; path: string; description: string; chars: number; tokens: number }>;
  mcpServersBreakdown?: Array<{
    serverName: string;
    eagerCount: number;
    lazyCount: number;
    eager: string[];
    lazy: string[];
    chars: number;
    tokens: number;
  }>;
  toolGroups?: Array<{
    group: string;
    kind: string;
    count: number;
    tokens: number;
    chars: number;
    tools: Array<{
      name: string;
      kind: string;
      group: string;
      chars: number;
      tokens: number;
      descriptionPreview: string;
      schemaChars: number;
    }>;
  }>;
  hostTokenBase?: {
    available: boolean;
    source: string;
    totalTokens: number;
    groups: Array<{
      id: string;
      name: string;
      tokens: number;
      count: number;
      items: Array<{ name: string; tokens: number }>;
    }>;
  } | null;
}

export interface FileActivityItem {
  path: string;
  basename: string;
  dir: string;
  reads: number;
  writes: number;
  edits: number;
  searches: number;
  totalOps: number;
  addedLines: number;
  removedLines: number;
  lastStepIndex: number;
  events: Array<{
    stepIndex: number;
    turn: number;
    toolName: string;
    kind: 'read' | 'write' | 'edit' | 'search';
    timestamp: string;
    detail: string;
    addedLines: number;
    removedLines: number;
  }>;
}

export interface CommandItem {
  stepIndex: number;
  plannerStepIndex: number;
  turn: number;
  timestamp: string;
  commandLine: string;
  summary: string;
  program: string;
  exitCode: number | null;
  status: 'success' | 'failed' | 'background' | 'unknown';
  durationMs: number | null;
  outputPreview: string;
  outputChars: number;
}

export interface SessionActivityData {
  conversationId: string;
  files: FileActivityItem[];
  fileTotals: {
    totalFiles: number;
    reads: number;
    writes: number;
    edits: number;
    searches: number;
    addedLines: number;
    removedLines: number;
  };
  commands: CommandItem[];
  commandPrograms: Array<{ program: string; count: number }>;
  commandTotals: {
    total: number;
    succeeded: number;
    failed: number;
    unknown: number;
    totalDurationMs: number;
  };
}

export interface UsageTotalsBucket {
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCallCount: number;
}

export interface DelegatedTaskTotals {
  self: UsageTotalsBucket;
  subagents: UsageTotalsBucket & { count: number; loadedCount: number };
  combined: UsageTotalsBucket & { truncated: boolean };
}

export interface FleetNode {
  conversationId: string;
  title: string;
  agentName: string;
  status: string;
  treeDepth: number;
  stepCount: number;
  lastModifiedMs: number;
  lastModel: string;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  costUsd?: number;
  activeMs: number;
  toolCallCount: number;
  isCurrent: boolean;
  children?: FleetNode[];
}

export interface SessionFleetData {
  conversationId: string;
  rootId: string;
  memberCount: number;
  totalTokens: number;
  totalCostUsd?: number;
  totalToolCalls: number;
  delegatedTotals?: DelegatedTaskTotals;
  root: FleetNode | null;
  members: FleetNode[];
  swarm: {
    active: boolean;
    members: Array<Record<string, unknown>>;
    messages: Array<Record<string, unknown>>;
    files: Array<{ name: string; sizeBytes: number }>;
  };
}

export interface OverviewSessionCard {
  conversationId: string;
  source?: 'desktop' | 'cli';
  retained?: boolean;
  title: string;
  workspaceName: string;
  workspacePath: string;
  status: string;
  lastModifiedMs: number;
  lastModel: string;
  modelDisplayName: string;
  modelFamily: string;
  modelColor: string;
  turns: number;
  steps: number;
  calls: number;
  toolCalls: number;
  checkpoints: number;
  errors: number;
  subagentCount: number;
  peakContext: number;
  maxContextTokens: number | null;
  maxContextTokensSource?: 'host' | 'unknown';
  modelReferenceMaxContextTokens?: number | null;
  modelReferenceLabel?: string | null;
  peakContextPct?: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  costUsd: number;
  pricedTokens?: number;
  unpricedTokens?: number;
  overrideTokens?: number;
  activeMs: number;
}

export interface WeeklyQuotaWindowMeta {
  startAt: number;
  endAt: number;
  resetAt: string;
  source: 'live' | 'recorded' | 'estimated';
}

export interface OverviewData {
  range: 'today' | '7d' | '30d' | 'weeklyQuota' | 'all';
  weeklyWindow?: WeeklyQuotaWindowMeta | null;
  filters: {
    date: string | null;
    tool: string | null;
    skill: string | null;
    command: string | null;
    workspace: string | null;
    source?: 'all' | 'desktop' | 'cli';
    query: string | null;
    sort: 'recent' | 'tokens' | 'peak';
  };
  sourceCounts?: {
    desktop: number;
    cli: number;
  };
  syncStats: {
    scanned: number;
    reindexed: number;
    incrementalAppended?: number;
    skipped: number;
    removed: number;
    retained?: number;
    durationMs: number;
  };
  kpi: {
    sessions: number;
    mainSessions?: number;
    subagentSessions?: number;
    activeDays?: number;
    turns: number;
    calls: number;
    toolCalls: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    outputTokens: number;
    totalTokens: number;
    mainTokens?: number;
    subagentTokens?: number;
    cacheHitRate: number | null;
    cacheSavedTokens: number;
    activeMs: number;
    costUsd: number;
    pricedTokens?: number;
    unpricedTokens?: number;
    overrideTokens?: number;
    checkpoints: number;
    errors: number;
  };
  dailySeries: Array<{
    date: string;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    outputTokens: number;
    calls: number;
    turns: number;
    sessions?: number;
    costUsd: number;
  }>;
  heatmap: Array<{ date: string; tokens: number; calls: number; turns: number; sessions?: number }>;
  punchCard?: {
    slots: Array<{ dow: number; slot: number; tokens: number; calls: number }>;
    maxTokens: number;
    totalActiveSlots: number;
    peak: { dow: number; slot: number; tokens: number; calls: number } | null;
  };
  models: Array<{
    model: string;
    displayName: string;
    family: string;
    symbol: string;
    color: string;
    calls: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    outputTokens: number;
    costUsd: number;
  }>;
  topTools: Array<{ name: string; kind: string; server: string | null; count: number; sessions: number }>;
  topSkills: Array<{ name: string; count: number; sessions: number }>;
  topCommands: Array<{ name: string; count: number; sessions: number }>;
  workspaces: Array<{ name: string; count: number }>;
  sessions: OverviewSessionCard[];
  totalMatchingSessions: number;
  hostDiagnostics?: HostSafetySummary | null;
}

export interface QuotaWindowCalibration {
  calibrated: boolean;
  bouncePending?: boolean;
  estimatedFullUsd: number | null;
  estimatedFullTokens: number | null;
  remainingUsd: number | null;
  remainingTokens: number | null;
  space: 'usd' | 'tokens' | null;
  burnRatePctPerHour: number | null;
  etaDepletionMs: number | null;
  etaDepletionAt: string | null;
  depletesBeforeReset: boolean;
}

export interface QuotaWindowProjection {
  remainingPct: number | null;
  resetInMs: number | null;
  projectedRemainingPct: number | null;
  projectedBurnPct: number;
  pace: 'comfortable' | 'tight' | 'runs_out_early' | 'depleted' | null;
}

export interface QuotaWindowInfo {
  available: boolean;
  reason?: string;
  id?: string;
  remaining?: number | null;
  amount?: number | null;
  resetAt?: string | null;
  expired?: boolean;
  disabled?: boolean;
  description?: string;
  calibration?: QuotaWindowCalibration;
  projection?: QuotaWindowProjection;
}

export interface QuotaGroupData {
  id: string;
  name: string;
  description?: string;
  family?: string;
  windows: {
    '5h'?: QuotaWindowInfo;
    weekly?: QuotaWindowInfo;
  };
}

export interface QuotaSummaryData {
  available: boolean;
  source?: string;
  fetchedAt?: string;
  groups: QuotaGroupData[];
}

export interface QuotaCycleSlice {
  startAt: number;
  endAt: number;
  tokens: number;
  requests: number;
  costUsd: number;
  byModel: Record<string, { tokens: number; requests: number; costUsd: number }>;
}

export interface QuotaCycleModel {
  model: string;
  modelDisplayName: string;
  familyColor: string;
  tokens: number;
  sharePct: number;
  requests: number;
  costUsd: number;
  cacheHitRate: number | null;
}

export interface QuotaCycleData {
  available: boolean;
  reason?: string;
  windowKind: '5h' | 'weekly';
  group: { id: string; name: string; family: string } | null;
  source: 'live' | 'recorded' | 'estimated';
  cycle: {
    startAt: number;
    endAt: number;
    resetAt: string;
    remainingFraction?: number | null;
    idle?: boolean;
  } | null;
  canPrev: boolean;
  canNext: boolean;
  slices: QuotaCycleSlice[];
  models: QuotaCycleModel[];
  totals: {
    tokens: number;
    requests: number;
    costUsd: number;
    cachedTokens: number;
    cacheHitRate: number | null;
    pricedTokens: number;
    unpricedTokens: number;
  };
  comparison?: { prevTotalTokens: number; prevCostUsd: number } | null;
}

export type RequestCacheTier = 'hot' | 'warm' | 'miss';

export interface RequestLogRow {
  conversationId: string;
  stepIndex: number;
  source: 'desktop' | 'cli';
  turn: number;
  createdMs: number;
  model: string;
  modelDisplayName: string;
  responseModel?: string;
  responseModelFull?: string;
  routingKind?: 'matched' | 'variant' | 'mismatch' | 'unknown';
  routingBadge?: string;
  serviceTier?: string;
  isBufferedTail?: boolean;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  thinkingOutputTokens: number;
  responseOutputTokens: number;
  cacheHitRate: number | null;
  cacheTier: RequestCacheTier | null;
  ttftMs: number | null;
  streamingMs: number | null;
  totalMs: number | null;
  totalMsEstimated?: boolean;
  overallTps: number | null;
  streamingTps: number | null;
  rateStatus: string;
  rateReasons?: string[];
  costUsd: number;
  pricingSource: string;
  retryCount: number;
  errorKind: string;
}

export interface RequestLogSummary {
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  costUsd: number;
  pricedTokens: number;
  unpricedTokens?: number;
  fallbackTokens: number;
  overrideTokens: number;
  avgTtftMs: number | null;
  p50TtftMs?: number | null;
  p90TtftMs?: number | null;
  genuineTtftCount?: number;
  bufferedTtftCount?: number;
  ttftBasis?: 'genuine' | 'buffered' | 'none';
  avgTps: number | null;
  variantCount?: number;
  mismatchCount?: number;
}

export interface RequestLogResponse {
  rows: RequestLogRow[];
  total: number;
  page: number;
  pageSize: number;
  summary: RequestLogSummary;
  availableModels: Array<{ model: string; displayName: string }>;
  weeklyWindow?: WeeklyQuotaWindowMeta | null;
}

export interface PricingRates {
  input: number;
  cacheRead?: number;
  cacheWrite?: number;
  output: number;
}

export interface PricingOverrideEntry extends PricingRates {
  cacheRead: number;
  cacheWrite: number;
  longAt?: number;
  long?: PricingRates;
}

export interface PricingCatalogModel {
  key: string;
  canonicalKey: string;
  displayName: string;
  family: string;
  familyColor?: string;
  rates: PricingRates;
  source: 'override' | 'official' | 'fallback';
  longAt?: number | null;
  long?: PricingRates | null;
  note?: string | null;
  schedules?: Array<{ before?: string; from?: string; note: string }>;
}

export interface PricingCatalogData {
  overrides: Record<string, PricingOverrideEntry>;
  models: PricingCatalogModel[];
  updatedAt: string | null;
}
