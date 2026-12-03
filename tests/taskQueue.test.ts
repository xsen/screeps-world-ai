import { extractCapabilities, meetsCapabilities } from "../src/tasks/CapabilityMatcher.ts";
import { TaskQueue } from "../src/tasks/TaskQueue.ts";
import { describe, expect, it } from "vitest";
import type { TaskDescriptor } from "../src/types/task.ts";
import type { TaskProfile } from "../src/tasks/TaskQueue.ts";

type BodyDefinition = readonly { type: BodyPartConstant; hits?: number }[];

function makeTask(id: string, overrides: Partial<TaskDescriptor> = {}): TaskDescriptor {
  return {
    id,
    type: "harvest",
    scope: "colony",
    room: "1,1",
    priority: 70,
    requiredCap: { work: 1, carry: 1 },
    createdAt: 100,
    ...overrides,
  };
}

function makeProfile(overrides: Partial<TaskProfile> = {}): TaskProfile {
  return {
    role: "miner",
    room: "1,1",
    caps: { work: 2, carry: 2, move: 4 },
    ...overrides,
  };
}

describe("extractCapabilities", () => {
  it("counts every live body part", () => {
    const body: BodyDefinition = [
      { type: "work", hits: 100 },
      { type: "work", hits: 50 },
      { type: "carry", hits: 100 },
      { type: "move", hits: 100 },
    ];

    expect(extractCapabilities(body)).toEqual({
      move: 1,
      work: 2,
      carry: 1,
      attack: 0,
      ranged_attack: 0,
      tough: 0,
      heal: 0,
      claim: 0,
    });
  });

  it("ignores parts that have been chewed through", () => {
    const body: BodyDefinition = [
      { type: "work", hits: 100 },
      { type: "work", hits: 0 },
      { type: "attack", hits: 0 },
    ];

    const caps = extractCapabilities(body);

    expect(caps.work).toBe(1);
    expect(caps.attack).toBe(0);
  });

  it("counts parts whose hits are not reported", () => {
    expect(extractCapabilities([{ type: "carry" }]).carry).toBe(1);
  });
});

describe("meetsCapabilities", () => {
  it("accepts an empty requirement", () => {
    expect(meetsCapabilities({}, {})).toBe(true);
  });

  it("treats requirements as lower bounds", () => {
    expect(meetsCapabilities({ work: 3, carry: 2 }, { work: 2, carry: 2 })).toBe(true);
    expect(meetsCapabilities({ work: 1, carry: 4 }, { work: 2, carry: 2 })).toBe(false);
  });

  it("counts unknown parts as zero", () => {
    expect(meetsCapabilities({ work: 2 }, { work: 2, attack: 1 })).toBe(false);
  });
});

describe("TaskQueue scoring", () => {
  it("rejects a creep that lacks the required parts", () => {
    const queue = new TaskQueue();
    const task = makeTask("t1");

    expect(queue.scoreTask(task, makeProfile({ caps: { work: 1 } }), 100)).toBeNull();
  });

  it("reserves a strictRole task for its preferred role", () => {
    const queue = new TaskQueue();
    const task = makeTask("t2", { preferredRole: "miner", strictRole: true });

    expect(queue.scoreTask(task, makeProfile({ role: "hauler" }), 100)).toBeNull();
    expect(queue.scoreTask(task, makeProfile({ role: "miner" }), 100)).not.toBeNull();
  });

  it("scores a same-room task at priority plus the room bonus", () => {
    const queue = new TaskQueue();
    const task = makeTask("t3");

    expect(queue.scoreTask(task, makeProfile(), 100)).toBe(80);
  });

  it("rejects cross-room colony tasks and penalises cross-room operations", () => {
    const queue = new TaskQueue();
    const colonyTask = makeTask("t4-col", { room: "5,5", scope: "colony" });
    const opTask = makeTask("t4-op", { room: "5,5", scope: "operation" });

    expect(queue.scoreTask(colonyTask, makeProfile(), 100)).toBeNull();
    expect(queue.scoreTask(opTask, makeProfile(), 100)).toBe(55);
  });

  it("rewards a matching preferred role", () => {
    const queue = new TaskQueue();
    const matched = makeTask("t5", { preferredRole: "miner" });
    const mismatched = makeTask("t6", { preferredRole: "hauler" });
    const profile = makeProfile();

    expect(queue.scoreTask(matched, profile, 100)).toBe(queue.scoreTask(mismatched, profile, 100)! + 15);
  });

  it("ages a task up to the starvation cap", () => {
    const queue = new TaskQueue();
    const fresh = makeTask("t7", { createdAt: 99 });
    const starving = makeTask("t8", { createdAt: 50 });
    const profile = makeProfile();

    expect(queue.scoreTask(fresh, profile, 100)).toBe(81);
    expect(queue.scoreTask(starving, profile, 100)).toBe(100);
  });
});

