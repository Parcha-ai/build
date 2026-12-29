import { contextBridge, ipcRenderer, IpcRendererEvent, webUtils } from 'electron';
import { IPC_CHANNELS } from '../shared/constants/channels';
import type {
  Session,
  GitHubRepo,
  GitHubUser,
  Commit,
  FileChange,
  GitIdentity,
  OwnerGitAction,
  OwnerGitResult,
  GitStatus,
  Branch,
  ChatMessage,
  AppSettings,
  DOMElementContext,
  TranscriptionResult,
  TTSRequest,
  AudioSettings,
  SSHConfig,
  SavedSSHConfig,
  RemoteWorktreeConfig,
  RemoteProfile,
  SSHResumeCandidate,
  DownloadSessionConfig,
  MCPServerInfo,
  MarketplaceMCPServer,
  PopularMarketplace,
  PluginMarketplace,
  InstalledPlugin,
  MarketplacePlugin,
  OpenClawConfig,
  AgentRunServer,
  AgentRunSnapshot,
  SandboxState,
  AgentRunCreateSessionInput,
  FocusTask,
  GoogleCalendarEvent,
  LegacyCalendarPomodoroState,
  PomodoroState,
  PullRequestStatusResult,
  BoardPullRequestResult,
  BrowserChatInsertPayload,
  ArcBrowserProfile,
  ArcCookieImportResult,
  ArcSyncResult,
  ArcSyncState,
  BrowserFillCredentialsRequest,
  BrowserFillCredentialsResult,
  OnePasswordListResult,
  OnePasswordStatus,
  RealtimeVoiceSessionRequest,
  RealtimeVoiceSessionResult,
  LiveVoiceSessionRequest,
  LiveVoiceSessionResult,
  RealtimeVoiceConfiguration,
  RealtimeVoiceRoutingLog,
  RemoteVoiceDeploymentStatus,
  VoiceMemoryAppendRequest,
  VoiceMemoryEntry,
  VoiceMemorySnapshot,
  ParableSubscriptionStatus,
  ParableAuthRunState,
  ParableVendor,
  PomodoroStartRequest,
  PomodoroUIRequest,
  RomaStatus,
  ManagedJobRoom,
  JobRoomEntryType,
} from '../shared/types';
import type { RomaTask } from '../shared/utils/roma-mapping';
import type { DotState } from '../shared/types/dot';
import { WORKSPACE_CHANNELS } from '../shared/types/workspace';
import type {
  WorkspaceSnapshot,
  DiscoveredSshHost,
  Machine,
  MachineDraft,
  MachineStatus,
  Project,
  RemoteDirEntry,
  CreateChatInProjectOptions,
  StartCaptainOptions,
  AgentBusLogEntry,
  ChatBranchList,
} from '../shared/types/workspace';

// Dev instance name from environment variable (set by scripts/dev.sh)
const DEV_INSTANCE_NAME = process.env.DEV_INSTANCE_NAME || null;

type ProviderStatus = {
  installed?: boolean;
  loggedIn: boolean;
  method?: 'cli' | 'apiKey' | 'chatgpt';
  detail?: string;
  path?: string | null;
  version?: string | null;
  installCommand?: string;
  docsUrl?: string;
};

type RemoteCliCapabilities = {
  claude: boolean;
  codex: boolean;
  cursor: boolean;
  antigravity: boolean;
  opencode: boolean;
  prime: boolean;
};

type RemoteCliSetupCommand = {
  harness: keyof RemoteCliCapabilities;
  label: string;
  command: string;
  docsUrl: string;
};

