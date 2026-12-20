import fs from 'node:fs';
import path from 'node:path';
import { randomInt } from 'node:crypto';

const STATE_VERSION = 2;
const STARTUP_STATE_VERSION = 1;
const STARTUP_STATE_CLAIM_GRACE_MS = 30 * 1000;
export const WORKSPACE_RECOVERY_TIMEOUT_MS = 60_000;
const TARGET_TOOLS = new Set([
  'performance_start_trace',
  'performance_stop_trace',
  'performance_analyze_insight',
  'chrome_read_page',
  'chrome_computer',
  'chrome_navigate',
  'chrome_screenshot',
  'chrome_switch_tab',
  'chrome_get_web_content',
  'chrome_network_request',
  'chrome_network_capture',
  'chrome_javascript',
  'chrome_click_element',
  'chrome_fill_or_select',
  'chrome_request_element_selection',
  'chrome_keyboard',
  'chrome_console',
  'chrome_upload_file',
  'chrome_handle_dialog',
  'chrome_gif_recorder',
  'chrome_bookmark_add',
]);
const BACKGROUND_TOOLS = new Set([
  'performance_start_trace',
  'performance_stop_trace',
  'performance_analyze_insight',
  'chrome_read_page',
  'chrome_javascript',
  'chrome_network_request',
  'chrome_network_capture',
  'chrome_switch_tab',
  'chrome_navigate',
  'chrome_screenshot',
  'chrome_get_web_content',
  'chrome_computer',
  'chrome_console',
  'chrome_upload_file',
  'chrome_handle_dialog',
  'chrome_gif_recorder',
  'chrome_bookmark_add',
]);
const FOREGROUND_TOOLS = new Set(['chrome_request_element_selection']);
const FLOW_TOOL_PREFIX = 'flow.';

function asPositiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function parseTextContent(content) {
  if (!Array.isArray(content)) return null;
  const textItem = content.find((item) => item?.type === 'text' && typeof item.text === 'string');
  if (!textItem) return null;
  try {
    return JSON.parse(textItem.text);
  } catch {
    return null;
  }
}

function parseToolData(message) {
  const outer = parseTextContent(message?.result?.content);
  if (!outer) return null;
  const nested = parseTextContent(outer?.data?.content);
  return nested || outer;
}

function toolResultIsError(message) {
  if (message?.result?.isError === true) return true;
  const outer = parseTextContent(message?.result?.content);
  return outer?.data?.isError === true;
}

function recoveryErrorCode(error) {
  const code = error?.code;
  if (typeof code === 'string' && /^(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOENT|EPERM|EACCES)$/u.test(code)) {
    return code;
  }
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/startup bootstrap is stale/u.test(message)) return 'STARTUP_STALE';
  if (/startup Edge window is not visible/u.test(message)) return 'STARTUP_PENDING';
  if (/no longer exists/u.test(message)) return 'WINDOW_DISAPPEARED';
  if (/ownership|marker|Multiple browser tabs|Multiple Edge windows/u.test(message)) return 'OWNERSHIP_REJECTED';
  if (/Timed out|timeout|timed out/u.test(message)) return 'HELPER_TIMEOUT';
  if (/could not enumerate browser windows/u.test(message)) return 'EXTENSION_ENUMERATION_FAILED';
  if (/could not be created|invalid response|upstream tool returned an error/u.test(message)) return 'EXTENSION_TOOL_FAILED';
  return 'OTHER';
}

function loadState(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state?.version !== STATE_VERSION) return null;
    const windowId = asPositiveInteger(state.windowId);
    const tabId = asPositiveInteger(state.tabId);
    const hwnd = asPositiveInteger(state.hwnd);
    const windowMarker = asPositiveInteger(state.windowMarker);
    const processId = asPositiveInteger(state.processId);
    const processStartTimeUtc =
      typeof state.processStartTimeUtc === 'string' && state.processStartTimeUtc
        ? state.processStartTimeUtc
        : null;
    const visible = state.visible === true;
    return windowId && tabId && hwnd && windowMarker
      ? { windowId, tabId, hwnd, windowMarker, processId, processStartTimeUtc, visible }
      : null;
  } catch {
    return null;
  }
}

