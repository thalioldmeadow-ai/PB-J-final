/**
 * Home Screen widget data: the snapshot the widgets read, the queue of widget
 * taps, routine day progress and the links widgets open.
 *
 * Run with: npm run widgets:test
 */

import { PROMPTS } from "../src/constants";
import { activeStreak, completedStepIdsFor, routineDayKey, setRoutineStep, type RoutineDayProgress } from "../src/lib/routineProgress";
import { buildWidgetSnapshot, cycleStatus, formatMoney, parseWidgetActions, QUICK_MOODS, timeLabelToMinutes } from "../src/widgets/data";
import { applyChallengeAction, applyCycleAction, applyMoodAction } from "../src/widgets/apply";
import { CHALLENGES } from "../src/constants";
import { widgetLinkToRoute } from "../src/widgets/links";
import { widgetPalette } from "../src/widgets/theme";
import { readFileSync } from "node:fs";
import type { Challenge, CycleEntry, Meal, MoodEntry, Routine, Task, Transaction } from "../src/types";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass += 1;
    console.log(`  ok  ${name}`);
  } else {
    fail += 1;
    console.error(`FAIL  ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  }
};

// 15 Dec 2026, 10:30 local time.
const now = new Date(2026, 11, 15, 10, 30);
const localIso = (day: number, hour = 12) => new Date(2026, 11, day, hour).toISOString();

const task = (id: string, extra: Partial<Task>): Task => ({
  id,
  uid: "u",
  title: id,
  completed: false,
  date: localIso(15),
  order: 0,
  ...extra,
});

console.log("time labels");
check("9 AM", timeLabelToMinutes("09:00 AM") === 540);
check("12 PM is noon", timeLabelToMinutes("12:00 PM") === 720);
check("12 AM is midnight", timeLabelToMinutes("12:15 AM") === 15);
check("1:30 PM", timeLabelToMinutes("01:30 PM") === 810);
check("24-hour text", timeLabelToMinutes("18:05") === 1085);
check("not a time", timeLabelToMinutes("soon") === undefined);

console.log("snapshot");
const routine: Routine = {
  id: "r1",
  uid: "u",
  name: "Morning",
  type: "morning",
  steps: [
    { id: "s1", title: "Water", completed: false },
    { id: "s2", title: "Stretch", completed: false },
  ],
  streakEnabled: true,
  streak: 4,
  bestStreak: 6,
  lastCompletedDate: routineDayKey(new Date(now.getTime() - 86400000)),
};
const tasks: Task[] = [
  task("later", { type: "timeblock", time: "03:00 PM", color: "#C7AF94", duration: 30 }),
  task("first", { type: "timeblock", time: "09:00 AM", completed: true }),
  task("todo-b", { order: 2 }),
  task("todo-a", { order: 1 }),
  task("tomorrow", { date: localIso(16), time: "08:00 AM" }),
  task("yesterday", { date: localIso(14) }),
  task("next-week", { date: localIso(22) }),
  task("in-three-weeks", { date: localIso(29) + "" }),
  task("bad-colour", { color: "bg-moss/80", order: 3 }),
];
const today = routineDayKey(now);
const progress: RoutineDayProgress[] = [
  { id: `r1:${today}`, routineId: "r1", day: today, completedStepIds: ["s1"], updatedAt: now.toISOString() },
];
const snap = buildWidgetSnapshot({ account: "acct", tasks, routines: [routine], routineProgress: progress, prompts: PROMPTS, now });
check("version and account", snap.version === 1 && snap.account === "acct");
check("local day", snap.day === "2026-12-15", snap.day);
check(
  "today then tomorrow, timed first in time order, to-dos in list order",
  snap.tasks.map((t) => t.id).join(",") === "first,later,todo-a,todo-b,bad-colour,tomorrow,next-week",
  snap.tasks.map((t) => t.id),
);
check("past days and days past the two-week window left out", !snap.tasks.some((t) => t.id === "yesterday" || t.id === "in-three-weeks"));
const later = snap.tasks.find((t) => t.id === "later")!;
check("time block fields", later.kind === "timeblock" && later.startMinute === 900 && later.timeLabel === "03:00 PM" && later.durationMinutes === 30 && later.color === "#C7AF94");
check("tailwind colours dropped", snap.tasks.find((t) => t.id === "bad-colour")!.color === undefined);
check("completion carried", snap.tasks.find((t) => t.id === "first")!.completed === true);
check("tomorrow's day", snap.tasks.find((t) => t.id === "tomorrow")!.day === "2026-12-16");
check("routine ticks for today", snap.routines[0].completedStepIds.join() === "s1");
check("routine streak shown", snap.routines[0].streak === 4);
check("no dream prompts", snap.prompts.length > 0 && !snap.prompts.some((p) => p.category === "Dreams"));
check("no journal entries field", !("journal" in snap) && !JSON.stringify(snap).includes("content"));

console.log("routine progress");
let step = setRoutineStep([], routine, today, "s1", true, now);
check("first tick saved", completedStepIdsFor(step.progress, "r1", today).join() === "s1" && !step.finished && step.routineUpdate === null);
step = setRoutineStep(step.progress, routine, today, "s2", true, now);
check("last tick finishes", step.finished === true);
check("streak recorded like the Routines screen", step.routineUpdate?.streak === 5 && step.routineUpdate?.bestStreak === 6 && step.routineUpdate?.lastCompletedDate === today, step.routineUpdate);
const finishedRoutine: Routine = { ...routine, ...step.routineUpdate };
const again = setRoutineStep(step.progress, finishedRoutine, today, "s2", true, now);
check("ticking a done step again changes nothing", again.routineUpdate === null && again.finished === false);
const undo = setRoutineStep(step.progress, finishedRoutine, today, "s2", false, now);
check("untick puts the streak back", undo.routineUpdate?.streak === 4 && undo.routineUpdate?.lastCompletedDate === routine.lastCompletedDate, undo.routineUpdate);
check("untick removes the tick", completedStepIdsFor(undo.progress, "r1", today).join() === "s1");
const redo = setRoutineStep(undo.progress, { ...finishedRoutine, ...undo.routineUpdate }, today, "s2", true, now);
check("re-finishing counts once", redo.routineUpdate?.streak === 5 && redo.finished);
const noStreak = setRoutineStep([], { ...routine, streakEnabled: false }, today, "s1", true, now);
const noStreakDone = setRoutineStep(noStreak.progress, { ...routine, streakEnabled: false }, today, "s2", true, now);
check("no streak change when streaks are off", noStreakDone.finished && noStreakDone.routineUpdate === null);
const broken = setRoutineStep([], { ...routine, lastCompletedDate: "2026-12-01", steps: [routine.steps[0]] }, today, "s1", true, now);
check("broken run restarts at 1", broken.routineUpdate?.streak === 1);
const unknown = setRoutineStep([], routine, today, "nope", true, now);
check("unknown step ignored", completedStepIdsFor(unknown.progress, "r1", today).length === 0);
const old: RoutineDayProgress = { id: "r1:2026-11-01", routineId: "r1", day: "2026-11-01", completedStepIds: ["s1"], updatedAt: "" };
check("old days trimmed", !setRoutineStep([old], routine, today, "s1", true, now).progress.some((p) => p.id === old.id));
check("active streak hides broken runs", activeStreak({ streak: 9, lastCompletedDate: "2026-12-01" }, now) === 0);

console.log("widget taps");
const actions = parseWidgetActions(
  [
    { id: "2", account: "acct", at: "2026-12-15T10:02:00Z", kind: "task.setCompleted", taskId: "t", completed: false },
    { id: "1", account: "acct", at: "2026-12-15T10:01:00Z", kind: "task.setCompleted", taskId: "t", completed: true },
    { id: "3", account: "other", at: "2026-12-15T10:03:00Z", kind: "task.setCompleted", taskId: "t", completed: true },
    { id: "4", account: "acct", at: "2026-12-15T10:04:00Z", kind: "routine.setStep", routineId: "r1", day: today, stepId: "s1", completed: true },
    { id: "5", account: "acct", at: "2026-12-15T10:05:00Z", kind: "delete.everything" },
    { id: "6", account: "acct", at: "2026-12-15T10:06:00Z", kind: "task.setCompleted", taskId: 7, completed: true },
    null,
  ],
  "acct",
);
check("oldest first, other accounts and bad shapes dropped", actions.map((a) => a.id).join() === "1,2,4", actions.map((a) => a.id));
check("not an array", parseWidgetActions({}, "acct").length === 0);

console.log("links");
check("plan", widgetLinkToRoute("pbj://open?path=/plan") === "/plan");
check("journal prompt", widgetLinkToRoute("pbj://open?path=/journal&prompt=p1") === "/journal?prompt=p1");
check("capture", widgetLinkToRoute("pbj://open?path=/ai-coach&capture=1") === "/ai-coach?capture=1");
check("routine", widgetLinkToRoute("pbj://open?path=/routines&routine=abc123") === "/routines?routine=abc123");
check("unknown screen refused", widgetLinkToRoute("pbj://open?path=/settings") === null);
check("admin refused", widgetLinkToRoute("pbj://open?path=/admin/ai") === null);
check("other scheme refused", widgetLinkToRoute("https://open?path=/plan") === null);
check("unknown params dropped", widgetLinkToRoute("pbj://open?path=/plan&next=https://evil") === "/plan");
check("odd values dropped", widgetLinkToRoute("pbj://open?path=/journal&prompt=<script>") === "/journal");
check("garbage", widgetLinkToRoute("not a url") === null);

console.log("later widgets: snapshot");
const moodEntries: MoodEntry[] = [
  { id: "m-old", uid: "u", date: localIso(14, 9), moodId: "calm", intensity: 5, factors: [], createdAt: localIso(14, 9) },
  { id: "m-app", uid: "u", date: localIso(15, 8), moodId: "anxious", moodLabels: { anxious: "Anxious" }, intensity: 7, factors: ["work"], note: "big day", createdAt: localIso(15, 8) },
];
const activeChallenge: Challenge = {
  id: "ac1", challengeId: CHALLENGES[0].id, title: CHALLENGES[0].title, description: "", days: [],
  completedDays: [1, 2, 3], dayDoneDates: { "3": "2026-12-15" }, active: true,
};
const meals: Meal[] = [
  { id: "dinner", uid: "u", date: localIso(15, 18), type: "dinner", name: "Stir fry" },
  { id: "breakfast", uid: "u", date: localIso(15, 7), type: "breakfast", name: "Oats" },
  { id: "old", uid: "u", date: localIso(10), type: "lunch", name: "Soup" },
];
const txns: Transaction[] = [
  { id: "t1", uid: "u", title: "Tea", amount: 8.9, type: "expense", category: "food", date: localIso(3) },
  { id: "t2", uid: "u", title: "Rent", amount: 400, type: "expense", category: "bills", date: localIso(1) },
  { id: "t3", uid: "u", title: "Pay", amount: 1000, type: "income", category: "pay", date: localIso(2) },
  { id: "t4", uid: "u", title: "Last month", amount: 50, type: "expense", category: "food", date: new Date(2026, 10, 20).toISOString() },
];
const cycle: CycleEntry[] = [
  { id: "c1", uid: "u", date: "2026-12-02", flow: "medium", symptoms: [] },
  { id: "c2", uid: "u", date: "2026-12-03", flow: "light", symptoms: [] },
];
const base = { account: "acct", tasks: [], routines: [], routineProgress: [], prompts: PROMPTS, now };
const full = buildWidgetSnapshot({
  ...base, moods: moodEntries, challenges: [activeChallenge], challengeCatalog: CHALLENGES, meals,
  transactions: txns, monthlyBudget: 1000, cycleEntries: cycle, optIn: { budget: true, cycle: true },
});
check("mood choices", full.mood?.choices.map((c) => c.id).join() === QUICK_MOODS.map((c) => c.id).join());
check("today's latest mood, not yesterday's", full.mood?.today?.entryId === "m-app" && full.mood?.today?.label === "Anxious" && full.mood.today.fromWidget === false);
check("no mood today", buildWidgetSnapshot({ ...base, moods: [moodEntries[0]] }).mood?.today === undefined);
check("challenge", full.challenge?.id === "ac1" && full.challenge.totalDays === CHALLENGES[0].days.length && full.challenge.doneToday === 3, full.challenge);
check("challenge task text from the catalogue", full.challenge?.days[3]?.task === CHALLENGES[0].days[3].task);
check("no active challenge", buildWidgetSnapshot({ ...base, challenges: [{ ...activeChallenge, active: false }] }).challenge === undefined);
check("meals in day then meal order, past days left out", (full.meals ?? []).map((m) => m.id).join() === "breakfast,dinner");
check("budget this month's expenses only", full.budget?.spent === 408.9 && full.budget.left === 591.1 && full.budget.leftLabel === "$591.10", full.budget);
check("cycle day", full.cycle?.cycleDay === 14 && full.cycle.phase === "Ovulatory" && full.cycle.periodToday === false, full.cycle);
const off = buildWidgetSnapshot({ ...base, transactions: txns, monthlyBudget: 1000, cycleEntries: cycle });
check("budget and cycle left out unless switched on", off.budget === undefined && off.cycle === undefined && off.optIn?.budget === false);
check("money format", formatMoney(1200) === "$1,200" && formatMoney(-5.5) === "-$5.50");

console.log("cycle status");
check("period today", cycleStatus([{ id: "a", uid: "u", date: "2026-12-15", flow: "light", symptoms: [] }], now).cycleDay === 1);
check("unknown when nothing logged", cycleStatus([], now).cycleDay === undefined);
check("unknown after 45 days", cycleStatus([{ id: "a", uid: "u", date: "2026-10-01", flow: "light", symptoms: [] }], now).cycleDay === undefined);
check("menstrual phase", cycleStatus([{ id: "a", uid: "u", date: "2026-12-12", flow: "light", symptoms: [] }], now).phase === "Menstrual");

console.log("later widgets: taps");
const moodTap = (completed: boolean, moodId = "calm", entryId = "w1") =>
  ({ id: "x", account: "acct", at: "2026-12-15T10:00:00.000Z", kind: "mood.set" as const, entryId, moodId, day: "2026-12-15", completed });
let moods2 = applyMoodAction(moodEntries, moodTap(true), { calm: "Calm" }, "u");
const logged = moods2.find((m) => m.id === "w1");
check("widget logs a check-in", logged?.source === "widget" && logged.moodId === "calm" && logged.moodLabels?.calm === "Calm" && moods2.length === 3);
moods2 = applyMoodAction(moods2, moodTap(true, "tired"), { tired: "Tired" }, "u");
check("tapping another face changes it", moods2.find((m) => m.id === "w1")?.moodId === "tired" && moods2.length === 3);
moods2 = applyMoodAction(moods2, moodTap(false, "tired"), {}, "u");
check("tapping it again clears it", !moods2.some((m) => m.id === "w1") && moods2.length === 2);
check("app entries are never changed from the widget", applyMoodAction(moodEntries, moodTap(false, "calm", "m-app"), {}, "u") === moodEntries);

const dayTap = (dayNumber: number, completed: boolean) =>
  ({ id: "x", account: "acct", at: "", kind: "challenge.setDay" as const, challengeId: "ac1", dayNumber, day: "2026-12-15", completed });
const marked = applyChallengeAction(activeChallenge, dayTap(4, true));
check("challenge day marked with today's date", marked.completedDays?.join() === "1,2,3,4" && marked.dayDoneDates?.["4"] === "2026-12-15");
const unmarked = applyChallengeAction({ ...activeChallenge, ...marked }, dayTap(4, false));
check("challenge day unmarked", unmarked.completedDays?.join() === "1,2,3" && unmarked.dayDoneDates?.["4"] === undefined);

const cycleTap = (completed: boolean) => ({ id: "cw", account: "acct", at: "now", kind: "cycle.setPeriod" as const, day: "2026-12-15", completed });
let cyc = applyCycleAction(cycle, cycleTap(true), "u");
check("period logged for today", cyc.find((e) => e.date === "2026-12-15")?.flow === "medium");
cyc = applyCycleAction(cyc, cycleTap(false), "u");
check("bare widget entry removed on untick", !cyc.some((e) => e.date === "2026-12-15"));
const detailed: CycleEntry[] = [{ id: "d", uid: "u", date: "2026-12-15", flow: "heavy", symptoms: ["Cramps"] }];
check("ticking keeps an existing flow", applyCycleAction(detailed, cycleTap(true), "u")[0].flow === "heavy");
const cleared = applyCycleAction(detailed, cycleTap(false), "u");
check("untick keeps symptoms, clears flow", cleared.length === 1 && cleared[0].flow === "none" && cleared[0].symptoms[0] === "Cramps");

const laterActions = parseWidgetActions(
  [
    { id: "a", account: "acct", at: "1", kind: "mood.set", entryId: "w", moodId: "calm", day: "2026-12-15", completed: true },
    { id: "b", account: "acct", at: "2", kind: "challenge.setDay", challengeId: "ac1", dayNumber: 4, day: "2026-12-15", completed: true },
    { id: "c", account: "acct", at: "3", kind: "cycle.setPeriod", day: "2026-12-15", completed: false },
    { id: "d", account: "acct", at: "4", kind: "challenge.setDay", challengeId: "ac1", dayNumber: 0, day: "2026-12-15", completed: true },
    { id: "e", account: "acct", at: "5", kind: "cycle.setPeriod", day: "yesterday", completed: true },
  ],
  "acct",
);
check("new tap kinds parsed, bad ones dropped", laterActions.map((a) => a.id).join() === "a,b,c", laterActions.map((a) => a.id));

console.log("later widgets: links");
check("mood", widgetLinkToRoute("pbj://open?path=/health/mood") === "/health/mood");
check("budget tab", widgetLinkToRoute("pbj://open?path=/plan&tab=budgeting") === "/plan?tab=budgeting");
check("a meal", widgetLinkToRoute("pbj://open?path=/meal/abc123xyz") === "/meal/abc123xyz");
check("meal path tricks refused", widgetLinkToRoute("pbj://open?path=/meal/../admin") === null);

console.log("widget colours follow the app theme");
{
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  const themeVars = (name: string) => {
    const block = css.match(new RegExp(`\\.theme-${name}\\b[^{]*\\{([^}]*)\\}`))?.[1] ?? "";
    return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2].toLowerCase()]));
  };
  for (const name of ["beige", "orange", "green", "blue", "pink", "dark"]) {
    const v = themeVars(name);
    const p = widgetPalette(name);
    const want = {
      background: v.card, card: v.muted, ink: v.foreground, muted: v["muted-foreground"],
      accent: v.accent, accentInk: v["accent-foreground"], highlight: v.primary, soft: v.border,
    };
    // Dark uses the app's orange button colour for ticks and buttons.
    if (name === "dark") Object.assign(want, { accent: v.primary, accentInk: v["primary-foreground"], highlight: v.accent });
    const got = { background: p.background, card: p.card, ink: p.ink, muted: p.muted, accent: p.accent, accentInk: p.accentInk, highlight: p.highlight, soft: p.soft };
    check(`${name} matches the app's stylesheet`, JSON.stringify(got) === JSON.stringify(want), { got, want });
  }
  check("vibrant is the orange theme", widgetPalette("vibrant").name === "orange");
  check("themes without colours look beige, as in the app", widgetPalette("earthy").name === "beige" && widgetPalette(undefined).name === "beige");
  check("dark theme has light text on a dark surface", widgetPalette("dark").ink === "#e7ded0" && widgetPalette("dark").background === "#1c1915");
  check("dark ticks are the app's orange", widgetPalette("dark").accent === "#c17a45");
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
