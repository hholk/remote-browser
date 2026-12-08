/**
 * Gateway side of pixel streaming (native Metal WebP/JPEG binary fast-path + JSON fallback).
 *
 * ALWAYS ack frames (Page.screencastFrameAck) or the screencast stalls.
 * In pixel-first mode, only the active tab runs Page.startScreencast (0% GPU/CPU on background tabs),
 * and frames are pushed directly as compact binary WebSocket envelopes with zero base64/JSON overhead.
 */
import { encodeBinaryPxFrame, type BinaryPxFormat, type Down, type Up } from "@mirror/protocol";

import type { BrowserHandle } from "./browser/launch";
import type { TabHub } from "./hub/tabhub";
import type { TargetRef } from "./types";

type ModeMsg = Extract<Up, { t: "mode" }>;
type ScreencastBrowser = Pick<
  BrowserHandle,
  "send" | "sendBrowser" | "onAttached" | "onDetached" | "onSessionEvent"
>;

export interface ScreencastOpts {
  browser: ScreencastBrowser;
  hubFor(tabId: string): TabHub | undefined;
  publish(msg: Down): void;
  publishBinaryPx?(payload: Uint8Array): void;
  defaultMode?: "dom" | "px";
  format?: BinaryPxFormat;
  quality?: number;
  maxDimension?: number;
  activeTabId?: () => string | undefined;
  onError?: (error: unknown) => void;
}

export interface ScreencastController {
  handle(msg: ModeMsg): Promise<void>;
  modeFor(tabId: string): "dom" | "px" | undefined;
  setActiveTab(tabId: string | undefined): void;
  refreshViewport(tabId: string): void;
  sendKeyframe(tabId: string): void;
  dispose(): void;
}

interface TabState {
  target: TargetRef;
  hub: TabHub;
  screencasting: boolean;
  width: number;
  height: number;
  queue: Promise<void>;
}

const DEFAULT_MAX_DIM = 1440;