function loadStartupState(file, now) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '');
    const state = JSON.parse(text);
    if (state?.version !== STARTUP_STATE_VERSION) return null;
    if (typeof state.nonce !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/u.test(state.nonce)) return null;
    const windowMarker = asPositiveInteger(state.windowMarker);
    if (!Number.isFinite(state.createdAtMs) || !windowMarker) return null;
    if (now - state.createdAtMs < 0) return null;
    return { nonce: state.nonce, createdAtMs: state.createdAtMs, windowMarker };
  } catch {
    return null;
  }
}

function createWindowMarker() {
  return randomInt(1, 0x7fffffff);
}

function bootstrapTabMatches(tab, bootstrapUrl, nonce) {
  if (typeof tab?.url !== 'string') return false;
  try {
    const expected = new URL(bootstrapUrl);
    const actual = new URL(tab.url);
    return actual.origin === expected.origin &&
      actual.pathname === expected.pathname &&
      actual.searchParams.get('nonce') === nonce;
  } catch {
    return false;
  }
}

function saveState(file, state) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: STATE_VERSION, ...state }, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

function removeState(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export class BrowserWorkspaceRouter {
  constructor({
    enabled = false,
    stateFile = null,
    startupStateFile = null,
    callTool,
    bootstrapUrl,
    claimWindow = async () => {},
    inspectWindow = async () => {},
    ensureWindowHidden = async () => {},
    showWindow = async () => {},
    recoverBrowser = null,
    probeBrowserTransport = null,
    onRecoveryEvent = null,
    onIdleEvent = null,
    recoveryDelaysMs = [1000, 2500, 5000],
    wait = (delay) => new Promise((resolve) => setTimeout(resolve, delay)),
    idleTimeoutMs = 30 * 60 * 1000,
    clock = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    logger = console,
    onWindowTransition = null,
  } = {}) {
    this.enabled = enabled === true;
    this.stateFile = stateFile;
    this.startupStateFile = startupStateFile;
    this.callTool = callTool;
    this.bootstrapUrl = bootstrapUrl;
    this.claimWindow = (nonce, marker) =>
      this.transitionWindow('hide', 'bootstrap-claim', null, false, () => claimWindow(nonce, marker));
    this.inspectWindow = inspectWindow;
    this.ensureWindowHidden = (hwnd, marker, reason = 'maintenance') =>
      this.transitionWindow('hide', reason, hwnd, false, () => ensureWindowHidden(hwnd, marker));
    this.showWindow = (hwnd, marker, activate = false, reason = 'maintenance') =>
      this.transitionWindow('show', reason, hwnd, activate, () => showWindow(hwnd, marker, activate));
    this.recoverBrowser = typeof recoverBrowser === 'function' ? recoverBrowser : null;
    this.probeBrowserTransport = typeof probeBrowserTransport === 'function'
      ? probeBrowserTransport : null;
    this.onRecoveryEvent = typeof onRecoveryEvent === 'function' ? onRecoveryEvent : null;
    this.onIdleEvent = typeof onIdleEvent === 'function' ? onIdleEvent : null;
    this.recoveryDelaysMs = Array.isArray(recoveryDelaysMs)
      ? recoveryDelaysMs.map(Number).filter((delay) => Number.isFinite(delay) && delay >= 0)
      : [];
    this.wait = wait;
    this.idleTimeoutMs = Number(idleTimeoutMs);
    this.clock = clock;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.logger = logger;
    this.onWindowTransition = onWindowTransition;
    this.windowTransitionSequence = 0;
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      throw new Error('BMG workspace idle timeout must be a non-negative number.');
    }
    this.idleTimer = null;
    this.idleCleanup = null;
    this.lastActivityAt = this.clock();
    this.lastCallAt = null;
    this.activityGeneration = 0;
    const state = loadState(stateFile);
    this.windowId = state?.windowId || null;
    this.tabId = state?.tabId || null;
    this.hwnd = state?.hwnd || null;
    this.windowMarker = state?.windowMarker || null;
    this.processId = state?.processId || null;
    this.processStartTimeUtc = state?.processStartTimeUtc || null;
    this.visible = state?.visible === true;
    // Preserve explicit visibility until a hide or successful idle cleanup.
    this.explicitlyVisible = this.visible;
    this.validated = false;
    this.initializing = null;
    if (this.windowId && this.tabId) this.scheduleIdleCleanup();
  }

  recordWindowTransition(event) {
    const record = { at: new Date(this.clock()).toISOString(), ...event };
    try {
      this.onWindowTransition?.(record);
    } catch (error) {
      this.logger?.error?.('BMG window transition logging failed: ' + String(error?.message || error));
    }
  }

  async transitionWindow(action, reason, hwnd, activate, operation) {
    const sequence = ++this.windowTransitionSequence;
    const startedAt = Date.now();
    const common = { sequence, action, reason, hwnd, windowId: this.windowId, activate };
    this.recordWindowTransition({ ...common, phase: 'request' });
    try {
      const result = await operation();
      this.recordWindowTransition({
        ...common,
        hwnd: result?.hwnd ?? hwnd,
        phase: 'result',
        outcome: 'success',
        win32Visible: typeof result?.visible === 'boolean' ? result.visible : null,
        win32Minimized: typeof result?.minimized === 'boolean' ? result.minimized : null,
        win32AppWindow: typeof result?.appWindow === 'boolean' ? result.appWindow : null,
        win32ToolWindow: typeof result?.toolWindow === 'boolean' ? result.toolWindow : null,
        taskbarApi: result?.taskbarApi ?? null,
        taskbarApiSucceeded: result?.taskbarApiSucceeded === true ? true : null,
        taskbarUiStatus: 'not_verified',
        duration_ms: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      this.recordWindowTransition({
        ...common, phase: 'result', outcome: 'error',
        error_code: recoveryErrorCode(error),
        duration_ms: Date.now() - startedAt,
      });
      throw error;
    }
  }

  clearIdleTimer() {
    if (this.idleTimer !== null) {
      this.clearTimer(this.idleTimer);
      this.idleTimer = null;
    }
  }

  markActivity() {
    if (!this.enabled || this.idleTimeoutMs === 0) return;
    this.lastActivityAt = this.clock();
    this.lastCallAt = this.lastActivityAt;
    this.activityGeneration += 1;
    this.scheduleIdleCleanup();
  }

  recordIdleEvent(event, details = {}) {
    try {
      this.onIdleEvent?.(event, { ...details });
    } catch {
      this.logger?.error?.('BMG idle diagnostic log write failed.');
    }
  }

  scheduleIdleCleanup() {
    this.clearIdleTimer();
    if (!this.enabled || this.idleTimeoutMs === 0 || !this.windowId || !this.tabId) return;
    const generation = this.activityGeneration;
    const elapsed = Math.max(0, this.clock() - this.lastActivityAt);
    const delay = Math.max(1, this.idleTimeoutMs - elapsed);
    let timer = null;
    timer = this.setTimer(() => {
      if (this.idleTimer === timer) this.idleTimer = null;
      return this.runIdleCleanup(generation);
    }, delay);
    this.idleTimer = timer;
    timer?.unref?.();
    this.recordIdleEvent('workspace_idle_scheduled', {
      last_call_at: this.lastCallAt === null ? null : new Date(this.lastCallAt).toISOString(),
      idle_since: new Date(this.lastActivityAt).toISOString(),
      next_cleanup_at: new Date(this.lastActivityAt + this.idleTimeoutMs).toISOString(),
    });
  }

  async runIdleCleanup(generation) {
    if (this.idleCleanup) return this.idleCleanup;
    const cleanup = this.cleanupIdleWorkspace(generation);
    this.idleCleanup = cleanup;
    try {
      await cleanup;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger?.error?.(`BMG workspace idle cleanup failed: ${detail}; it will retry after the timeout.`);
      this.recordIdleEvent('workspace_idle_failed', { error_code: recoveryErrorCode(error) });
      if (generation === this.activityGeneration) {
        this.lastActivityAt = this.clock();
        this.scheduleIdleCleanup();
      }
    } finally {
      if (this.idleCleanup === cleanup) this.idleCleanup = null;
    }
  }

  async cleanupIdleWorkspace(generation) {
    if (!this.enabled || this.idleTimeoutMs === 0 || generation !== this.activityGeneration) return;
    const elapsed = Math.max(0, this.clock() - this.lastActivityAt);
    if (elapsed < this.idleTimeoutMs) {
      this.scheduleIdleCleanup();
      return;
    }
    if (!this.windowId) return;

    this.recordIdleEvent('workspace_idle_started');

    const targetWindowId = this.windowId;
    let message;
    try {
      message = await this.callTool('get_windows_and_tabs', {});
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`enumerate-windows: ${detail}`);
    }
    if (generation !== this.activityGeneration) {
      this.recordIdleEvent('workspace_idle_cancelled', { stage: 'enumerate-windows' });
      return;
    }
    const data = parseToolData(message);
    const windows = Array.isArray(data?.windows) ? data.windows : [];
    const targetWindow = windows.find((item) => item?.windowId === targetWindowId);
    if (!targetWindow) {
      this.reset();
      return;
    }
    const tabs = Array.isArray(targetWindow.tabs) ? targetWindow.tabs : [];
    const tabIds = [...new Set(tabs.map((tab) => asPositiveInteger(tab?.tabId)).filter(Boolean))];
    if (tabIds.length === 0) {
      this.reset();
      return;
    }
    const keepTabId = tabIds.includes(this.tabId)
      ? this.tabId
      : asPositiveInteger(tabs.find((tab) => tab?.active)?.tabId) || tabIds[0];
    if (generation !== this.activityGeneration) return;
    let blankMessage;
    try {
      blankMessage = await this.callTool('chrome_javascript', {
        code: 'location.replace("about:blank"); return "scheduled";',
        tabId: keepTabId,
        timeoutMs: 5000,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`reset-to-blank: ${detail}`);
    }
    if (toolResultIsError(blankMessage)) {
      throw new Error('reset-to-blank: upstream tool returned an error.');
    }
    if (generation !== this.activityGeneration) {
      this.recordIdleEvent('workspace_idle_cancelled', { stage: 'reset-to-blank' });
      return;
    }
    const extraTabIds = tabIds.filter((tabId) => tabId !== keepTabId);
    if (extraTabIds.length > 0) {
      let closeMessage;
      try {
        closeMessage = await this.callTool('chrome_close_tabs', { tabIds: extraTabIds });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`close-extra-tabs: ${detail}`);
      }
      const closeData = parseToolData(closeMessage);
      if (toolResultIsError(closeMessage) || closeData?.success === false) {
        throw new Error('close-extra-tabs: upstream tool returned an error.');
      }
    }
    if (generation !== this.activityGeneration) {
      this.recordIdleEvent('workspace_idle_cancelled', { stage: 'close-extra-tabs' });
      return;
    }
    if (this.hwnd && this.windowMarker) {
      let hidden;
      try {
        hidden = await this.ensureWindowHidden(this.hwnd, this.windowMarker, 'idle-cleanup');
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`rehide-workspace: ${detail}`);
      }
      this.updateWindowIdentity(hidden);
    }
    this.explicitlyVisible = false;
    if (generation === this.activityGeneration) {
      this.lastActivityAt = this.clock();
      this.activityGeneration += 1;
    }
    this.remember(targetWindowId, keepTabId, this.hwnd, false);
    this.recordIdleEvent('workspace_idle_completed');
    this.logger?.log?.(`BMG workspace reset to one hidden about:blank tab after idle timeout.`);
  }

  updateWindowIdentity(info) {
    const processId = asPositiveInteger(info?.processId);
    const processStartTimeUtc =
      typeof info?.processStartTimeUtc === 'string' && info.processStartTimeUtc
        ? info.processStartTimeUtc
        : null;
    if (processId) this.processId = processId;
    if (processStartTimeUtc) this.processStartTimeUtc = processStartTimeUtc;
  }

  reset() {
    this.clearIdleTimer();
    this.activityGeneration += 1;
    this.windowId = null;
    this.tabId = null;
    this.hwnd = null;
    this.windowMarker = null;
    this.processId = null;
    this.processStartTimeUtc = null;
    this.visible = false;
    this.explicitlyVisible = false;
    this.validated = false;
    removeState(this.stateFile);
  }

  remember(windowId, tabId, hwnd = this.hwnd, visible = this.visible) {
    const validWindowId = asPositiveInteger(windowId);
    const validTabId = asPositiveInteger(tabId);
    const validHwnd = asPositiveInteger(hwnd);
    const validWindowMarker = asPositiveInteger(this.windowMarker);
    if (!validWindowId || !validTabId || !validHwnd || !validWindowMarker) return false;
    this.windowId = validWindowId;
    this.tabId = validTabId;
    this.hwnd = validHwnd;
    this.visible = visible === true;
    this.validated = true;
    saveState(this.stateFile, {
      windowId: validWindowId,
      tabId: validTabId,
      hwnd: validHwnd,
      windowMarker: validWindowMarker,
      ...(this.processId ? { processId: this.processId } : {}),
      ...(this.processStartTimeUtc ? { processStartTimeUtc: this.processStartTimeUtc } : {}),
      visible: this.visible,
    });
    this.scheduleIdleCleanup();
    return true;
  }

  async validatePersistedWorkspace() {
    if (!this.windowId || !this.tabId || !this.hwnd || !this.windowMarker) return null;
    const message = await this.callTool('get_windows_and_tabs', {});
    const data = parseToolData(message);
    const windows = Array.isArray(data?.windows) ? data.windows : [];
    const targetWindow = windows.find((item) => item?.windowId === this.windowId);
    const tabs = Array.isArray(targetWindow?.tabs) ? targetWindow.tabs : [];
    const exact = tabs.find((tab) => tab?.tabId === this.tabId);
    const fallback = tabs.find((tab) => tab?.active) || tabs[0];
    const selectedTabId = asPositiveInteger(exact?.tabId ?? fallback?.tabId);
    if (!targetWindow || !selectedTabId) {
      this.reset();
      return null;
    }

    try {
      const info = await this.inspectWindow(this.hwnd, this.windowMarker);
      const actualProcessId = asPositiveInteger(info?.processId);
      const actualStart =
        typeof info?.processStartTimeUtc === 'string' ? info.processStartTimeUtc : null;
      if (this.processId && actualProcessId && this.processId !== actualProcessId) {
        throw new Error('BMG workspace Edge process changed.');
      }
      if (this.processStartTimeUtc && actualStart && this.processStartTimeUtc !== actualStart) {
        throw new Error('BMG workspace Edge process start time changed.');
      }
      this.updateWindowIdentity(info);
      let visible = this.visible === true && info?.visible === true;
      if (!visible) {
        const hidden = await this.ensureWindowHidden(this.hwnd, this.windowMarker, 'revalidate');
        this.updateWindowIdentity(hidden);
        visible = false;
      }
      this.remember(this.windowId, selectedTabId, this.hwnd, visible);
      return {
        windowId: this.windowId,
        tabId: this.tabId,
        hwnd: this.hwnd,
        visible: this.visible,
      };
    } catch {
      this.logger?.error?.('BMG workspace ownership validation failed; stale state will be retired without touching that window.');
      this.reset();
      return null;
    }
  }

  async claimStartupWorkspace() {
    if (!this.startupStateFile) return null;
    const startup = loadStartupState(this.startupStateFile, this.clock());
    if (!startup) {
      removeState(this.startupStateFile);
      return null;
    }

    const message = await this.callTool('get_windows_and_tabs', {});
    if (toolResultIsError(message)) {
      throw new Error('BMG startup workspace could not enumerate browser windows yet.');
    }
    const data = parseToolData(message);
    const windows = Array.isArray(data?.windows) ? data.windows : [];
    const matches = [];
    for (const browserWindow of windows) {
      const windowId = asPositiveInteger(browserWindow?.windowId);
      if (!windowId) continue;
      for (const tab of Array.isArray(browserWindow?.tabs) ? browserWindow.tabs : []) {
        const tabId = asPositiveInteger(tab?.tabId);
        if (tabId && bootstrapTabMatches(tab, this.bootstrapUrl, startup.nonce)) {
          matches.push({ windowId, tabId });
        }
      }
    }
    if (matches.length === 0) {
      if (this.clock() - startup.createdAtMs <= STARTUP_STATE_CLAIM_GRACE_MS) {
        throw new Error('BMG startup Edge window is not visible to the extension yet.');
      }
      throw new Error('BMG startup bootstrap is stale and must be retired before replacement.');
    }
    if (matches.length !== 1) {
      throw new Error('Multiple browser tabs matched the BMG startup nonce; refusing to claim any window.');
    }

    const windowMarker = startup.windowMarker;
    const placement = await this.claimWindow(startup.nonce, windowMarker);
    const hwnd = asPositiveInteger(placement?.hwnd);
    if (!hwnd) throw new Error('BMG startup workspace HWND could not be captured.');
    this.windowMarker = windowMarker;
    this.updateWindowIdentity(placement);
    if (!this.remember(matches[0].windowId, matches[0].tabId, hwnd, false)) {
      throw new Error('BMG startup workspace identity could not be persisted.');
    }
    removeState(this.startupStateFile);
    return {
      windowId: this.windowId,
      tabId: this.tabId,
      hwnd: this.hwnd,
      visible: false,
    };
  }

  async createWorkspace() {
    const startupWorkspace = await this.claimStartupWorkspace();
    if (startupWorkspace) return startupWorkspace;

    const nonce = `${this.clock()}-${process.pid}-${randomInt(0, 0xffffffff).toString(16)}`;
    const separator = this.bootstrapUrl.includes('?') ? '&' : '?';
    const url = `${this.bootstrapUrl}${separator}nonce=${encodeURIComponent(nonce)}`;
    const windowMarker = createWindowMarker();
    const message = await this.callTool('chrome_navigate', {
      url,
      newWindow: true,
      background: true,
    });
    const data = parseToolData(message);
    const windowId = asPositiveInteger(data?.windowId);
    const firstTab = Array.isArray(data?.tabs) ? data.tabs[0] : null;
    const tabId = asPositiveInteger(data?.tabId ?? firstTab?.tabId);
    if (!windowId || !tabId) {
      throw new Error('BMG workspace window could not be created.');
    }
    try {
      const placement = await this.claimWindow(nonce, windowMarker);
      const hwnd = asPositiveInteger(placement?.hwnd);
      this.windowMarker = windowMarker;
      this.updateWindowIdentity(placement);
      if (!hwnd || !this.remember(windowId, tabId, hwnd, false)) {
        throw new Error('BMG workspace HWND could not be captured.');
      }
    } catch (error) {
      try {
        await this.callTool('chrome_close_tabs', { tabIds: [tabId] });
      } catch {}
      this.reset();
      throw error;
    }
    return { windowId, tabId, hwnd: this.hwnd, visible: false };
  }

  async prepareWorkspaceOnce() {
    try {
      const persisted = await this.validatePersistedWorkspace();
      if (persisted) return persisted;
    } catch {
      this.reset();
    }
    return this.createWorkspace();
  }

  async upstreamWindowsAvailable() {
    try {
      const result = await this.callTool('get_windows_and_tabs', {});
      return !toolResultIsError(result) && Array.isArray(parseToolData(result)?.windows);
    } catch {
      return false;
    }
  }

  async prepareWorkspaceWithRecovery(context = null) {
    try {
      return await this.prepareWorkspaceOnce();
    } catch (firstError) {
      if (!this.recoverBrowser || this.recoveryDelaysMs.length === 0) throw firstError;
      const source = context?.source || 'workspace';
      const tool = context?.tool ? `:${context.tool}` : '';
      this.logger?.log?.(`BMG workspace recovery start source=${source}${tool}.`);
      const evidence = { source: ['local-control', 'external-mcp', 'workspace'].includes(source)
        ? source : 'other' };
      const upstreamReady = await this.upstreamWindowsAvailable();
      // A TCP listener with an initializing/temporarily rejected MCP session
      // must not be mistaken for an absent Edge process.
      let transportReady = upstreamReady;
      if (!transportReady && this.probeBrowserTransport) {
        try { transportReady = await this.probeBrowserTransport() === true; }
        catch { transportReady = false; }
      }
      const mode = transportReady ? 'extension-online' : 'browser-bootstrap';
      const recoveryEvidence = { ...evidence, mode };
      this.onRecoveryEvent?.('workspace_recovery_started', {
        ...recoveryEvidence, error_code: recoveryErrorCode(firstError),
      });
      const bootstrapStartedAt = Date.now();
      try {
        // A lost HWND is not an offline browser. The no-launch path only
        // retires a verified stale startup nonce, allowing the connected
        // extension to create the next BMG window in the background.
        await this.recoverBrowser({ launchIfNeeded: !transportReady });
        this.onRecoveryEvent?.(
          transportReady ? 'workspace_bootstrap_skipped' : 'workspace_bootstrap_completed',
          { ...recoveryEvidence, duration_ms: Date.now() - bootstrapStartedAt },
        );
      } catch (error) {
        this.onRecoveryEvent?.('workspace_bootstrap_failed', {
          ...recoveryEvidence, error_code: recoveryErrorCode(error),
          duration_ms: Date.now() - bootstrapStartedAt,
        });
        throw error;
      }
      let lastError = firstError;
      for (const [index, delay] of this.recoveryDelaysMs.entries()) {
        if (delay > 0) await this.wait(delay);
        try {
          const workspace = await this.prepareWorkspaceOnce();
          this.logger?.log?.(`BMG workspace recovery succeeded source=${source}${tool}.`);
          this.onRecoveryEvent?.('workspace_recovery_succeeded', { ...recoveryEvidence, attempt: index + 1 });
          return workspace;
        } catch (error) {
          lastError = error;
          this.onRecoveryEvent?.('workspace_recovery_retry_failed', {
            ...recoveryEvidence, attempt: index + 1,
            error_code: recoveryErrorCode(error),
          });
        }
      }
      this.onRecoveryEvent?.('workspace_recovery_exhausted', {
        ...recoveryEvidence, error_code: recoveryErrorCode(lastError),
      });
      throw lastError;
    }
  }

  async ensureWorkspace({ revalidate = false, context = null } = {}) {
    if (!this.enabled) return null;
    if (this.idleCleanup) await this.idleCleanup;
    if (revalidate) this.validated = false;
    if (this.windowId && this.tabId && this.validated) {
      return { windowId: this.windowId, tabId: this.tabId, hwnd: this.hwnd, visible: this.visible };
    }
    if (this.initializing) return this.initializing;
    const task = this.prepareWorkspaceWithRecovery(context);
    this.initializing = task;
    try {
      return await task;
    } finally {
      if (this.initializing === task) this.initializing = null;
    }
  }


  async getWorkspaceStatus() {
    // Inspect the remembered HWND without ensureWorkspace or browser recovery.
    if (!this.enabled || !this.hwnd || !this.windowMarker) {
      return { available: false, visibility: 'unknown' };
    }
    try {
      const info = await this.inspectWindow(this.hwnd, this.windowMarker);
      if (info?.marker !== this.windowMarker || typeof info?.visible !== 'boolean') {
        return { available: false, visibility: 'unknown' };
      }
      if (this.processId && info.processId !== this.processId) {
        return { available: false, visibility: 'unknown' };
      }
      if (this.processStartTimeUtc && info.processStartTimeUtc !== this.processStartTimeUtc) {
        return { available: false, visibility: 'unknown' };
      }
      return {
        available: true,
        visibility: info.visible ? 'visible' : 'hidden',
        foreground: info.foreground === true,
        maximized: info.maximized === true,
        minimized: info.minimized === true,
      };
    } catch {
      return { available: false, visibility: 'unknown' };
    }
  }

  async showWorkspace({ activate = false } = {}) {
    this.recordWindowTransition({ phase: 'command', action: 'show', reason: 'explicit-show', activate });
    try {
      if (!this.enabled) throw new Error('BMG workspace mode is disabled.');
      if (typeof activate !== 'boolean') throw new TypeError('activate must be a boolean.');
      this.markActivity();
      this.validated = false;
      const workspace = await this.ensureWorkspace();
      const result = await this.showWindow(workspace.hwnd, this.windowMarker, activate, 'explicit-show');
      this.updateWindowIdentity(result);
      this.remember(workspace.windowId, workspace.tabId, workspace.hwnd, true);
      this.explicitlyVisible = true;
      this.recordWindowTransition({ phase: 'command-result', action: 'show', outcome: 'success' });
      return { ...workspace, visible: true, foreground: result?.foreground === true };
    } catch (error) {
      this.recordWindowTransition({
        phase: 'command-result', action: 'show', outcome: 'error',
        error: String(error?.message || error),
      });
      throw error;
    }
  }

  async hideWorkspace() {
    this.recordWindowTransition({ phase: 'command', action: 'hide', reason: 'explicit-hide' });
    try {
      if (!this.enabled) throw new Error('BMG workspace mode is disabled.');
      this.markActivity();
      this.validated = false;
      const workspace = await this.ensureWorkspace();
      const result = await this.ensureWindowHidden(workspace.hwnd, this.windowMarker, 'explicit-hide');
      this.updateWindowIdentity(result);
      this.remember(workspace.windowId, workspace.tabId, workspace.hwnd, false);
      this.explicitlyVisible = false;
      this.recordWindowTransition({ phase: 'command-result', action: 'hide', outcome: 'success' });
      return { ...workspace, visible: false, hidden: result?.hidden !== false };
    } catch (error) {
      this.recordWindowTransition({
        phase: 'command-result', action: 'hide', outcome: 'error',
        error: String(error?.message || error),
      });
      throw error;
    }
  }

  async close() {
    this.clearIdleTimer();
    if (this.idleCleanup) await this.idleCleanup;
    this.clearIdleTimer();
  }

  async rewrite(payload, { source = 'workspace' } = {}) {
    if (!this.enabled || payload?.method !== 'tools/call') return payload;
    const name = payload.params?.name;
    if (typeof name !== 'string') return payload;
    if (name === 'bmg_video_signal') throw new Error('Video signaling is reserved for the local viewer.');
    // Public tab closing must never retire the managed workspace anchor tab.
    // Internal idle cleanup closes only extra tabs through callTool directly.
    if (name === 'chrome_close_tabs') {
      throw new Error('BMG workspace tab is protected from closing. Pause playback or navigate the tab away instead.');
    }
    this.markActivity();
    const isFlowTool = name.startsWith(FLOW_TOOL_PREFIX);
    if (
      name === 'get_windows_and_tabs' ||
      !isFlowTool && !TARGET_TOOLS.has(name)
    ) {
      return payload;
    }
    const workspace = await this.ensureWorkspace({ context: { source, tool: name } });
    const args = { ...(payload.params?.arguments || {}) };
    if (isFlowTool) {
      args.__bmg_workspace_tab_id = workspace.tabId;
      args.__bmg_workspace_window_id = workspace.windowId;
    } else {
      args.tabId = workspace.tabId;
      args.windowId = workspace.windowId;
      const isBackgroundTool = BACKGROUND_TOOLS.has(name);
      const foregroundRequested =
        isBackgroundTool && args.background === false;
      if (isBackgroundTool && args.background === undefined) {
        args.background = true;
      }
      if (name === 'chrome_screenshot') {
        if (args.savePng === undefined) args.savePng = false;
        if (args.storeBase64 === undefined) args.storeBase64 = true;
      }
      const backgroundRequested =
        isBackgroundTool && args.background !== false;
      if (foregroundRequested && this.hwnd && this.windowMarker) {
        const shown = await this.showWindow(this.hwnd, this.windowMarker, true, 'page-foreground');
        this.updateWindowIdentity(shown);
        this.remember(workspace.windowId, workspace.tabId, this.hwnd, true);
      } else if (FOREGROUND_TOOLS.has(name) && this.hwnd && this.windowMarker) {
        const shown = await this.showWindow(this.hwnd, this.windowMarker, true, 'element-picker');
        this.updateWindowIdentity(shown);
        this.remember(workspace.windowId, workspace.tabId, this.hwnd, true);
      } else if (backgroundRequested && this.visible && !this.explicitlyVisible && this.hwnd && this.windowMarker) {
        const hidden = await this.ensureWindowHidden(this.hwnd, this.windowMarker, 'page-background');
        this.updateWindowIdentity(hidden);
        this.remember(workspace.windowId, workspace.tabId, this.hwnd, false);
      }
      if (name === 'chrome_navigate') {
        args.newWindow = false;
        delete args.width;
        delete args.height;
      }
    }
    return {
      ...payload,
      params: { ...payload.params, arguments: args },
    };
  }

  async settleToolCall(payload, message = null, error = null) {
    if (!this.enabled || payload?.method !== 'tools/call') return;
    const name = payload.params?.name;
    const isFlowTool = typeof name === 'string' && name.startsWith(FLOW_TOOL_PREFIX);
    if (error || toolResultIsError(message)) {
      this.validated = false;
      if (
        (TARGET_TOOLS.has(name) || isFlowTool) &&
        this.visible &&
        !this.explicitlyVisible &&
        this.hwnd &&
        this.windowMarker
      ) {
        try {
          const hidden = await this.ensureWindowHidden(this.hwnd, this.windowMarker, 'page-error');
          this.updateWindowIdentity(hidden);
          this.remember(this.windowId, this.tabId, this.hwnd, false);
          this.validated = false;
        } catch {
          this.logger?.error?.('BMG workspace HWND maintenance failed after tool failure.');
        }
      }
      return;
    }
    if (name === 'chrome_navigate') {
      const data = parseToolData(message);
      this.remember(
        data?.windowId ?? this.windowId,
        data?.tabId ?? this.tabId,
        this.hwnd,
        this.visible,
      );
    }
    if (
      (TARGET_TOOLS.has(name) || isFlowTool) &&
      this.hwnd &&
      this.windowMarker
    ) {
      const keepVisible =
        BACKGROUND_TOOLS.has(name) &&
        payload.params?.arguments?.background === false;
      if (keepVisible || this.explicitlyVisible) {
        this.remember(this.windowId, this.tabId, this.hwnd, true);
        return;
      }
      try {
        const hidden = await this.ensureWindowHidden(this.hwnd, this.windowMarker, 'page-settle');
        this.updateWindowIdentity(hidden);
        this.remember(this.windowId, this.tabId, this.hwnd, false);
        if (isFlowTool) this.validated = false;
      } catch {
        this.validated = false;
        this.logger?.error?.('BMG workspace HWND maintenance failed; browser result remains valid.');
      }
    }
  }
}

export const workspaceToolDataForTest = parseToolData;
