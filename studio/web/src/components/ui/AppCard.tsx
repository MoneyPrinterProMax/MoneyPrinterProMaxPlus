import type { ReactNode } from "react";

type AppCardVariant = "default" | "elevated" | "accent" | "muted";

interface AppCardProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  variant?: AppCardVariant;
  noPadding?: boolean;
  as?: "div" | "article" | "section";
  className?: string;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<AppCardVariant, string> = {
  default: "bg-card text-card-foreground border-[1.5px] border-border-strong",
  elevated: "bg-card text-card-foreground border-2 border-border-strong",
  accent: "bg-card text-card-foreground border-2 border-sign-yellow",
  muted: "bg-muted text-card-foreground border border-border",
};

export function AppCard({
  title,
  subtitle,
  actions,
  footer,
  variant = "default",
  noPadding = false,
  as: Tag = "section",
  className = "",
  children,
}: AppCardProps) {
  const hasHeader = Boolean(title || subtitle || actions);
  return (
    <Tag
      className={["rounded-[4px] flex flex-col min-w-0", VARIANT_CLASSES[variant], className]
        .filter(Boolean)
        .join(" ")}
    >
      {hasHeader && (
        <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="min-w-0">
            {title && (
              <h2 className="m-0 truncate text-[13px] font-extrabold tracking-tight text-foreground">
                {title}
              </h2>
            )}
            {subtitle && (
              <p className="m-0 truncate text-[11px] text-muted-foreground">{subtitle}</p>
            )}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className={noPadding ? "min-w-0 flex-1" : "min-w-0 flex-1 p-3"}>{children}</div>
      {footer && (
        <footer className="border-t border-border bg-muted px-3 py-2 text-xs">{footer}</footer>
      )}
    </Tag>
  );
}
