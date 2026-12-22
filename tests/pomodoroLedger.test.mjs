import assert from "node:assert/strict";
import { test } from "node:test";
import { rolldown } from "rolldown";

async function loadModule(path) {
  const bundle = await rolldown({ input: path, platform: "node" });
  try {
    const { output } = await bundle.generate({ format: "esm", codeSplitting: false });
    return await import(`data:text/javascript;base64,${Buffer.from(output[0].code).toString("base64")}`);
  } finally {
    await bundle.close();
  }
}

const { emptyLedger, joinLedger, leaveLedger, dropFromLedger, settleLedger, progressSlot } =
  await loadModule("src/lib/pomodoroLedger.ts");

const near = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} should be ${expected}`);
const sum = (credits, key) => credits.reduce((total, row) => total + row[key], 0);

test("a single task keeps the old behaviour: credit and share are the same", () => {
  let ledger = joinLedger(emptyLedger(), "a", 0, 1000);
  const { credits } = settleLedger(ledger, 1);
  assert.equal(credits.length, 1);
  near(credits[0].credit, 1);
  near(credits[0].share, 1);
  assert.equal(credits[0].since, 1000);
});

test("tasks running together each earn a pomodoro but share one real pomodoro", () => {
  let ledger = emptyLedger();
  for (const id of ["a", "b", "c"]) ledger = joinLedger(ledger, id, 0, 0);
  const { credits } = settleLedger(ledger, 1);
  assert.deepEqual(credits.map((row) => row.taskId), ["a", "b", "c"]);
  for (const row of credits) {
    near(row.credit, 1);
    near(row.share, 1 / 3);
  }
  near(sum(credits, "share"), 1);
});

test("a task that leaves early keeps its time; the rest stays one real pomodoro", () => {
  let ledger = joinLedger(joinLedger(emptyLedger(), "a", 0, 0), "b", 0, 0);
  const left = leaveLedger(ledger, "b", 0.4);
  near(left.credit.credit, 0.4);
  near(left.credit.share, 0.2);
  const { credits } = settleLedger(left.ledger, 1);
  near(credits[0].credit, 1);
  near(credits[0].share, 0.8);
  near(left.credit.share + sum(credits, "share"), 1);
});

test("a task that joins late is credited from where it joined", () => {
  let ledger = joinLedger(emptyLedger(), "a", 0, 0);
  ledger = joinLedger(ledger, "b", 0.3, 300);
  const { credits } = settleLedger(ledger, 1);
  const [a, b] = credits;
  near(a.credit, 1);
  near(b.credit, 0.7);
  assert.equal(b.since, 300);
  near(a.share, 0.3 + 0.35);
  near(b.share, 0.35);
  near(a.share + b.share, 1);
});

test("handing over keeps the total at the time the timer ran", () => {
  let ledger = joinLedger(emptyLedger(), "a", 0, 0);
  ledger = joinLedger(ledger, "b", 0.3, 0);
  const a = leaveLedger(ledger, "a", 0.5);
  const { credits } = settleLedger(a.ledger, 1);
  near(a.credit.credit, 0.5);
  near(credits[0].credit, 0.7);
  near(a.credit.share + credits[0].share, 1);
});

test("everyone stopping early only counts the part that ran", () => {
  let ledger = joinLedger(joinLedger(emptyLedger(), "a", 0, 0), "b", 0, 0);
  const a = leaveLedger(ledger, "a", 0.6);
  const b = leaveLedger(a.ledger, "b", 0.6);
  near(a.credit.share + b.credit.share, 0.6);
  assert.equal(b.ledger.active.length, 0);
});

test("leaving and rejoining does not double count the pomodoro", () => {
  let ledger = joinLedger(joinLedger(emptyLedger(), "a", 0, 0), "b", 0, 0);
  const firstLeave = leaveLedger(ledger, "b", 0.2);
  ledger = joinLedger(firstLeave.ledger, "b", 0.6, 600);
  const { credits } = settleLedger(ledger, 1);
  const b = credits.find((row) => row.taskId === "b");
  near(firstLeave.credit.credit + b.credit, 0.6);
  near(firstLeave.credit.share + sum(credits, "share"), 1);
});

test("a deleted task is dropped without credit and stops sharing", () => {
  let ledger = joinLedger(joinLedger(emptyLedger(), "a", 0, 0), "b", 0, 0);
  ledger = dropFromLedger(ledger, "b");
  const { credits } = settleLedger(ledger, 1);
  assert.equal(credits.length, 1);
  near(credits[0].share, 1);
});

test("joining twice is ignored and stretches shorter than a slot earn nothing", () => {
  let ledger = joinLedger(emptyLedger(), "a", 0.42, 0);
  assert.equal(joinLedger(ledger, "a", 0.8, 5), ledger);
  const left = leaveLedger(ledger, "a", 0.44);
  assert.equal(left.credit, null);
  assert.equal(left.ledger.active.length, 0);
  assert.equal(progressSlot(0.45), 5);
  assert.equal(progressSlot(Number.NaN), 0);
  assert.equal(progressSlot(3), 10);
});
