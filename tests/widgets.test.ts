/**
 * Home Screen widget data: the snapshot the widgets read, the queue of widget
 * taps, routine day progress and the links widgets open.
 *
 * Run with: npm run widgets:test
 */

import { PROMPTS } from "../src/constants";
import { activeStreak, completedStepIdsFor, routineDayKey, setRoutineStep, type RoutineDayProgress } from "../src/lib/routineProgress";
import { buildWidgetSnapshot, parseWidgetActions, timeLabelToMinutes } from "../src/widgets/data";
import { widgetLinkToRoute } from "../src/widgets/links";
import type { Routine, Task } from "../src/types";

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
  snap.tasks.map((t) => t.id).join(",") === "first,later,todo-a,todo-b,bad-colour,tomorrow",
  snap.tasks.map((t) => t.id),
);
check("other days left out", !snap.tasks.some((t) => t.id === "yesterday" || t.id === "next-week"));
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

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
