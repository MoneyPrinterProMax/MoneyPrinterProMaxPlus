import type { ReactNode } from "react";

type AppCardVariant = "default" | "muted";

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
  default: "bg-card text-card-foreground border border-border",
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
      className={["rounded-card flex flex-col min-w-0", VARIANT_CLASSES[variant], className]
        .filter(Boolean)
        .join(" ")}
    >
      {hasHeader && (
        <header className="flex items-center justify-between gap-2.5 border-b border-border px-[var(--sp-card)] py-2">
          <div className="min-w-0">
            {title && (
              <h2 className="m-0 truncate text-section font-semibold tracking-[-0.01em] text-foreground">
                {title}
              </h2>
            )}
            {subtitle && (
              <p className="m-0 mt-0.5 truncate text-label text-muted-foreground">{subtitle}</p>
            )}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className={noPadding ? "min-w-0 flex-1" : "min-w-0 flex-1 p-[var(--sp-card)]"}>
        {children}
      </div>
      {footer && (
        <footer className="border-t border-border bg-muted px-[var(--sp-card)] py-2 text-label">
          {footer}
        </footer>
      )}
    </Tag>
  );
}
