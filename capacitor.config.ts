import type { CapacitorConfig } from '@capacitor/cli';

/**
 * The iOS app is a native shell around the PB&J web app, so its Home Screen
 * widgets can exist (Apple widgets must live inside a native app).
 *
 * The shell loads the app from the PB&J server rather than from bundled files,
 * because sign-in and the API use same-origin, HttpOnly cookies. Set
 * CAP_SERVER_URL to the server the phone should use before `npx cap sync ios`:
 *   - Simulator on the same Mac: http://localhost:<PORT>. The default follows
 *     PORT the same way the server does (3000 unless PORT is set), so run
 *     `PORT=3100 npm run ios:sync` when your .env sets PORT=3100.
 *   - A real iPhone in development: http://<your Mac's LAN IP>:<PORT>
 *   - Release builds: the production https:// origin (APP_ORIGIN)
 *
 * Bundle ID and App Group: change APP_ID here and in Xcode together. The App
 * Group used by the widgets is `group.<APP_ID>`; see ios/README.md.
 */
const APP_ID = 'com.planbelievejournal.app';
const serverUrl = process.env.CAP_SERVER_URL || `http://localhost:${Number(process.env.PORT) || 3000}`;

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
