---
name: MoneyPrinterProMaxPlus Quiet Graphite Studio
description: Dark-first modern Vietnamese video studio built on quiet graphite surfaces and crisp cobalt blue actions
colors:
  light:
    background: "#f6f7f9"
    foreground: "#101828"
    sidebar: "#ffffff"
    card: "#ffffff"
    card-foreground: "#101828"
    popover: "#ffffff"
    popover-foreground: "#101828"
    stage: "#eef0f4"
    input-bg: "#ffffff"
    input: "#d0d5dd"
    input-hover: "#98a2b3"
    primary: "#2563eb"
    primary-hover: "#1d4ed8"
    primary-foreground: "#ffffff"
    accent-soft: "#eff6ff"
    accent-fg: "#1d4ed8"
    secondary: "#eef0f4"
    secondary-hover: "#e4e7ec"
    secondary-foreground: "#1d2939"
    muted: "#f2f4f7"
    muted-foreground: "#475467"
    border: "#e4e7ec"
    border-strong: "#cbd5e1"
    ring: "#2563eb"
    success: "#16a34a"
    warning: "#d97706"
    destructive: "#dc2626"
  dark:
    background: "#0e1013"
    foreground: "#f1f3f5"
    sidebar: "#13161b"
    card: "#171a20"
    card-foreground: "#f1f3f5"
    popover: "#1d2129"
    popover-foreground: "#f1f3f5"
    stage: "#101318"
    input-bg: "#11141a"
    input: "#2a303c"
    input-hover: "#3b4454"
    primary: "#2563eb"
    primary-hover: "#3b82f6"
    primary-foreground: "#ffffff"
    accent-soft: rgba(59, 130, 246, 0.14)
    accent-fg: "#93c5fd"
    secondary: "#222630"
    secondary-hover: "#2b313e"
    secondary-foreground: "#e5e7eb"
    muted: "#1b1f27"
    muted-foreground: "#949ca8"
    border: "#242933"
    border-strong: "#353d4b"
    ring: "#60a5fa"
    success: "#22c55e"
    warning: "#f59e0b"
    destructive: "#dc2626"
theme:
  default: dark
  storage: localStorage["mppm-theme"]
  metaThemeColorDark: "#0e1013"
  metaThemeColorLight: "#f6f7f9"
typography:
  sans: "'Noto Sans Variable', 'Noto Sans', ui-sans-serif, system-ui, -apple-system, sans-serif"
  numeric: tabular-nums
rounded:
  control: 8px
  popover: 10px
  card: 12px
  dialog: 14px
  pill: 9999px
---

# Quiet Graphite Studio Design Spec (MPPMP)

- **Language:** Strictly 100% Vietnamese (`studio/web/src/shared/i18n.ts`), keeping headings <= 6 words and control labels <= 4 words.
- **Default Theme:** `dark` (`#0e1013` canvas, `#13161b` topbar/chrome, `#171a20` cards, `#101318` preview stage), toggleable live to Light (`#f6f7f9` / `#ffffff`) inside `Cài đặt` with zero FOUC via `studio/web/index.html`.
- **Single Primary Accent:** Cobalt blue (`#2563eb` fill with `#ffffff` text) reserved for primary submission CTAs and active progress; tinted `--accent-soft` + `--accent-fg` for active navigation items and subtle tags.
- **Shell & Layout:** Unified `44px` custom topbar (`[Logo] MPPMP | Tạo  Dựng phim  Nguyên liệu  Lịch sử  Cài đặt` + compact MCP status pill & popover on the right + frameless Tauri drag region and window controls) above a full-width fluid workspace (`w-full`, no artificial width cap). `Tạo` adapts from 1 to 2 columns with a responsive `360px-440px` render rail; `Dựng phim` runs edge-to-edge (`p-0`, viewport-locked on desktop) as a docked NLE workstation or 2-pane `Google Flow` board; `Cài đặt` renders a sticky `220px` left rail + fluid form column.
- **Single Elevation Rule:** Cards use crisp `1px solid var(--border)` without shadows; only floating popovers, toasts, and `<dialog>` overlays use offset blur shadows.
