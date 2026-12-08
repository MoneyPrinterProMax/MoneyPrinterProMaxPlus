import { Check, ChevronDown, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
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
  placeholder?: string;
  searchPlaceholder?: string;
  emptyLabel?: string;
  error?: string;
  size?: "sm" | "md" | "lg";
  searchable?: boolean;
  clearable?: boolean;
  disabled?: boolean;
  fullWidth?: boolean;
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
  placeholder = "Chọn...",
  searchPlaceholder = "Tìm kiếm...",
  emptyLabel = "Không tìm thấy",
  error,
  size = "md",
  searchable = true,
  clearable = false,
  disabled = false,
  fullWidth = true,
}: AppDropdownProps<T>) {
  const triggerId = useId();
  const listboxId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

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

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    if (searchable) {
      setTimeout(() => searchRef.current?.focus(), 0);
    }
    const handleOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [open, searchable]);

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
        setOpen(true);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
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

  const heightClass = size === "sm" ? "h-8" : size === "lg" ? "h-10" : "h-9";

  return (
    <div
      ref={containerRef}
      className={`relative flex flex-col gap-1.5 min-w-0 ${fullWidth ? "w-full" : ""}`}
    >
      {label && (
        <label
          htmlFor={triggerId}
          className="text-[13px] font-medium leading-tight text-foreground"
        >
          {label}
        </label>
      )}
      <div className="relative flex items-center gap-1.5">
        <button
          id={triggerId}
          type="button"
          role="combobox"
          disabled={disabled}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-haspopup="listbox"
          onClick={() => {
            setOpen((prev) => {
              if (!prev) setVisibleLimit(PAGE_SIZE);
              return !prev;
            });
          }}
          onKeyDown={handleKeyDown}
          className={[
            "ui-transition flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[8px] border bg-input-bg px-3 text-left text-[13px] text-foreground hover:border-input-hover",
            heightClass,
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
            className="ui-transition inline-flex size-9 shrink-0 items-center justify-center rounded-[8px] border border-input bg-input-bg text-muted-foreground hover:border-input-hover hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        )}

        {open && (
          <div
            className="absolute left-0 top-full z-40 mt-1.5 w-full min-w-[220px] rounded-[10px] border border-border-strong bg-popover text-popover-foreground shadow-[0_12px_32px_rgba(0,0,0,0.32)]"
            role="presentation"
          >
            {searchable && (
              <div className="flex items-center gap-2 border-b border-border px-3 py-2">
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
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
              </div>
            )}
            <div
              id={listboxId}
              role="listbox"
              onKeyDown={handleKeyDown}
              className="m-0 max-h-60 overflow-y-auto p-1"
            >
              {visibleOptions.length === 0 ? (
                <div className="px-2.5 py-2 text-xs text-muted-foreground">{emptyLabel}</div>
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
                          "ui-transition flex w-full items-center justify-between gap-2 rounded-[6px] px-2.5 py-2 text-left text-[13px]",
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
                            <span className="truncate text-[11px] text-muted-foreground">
                              {opt.description}
                            </span>
                          )}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {opt.iconRight}
                          {isSelected && <Check className="size-3.5 text-accent-fg" />}
                        </span>
                      </button>
                    );
                  })}
                  {hasMore && (
                    <button
                      type="button"
                      onClick={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
                      className="ui-transition mt-1 flex w-full items-center justify-center rounded-[6px] border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      {VI.loadMoreBtn} ({filtered.length - visibleLimit})
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="m-0 text-xs font-medium text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
