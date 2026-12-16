import type { Challenge, CycleEntry, MoodEntry } from '../types';
import type { WidgetAction } from './data';

/**
 * How a widget tap changes a collection. Kept free of storage so the rules
 * are tested directly (tests/widgets.test.ts); service.ts saves the result.
 */

type MoodAction = Extract<WidgetAction, { kind: 'mood.set' }>;
type ChallengeAction = Extract<WidgetAction, { kind: 'challenge.setDay' }>;
type CycleAction = Extract<WidgetAction, { kind: 'cycle.setPeriod' }>;

/**
 * Log, change or remove a quick check-in from the Mood widget. The widget
 * only ever changes or removes check-ins it logged itself, so a fuller entry
 * written in the app (with a note or factors) is never altered from outside.
 */
export const applyMoodAction = (
  entries: MoodEntry[],
  action: MoodAction,
  labels: Record<string, string>,
  uid: string,
): MoodEntry[] => {
  const existing = entries.find((entry) => entry.id === action.entryId);
  if (existing && existing.source !== 'widget') return entries;

  if (!action.completed) {
    return existing ? entries.filter((entry) => entry.id !== action.entryId) : entries;
  }

  const label = labels[action.moodId] || action.moodId;
  if (existing) {
    return entries.map((entry) =>
      entry.id === action.entryId
        ? { ...entry, moodId: action.moodId, moodIds: [action.moodId], moodLabels: { [action.moodId]: label } }
        : entry,
    );
  }
  const created: MoodEntry = {
    id: action.entryId,
    uid,
    date: action.at,
    moodId: action.moodId,
    moodIds: [action.moodId],
    moodLabels: { [action.moodId]: label },
    intensity: 5,
    energy: 5,
    factors: [],
    factorLabels: {},
    note: '',
    createdAt: action.at,
    source: 'widget',
  };
  return [...entries, created];
};

/** Mark a challenge day done or not done, remembering the day it was done. */
export const applyChallengeAction = (
  record: Challenge,
  action: ChallengeAction,
): Pick<Challenge, 'completedDays' | 'dayDoneDates'> => {
  const days = new Set(record.completedDays ?? []);
  const dates = { ...(record.dayDoneDates ?? {}) };
  const key = String(action.dayNumber);
  if (action.completed) {
    days.add(action.dayNumber);
    dates[key] = action.day;
  } else {
    days.delete(action.dayNumber);
    delete dates[key];
  }
  return { completedDays: [...days].sort((a, b) => a - b), dayDoneDates: dates };
};

/**
 * Log or remove a period for a day from the Cycle widget. Removing keeps an
 * entry that has symptoms or moods on it and only clears its flow.
 */
export const applyCycleAction = (entries: CycleEntry[], action: CycleAction, uid: string): CycleEntry[] => {
  const existing = entries.find((entry) => entry.date === action.day);
  if (action.completed) {
    if (existing) {
      return existing.flow && existing.flow !== 'none'
        ? entries
        : entries.map((entry) => (entry === existing ? { ...entry, flow: 'medium', updatedAt: action.at } : entry));
    }
    return [...entries, { id: action.id, uid, date: action.day, flow: 'medium', symptoms: [], updatedAt: action.at }];
  }
  if (!existing) return entries;
  const hasOtherDetails =
    (existing.symptoms?.length ?? 0) > 0 ||
    (existing.moods?.length ?? 0) > 0 ||
    (existing.emotions?.length ?? 0) > 0 ||
    (existing.activities?.length ?? 0) > 0 ||
    Boolean(existing.mood);
  return hasOtherDetails
    ? entries.map((entry) => (entry === existing ? { ...entry, flow: 'none', updatedAt: action.at } : entry))
    : entries.filter((entry) => entry !== existing);
};
