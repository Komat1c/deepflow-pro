# DeepFlow Algo Bot (Termux)

A headless trading bot that runs 24/7 in **Termux** on your Android phone (or on any PC with Node 22+).
It uses the same SMC engine, scanner scoring, brokers and risk sizing as the DeepFlow app, and you
control it from the app's **Bot** tab (or from Telegram).

## How it trades safely: paper → demo → live

| Stage | Money | How it moves up |
|---|---|---|
| **Paper** (always the start) | simulated on live Bybit prices | after **20 trades**, expectancy ≥ **+0.05R**, max drawdown ≤ **8R**, and demo keys added |
| **Demo** | Bybit demo-trading account | after **30 demo trades** with the same kind of checks, and live keys added |
| **Live** | real money | — |

The bot **never promotes itself**. When it qualifies it tells you, and **you** promote it by typing `CONFIRM`
(in the app, in Termux or in Telegram). You can always step it back down. All of these thresholds are in
`config.json → gates`.

Hard limits that apply in every stage (edit them in the Bot tab → Risk limits):
risk per trade (default 0.5%), max open positions (2), daily loss stop (−2R → stops for the day),
max trades per day (6), max leverage (5x), cooldown per symbol (60 min), "don't chase" (skip if price already ran 0.5R),
and optional trading sessions. **Kill switch** = close every bot position and pause.

Every bot order carries its stop-loss and take-profit on the exchange, so if your phone dies the stops still protect you.

## Strategies

All four kinds can run at the same time; each has its own timeframe, direction, stop (structure / ATR / %), target in R,
optional TP1 partial + break-even, and an optional trailing stop.

- **Scanner grade** — trades A (≥70) / A+ (≥85) scanner setups, optionally only with the higher-timeframe trend and a minimum number of confluence groups.
- **Presets** — the same, limited to SMC reversal / orderflow absorption / iFVG momentum / volatility squeeze.
- **My rules** — build your own: *IF sweep AND CHoCH AND relative volume ≥ 1.5 …* (signals, metrics like RSI/RVOL/score, and EMA trend filters).
- **Classic** — EMA crossover (with trend filter), Donchian breakout, RSI mean reversion.

Only `Scanner A/A+` is on by default. Signals are evaluated **once per closed candle**, a few seconds after the close — never on a forming candle.

---

## Setup on your phone

### 1. Install Termux
Install **Termux from F-Droid** (https://f-droid.org/packages/com.termux/) — the Play Store version is outdated.
Optional: also install **Termux:Boot** from F-Droid to start the bot after a reboot.

### 2. Install Node.js
```sh
pkg update && pkg upgrade
pkg install nodejs
node --version        # must be 22 or newer
termux-setup-storage  # allow access to your Downloads folder
```

### 3. Get the bot
On your phone open your repo's **Releases** page in the browser, and download **`deepflow-bot.mjs`** (it sits next to the APK).
Then in Termux:
```sh
mkdir -p ~/deepflow && cp ~/storage/downloads/deepflow-bot.mjs ~/deepflow/
cd ~/deepflow
node deepflow-bot.mjs init
```
`init` prints your **connection token**. (You can see it again any time with `node deepflow-bot.mjs token`.)

### 4. Start it
```sh
termux-wake-lock          # keeps Android from freezing Termux
node deepflow-bot.mjs run
```
Leave Termux open in the background. Also: Android Settings → Apps → Termux → Battery → **Unrestricted**
(otherwise Android will kill it after a while).

### 5. Connect the app
DeepFlow app → **More → 🤖 Algo bot** (desktop: the **Bot** tab on the right) →
address `http://127.0.0.1:8790` → paste the token → **Connect**.

Now you can turn strategies on/off, edit them, set your risk limits, watch positions/signals/logs, pause, and use the kill switch.

### 6. Telegram (optional but recommended)
```sh
node deepflow-bot.mjs telegram
```
Follow the prompts (token from @BotFather, your chat id from @userinfobot). You'll get a message when the bot starts, for every
open/close, and when it qualifies for the next stage. Commands (only accepted from your chat):
`/status` `/pause` `/resume` `/flatten` `/gate` `/promote demo CONFIRM` `/demote paper` `/help`

### 7. Moving to demo, then live
1. Bybit → switch to **Demo Trading** → API → create a key with **Contract: Orders + Positions only**. No withdraw, no transfer.
2. `node deepflow-bot.mjs keys demo` (the secret is typed hidden and stored only in `config.json`, readable only by you)
3. When the bot says it qualifies: app → Bot → **Promote** → type `CONFIRM`.

For live, do the same with a mainnet key (`keys live`). Strongly recommended: a **separate sub-account** holding only the money
the bot may use, an **IP-restricted** key, and no withdrawal permission ever.

### Start automatically after reboot (Termux:Boot)
```sh
mkdir -p ~/.termux/boot
cat > ~/.termux/boot/deepflow-bot.sh <<'EOS'
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
cd ~/deepflow && node deepflow-bot.mjs run >> bot-console.log 2>&1
EOS
chmod +x ~/.termux/boot/deepflow-bot.sh
```

## All commands
```
node deepflow-bot.mjs init                  create config + token
node deepflow-bot.mjs run                   start
node deepflow-bot.mjs status                mode, equity, gate progress
node deepflow-bot.mjs keys demo|live|clear  add/remove API keys
node deepflow-bot.mjs telegram [clear]      set up Telegram
node deepflow-bot.mjs promote demo CONFIRM  move up (only when eligible)
node deepflow-bot.mjs demote paper          move down
node deepflow-bot.mjs config                show settings (no secrets)
node deepflow-bot.mjs token                 show the app token
```
Data lives in `~/.deepflow-bot/` (`config.json`, `journal.json`, `state.json`, `bot.log`). Use `--dir <folder>` to run a second, separate bot.

## Updating
Download the new `deepflow-bot.mjs` from Releases, copy it over the old one, stop the bot (Ctrl+C) and start it again.
Your config, journal and gate progress are kept.

## Good to know
- **Paper fills** use the last price every ~5 seconds, so a quick wick through your stop may be missed (or caught late). Demo is the honest test — that's why it is a separate stage.
- The control API only listens on `127.0.0.1` (this phone). To control a bot running on a PC from another device you'd have to change `api.host` in `config.json` — only do that on a network you trust; the token is the only lock.
- Bybit only allows a limited number of requests per minute. Keep the universe at `majors`/`top30` with many strategies on, or use a custom list.
- **No strategy is guaranteed to make money.** The gates exist to stop a losing strategy from ever reaching real money — respect them.
