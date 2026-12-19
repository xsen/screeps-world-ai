import {
  buildClaimerBody,
  buildCourierBody,
  buildDefenderBody,
  buildEmergencyBody,
  buildHaulerBody,
  buildMinerBody,
  buildPioneerBody,
  buildRcl8MaintainerBody,
  buildUpgraderBody,
  buildWallBuilderBody,
  buildWorkerBody,
  calcBodyCost,
} from "../src/colony/BodyBuilder.ts";
import { SpawnQueue } from "../src/colony/SpawnManager.ts";
import { Priority } from "../src/constants/priorities.ts";
import { describe, expect, it } from "vitest";
import type { SpawnRequest } from "../src/types/spawn.ts";

const BODY_BUILDERS = {
  miner: buildMinerBody,
  hauler: buildHaulerBody,
  worker: buildWorkerBody,
  upgrader: buildUpgraderBody,
  rcl8Maintainer: buildRcl8MaintainerBody,
  wallbuilder: buildWallBuilderBody,
  defender: buildDefenderBody,
  claimer: buildClaimerBody,
  pioneer: buildPioneerBody,
  courier: buildCourierBody,
  emergency: buildEmergencyBody,
} as const;

function request(id: string, priority: number, body: BodyPartConstant[]): SpawnRequest {
  return { id, colony: "1,1", role: "hauler", priority, body };
}

describe("calcBodyCost", () => {
  it("sums the energy each part costs to spawn", () => {
    expect(calcBodyCost(["work", "carry", "move"])).toBe(200);
    expect(calcBodyCost([])).toBe(0);
  });
});

describe("BodyBuilder", () => {
  it("never exceeds the budget or the 50 part cap", () => {
    for (const [role, buildBody] of Object.entries(BODY_BUILDERS)) {
      for (const budget of [0, 40, 50, 100, 300, 900, 1500, 5000, 100_000]) {
        const body = buildBody(budget);
        const cost = calcBodyCost(body);

        expect(body.length, `${role} @ ${budget}`).toBeLessThanOrEqual(50);
        expect(cost, `${role} @ ${budget}`).toBeLessThanOrEqual(budget);
      }
    }
  });

  it("returns an empty body when the colony cannot afford a single part", () => {
    for (const [role, buildBody] of Object.entries(BODY_BUILDERS)) {
      expect(buildBody(5), role).toEqual([]);
    }
  });

  it("caps miner WORK parts at 5 and scales up to 5W 1C 3M", () => {
    const small = buildMinerBody(300);
    const ideal = buildMinerBody(700);
    const large = buildMinerBody(5000);

    expect(calcBodyCost(small)).toBeLessThanOrEqual(300);
    expect(small.filter((p) => p === "work").length).toBe(2);
    expect(ideal.filter((p) => p === "work").length).toBe(5);
    expect(ideal.filter((p) => p === "carry").length).toBe(1);
    expect(ideal.filter((p) => p === "move").length).toBe(3);
    expect(large.filter((p) => p === "work").length).toBe(5);
  });

  it("spends leftover upgrader budget on CARRY+MOVE pairs up to 4 CARRY", () => {
    const at550 = buildUpgraderBody(550);
    expect(calcBodyCost(at550)).toBe(550);
    expect(at550.filter((p) => p === "work").length).toBe(2);
    expect(at550.filter((p) => p === "carry").length).toBe(3);
    expect(at550.filter((p) => p === "move").length).toBe(4);

    const at800 = buildUpgraderBody(800);
    expect(calcBodyCost(at800)).toBe(800);
    expect(at800.filter((p) => p === "work").length).toBe(4);
    expect(at800.filter((p) => p === "carry").length).toBe(3);
    expect(at800.filter((p) => p === "move").length).toBe(5);

    // Large budgets still keep the full 15 WORK cap (carry pairs only top up small ones).
    expect(buildUpgraderBody(10_000).filter((p) => p === "work").length).toBe(15);
  });

  it("uses 2:1 CARRY:MOVE for road haulers and 1:1 offroad", () => {
    const roadHauler = buildHaulerBody(600, true);
    const offroadHauler = buildHaulerBody(600, false);

    expect(roadHauler.filter((p) => p === "carry").length).toBe(8);
    expect(roadHauler.filter((p) => p === "move").length).toBe(4);
    expect(offroadHauler.filter((p) => p === "carry").length).toBe(6);
    expect(offroadHauler.filter((p) => p === "move").length).toBe(6);
  });

  it("caps RCL 1-7 upgrader at 15 WORK and keeps RCL 8 maintainer at 1 WORK", () => {
    const upgrader = buildUpgraderBody(10_000);
    const maintainer = buildRcl8MaintainerBody(10_000);

    expect(upgrader.filter((p) => p === "work").length).toBe(15);
    expect(maintainer.filter((p) => p === "work").length).toBe(1);
    expect(maintainer.filter((p) => p === "carry").length).toBe(4);
  });

  it("spends the whole budget on the emergency body", () => {
    const body = buildEmergencyBody(100);

    expect(calcBodyCost(body)).toBe(100);
    expect(body).toEqual(["move", "carry"]);
  });

  it("caps a huge budget at 50 parts", () => {
    expect(buildWallBuilderBody(100_000).length).toBe(50);
  });

  it("refuses a claimer below the 600 energy CLAIM part plus one move", () => {
    expect(buildClaimerBody(649)).toEqual([]);
    expect(buildClaimerBody(0)).toEqual([]);
  });

  it("builds the cheapest claimer as 1 CLAIM + 1 MOVE at 650 energy", () => {
    expect(buildClaimerBody(650)).toEqual(["claim", "move"]);
    expect(calcBodyCost(buildClaimerBody(650))).toBe(650);
  });

  it("caps claimer MOVE parts at 5 from 850 upward", () => {
    for (const budget of [850, 1500, 100_000]) {
      const body = buildClaimerBody(budget);

      expect(body.filter((p) => p === "claim").length, `claimer @ ${budget}`).toBe(1);
      expect(body.filter((p) => p === "move").length, `claimer @ ${budget}`).toBe(5);
    }
  });

  it("scales the pioneer 1:1:2 offroad unit up to the 50 part cap", () => {
    expect(buildPioneerBody(199)).toEqual([]);
    expect(buildPioneerBody(200)).toEqual(["work", "carry", "move"]);
    expect(buildPioneerBody(250)).toEqual(["work", "carry", "move", "move"]);
    expect(buildPioneerBody(500)).toEqual([
      "work", "carry", "move", "move",
      "work", "carry", "move", "move",
    ]);

    const large = buildPioneerBody(100_000);

    expect(large.length).toBe(48);
    expect(large.filter((p) => p === "work").length).toBe(12);
    expect(large.filter((p) => p === "carry").length).toBe(12);
    expect(large.filter((p) => p === "move").length).toBe(24);
    expect(calcBodyCost(large)).toBeLessThanOrEqual(100_000);
  });

  it("keeps the courier at a 1:1 CARRY:MOVE ratio and scales up to 50 parts (1250 carry)", () => {
    const courier = buildCourierBody(600);

    expect(courier).toEqual(buildHaulerBody(600, false));
    expect(courier.filter((p) => p === "carry").length).toBe(6);
    expect(courier.filter((p) => p === "move").length).toBe(6);

    const largeCourier = buildCourierBody(10_000);
    expect(largeCourier.filter((p) => p === "carry").length).toBe(25);
    expect(largeCourier.filter((p) => p === "move").length).toBe(25);
    expect(calcBodyCost(largeCourier)).toBe(2500);
  });

  it("keeps small RCL 1-2 defenders at a 1:1 MOVE:ATTACK ratio below 670 energy", () => {
    const small300 = buildDefenderBody(300);
    const small550 = buildDefenderBody(550);

    expect(small300.filter((p) => p === "move").length).toBe(2);
    expect(small300.filter((p) => p === "attack").length).toBe(2);
    expect(small550.filter((p) => p === "move").length).toBe(4);
    expect(small550.filter((p) => p === "attack").length).toBe(4);
  });
});

