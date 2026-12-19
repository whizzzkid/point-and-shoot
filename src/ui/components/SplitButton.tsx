/// <reference lib="dom" />

import type { JSX } from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";

/** One selectable menu entry rendered inside a {@link SplitButton}'s popover menu. */
export interface SplitButtonItem {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly disabled?: boolean;
}

/** Props accepted by {@link SplitButton}. */
export interface SplitButtonProps {
  readonly disabled?: boolean;
  readonly emptyLabel?: string;
  readonly items: readonly SplitButtonItem[];
  readonly label: string;
  readonly menuLabel: string;
  readonly onPrimaryClick: () => void;
  readonly onSelectItem: (id: string) => void;
  readonly size?: "sm" | "md";
}

/**
 * Accessible grouped split button pairing one primary action with an adjacent target menu.
 *
 * Owns keyboard navigation (`ArrowDown`, `ArrowUp`, `Home`, `End`, `Escape`, `Tab`), outside
 * pointer dismissal, and focus restoration back to the menu trigger on dismissal.
 *
 * @param props Labels, items, disabled flag, and action callbacks.
 * @returns Grouped split-button control.
 */
export function SplitButton(
  {
    disabled = false,
    emptyLabel = "No items available",
    items,
    label,
    menuLabel,
    onPrimaryClick,
    onSelectItem,
    size = "sm",
  }: SplitButtonProps,
): JSX.Element {
  const [open, setOpen] = useState(false);
  const groupRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const focusMenuItem = (index: number): void => {
    const enabled = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ??
        [],
    );
    if (enabled.length === 0) return;
    const bounded = ((index % enabled.length) + enabled.length) % enabled.length;
    enabled[bounded]?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    focusMenuItem(0);
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && groupRef.current?.contains(target)) return;
      setOpen(false);
    };
    const root = groupRef.current?.getRootNode() ?? document;
    root.addEventListener("pointerdown", onPointerDown as EventListener);
    return () => {
      root.removeEventListener("pointerdown", onPointerDown as EventListener);
    };
  }, [open]);

  const closeAndRestoreFocus = (): void => {
    setOpen(false);
    toggleRef.current?.focus();
  };

  const onMenuKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    const enabled = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ??
        [],
    );
    if (enabled.length === 0) return;
    const active = (groupRef.current?.getRootNode() as Document | ShadowRoot | undefined)
      ?.activeElement;
    const currentIndex = enabled.findIndex((el) => el === active);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusMenuItem(currentIndex < 0 ? 0 : currentIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusMenuItem(currentIndex < 0 ? enabled.length - 1 : currentIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusMenuItem(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusMenuItem(enabled.length - 1);
    }
  };

  return (
    <div
      className="ps-split-button"
      data-size={size}
      ref={groupRef}
      role="group"
      aria-label={label}
    >
      <button
        className="ps-split-button__primary"
        disabled={disabled}
        onClick={() => {
          setOpen(false);
          onPrimaryClick();
        }}
        type="button"
      >
        {label}
      </button>
      <button
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={menuLabel}
        className="ps-split-button__toggle"
        onClick={() => setOpen((cur) => !cur)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            closeAndRestoreFocus();
          }
        }}
        ref={toggleRef}
        type="button"
      >
        <span aria-hidden="true" className="ps-split-button__caret" />
      </button>
      {open
        ? (
          <div
            aria-label={menuLabel}
            className="ps-split-button__menu"
            id={menuId}
            onKeyDown={onMenuKeyDown}
            ref={menuRef}
            role="menu"
          >
            {items.length === 0
              ? <div className="ps-split-button__empty" role="none">{emptyLabel}</div>
              : items.map((item) => (
                <button
                  className="ps-split-button__item"
                  disabled={item.disabled}
                  key={item.id}
                  onClick={() => {
                    closeAndRestoreFocus();
                    onSelectItem(item.id);
                  }}
                  role="menuitem"
                  type="button"
                >
                  <span className="ps-split-button__item-label">{item.label}</span>
                  {item.detail !== undefined
                    ? <span className="ps-split-button__item-detail">{item.detail}</span>
                    : null}
                </button>
              ))}
          </div>
        )
        : null}
    </div>
  );
}
