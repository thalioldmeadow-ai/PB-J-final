import { addDays, format, isSameDay } from 'date-fns';
import type { Challenge, CycleEntry, Meal, MoodEntry, Prompt, Routine, Task, Transaction } from '../types';
import { activeStreak, completedStepIdsFor, routineDayKey, type RoutineDayProgress } from '../lib/routineProgress';

/**
 * The plain copy of data the iOS widgets are allowed to see.
 *
 * Widgets run outside the app and cannot unlock the encrypted vault, so the
 * app writes this small snapshot into the shared App Group while it is
 * unlocked, and clears it on sign-out. It holds only what the widgets draw:
 * the next two weeks of tasks and meals (so the widgets stay right for days
 * without the app being opened), routines with today's ticks, the built-in
 * journal prompts, and the opt-in budget and cycle figures. Journal entries
 * never go in here.
 *
 * The Swift side reads the same shape: ios/App/PBJWidgets/Shared/WidgetModels.swift.
 * Bump WIDGET_SNAPSHOT_VERSION when a field changes meaning.
 */
export const WIDGET_SNAPSHOT_VERSION = 1;

/**
 * Days ahead the snapshot covers. PB&J's data only changes when the app runs,
 * so with this window the widgets keep showing the right day for two weeks
 * without the app being opened.
 */
export const WIDGET_DAYS_AHEAD = 14;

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

export interface WidgetMood {
  /** The quick check-in choices the widget offers. */
  choices: { id: string; label: string }[];
  /** The latest mood logged today, if any. */
  today?: { entryId: string; moodId: string; label: string; at: string; fromWidget: boolean };
}

export interface WidgetChallenge {
  /** Id of the saved active-challenge record. */
  id: string;
  title: string;
  totalDays: number;
  completedDays: number[];
  /** Day number marked done today (local day), if one was. */
  doneToday?: number;
  days: { day: number; task: string }[];
}

export interface WidgetMeal {
  id: string;
  name: string;
  type: Meal['type'];
  /** Local calendar day, yyyy-MM-dd. */
  day: string;
}

/** Only present when the person turned the Budget widget on in Settings. */
export interface WidgetBudget {
  month: string;
  budget: number;
  spent: number;
  left: number;
  budgetLabel: string;
  spentLabel: string;
  leftLabel: string;
}

/** Only present when the person turned the Cycle widget on in Settings. */
export interface WidgetCycle {
  /** Day of the current cycle (1 = first day of the last period), when known. */
  cycleDay?: number;
  phase?: 'Menstrual' | 'Follicular' | 'Ovulatory' | 'Luteal';
  /** Whether a period is logged for today. */
  periodToday: boolean;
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
  mood?: WidgetMood;
  challenge?: WidgetChallenge;
  meals?: WidgetMeal[];
  budget?: WidgetBudget;
  cycle?: WidgetCycle;
  /** Which opt-in widgets are switched on, so an off widget can say how to turn it on. */
  optIn?: { budget: boolean; cycle: boolean };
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
  moods?: MoodEntry[];
  moodChoices?: { id: string; label: string }[];
  challenges?: Challenge[];
  challengeCatalog?: Challenge[];
  meals?: Meal[];
  transactions?: Transaction[];
  monthlyBudget?: number;
  cycleEntries?: CycleEntry[];
  optIn?: { budget: boolean; cycle: boolean };
  now?: Date;
}): WidgetSnapshot => {
  const now = input.now ?? new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const lastDay = addDays(today, WIDGET_DAYS_AHEAD - 1);
  const inWindow = (date: Date) => {
    const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    return day >= today && day <= lastDay;
  };
  const progressDay = routineDayKey(now);

  const tasks: WidgetTask[] = input.tasks
    .filter((task) => task && typeof task.id === 'string')
    .map((task) => ({ task, date: taskDate(task, today) }))
    .filter(({ date }) => inWindow(date))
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
    .slice(0, 300);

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

  const optIn = input.optIn ?? { budget: false, cycle: false };
  const meals: WidgetMeal[] = (input.meals ?? [])
    .filter((meal) => meal && typeof meal.id === 'string' && meal.date)
    .map((meal) => ({ meal, date: new Date(meal.date) }))
    .filter(({ date }) => !Number.isNaN(date.getTime()) && inWindow(date))
    .map(({ meal, date }) => ({ id: meal.id, name: (meal.name || 'Meal').slice(0, 80), type: meal.type, day: format(date, 'yyyy-MM-dd') }))
    .sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : MEAL_ORDER[a.type] - MEAL_ORDER[b.type]));

  return {
    version: WIDGET_SNAPSHOT_VERSION,
    account: input.account,
    generatedAt: now.toISOString(),
    day: format(today, 'yyyy-MM-dd'),
    progressDay,
    tasks,
    routines,
    prompts: widgetPrompts(input.prompts),
    mood: buildMood(input.moods ?? [], input.moodChoices ?? QUICK_MOODS, today),
    ...(buildChallenge(input.challenges ?? [], input.challengeCatalog ?? [], today) ?? {}),
    meals,
    ...(optIn.budget ? { budget: buildBudget(input.transactions ?? [], input.monthlyBudget ?? 0, now) } : {}),
    ...(optIn.cycle ? { cycle: buildCycle(input.cycleEntries ?? [], today) } : {}),
    optIn,
  };
};

const MEAL_ORDER: Record<Meal['type'], number> = { breakfast: 0, lunch: 1, dinner: 2, snack: 3 };

/** The five check-ins the Mood widget offers, from the app's built-in moods. */
export const QUICK_MOODS = [
  { id: 'joyful', label: 'Joyful' },
  { id: 'calm', label: 'Calm' },
  { id: 'tired', label: 'Tired' },
  { id: 'low', label: 'Low' },
  { id: 'stressed', label: 'Stressed' },
];

