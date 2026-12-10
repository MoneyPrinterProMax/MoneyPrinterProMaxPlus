import type { ReactNode } from "react";

export type AppBadgeVariant =
  | "default"
  | "soft"
  | "outline"
  | "success"
  | "warning"
  | "danger"
  | "neutral";

interface AppBadgeProps {
  variant?: AppBadgeVariant;
  size?: "sm" | "md" | "lg";
  iconLeft?: ReactNode;
  label?: ReactNode;
  children?: ReactNode;
  className?: string;
}

const VARIANT_CLASSES: Record<AppBadgeVariant, string> = {
  default: "bg-accent-soft text-accent-fg",
  soft: "bg-secondary text-muted-foreground",
  outline: "bg-transparent text-foreground border border-border-strong",
  success: "bg-success-soft text-success-fg",
  warning: "bg-warning-soft text-warning-fg",
  danger: "bg-destructive-soft text-destructive-fg",
  neutral: "bg-secondary text-muted-foreground",
};

const SIZE_CLASSES: Record<"sm" | "md" | "lg", string> = {
  sm: "px-1.5 py-0.5 text-[11px]",
  md: "px-2 py-0.5 text-xs",
  lg: "px-2.5 py-0.5 text-xs",
};

export function AppBadge({
  variant = "soft",
  size = "md",
  iconLeft,
  label,
  children,
  className = "",
}: AppBadgeProps) {
  return (
    <span
      className={[
        "tabular-nums inline-flex items-center gap-1 rounded-[5px] font-medium leading-none whitespace-nowrap",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {iconLeft}
      {children ?? label}
    </span>
  );
}
