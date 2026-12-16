# PB&J for iOS, with Home Screen widgets

The iOS app is a [Capacitor](https://capacitorjs.com) shell around the PB&J web app. It exists so the
app can have Home Screen and Lock Screen widgets, which Apple only allows inside a native app.

## What is in here

| Part | Where | What it does |
| --- | --- | --- |
| App shell | `App/` | Loads PB&J from the server set in `capacitor.config.ts` (`CAP_SERVER_URL`). |
| Widget bridge | `App/WidgetBridgePlugin.swift` | Lets the web app write the widgets' data and collect widget taps. |
| Widgets | `PBJWidgets/` | Today, Quick capture, Routine and Journal prompt, plus a Control Center capture button (iOS 18+). |
| Web side | `src/widgets/` | Builds the widget data, applies widget taps, opens widget links. Tests: `npm run widgets:test`. |

## How the widgets get data without seeing the vault

PB&J's data is encrypted on the phone. A widget runs outside the app and cannot unlock it, so:

1. While the app is unlocked, it writes a small plain copy of what the widgets draw (the next two
   weeks of tasks and meals, routines, mood and challenge state, the built-in journal prompts, and
   budget and cycle only if switched on) into the App Group `group.com.planbelievejournal.app`.
   Journal entries are never included. PB&J's data only changes when the app runs, so the widgets
   stay correct for two weeks without the app being opened.
2. Only signing out clears that copy (the widgets then say to open PB&J). If the server session lapses, the app asks for the password again but the widgets keep working.
3. Ticking or unticking on a widget shows straight away on the widget and is queued. The next time
   the app is open and unlocked, it saves the queued ticks into the encrypted vault.
4. Task titles are marked privacy-sensitive, so iOS hides them on the Lock Screen while locked.
5. The widgets use the colours of the theme picked in Settings, dark included. The app sends the
   theme's colours (`src/widgets/theme.ts`, copied from `src/index.css`) to the App Group as
   `widget.theme` each time it starts and whenever the theme changes. The theme stays after signing
   out. A test checks the colours still match the stylesheet.

## Running it on a Mac

You need Xcode 16 or later (Xcode 26 recommended), Node 24 or later, and an Apple ID.

```bash
cd ~/dev/PB-J-final
npm install
npm run dev                      # the PB&J server: http://localhost:3000, or the PORT in your .env
```

In a second Terminal window:

```bash
cd ~/dev/PB-J-final
CAP_SERVER_URL=http://localhost:3000 npm run ios:sync   # use the same port as npm run dev
npm run ios:open                 # opens Xcode
```

In Xcode:

1. Click **App** in the left sidebar, then the **App** target, then **Signing & Capabilities**. Pick your
   Team. Do the same for the **PBJWidgets** target.
2. Both targets already ask for the App Group `group.com.planbelievejournal.app`. If Xcode shows it in
   red, click the refresh button next to it so Xcode registers it for your team.
3. Choose an iPhone simulator (iOS 17 or later) at the top and press Run.
4. Sign in to PB&J in the simulator, add a couple of tasks and a routine, then go to the Home Screen
   (Cmd+Shift+H), long-press the background, tap **Edit › Add Widget**, and search for PB&J.

For a real iPhone, use your Mac's network address instead of localhost, for example
`CAP_SERVER_URL=http://192.168.1.20:3000 npm run ios:sync`, and keep the phone on the same Wi-Fi.
Release builds must use the production `https://` address.

## Changing the bundle ID

The bundle ID `com.planbelievejournal.app` is a placeholder. To use your real one, change it in
three places together:

- `capacitor.config.ts` (`APP_ID`)
- Xcode › App target › General › Bundle Identifier (the widgets use `<bundle id>.widgets`)
- Xcode › project **App** › Build Settings › `PBJ_APP_GROUP` (`group.<bundle id>`)

## What to check by hand

- Tick a task on the Today widget: the tick shows at once. Open the app: the task is done there too.
- Untick it on the widget, open the app: it is not done.
- Tick every step of a routine on the widget: the streak goes up by one. Untick one: it goes back.
- Tap the journal widget: the Journal opens on that prompt with the cursor in its answer box.
- Tap Quick capture: the capture box opens ready to type.
- Sign out: every widget says to open PB&J.
- Change the theme in Settings (try Dark): every widget switches to the same colours.
