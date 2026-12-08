import { Check, ChevronDown, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";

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
  placeholder = "Select...",
  searchPlaceholder = "Search...",
  emptyLabel = "No matches",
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

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value),
    [options, value],
  );

  const filtered = useMemo(() => {
    const q = normalizeSearch(query);
    if (!q) return options;
    return options.filter((opt) => {
      const hay = normalizeSearch(`${opt.label} ${opt.description ?? ""} ${opt.searchText ?? ""}`);
      return hay.includes(q);
    });
  }, [options, query]);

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
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (disabled) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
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
      setActiveIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) =>
        filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
      );
      return;
    }
    if (event.key === "Enter" && filtered[activeIndex]) {
      event.preventDefault();
      selectOption(filtered[activeIndex]);
    }
  }

  const heightClass = size === "sm" ? "h-7" : size === "lg" ? "h-9" : "h-8";

  return (
    <div
      ref={containerRef}
      className={`relative flex flex-col gap-1 min-w-0 ${fullWidth ? "w-full" : ""}`}
    >
      {label && (
        <label htmlFor={triggerId} className="text-xs font-bold leading-tight text-foreground">
          {label}
        </label>
      )}
      <div className="relative flex items-center gap-1">
        <button
          id={triggerId}
          type="button"
          role="combobox"
          disabled={disabled}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-haspopup="listbox"
          onClick={() => setOpen((prev) => !prev)}
          onKeyDown={handleKeyDown}
          className={[
            "signage-snap flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[3px] border-[1.5px] bg-background px-2.5 text-left text-xs text-foreground",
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
            className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
          />
        </button>
        {clearable && selectedOption && !disabled && (
          <button
            type="button"
            aria-label="Clear"
            onClick={() => onChange(null)}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-[3px] border-[1.5px] border-input bg-background text-muted-foreground hover:border-border-strong hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        )}

        {open && (
          <div
            className="absolute left-0 top-full z-40 mt-1 w-full min-w-[220px] rounded-[4px] border-[1.5px] border-border-strong bg-popover text-popover-foreground"
            role="presentation"
          >
            {searchable && (
              <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5">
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
                  }}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
              </div>
            )}
            <div
              id={listboxId}
              role="listbox"
              onKeyDown={handleKeyDown}
              className="m-0 max-h-60 overflow-y-auto p-1"
            >
              {filtered.length === 0 ? (
                <div className="px-2.5 py-2 text-xs text-muted-foreground">{emptyLabel}</div>
              ) : (
                filtered.map((opt, idx) => {
                  const isSelected = opt.value === value;
                  const isActive = idx === activeIndex;
                  return (
                    <button
                      key={String(opt.value)}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={opt.disabled}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => selectOption(opt)}
                      className={[
                        "flex w-full items-center justify-between gap-2 rounded-[2px] px-2 py-1.5 text-left text-xs",
                        isActive ? "bg-accent text-accent-foreground" : "text-popover-foreground",
                        opt.disabled ? "opacity-45 cursor-not-allowed" : "",
                      ].join(" ")}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span className="flex items-center gap-1.5 truncate font-semibold">
                          {opt.iconLeft}
                          <span className="truncate">{opt.label}</span>
                        </span>
                        {opt.description && (
                          <span className="truncate text-[11px] opacity-75">{opt.description}</span>
                        )}
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        {opt.iconRight}
                        {isSelected && <Check className="size-3.5" />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="m-0 text-[11px] font-medium text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
