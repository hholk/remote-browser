/**
 * High-speed hardware-accelerated pixel view.
 *
 * Uses binary WebP/JPEG WebSocket frames decoded via createImageBitmap() on the GPU when available,
 * with single-in-flight latest-frame-wins pacing so latency never accumulates.
 */
import { Mod, type BinaryPxFrame, type Down, type TabId, type Up } from "@mirror/protocol";

type ModeMessage = Extract<Down, { t: "mode" }>;
type PxFrame = Extract<Down, { t: "px" }>;
type PointerMessage = Extract<Up, { t: "ptr" }>;
type RenderableFrame = PxFrame | BinaryPxFrame;

export interface PxViewOptions {
  container: HTMLElement;
  send(message: Up): void;
  onEnterPx(tab: TabId): void;
  onEnterDom?(tab: TabId): void;
  createImage?: () => HTMLImageElement;
}

export interface PxView {
  handle(message: ModeMessage | PxFrame): void;
  handleBinary(frame: BinaryPxFrame): void;
  selectTab(tab: TabId): void;
  getCanvas(): HTMLCanvasElement | null;
  destroy(): void;
}

function isBinaryFrame(frame: RenderableFrame): frame is BinaryPxFrame {
  return "bytes" in frame;
}

export function createPxView(options: PxViewOptions): PxView {
  const modes = new Map<TabId, "dom" | "px">();
  let activeTab: TabId | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let detachInput = () => {};
  let cancelPaint = () => {};
  let painting = false;
  let pending: RenderableFrame | null = null;
  let destroyed = false;

  const removeCanvas = () => {
    cancelPaint();
    cancelPaint = () => {};
    painting = false;
    pending = null;
    detachInput();
    detachInput = () => {};
    canvas?.remove();
    canvas = null;
  };

  const enterPx = (tab: TabId): HTMLCanvasElement => {
    if (canvas !== null) return canvas;
    options.onEnterPx(tab);
    const next = options.container.ownerDocument.createElement("canvas");
    next.className = "px-canvas";
    next.tabIndex = 0;
    next.setAttribute("aria-label", "Pixel browser view");
    options.container.replaceChildren(next);
    options.container.dataset.mirrorState = "px";
    canvas = next;
    detachInput = attachPxInput({ canvas: next, tab, send: options.send });
    return next;
  };

  const enterDom = (tab: TabId) => {
    removeCanvas();
    options.container.dataset.mirrorState = "building";
    options.onEnterDom?.(tab);
  };

  const render = (target: HTMLCanvasElement, frame: RenderableFrame) => {
    painting = true;
    const done = () => {
      painting = false;
      const next = pending;
      pending = null;
      if (next !== null && !destroyed && canvas === target) render(target, next);
    };
    if (isBinaryFrame(frame)) {
      cancelPaint = paintBinaryPxFrame(target, frame, done);
    } else {
      cancelPaint = paintPxFrame(target, frame, options.createImage, done);
    }
  };

  return {
    handle(message) {
      if (destroyed) return;
      if (message.t === "mode") {
        modes.set(message.tab, message.mode);
        if (message.tab !== activeTab) return;
        if (message.mode === "dom" && canvas !== null) enterDom(message.tab);
        return;
      }
      if (message.tab !== activeTab || modes.get(message.tab) !== "px") return;
      const target = enterPx(message.tab);
      if (painting) pending = message;
      else render(target, message);
    },
    handleBinary(frame) {
      if (destroyed) return;
      if (activeTab === null) activeTab = frame.tab;
      if (frame.tab !== activeTab) return;
      modes.set(frame.tab, "px");
      const target = enterPx(frame.tab);
      if (painting) pending = frame;
      else render(target, frame);
    },
    selectTab(tab) {
      if (destroyed || tab === activeTab) return;
      removeCanvas();
      activeTab = tab;
    },
    getCanvas: () => canvas,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      removeCanvas();
      modes.clear();
      activeTab = null;
    },
  };
}

