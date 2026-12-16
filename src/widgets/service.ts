import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { App } from '@capacitor/app';
import { CHALLENGES, PROMPTS } from '../constants';
import { BUILT_IN_MOODS } from '../lib/moodOptions';
import { storage } from '../lib/storage';
import { saveRoutineStep } from '../lib/routineProgressStore';
import type { RoutineDayProgress } from '../lib/routineProgress';
import type { BudgetSettings, Challenge, CycleEntry, Meal, MoodEntry, Routine, Task, Transaction, UserSettings } from '../types';
import { buildWidgetSnapshot, parseWidgetActions, QUICK_MOODS } from './data';
import { applyChallengeAction, applyCycleAction, applyMoodAction } from './apply';
import { widgetLinkToRoute } from './links';
import { widgetPalette } from './theme';

/**
 * The native side lives in ios/App/App/WidgetBridgePlugin.swift. It stores the
 * snapshot and the queue of widget taps in the App Group the widgets share.
 */
interface WidgetBridgePlugin {
  setSnapshot(options: { json: string }): Promise<void>;
  clearSnapshot(): Promise<void>;
  setTheme(options: { json: string }): Promise<void>;
  takePendingActions(): Promise<{ json: string }>;
}

const WidgetBridge = registerPlugin<WidgetBridgePlugin>('WidgetBridge');

/** Collections the widgets draw from; a write to any of them refreshes them. */
const WATCHED_KEYS = new Set<string>([
  storage.key.TASKS,
  storage.key.ROUTINES,
  storage.key.ROUTINE_PROGRESS,
  storage.key.MOOD_ENTRIES,
  storage.key.ACTIVE_CHALLENGES,
  storage.key.MEALS,
  storage.key.TRANSACTIONS,
  storage.key.BUDGET,
  storage.key.CYCLE_ENTRIES,
]);

/** App settings live unencrypted in localStorage (see ThemeProvider). */
const readSettings = (): Partial<UserSettings> => {
  try {
    return JSON.parse(localStorage.getItem('serene-structure-settings') || '{}') as Partial<UserSettings>;
  } catch {
    return {};
  }
};

/** The uid the app stamps on records (the server id when signed in); falls back to the local account id. */
const ownerUid = (records: { uid?: string }[], account: string): string =>
  records.find((record) => typeof record.uid === 'string' && record.uid)?.uid || account;

const moodLabels: Record<string, string> = Object.fromEntries(BUILT_IN_MOODS.map((m) => [m.id, m.label]));

let started = false;
let publishTimer: number | undefined;
let applying = false;

const publishNow = async (): Promise<void> => {
  const account = storage.currentAccount;
  if (!account) return;
  const settings = readSettings();
  // Budget and cycle widgets are opt-in, and the cycle one also follows the
  // app's own cycle-tracking switch. When off, their data never leaves the vault.
  const optIn = {
    budget: settings.widgetBudget === true,
    cycle: settings.widgetCycle === true && settings.showCycleTracking !== false,
  };
  const [tasks, routines, routineProgress, moods, challenges, meals] = await Promise.all([
    storage.getAll<Task>(storage.key.TASKS),
    storage.getAll<Routine>(storage.key.ROUTINES),
    storage.getAll<RoutineDayProgress>(storage.key.ROUTINE_PROGRESS),
    storage.getAll<MoodEntry>(storage.key.MOOD_ENTRIES),
    storage.getAll<Challenge>(storage.key.ACTIVE_CHALLENGES),
    storage.getAll<Meal>(storage.key.MEALS),
  ]);
  const transactions = optIn.budget ? await storage.getAll<Transaction>(storage.key.TRANSACTIONS) : [];
  const budgetRecords = optIn.budget ? await storage.getAll<BudgetSettings>(storage.key.BUDGET) : [];
  const cycleEntries = optIn.cycle ? await storage.getAll<CycleEntry>(storage.key.CYCLE_ENTRIES) : [];
  const snapshot = buildWidgetSnapshot({
    account,
    tasks,
    routines,
    routineProgress,
    prompts: PROMPTS,
    moods,
    moodChoices: QUICK_MOODS,
    challenges,
    challengeCatalog: CHALLENGES,
    meals,
    transactions,
    monthlyBudget: budgetRecords[0]?.totalBudget ?? 0,
    cycleEntries,
    optIn,
  });
  await WidgetBridge.setSnapshot({ json: JSON.stringify(snapshot) });
};

