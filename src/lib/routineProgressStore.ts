import type { Routine } from '../types';
import { storage } from './storage';
import { setRoutineStep, type RoutineDayProgress } from './routineProgress';

/**
 * Save one step tick for a day, and the routine's streak when that tick
 * finished or reopened the routine. Used by the Routines screen and by taps
 * queued from the Home Screen widget, so both follow the same rules.
 */
export const saveRoutineStep = async (
  routineId: string,
  day: string,
  stepId: string,
  completed: boolean,
): Promise<{ finished: boolean } | null> => {
  const routines = await storage.getAll<Routine>(storage.key.ROUTINES);
  const routine = routines.find((item) => item.id === routineId);
  if (!routine) return null;
  const progress = await storage.getAll<RoutineDayProgress>(storage.key.ROUTINE_PROGRESS);
  const change = setRoutineStep(progress, routine, day, stepId, completed);
  await storage.replaceAll(storage.key.ROUTINE_PROGRESS, change.progress);
  if (change.routineUpdate) await storage.update(storage.key.ROUTINES, routine.id, change.routineUpdate);
  return { finished: change.finished };
};