export function paintBinaryPxFrame(
  canvas: HTMLCanvasElement,
  frame: Pick<BinaryPxFrame, "bytes" | "mime" | "w" | "h">,
  onComplete: () => void = () => {},
): () => void {
  const context = canvas.getContext("2d", { alpha: false });
  if (context === null) {
    let live = true;
    queueMicrotask(() => {
      if (live) onComplete();
    });
    return () => {
      live = false;
    };
  }

  let live = true;
  const bytes = new Uint8Array(frame.bytes.byteLength); bytes.set(frame.bytes); const blob = new Blob([bytes], { type: frame.mime });

  if (typeof createImageBitmap === "function") {
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (!live) {
          bitmap.close();
          return;
        }
        const width = positiveDimension(bitmap.width || frame.w);
        const height = positiveDimension(bitmap.height || frame.h);
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        canvas.dataset.logicalW = String(positiveDimension(frame.w));
        canvas.dataset.logicalH = String(positiveDimension(frame.h));
        context.drawImage(bitmap, 0, 0, width, height);
        bitmap.close();
        live = false;
        onComplete();
      })
      .catch(() => {
        if (!live) return;
        live = false;
        onComplete();
      });
    return () => {
      live = false;
    };
  }

  const objectUrl = URL.createObjectURL(blob);
  const image = new Image();
  image.onload = () => {
    URL.revokeObjectURL(objectUrl);
    if (!live) return;
    const width = positiveDimension(image.naturalWidth || frame.w);
    const height = positiveDimension(image.naturalHeight || frame.h);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    canvas.dataset.logicalW = String(positiveDimension(frame.w));
    canvas.dataset.logicalH = String(positiveDimension(frame.h));
    context.drawImage(image, 0, 0, width, height);
    live = false;
    onComplete();
  };
  image.onerror = () => {
    URL.revokeObjectURL(objectUrl);
    if (!live) return;
    live = false;
    onComplete();
  };
  image.src = objectUrl;
  return () => {
    live = false;
    image.onload = null;
    image.onerror = null;
  };
}

export function paintPxFrame(
  canvas: HTMLCanvasElement,
  frame: Pick<PxFrame, "data" | "w" | "h">,
  createImage: () => HTMLImageElement = () => new Image(),
  onComplete: () => void = () => {},
): () => void {
  const context = canvas.getContext("2d");
  if (context === null) {
    let live = true;
    queueMicrotask(() => {
      if (live) onComplete();
    });
    return () => {
      live = false;
    };
  }
  const image = createImage();
  let live = true;
  image.onload = () => {
    if (!live) return;
    const width = positiveDimension(frame.w);
    const height = positiveDimension(frame.h);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context.drawImage(image, 0, 0, width, height);
    live = false;
    onComplete();
  };
  image.onerror = () => {
    if (!live) return;
    live = false;
    onComplete();
  };
  image.src = frame.data.startsWith("data:") ? frame.data : `data:image/jpeg;base64,${frame.data}`;
  return () => {
    live = false;
    image.onload = null;
    image.onerror = null;
  };
}

