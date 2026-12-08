import { type ReactNode, useRef } from "react";

export interface TabItem<K extends string = string> {
  key: K;
  label: ReactNode;
  iconLeft?: ReactNode;
  disabled?: boolean;
}

interface AppTabsProps<K extends string = string> {
  items: readonly TabItem<K>[];
  value: K;
  onChange: (key: K) => void;
  variant?: "underline" | "pill" | "segmented";
  size?: "sm" | "md" | "lg";
  fullWidth?: boolean;
  "aria-label"?: string;
}

export function AppTabs<K extends string = string>({
  items,
  value,
  onChange,
  variant = "segmented",
  size = "md",
  fullWidth = false,
  "aria-label": ariaLabel,
}: AppTabsProps<K>) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function moveFocus(nextIndex: number) {
    const enabled = items.filter((item) => !item.disabled);
    if (enabled.length === 0) return;
    let idx = nextIndex;
    for (let step = 0; step < items.length; step += 1) {
      const candidate = items[(idx + items.length) % items.length];
      if (candidate && !candidate.disabled) {
        const normalized = (idx + items.length) % items.length;
        tabRefs.current[normalized]?.focus();
        onChange(candidate.key);
        return;
      }
      idx += 1;
    }
  }

  function handleKeyDown(event: React.KeyboardEvent, currentIndex: number) {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveFocus(currentIndex + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveFocus(currentIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(items.length - 1);
    }
  }

  const sizeClass =
    size === "sm"
      ? "h-7 px-2.5 text-xs"
      : size === "lg"
        ? "h-9 px-3.5 text-[13px]"
        : "h-8 px-3 text-xs";

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={[
        "inline-flex items-center gap-1 overflow-x-auto",
        variant === "segmented"
          ? "rounded-[3px] border-[1.5px] border-border-strong bg-muted p-0.5"
          : variant === "underline"
            ? "border-b border-border"
            : "",
        fullWidth ? "w-full" : "",
      ].join(" ")}
    >
      {items.map((item, idx) => {
        const selected = item.key === value;
        const activeStyle =
          variant === "underline"
            ? selected
              ? "border-b-2 border-sign-yellow text-foreground"
              : "border-b-2 border-transparent text-muted-foreground hover:text-foreground"
            : selected
              ? "bg-sign-ink text-sign-yellow border border-sign-ink"
              : "bg-transparent text-foreground/80 hover:bg-secondary border border-transparent";
        return (
          <button
            key={item.key}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            disabled={item.disabled}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.key)}
            onKeyDown={(event) => handleKeyDown(event, idx)}
            className={[
              "signage-snap inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[2px] font-bold whitespace-nowrap",
              sizeClass,
              activeStyle,
              fullWidth ? "flex-1" : "",
              item.disabled ? "opacity-45 cursor-not-allowed" : "",
            ].join(" ")}
          >
            {item.iconLeft}
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}
