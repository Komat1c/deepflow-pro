# DeepFlow Pro on Android

The phone app is the same DeepFlow (charts, scanner, backtest, paper + live Bybit trading, journal,
alerts) with a touch layout. GitHub builds the APK for you, so you don't install any Android tools.

## One-time setup (about 10 minutes)

1. **Create a GitHub account** at https://github.com (free).
2. **Install GitHub Desktop** from https://desktop.github.com and sign in.
3. In GitHub Desktop: **File → Add local repository…** → choose this `deepflow-pro` folder.
   It will say it's not a repository yet. Click **create a repository**, then **Create repository**.
4. Click **Publish repository**. **Keep "Keep this code private" ticked.** The repo contains the
   app's signing key.
5. Open the repo on github.com → **Actions** tab. A build called **Android APK** starts automatically
   (about 5–8 minutes). A green tick means the APK is ready.

## Getting the APK onto your phone

**Easiest: as a release.** In GitHub Desktop: **History** → right-click the latest commit →
**Create Tag…** → type `v11.2.0` → **Create Tag**, then click **Push origin**. When the build finishes,
open your repo's **Releases** page on your phone and tap **DeepFlow-Pro-11.2.0.apk**.

**Or from any build:** github.com → Actions → click the run → **Artifacts** → download the zip →
unzip it on the phone → tap the `.apk`.

The first time, Android asks you to allow installing from your browser or Files app. Allow it, then tap **Install**.
Play Protect may warn that the app is from an unknown developer. Tap **More details → Install anyway**.

## Updating

Change something (or unzip a new version over the folder), commit and push in GitHub Desktop, then
tag a new version (for example `v11.2.1`, and also bump `"version"` in `package.json`).
Install the new APK over the old one. Your settings, journal and keys are kept, because every APK is
signed with the same key (`android/app/deepflow.keystore`).

**Don't lose or change that keystore.** If it changes, Android refuses the update and you'd have to
uninstall, which deletes the app's data.

## Using it

- **Bottom tabs:** Chart · Trade (sizer, buttons, DOM) · Scan · Journal · More (tape, log, connection,
  settings, indicators, SMC, replay, drawing tools).
- **Chart:** drag to pan · pinch to zoom · **long-press** for limit orders, tickets, SL/TP moves and alerts ·
  drag the price scale on the right to stretch it · double-tap it to auto-fit.
- **▲ / ▼ buttons:** drag-to-place ticket. Tap the entry, drag to the stop, then Limit or Market.
- **Live trading:** More → Feed & execution, same as desktop. Keys are encrypted on the phone.

## Phone limitations

- **Android pauses apps in the background.** The scanner, price alerts and Telegram messages only run
  while DeepFlow is open. Your SL/TP, TP1 and trailing stops are on Bybit, so they keep working anyway.
- Single-chart layout only. Desktop log files become "copy log to clipboard" (More → Settings → App).
- Footprint recording and the heatmap only build while the app is open.

## Building on your own computer (optional)

Needs Node 24+, JDK 21 and Android Studio (for the SDK). Then: `npm install`, `npm run android:sync`,
open the `android` folder in Android Studio → Build → Build APK(s).
Building inside Termux isn't supported by Android's build tools. Use GitHub Actions instead.
