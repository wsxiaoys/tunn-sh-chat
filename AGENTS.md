# AGENTS.md — `tunn-sh-chat`

Guidelines for AI agents and contributors working on `tunn-sh-chat`.

## Scope & Architecture Boundaries

- **Chat-only Web UI**: `tunn-sh-chat` is a minimal, fast Chat-only interface for coding agents running in `tunn.sh`-managed multiplexers. Do not add terminal emulators, multi-pane tiling, file trees, theme pickers, LaTeX/Mermaid renderers, IndexedDB caches, or accounts/relays.
- **Zero multiplexer glue**: communicate with the host multiplexer exclusively through `tunn.sh`'s local Unix control socket (`$TUNN_STATE/daemon.sock`) over `/ext/app/v1/muxer/*` in `src/muxer-client.ts`.
- **Never hand-edit `vendor/ovis/`**: runtime agent/wire parsers live unmodified under `vendor/ovis/packages/{agents,wire}/` and are updated only via `bun run sync:ovis` (`scripts/sync-ovis.sh`).

## Visual Craft Standard

> **Simple is great; ugly is unacceptable.**

Every UI change must hold an Ovis-grade editorial minimalism bar in both Dark and Light modes:

- **Neutral palette**: calm charcoal (`#15171b`) / paper (`#fbfcfd`) canvases, neutral user bubbles (`#25282c` / `#e9ebec` — no saturated blue tints), monochrome primary actions, and restrained semantic accents.
- **Borderless by default**: inline `<code>`, fenced code blocks, expanded `WorkGroup` tool rows, and completed task notes must rely on typography, spacing, and soft surface contrast rather than stacked boxes or loud colored borders.
- **Zero badge clutter**: render metadata (header context, sidebar subtitles, composer model/effort/context) as calm inline typography separated by `·`, and sanitize opaque workspace UUIDs, `user@host:` shell titles, and duplicate agent labels via `web/src/pane-display.ts`.
- **Crisp SVG icons only**: use shared 14–16px inline SVG stroke icons from `web/src/Icons.tsx`; do not introduce raw ASCII/Unicode symbols (`▸`, `✓`, `✕`, `☀`, `☾`, `☰`).
- **Integrated composer & mobile `?embed=1` discipline**: keep model/context/plan metadata inside the composer card bottom row, respect `env(safe-area-inset-bottom)`, and ensure `>= 40px` touch targets on coarse pointers.

## Mandatory Verification & Visual QA

Before opening or updating any PR:

1. Run full static checks, tests, web build, and standalone binary compile:
   ```bash
   bun run typecheck
   bun test
   bun run build
   bun run compile
   ```
2. **Mandatory Playwright visual inspection for UI changes**: capture 2× DPR headless Chromium screenshots for all four required viewports and **directly visually inspect every image** before claiming done:
   - Desktop Dark (`1280×800`)
   - Desktop Light (`1280×800`)
   - Mobile Embed Dark (`390×844`, `/pane/:id?embed=1&theme=dark`)
   - Mobile Embed Light (`390×844`, `/pane/:id?embed=1&theme=light`)
   - **Mobile Input-Mode verification (`390×844` + simulated keyboard-open `390×460`, `hasTouch: true, isMobile: true`)**: tap the composer `<textarea>` and type text (including a long unbroken token and `/`), assert computed `fontSize >= 16` on editable inputs (`.composer-card textarea`, `.question-write-input`) to prevent iOS auto-zoom, assert `document.documentElement.scrollWidth <= window.innerWidth` and `document.body.scrollWidth <= window.innerWidth`, assert visible composer/button/popover/topbar bounding rects stay within `[0, window.innerWidth]`, and include a focused mobile input-mode screenshot in the PR Gist.
3. Never commit PNG binaries or scratch artifacts into the repository. Host before/after PR screenshots on a secret GitHub Gist and embed them in the PR description.
