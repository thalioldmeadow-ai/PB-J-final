import { addDays, format, isSameDay } from 'date-fns';
import type { Prompt, Routine, Task } from '../types';
import { activeStreak, completedStepIdsFor, routineDayKey, type RoutineDayProgress } from '../lib/routineProgress';

/**
 * The plain copy of data the iOS widgets are allowed to see.
 *
 * Widgets run outside the app and cannot unlock the encrypted vault, so the
 * app writes this small snapshot into the shared App Group while it is
 * unlocked, and clears it on sign-out. It holds only what the four widgets
 * draw: today's and tomorrow's tasks, routines with today's ticks, and the
 * built-in journal prompts. Journal entries never go in here.
 *
 * The Swift side reads the same shape: ios/App/PBJWidgets/Shared/WidgetModels.swift.
 * Bump WIDGET_SNAPSHOT_VERSION when a field changes meaning.
 */
export const WIDGET_SNAPSHOT_VERSION = 1;

export interface WidgetTask {
  id: string;
  title: string;
  /** Local calendar day, yyyy-MM-dd. */
  day: string;
  kind: 'todo' | 'timeblock';
  /** Minutes after local midnight, for tasks with a time. */
  startMinute?: number;
  /** Time as the app shows it, for example "09:00 AM". */
  timeLabel?: string;
  durationMinutes?: number;
  completed: boolean;
  /** A #rrggbb colour when the time block has one. */
  color?: string;
}

export interface WidgetRoutine {
  id: string;
  name: string;
  type: Routine['type'];
  streakEnabled: boolean;
  /** Streak as shown today (0 when the run was broken). */
  streak: number;
  /** UTC day the streak was last recorded, when there is one. */
  lastCompletedDate?: string;
  steps: { id: string; title: string }[];
  /** Step ids ticked on `progressDay`. */
  completedStepIds: string[];
}

export interface WidgetSnapshot {
  version: number;
  /** Local account id the snapshot belongs to; widget taps carry it back. */
  account: string;
  generatedAt: string;
  /** Local calendar day the snapshot was built on, yyyy-MM-dd. */
  day: string;
  /** UTC day key routine ticks belong to (matches routine streaks). */
  progressDay: string;
  tasks: WidgetTask[];
  routines: WidgetRoutine[];
  prompts: { id: string; text: string; category: string }[];
}

/** "09:00 AM" → 540. Returns undefined for anything that is not a time. */
export const timeLabelToMinutes = (label?: string): number | undefined => {
  if (!label) return undefined;
  const match = /^\s*(\d{1,2}):(\d{2})\s*(AM|PM)?\s*$/i.exec(label);
  if (!match) return undefined;
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const ampm = match[3]?.toUpperCase();
  if (ampm === 'PM' && hours < 12) hours += 12;
  if (ampm === 'AM' && hours === 12) hours = 0;
  if (hours > 23 || minutes > 59) return undefined;
  return hours * 60 + minutes;
};

// Same rule as the Home screen: a task saved without a usable date is today's.
const taskDate = (task: Task, today: Date): Date => {
  const parsed = task.date ? new Date(task.date) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : today;
};

const isHexColor = (value?: string) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

/** Journal prompts the widget may show: gratitude and reflection, not dreams. */
export const widgetPrompts = (prompts: Prompt[]) =>
  prompts
    .filter((prompt) => prompt.category !== 'Dreams')
    .map(({ id, text, category }) => ({ id, text, category }));

export const buildWidgetSnapshot = (input: {
  account: string;
  tasks: Task[];
  routines: Routine[];
  routineProgress: RoutineDayProgress[];
  prompts: Prompt[];
  now?: Date;
}): WidgetSnapshot => {
  const now = input.now ?? new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = addDays(today, 1);
  const progressDay = routineDayKey(now);

  const tasks: WidgetTask[] = input.tasks
    .filter((task) => task && typeof task.id === 'string')
    .map((task) => ({ task, date: taskDate(task, today) }))
    .filter(({ date }) => isSameDay(date, today) || isSameDay(date, tomorrow))
    .map(({ task, date }) => {
      const startMinute = timeLabelToMinutes(task.time);
      const kind: WidgetTask['kind'] = task.type === 'timeblock' ? 'timeblock' : 'todo';
      return {
        id: task.id,
        title: (task.title || 'Untitled').slice(0, 120),
        day: format(date, 'yyyy-MM-dd'),
        kind,
        ...(startMinute !== undefined ? { startMinute, timeLabel: task.time } : {}),
        ...(typeof task.duration === 'number' ? { durationMinutes: task.duration } : {}),
        completed: Boolean(task.completed),
        ...(isHexColor(task.color) ? { color: task.color } : {}),
        order: task.order ?? 0,
      };
    })
    // Timed items in time order first, then untimed to-dos in list order.
    .sort((a, b) => {
      if (a.day !== b.day) return a.day < b.day ? -1 : 1;
      const at = a.startMinute ?? Number.MAX_SAFE_INTEGER;
      const bt = b.startMinute ?? Number.MAX_SAFE_INTEGER;
      if (at !== bt) return at - bt;
      return a.order - b.order;
    })
    .map(({ order: _order, ...task }) => task)
    .slice(0, 60);

  const routines: WidgetRoutine[] = input.routines
    .filter((routine) => routine && typeof routine.id === 'string' && Array.isArray(routine.steps))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((routine) => ({
      id: routine.id,
      name: routine.name || 'Routine',
      type: routine.type,
      streakEnabled: Boolean(routine.streakEnabled),
      streak: activeStreak(routine, now),
      ...(routine.lastCompletedDate ? { lastCompletedDate: routine.lastCompletedDate } : {}),
      steps: routine.steps.map((step) => ({ id: step.id, title: step.title })),
      completedStepIds: completedStepIdsFor(input.routineProgress, routine.id, progressDay),
    }));

  return {
    version: WIDGET_SNAPSHOT_VERSION,
    account: input.account,
    generatedAt: now.toISOString(),
    day: format(today, 'yyyy-MM-dd'),
    progressDay,
    tasks,
    routines,
    prompts: widgetPrompts(input.prompts),
  };
};

/**
 * A change made by tapping a widget. The widget cannot write to the encrypted
 * vault, so it queues these in the App Group and shows them straight away; the
 * app applies them the next time it is open and unlocked.
 *
 * Each action sets an absolute value (done or not done), so applying one twice
 * is harmless and the newest tap wins.
 */
export type WidgetAction =
  | { id: string; account: string; at: string; kind: 'task.setCompleted'; taskId: string; completed: boolean }
  | {
      id: string;
      account: string;
      at: string;
      kind: 'routine.setStep';
      routineId: string;
      day: string;
      stepId: string;
      completed: boolean;
    };

/** Keep well-formed actions for this account, oldest first. */
export const parseWidgetActions = (raw: unknown, account: string): WidgetAction[] => {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter((item): item is WidgetAction => {
    if (!item || typeof item !== 'object') return false;
    const action = item as Record<string, unknown>;
    if (action.account !== account || typeof action.at !== 'string' || typeof action.completed !== 'boolean') {
      return false;
    }
    if (action.kind === 'task.setCompleted') return typeof action.taskId === 'string';
    if (action.kind === 'routine.setStep') {
      return typeof action.routineId === 'string' && typeof action.stepId === 'string' && typeof action.day === 'string';
    }
    return false;
  });
  return valid.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
};
