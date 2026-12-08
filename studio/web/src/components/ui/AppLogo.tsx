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
  appName = "MoneyPrinterProMaxPlus",
  showText = true,
  size = "md",
  onClick,
}: AppLogoProps) {
  const inner = (
    <span className="inline-flex items-center gap-2 select-none">
      <img
        src={src}
        alt={appName}
        className={`${IMG_SIZE[size]} rounded-[3px] border border-sign-ink bg-sign-ink object-cover`}
      />
      {showText && (
        <span className="text-[15px] font-extrabold tracking-tight text-sign-ink">{appName}</span>
      )}
    </span>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={appName}
        className="inline-flex items-center bg-transparent p-0 border-0"
      >
        {inner}
      </button>
    );
  }

  return inner;
}
