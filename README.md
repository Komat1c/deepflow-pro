# DeepFlow Pro v11.2 — Desktop + Android

Orderflow footprint chart, Smart Money Concepts, multi-market scanner with backtesting, risk tools and
Bybit V5 trading in an Electron + TypeScript desktop app.

**Android app:** see [ANDROID.md](ANDROID.md). GitHub builds the APK for you, with no Android tools needed.

## Algo bot (v11.3)

A 24/7 trading bot for **Termux** (or any Node 22+) that runs your strategies — scanner A/A+ setups, presets, your own rules, or classic EMA/Donchian/RSI — with hard risk limits and a **paper → demo → live** ladder you promote by hand. Control it from the app's **Bot** tab or Telegram. Setup: see **[BOT.md](BOT.md)**. Build it yourself with `npm run bot:build` → `bot/dist/deepflow-bot.mjs`.

## Quick start (Windows)

Requires **Node.js 20+** (https://nodejs.org). In a terminal in this folder:

```
npm install          # first time only (and after updating the project)
npm run dev          # run with hot reload
npm run dist:win     # build the installer → release\DeepFlow Pro Setup 11.0.0.exe
npm test             # 54 unit tests
```

If `npm run dist:win` fails with "Cannot create symbolic link", turn on Windows **Developer Mode**
(Settings → System → For developers) or run the terminal as administrator, then try again.
The installer is unsigned, so on first run choose **More info → Run anyway**.

## What's new in v11

| Area | Feature | Where |
|---|---|---|
| Data | **Gap fill**: after sleep, lock screen or a dropped connection, missing candles are fetched and merged automatically | automatic |
| Data | **Real footprint history**: live trades are saved as 1-minute footprints (14 days). Reopened charts show *real* delta on every fully recorded bar | ⚙ → Data recording; header shows "N/M bars real orderflow" |
| Data | **Liquidity heatmap**: resting order-book size recorded every second, drawn behind price (blue → orange → yellow = bigger) | Indicators → Liquidity heatmap |
| Trading | **Drag-to-place tickets**: ▲/▼ tools (or L/K). Click entry, drag to the stop; target follows your R:R. Drag any line to adjust, then Limit or Market | left toolbar, right-click menu |
| Trading | **Partial TP + break-even**: close X% at N R, then the stop moves to entry | DOM tab → TP1 / BE |
| Trading | **Trailing stop**: trail N R behind the best price, starting after +N R | DOM tab → Trail |
| Trading | **Structure stops**: stop goes just past the nearest order block / FVG / swing level | Stop mode → "struct" |
| Trading | **Hedge mode**: hold a long and a short on the same symbol | 🔌 connection → Position mode |
| Scanner | **Higher-timeframe filter**: 15m/1H/4H trend agreement (+10 points aligned, −10 against, optional filter) | Scan tab → HTF filter |
| Scanner | **Funding & open interest**: extreme funding and OI change signals; funding, countdown and OI in the chart header; OI line in the CVD pane | automatic on Bybit feeds |
| Scanner | **Backtester**: tests every preset on up to 1,000 bars per symbol with the same scoring code as the scanner | Scan tab → 📊 Backtest |
| Alerts | **Windows notifications + Telegram** for scanner hits, price alerts and fills/closes | ⚙ → Notifications |
| App | **Multi-chart layouts** (1 / 2 / 4): extra charts have their own symbol and timeframe; double-click or "⇱ Main" swaps one into the main chart | topbar ▢ ◫ ⊞ |
| App | **Resizable panels**: drag the edge of the right panel or the line above the CVD pane | |
| App | **Custom hotkeys** | ⚙ → Hotkeys |
| App | **App icon, tray icon, single instance** | |
| App | **Log files**: daily logs kept 14 days, including every live order request and error | ⚙ → App → Open log folder |
| App | **Auto-updates** from GitHub Releases | see below |

How trade management works on each account:
- **Paper / replay:** simulated tick by tick.
- **Live:** runs on Bybit itself. TP1 is a reduce-only limit order. The break-even move is sent with `/v5/position/trading-stop` when TP1 fills. The trailing stop is Bybit's native `trailingStop` with an `activePrice`. All of it keeps working if the app is closed, except the break-even move, which happens the next time the app sees the position.

## Telegram alerts

1. In Telegram, message **@BotFather** → `/newbot` → copy the token.
2. Send your new bot any message, then message **@userinfobot** to get your chat ID.
3. DeepFlow → ⚙ → Notifications → paste token + chat ID → **Save** → **Send test**, then tick *Also send notifications to Telegram*.

The token is encrypted with your OS keychain and can only send messages to that one chat. Messages are capped at 20 per minute.

## Auto-updates (optional)

1. Create a GitHub repository (it can be private) and push this project to it.
2. In `package.json` → `build.publish`, change `YOUR_GITHUB_USERNAME` (and `repo` if different).
3. Create a GitHub personal access token with `repo` scope and set it in the terminal:
   `set GH_TOKEN=your_token` (cmd) or `$env:GH_TOKEN="your_token"` (PowerShell).
4. Bump `version` in `package.json` (e.g. 11.0.1) and run `npm run release:win`. This uploads a GitHub release.
5. Installed copies check for updates on start and every 6 hours, download in the background, and show
   "Restart & install update" in ⚙ → App.

## Going live safely

1. Paper trade in SIM, then use **Bybit demo** with an API key that has **Contract trade** permission only. **Never enable withdrawals.**
2. 🔌 → Market data *Bybit — demo* → paste key + secret → **Save keys** → Execution *Live on Bybit* → **Apply**.
3. Make sure the position mode in DeepFlow matches your Bybit account (one-way or hedge).
4. Place a small order and check on Bybit's own order screen that SL, TP, TP1 and the trailing stop appear there.
5. Only then switch the key and feed to mainnet.

Built-in protections:
- SL/TP sit on the exchange.
- Positions are mirrored from Bybit, not tracked locally.
- The API secret stays in the main process, behind an endpoint whitelist (no withdrawals or transfers possible).
- Order sizes are rounded to the exchange's qty step and capped by a max leverage.
- Every live order asks for confirmation unless you arm one-click trading (15 minutes).
- The app always starts in Paper mode.

## Project layout

```
electron/   main.ts (window, app:// protocol, IPC, tray, power events) · bybit.ts (signed REST + private WS)
            telegram.ts · logger.ts · updater.ts · preload.ts (the only bridge the page gets)
src/core    types, rounding/formatting helpers, bridge typings
src/data    Bybit REST/WS, bar building, IndexedDB (candle cache + recorded footprints)
src/engine  indicators, SMC, scanner scoring + worker, backtester, footprint recorder, heatmap, stops, order book, AR(3)
src/trading sizer + guardrail, journal, paper broker, live broker
src/chart   viewport, main renderer, mini charts, drawings, mouse interaction
src/ui      panels, scanner list, ticket/backtest/layout, settings & key bindings
src/app     App controller, saved workspace
src/mobile  Android bridge (native HTTP, in-app signing with the same whitelist, encrypted vault)
android/    Capacitor Android project (icons, signing config)
.github/    GitHub Actions workflow that builds the APK
tests/      vitest (54 tests)
assets/ build/  icons
```

## Limitations

- Live trading covers Bybit USDT perpetuals only, not spot.
- Footprints are recorded only for the symbol on the main chart. Bars from before you started recording stay "estimated".
- The heatmap only covers the time the app has been open.
- Backtest results don't include fees or slippage, and SIM-mode results are random by design.
