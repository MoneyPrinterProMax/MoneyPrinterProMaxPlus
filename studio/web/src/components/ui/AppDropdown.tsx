import { Check, ChevronDown, Search, X } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { VI } from "../../shared/i18n";

const PAGE_SIZE = 80;

export interface DropdownOption<T = string> {
  label: string;
  value: T;
  iconLeft?: ReactNode;
  iconRight?: ReactNode;
  description?: string;
  searchText?: string;
  disabled?: boolean;
}

interface AppDropdownProps<T = string> {
  options: readonly DropdownOption<T>[];
  value?: T | null;
  onChange: (value: T | null, option?: DropdownOption<T>) => void;
  label?: string;
  "aria-label"?: string;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyLabel?: string;
  error?: string;
  size?: "sm" | "md" | "lg";
  searchable?: boolean;
  clearable?: boolean;
  disabled?: boolean;
  fullWidth?: boolean;
  placement?: "bottom-start" | "bottom-end" | "top-start" | "top-end";
  usePortal?: boolean;
  showCheck?: boolean;
}

function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .trim();
}

export function AppDropdown<T extends string = string>({
  options,
  value,
  onChange,
  label,
  "aria-label": ariaLabel,
  placeholder = "Chọn...",
  searchPlaceholder = "Tìm kiếm...",
  emptyLabel = "Không tìm thấy",
  error,
  size = "md",
  searchable = true,
  clearable = false,
  disabled = false,
  fullWidth = true,
  placement = "bottom-start",
  usePortal = true,
  showCheck = true,
}: AppDropdownProps<T>) {
  const triggerId = useId();
  const listboxId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const [panelStyle, setPanelStyle] = useState<CSSProperties>({});
  const [listMaxHeight, setListMaxHeight] = useState(240);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value],
  );

  const indexedOptions = useMemo(
    () =>
      options.map((opt) => ({
        opt,
        hay: normalizeSearch(`${opt.label} ${opt.description ?? ""} ${opt.searchText ?? ""}`),
      })),
    [options],
  );

  const filtered = useMemo(() => {
    if (!open) return [];
    const q = normalizeSearch(query);
    if (!q) return options;
    return indexedOptions.filter((entry) => entry.hay.includes(q)).map((entry) => entry.opt);
  }, [open, indexedOptions, options, query]);

  const visibleOptions = useMemo(() => filtered.slice(0, visibleLimit), [filtered, visibleLimit]);
  const hasMore = filtered.length > visibleLimit;

  const updatePanelPosition = useCallback(() => {
    if (!usePortal || typeof window === "undefined") return;
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 800;
    const margin = 8;
    const width = Math.min(Math.max(rect.width, 220), Math.max(200, vw - margin * 2));
    const alignEnd = placement.endsWith("end");
    const rawLeft = alignEnd ? rect.right - width : rect.left;
    const left = Math.max(margin, Math.min(rawLeft, vw - width - margin));

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUp = placement.startsWith("top") || (spaceBelow < 210 && spaceAbove > spaceBelow);

    if (openUp) {
      setListMaxHeight(Math.max(140, Math.min(260, spaceAbove - (searchable ? 46 : 12))));
      setPanelStyle({
        position: "fixed",
        left: `${Math.round(left)}px`,
        bottom: `${Math.round(vh - rect.top + 6)}px`,
        width: `${Math.round(width)}px`,
      });
    } else {
      setListMaxHeight(Math.max(140, Math.min(260, spaceBelow - (searchable ? 46 : 12))));
      setPanelStyle({
        position: "fixed",
        left: `${Math.round(left)}px`,
        top: `${Math.round(rect.bottom + 6)}px`,
        width: `${Math.round(width)}px`,
      });
    }
  }, [placement, searchable, usePortal]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    updatePanelPosition();
    if (searchable) {
      window.setTimeout(() => searchRef.current?.focus(), 0);
    }
    const handleOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener("pointerdown", handleOutside);
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("resize", updatePanelPosition);
    window.addEventListener("scroll", updatePanelPosition, true);
    return () => {
      document.removeEventListener("pointerdown", handleOutside);
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("resize", updatePanelPosition);
      window.removeEventListener("scroll", updatePanelPosition, true);
    };
  }, [open, searchable, updatePanelPosition]);

  function selectOption(option: DropdownOption<T>) {
    if (option.disabled) return;
    onChange(option.value, option);
    setOpen(false);
    setQuery("");
    setVisibleLimit(PAGE_SIZE);
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (disabled) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        setVisibleLimit(PAGE_SIZE);
        updatePanelPosition();
        setOpen(true);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) =>
        visibleOptions.length > 0 ? (prev + 1) % visibleOptions.length : 0,
      );
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) =>
        visibleOptions.length > 0 ? (prev - 1 + visibleOptions.length) % visibleOptions.length : 0,
      );
      return;
    }
    if (event.key === "Enter" && visibleOptions[activeIndex]) {
      event.preventDefault();
      selectOption(visibleOptions[activeIndex]);
    }
  }

  const triggerSizeClass =
    size === "sm"
      ? "h-[var(--ctrl-sm-h)] rounded-ctrl-sm text-ctrl-sm"
      : size === "lg"
        ? "h-[var(--ctrl-lg-h)] rounded-ctrl text-ctrl"
        : "h-[var(--ctrl-md-h)] rounded-ctrl text-ctrl";
  // Top-layer <dialog> covers document.body, so portal into the enclosing <dialog> when inside one.
  const portalTarget =
    usePortal && typeof document !== "undefined"
      ? (containerRef.current?.closest("dialog") ?? document.body)
      : null;

  const panelNode = open ? (
    <div
      ref={panelRef}
      style={usePortal ? panelStyle : undefined}
      className={[
        "z-50 rounded-card border border-border-strong bg-popover text-popover-foreground shadow-[0_12px_32px_rgba(0,0,0,0.32)]",
        usePortal
          ? ""
          : [
              "absolute w-full min-w-[220px] max-w-[calc(100vw-16px)]",
              placement.startsWith("top") ? "bottom-full mb-1.5" : "top-full mt-1.5",
              placement.endsWith("end") ? "right-0" : "left-0",
            ].join(" "),
      ].join(" ")}
      role="presentation"
    >
      {searchable && (
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-2 md:py-1.5">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder={searchPlaceholder}
            onKeyDown={handleKeyDown}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
              setVisibleLimit(PAGE_SIZE);
            }}
            className="min-w-0 flex-1 bg-transparent text-field text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </div>
      )}
      <div
        id={listboxId}
        role="listbox"
        onKeyDown={handleKeyDown}
        style={usePortal ? { maxHeight: `${listMaxHeight}px` } : undefined}
        className="m-0 max-h-60 overflow-y-auto overscroll-contain p-1"
      >
        {visibleOptions.length === 0 ? (
          <div className="px-2.5 py-2 text-ctrl-sm text-muted-foreground">{emptyLabel}</div>
        ) : (
          <>
            {visibleOptions.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={opt.disabled}
                  onClick={() => selectOption(opt)}
                  className={[
                    "ui-transition flex min-h-[var(--ctrl-md-h)] w-full items-center justify-between gap-2 rounded-ctrl-sm px-2.5 py-2 text-left text-ctrl md:min-h-0 md:px-2 md:py-1.5",
                    isActive
                      ? "bg-secondary text-foreground"
                      : "text-popover-foreground hover:bg-secondary hover:text-foreground",
                    opt.disabled ? "opacity-45 cursor-not-allowed" : "",
                  ].join(" ")}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="flex items-center gap-1.5 truncate font-medium">
                      {opt.iconLeft}
                      <span className="truncate">{opt.label}</span>
                    </span>
                    {opt.description && (
                      <span className="truncate text-meta text-muted-foreground">
                        {opt.description}
                      </span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {opt.iconRight}
                    {showCheck && isSelected && <Check className="size-3.5 text-accent-fg" />}
                  </span>
                </button>
              );
            })}
            {hasMore && (
              <button
                type="button"
                onClick={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
                className="ui-transition mt-1 flex min-h-[var(--ctrl-md-h)] w-full items-center justify-center rounded-ctrl-sm border border-border px-2.5 py-2 text-ctrl-sm font-medium text-muted-foreground hover:bg-secondary hover:text-foreground md:min-h-0 md:py-1.5"
              >
                {VI.loadMoreBtn} ({filtered.length - visibleLimit})
              </button>
            )}
          </>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      ref={containerRef}
      className={`relative flex flex-col gap-[var(--sp-label)] min-w-0 ${fullWidth ? "w-full" : ""}`}
    >
      {label && (
        <label
          htmlFor={triggerId}
          className="text-label font-medium leading-tight text-muted-foreground"
        >
          {label}
        </label>
      )}
      <div className="relative flex items-center gap-1.5">
        <button
          ref={triggerRef}
          id={triggerId}
          type="button"
          role="combobox"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-haspopup="listbox"
          onClick={() => {
            setOpen((prev) => {
              if (!prev) {
                setVisibleLimit(PAGE_SIZE);
                updatePanelPosition();
              }
              return !prev;
            });
          }}
          onKeyDown={handleKeyDown}
          className={[
            "ui-transition flex min-w-0 flex-1 items-center justify-between gap-2 border bg-input-bg px-2.5 text-left text-foreground hover:border-input-hover",
            triggerSizeClass,
            error ? "border-destructive" : open ? "border-ring" : "border-input",
            disabled ? "opacity-45 cursor-not-allowed" : "",
          ].join(" ")}
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            {selectedOption?.iconLeft}
            <span className={selectedOption ? "truncate" : "truncate text-muted-foreground"}>
              {selectedOption ? selectedOption.label : placeholder}
            </span>
          </span>
          <ChevronDown
            className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
          />
        </button>
        {clearable && selectedOption && !disabled && (
          <button
            type="button"
            aria-label="Xóa lựa chọn"
            onClick={() => onChange(null)}
            className="ui-transition inline-flex size-[var(--ctrl-md-h)] shrink-0 items-center justify-center rounded-ctrl border border-input bg-input-bg text-muted-foreground hover:border-input-hover hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        )}

        {panelNode && (portalTarget ? createPortal(panelNode, portalTarget) : panelNode)}
      </div>
      {error && (
        <p role="alert" className="m-0 text-label font-medium text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
