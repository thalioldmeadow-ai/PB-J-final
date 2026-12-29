import type { Routine } from '../types';

/**
 * Which routine steps are ticked today, saved so the Routines screen and the
 * Home Screen widget show the same ticks.
 *
 * Routine streaks already use UTC calendar days (`toISOString`), so progress
 * uses the same day key: a step ticked "today" counts toward today's streak.
 */
export interface RoutineDayProgress {
  id: string; // `${routineId}:${day}`
  routineId: string;
  day: string; // YYYY-MM-DD (UTC, like Routine.lastCompletedDate)
  completedStepIds: string[];
  /**
   * Set when finishing every step recorded the streak, holding the values from
   * before, so unticking a step that day can put the streak back.
   */
  streakBefore?: { streak: number; bestStreak: number; lastCompletedDate: string | null };
  updatedAt: string;
}

export const routineDayKey = (now: Date = new Date()): string => now.toISOString().split('T')[0];

const previousDayKey = (day: string): string => {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return routineDayKey(date);
};

export const progressId = (routineId: string, day: string) => `${routineId}:${day}`;

/** Streak as it should be shown today: a run broken by a missed day shows 0. */
export const activeStreak = (
  routine: Pick<Routine, 'streak' | 'lastCompletedDate'>,
  now: Date = new Date(),
): number => {
  const today = routineDayKey(now);
  const last = routine.lastCompletedDate;
  if (!last || (last !== today && last !== previousDayKey(today))) return 0;
  return routine.streak || 0;
};

export const completedStepIdsFor = (
  progress: RoutineDayProgress[],
  routineId: string,
  day: string,
): string[] => progress.find((entry) => entry.id === progressId(routineId, day))?.completedStepIds ?? [];

export interface StepChange {
  /** The whole progress collection after the change (older days trimmed). */
  progress: RoutineDayProgress[];
  /** Fields to save on the routine, when its streak changed. */
  routineUpdate: Partial<Pick<Routine, 'streak' | 'bestStreak' | 'lastCompletedDate'>> | null;
  /** True when this tick finished every step for the first time today. */
  finished: boolean;
}

/** Days of progress to keep; older entries are trimmed on each write. */
const KEEP_DAYS = 14;

/**
 * Tick or untick one step for a day. Finishing the last step records the
 * streak the same way the Routines screen does; unticking a step on the day
 * the streak was recorded puts the streak back as it was.
 */
export const setRoutineStep = (
  progress: RoutineDayProgress[],
  routine: Routine,
  day: string,
  stepId: string,
  completed: boolean,
  now: Date = new Date(),
): StepChange => {
  const id = progressId(routine.id, day);
  const existing = progress.find((entry) => entry.id === id);
  const stepIds = new Set(routine.steps.map((step) => step.id));
  const done = new Set((existing?.completedStepIds ?? []).filter((sid) => stepIds.has(sid)));
  if (stepIds.has(stepId)) {
    if (completed) done.add(stepId);
    else done.delete(stepId);
  }

  const allDone = routine.steps.length > 0 && routine.steps.every((step) => done.has(step.id));
  let streakBefore = existing?.streakBefore;
  let routineUpdate: StepChange['routineUpdate'] = null;
  let finished = false;

  if (allDone && !streakBefore) {
    finished = true;
    if (routine.streakEnabled && routine.lastCompletedDate !== day) {
      streakBefore = {
        streak: routine.streak || 0,
        bestStreak: routine.bestStreak || 0,
        lastCompletedDate: routine.lastCompletedDate ?? null,
      };
      const streak = routine.lastCompletedDate === previousDayKey(day) ? (routine.streak || 0) + 1 : 1;
      routineUpdate = {
        streak,
        bestStreak: Math.max(streak, routine.bestStreak || 0),
        lastCompletedDate: day,
      };
    }
  } else if (!allDone && streakBefore) {
    if (routine.lastCompletedDate === day) {
      routineUpdate = {
        streak: streakBefore.streak,
        bestStreak: streakBefore.bestStreak,
        lastCompletedDate: streakBefore.lastCompletedDate ?? undefined,
      };
    }
    streakBefore = undefined;
  }

  const entry: RoutineDayProgress = {
    id,
    routineId: routine.id,
    day,
    completedStepIds: routine.steps.filter((step) => done.has(step.id)).map((step) => step.id),
    ...(streakBefore ? { streakBefore } : {}),
    updatedAt: now.toISOString(),
  };

  const oldest = new Date(`${day}T00:00:00.000Z`);
  oldest.setUTCDate(oldest.getUTCDate() - KEEP_DAYS);
  const cutoff = routineDayKey(oldest);
  const next = progress.filter((item) => item.id !== id && item.day >= cutoff);
  next.push(entry);

  return { progress: next, routineUpdate, finished };
};
