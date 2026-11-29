import { describe, expect, it } from "vitest";
import { World } from "../src/sim/World";
import { observe, defaultEtchings, FULL_CHORD } from "../src/game/Etchings";
import type { SimEvent } from "../src/sim/Events";

describe("etchings", () => {
  const w = new World({ mode: "endless", seed: "etch" });
  it("earns each etching once, from events only", () => {
    const st = defaultEtchings();
    const ev: SimEvent[] = [{ t: "MarkPlaced", x: 3, z: 2, void: false, onForbidden: false }];
    expect(observe(st, ev, w)).toEqual(["first_mark"]);
    st.earned.first_mark = { at: "", clip: null };
    expect(observe(st, ev, w)).toEqual([]);
  });
  it("phase pair needs both twins in one batch; full chord needs a long chain", () => {
    const st = defaultEtchings();
    const kill = (id: number): SimEvent => ({ t: "Kill", id, type: "phase", x: 0, z: 0, chain: 2, index: 0, blast: false, points: 0 });
    expect(observe(st, [kill(1)], w)).not.toContain("phase_pair");
    expect(observe(st, [kill(1), kill(2)], w)).toContain("phase_pair");
    expect(observe(st, [{ t: "Chain", n: FULL_CHORD - 1, points: 0, x: 0, z: 0 }], w)).not.toContain("chain_100");
    expect(observe(st, [{ t: "Chain", n: FULL_CHORD, points: 0, x: 0, z: 0 }], w)).toContain("chain_100");
  });
  it("untouched requires a whole act cleared clean", () => {
    const st = defaultEtchings();
    for (let s = 11; s < 25; s++) expect(observe(st, [{ t: "StageClear", stage: s, marks: 1, forbiddenKilled: 0 }], w)).not.toContain("untouched");
    expect(observe(st, [{ t: "StageClear", stage: 25, marks: 1, forbiddenKilled: 0 }], w)).toContain("untouched");
  });
});
