import type { CapacitorConfig } from '@capacitor/cli';

/**
 * The iOS app is a native shell around the PB&J web app, so its Home Screen
 * widgets can exist (Apple widgets must live inside a native app).
 *
 * The shell loads the app from the PB&J server rather than from bundled files,
 * because sign-in and the API use same-origin, HttpOnly cookies. Set
 * CAP_SERVER_URL to the server the phone should use before `npx cap sync ios`:
 *   - Simulator on the same Mac: http://localhost:3100 (the default here)
 *   - A real iPhone in development: http://<your Mac's LAN IP>:3100
 *   - Release builds: the production https:// origin (APP_ORIGIN)
 *
 * Bundle ID and App Group: change APP_ID here and in Xcode together. The App
 * Group used by the widgets is `group.<APP_ID>`; see ios/README.md.
 */
const APP_ID = 'com.planbelievejournal.app';
const serverUrl = process.env.CAP_SERVER_URL || 'http://localhost:3100';

const config: CapacitorConfig = {
  appId: APP_ID,
  appName: 'PB&J',
  webDir: 'dist',
  server: {
    url: serverUrl,
    cleartext: serverUrl.startsWith('http://'),
  },
  ios: {
    contentInset: 'never',
  },
};

export default config;
