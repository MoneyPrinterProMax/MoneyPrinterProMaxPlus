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
  default: "bg-accent text-accent-foreground border border-sign-ink/30",
  soft: "bg-secondary text-secondary-foreground border border-border",
  outline: "bg-transparent text-foreground border border-border-strong",
  success: "bg-success text-success-foreground border border-transparent",
  warning: "bg-warning text-warning-foreground border border-sign-ink/30",
  danger: "bg-destructive text-destructive-foreground border border-transparent",
  neutral: "bg-muted text-muted-foreground border border-border",
};

const SIZE_CLASSES: Record<"sm" | "md" | "lg", string> = {
  sm: "px-1.5 py-0.5 text-[10px]",
  md: "px-1.5 py-0.5 text-[11px]",
  lg: "px-2 py-1 text-xs",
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
        "tabular-nums inline-flex items-center gap-1 rounded-[2px] font-bold uppercase leading-tight whitespace-nowrap",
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
