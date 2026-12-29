import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, X } from "lucide-react";
import { ClinicAssistantChat } from "./ClinicAssistantChat";
import { usePatientAssistant } from "../patientAssistant";

const STORAGE_KEY = "dentasync.patientAssistant.bubblePos.v2";
const HINT_KEY = "dentasync.patientAssistant.helpHintDismissed";
const BUBBLE_SIZE = 48;
const FAB_SIZE = 66;
const FAB_GAP = 12;
const DRAG_THRESHOLD = 8;
const EDGE_PAD = 10;
const MOBILE_QUERY = "(max-width: 980px)";
export const HELP_HINT_TEXT = "Need help? Chat with our AI assistant.";

function viewportBox() {
  const view = window.visualViewport;
  return {
    left: view?.offsetLeft ?? 0,
    top: view?.offsetTop ?? 0,
    width: view?.width ?? window.innerWidth,
    height: view?.height ?? window.innerHeight,
  };
}

function isMobileLayout() {
  return window.matchMedia(MOBILE_QUERY).matches;
}

function safeAreaInsets() {
  if (typeof document === "undefined") {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)";
  document.body.appendChild(probe);
  const style = window.getComputedStyle(probe);
  const insets = {
    top: Number.parseFloat(style.paddingTop) || 0,
    right: Number.parseFloat(style.paddingRight) || 0,
    bottom: Number.parseFloat(style.paddingBottom) || 0,
    left: Number.parseFloat(style.paddingLeft) || 0,
  };
  probe.remove();
  return insets;
}

function edgeInsets() {
  const safe = safeAreaInsets();
  return {
    top: Math.max(EDGE_PAD, safe.top),
    right: Math.max(EDGE_PAD, safe.right),
    bottom: Math.max(EDGE_PAD, safe.bottom),
    left: Math.max(EDGE_PAD, safe.left),
  };
}

function fabBox() {
  const view = viewportBox();
  const insets = edgeInsets();
  const fabEdge = Math.max(11, insets.right);
  const fabBottom = Math.max(11, insets.bottom);
  return {
    size: FAB_SIZE,
    left: view.left + view.width - FAB_SIZE - fabEdge,
    top: view.top + view.height - FAB_SIZE - fabBottom,
  };
}

function defaultPosition() {
  const view = viewportBox();
  const insets = edgeInsets();
  const x = view.left + view.width - BUBBLE_SIZE - insets.right;
  if (!isMobileLayout()) {
    return {
      x,
      y: view.top + view.height - BUBBLE_SIZE - insets.bottom,
    };
  }
  const fab = fabBox();
  return {
    x,
    y: fab.top - FAB_GAP - BUBBLE_SIZE,
  };
}

function overlapsMenu(x, y) {
  if (!isMobileLayout()) return false;
  const fab = fabBox();
  return x + BUBBLE_SIZE > fab.left - 8 && y + BUBBLE_SIZE > fab.top - 8;
}

function clampPosition(x, y) {
  const view = viewportBox();
  const insets = edgeInsets();
  const maxX = view.left + view.width - BUBBLE_SIZE - insets.right;
  const maxY = view.top + view.height - BUBBLE_SIZE - insets.bottom;
  const minX = view.left + insets.left;
  const minY = view.top + insets.top;
  let nextX = Math.min(Math.max(x, minX), Math.max(minX, maxX));
  let nextY = Math.min(Math.max(y, minY), Math.max(minY, maxY));

  if (overlapsMenu(nextX, nextY)) {
    const home = defaultPosition();
    nextX = home.x;
    nextY = home.y;
  }

  return { x: Math.round(nextX), y: Math.round(nextY) };
}

function readStoredPosition() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Number.isFinite(parsed?.x) || !Number.isFinite(parsed?.y)) return null;
    return clampPosition(parsed.x, parsed.y);
  } catch {
    return null;
  }
}

function writeStoredPosition(position) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ x: position.x, y: position.y }));
  } catch {
    // Ignore quota / private-mode failures.
  }
}

