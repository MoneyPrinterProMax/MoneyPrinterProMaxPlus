interface AppLogoProps {
  src?: string;
  appName?: string;
  showText?: boolean;
  size?: "sm" | "md" | "lg";
  onClick?: () => void;
}

const IMG_SIZE: Record<"sm" | "md" | "lg", string> = {
  sm: "size-6",
  md: "size-7",
  lg: "size-9",
};

export function AppLogo({
  src = "/logo.png",
  appName = "MPPMP",
  showText = true,
  size = "md",
  onClick,
}: AppLogoProps) {
  const inner = (
    <span className="inline-flex shrink-0 items-center gap-2 select-none">
      <img
        src={src}
        alt={appName}
        className={`${IMG_SIZE[size]} shrink-0 rounded-[8px] border border-border object-cover`}
      />
      {showText && (
        <span className="hidden truncate text-[14px] font-semibold tracking-[-0.01em] text-foreground sm:inline">
          {appName}
        </span>
      )}
    </span>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={appName}
        className="inline-flex shrink-0 items-center border-0 bg-transparent p-0"
      >
        {inner}
      </button>
    );
  }

  return inner;
}