const schedulePublish = (delayMs = 400) => {
  window.clearTimeout(publishTimer);
  publishTimer = window.setTimeout(() => {
    publishNow().catch((error) => console.error('Could not refresh the Home Screen widgets:', error));
  }, delayMs);
};

/** Apply taps made on the widgets since the app was last open, then refresh them. */
const applyPendingThenPublish = async (): Promise<void> => {
  const account = storage.currentAccount;
  if (!account || applying) return;
  applying = true;
  try {
    const { json } = await WidgetBridge.takePendingActions();
    let raw: unknown = [];
    try {
      raw = JSON.parse(json || '[]');
    } catch {
      raw = [];
    }
    for (const action of parseWidgetActions(raw, account)) {
      if (action.kind === 'task.setCompleted') {
        const task = await storage.getById<Task>(storage.key.TASKS, action.taskId);
        if (task && Boolean(task.completed) !== action.completed) {
          await storage.update(storage.key.TASKS, action.taskId, { completed: action.completed });
        }
      } else if (action.kind === 'routine.setStep') {
        await saveRoutineStep(action.routineId, action.day, action.stepId, action.completed);
      } else if (action.kind === 'mood.set') {
        const entries = await storage.getAll<MoodEntry>(storage.key.MOOD_ENTRIES);
        const next = applyMoodAction(entries, action, moodLabels, ownerUid(entries, account));
        if (next !== entries) await storage.replaceAll(storage.key.MOOD_ENTRIES, next);
      } else if (action.kind === 'challenge.setDay') {
        const record = await storage.getById<Challenge>(storage.key.ACTIVE_CHALLENGES, action.challengeId);
        if (record) await storage.update(storage.key.ACTIVE_CHALLENGES, record.id, applyChallengeAction(record, action));
      } else if (action.kind === 'cycle.setPeriod') {
        const entries = await storage.getAll<CycleEntry>(storage.key.CYCLE_ENTRIES);
        const next = applyCycleAction(entries, action, ownerUid(entries, account));
        if (next !== entries) await storage.replaceAll(storage.key.CYCLE_ENTRIES, next);
      }
    }
    await publishNow();
  } catch (error) {
    console.error('Could not apply Home Screen widget changes:', error);
  } finally {
    applying = false;
  }
};

/**
 * Send the app's colour theme to the widgets. Kept apart from the snapshot so
 * the widgets keep the theme after signing out. Only sent when it changes.
 */
let lastThemeJson = '';
const publishTheme = () => {
  const json = JSON.stringify(widgetPalette(readSettings().theme));
  if (json === lastThemeJson) return;
  lastThemeJson = json;
  WidgetBridge.setTheme({ json }).catch((error) => {
    lastThemeJson = '';
    console.error('Could not send the theme to the Home Screen widgets:', error);
  });
};

const openLink = (link: string) => {
  const route = widgetLinkToRoute(link);
  if (route) window.location.hash = `#${route}`;
};

/**
 * Keep the iOS Home Screen widgets in step with the app. Does nothing in a
 * browser: widgets only exist in the native iOS app.
 */
export const startWidgetSync = (): void => {
  if (started || Capacitor.getPlatform() !== 'ios') return;
  started = true;

  const handles: Promise<PluginListenerHandle>[] = [];
  handles.push(App.addListener('appUrlOpen', ({ url }) => openLink(url)));
  handles.push(
    App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) void applyPendingThenPublish();
    }),
  );
  void App.getLaunchUrl().then((launch) => {
    if (launch?.url) openLink(launch.url);
  });

  window.addEventListener('serene-vault-unlocked', () => void applyPendingThenPublish());
  // Only signing out (or deleting the account) clears the widgets. A lapsed
  // server session locks the app but leaves the widgets working.
  window.addEventListener('serene-signed-out', () => {
    window.clearTimeout(publishTimer);
    WidgetBridge.clearSnapshot().catch(() => undefined);
  });
  window.addEventListener('serene-settings-changed', () => {
    publishTheme();
    if (storage.isUnlocked) schedulePublish();
  });
  window.addEventListener('storage-update', (event) => {
    const key = (event as CustomEvent<{ key?: string }>).detail?.key;
    if (key && WATCHED_KEYS.has(key) && !applying) schedulePublish();
  });

  publishTheme();
  if (storage.isUnlocked) void applyPendingThenPublish();
};
