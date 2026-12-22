export type EntryMode = 'sidecar-aux' | 'mcp-global';
export type ThemeMode = 'dark' | 'light';

export interface PingPayload {
  ok: boolean;
  plugin: string;
  version: string;
  entry: string;
  serverTime: string;
  nodeVersion: string;
  sqliteAvailable: boolean;
  rssMb: number;
  conversationId: string | null;
  workspaceUris: string[];
  dataDir: string;
  dataSources: {
    summariesDb: boolean;
    brainDir: boolean;
    conversationsDir: boolean;
  };
}

export interface TransportState {
  mode: EntryMode;
  connected: boolean;
  theme: ThemeMode;
  hostCssSynced: boolean;
  conversationId: string | null;
  workspaceUris: string[];
  capabilities: string[];
  initialPayload: PingPayload | null;
  error: string | null;
}

export interface InvokeOptions {
  ifNoneMatch?: string;
}

export interface PrismTransport {
  readonly mode: EntryMode;
  connect(): Promise<TransportState>;
  invoke<T = unknown>(
    route: string,
    params?: Record<string, unknown>,
    options?: InvokeOptions,
  ): Promise<T>;
  openFileInHost?(absPath: string): Promise<boolean>;
  subscribe(listener: (state: TransportState) => void): () => void;
  getState(): TransportState;
}