function readHintDismissed() {
  try {
    return window.localStorage.getItem(HINT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeHintDismissed() {
  try {
    window.localStorage.setItem(HINT_KEY, "1");
  } catch {
    // Ignore quota / private-mode failures.
  }
}

function hintMetrics(bubble) {
  const view = viewportBox();
  const insets = edgeInsets();
  const narrow = view.width <= 430;
  const padLeft = Math.max(insets.left, 16);
  const padRight = Math.max(insets.right, 18);
  const padTop = Math.max(insets.top, 8);
  const maxWidth = Math.max(156, view.width - padLeft - padRight);
  const width = Math.min(narrow ? 196 : 220, maxWidth);
  const cloudHeight = narrow ? 88 : 76;
  const tailHeight = 16;
  const gap = 10;
  const tailInset = 28;
  let left = bubble.x + BUBBLE_SIZE / 2 - (width - tailInset);
  const minLeft = view.left + padLeft;
  const maxLeft = view.left + view.width - padRight - width;
  left = Math.min(Math.max(left, minLeft), Math.max(minLeft, maxLeft));
  let top = bubble.y - cloudHeight - tailHeight - gap;
  const minTop = view.top + padTop;
  if (top < minTop) top = minTop;
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
  };
}

function panelMetrics(bubble) {
  const view = viewportBox();
  const insets = edgeInsets();
  const gap = 12;
  const width = Math.min(416, Math.max(280, view.width - insets.left - insets.right));
  const reservedBottom = isMobileLayout() ? FAB_SIZE + FAB_GAP : 0;
  const maxHeight = Math.min(620, view.height - insets.top - insets.bottom - reservedBottom);
  const height = Math.max(280, maxHeight);

  let left = bubble.x + BUBBLE_SIZE - width;
  if (left < view.left + insets.left) left = view.left + insets.left;
  if (left + width > view.left + view.width - insets.right) {
    left = view.left + view.width - insets.right - width;
  }

  let top = bubble.y - gap - height;
  const bubbleRect = { left: bubble.x, top: bubble.y, right: bubble.x + BUBBLE_SIZE, bottom: bubble.y + BUBBLE_SIZE };
  if (top < view.top + insets.top) {
    top = bubble.y + BUBBLE_SIZE + gap;
  }
  const maxBottom = view.top + view.height - insets.bottom - reservedBottom;
  if (top + height > maxBottom) {
    top = Math.max(view.top + insets.top, maxBottom - height);
  }

  const panelBottom = top + height;
  const overlapsBubble =
    left < bubbleRect.right + 8 &&
    left + width > bubbleRect.left - 8 &&
    top < bubbleRect.bottom + 8 &&
    panelBottom > bubbleRect.top - 8;
  if (overlapsBubble) {
    const spaceAbove = bubble.y - (view.top + insets.top);
    const spaceBelow = maxBottom - (bubble.y + BUBBLE_SIZE);
    if (spaceAbove >= spaceBelow) {
      top = Math.max(view.top + insets.top, bubble.y - gap - height);
    } else {
      top = Math.min(bubble.y + BUBBLE_SIZE + gap, maxBottom - height);
    }
  }

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export function PatientAssistantWidget() {
  const { open, toggleAssistant, closeAssistant } = usePatientAssistant();
  const [position, setPosition] = useState(() =>
    typeof window === "undefined" ? { x: 0, y: 0 } : readStoredPosition() || defaultPosition()
  );
  const [dragging, setDragging] = useState(false);
  const [hintDismissed, setHintDismissed] = useState(() =>
    typeof window === "undefined" ? true : readHintDismissed()
  );
  const [hintBox, setHintBox] = useState(() =>
    typeof window === "undefined" ? { left: 0, top: 0, width: 220 } : hintMetrics(readStoredPosition() || defaultPosition())
  );
  const [panelBox, setPanelBox] = useState(() =>
    typeof window === "undefined" ? { left: 0, top: 0, width: 360, height: 520 } : panelMetrics(readStoredPosition() || defaultPosition())
  );
  const dragRef = useRef({
    active: false,
    moved: false,
    allowDrag: true,
    originX: 0,
    originY: 0,
    startX: 0,
    startY: 0,
    pointerId: null,
  });
  const positionRef = useRef(position);

  useEffect(() => {
    positionRef.current = position;
  }, [position]);

  const reclamp = useCallback(() => {
    setPosition((current) => {
      const next = clampPosition(current.x, current.y);
      if (next.x !== current.x || next.y !== current.y) writeStoredPosition(next);
      return next;
    });
  }, []);

  useEffect(() => {
    reclamp();
    const view = window.visualViewport;
    window.addEventListener("resize", reclamp);
    window.addEventListener("orientationchange", reclamp);
    view?.addEventListener("resize", reclamp);
    view?.addEventListener("scroll", reclamp);
    return () => {
      window.removeEventListener("resize", reclamp);
      window.removeEventListener("orientationchange", reclamp);
      view?.removeEventListener("resize", reclamp);
      view?.removeEventListener("scroll", reclamp);
    };
  }, [reclamp]);

  useEffect(() => {
    setPanelBox(panelMetrics(position));
    setHintBox(hintMetrics(position));
  }, [position, open]);

  function dismissHint() {
    writeHintDismissed();
    setHintDismissed(true);
  }

  function onPointerDown(event) {
    if (event.button != null && event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      allowDrag: !open,
      originX: positionRef.current.x,
      originY: positionRef.current.y,
      startX: event.clientX,
      startY: event.clientY,
      pointerId: event.pointerId,
    };
  }

  function onPointerMove(event) {
    const drag = dragRef.current;
    if (!drag.active || !drag.allowDrag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;
    drag.moved = true;
    setDragging(true);
    event.preventDefault();
    const next = clampPosition(drag.originX + dx, drag.originY + dy);
    positionRef.current = next;
    setPosition(next);
  }

  function endDrag(event) {
    const drag = dragRef.current;
    if (!drag.active || (event.pointerId != null && drag.pointerId !== event.pointerId)) return;
    drag.active = false;
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Capture may already be released.
    }
    if (drag.moved) {
      writeStoredPosition(positionRef.current);
      return;
    }
    toggleAssistant();
  }

  const showHint = !open && !hintDismissed && !dragging;

  return (
    <>
      <div
        id="patient-assistant-panel"
        className={`patient-assistant__panel${open ? " is-open" : ""}`}
        role="dialog"
        aria-modal="false"
        aria-labelledby="patient-assistant-title"
        aria-hidden={!open}
        style={{
          left: `${panelBox.left}px`,
          top: `${panelBox.top}px`,
          width: `${panelBox.width}px`,
          height: `${panelBox.height}px`,
        }}
      >
        <h2 id="patient-assistant-title" className="sr-only">
          AI Clinic Assistant
        </h2>
        <ClinicAssistantChat compact visible={open} onMinimize={closeAssistant} />
      </div>

      {showHint ? (
        <div
          className="patient-assistant__hint"
          role="status"
          style={{
            left: `${hintBox.left}px`,
            top: `${hintBox.top}px`,
            width: `${hintBox.width}px`,
          }}
        >
          <div className="patient-assistant__hint-cloud">
            <svg className="patient-assistant__hint-shape" viewBox="0 0 220 96" preserveAspectRatio="none" aria-hidden="true">
              <path
                vectorEffect="non-scaling-stroke"
                d="M46 50C24 52 14 40 26 28C20 14 44 8 62 18C76 6 110 6 124 18C140 6 176 8 188 22C206 18 210 34 198 48C212 60 196 78 172 72C158 88 116 90 98 74C78 88 48 84 38 70C18 76 14 62 46 50Z"
              />
            </svg>
            <p>{HELP_HINT_TEXT}</p>
            <button
              type="button"
              className="patient-assistant__hint-dismiss"
              aria-label="Dismiss AI assistant hint"
              onClick={dismissHint}
            >
              <X size={14} strokeWidth={2.2} />
            </button>
          </div>
          <span className="patient-assistant__hint-tail" aria-hidden="true">
            <i />
            <i />
          </span>
        </div>
      ) : null}

      <button
        type="button"
        className={`patient-assistant__bubble${open ? " is-open" : ""}${dragging ? " is-dragging" : ""}`}
        style={{ left: `${position.x}px`, top: `${position.y}px` }}
        aria-label={open ? "Close AI Assistant" : "Open AI Assistant"}
        aria-expanded={open}
        aria-controls="patient-assistant-panel"
        title="Chat with AI Assistant"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <span className="patient-assistant__bubble-core" aria-hidden="true">
          <Bot size={22} strokeWidth={2} />
        </span>
      </button>
    </>
  );
}
