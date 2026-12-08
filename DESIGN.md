---
name: MoneyPrinterProMaxPlus Broadcast Signage
description: Dark-first broadcast NLE console built on Pegacorn Schiphol Signage tokens (#f2c200 + #111315)
colors:
  light:
    sign-yellow: "#f2c200"
    sign-ink: "#111315"
    subband-bg: "#111315"
    subband-fg: "#f4f4f2"
    subband-muted: "#b8bcc2"
    subband-divider: "#2b3036"
    background: "#eaeae6"
    foreground: "#111315"
    card: "#ffffff"
    card-foreground: "#111315"
    popover: "#ffffff"
    popover-foreground: "#111315"
    primary: "#111315"
    primary-foreground: "#ffffff"
    secondary: "#e2e2dc"
    secondary-foreground: "#111315"
    muted: "#efefeb"
    muted-foreground: "#454a52"
    accent: "#f2c200"
    accent-foreground: "#111315"
    destructive: "#c92525"
    destructive-foreground: "#ffffff"
    success: "#186a3b"
    success-foreground: "#ffffff"
    warning: "#f2c200"
    warning-foreground: "#111315"
    border: "#c5c6bf"
    border-strong: "#111315"
    input: "#8f928b"
    ring: "#111315"
  dark:
    sign-yellow: "#f2c200"
    sign-ink: "#111315"
    subband-bg: "#0b0d0f"
    subband-fg: "#f3f4f6"
    subband-muted: "#9ca3af"
    subband-divider: "#262b33"
    background: "#121417"
    foreground: "#f3f4f6"
    card: "#1a1d22"
    card-foreground: "#f3f4f6"
    popover: "#1e2228"
    popover-foreground: "#f3f4f6"
    primary: "#f2c200"
    primary-foreground: "#111315"
    secondary: "#262b33"
    secondary-foreground: "#f3f4f6"
    muted: "#22262d"
    muted-foreground: "#a3aab5"
    accent: "#f2c200"
    accent-foreground: "#111315"
    destructive: "#dc2626"
    destructive-foreground: "#ffffff"
    success: "#1e7e48"
    success-foreground: "#ffffff"
    warning: "#f2c200"
    warning-foreground: "#111315"
    border: "#2f353f"
    border-strong: "#525b6a"
    input: "#3e4654"
    ring: "#f2c200"
theme:
  default: dark
  storage: localStorage["mppm-theme"]
  metaThemeColor: "#f2c200"
typography:
  sans: "'Noto Sans Variable', 'Noto Sans', ui-sans-serif, system-ui, -apple-system, sans-serif"
  numeric: tabular-nums
rounded:
  badge: 2px
  control: 3px
  panel: 4px
---

# Broadcast Signage Design Spec (MoneyPrinterProMaxPlus)

- **Default mode:** `dark` (`#121417` canvas, `#1a1d22` panels), switchable live to `light` (`#eaeae6` / `#ffffff`) via `<head>` inline script + `localStorage["mppm-theme"]` (zero FOUC).
- **Signal Yellow Invariant:** Tier-1 topbar and `meta[name="theme-color"]` stay `#f2c200` with `#111315` ink and `3px solid #111315` bottom rule in both modes. Tier-2 telemetry subband uses `--subband-bg` + `--subband-fg` with `--sign-yellow` tabular metrics.
- **Flat surface discipline:** No decorative `box-shadow` on cards/panels. Hierarchy comes from surface contrast and crisp `1.5px-2px` borders (`--border`, `--border-strong`).
- **Typography & Copy:** `Noto Sans Variable` with Vietnamese support, mandatory `font-variant-numeric: tabular-nums` on durations, file sizes, ports, percentages, and counters. Headings `<= 6` words, labels `<= 4` words, no decorative quotes or filler prose.
- **Motion:** `.signage-snap` (`140ms`) only on interactive state shifts, fully disabled under `prefers-reduced-motion: reduce`.