// Type-safe API for renderer process
const electronAPI = {
  // Path on disk of a dropped or picked file ('' when it has none, e.g. dragged from a web page).
  files: {
    pathFor: (file: File): string => {
      try {
        return webUtils.getPathForFile(file) || '';
      } catch {
        return '';
      }
    },
  },
  // App info
  devInstanceName: DEV_INSTANCE_NAME,

  // Auth
  auth: {
    login: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOGIN),
    logout: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOGOUT),
    getUser: (): Promise<GitHubUser | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_USER),
    getRepos: (): Promise<GitHubRepo[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_REPOS),
    checkProviders: (): Promise<{
      claude: ProviderStatus;
      codex: ProviderStatus;
      cursor: ProviderStatus;
      antigravity: ProviderStatus;
      opencode: ProviderStatus;
      prime: ProviderStatus;
    }> => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CHECK_PROVIDERS),
    setupProvider: (provider: 'prime'): Promise<{ success: boolean; output: string; status: ProviderStatus }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_SETUP_PROVIDER, provider),
    antigravitySignIn: {
      start: (machineId?: string): Promise<{ ok: true; loginId?: string; url?: string; alreadySignedIn?: boolean } | { ok: false; error: string }> =>
        ipcRenderer.invoke(IPC_CHANNELS.ANTIGRAVITY_SIGNIN_START, machineId),
      submit: (loginId: string, code: string): Promise<{ ok: true; signedIn: boolean; installed: boolean; detail?: string } | { ok: false; error: string }> =>
        ipcRenderer.invoke(IPC_CHANNELS.ANTIGRAVITY_SIGNIN_SUBMIT, loginId, code),
      cancel: (loginId: string): Promise<{ ok: true }> => ipcRenderer.invoke(IPC_CHANNELS.ANTIGRAVITY_SIGNIN_CANCEL, loginId),
      status: (machineId?: string): Promise<{ ok: true; signedIn: boolean; installed: boolean; detail?: string } | { ok: false; error: string }> =>
        ipcRenderer.invoke(IPC_CHANNELS.ANTIGRAVITY_SIGNIN_STATUS, machineId),
    },
    onOAuthCallback: (callback: (data: { code: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { code: string }) => callback(data);
      ipcRenderer.on('auth:oauth-callback', handler);
      return () => ipcRenderer.removeListener('auth:oauth-callback', handler);
    },
  },

  parable: {
    getStatus: (): Promise<ParableSubscriptionStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.PARABLE_GET_STATUS),
    getSetupCommand: (vendors: ParableVendor[], buildProxy = true): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.PARABLE_GET_SETUP_COMMAND, vendors, buildProxy),
    startSetup: (vendors: ParableVendor[]): Promise<ParableAuthRunState> =>
      ipcRenderer.invoke(IPC_CHANNELS.PARABLE_SETUP_START, vendors),
    startAuth: (vendor: ParableVendor): Promise<ParableAuthRunState> =>
      ipcRenderer.invoke(IPC_CHANNELS.PARABLE_AUTH_START, vendor),
    cancelAuth: (): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.PARABLE_AUTH_CANCEL),
    getAuthRun: (): Promise<ParableAuthRunState> =>
      ipcRenderer.invoke(IPC_CHANNELS.PARABLE_AUTH_GET_RUN),
    onAuthEvent: (callback: (state: ParableAuthRunState) => void) => {
      const handler = (_: IpcRendererEvent, state: ParableAuthRunState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.PARABLE_AUTH_EVENT, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.PARABLE_AUTH_EVENT, handler);
      };
    },
    getConfig: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.PARABLE_CONFIG_GET),
    setConfig: (content: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.PARABLE_CONFIG_SET, content),
    getConfigData: (): Promise<Record<string, any>> => ipcRenderer.invoke(IPC_CHANNELS.PARABLE_CONFIG_GET_DATA),
    setConfigData: (data: Record<string, any>): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.PARABLE_CONFIG_SET_DATA, data),
    syncAuthToSsh: (sessionId: string): Promise<{ copied: number; host: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PARABLE_SYNC_AUTH_SSH, sessionId),
  },

  // Sessions
  sessions: {
    create: (config: {
      name: string;
      repoUrl: string;
      branch: string;
      setupScript?: string;
    }): Promise<Session> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_CREATE, config),
    start: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_START, sessionId),
    stop: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_STOP, sessionId),
    delete: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_DELETE, sessionId),
    list: (): Promise<Session[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST),
    get: (sessionId: string): Promise<Session | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET, sessionId),
    update: (sessionId: string, updates: Partial<Session>): Promise<Session> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_UPDATE, sessionId, updates),
    /** Archive/unarchive a chat (reversible; the 30-day idle sweep uses the same record). */
    setArchived: (sessionId: string, archived: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_SET_ARCHIVED, sessionId, archived),
    autoTitle: (sessionId: string, userMessage: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_AUTO_TITLE, sessionId, userMessage),
    rewindAndFork: (sessionId: string, rewindToMessageId: string): Promise<Session> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_REWIND_FORK, sessionId, rewindToMessageId),
    createFork: (parentSessionId: string, forkPoint: string, initialMessage?: string): Promise<Session> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_CREATE_FORK, parentSessionId, forkPoint, initialMessage),
    fastStackFork: (sessionId: string): Promise<{ forked: boolean; mode: 'native' | 'remote' | 'fresh-context'; parentSdkSessionId?: string; sdkSessionId?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_FAST_STACK_FORK, sessionId),
    getForkGroup: (sessionId: string): Promise<Session[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_FORK_GROUP, sessionId),
    scanRemoteTranscripts: (sessionId: string): Promise<Session[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.SESSION_SCAN_REMOTE, sessionId),
    onStatusChanged: (callback: (session: Session) => void) => {
      const handler = (_: IpcRendererEvent, session: Session) => callback(session);
      ipcRenderer.on(IPC_CHANNELS.SESSION_STATUS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SESSION_STATUS_CHANGED, handler);
    },
    onListUpdated: (callback: (sessions: Session[]) => void) => {
      const handler = (_: IpcRendererEvent, sessions: Session[]) => callback(sessions);
      ipcRenderer.on(IPC_CHANNELS.SESSION_LIST_UPDATED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SESSION_LIST_UPDATED, handler);
    },
  },

  sandbox: {
    state: (sessionId: string): Promise<SandboxState> =>
      ipcRenderer.invoke(IPC_CHANNELS.SANDBOX_STATE, sessionId),
    wake: (sessionId: string): Promise<SandboxState> =>
      ipcRenderer.invoke(IPC_CHANNELS.SANDBOX_WAKE, sessionId),
  },

  // Terminal
  terminal: {
    create: (sessionId: string): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_CREATE, sessionId),
    sendInput: (terminalId: string, data: string): void =>
      ipcRenderer.send(IPC_CHANNELS.TERMINAL_INPUT, terminalId, data),
    resize: (terminalId: string, cols: number, rows: number): void =>
      ipcRenderer.send(IPC_CHANNELS.TERMINAL_RESIZE, terminalId, cols, rows),
    close: (terminalId: string): void =>
      ipcRenderer.send(IPC_CHANNELS.TERMINAL_CLOSE, terminalId),
    onExit: (terminalId: string, callback: (reason?: string) => void) => {
      const channel = `${IPC_CHANNELS.TERMINAL_EXIT}:${terminalId}`;
      const handler = (_: IpcRendererEvent, reason?: string) => callback(reason);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    onOutput: (terminalId: string, callback: (data: string) => void) => {
      const channel = `${IPC_CHANNELS.TERMINAL_OUTPUT}:${terminalId}`;
      const handler = (_: IpcRendererEvent, data: string) => callback(data);
      ipcRenderer.on(channel, handler);
      ipcRenderer.send(IPC_CHANNELS.TERMINAL_LISTEN, terminalId);
      return () => ipcRenderer.removeListener(channel, handler);
    },
  },

  // Git
  git: {
    owner: (sessionId: string, action: OwnerGitAction): Promise<OwnerGitResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_OWNER, sessionId, action),
    getStatus: (sessionId: string): Promise<GitStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_STATUS, sessionId),
    getLog: (sessionId: string, limit?: number): Promise<Commit[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_LOG, sessionId, limit),
    getBranches: (sessionId: string): Promise<Branch[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_BRANCHES, sessionId),
    checkout: (sessionId: string, branch: string, remote?: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_CHECKOUT, sessionId, branch, remote),
    createBranch: (sessionId: string, branch: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_CREATE_BRANCH, sessionId, branch),
    stage: (sessionId: string, paths: string[]): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_STAGE, sessionId, paths),
    unstage: (sessionId: string, paths: string[]): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_UNSTAGE, sessionId, paths),
    getIdentity: (sessionId: string): Promise<GitIdentity | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_IDENTITY, sessionId),
    getDiff: (sessionId: string, commitHash?: string, file?: FileChange): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_DIFF, sessionId, commitHash, file),
    commit: (sessionId: string, message: string, identity?: GitIdentity): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_COMMIT, sessionId, message, identity),
    push: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_PUSH, sessionId),
    pull: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_PULL, sessionId),
    clone: (sessionId: string, url: string, path: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_CLONE, sessionId, url, path),
    // Get current branch for SSH sessions (remote git query)
    getRemoteBranch: (sessionId: string): Promise<string | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_REMOTE_BRANCH, sessionId),
    // Branch watching
    watchBranch: (sessionId: string): Promise<{ success: boolean; branch?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_WATCH_BRANCH, sessionId),
    unwatchBranch: (sessionId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_UNWATCH_BRANCH, sessionId),
    onBranchChanged: (callback: (data: { sessionId: string; branch: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; branch: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.GIT_BRANCH_CHANGED, handler);
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.GIT_BRANCH_CHANGED, handler); };
    },
    getPullRequestStatus: (sessionId: string): Promise<PullRequestStatusResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_PULL_REQUEST_STATUS, sessionId),
    /** Software Factory: any-state PR (open/merged/closed) per session, cached ~60s in main. */
    getPullRequestBoard: (sessionIds: string[]): Promise<Record<string, BoardPullRequestResult>> =>
      ipcRenderer.invoke(IPC_CHANNELS.GIT_PULL_REQUEST_BOARD, sessionIds),
  },

  // Claude
  claude: {
    watchAgentRunChats: (sessionIds: string[]): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_WATCH_CHATS, sessionIds),
    stopAgentRun: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_STOP, sessionId),
    onAgentRunSnapshot: (callback: (snapshot: AgentRunSnapshot) => void) => {
      const handler = (_: IpcRendererEvent, snapshot: AgentRunSnapshot) => callback(snapshot);
      ipcRenderer.on(IPC_CHANNELS.AGENTRUN_SNAPSHOT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AGENTRUN_SNAPSHOT, handler);
    },
    sendMessage: (sessionId: string, message: string, attachments?: unknown[], permissionMode?: string, thinkingMode?: string, model?: string, gstackMode?: string, supplementalMessages?: ChatMessage[], fastMode?: boolean, suppressUserMessage?: boolean, userMessageId?: string, cascadeMode?: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SEND_MESSAGE, sessionId, message, attachments, permissionMode, thinkingMode, model, gstackMode, supplementalMessages, fastMode, suppressUserMessage, userMessageId, cascadeMode),
    noteHarnessSwitch: (sessionId: string, fromModel: string, toModel: string): void =>
      ipcRenderer.send(IPC_CHANNELS.CLAUDE_NOTE_HARNESS_SWITCH, { sessionId, fromModel, toModel }),
    resumeRemoteTurn: (sessionId: string, model?: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_RESUME_REMOTE_TURN, sessionId, model),
    getMessages: (sessionId: string, limit?: number): Promise<ChatMessage[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_MESSAGES, sessionId, limit),
    hasBuildTranscript: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_HAS_BUILD_TRANSCRIPT, sessionId),
    getModels: (): Promise<Array<{ id: string; name: string; description: string }>> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_GET_MODELS),
    cancel: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_CANCEL, sessionId),
    onStreamChunk: (callback: (chunk: { sessionId: string; content: string; agentId?: string }) => void) => {
      const handler = (_: IpcRendererEvent, chunk: { sessionId: string; content: string; agentId?: string }) => callback(chunk);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_STREAM_CHUNK, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_STREAM_CHUNK, handler);
    },
    onThinkingChunk: (callback: (chunk: { sessionId: string; content: string }) => void) => {
      const handler = (_: IpcRendererEvent, chunk: { sessionId: string; content: string }) => callback(chunk);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_THINKING_CHUNK, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_THINKING_CHUNK, handler);
    },
    onStreamEnd: (callback: (data: { sessionId: string; message: ChatMessage }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; message: ChatMessage }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_STREAM_END, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_STREAM_END, handler);
    },
    onStreamSegment: (callback: (data: { sessionId: string; message: ChatMessage | null; steeredMessages: ChatMessage[] }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; message: ChatMessage | null; steeredMessages: ChatMessage[] }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_STREAM_SEGMENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_STREAM_SEGMENT, handler);
    },
    onStreamError: (callback: (data: { sessionId: string; error: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; error: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_STREAM_ERROR, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_STREAM_ERROR, handler);
    },
    onWakeupFired: (callback: (data: { sessionId: string; prompt: string; reason: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; prompt: string; reason: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_WAKEUP_FIRED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_WAKEUP_FIRED, handler);
    },
    onToolCall: (callback: (data: { sessionId: string; toolCall: unknown; agentId?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; toolCall: unknown; agentId?: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TOOL_CALL, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TOOL_CALL, handler);
    },
    onToolResult: (callback: (data: { sessionId: string; toolCall: unknown; agentId?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; toolCall: unknown; agentId?: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TOOL_RESULT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TOOL_RESULT, handler);
    },
    onSystemInfo: (callback: (data: { sessionId: string; systemInfo: { tools: string[]; model: string } }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; systemInfo: { tools: string[]; model: string } }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_SYSTEM_INFO, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_SYSTEM_INFO, handler);
    },
    // Permission request listener
    onPermissionRequest: (callback: (request: any) => void) => {
      const handler = (_: IpcRendererEvent, request: any) => callback(request);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_PERMISSION_REQUEST, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_PERMISSION_REQUEST, handler);
    },
    // Send permission response
    respondToPermission: (response: { requestId: string; approved: boolean; modifiedInput?: Record<string, unknown>; alwaysApprove?: boolean }): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_PERMISSION_RESPONSE, response),
    // Question request listener
    onQuestionRequest: (callback: (request: any) => void) => {
      const handler = (_: IpcRendererEvent, request: any) => callback(request);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_QUESTION_REQUEST, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_QUESTION_REQUEST, handler);
    },
    // Send question response
    respondToQuestion: (response: { requestId: string; answers: Record<string, string> }): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_QUESTION_RESPONSE, response),
    // Task notification (background task completed/failed/stopped)
    onTaskNotification: (callback: (data: { sessionId: string; taskId?: string; toolUseId?: string; status?: string; outputFile?: string; summary?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TASK_NOTIFICATION, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TASK_NOTIFICATION, handler);
    },
    // Task progress (intermediate background task / tool progress)
    onTaskProgress: (callback: (data: { sessionId: string; taskId?: string; toolUseId?: string; toolName?: string; description?: string; summary?: string; elapsedSeconds?: number }) => void) => {
      const handler = (_: IpcRendererEvent, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TASK_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TASK_PROGRESS, handler);
    },
    // Task updated (real-time status delta patches — status, description, error, etc.)
    onTaskUpdated: (callback: (data: { sessionId: string; taskId: string; toolUseId?: string; patch: { status?: string; description?: string; end_time?: number; error?: string; is_backgrounded?: boolean } }) => void) => {
      const handler = (_: IpcRendererEvent, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_TASK_UPDATED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_TASK_UPDATED, handler);
    },
    // Compaction status listener (Smart Compact feature)
    onCompactionStatus: (callback: (status: { sessionId: string; isCompacting: boolean; smartCompact?: { enabled: boolean; originalModel: string; compactingModel: string; reason: string }; preTokens?: number; trigger?: string }) => void) => {
      const handler = (_: IpcRendererEvent, status: any) => callback(status);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_COMPACTION_STATUS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_COMPACTION_STATUS, handler);
    },
    // Compaction complete listener
    onCompactionComplete: (callback: (complete: { sessionId: string; preTokens: number; postTokens?: number; smartCompact?: { modelSwitched: boolean; restoredModel: string } }) => void) => {
      const handler = (_: IpcRendererEvent, complete: any) => callback(complete);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_COMPACTION_COMPLETE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_COMPACTION_COMPLETE, handler);
    },
    // Context usage listener (token count / context window percentage)
    onContextUsage: (callback: (data: { sessionId: string; inputTokens: number; contextWindowSize: number; percentage: number }) => void) => {
      const handler = (_: IpcRendererEvent, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_CONTEXT_USAGE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_CONTEXT_USAGE, handler);
    },
    // Plan content listener (when plan file is written)
    onPlanContent: (callback: (data: { sessionId: string; planContent: string; planFilePath: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; planContent: string; planFilePath: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_PLAN_CONTENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_PLAN_CONTENT, handler);
    },
    // Auto-resume for Build It mode
    saveAutoResumeState: (state: { sessionId: string; wasStreaming: boolean; permissionMode: string; lastMessage?: string; isSSH?: boolean }): Promise<{ success: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTO_RESUME_SAVE_STATE, state),
    getAutoResumeState: (): Promise<{ sessionId: string; wasStreaming: boolean; permissionMode: string; lastMessage?: string; isSSH?: boolean; timestamp: number } | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTO_RESUME_GET_STATE),
    clearAutoResumeState: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTO_RESUME_CLEAR_STATE),
    // Plan approval request listener (when ExitPlanMode is called)
    onPlanApprovalRequest: (callback: (data: { sessionId: string; requestId: string; planContent: string; planFilePath?: string; allowedPrompts?: Array<{ tool: string; prompt: string }> }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; requestId: string; planContent: string; planFilePath?: string; allowedPrompts?: Array<{ tool: string; prompt: string }> }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_PLAN_APPROVAL_REQUEST, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_PLAN_APPROVAL_REQUEST, handler);
    },
    // Send plan approval response
    respondToPlanApproval: (response: { requestId: string; approved: boolean; sessionId?: string; planContent?: string; planFilePath?: string; feedback?: string }): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_PLAN_APPROVAL_RESPONSE, response),
    // Auto Build routing decision listener
    onAutoRouteDecision: (callback: (data: { sessionId: string; decision: { tier: string; categoryId?: string; categoryLabel?: string; domain?: string; resolvedModel: string; resolvedHarness?: string; resolvedEffort?: string; resolvedSpeed?: string; workflow?: string; budgetUsd?: number; verification?: string; confidence: number; reason: string; method: string; enableGoals?: boolean; planningGate?: { action: 'none' | 'suggest' | 'start'; confidence: number; reason: string; changeKind: 'feature' | 'bug' | 'update' | 'migration' | 'general' }; goal?: { objective: string; source: 'slash-command' | 'ralph-loop' }; orchestration?: { mode: string; leadHarness: string; leadModel: string; stages: Array<{ tier: string; harness: string; model: string; purpose: string; effort?: string; speed?: string; workflow?: string; budgetUsd?: number; verification?: string; fallbackModels?: string[]; required?: boolean; trigger?: string }> } } }) => void) => {
      const handler = (_: IpcRendererEvent, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_AUTO_ROUTE_DECISION, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_AUTO_ROUTE_DECISION, handler);
    },
    // Inject message into active query (for async queue processing)
    injectMessage: (sessionId: string, message: string, attachments?: unknown[]): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_INJECT_MESSAGE, sessionId, message, attachments),
    // Check if session has an active query
    hasActiveQuery: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_HAS_ACTIVE_QUERY, sessionId),
    // Update permission mode mid-stream (used by GREP IT! button)
    setPermissionMode: (sessionId: string, mode: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_SET_PERMISSION_MODE, sessionId, mode),
    // Listen for permission mode changes from main process (e.g., after plan approval)
    onPermissionModeChanged: (callback: (data: { sessionId: string; mode: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; mode: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_PERMISSION_MODE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_PERMISSION_MODE_CHANGED, handler);
    },
    // Background task output listener
    onBackgroundTaskOutput: (callback: (data: { sessionId: string; taskId: string; output: string; status: 'running' | 'completed' | 'error'; completedAt?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; taskId: string; output: string; status: 'running' | 'completed' | 'error'; completedAt?: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_BACKGROUND_TASK_OUTPUT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_BACKGROUND_TASK_OUTPUT, handler);
    },
    // Ephemeral side question (/btw)
    askBtw: (sessionId: string, question: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_BTW_ASK, sessionId, question),
    onBtwResponse: (callback: (data: { sessionId: string; content: string; done: boolean }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; content: string; done: boolean }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_BTW_RESPONSE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_BTW_RESPONSE, handler);
    },
    // Rewind / History
    rewindPreview: (sessionId: string, messageId: string): Promise<{ canRewind: boolean; filesChanged: string[]; insertions: number; deletions: number; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_REWIND_PREVIEW, sessionId, messageId),
    rewindExecute: (sessionId: string, messageId: string): Promise<{ canRewind: boolean; filesChanged: string[]; insertions: number; deletions: number; forkedSessionId?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_REWIND_EXECUTE, sessionId, messageId),
    // Remote control — start/stop
    startRc: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_RC_START, sessionId),
    stopRc: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CLAUDE_RC_STOP, sessionId),
    // Remote control session events
    onRcStarted: (callback: (data: { sessionId: string; url: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; url: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_RC_STARTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_RC_STARTED, handler);
    },
    onRcStopped: (callback: (data: { sessionId: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_RC_STOPPED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_RC_STOPPED, handler);
    },
    // Queue event listeners (main process -> renderer)
    onQueueSendNext: (callback: (sessionId: string, msg: any) => void) => {
      const handler = (_: IpcRendererEvent, sessionId: string, msg: any) => callback(sessionId, msg);
      ipcRenderer.on('queue:send-next', handler);
      return () => ipcRenderer.removeListener('queue:send-next', handler);
    },
    onQueueStateChanged: (callback: (sessionId: string, state: any) => void) => {
      const handler = (_: IpcRendererEvent, sessionId: string, state: any) => callback(sessionId, state);
      ipcRenderer.on('queue:state-changed', handler);
      return () => ipcRenderer.removeListener('queue:state-changed', handler);
    },
  },

  // Message Queue (main-process queue management)
  queue: {
    enqueue: (sessionId: string, text: string, attachments?: unknown[], opts?: { id?: string; model?: string; suppressUserMessage?: boolean; deferDrain?: boolean }) =>
      ipcRenderer.invoke('queue:enqueue', sessionId, text, attachments, opts),
    remove: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke('queue:remove', sessionId, messageId),
    edit: (sessionId: string, messageId: string, newText: string) =>
      ipcRenderer.invoke('queue:edit', sessionId, messageId, newText),
    moveToFront: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke('queue:moveToFront', sessionId, messageId),
    clear: (sessionId: string) =>
      ipcRenderer.invoke('queue:clear', sessionId),
    getState: (sessionId: string) =>
      ipcRenderer.invoke('queue:getState', sessionId),
    beginFastStack: (sessionId: string) =>
      ipcRenderer.invoke('queue:fast-stack-begin', sessionId),
    markFastStackRunning: (sessionId: string) =>
      ipcRenderer.invoke('queue:fast-stack-running', sessionId),
    abortFastStack: (sessionId: string) =>
      ipcRenderer.invoke('queue:fast-stack-abort', sessionId),
  },

  // Browser Preview
  browser: {
    sendChatInsert: (payload: BrowserChatInsertPayload): void => {
      ipcRenderer.send(IPC_CHANNELS.BROWSER_CHAT_INSERT, payload);
    },
    onChatInsert: (callback: (payload: BrowserChatInsertPayload) => void) => {
      const handler = (_: IpcRendererEvent, payload: BrowserChatInsertPayload) => callback(payload);
      ipcRenderer.on(IPC_CHANNELS.BROWSER_CHAT_INSERT, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_CHAT_INSERT, handler);
      };
    },
    injectInspector: (webviewId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_INJECT_INSPECTOR, webviewId),
    onElementSelected: (callback: (element: DOMElementContext) => void) => {
      const handler = (_: IpcRendererEvent, element: DOMElementContext) => callback(element);
      ipcRenderer.on(IPC_CHANNELS.BROWSER_ELEMENT_SELECTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_ELEMENT_SELECTED, handler);
    },
    captureSnapshot: (sessionId: string, url: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CAPTURE_SNAPSHOT, sessionId, url),
    navigateTo: (sessionId: string, url: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_NAVIGATE_TO, sessionId, url),
    getSnapshot: (sessionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_GET_SNAPSHOT, sessionId),
    onCaptureRequest: (callback: (data: { sessionId: string; requestId?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; requestId?: string }) => callback(data);
      ipcRenderer.on('browser:capture-snapshot', handler);
      return () => ipcRenderer.removeListener('browser:capture-snapshot', handler);
    },
    onNavigate: (callback: (data: { sessionId: string; url: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; url: string }) => callback(data);
      ipcRenderer.on('browser:navigate', handler);
      return () => {
        ipcRenderer.removeListener('browser:navigate', handler);
      };
    },
    onAction: (callback: (data: { sessionId: string; requestId: string; action: string; params: Record<string, unknown> }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; requestId: string; action: string; params: Record<string, unknown> }) => callback(data);
      ipcRenderer.on('browser:action', handler);
      return () => ipcRenderer.removeListener('browser:action', handler);
    },
    sendSnapshotData: (snapshot: any) => {
      ipcRenderer.send('browser:snapshot-captured', snapshot);
    },
    sendActionResult: (result: { requestId: string; success: boolean; data?: any; error?: string }) => {
      ipcRenderer.send('browser:action-result', result);
    },
    clearStorage: (sessionId?: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CLEAR_STORAGE, sessionId),
    listArcProfiles: (): Promise<ArcBrowserProfile[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_LIST_ARC_PROFILES),
    importArcCookies: (partitionId: string, profileId: string): Promise<ArcCookieImportResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_IMPORT_ARC_COOKIES, partitionId, profileId),
    // Arc sync: one app-wide setting; a sync fills every Build browser.
    arcSyncState: (): Promise<ArcSyncState> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_ARC_SYNC_STATE),
    arcSyncNow: (profileId?: string): Promise<ArcSyncResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_ARC_SYNC_NOW, profileId),
    setArcSyncAuto: (auto: boolean): Promise<ArcSyncState> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_ARC_SYNC_SET_AUTO, auto),
    onArcSyncChanged: (callback: (state: ArcSyncState) => void): (() => void) => {
      const handler = (_: IpcRendererEvent, state: ArcSyncState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.BROWSER_ARC_SYNC_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_ARC_SYNC_CHANGED, handler);
    },
    // 1Password: metadata only crosses IPC; secrets stay in the main process.
    onePasswordStatus: (): Promise<OnePasswordStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.ONEPASSWORD_STATUS),
    onePasswordListForUrl: (pageUrl: string, options?: { includeAll?: boolean; refresh?: boolean }): Promise<OnePasswordListResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.ONEPASSWORD_LIST_FOR_URL, pageUrl, options),
    fillCredentials: (request: BrowserFillCredentialsRequest): Promise<BrowserFillCredentialsResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FILL_CREDENTIALS, request),
    onOnePasswordFillShortcut: (callback: (data: { webContentsId: number }) => void) => {
      const handler = (_: IpcRendererEvent, data: { webContentsId: number }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.ONEPASSWORD_FILL_SHORTCUT, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.ONEPASSWORD_FILL_SHORTCUT, handler);
      };
    },
    registerWebview: (sessionId: string, webContentsId: number, partitionName?: string) => {
      ipcRenderer.send('browser:register-webview', { sessionId, webContentsId, partitionName });
    },
    unregisterWebview: (sessionId: string, webContentsId?: number) => {
      ipcRenderer.send('browser:unregister-webview', { sessionId, webContentsId });
    },
    onAutomationEvent: (callback: (data: { sessionId: string; type: string; action: string; data?: Record<string, unknown> }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; type: string; action: string; data?: Record<string, unknown> }) => callback(data);
      ipcRenderer.on('browser:automation-event', handler);
      return () => ipcRenderer.removeListener('browser:automation-event', handler);
    },
    // Stagehand browser update events (screenshot + URL changes)
    onBrowserUpdate: (callback: (data: { sessionId: string; screenshot: string; url?: string; timestamp: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; screenshot: string; url?: string; timestamp: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.BROWSER_UPDATE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_UPDATE, handler);
    },
    // Request to open browser panel (from main process for Stagehand)
    onBrowserOpenPanel: (callback: (data: { sessionId?: string; url?: string; newTab?: boolean }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId?: string; url?: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.BROWSER_OPEN_PANEL, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_OPEN_PANEL, handler);
    },
  },

  // Design mode (Open Design integration)
  design: {
    getStatus: (sessionId: string): Promise<{ installed: boolean; daemonUrl: string | null; workspace: { projectId: string; workspaceDir: string; panelUrl: string; daemonUrl: string } | null }> =>
      ipcRenderer.invoke(IPC_CHANNELS.DESIGN_GET_STATUS, sessionId),
    ensureWorkspace: (sessionId: string): Promise<{ projectId: string; workspaceDir: string; panelUrl: string; daemonUrl: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.DESIGN_ENSURE_WORKSPACE, sessionId),
    startRun: (sessionId: string, brief: string): Promise<{ projectId: string; conversationId: string; workspaceDir: string; panelUrl: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.DESIGN_START_RUN, sessionId, brief),
    pushWorkspace: (sessionId: string): Promise<{ pushed: number }> =>
      ipcRenderer.invoke(IPC_CHANNELS.DESIGN_PUSH_WORKSPACE, sessionId),
    onDesignOpenPanel: (callback: (data: { sessionId: string; url: string; workspaceDir: string; takeover?: boolean }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; url: string; workspaceDir: string; takeover?: boolean }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.DESIGN_OPEN_PANEL, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.DESIGN_OPEN_PANEL, handler);
    },
  },

  // Settings
  settings: {
    get: (): Promise<AppSettings> =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET),
    set: (settings: Partial<AppSettings>): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET, settings),
    reset: (): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_RESET),
    getApiKey: (): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET_API_KEY),
    setApiKey: (key: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET_API_KEY, key),
    getGoogleApiKey: (): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET_GOOGLE_API_KEY),
    setGoogleApiKey: (key: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET_GOOGLE_API_KEY, key),
  },

  pomodoro: {
    getState: (): Promise<PomodoroState> =>
      ipcRenderer.invoke(IPC_CHANNELS.POMODORO_GET_STATE),
    start: (request: PomodoroStartRequest): Promise<PomodoroState> =>
      ipcRenderer.invoke(IPC_CHANNELS.POMODORO_START, request),
    pause: (): Promise<PomodoroState> =>
      ipcRenderer.invoke(IPC_CHANNELS.POMODORO_PAUSE),
    resume: (): Promise<PomodoroState> =>
      ipcRenderer.invoke(IPC_CHANNELS.POMODORO_RESUME),
    stop: (): Promise<PomodoroState> =>
      ipcRenderer.invoke(IPC_CHANNELS.POMODORO_STOP),
    onStateChanged: (callback: (state: PomodoroState) => void) => {
      const handler = (_event: IpcRendererEvent, state: PomodoroState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.POMODORO_STATE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.POMODORO_STATE_CHANGED, handler);
    },
    onUIRequested: (callback: (request: PomodoroUIRequest) => void) => {
      const handler = (_event: IpcRendererEvent, request: PomodoroUIRequest) => callback(request);
      ipcRenderer.on(IPC_CHANNELS.POMODORO_UI_REQUESTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.POMODORO_UI_REQUESTED, handler);
    },
  },

  // ChatGPT Dot (Q): read-only status for the pinned Q row; chat itself is the official web page.
  dot: {
    getState: (): Promise<DotState> => ipcRenderer.invoke(IPC_CHANNELS.DOT_GET_STATE),
    refresh: (): Promise<DotState> => ipcRenderer.invoke(IPC_CHANNELS.DOT_REFRESH),
    listArcProfiles: (): Promise<ArcBrowserProfile[]> => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_LIST_ARC_PROFILES),
    importArcLogin: (profileId: string): Promise<ArcCookieImportResult> => ipcRenderer.invoke(IPC_CHANNELS.DOT_IMPORT_ARC_LOGIN, profileId),
    onStateChanged: (callback: (state: DotState) => void) => {
      const handler = (_event: IpcRendererEvent, state: DotState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.DOT_STATE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.DOT_STATE_CHANGED, handler);
    },
  },

  // Roma task tracker (roma.app) — Build's to-do list can live in Roma.
  roma: {
    status: (opts?: { refresh?: boolean; noFetch?: boolean }): Promise<RomaStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_STATUS, opts),
    connect: (): Promise<RomaStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_CONNECT),
    cancelConnect: (): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_CANCEL_CONNECT),
    disconnect: (): Promise<RomaStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_DISCONNECT),
    selectList: (listId: string): Promise<RomaStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_SELECT_LIST, listId),
    listTasks: (): Promise<RomaTask[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_LIST_TASKS),
    createTask: (title: string): Promise<RomaTask> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_CREATE_TASK, title),
    createTasks: (entries: { title: string; externalId?: string }[]): Promise<(RomaTask | null)[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_CREATE_TASKS, entries),
    updateTask: (itemId: string, changes: { title?: string; completed?: boolean }): Promise<RomaTask | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_UPDATE_TASK, itemId, changes),
    deleteTask: (itemId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_DELETE_TASK, itemId),
    open: (url?: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.ROMA_OPEN, url),
    onChanged: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.ROMA_CHANGED, handler);
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.ROMA_CHANGED, handler); };
    },
  },

  // App
  app: {
    getVersion: (): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_GET_VERSION),
    openExternal: (url: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_EXTERNAL, url),
    openPath: (filePath: string): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_PATH, filePath),
    getPath: (name: string): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_GET_PATH, name),
    showDialog: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_SHOW_DIALOG, options),
    captureScreen: (region?: { x: number; y: number; width: number; height: number; target?: string }): Promise<{
      dataUrl: string;
      width: number;
      height: number;
      target: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.APP_CAPTURE_SCREEN, region),
    onCmdRPressed: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.APP_CMD_R_PRESSED, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.APP_CMD_R_PRESSED, handler);
      };
    },
    onShortcutTriggered: (callback: (data: { action: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { action: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.APP_SHORTCUT_TRIGGERED, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.APP_SHORTCUT_TRIGGERED, handler);
      };
    },
    onSessionSwitcher: (callback: (data: { action: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { action: string }) => callback(data);
      ipcRenderer.on('session-switcher', handler);
      return () => { ipcRenderer.removeListener('session-switcher', handler); };
    },
    openBrowserWindow: (): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_BROWSER_WINDOW),
    closeBrowserWindow: (): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_CLOSE_BROWSER_WINDOW),
    onBrowserWindowClosed: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('browser-window-closed', handler);
      return () => {
        ipcRenderer.removeListener('browser-window-closed', handler);
      };
    },
  },

  // Docker
  docker: {
    getStatus: (): Promise<{ available: boolean; version?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.DOCKER_STATUS),
    getContainerStats: (containerId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.DOCKER_CONTAINER_STATS, containerId),
    getRemoteOverview: (config: SSHConfig) =>
      ipcRenderer.invoke(IPC_CHANNELS.DOCKER_REMOTE_OVERVIEW, config),
  },

  // Dev Mode
  dev: {
    openLocalRepo: (): Promise<{
      success: boolean;
      canceled?: boolean;
      error?: string;
      repoPath?: string;
      branch?: string;
      name?: string;
      needsGitInit?: boolean;
      isGit?: boolean;
    }> => ipcRenderer.invoke(IPC_CHANNELS.DEV_OPEN_LOCAL_REPO),
    initGit: (repoPath: string): Promise<{
      success: boolean;
      branch?: string;
      error?: string;
    }> => ipcRenderer.invoke('dev:init-git', repoPath),
    checkGitRepo: (repoPath: string): Promise<{
      isGit: boolean;
      branch?: string;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.DEV_CHECK_GIT_REPO, repoPath),
    getBranches: (repoPath: string): Promise<{
      success: boolean;
      branches: Array<{ name: string; current: boolean }>;
      currentBranch?: string;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.DEV_GET_BRANCHES, repoPath),
    createSession: (data: {
      name: string;
      repoPath: string;
      branch: string;
      createWorktree?: boolean;
    }): Promise<Session> => ipcRenderer.invoke(IPC_CHANNELS.DEV_CREATE_SESSION, data),
    createTeleportSession: (data: {
      sessionId: string;
      name: string;
      cwd: string;
    }): Promise<Session> => ipcRenderer.invoke(IPC_CHANNELS.DEV_CREATE_TELEPORT_SESSION, data),
    checkClaudeCli: (): Promise<{ installed: boolean; path: string | null; version: string | null }> =>
      ipcRenderer.invoke(IPC_CHANNELS.DEV_CHECK_CLAUDE_CLI),
    getActiveSession: (): Promise<string | null> =>
      ipcRenderer.invoke('dev:get-active-session'),
    setActiveSession: (sessionId: string | null): Promise<void> =>
      ipcRenderer.invoke('dev:set-active-session', sessionId),
    getDevMode: (): Promise<boolean> =>
      ipcRenderer.invoke('dev:get-dev-mode'),
    setDevMode: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('dev:set-dev-mode', enabled),
    checkWorktreeSetup: (repoPath: string): Promise<{
      success: boolean;
      hasScript: boolean;
      hasInstructions: boolean;
      setupContent?: string;
      scriptPath?: string;
      instructionsPath?: string;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.DEV_CHECK_WORKTREE_SETUP, repoPath),
    saveWorktreeScript: (data: { repoPath: string; sourcePath: string }): Promise<{
      success: boolean;
      path?: string;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.DEV_SAVE_WORKTREE_SCRIPT, data),
    saveWorktreeInstructions: (data: { repoPath: string; instructions: string }): Promise<{
      success: boolean;
      path?: string;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.DEV_SAVE_WORKTREE_INSTRUCTIONS, data),
    executeWorktreeSetup: (data: { repoPath: string; worktreePath: string }): Promise<{
      success: boolean;
      type?: 'script' | 'instructions' | 'none';
      output?: string;
      error?: string;
      instructions?: string;
      message?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.DEV_EXECUTE_WORKTREE_SETUP, data),
    getRegisteredWebviews: (): Promise<{ success: boolean; webviews: Array<[string, number]> }> =>
      ipcRenderer.invoke('dev:get-registered-webviews'),
    onSetupProgress: (callback: (data: { sessionId: string; status: 'running' | 'completed' | 'error'; message?: string; output?: string; error?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; status: 'running' | 'completed' | 'error'; message?: string; output?: string; error?: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.DEV_SETUP_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.DEV_SETUP_PROGRESS, handler);
    },
  },

  // File System
  fs: {
    listFiles: (sessionId: string, query?: string): Promise<Array<{
      name: string;
      path: string;
      relativePath: string;
      type: 'file' | 'folder';
      extension?: string;
    }>> => ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_FILES, sessionId, query),
    readFile: (filePath: string, sessionId: string): Promise<{ success: boolean; content?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.FS_READ_FILE, filePath, sessionId),
    openPath: (filePath: string, sessionId: string): Promise<{ success: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.FS_OPEN_PATH, filePath, sessionId),
    writeFile: (filePath: string, content: string, sessionId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_FILE, filePath, content, sessionId),
    searchFiles: (
      sessionId: string,
      searchTerm: string,
      options?: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; maxResults?: number }
    ): Promise<Array<{
      filePath: string;
      relativePath: string;
      fileName: string;
      matches: Array<{ lineNumber: number; lineContent: string }>;
      matchCount: number;
    }>> => ipcRenderer.invoke(IPC_CHANNELS.FS_SEARCH_FILES, sessionId, searchTerm, options),
    searchSymbols: (sessionId: string, query: string): Promise<Array<{
      name: string;
      kind: string;
      path: string;
      relativePath: string;
      lineNumber: number;
      detail: string;
    }>> => ipcRenderer.invoke(IPC_CHANNELS.FS_SEARCH_SYMBOLS, sessionId, query),
  },

  // Audio
  audio: {
    transcribe: (audioData: ArrayBuffer, language?: string): Promise<{ success: boolean; result?: TranscriptionResult; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_TRANSCRIBE, audioData, language),
    streamTTS: (request: TTSRequest): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_TTS_STREAM, request),
    cancelTTS: (messageId: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_TTS_CANCEL, messageId),
    getVoices: (): Promise<{ success: boolean; voices?: Array<{ voice_id: string; name: string }>; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_GET_VOICES),
    getSettings: (): Promise<AudioSettings> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_SETTINGS_GET),
    setSettings: (settings: Partial<AudioSettings>): Promise<{ success: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_SETTINGS_SET, settings),
    onTTSChunk: (callback: (data: { messageId: string; chunk: Uint8Array }) => void) => {
      const handler = (_: IpcRendererEvent, data: { messageId: string; chunk: Uint8Array }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.AUDIO_TTS_CHUNK, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AUDIO_TTS_CHUNK, handler);
    },
    onTTSComplete: (callback: (data: { messageId: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { messageId: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.AUDIO_TTS_COMPLETE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AUDIO_TTS_COMPLETE, handler);
    },
    onTTSError: (callback: (data: { messageId: string; error: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { messageId: string; error: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.AUDIO_TTS_ERROR, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.AUDIO_TTS_ERROR, handler);
    },
    // API Key management
    getOpenAiKey: (): Promise<string> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_GET_OPENAI_KEY),
    setOpenAiKey: (key: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_SET_OPENAI_KEY, key),
    // Microphone permission (macOS)
    checkMicrophonePermission: (): Promise<{ status: string; granted: boolean; canRequest: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_CHECK_MICROPHONE_PERMISSION),
    requestMicrophonePermission: (): Promise<{ success: boolean; granted: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIO_REQUEST_MICROPHONE_PERMISSION),
  },

  // Realtime API for streaming transcription
  realtime: {
    connect: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.REALTIME_CONNECT),
    disconnect: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.REALTIME_DISCONNECT),
    sendAudio: (audioData: number[]): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.REALTIME_SEND_AUDIO, audioData),
    commitAudio: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.REALTIME_COMMIT_AUDIO),
    clearAudio: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.REALTIME_CLEAR_AUDIO),
    onConnected: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.REALTIME_CONNECTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REALTIME_CONNECTED, handler);
    },
    onDisconnected: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.REALTIME_DISCONNECTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REALTIME_DISCONNECTED, handler);
    },
    onTranscriptionDelta: (callback: (delta: string) => void) => {
      const handler = (_: IpcRendererEvent, delta: string) => callback(delta);
      ipcRenderer.on(IPC_CHANNELS.REALTIME_TRANSCRIPTION_DELTA, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REALTIME_TRANSCRIPTION_DELTA, handler);
    },
    onTranscriptionCompleted: (callback: (transcript: string) => void) => {
      const handler = (_: IpcRendererEvent, transcript: string) => callback(transcript);
      ipcRenderer.on(IPC_CHANNELS.REALTIME_TRANSCRIPTION_COMPLETED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REALTIME_TRANSCRIPTION_COMPLETED, handler);
    },
    onSpeechStarted: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.REALTIME_SPEECH_STARTED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REALTIME_SPEECH_STARTED, handler);
    },
    onSpeechStopped: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.REALTIME_SPEECH_STOPPED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REALTIME_SPEECH_STOPPED, handler);
    },
    onError: (callback: (error: string) => void) => {
      const handler = (_: IpcRendererEvent, error: string) => callback(error);
      ipcRenderer.on(IPC_CHANNELS.REALTIME_ERROR, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.REALTIME_ERROR, handler);
    },
  },

  // Extensions (commands, skills, agents)
  extensions: {
    scanCommands: (options: { sessionId: string; projectPath?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_SCAN_COMMANDS, options),
    scanSkills: (options: { sessionId: string; projectPath?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_SCAN_SKILLS, options),
    scanAgents: (options: { sessionId: string; projectPath?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_SCAN_AGENTS, options),
    getCommand: (commandName: string, options: { sessionId: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_GET_COMMAND, commandName, options),
    installSkill: (source: string, options: { global?: boolean; skills?: string[]; projectPath?: string; sessionId: string }): Promise<{ success: boolean; output: string; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_INSTALL_SKILL, source, options),
    listAvailableSkills: (source: string, options: { sessionId: string }): Promise<{ success: boolean; skills?: Array<{ name: string; description?: string }>; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_LIST_AVAILABLE_SKILLS, source, options),
  },

  // OpenAI Realtime voice mode. Only ephemeral credentials cross renderer IPC.
  voice: {
    createRealtimeSession: (request: RealtimeVoiceSessionRequest): Promise<RealtimeVoiceSessionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_CREATE_REALTIME_SESSION, request),
    createLiveSession: (request: LiveVoiceSessionRequest): Promise<LiveVoiceSessionResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_CREATE_LIVE_SESSION, request),
    getConfiguration: (): Promise<RealtimeVoiceConfiguration> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_GET_CONFIGURATION),
    logRoutingEvent: (event: RealtimeVoiceRoutingLog): void =>
      ipcRenderer.send(IPC_CHANNELS.VOICE_LOG_ROUTING_EVENT, event),
    appendMemory: (request: VoiceMemoryAppendRequest): Promise<VoiceMemoryEntry | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_APPEND_MEMORY, request),
    getMemory: (): Promise<VoiceMemorySnapshot> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_GET_MEMORY),
    deployRemoteAgent: (sessionId: string): Promise<RemoteVoiceDeploymentStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_DEPLOY_REMOTE_AGENT, sessionId),
    getRemoteAgentStatus: (): Promise<RemoteVoiceDeploymentStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_GET_REMOTE_AGENT_STATUS),
    stopRemoteAgent: (): Promise<RemoteVoiceDeploymentStatus> =>
      ipcRenderer.invoke(IPC_CHANNELS.VOICE_STOP_REMOTE_AGENT),
  },

  // SSH Remote Sessions
  ssh: {
    testConnection: (config: SSHConfig): Promise<{
      success: boolean;
      error?: string;
      claudeCodeVersion?: string;
      hostname?: string;
      cliCapabilities?: RemoteCliCapabilities;
      setupWarning?: string;
      missingCliInstallCommands?: RemoteCliSetupCommand[];
    }> => ipcRenderer.invoke(IPC_CHANNELS.SSH_TEST_CONNECTION, config),
    installCli: (config: SSHConfig, harness: keyof RemoteCliCapabilities): Promise<{
      success: true;
      output: string;
      capabilities: RemoteCliCapabilities;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SSH_INSTALL_CLI, config, harness),
    createSession: (data: { name: string; sshConfig: SSHConfig; resumeSessionId?: string; parentSessionId?: string; worktree?: RemoteWorktreeConfig }): Promise<Session> =>
      ipcRenderer.invoke(IPC_CHANNELS.SSH_CREATE_SESSION, data),
    listResumeCandidates: (config: SSHConfig): Promise<SSHResumeCandidate[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.SSH_LIST_RESUME_CANDIDATES, config),
    getSavedConfig: (): Promise<SavedSSHConfig | null> => ipcRenderer.invoke(IPC_CHANNELS.SSH_GET_SAVED_CONFIG),
    getHostConfig: (host: string): Promise<SavedSSHConfig | null> => ipcRenderer.invoke(IPC_CHANNELS.SSH_GET_HOST_CONFIG, host),
    saveConfig: (config: SavedSSHConfig): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SSH_SAVE_CONFIG, config),
    listRemotes: (): Promise<RemoteProfile[]> => ipcRenderer.invoke(IPC_CHANNELS.SSH_LIST_REMOTES),
    saveRemote: (profile: Omit<RemoteProfile, 'id'> & { id?: string }): Promise<RemoteProfile> => ipcRenderer.invoke(IPC_CHANNELS.SSH_SAVE_REMOTE, profile),
    deleteRemote: (id: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SSH_DELETE_REMOTE, id),
    onSetupProgress: (callback: (data: { sessionId: string; status: 'running' | 'completed' | 'error'; message?: string; output?: string; error?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; status: 'running' | 'completed' | 'error'; message?: string; output?: string; error?: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.SSH_SETUP_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SSH_SETUP_PROGRESS, handler);
    },
    checkConnection: (config: SSHConfig): Promise<{
      connected: boolean;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SSH_CHECK_CONNECTION, config),
    teleportSession: (sourceSessionId: string, destinationConfig: SSHConfig): Promise<{
      success: boolean;
      newSessionId?: string;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SSH_TELEPORT_SESSION, { sourceSessionId, destinationConfig }),
    downloadSession: (sessionId: string, config: DownloadSessionConfig): Promise<{
      success: boolean;
      newSessionId?: string;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SSH_DOWNLOAD_SESSION, sessionId, config),
    onDownloadProgress: (callback: (message: string) => void) => {
      const handler = (_: IpcRendererEvent, message: string) => callback(message);
      ipcRenderer.on(IPC_CHANNELS.SSH_DOWNLOAD_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SSH_DOWNLOAD_PROGRESS, handler);
    },
    reconnect: (sessionId: string): Promise<{
      success: boolean;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SSH_RECONNECT, sessionId),
    hasActiveRemoteProcess: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.SSH_HAS_ACTIVE_REMOTE_PROCESS, sessionId),
    hasRecoverableRemoteProcess: (sessionId: string, options?: { closeAfter?: boolean }): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.SSH_HAS_RECOVERABLE_REMOTE_PROCESS, sessionId, options),
    onConnectionLost: (callback: (data: { sessionId: string; reason?: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; reason?: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.SSH_CONNECTION_LOST, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SSH_CONNECTION_LOST, handler);
    },
    onSystemResumed: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.SSH_SYSTEM_RESUMED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SSH_SYSTEM_RESUMED, handler);
    },
    onRemoteTurnRecoverable: (callback: (data: { sessionId: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CLAUDE_REMOTE_TURN_RECOVERABLE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CLAUDE_REMOTE_TURN_RECOVERABLE, handler);
    },
    browseRemoteFiles: (config: SSHConfig, remotePath: string): Promise<{
      success: boolean;
      entries: Array<{ name: string; type: 'file' | 'directory'; permissions: string }>;
      error?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SSH_BROWSE_REMOTE_FILES, config, remotePath),
  },

  // Memory (agent memory system)
  memory: {
    remember: (
      fact: { category: string; content: string; source?: 'user' | 'extracted' | 'agent' },
      projectPath?: string
    ): Promise<{
      id: string;
      category: string;
      content: string;
      createdAt: string;
      updatedAt: string;
      source: string;
      projectPath?: string;
    }> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_REMEMBER, fact, projectPath),

    recall: (
      query: string,
      projectPath: string,
      options?: { limit?: number; category?: string }
    ): Promise<Array<{
      id: string;
      category: string;
      content: string;
      createdAt: string;
      updatedAt: string;
      source: string;
      projectPath?: string;
    }>> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_RECALL, query, projectPath, options),

    forget: (factId: string, projectPath: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_FORGET, factId, projectPath),

    list: (projectPath: string): Promise<Array<{
      id: string;
      category: string;
      content: string;
      createdAt: string;
      updatedAt: string;
      source: string;
      projectPath?: string;
    }>> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LIST, projectPath),

    sync: (projectPath: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SYNC, projectPath),
  },

  // Secure Keys (API key/token interception and secure storage)
  secureKeys: {
    interceptAndReplace: (sessionId: string, text: string): Promise<{
      modifiedText: string;
      keysDetected: Array<{ id: string; type: string; description: string }>;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SECURE_KEYS_INTERCEPT, sessionId, text),

    getKey: (keyId: string): Promise<{
      success: boolean;
      value: string | null;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SECURE_KEYS_GET, keyId),

    listKeys: (sessionId: string): Promise<{
      keys: Array<{ id: string; type: string; description: string }>;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SECURE_KEYS_LIST, sessionId),

    clearSession: (sessionId: string): Promise<{
      success: boolean;
    }> => ipcRenderer.invoke(IPC_CHANNELS.SECURE_KEYS_CLEAR_SESSION, sessionId),
  },

  // QMD (semantic codebase search)
  qmd: {
    getStatus: (): Promise<{
      installed: boolean;
      version?: string;
      collections: Array<{ name: string; path: string; fileCount?: number; lastIndexed?: string }>;
      embeddingsReady: boolean;
      bundled: boolean;
    }> => ipcRenderer.invoke(IPC_CHANNELS.QMD_GET_STATUS),

    ensureIndexed: (projectPath: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_ENSURE_INDEXED, projectPath),

    createCollection: (projectPath: string, mask?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_CREATE_COLLECTION, projectPath, mask),

    generateEmbeddings: (collectionName?: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_GENERATE_EMBEDDINGS, collectionName),

    search: (
      query: string,
      options?: { collection?: string; mode?: 'search' | 'vsearch' | 'query'; limit?: number }
    ): Promise<Array<{ file: string; score: number; content: string }>> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_SEARCH, query, options),

    onIndexingProgress: (
      callback: (data: { projectPath?: string; collectionName?: string; message: string }) => void
    ) => {
      const handler = (
        _: IpcRendererEvent,
        data: { projectPath?: string; collectionName?: string; message: string }
      ) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.QMD_INDEXING_PROGRESS, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.QMD_INDEXING_PROGRESS, handler);
    },

    // Project preference management
    getProjectPreference: (projectPath: string): Promise<'enabled' | 'disabled' | 'unknown'> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_GET_PROJECT_PREFERENCE, projectPath),

    setProjectPreference: (projectPath: string, preference: 'enabled' | 'disabled'): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_SET_PROJECT_PREFERENCE, projectPath, preference),

    shouldPrompt: (projectPath: string): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_SHOULD_PROMPT, projectPath),

    // Listen for QMD prompt requests from main process
    onPromptRequest: (
      callback: (data: { sessionId: string; projectPath: string }) => void
    ) => {
      const handler = (
        _: IpcRendererEvent,
        data: { sessionId: string; projectPath: string }
      ) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.QMD_PROMPT_RESPONSE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.QMD_PROMPT_RESPONSE, handler);
    },

    // Auto-install QMD (downloads Bun + QMD if not available)
    autoInstall: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.QMD_AUTO_INSTALL),
  },

  // MCP (MCP server management)
  mcp: {
    getServers: (sessionId: string, projectPath?: string): Promise<MCPServerInfo[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_GET_SERVERS, sessionId, projectPath),

    getRawConfig: (serverId: string): Promise<Record<string, unknown> | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_GET_RAW_CONFIG, serverId),

    getMarketplace: (): Promise<MarketplaceMCPServer[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_GET_MARKETPLACE),

    install: (serverId: string, authValues: Record<string, string>): Promise<{ success: boolean; error?: string; authUrl?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_INSTALL_SERVER, serverId, authValues),

    installRaw: (serverId: string, config: Record<string, unknown>): Promise<{ success: boolean; error?: string; authUrl?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_INSTALL_SERVER_RAW, serverId, config),

    uninstall: (serverId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_UNINSTALL_SERVER, serverId),
  },

  // Plugins (plugin marketplace management)
  plugins: {
    getPopularMarketplaces: (): Promise<PopularMarketplace[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_POPULAR_MARKETPLACES),

    getMarketplaces: (): Promise<PluginMarketplace[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_MARKETPLACES),

    getInstalled: (): Promise<InstalledPlugin[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_INSTALLED),

    getAvailable: (): Promise<MarketplacePlugin[]> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_GET_AVAILABLE),

    install: (
      pluginId: string,
      marketplace: string,
      options?: { scope?: 'user' | 'project' }
    ): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_INSTALL, pluginId, marketplace, options),

    uninstall: (pluginId: string, marketplace: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_UNINSTALL, pluginId, marketplace),

    enable: (pluginId: string, marketplace: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_ENABLE, pluginId, marketplace),

    disable: (pluginId: string, marketplace: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_DISABLE, pluginId, marketplace),

    addMarketplace: (source: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_ADD_MARKETPLACE, source),

    removeMarketplace: (name: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_REMOVE_MARKETPLACE, name),

    updateMarketplaces: (name?: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGIN_UPDATE_MARKETPLACE, name),
  },

  // Codex (second opinion)
  codex: {
    run: (sessionId: string, prompt: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CODEX_RUN, sessionId, prompt),
    cancel: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.CODEX_CANCEL, sessionId),
    onStreamChunk: (callback: (data: { sessionId: string; content: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; content: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CODEX_STREAM_CHUNK, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CODEX_STREAM_CHUNK, handler);
    },
    onToolCall: (callback: (data: { sessionId: string; toolCall: any }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; toolCall: any }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CODEX_TOOL_CALL, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CODEX_TOOL_CALL, handler);
    },
    onThinking: (callback: (data: { sessionId: string; content: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; content: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CODEX_THINKING, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CODEX_THINKING, handler);
    },
    onComplete: (callback: (data: { sessionId: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CODEX_COMPLETE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CODEX_COMPLETE, handler);
    },
    onError: (callback: (data: { sessionId: string; error: string }) => void) => {
      const handler = (_: IpcRendererEvent, data: { sessionId: string; error: string }) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.CODEX_ERROR, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.CODEX_ERROR, handler);
    },
  },

  // OpenClaw Gateway
  openclaw: {
    createSession: (data: { name: string; openclawConfig: OpenClawConfig }): Promise<Session> =>
      ipcRenderer.invoke(IPC_CHANNELS.OPENCLAW_CREATE_SESSION, data),
  },

  agentrun: {
    listServers: (): Promise<AgentRunServer[]> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_LIST_SERVERS),
    addServer: (data: { url: string; label?: string }): Promise<AgentRunServer> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_ADD_SERVER, data),
    removeServer: (serverId: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_REMOVE_SERVER, serverId),
    refreshServer: (serverId: string): Promise<AgentRunServer> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_REFRESH_SERVER, serverId),
    signIn: (data: { serverId: string; password: string }): Promise<AgentRunServer> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_SIGN_IN, data),
    useApiKey: (data: { serverId: string; apiKey: string }): Promise<AgentRunServer> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_USE_API_KEY, data),
    signOut: (serverId: string): Promise<AgentRunServer | undefined> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_SIGN_OUT, serverId),
    createSession: (input: AgentRunCreateSessionInput): Promise<Session> => ipcRenderer.invoke(IPC_CHANNELS.AGENTRUN_CREATE_SESSION, input),
  },

  jobRoom: {
    get: (rootSessionId: string): Promise<ManagedJobRoom | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.JOB_ROOM_GET, rootSessionId),
    create: (rootSessionId: string, title: string, objective?: string): Promise<ManagedJobRoom> =>
      ipcRenderer.invoke(IPC_CHANNELS.JOB_ROOM_CREATE, rootSessionId, title, objective),
    update: (rootSessionId: string, updates: { title?: string; objective?: string }): Promise<ManagedJobRoom> =>
      ipcRenderer.invoke(IPC_CHANNELS.JOB_ROOM_UPDATE, rootSessionId, updates),
    post: (rootSessionId: string, input: { authorAgentId: string; authorLabel: string; type: JobRoomEntryType; body: string; addressedTo?: string[]; relatedEntryId?: string }): Promise<ManagedJobRoom> =>
      ipcRenderer.invoke(IPC_CHANNELS.JOB_ROOM_POST, rootSessionId, input),
    onChanged: (callback: (room: ManagedJobRoom) => void) => {
      const handler = (_: IpcRendererEvent, room: ManagedJobRoom) => callback(room);
      ipcRenderer.on(IPC_CHANNELS.JOB_ROOM_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.JOB_ROOM_CHANGED, handler);
    },
  },

  tasks: {
    configure: (apiKey: string, team: string): Promise<{ teamId: string; teamKey: string; teamName: string }> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_CONFIGURE, apiKey, team),
    disconnect: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_DISCONNECT),
    list: (): Promise<FocusTask[]> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_LIST),
    create: (title: string): Promise<FocusTask> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_CREATE, title),
    update: (task: FocusTask, updates: Partial<FocusTask>): Promise<FocusTask> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_UPDATE, task, updates),
    reorder: (tasks: FocusTask[]): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_REORDER, tasks),
    archive: (task: FocusTask): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_ARCHIVE, task),
    createStep: (taskId: string, title: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_CREATE_STEP, taskId, title),
    toggleStep: (taskId: string, stepId: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_TOGGLE_STEP, taskId, stepId),
    deleteStep: (taskId: string, stepId: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TASKS_DELETE_STEP, taskId, stepId),
    onChanged: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on(IPC_CHANNELS.TASKS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.TASKS_CHANGED, handler);
    },
  },

  calendar: {
    connect: (clientId: string, clientSecret: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR_CONNECT, clientId, clientSecret),
    disconnect: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR_DISCONNECT),
    status: (): Promise<{ connected: boolean; pomodoro: LegacyCalendarPomodoroState }> => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR_STATUS),
    listEvents: (): Promise<GoogleCalendarEvent[]> => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR_LIST_EVENTS),
    createEvent: (event: Partial<GoogleCalendarEvent>): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR_CREATE_EVENT, event),
    updateEvent: (event: GoogleCalendarEvent, updates: Partial<GoogleCalendarEvent>): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CALENDAR_UPDATE_EVENT, event, updates),
    stopPomodoro: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.POMODORO_STOP),
    submitPomodoroPlan: (chunks: string[]): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.POMODORO_SUBMIT_PLAN, chunks),
    previewPomodoro: (event: GoogleCalendarEvent): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.POMODORO_PREVIEW, event),
    onPomodoroChanged: (callback: (state: LegacyCalendarPomodoroState) => void) => {
      const handler = (_: IpcRendererEvent, state: LegacyCalendarPomodoroState) => callback(state);
      ipcRenderer.on(IPC_CHANNELS.POMODORO_CHANGED, handler);
      return () => { ipcRenderer.removeListener(IPC_CHANNELS.POMODORO_CHANGED, handler); };
    },
  },

  // Update notifications (GitHub release check)
  update: {
    onUpdateAvailable: (callback: (info: { version: string; downloadUrl: string; releaseNotes?: string }) => void) => {
      const handler = (_: IpcRendererEvent, info: { version: string; downloadUrl: string; releaseNotes?: string }) => callback(info);
      ipcRenderer.on(IPC_CHANNELS.UPDATE_AVAILABLE, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_AVAILABLE, handler);
    },
    checkForUpdates: (): Promise<{ version: string; downloadUrl: string; releaseNotes?: string } | null> =>
      ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK),
  },

  // GStack workflow skills
  gstack: {
    getModes: (): Promise<Array<{ id: string; name: string; shortName: string; description: string; color: string; category: string }>> =>
      ipcRenderer.invoke(IPC_CHANNELS.GSTACK_GET_MODES),
    isInstalled: (): Promise<boolean> =>
      ipcRenderer.invoke(IPC_CHANNELS.GSTACK_IS_INSTALLED),
    install: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.GSTACK_INSTALL),
    upgrade: (): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.GSTACK_UPGRADE),
  },

  // Analytics (token usage + cost tracking)
  analytics: {
    getSummary: (): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_GET_SUMMARY),
    getSessionCost: (sessionId: string): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_GET_SESSION_COST, sessionId),
    getTierConfig: (): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_GET_TIER_CONFIG),
    setTierConfig: (config: { monthlyIncludedUsd: number; planName: string }): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_SET_TIER_CONFIG, config),
    getHarnessInsights: (): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_GET_HARNESS_INSIGHTS),
    refreshHistoricalUsage: (options?: { includeSubagents?: boolean; maxFiles?: number }): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_REFRESH_HISTORICAL_USAGE, options),
    runRouterEval: (options?: { limit?: number; includeSubagents?: boolean; useMetaController?: boolean }): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_RUN_ROUTER_EVAL, options),
    recordHarnessSelection: (event: any): Promise<any> =>
      ipcRenderer.invoke(IPC_CHANNELS.ANALYTICS_RECORD_HARNESS_SELECTION, event),
    onTokenEvent: (callback: (data: any) => void) => {
      const handler = (_: IpcRendererEvent, data: any) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.ANALYTICS_TOKEN_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.ANALYTICS_TOKEN_EVENT, handler);
    },
  },

  // Workspace: Machines → Projects → Chats (Codex-style). See src/shared/types/workspace.ts.
  workspace: {
    snapshot: (): Promise<WorkspaceSnapshot> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.SNAPSHOT),
    onChanged: (callback: (snapshot: WorkspaceSnapshot) => void): (() => void) => {
      const handler = (_: IpcRendererEvent, snapshot: WorkspaceSnapshot) => callback(snapshot);
      ipcRenderer.on(WORKSPACE_CHANNELS.CHANGED, handler);
      return () => ipcRenderer.removeListener(WORKSPACE_CHANNELS.CHANGED, handler);
    },
    // Machines
    discoverMachines: (): Promise<DiscoveredSshHost[]> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_DISCOVER),
    addDiscoveredMachines: (aliases: string[]): Promise<Machine[]> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_ADD_DISCOVERED, aliases),
    addMachine: (draft: MachineDraft): Promise<Machine> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_ADD, draft),
    updateMachine: (id: string, patch: Partial<MachineDraft>): Promise<Machine> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_UPDATE, id, patch),
    removeMachine: (id: string): Promise<void> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_REMOVE, id),
    testMachine: (
      idOrDraft: string | MachineDraft,
    ): Promise<MachineStatus & { homeDir?: string; codexInstalled?: boolean; claudeInstalled?: boolean }> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_TEST, idOrDraft),
    connectMachine: (id: string): Promise<MachineStatus> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_CONNECT, id),
    browseMachine: (
      machineId: string,
      path?: string,
    ): Promise<{ path: string; parent?: string; entries: RemoteDirEntry[] }> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_BROWSE, machineId, path),
    setMachinePassphrase: (id: string, passphrase: string, remember: boolean): Promise<void> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.MACHINES_SET_PASSPHRASE, id, passphrase, remember),
    refreshFromCodex: (): Promise<{ projectsAdded: number; projectsPinned: number }> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.REFRESH_FROM_CODEX),
    // Projects
    pickLocalProject: (): Promise<Project | null> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.PROJECTS_PICK_LOCAL),
    addProject: (input: { machineId: string; path: string; name?: string }): Promise<Project> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.PROJECTS_ADD, input),
    updateProject: (
      id: string,
      patch: { name?: string; pinned?: boolean; order?: number; runMode?: 'local' | 'worktree'; lastModel?: string; captainModel?: string; captainWatchesCrew?: boolean },
    ): Promise<Project> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.PROJECTS_UPDATE, id, patch),
    removeProject: (id: string): Promise<void> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.PROJECTS_REMOVE, id),
    moveProject: (id: string, beforeId: string | null, opts?: { order?: string[]; pinned?: boolean }): Promise<void> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.PROJECTS_MOVE, id, beforeId, opts),
    revealProject: (id: string): Promise<void> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.PROJECTS_REVEAL, id),
    // Chats
    createChatInProject: (opts: CreateChatInProjectOptions): Promise<Session> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CHAT_CREATE_IN_PROJECT, opts),
    listChatBranches: (sessionId: string): Promise<ChatBranchList> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CHAT_LIST_BRANCHES, sessionId),
    prepareChatWorktree: (sessionId: string, baseBranch?: string): Promise<Session> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CHAT_PREPARE_WORKTREE, sessionId, baseBranch),
    // Captain (per-project coordinator chat)
    ensureCaptain: (projectId: string): Promise<Session> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CAPTAIN_ENSURE, projectId),
    // A mission Captain: started by hand, runs the agents it starts (nested under it).
    startCaptain: (projectId: string, opts?: StartCaptainOptions): Promise<Session> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CAPTAIN_START, projectId, opts),
    // An existing chat becomes a mission Captain (and back).
    promoteToCaptain: (sessionId: string): Promise<Session> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CAPTAIN_PROMOTE, sessionId),
    demoteCaptain: (sessionId: string): Promise<Session> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CAPTAIN_DEMOTE, sessionId),
    listCaptainMessages: (projectId: string): Promise<AgentBusLogEntry[]> =>
      ipcRenderer.invoke(WORKSPACE_CHANNELS.CAPTAIN_MESSAGES_LIST, projectId),
    ackCaptainDelivery: (id: string, state: 'delivered' | 'queued' | 'failed', error?: string): void =>
      ipcRenderer.send(WORKSPACE_CHANNELS.CAPTAIN_DELIVER_ACK, id, state, error),
    onCaptainMessagesChanged: (callback: (entry: AgentBusLogEntry) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, entry: AgentBusLogEntry) => callback(entry);
      ipcRenderer.on(WORKSPACE_CHANNELS.CAPTAIN_MESSAGES_CHANGED, handler);
      return () => ipcRenderer.removeListener(WORKSPACE_CHANNELS.CAPTAIN_MESSAGES_CHANGED, handler);
    },
    onCaptainDeliver: (
      callback: (delivery: { id: string; fromSessionId: string; toSessionId: string; text: string }) => void,
    ): (() => void) => {
      const handler = (_event: IpcRendererEvent, delivery: { id: string; fromSessionId: string; toSessionId: string; text: string }) => callback(delivery);
      ipcRenderer.on(WORKSPACE_CHANNELS.CAPTAIN_DELIVER, handler);
      return () => ipcRenderer.removeListener(WORKSPACE_CHANNELS.CAPTAIN_DELIVER, handler);
    },
  },
};

// Expose the API to the renderer process
contextBridge.exposeInMainWorld('electronAPI', electronAPI);

// Type declaration for the renderer
export type ElectronAPI = typeof electronAPI;
