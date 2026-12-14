"use client";

/**
 * TV spatial navigation provider.
 *
 * - D-pad (Arrow keys) moves focus geometrically between registered elements
 * - OK (Enter) activates the focused <button> natively
 * - Back (webOS keycode 461, Escape, Backspace) navigates history back
 * - Magic Remote pointer: hovering an element focuses it (mouse is a first
 *   class citizen on LG TVs)
 * - Elements register via <Focusable> or the useFocusable hook
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { nextBox, nearestBox, type Box, type Dir } from "@/lib/tv/geometry";

interface NavContextValue {
  register: (id: string, el: HTMLElement) => void;
  unregister: (id: string) => void;
  /** Move focus in a direction (used by the player for custom seek handling). */
  move: (dir: Dir) => void;
  /** Set to false to pause spatial nav (e.g. while typing in an input). */
  setSuspended: (v: boolean) => void;
}

const NavContext = createContext<NavContextValue | null>(null);

export function useNav(): NavContextValue {
  const ctx = useContext(NavContext);
  if (!ctx) throw new Error("useNav must be used inside <SpatialNavProvider>");
  return ctx;
}

const DIR_KEYS: Record<number, Dir> = {
  37: "left",
  38: "up",
  39: "right",
  40: "down",
};

const BACK_KEYS = new Set([461, 10009]); // webOS Back + Samsung legacy
let lastBackAt = 0;

export function SpatialNavProvider({ children }: { children: ReactNode }) {
  const registry = useRef(new Map<string, HTMLElement>());
  const suspendedRef = useRef(false);
  const [, forceRender] = useState(0);

  const register = useCallback((id: string, el: HTMLElement) => {
    registry.current.set(id, el);
  }, []);

  const unregister = useCallback((id: string) => {
    registry.current.delete(id);
  }, []);

  const getBoxes = useCallback((): { ids: string[]; boxes: Box[] } => {
    const ids: string[] = [];
    const boxes: Box[] = [];
    for (const [id, el] of registry.current) {
      // Skip elements that are hidden (display:none) or detached
      if (!el.isConnected) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;
      ids.push(id);
      boxes.push({ x: rect.left, y: rect.top, w: rect.width, h: rect.height });
    }
    return { ids, boxes };
  }, []);

  const focusEl = useCallback((el: HTMLElement) => {
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
  }, []);

  const move = useCallback(
    (dir: Dir) => {
      const active = document.activeElement as HTMLElement | null;
      const activeId = active?.dataset?.focusId;
      const { ids, boxes } = getBoxes();
      if (ids.length === 0) return;

      if (!activeId || !registry.current.has(activeId)) {
        // Focus lost: focus nearest element to viewport center
        const idx = nearestBox(
          { x: window.innerWidth / 2, y: window.innerHeight / 2 },
          boxes
        );
        if (idx != null) focusEl(registry.current.get(ids[idx])!);
        return;
      }

      const curIdx = ids.indexOf(activeId);
      if (curIdx < 0) return;
      const nextIdx = nextBox(boxes[curIdx], boxes, dir);
      if (nextIdx != null) {
        const target = registry.current.get(ids[nextIdx]);
        if (target) focusEl(target);
      }
    },
    [focusEl, getBoxes]
  );

  useEffect(() => {
    const onKeydown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const typing =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        target?.isContentEditable === true;

      // Back handling works even while typing (except in inputs on desktop).
      if (BACK_KEYS.has(e.keyCode) || (e.key === "Escape" && !typing)) {
        e.preventDefault();
        const now = Date.now();
        if (now - lastBackAt > 400) {
          lastBackAt = now;
          if (window.history.length > 1) window.history.back();
        }
        return;
      }
      if (e.key === "Backspace" && !typing) {
        return; // let the browser handle (and don't hijack on desktop)
      }
      if (typing || suspendedRef.current) return;

      const dir = DIR_KEYS[e.keyCode];
      if (dir) {
        e.preventDefault();
        move(dir);
      }
    };

    document.addEventListener("keydown", onKeydown);
    return () => document.removeEventListener("keydown", onKeydown);
  }, [move]);

  // Keep an initial focus on first paint (TV browsers don't autofocus).
  useEffect(() => {
    const t = setTimeout(() => {
      if (!document.activeElement || document.activeElement === document.body) {
        const first = document.querySelector<HTMLElement>(
          "[data-autofocus='true'], [data-focus-id]"
        );
        if (first) first.focus({ preventScroll: false });
      }
    }, 300);
    return () => clearTimeout(t);
  }, []);

  const value = useMemo(
    () => ({
      register,
      unregister,
      move,
      setSuspended: (v: boolean) => {
        suspendedRef.current = v;
      },
    }),
    [register, unregister, move]
  );

  void forceRender;
  return <NavContext.Provider value={value}>{children}</NavContext.Provider>;
}

/** Props for <Focusable> — a TV-focusable button. */
export interface FocusableProps {
  id: string;
  autoFocus?: boolean;
  className?: string;
  style?: React.CSSProperties;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onMouseEnter?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onFocus?: (e: React.FocusEvent<HTMLButtonElement>) => void;
  onBlur?: (e: React.FocusEvent<HTMLButtonElement>) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLButtonElement>) => void;
  children?: ReactNode;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
  type?: "button" | "submit";
}

/** A <button> registered in the spatial navigation registry. */
export function Focusable(props: FocusableProps) {
  const { register, unregister } = useNav();
  const ref = useRef<HTMLButtonElement | null>(null);
  const {
    id,
    autoFocus,
    className = "",
    style,
    onClick,
    onFocus,
    onBlur,
    onKeyDown,
    onMouseEnter,
    children,
    ariaLabel,
    disabled,
    type = "button",
  } = props;

  const setRef = useCallback(
    (el: HTMLButtonElement | null) => {
      ref.current = el;
      if (el) {
        register(id, el);
        if (autoFocus) el.focus({ preventScroll: true });
      } else {
        unregister(id);
      }
    },
    [id, register, unregister, autoFocus]
  );

  useEffect(() => {
    // re-register when id changes (defensive)
    if (ref.current) register(id, ref.current);
    return () => unregister(id);
  }, [id, register, unregister]);

  return (
    <button
      ref={setRef}
      type={type}
      data-focus-id={id}
      data-autofocus={autoFocus ? "true" : undefined}
      className={`focusable ${className}`}
      style={style}
      onClick={onClick}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      onMouseEnter={(e) => {
        // Magic Remote pointer: hovering focuses
        if (!disabled) e.currentTarget.focus({ preventScroll: true });
        onMouseEnter?.(e);
      }}
      aria-label={ariaLabel}
      title={props.title}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

export type { Dir };
