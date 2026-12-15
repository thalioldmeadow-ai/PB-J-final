import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { App } from '@capacitor/app';
import { PROMPTS } from '../constants';
import { storage } from '../lib/storage';
import { saveRoutineStep } from '../lib/routineProgressStore';
import type { RoutineDayProgress } from '../lib/routineProgress';
import type { Routine, Task } from '../types';
import { buildWidgetSnapshot, parseWidgetActions } from './data';
import { widgetLinkToRoute } from './links';

/**
 * The native side lives in ios/App/App/WidgetBridgePlugin.swift. It stores the
 * snapshot and the queue of widget taps in the App Group the widgets share.
 */
interface WidgetBridgePlugin {
  setSnapshot(options: { json: string }): Promise<void>;
  clearSnapshot(): Promise<void>;
  takePendingActions(): Promise<{ json: string }>;
}

const WidgetBridge = registerPlugin<WidgetBridgePlugin>('WidgetBridge');

/** Collections the widgets draw from; a write to any of them refreshes them. */
const WATCHED_KEYS = new Set<string>([
  storage.key.TASKS,
  storage.key.ROUTINES,
  storage.key.ROUTINE_PROGRESS,
]);

let started = false;
let publishTimer: number | undefined;
let applying = false;

const publishNow = async (): Promise<void> => {
  const account = storage.currentAccount;
  if (!account) return;
  const [tasks, routines, routineProgress] = await Promise.all([
    storage.getAll<Task>(storage.key.TASKS),
    storage.getAll<Routine>(storage.key.ROUTINES),
    storage.getAll<RoutineDayProgress>(storage.key.ROUTINE_PROGRESS),
  ]);
  const snapshot = buildWidgetSnapshot({ account, tasks, routines, routineProgress, prompts: PROMPTS });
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
      } else {
        await saveRoutineStep(action.routineId, action.day, action.stepId, action.completed);
      }
    }
    await publishNow();
  } catch (error) {
    console.error('Could not apply Home Screen widget changes:', error);
  } finally {
    applying = false;
  }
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
  window.addEventListener('serene-vault-locked', () => {
    window.clearTimeout(publishTimer);
    WidgetBridge.clearSnapshot().catch(() => undefined);
  });
  window.addEventListener('storage-update', (event) => {
    const key = (event as CustomEvent<{ key?: string }>).detail?.key;
    if (key && WATCHED_KEYS.has(key) && !applying) schedulePublish();
  });

  if (storage.isUnlocked) void applyPendingThenPublish();
};