export function createScreencast(opts: ScreencastOpts): ScreencastController {
  const tabs = new Map<string, TabState>();
  const sessions = new Map<string, TabState>();
  const defaultMode = opts.defaultMode ?? "dom";
  const format: BinaryPxFormat = opts.format ?? (defaultMode === "px" ? "webp" : "jpeg");
  const quality = opts.quality ?? (format === "webp" ? 74 : 60);
  const maxDimension = opts.maxDimension ?? DEFAULT_MAX_DIM;
  let activeTab: string | undefined = opts.activeTabId?.();
  let disposed = false;

  const report = (error: unknown): void => opts.onError?.(error);

  const screencastParams = (state: TabState) => {
    const viewport = state.hub.viewport;
    if (defaultMode !== "px") {
      return {
        format,
        quality,
        everyNthFrame: 1,
        ...(viewport === null
          ? {}
          : {
              maxWidth: frameDimension(viewport.w, viewport.w),
              maxHeight: frameDimension(viewport.h, viewport.h),
            }),
      };
    }
    const dpr = Math.min(2, Math.max(1, viewport?.dpr ?? 1));
    const maxWidth =
      viewport === null
        ? 1280
        : Math.min(maxDimension, frameDimension(viewport.w * dpr, viewport.w));
    const maxHeight =
      viewport === null
        ? 800
        : Math.min(maxDimension, frameDimension(viewport.h * dpr, viewport.h));
    return { format, quality, everyNthFrame: 1, maxWidth, maxHeight };
  };

  const unsubscribeFrame = opts.browser.onSessionEvent(
    "Page.screencastFrame",
    (sessionId, event) => {
      const state = sessions.get(sessionId);
      if (disposed || state === undefined) return;

      // Always ack immediately so Chrome keeps its 60fps capture pipeline saturated.
      void opts.browser
        .send(sessionId, "Page.screencastFrameAck", { sessionId: event.sessionId })
        .catch(report);

      if (!state.screencasting || state.hub.mode !== "px") return;
      if (activeTab !== undefined && state.target.targetId !== activeTab) return;

      const viewport = state.hub.viewport;
      const w = frameDimension(viewport?.w, event.metadata.deviceWidth);
      const h = frameDimension(viewport?.h, event.metadata.deviceHeight);
      if (opts.publishBinaryPx !== undefined) {
        const raw = Buffer.from(event.data, "base64");
        const envelope = encodeBinaryPxFrame(state.target.targetId, w, h, format, raw);
        opts.publishBinaryPx(envelope);
      } else {
        opts.publish({ t: "px", tab: state.target.targetId, data: event.data, w, h });
      }
    },
  );

  const enqueueState = (state: TabState, fn: () => Promise<void>): Promise<void> => {
    const operation = state.queue.then(fn);
    state.queue = operation.catch(() => undefined);
    return operation;
  };

  const emitKeyframe = (state: TabState): void => {
    if (disposed || sessions.get(state.target.sessionId) !== state || state.hub.mode !== "px") return;
    if (opts.publishBinaryPx === undefined) return;
    const timeout = new Promise<undefined>((r) => setTimeout(() => r(undefined), 600));
    void Promise.race([
      opts.browser.send(state.target.sessionId, "Page.captureScreenshot", {
        format,
        quality,
        optimizeForSpeed: true,
      }) as Promise<{ data?: string } | undefined>,
      timeout,
    ])
      .then((result) => {
        if (!result?.data || disposed || sessions.get(state.target.sessionId) !== state) return;
        if (activeTab !== undefined && state.target.targetId !== activeTab) return;
        const viewport = state.hub.viewport;
        const w = frameDimension(viewport?.w, 1280);
        const h = frameDimension(viewport?.h, 800);
        const raw = Buffer.from(result.data, "base64");
        opts.publishBinaryPx?.(encodeBinaryPxFrame(state.target.targetId, w, h, format, raw));
      })
      .catch(() => undefined);
  };

  const startCapture = async (state: TabState, forceRestart = false): Promise<void> => {
    const params = screencastParams(state);
    if (
      state.screencasting &&
      !forceRestart &&
      state.width === (params.maxWidth ?? 0) &&
      state.height === (params.maxHeight ?? 0)
    ) {
      return;
    }
    if (state.screencasting) {
      await opts.browser
        .send(state.target.sessionId, "Page.stopScreencast")
        .catch(() => undefined);
      state.screencasting = false;
    }
    if (disposed || sessions.get(state.target.sessionId) !== state) return;
    if (defaultMode === "px") {
      await opts.browser.send(state.target.sessionId, "Page.enable").catch(() => undefined);
      await opts.browser
        .sendBrowser?.("Target.activateTarget", { targetId: state.target.targetId })
        .catch(() => undefined);
    }
    try {
      await opts.browser.send(state.target.sessionId, "Page.startScreencast", params);
    } catch (err) {
      if (defaultMode !== "px" || disposed || sessions.get(state.target.sessionId) !== state) throw err;
      await new Promise((r) => setTimeout(r, 150));
      if (disposed || sessions.get(state.target.sessionId) !== state) return;
      await opts.browser
        .sendBrowser?.("Target.activateTarget", { targetId: state.target.targetId })
        .catch(() => undefined);
      await opts.browser.send(state.target.sessionId, "Page.startScreencast", params);
    }
    if (disposed || sessions.get(state.target.sessionId) !== state) {
      await opts.browser
        .send(state.target.sessionId, "Page.stopScreencast")
        .catch(() => undefined);
      return;
    }
    state.screencasting = true;
    state.width = params.maxWidth ?? 0;
    state.height = params.maxHeight ?? 0;
    if (defaultMode === "px") void emitKeyframe(state);
  };

  const stopCapture = async (state: TabState): Promise<void> => {
    if (!state.screencasting) return;
    state.screencasting = false;
    await opts.browser
      .send(state.target.sessionId, "Page.stopScreencast")
      .catch(() => undefined);
  };

  const applyMode = async (state: TabState, mode: "dom" | "px"): Promise<void> => {
    if (mode === "px") {
      state.hub.mode = "px";
      if (activeTab === undefined || activeTab === state.target.targetId) {
        await startCapture(state);
      }
      if (disposed || sessions.get(state.target.sessionId) !== state) return;
      opts.publish({ t: "mode", tab: state.target.targetId, mode: "px" });
      return;
    }

    if (!state.screencasting && state.hub.mode === "dom") return;
    await stopCapture(state);
    if (disposed || sessions.get(state.target.sessionId) !== state) return;
    state.hub.mode = "dom";
    opts.publish({ t: "mode", tab: state.target.targetId, mode: "dom" });
    for (const down of state.hub.joinPayload()) opts.publish(down);
  };

  opts.browser.onDetached((target) => {
    if (target.type !== "page") return;
    const state = tabs.get(target.targetId);
    if (state?.target.sessionId !== target.sessionId) return;
    tabs.delete(target.targetId);
    sessions.delete(target.sessionId);
    if (state.screencasting) {
      void opts.browser.send(target.sessionId, "Page.stopScreencast").catch(() => undefined);
    }
  });

  opts.browser.onAttached((target) => {
    if (disposed || target.type !== "page") return;
    const hub = opts.hubFor(target.targetId);
    if (hub === undefined) return;
    const previous = tabs.get(target.targetId);
    if (previous?.target.sessionId === target.sessionId) return;
    if (previous !== undefined) sessions.delete(previous.target.sessionId);
    const state: TabState = {
      target,
      hub,
      screencasting: false,
      width: 0,
      height: 0,
      queue: Promise.resolve(),
    };
    tabs.set(target.targetId, state);
    sessions.set(target.sessionId, state);

    if (defaultMode === "px") {
      hub.mode = "px";
      if (activeTab === undefined) activeTab = target.targetId;
      void enqueueState(state, () => applyMode(state, "px")).catch(report);
    }
  });

  return {
    handle(msg) {
      const state = tabs.get(msg.tab);
      if (state === undefined)
        return Promise.reject(new Error(`unknown screencast tab ${msg.tab}`));
      return enqueueState(state, () => applyMode(state, msg.mode));
    },
    modeFor(tabId) {
      return tabs.get(tabId)?.hub.mode;
    },
    setActiveTab(tabId) {
      if (disposed) return;
      activeTab = tabId;
      for (const state of tabs.values()) {
        if (state.target.targetId === tabId) {
          if (state.hub.mode === "px") {
            void enqueueState(state, async () => {
              await startCapture(state, true);
              opts.publish({ t: "mode", tab: state.target.targetId, mode: "px" });
            }).catch(report);
          }
        } else if (state.screencasting) {
          void enqueueState(state, () => stopCapture(state)).catch(report);
        }
      }
    },
    refreshViewport(tabId) {
      if (disposed) return;
      const state = tabs.get(tabId);
      if (state === undefined || state.hub.mode !== "px") return;
      if (activeTab !== undefined && activeTab !== tabId) return;
      void enqueueState(state, () => startCapture(state, true)).catch(report);
    },
    sendKeyframe(tabId) {
      if (disposed) return;
      const state = tabs.get(tabId);
      if (state === undefined || state.hub.mode !== "px") return;
      emitKeyframe(state);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeFrame();
      for (const state of tabs.values()) {
        if (state.screencasting) {
          void opts.browser
            .send(state.target.sessionId, "Page.stopScreencast")
            .catch(() => undefined);
        }
      }
      tabs.clear();
      sessions.clear();
    },
  };
}

function frameDimension(preferred: number | undefined, fallback: number): number {
  const value = preferred !== undefined && Number.isFinite(preferred) ? preferred : fallback;
  return Math.max(1, Math.round(value));
}