const buildMood = (entries: MoodEntry[], choices: { id: string; label: string }[], today: Date): WidgetMood => {
  const latest = entries
    .filter((entry) => entry && typeof entry.id === 'string' && entry.date && isSameDay(new Date(entry.date), today))
    .sort((a, b) => ((a.createdAt || a.date) < (b.createdAt || b.date) ? 1 : -1))[0];
  return {
    choices,
    ...(latest
      ? {
          today: {
            entryId: latest.id,
            moodId: latest.moodId,
            label: latest.moodLabels?.[latest.moodId] || choices.find((c) => c.id === latest.moodId)?.label || latest.moodId,
            at: latest.createdAt || latest.date,
            fromWidget: latest.source === 'widget',
          },
        }
      : {}),
  };
};

const buildChallenge = (
  records: Challenge[],
  catalog: Challenge[],
  today: Date,
): { challenge: WidgetChallenge } | null => {
  const active = records.find((record) => record && record.active && typeof record.id === 'string');
  if (!active) return null;
  const full = catalog.find((c) => c.id === active.challengeId);
  const days = (full?.days ?? active.days ?? []).map((d) => ({ day: d.dayNumber, task: d.task }));
  const todayKey = format(today, 'yyyy-MM-dd');
  const doneToday = Object.entries(active.dayDoneDates ?? {})
    .filter(([dayNumber, date]) => date === todayKey && (active.completedDays ?? []).includes(Number(dayNumber)))
    .map(([dayNumber]) => Number(dayNumber))
    .sort((a, b) => b - a)[0];
  return {
    challenge: {
      id: active.id,
      title: full?.title || active.title || 'Challenge',
      totalDays: days.length || 30,
      completedDays: [...(active.completedDays ?? [])].sort((a, b) => a - b),
      ...(doneToday !== undefined ? { doneToday } : {}),
      days,
    },
  };
};

/** Same money format as the Budgeting screen. */
export const formatMoney = (value: number) => {
  const decimals = !Number.isInteger(value);
  const sign = value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toLocaleString('en-AU', {
    minimumFractionDigits: decimals ? 2 : 0,
    maximumFractionDigits: decimals ? 2 : 0,
  })}`;
};

const buildBudget = (transactions: Transaction[], monthlyBudget: number, now: Date): WidgetBudget => {
  const spent = transactions
    .filter((t) => t && t.type === 'expense')
    .filter((t) => {
      const date = new Date(t.date);
      return !Number.isNaN(date.getTime()) && date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth();
    })
    .reduce((sum, t) => sum + Number(t.amount || 0), 0);
  const rounded = Math.round(spent * 100) / 100;
  const left = Math.round((monthlyBudget - rounded) * 100) / 100;
  return {
    month: format(now, 'MMMM'),
    budget: monthlyBudget,
    spent: rounded,
    left,
    budgetLabel: formatMoney(monthlyBudget),
    spentLabel: formatMoney(rounded),
    leftLabel: formatMoney(left),
  };
};

/** Cycle day from the most recent period start; unknown after 45 days. */
export const cycleStatus = (entries: CycleEntry[], today: Date): WidgetCycle => {
  const todayKey = format(today, 'yyyy-MM-dd');
  const flowDays = new Set(
    entries.filter((e) => e && e.flow && e.flow !== 'none' && typeof e.date === 'string').map((e) => e.date.slice(0, 10)),
  );
  const periodToday = flowDays.has(todayKey);
  // A period starts on a flow day whose previous day had no flow.
  const starts = [...flowDays]
    .filter((day) => day <= todayKey)
    .filter((day) => {
      const prev = new Date(`${day}T12:00:00`);
      prev.setDate(prev.getDate() - 1);
      return !flowDays.has(format(prev, 'yyyy-MM-dd'));
    })
    .sort();
  const lastStart = starts[starts.length - 1];
  if (!lastStart) return { periodToday };
  const startDate = new Date(`${lastStart}T12:00:00`);
  const todayNoon = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12);
  const cycleDay = Math.round((todayNoon.getTime() - startDate.getTime()) / 86400000) + 1;
  if (cycleDay < 1 || cycleDay > 45) return { periodToday };
  // The same phase ranges the Cycle screen shows.
  const phase: WidgetCycle['phase'] =
    cycleDay <= 5 ? 'Menstrual' : cycleDay <= 13 ? 'Follicular' : cycleDay <= 16 ? 'Ovulatory' : 'Luteal';
  return { cycleDay, phase, periodToday };
};

const buildCycle = (entries: CycleEntry[], today: Date): WidgetCycle => cycleStatus(entries, today);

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
    }
  | {
      id: string;
      account: string;
      at: string;
      /** completed true logs (or changes) the check-in; false removes it. */
      kind: 'mood.set';
      entryId: string;
      moodId: string;
      day: string;
      completed: boolean;
    }
  | {
      id: string;
      account: string;
      at: string;
      kind: 'challenge.setDay';
      challengeId: string;
      dayNumber: number;
      day: string;
      completed: boolean;
    }
  | { id: string; account: string; at: string; kind: 'cycle.setPeriod'; day: string; completed: boolean };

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
    if (action.kind === 'mood.set') {
      return typeof action.entryId === 'string' && typeof action.moodId === 'string' && isDayKey(action.day);
    }
    if (action.kind === 'challenge.setDay') {
      return (
        typeof action.challengeId === 'string' &&
        Number.isInteger(action.dayNumber) &&
        (action.dayNumber as number) >= 1 &&
        isDayKey(action.day)
      );
    }
    if (action.kind === 'cycle.setPeriod') return isDayKey(action.day);
    return false;
  });
  return valid.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
};

const isDayKey = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
