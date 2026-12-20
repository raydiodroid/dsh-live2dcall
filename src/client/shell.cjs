"use strict";
const React = require("react");

function panelStatus(state) {
  if (state.phase === "dialing") return ["is-dialing", "拨号中"];
  if (state.phase !== "active") return ["is-idle", "待命"];
  if (state.muted) return ["is-muted", "已静音"];
  if (state.speaking) return ["is-speaking", "说话中"];
  if (state.thinking) return ["is-thinking", "思考中"];
  if (state.listening || state.pttActive || (state.media && state.talkMode === "free"))
    return ["is-listening", ""];
  if (state.media) return ["is-standby", ""];
  return ["is-standby", "待命"];
}

function historyAccess(state, scope, selected) {
  const sameProject = Boolean(state.workspaceId && scope?.info?.workspaceId === state.workspaceId);
  const active = state.phase === "active";
  return {
    canShowHistory: active || (state.phase === "idle" && state.history.length > 0 && sameProject),
    canOpenSession: Boolean(state.sessionId && state.sessionId !== selected && (active || sameProject)),
    closeLog: !active && (state.phase === "dialing" || Boolean(scope && !sameProject)),
  };
}

// DSH mounts a separate sidebar per session. Only presentation preferences
// follow navigation. The view never owns the call or the renderer.
class ViewShell {
  view = { mode: "resume", drawer: null, studioTab: null, cameraFolded: false, panelVisible: false };
  listeners = new Set();
  drafts = new WeakMap();
  draftListeners = new Set();
  visiblePanels = new Set();
  cameraPreviews = new Map();
  hostPaused = false;
  pauseListeners = new Set();
  followState = { enabled: false, owner: null };

  constructor(ctx, kind, phone, avatarRuntime) {
    this.sidebar = ctx.sidebarRight;
    this.workspace = ctx.uiWorkspace;
    this.kind = kind;
    this.phone = phone;
    this.avatarRuntime = avatarRuntime;
  }

  subscribe = notify => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };
  snapshot = () => this.view;
  update(patch) {
    if (Object.keys(patch).every(k => this.view[k] === patch[k])) return;
    this.view = { ...this.view, ...patch };
    for (const notify of this.listeners) notify();
  }
  setDrawer = drawer => this.update({ drawer });
  toggleDrawer = id => this.setDrawer(this.view.drawer === id ? null : id);

  subscribeDraft = notify => {
    this.draftListeners.add(notify);
    return () => this.draftListeners.delete(notify);
  };
  useDraft(tab, sessionId) {
    const scope = this.phone.draftScope;
    const key = scope ?? tab;
    const owner = scope ? null : sessionId;
    const read = () => {
      const draft = this.drafts.get(key);
      return draft?.owner === owner ? draft?.text ?? "" : "";
    };
    const value = React.useSyncExternalStore(this.subscribeDraft, read, read);
    return [value, text => {
      if (text) this.drafts.set(key, { owner, text });
      else this.drafts.delete(key);
      for (const notify of this.draftListeners) notify();
    }];
  }

  // The previous React ref can detach after the next sidebar has mounted.
  preview(panel, device, node) {
    if (!device) return;
    if (node) this.cameraPreviews.set(panel, { device, node });
    else this.cameraPreviews.delete(panel);
    let holder = null;
    for (const entry of this.cameraPreviews.values()) {
      if (entry.device === device) holder = entry.node;
    }
    device.setPreview(holder);
  }
  setPaused = paused => {
    try {
      const next = Boolean(paused);
      this.avatarRuntime.setHostPaused(next);
      this.hostPaused = next;
      for (const refresh of this.pauseListeners) refresh();
      return true;
    } catch {
      return false;
    }
  };
  watchPanel(el, setShown) {
    // Pausing the host suspends presentation without closing the sidebar.
    const refresh = () => setShown(this.visiblePanels.has(el) && !this.hostPaused && !document.hidden);
    const visible = show => {
      if (show) this.visiblePanels.add(el);
      else this.visiblePanels.delete(el);
      this.update({ panelVisible: this.visiblePanels.size > 0 });
      this.avatarRuntime.notifyVisibility();
    };
    const measure = () => {
      visible(el.isConnected && el.clientWidth && el.clientHeight);
      refresh();
    };
    this.pauseListeners.add(refresh);
    document.addEventListener("visibilitychange", refresh);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    measure();
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      this.pauseListeners.delete(refresh);
      visible(false);
    };
  }

  getAnchor = () => this.sidebar.mounted.getSnapshot();
  subscribeAnchor = fn => this.sidebar.mounted.subscribe(fn);
  useAnchor() {
    return React.useSyncExternalStore(this.subscribeAnchor, this.getAnchor, this.getAnchor);
  }
  openTab = () => {
    try {
      if (!this.getAnchor()) return false;
      this.sidebar.openTab(this.kind);
      if (this.sidebar.isExpanded?.() === false) this.sidebar.toggleExpanded?.();
      return true;
    } catch {
      return false;
    }
  };
  restore(sessionId) {
    if (this.getAnchor()) return this.openTab();
    if (!sessionId) return;
    this.followState = { enabled: true, owner: null };
    this.workspace.openSession(sessionId);
  }
  follow(owner) {
    if (!owner || this.getAnchor() !== owner) return;
    this.followState = { enabled: true, owner };
    return () => {
      // A manual close on this session cancels following. During a handoff
      // the mounted store already points at the incoming session.
      if (this.getAnchor() === owner && this.followState.owner === owner)
        this.followState = { enabled: false, owner: null };
    };
  }
  useSessionFollow() {
    const selected = this.useAnchor();
    React.useEffect(() => {
      const needsOpen = () => selected && this.getAnchor() === selected &&
        this.followState.enabled && selected !== this.followState.owner;
      if (!needsOpen()) return;
      // The new tab store may be created just after the mounted notification.
      let frame, attempts = 0;
      const restore = () => {
        if (!needsOpen()) return;
        if (this.openTab()) this.followState = { enabled: true, owner: selected };
        else if (++attempts < 3) frame = requestAnimationFrame(restore);
      };
      frame = requestAnimationFrame(restore);
      return () => cancelAnimationFrame(frame);
    }, [selected]);
  }
}

module.exports = { ViewShell, historyAccess, panelStatus };
