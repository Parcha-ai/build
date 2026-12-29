// IPC Channel Names

export const IPC_CHANNELS = {
  // Auth channels
  AUTH_LOGIN: 'auth:login',
  AUTH_LOGOUT: 'auth:logout',
  AUTH_GET_USER: 'auth:get-user',
  AUTH_GET_REPOS: 'auth:get-repos',
  AUTH_STATUS: 'auth:status',
  AUTH_CHECK_PROVIDERS: 'auth:check-providers',
  AUTH_SETUP_PROVIDER: 'auth:setup-provider',
  ANTIGRAVITY_SIGNIN_START: 'antigravity:signin-start',
  ANTIGRAVITY_SIGNIN_SUBMIT: 'antigravity:signin-submit',
  ANTIGRAVITY_SIGNIN_CANCEL: 'antigravity:signin-cancel',
  ANTIGRAVITY_SIGNIN_STATUS: 'antigravity:signin-status',

  // Parable subscription setup
  PARABLE_GET_STATUS: 'parable:get-status',
  PARABLE_GET_SETUP_COMMAND: 'parable:get-setup-command',
  PARABLE_SETUP_START: 'parable:setup-start',
  PARABLE_AUTH_START: 'parable:auth-start',
  PARABLE_AUTH_CANCEL: 'parable:auth-cancel',
  PARABLE_AUTH_GET_RUN: 'parable:auth-get-run',
  PARABLE_AUTH_EVENT: 'parable:auth-event',
  PARABLE_CONFIG_GET: 'parable:config-get',
  PARABLE_CONFIG_SET: 'parable:config-set',
  PARABLE_CONFIG_GET_DATA: 'parable:config-get-data',
  PARABLE_CONFIG_SET_DATA: 'parable:config-set-data',
  PARABLE_SYNC_AUTH_SSH: 'parable:sync-auth-ssh',

  // Session channels
  SESSION_CREATE: 'session:create',
  SESSION_START: 'session:start',
  SESSION_STOP: 'session:stop',
  SESSION_DELETE: 'session:delete',
  SESSION_LIST: 'session:list',
  SESSION_GET: 'session:get',
  SESSION_UPDATE: 'session:update',
  SESSION_SET_ARCHIVED: 'session:set-archived',
  SESSION_AUTO_TITLE: 'session:auto-title',
  SESSION_REWIND_FORK: 'session:rewind-fork',
  SESSION_CREATE_FORK: 'session:create-fork', // Create conversation fork
  SESSION_FAST_STACK_FORK: 'session:fast-stack-fork', // One-shot in-place fork for an immediate queued turn
  SESSION_GET_FORK_GROUP: 'session:get-fork-group', // Get all forks in a conversation group
  SESSION_SCAN_REMOTE: 'session:scan-remote',
  SESSION_STATUS_CHANGED: 'session:status-changed',
  SESSION_LIST_UPDATED: 'session:list-updated',

  // Docker channels
  DOCKER_STATUS: 'docker:status',
  DOCKER_CONTAINER_STATS: 'docker:container-stats',
  DOCKER_CONTAINER_LOGS: 'docker:container-logs',
  DOCKER_REMOTE_OVERVIEW: 'docker:remote-overview',

  // Terminal channels
  SANDBOX_STATE: 'sandbox:state',
  SANDBOX_WAKE: 'sandbox:wake',
  TERMINAL_CREATE: 'terminal:create',
  TERMINAL_LISTEN: 'terminal:listen',
  TERMINAL_EXIT: 'terminal:exit',
  TERMINAL_INPUT: 'terminal:input',
  TERMINAL_OUTPUT: 'terminal:output',
  TERMINAL_RESIZE: 'terminal:resize',
  TERMINAL_CLOSE: 'terminal:close',

  // Git channels
  GIT_STATUS: 'git:status',
  GIT_LOG: 'git:log',
  GIT_BRANCHES: 'git:branches',
  GIT_CREATE_BRANCH: 'git:create-branch',
  GIT_STAGE: 'git:stage',
  GIT_UNSTAGE: 'git:unstage',
  GIT_IDENTITY: 'git:identity',
  GIT_CHECKOUT: 'git:checkout',
  GIT_DIFF: 'git:diff',
  GIT_COMMIT: 'git:commit',
  GIT_OWNER: 'git:owner',
  GIT_PUSH: 'git:push',
  GIT_PULL: 'git:pull',
  GIT_CLONE: 'git:clone',
  GIT_REMOTE_BRANCH: 'git:remote-branch',
  GIT_WATCH_BRANCH: 'git:watch-branch',
  GIT_UNWATCH_BRANCH: 'git:unwatch-branch',
  GIT_BRANCH_CHANGED: 'git:branch-changed',
  GIT_PULL_REQUEST_STATUS: 'git:pull-request-status',
  GIT_PULL_REQUEST_BOARD: 'git:pull-request-board',

  // Claude channels
  AGENTRUN_WATCH_CHATS: 'agentrun:watch-chats',
  AGENTRUN_SNAPSHOT: 'agentrun:snapshot',
  AGENTRUN_STOP: 'agentrun:stop',
  CLAUDE_SEND_MESSAGE: 'claude:send-message',
  CLAUDE_NOTE_HARNESS_SWITCH: 'claude:note-harness-switch',
  CLAUDE_RESUME_REMOTE_TURN: 'claude:resume-remote-turn',
  CLAUDE_GET_MESSAGES: 'claude:get-messages',
  CLAUDE_HAS_BUILD_TRANSCRIPT: 'claude:has-build-transcript',
  CLAUDE_GET_MODELS: 'claude:get-models',
  CLAUDE_STREAM_CHUNK: 'claude:stream-chunk',
  CLAUDE_THINKING_CHUNK: 'claude:thinking-chunk',
  CLAUDE_STREAM_END: 'claude:stream-end',
  /** A steer split the running turn: finalized pre-steer output + the steer rows. */
  CLAUDE_STREAM_SEGMENT: 'claude:stream-segment',
  CLAUDE_STREAM_ERROR: 'claude:stream-error',
  CLAUDE_TOOL_CALL: 'claude:tool-call',
  CLAUDE_TOOL_RESULT: 'claude:tool-result',
  CLAUDE_SYSTEM_INFO: 'claude:system-info',
  CLAUDE_CANCEL: 'claude:cancel',
  CLAUDE_PERMISSION_REQUEST: 'claude:permission-request',
  CLAUDE_PERMISSION_RESPONSE: 'claude:permission-response',
  CLAUDE_QUESTION_REQUEST: 'claude:question-request',
  CLAUDE_QUESTION_RESPONSE: 'claude:question-response',
  CLAUDE_COMPACTION_STATUS: 'claude:compaction-status',
  CLAUDE_CONTEXT_USAGE: 'claude:context-usage',
  CLAUDE_COMPACTION_COMPLETE: 'claude:compaction-complete',
  CLAUDE_WAKEUP_FIRED: 'claude:wakeup-fired',
  CLAUDE_PLAN_CONTENT: 'claude:plan-content',
  CLAUDE_PLAN_APPROVAL_REQUEST: 'claude:plan-approval-request',
  CLAUDE_PLAN_APPROVAL_RESPONSE: 'claude:plan-approval-response',
  CLAUDE_INJECT_MESSAGE: 'claude:inject-message', // Inject message into active query via streamInput
  CLAUDE_HAS_ACTIVE_QUERY: 'claude:has-active-query', // Check if session has active query
  CLAUDE_SET_PERMISSION_MODE: 'claude:set-permission-mode', // Update permission mode mid-stream (used by GREP IT! button)
  CLAUDE_PERMISSION_MODE_CHANGED: 'claude:permission-mode-changed', // Notify renderer of permission mode change from main
  CLAUDE_BACKGROUND_TASK_OUTPUT: 'claude:background-task-output', // Output updates from backgrounded Bash commands
  CLAUDE_TASK_NOTIFICATION: 'claude:task-notification', // Background task completed/failed/stopped
  CLAUDE_TASK_PROGRESS: 'claude:task-progress', // Background task intermediate progress
  CLAUDE_TASK_UPDATED: 'claude:task-updated', // Background task status delta patch
  CLAUDE_BTW_ASK: 'claude:btw-ask', // Ephemeral side question (bypasses conversation history)
  CLAUDE_BTW_RESPONSE: 'claude:btw-response', // Streaming response chunks for /btw
  CLAUDE_RC_START: 'claude:rc-start', // Start remote control session
  CLAUDE_RC_STOP: 'claude:rc-stop', // Stop remote control session
  CLAUDE_REWIND_PREVIEW: 'claude:rewind-preview', // dryRun rewind to see file changes
  CLAUDE_REWIND_EXECUTE: 'claude:rewind-execute', // actually rewind files + fork session
  CLAUDE_RC_STARTED: 'claude:rc-started', // Remote control session started (URL detected)
  CLAUDE_RC_STOPPED: 'claude:rc-stopped', // Remote control session stopped

  // Browser preview channels
  BROWSER_NAVIGATE: 'browser:navigate',
  BROWSER_NAVIGATE_TO: 'browser:navigate-to',
  BROWSER_ELEMENT_SELECTED: 'browser:element-selected',
  BROWSER_INJECT_INSPECTOR: 'browser:inject-inspector',
  BROWSER_CAPTURE_SNAPSHOT: 'browser:capture-snapshot',
  BROWSER_GET_SNAPSHOT: 'browser:get-snapshot',
  BROWSER_CLEAR_STORAGE: 'browser:clear-storage',
  BROWSER_LIST_ARC_PROFILES: 'browser:list-arc-profiles',
  BROWSER_IMPORT_ARC_COOKIES: 'browser:import-arc-cookies',
  BROWSER_ARC_SYNC_STATE: 'browser:arc-sync-state',       // () => ArcSyncState
  BROWSER_ARC_SYNC_NOW: 'browser:arc-sync-now',           // (profileId?) => ArcSyncResult   (every Build browser)
  BROWSER_ARC_SYNC_SET_AUTO: 'browser:arc-sync-set-auto', // (auto: boolean) => ArcSyncState
  BROWSER_ARC_SYNC_CHANGED: 'browser:arc-sync-changed',   // main → renderer event: ArcSyncState
  BROWSER_UPDATE: 'browser:update', // Stagehand screenshot/URL updates
  BROWSER_OPEN_PANEL: 'browser:open-panel', // Request to open browser panel
  BROWSER_REGISTER: 'browser:register', // Webview registration from renderer
  BROWSER_CHAT_INSERT: 'browser:chat-insert', // Browser renderer -> main app composer
  BROWSER_FILL_CREDENTIALS: 'browser:fill-credentials', // App renderer -> main: fill a 1Password login into a webview
  ONEPASSWORD_STATUS: 'onepassword:status',
  ONEPASSWORD_LIST_FOR_URL: 'onepassword:list-for-url',
  ONEPASSWORD_FILL_SHORTCUT: 'onepassword:fill-shortcut', // Main -> renderer: Cmd+Backslash pressed inside a webview

  // Design mode (Open Design integration) channels
  DESIGN_OPEN_PANEL: 'design:open-panel', // Main -> renderer: open design panel for a session
  DESIGN_GET_STATUS: 'design:get-status', // Renderer -> main: daemon status + session workspace
  DESIGN_ENSURE_WORKSPACE: 'design:ensure-workspace', // Renderer -> main: start daemon + create/attach project
  DESIGN_START_RUN: 'design:start-run', // Renderer -> main: start DesignMode with a brief and open its panel
  DESIGN_PUSH_WORKSPACE: 'design:push-workspace', // Renderer -> main: sync SSH mirror to remote now

  // Settings channels
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  SETTINGS_RESET: 'settings:reset',
  SETTINGS_GET_API_KEY: 'settings:get-api-key',
  SETTINGS_SET_API_KEY: 'settings:set-api-key',
  SETTINGS_GET_GOOGLE_API_KEY: 'settings:get-google-api-key',
  SETTINGS_SET_GOOGLE_API_KEY: 'settings:set-google-api-key',

  // App channels
  APP_GET_VERSION: 'app:get-version',
  APP_OPEN_EXTERNAL: 'app:open-external',
  APP_OPEN_PATH: 'app:open-path',
  APP_GET_PATH: 'app:get-path',
  APP_SHOW_DIALOG: 'app:show-dialog',
  APP_CAPTURE_SCREEN: 'app:capture-screen',
  APP_CMD_R_PRESSED: 'app:cmd-r-pressed',
  APP_SHORTCUT_TRIGGERED: 'app:shortcut-triggered',
  APP_OPEN_BROWSER_WINDOW: 'app:open-browser-window',
  APP_CLOSE_BROWSER_WINDOW: 'app:close-browser-window',

  // Dev mode channels
  DEV_OPEN_LOCAL_REPO: 'dev:open-local-repo',
  DEV_CREATE_SESSION: 'dev:create-session',
  DEV_CREATE_TELEPORT_SESSION: 'dev:create-teleport-session',
  DEV_CHECK_GIT_REPO: 'dev:check-git-repo',
  DEV_GET_BRANCHES: 'dev:get-branches',
  DEV_CHECK_WORKTREE_SETUP: 'dev:check-worktree-setup',
  DEV_SAVE_WORKTREE_SCRIPT: 'dev:save-worktree-script',
  DEV_SAVE_WORKTREE_INSTRUCTIONS: 'dev:save-worktree-instructions',
  DEV_EXECUTE_WORKTREE_SETUP: 'dev:execute-worktree-setup',
  DEV_SETUP_PROGRESS: 'dev:setup-progress',
  DEV_CHECK_CLAUDE_CLI: 'dev:check-claude-cli',

  // File system channels
  FS_LIST_FILES: 'fs:list-files',
  FS_READ_FILE: 'fs:read-file',
  FS_OPEN_PATH: 'fs:open-path',
  FS_WRITE_FILE: 'fs:write-file',
  FS_SEARCH_FILES: 'fs:search-files',
  FS_SEARCH_SYMBOLS: 'fs:search-symbols',

  // Audio channels
  AUDIO_TRANSCRIBE: 'audio:transcribe',
  AUDIO_TTS_STREAM: 'audio:tts-stream',
  AUDIO_TTS_CANCEL: 'audio:tts-cancel',
  AUDIO_TTS_CHUNK: 'audio:tts-chunk',
  AUDIO_TTS_COMPLETE: 'audio:tts-complete',
  AUDIO_TTS_ERROR: 'audio:tts-error',
  AUDIO_GET_VOICES: 'audio:get-voices',
  AUDIO_SETTINGS_GET: 'audio:settings-get',
  AUDIO_SETTINGS_SET: 'audio:settings-set',
  AUDIO_GET_OPENAI_KEY: 'audio:get-openai-key',
  AUDIO_SET_OPENAI_KEY: 'audio:set-openai-key',
  AUDIO_REQUEST_MICROPHONE_PERMISSION: 'audio:request-microphone-permission', // macOS microphone permission
  AUDIO_CHECK_MICROPHONE_PERMISSION: 'audio:check-microphone-permission', // Check if microphone permission granted

  // Realtime transcription channels
  REALTIME_CONNECT: 'realtime:connect',
  REALTIME_DISCONNECT: 'realtime:disconnect',
  REALTIME_SEND_AUDIO: 'realtime:send-audio',
  REALTIME_COMMIT_AUDIO: 'realtime:commit-audio',
  REALTIME_CLEAR_AUDIO: 'realtime:clear-audio',
  REALTIME_TRANSCRIPTION_DELTA: 'realtime:transcription-delta',
  REALTIME_TRANSCRIPTION_COMPLETED: 'realtime:transcription-completed',
  REALTIME_SPEECH_STARTED: 'realtime:speech-started',
  REALTIME_SPEECH_STOPPED: 'realtime:speech-stopped',
  REALTIME_ERROR: 'realtime:error',
  REALTIME_CONNECTED: 'realtime:connected',
  REALTIME_DISCONNECTED: 'realtime:disconnected',

  // Extension channels (commands, skills, agents)
  EXTENSION_SCAN_COMMANDS: 'extension:scan-commands',
  EXTENSION_SCAN_SKILLS: 'extension:scan-skills',
  EXTENSION_SCAN_AGENTS: 'extension:scan-agents',
  EXTENSION_GET_COMMAND: 'extension:get-command',
  EXTENSION_INSTALL_SKILL: 'extension:install-skill',
  EXTENSION_LIST_AVAILABLE_SKILLS: 'extension:list-available-skills',

  // Auto-resume channels (for Ralph Loop/Build It mode)
  AUTO_RESUME_SAVE_STATE: 'auto-resume:save-state',
  AUTO_RESUME_GET_STATE: 'auto-resume:get-state',
  AUTO_RESUME_CLEAR_STATE: 'auto-resume:clear-state',
  AUTO_RESUME_TRIGGER: 'auto-resume:trigger',

  // SSH channels
  SSH_TEST_CONNECTION: 'ssh:test-connection',
  SSH_INSTALL_CLI: 'ssh:install-cli',
  SSH_CREATE_SESSION: 'ssh:create-session',
  SSH_LIST_RESUME_CANDIDATES: 'ssh:list-resume-candidates',
  SSH_SYNC_SETTINGS: 'ssh:sync-settings',
  SSH_RUN_WORKTREE_SCRIPT: 'ssh:run-worktree-script',
  SSH_GET_SAVED_CONFIG: 'ssh:get-saved-config',
  SSH_GET_HOST_CONFIG: 'ssh:get-host-config',
  SSH_SAVE_CONFIG: 'ssh:save-config',
  SSH_LIST_REMOTES: 'ssh:list-remotes',
  SSH_SAVE_REMOTE: 'ssh:save-remote',
  SSH_DELETE_REMOTE: 'ssh:delete-remote',
  SSH_SETUP_PROGRESS: 'ssh:setup-progress',
  SSH_CHECK_CONNECTION: 'ssh:check-connection',
  SSH_TELEPORT_SESSION: 'ssh:teleport-session',
  SSH_DOWNLOAD_SESSION: 'ssh:download-session',
  SSH_DOWNLOAD_PROGRESS: 'ssh:download-progress',
  SSH_RECONNECT: 'ssh:reconnect',
  SSH_CONNECTION_LOST: 'ssh:connection-lost',
  SSH_SYSTEM_RESUMED: 'ssh:system-resumed',
  CLAUDE_REMOTE_TURN_RECOVERABLE: 'claude:remote-turn-recoverable',
  SSH_HAS_ACTIVE_REMOTE_PROCESS: 'ssh:has-active-remote-process',
  SSH_HAS_RECOVERABLE_REMOTE_PROCESS: 'ssh:has-recoverable-remote-process',
  SSH_BROWSE_REMOTE_FILES: 'ssh:browse-remote-files',

  // Secure Keys channels (API key/token interception)
  SECURE_KEYS_INTERCEPT: 'secure-keys:intercept',
  SECURE_KEYS_GET: 'secure-keys:get',
  SECURE_KEYS_LIST: 'secure-keys:list',
  SECURE_KEYS_CLEAR_SESSION: 'secure-keys:clear-session',

  // OpenAI Realtime voice mode channels.
  VOICE_CREATE_REALTIME_SESSION: 'voice:create-realtime-session',
  VOICE_CREATE_LIVE_SESSION: 'voice:create-live-session',
  VOICE_GET_CONFIGURATION: 'voice:get-configuration',
  VOICE_LOG_ROUTING_EVENT: 'voice:log-routing-event',
  VOICE_APPEND_MEMORY: 'voice:append-memory',
  VOICE_GET_MEMORY: 'voice:get-memory',
  VOICE_DEPLOY_REMOTE_AGENT: 'voice:deploy-remote-agent',
  VOICE_GET_REMOTE_AGENT_STATUS: 'voice:get-remote-agent-status',
  VOICE_STOP_REMOTE_AGENT: 'voice:stop-remote-agent',

  // Memory channels (agent memory system)
  MEMORY_REMEMBER: 'memory:remember',
  MEMORY_RECALL: 'memory:recall',
  MEMORY_FORGET: 'memory:forget',
  MEMORY_LIST: 'memory:list',
  MEMORY_SYNC: 'memory:sync',

  // MCP channels (MCP server management)
  MCP_GET_SERVERS: 'mcp:get-servers',
  MCP_GET_RAW_CONFIG: 'mcp:get-raw-config',
  MCP_GET_MARKETPLACE: 'mcp:get-marketplace',
  MCP_INSTALL_SERVER: 'mcp:install-server',
  MCP_INSTALL_SERVER_RAW: 'mcp:install-server-raw',
  MCP_UNINSTALL_SERVER: 'mcp:uninstall-server',

  // Pomodoro focus timer + menu-bar controls
  POMODORO_GET_STATE: 'pomodoro:get-state',
  POMODORO_START: 'pomodoro:start',
  POMODORO_PAUSE: 'pomodoro:pause',
  POMODORO_RESUME: 'pomodoro:resume',
  POMODORO_STOP: 'pomodoro:stop',
  POMODORO_STATE_CHANGED: 'pomodoro:state-changed',
  POMODORO_UI_REQUESTED: 'pomodoro:ui-requested',

  // Roma task tracker (hosted MCP at api.roma.app)
  ROMA_STATUS: 'roma:status',
  ROMA_CONNECT: 'roma:connect',
  ROMA_CANCEL_CONNECT: 'roma:cancel-connect',
  ROMA_DISCONNECT: 'roma:disconnect',
  ROMA_SELECT_LIST: 'roma:select-list',
  ROMA_LIST_TASKS: 'roma:list-tasks',
  ROMA_CREATE_TASK: 'roma:create-task',
  ROMA_CREATE_TASKS: 'roma:create-tasks',
  ROMA_UPDATE_TASK: 'roma:update-task',
  ROMA_DELETE_TASK: 'roma:delete-task',
  ROMA_OPEN: 'roma:open',
  ROMA_CHANGED: 'roma:changed',

  // ChatGPT Dot (Q) — read-only status for the pinned Q row
  DOT_GET_STATE: 'dot:get-state',
  DOT_REFRESH: 'dot:refresh',
  DOT_STATE_CHANGED: 'dot:state-changed',
  DOT_IMPORT_ARC_LOGIN: 'dot:import-arc-login',

  // Plugin channels (plugin marketplace management)
  PLUGIN_GET_POPULAR_MARKETPLACES: 'plugin:get-popular-marketplaces',
  PLUGIN_GET_MARKETPLACES: 'plugin:get-marketplaces',
  PLUGIN_GET_INSTALLED: 'plugin:get-installed',
  PLUGIN_GET_AVAILABLE: 'plugin:get-available',
  PLUGIN_INSTALL: 'plugin:install',
  PLUGIN_UNINSTALL: 'plugin:uninstall',
  PLUGIN_ENABLE: 'plugin:enable',
  PLUGIN_DISABLE: 'plugin:disable',
  PLUGIN_ADD_MARKETPLACE: 'plugin:add-marketplace',
  PLUGIN_REMOVE_MARKETPLACE: 'plugin:remove-marketplace',
  PLUGIN_UPDATE_MARKETPLACE: 'plugin:update-marketplace',

  // GStack channels (workflow skills)
  GSTACK_GET_MODES: 'gstack:get-modes',
  GSTACK_IS_INSTALLED: 'gstack:is-installed',
  GSTACK_INSTALL: 'gstack:install',
  GSTACK_UPGRADE: 'gstack:upgrade',

  // OpenClaw channels
  OPENCLAW_CREATE_SESSION: 'openclaw:create-session',

  // AgentRun servers
  AGENTRUN_LIST_SERVERS: 'agentrun:list-servers',
  AGENTRUN_ADD_SERVER: 'agentrun:add-server',
  AGENTRUN_REMOVE_SERVER: 'agentrun:remove-server',
  AGENTRUN_REFRESH_SERVER: 'agentrun:refresh-server',
  AGENTRUN_SIGN_IN: 'agentrun:sign-in',
  AGENTRUN_USE_API_KEY: 'agentrun:use-api-key',
  AGENTRUN_SIGN_OUT: 'agentrun:sign-out',
  AGENTRUN_CREATE_SESSION: 'agentrun:create-session',

  // Managed multi-agent sessions / shared Job Room
  JOB_ROOM_GET: 'job-room:get',
  JOB_ROOM_CREATE: 'job-room:create',
  JOB_ROOM_UPDATE: 'job-room:update',
  JOB_ROOM_POST: 'job-room:post',
  JOB_ROOM_CHANGED: 'job-room:changed',

  // Shared remote task backend (Linear is canonical)
  TASKS_CONFIGURE: 'tasks:configure',
  TASKS_DISCONNECT: 'tasks:disconnect',
  TASKS_LIST: 'tasks:list',
  TASKS_CREATE: 'tasks:create',
  TASKS_UPDATE: 'tasks:update',
  TASKS_REORDER: 'tasks:reorder',
  TASKS_ARCHIVE: 'tasks:archive',
  TASKS_CREATE_STEP: 'tasks:create-step',
  TASKS_TOGGLE_STEP: 'tasks:toggle-step',
  TASKS_DELETE_STEP: 'tasks:delete-step',
  TASKS_CHANGED: 'tasks:changed',

  CALENDAR_CONNECT: 'calendar:connect',
  CALENDAR_DISCONNECT: 'calendar:disconnect',
  CALENDAR_STATUS: 'calendar:status',
  CALENDAR_LIST_EVENTS: 'calendar:list-events',
  CALENDAR_CREATE_EVENT: 'calendar:create-event',
  CALENDAR_UPDATE_EVENT: 'calendar:update-event',
  CALENDAR_CHANGED: 'calendar:changed',
  POMODORO_STATE: 'pomodoro:state',
  POMODORO_SUBMIT_PLAN: 'pomodoro:submit-plan',
  POMODORO_PREVIEW: 'pomodoro:preview',
  POMODORO_CHANGED: 'pomodoro:changed',

  // Codex channels (second opinion / direct invocation)
  CODEX_RUN: 'codex:run',
  CODEX_STREAM_CHUNK: 'codex:stream-chunk',
  CODEX_TOOL_CALL: 'codex:tool-call',
  CODEX_THINKING: 'codex:thinking',
  CODEX_COMPLETE: 'codex:complete',
  CODEX_ERROR: 'codex:error',
  CODEX_CANCEL: 'codex:cancel',

  // QMD channels (semantic codebase search)
  QMD_GET_STATUS: 'qmd:get-status',
  QMD_ENSURE_INDEXED: 'qmd:ensure-indexed',
  QMD_CREATE_COLLECTION: 'qmd:create-collection',
  QMD_GENERATE_EMBEDDINGS: 'qmd:generate-embeddings',
  QMD_SEARCH: 'qmd:search',
  QMD_INDEXING_PROGRESS: 'qmd:indexing-progress',
  QMD_GET_PROJECT_PREFERENCE: 'qmd:get-project-preference',
  QMD_SET_PROJECT_PREFERENCE: 'qmd:set-project-preference',
  QMD_SHOULD_PROMPT: 'qmd:should-prompt',
  QMD_PROMPT_RESPONSE: 'qmd:prompt-response', // Event sent to renderer to show QMD prompt
  QMD_AUTO_INSTALL: 'qmd:auto-install', // Auto-install QMD (downloads Bun + QMD)

  // Analytics channels (token usage + cost tracking)
  ANALYTICS_GET_SUMMARY: 'analytics:get-summary',
  ANALYTICS_GET_SESSION_COST: 'analytics:get-session-cost',
  ANALYTICS_GET_TIER_CONFIG: 'analytics:get-tier-config',
  ANALYTICS_SET_TIER_CONFIG: 'analytics:set-tier-config',
  ANALYTICS_GET_HARNESS_INSIGHTS: 'analytics:get-harness-insights',
  ANALYTICS_REFRESH_HISTORICAL_USAGE: 'analytics:refresh-historical-usage',
  ANALYTICS_RUN_ROUTER_EVAL: 'analytics:run-router-eval',
  ANALYTICS_RECORD_HARNESS_SELECTION: 'analytics:record-harness-selection',
  ANALYTICS_TOKEN_EVENT: 'analytics:token-event', // Real-time event pushed to renderer

  // Auto Build mode (intelligent model routing)
  CLAUDE_AUTO_ROUTE_DECISION: 'claude:auto-route-decision',

  // Update channels (GitHub release check)
  UPDATE_CHECK: 'update:check',
  UPDATE_AVAILABLE: 'update:available',
} as const;

export type IPCChannel = typeof IPC_CHANNELS[keyof typeof IPC_CHANNELS];
