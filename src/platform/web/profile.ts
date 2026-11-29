import { BrowserStorage, SaveManager, SettingsStore, defaultCoreSettings, type CoreSettings } from "@slu/web-shell";
import type { LogEntry } from "../../sim/Replay";
import type { WorldConfig } from "../../sim/World";
import { defaultEtchings, type EtchingState } from "../../game/Etchings";

/** Persistent profile (GDD §37): one slot, versioned schema, backup on every save (shell SaveManager). */
export interface Profile {
  hundred: Record<number, { rating: number; bestMarks: number }>;
  skips: number;
  /** Stages passed by spending a skip (unlock the next stage like a clear; GDD §18). Additive field, defaulted on load. */
  skipped: number[];
  bestDepth: number;
  bestScore: number;
  dailyRanked: Record<string, { score: number; depth: number }>;
  /** Daily streak (additive; defaulted on load — consecutive UTC days with a finished Daily). */
  dailyStreak: { last: string; count: number } | null;
  /** Validated replay id per Daily day (additive). */
  dailyRuns: Record<string, string>;
  onboarding: { markSuccess: number; detonateSuccess: number; retired: boolean };
  palettes: string[];
  firstLaunchDone: boolean;
  suspended: SuspendedRun | null;
  pendingSubmissions: Array<{ mode: string; seed: string; score: number; depth: number; frames: number; entries: LogEntry[] }>;
  /** Board identity (additive; created on first load). Handle = NAME_A[nameA]-NAME_B[nameB]. */
  playerId: string;
  nameA: number;
  nameB: number;
  /** Etchings (additive; defaulted on load — GDD §21.4). */
  etchings: EtchingState;
}

export interface SuspendedRun {
  config: Omit<WorldConfig, "stage"> & { stageId?: number };
  entries: LogEntry[];
  frame: number;
  hash: string;
  savedAt: string;
}

export const PROFILE_VERSION = 1;

export function defaultProfile(): Profile {
  return {
    hundred: {},
    skips: 3,
    skipped: [],
    bestDepth: 0,
    bestScore: 0,
    dailyRanked: {},
    dailyStreak: null,
    dailyRuns: {},
    onboarding: { markSuccess: 0, detonateSuccess: 0, retired: false },
    palettes: [],
    firstLaunchDone: false,
    suspended: null,
    pendingSubmissions: [],
    playerId: "",
    nameA: 0,
    nameB: 0,
    etchings: defaultEtchings()
  };
}

export interface TesseraSettings extends CoreSettings {
  voiceVolume: number;
  subtitles: boolean;
  reduceFlashes: boolean;
  hintSigils: boolean;
  assistSpeed: boolean;
  highContrast: boolean;
  uiScale: 100 | 125 | 150;
  /** Gamepad action buttons, standard-mapping indices (Settings → Controls). */
  padMark: number;
  padDetonate: number;
  padBlast: number;
}

export const defaultSettings: TesseraSettings = {
  ...defaultCoreSettings,
  vibration: false,
  voiceVolume: 0.9,
  subtitles: true,
  reduceFlashes: false,
  hintSigils: true,
  assistSpeed: false,
  highContrast: false,
  uiScale: 100,
  padMark: 0,
  padDetonate: 2,
  padBlast: 3
};

export class ProfileStore {
  readonly storage = new BrowserStorage("tessera");
  readonly saves = new SaveManager<Profile>(this.storage, "profile", PROFILE_VERSION, {});
  readonly settings = new SettingsStore<TesseraSettings>(this.storage, "settings", { ...defaultSettings });
  data: Profile = defaultProfile();
  notice: string | null = null;

  async load(): Promise<void> {
    try {
      await this.settings.load();
    } catch {
      this.notice = "Settings were reset.";
    }
    try {
      const r = await this.saves.loadWithRecovery();
      this.data = { ...defaultProfile(), ...(r.data ?? {}) };
      if (r.error && r.source !== "primary") this.notice = "Progress restored from a backup.";
    } catch {
      this.data = defaultProfile();
      this.notice = "Progress could not be read; starting fresh.";
    }
  }

  async save(): Promise<void> {
    try {
      await this.saves.save(this.data);
    } catch {
      /* storage full or blocked: keep playing */
    }
  }

  get actOneCleared(): boolean {
    return !!this.data.hundred[10];
  }
}
