import type { SimEvent } from "../sim/Events";
import type { World } from "../sim/World";
import { ACTS } from "../data/hundred";

/**
 * Etchings (GDD §21.4, DECISIONS #90): sixteen techniques, each etched with the moment it was earned.
 * Pure observer of sim events: never touches the sim, score or boards. Every condition is shown to the player
 * (no hidden rules). `tier` is internal bookkeeping only and is never rendered.
 */
export type EtchingId =
  | "first_mark" | "first_ground" | "first_blast" | "iron_break" | "glass_step" | "phase_pair" | "beacon"
  | "chain_100" | "perfect_wave" | "edge_walker" | "last_stand" | "depth_250" | "ascended"
  | "untouched" | "purify" | "daily_clear";

export interface EtchingDef {
  id: EtchingId;
  name: string;
  line: string;
  /** Internal only — never player-facing. */
  tier: "lesson" | "feat" | "vow";
}

export const FULL_CHORD = 7; // one detonation, a full row of kills (TUNING_LOG: placeholder until sweep data)
export const DEEP = 250;

export const ETCHINGS: readonly EtchingDef[] = [
  { id: "first_mark", name: "First Mark", line: "Place a mark.", tier: "lesson" },
  { id: "first_ground", name: "First Ground", line: "Turn a kill into ground.", tier: "lesson" },
  { id: "first_blast", name: "First Blast", line: "Spend a Glyph on a Blast.", tier: "lesson" },
  { id: "iron_break", name: "Iron Break", line: "Bring down an Iron cube.", tier: "lesson" },
  { id: "glass_step", name: "Glass Step", line: "Step off glass before it shatters.", tier: "lesson" },
  { id: "phase_pair", name: "Phase Pair", line: "Kill both Phase twins in one detonation.", tier: "lesson" },
  { id: "beacon", name: "Beacon", line: "Collect a Beacon.", tier: "lesson" },
  { id: "chain_100", name: "Full Chord", line: `Kill ${FULL_CHORD} cubes in one detonation.`, tier: "feat" },
  { id: "perfect_wave", name: "Perfect Wave", line: "Clear a sector without letting a cube escape.", tier: "feat" },
  { id: "edge_walker", name: "Edge Walker", line: "Stand at the edge as the row behind you falls.", tier: "feat" },
  { id: "last_stand", name: "Last Stand", line: "Survive a Last Stand.", tier: "feat" },
  { id: "depth_250", name: "Depth 250", line: `Reach depth ${DEEP} in Endless.`, tier: "feat" },
  { id: "ascended", name: "Ascended", line: "Clear stage 100.", tier: "feat" },
  { id: "untouched", name: "Untouched", line: "Clear every stage of an act without killing a Forbidden cube.", tier: "vow" },
  { id: "purify", name: "Purify", line: "Survive a Last Stand with no Glyphs stored.", tier: "vow" },
  { id: "daily_clear", name: "Daily", line: "Finish a Daily Tessera.", tier: "vow" }
];

export const etchingArt = (id: EtchingId): string => `art/badges_${id}.webp`;

/** Saved moment: enough to re-simulate and replay the earning frame. */
export interface EtchingClip {
  config: Record<string, unknown> & { stageId?: number };
  entries: Array<[number, number, number, number, number, number, number, number]>;
  frame: number;
}

export interface EtchingRecord {
  at: string;
  clip: EtchingClip | null;
}

export interface EtchingState {
  earned: Partial<Record<EtchingId, EtchingRecord>>;
  /** Hundred stage ids cleared without a Forbidden kill (for Untouched). */
  clean: number[];
}

export const defaultEtchings = (): EtchingState => ({ earned: {}, clean: [] });

/** Returns the etchings newly earned by this frame's events (each id at most once). */
export function observe(state: EtchingState, events: readonly SimEvent[], w: World): EtchingId[] {
  const got: EtchingId[] = [];
  const earn = (id: EtchingId): void => {
    if (!state.earned[id] && !got.includes(id)) got.push(id);
  };
  let phaseKills = 0;
  for (const e of events) {
    switch (e.t) {
      case "MarkPlaced":
        earn("first_mark");
        break;
      case "Kill":
        earn("first_ground");
        if (e.type === "iron") earn("iron_break");
        if (e.type === "phase") phaseKills++;
        break;
      case "Blast":
        earn("first_blast");
        break;
      case "Step":
        if (w.grid.get(e.from.x, e.from.z)?.type === "glass") earn("glass_step");
        break;
      case "BeaconCollected":
        earn("beacon");
        break;
      case "Chain":
        if (e.n >= FULL_CHORD) earn("chain_100");
        break;
      case "PerfectSector":
        earn("perfect_wave");
        break;
      case "Crumble":
        if (w.player.z - e.z === 1) earn("edge_walker");
        break;
      case "Purify":
        earn("last_stand");
        if (w.run.glyphs.length === 0) earn("purify");
        break;
      case "StageClear":
        if (e.stage >= 100) earn("ascended");
        if (e.forbiddenKilled === 0 && !state.clean.includes(e.stage)) state.clean.push(e.stage);
        for (const a of ACTS) {
          if (a.act < 2) continue; // Forbidden first appears in Act II
          let all = true;
          for (let s = a.first; s <= a.last; s++) if (!state.clean.includes(s)) all = false;
          if (all) earn("untouched");
        }
        break;
    }
  }
  if (phaseKills >= 2) earn("phase_pair");
  if (w.config.mode === "endless" && w.depthRow >= DEEP) earn("depth_250");
  if (w.config.mode === "daily" && w.ended) earn("daily_clear");
  return got;
}