interface PxInputOptions {
  canvas: HTMLCanvasElement;
  tab: TabId;
  send(message: Up): void;
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

/** Attach input directly to the canvas; nodeId=-1 is the frozen wire's node-less sentinel. */
export function attachPxInput(options: PxInputOptions): () => void {
  const now = options.now ?? Date.now;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const MOVE_INTERVAL_MS = 16;
  let lastMoveAt = Number.NEGATIVE_INFINITY;
  let trailing: MouseEvent | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const sendPointer = (event: MouseEvent | WheelEvent, kind: PointerMessage["kind"]) => {
    const { vx, vy } = rawCanvasPoint(options.canvas, event);
    options.send({
      t: "ptr",
      tab: options.tab,
      kind,
      nodeId: -1,
      rx: 0,
      ry: 0,
      vx,
      vy,
      button: mouseButton(event.button),
      buttons: event.buttons,
      mods: eventMods(event),
      clicks: event.detail >= 2 ? 2 : 1,
      ...(kind === "wheel"
        ? { dx: (event as WheelEvent).deltaX, dy: (event as WheelEvent).deltaY }
        : {}),
    });
  };
  const flushMove = () => {
    timer = null;
    const event = trailing;
    trailing = null;
    if (event === null) return;
    lastMoveAt = now();
    sendPointer(event, "move");
  };
  const onMove = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    const elapsed = now() - lastMoveAt;
    if (elapsed >= MOVE_INTERVAL_MS) {
      if (timer !== null) cancel(timer);
      timer = null;
      trailing = null;
      lastMoveAt = now();
      sendPointer(event, "move");
    } else {
      trailing = event;
      if (timer === null) timer = schedule(flushMove, Math.max(0, MOVE_INTERVAL_MS - elapsed));
    }
  };
  const onDown = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    options.canvas.focus();
    sendPointer(event, "down");
  };
  const onUp = (event: MouseEvent) => {
    if (event.isTrusted) sendPointer(event, "up");
  };
  const onWheel = (event: WheelEvent) => {
    if (!event.isTrusted) return;
    event.preventDefault();
    sendPointer(event, "wheel");
  };
  const onPaste = (event: ClipboardEvent) => {
    if (options.canvas.ownerDocument.activeElement !== options.canvas) return;
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    event.preventDefault();
    options.send({ t: "text", tab: options.tab, insert: text });
  };
  const onKey = (event: KeyboardEvent, kind: "down" | "up") => {
    if (!event.isTrusted) return;
    // Allow browser native paste shortcut (Cmd+V / Ctrl+V) to fire the paste event cleanly.
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "v") {
      return;
    }
    event.preventDefault();
    // International Option / AltGr printable characters (@, €, [, ], {, }, \, ~, |)
    if (
      event.key.length === 1 &&
      !event.metaKey &&
      (event.altKey || event.key === "@") &&
      (!event.ctrlKey || event.altKey)
    ) {
      if (kind === "down") options.send({ t: "text", tab: options.tab, insert: event.key });
      return;
    }
    options.send({
      t: "key",
      tab: options.tab,
      kind,
      key: event.key,
      code: event.code,
      mods: eventMods(event),
    });
  };
  const onKeyDown = (event: KeyboardEvent) => onKey(event, "down");
  const onKeyUp = (event: KeyboardEvent) => onKey(event, "up");
  const onContextMenu = (event: MouseEvent) => {
    if (event.isTrusted) event.preventDefault();
  };

  options.canvas.addEventListener("mousemove", onMove);
  options.canvas.addEventListener("mousedown", onDown);
  options.canvas.addEventListener("mouseup", onUp);
  options.canvas.addEventListener("wheel", onWheel, { passive: false });
  options.canvas.addEventListener("keydown", onKeyDown);
  options.canvas.addEventListener("keyup", onKeyUp);
  options.canvas.addEventListener("contextmenu", onContextMenu);
  options.canvas.ownerDocument?.addEventListener?.("paste", onPaste);
  return () => {
    options.canvas.removeEventListener("mousemove", onMove);
    options.canvas.removeEventListener("mousedown", onDown);
    options.canvas.removeEventListener("mouseup", onUp);
    options.canvas.removeEventListener("wheel", onWheel);
    options.canvas.removeEventListener("keydown", onKeyDown);
    options.canvas.removeEventListener("keyup", onKeyUp);
    options.canvas.removeEventListener("contextmenu", onContextMenu);
    options.canvas.ownerDocument?.removeEventListener?.("paste", onPaste);
    if (timer !== null) cancel(timer);
  };
}

function rawCanvasPoint(
  canvas: HTMLCanvasElement,
  event: Pick<MouseEvent, "clientX" | "clientY">,
): { vx: number; vy: number } {
  const rect = canvas.getBoundingClientRect();
  const logicalW = Number(canvas.dataset?.logicalW) || canvas.width;
  const logicalH = Number(canvas.dataset?.logicalH) || canvas.height;
  return {
    vx: scalePoint(event.clientX - rect.left, rect.width, logicalW),
    vy: scalePoint(event.clientY - rect.top, rect.height, logicalH),
  };
}

function scalePoint(offset: number, rendered: number, target: number): number {
  if (!Number.isFinite(rendered) || rendered <= 0) return 0;
  return Math.max(0, Math.min(target - Number.EPSILON, (offset / rendered) * target));
}

function positiveDimension(value: number): number {
  return Math.max(1, Math.round(Number.isFinite(value) ? value : 1));
}

function eventMods(
  event: Pick<MouseEvent | KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
): number {
  return (
    (event.altKey ? Mod.Alt : 0) |
    (event.ctrlKey ? Mod.Ctrl : 0) |
    (event.metaKey ? Mod.Meta : 0) |
    (event.shiftKey ? Mod.Shift : 0)
  );
}

function mouseButton(button: number): 0 | 1 | 2 | undefined {
  return button === 0 || button === 1 || button === 2 ? button : undefined;
}