describe("TaskQueue assignment", () => {
  it("keeps one task per creep and one creep per task", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("t1"));
    queue.upsert(makeTask("t2"));

    queue.assign("t1", "creep-a", 100);
    queue.assign("t2", "creep-a", 101);

    expect(queue.getTaskForCreep("creep-a")?.id).toBe("t2");
    expect(queue.getAssignedCreep("t1")).toBeUndefined();
    expect(queue.getAssignedAt("t2")).toBe(101);
  });

  it("frees a task without dropping it", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("t1"));
    queue.assign("t1", "creep-a", 100);
    queue.unassign("t1");

    expect(queue.getAssignedCreep("t1")).toBeUndefined();
    expect(queue.getTaskForCreep("creep-a")).toBeUndefined();
    expect(queue.get("t1")).toBeDefined();
  });

  it("hands the highest-scoring free task to a profile", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("low", { priority: 40 }));
    queue.upsert(makeTask("high", { priority: 75 }));

    expect(queue.findBestTask(makeProfile(), 100)?.id).toBe("high");
  });

  it("skips tasks that are already taken", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("high", { priority: 75 }));
    queue.upsert(makeTask("low", { priority: 40 }));
    queue.assign("high", "other-creep", 100);

    expect(queue.findBestTask(makeProfile(), 100)?.id).toBe("low");
  });

  it("counts free and held tasks per room", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("a"));
    queue.upsert(makeTask("b"));
    queue.upsert(makeTask("c", { room: "9,9" }));
    queue.assign("a", "creep-a", 100);

    expect(queue.getRoomCounts("1,1")).toEqual({ available: 1, assigned: 1 });
    expect(queue.getRoomCounts("9,9")).toEqual({ available: 1, assigned: 0 });
  });
});

describe("TaskQueue cleanup", () => {
  it("drops expired tasks and frees the ones their creep died for", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("expired", { expiresAt: 100 }));
    queue.upsert(makeTask("held"));
    queue.upsert(makeTask("open"));
    queue.assign("held", "dead-creep", 90);

    const result = queue.cleanup(new Set(["creep-a"]), 100);

    expect(result.expired).toEqual(["expired"]);
    expect(result.freed).toEqual(["held"]);
    expect(queue.get("expired")).toBeUndefined();
    expect(queue.getAssignedCreep("held")).toBeUndefined();
    expect(queue.get("held")).toBeDefined();
    expect(queue.get("open")).toBeDefined();
  });

  it("keeps tasks that are still valid and still held", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("alive", { expiresAt: 500 }));
    queue.assign("alive", "creep-a", 90);

    const result = queue.cleanup(new Set(["creep-a"]), 100);

    expect(result).toEqual({ freed: [], expired: [] });
    expect(queue.getAssignedCreep("alive")).toBe("creep-a");
  });

  it("prunes stale tasks only within matching room and scope", () => {
    const queue = new TaskQueue();
    queue.upsert(makeTask("r1-keep", { room: "W1N1", scope: "colony" }));
    queue.upsert(makeTask("r1-stale", { room: "W1N1", scope: "colony" }));
    queue.upsert(makeTask("r1-op", { room: "W1N1", scope: "operation" }));
    queue.upsert(makeTask("r2-other", { room: "W2N2", scope: "colony" }));

    const removed = queue.pruneRoomScopeTasks("W1N1", "colony", new Set(["r1-keep"]));

    expect(removed).toBe(1);
    expect(queue.get("r1-keep")).toBeDefined();
    expect(queue.get("r1-stale")).toBeUndefined();
    expect(queue.get("r1-op")).toBeDefined();
    expect(queue.get("r2-other")).toBeDefined();
  });
});