describe("SpawnQueue", () => {
  it("picks the highest priority request the colony can afford", () => {
    const queue = new SpawnQueue();
    queue.enqueue(request("worker", Priority.BUILD, ["work", "carry", "move"]));
    queue.enqueue(request("recovery", Priority.EMERGENCY, ["move", "carry"]));

    const picked = queue.popNextAffordable("1,1", 1000, 1000);

    expect(picked?.id).toBe("recovery");
  });

  it("removes the request it pops", () => {
    const queue = new SpawnQueue();
    queue.enqueue(request("only", Priority.HARVEST, ["move", "carry"]));

    expect(queue.popNextAffordable("1,1", 1000, 1000)?.id).toBe("only");
    expect(queue.popNextAffordable("1,1", 1000, 1000)).toBeUndefined();
    expect(queue.getForColony("1,1")).toEqual([]);
  });

  it("skips requests the colony has no energy for", () => {
    const queue = new SpawnQueue();
    queue.enqueue(request("expensive", Priority.HARVEST, ["work", "work", "carry", "move"]));

    expect(queue.popNextAffordable("1,1", 100, 1000)).toBeUndefined();
    expect(queue.popNextAffordable("1,1", 300, 1000)?.id).toBe("expensive");
  });

  it("skips bodies that could never fit the colony's capacity", () => {
    const queue = new SpawnQueue();
    queue.enqueue(request("tooBig", Priority.EMERGENCY, ["work", "work", "work", "carry", "move"]));

    expect(queue.popNextAffordable("1,1", 1000, 300)).toBeUndefined();
  });

  it("ignores requests belonging to another colony", () => {
    const queue = new SpawnQueue();
    queue.enqueue({ id: "other", colony: "9,9", role: "hauler", priority: Priority.EMERGENCY, body: ["move"] });

    expect(queue.popNextAffordable("1,1", 1000, 1000)).toBeUndefined();
    expect(queue.getForColony("9,9").map((req) => req.id)).toEqual(["other"]);
  });

  it("prefers the cheapest body while in emergency mode", () => {
    const queue = new SpawnQueue();
    queue.enqueue(request("big", Priority.HAUL_SPAWN, ["carry", "carry", "move", "move"]));
    queue.enqueue(request("small", Priority.HAUL_SPAWN, ["move", "carry"]));

    expect(queue.popNextAffordable("1,1", 1000, 1000, true)?.id).toBe("small");
  });

  it("spends the energy bank when not in emergency mode", () => {
    const queue = new SpawnQueue();
    queue.enqueue(request("small", Priority.HAUL_SPAWN, ["move", "carry"]));
    queue.enqueue(request("big", Priority.HAUL_SPAWN, ["carry", "carry", "move", "move"]));

    expect(queue.popNextAffordable("1,1", 1000, 1000)?.id).toBe("big");
  });

  it("sorts a colony's requests by priority", () => {
    const queue = new SpawnQueue();
    queue.enqueue(request("low", Priority.UPGRADE, ["move"]));
    queue.enqueue(request("high", Priority.SURVIVAL, ["move"]));

    expect(queue.getForColony("1,1").map((req) => req.id)).toEqual(["high", "low"]);
  });
});
