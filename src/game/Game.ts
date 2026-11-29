import { World, type WorldConfig } from "../sim/World";
import { composeName, fetchBoard, fetchRun, fetchTopRun, newIdentity, submit, NAME_A, NAME_B, type BoardRow, type RunRow, type SubmitResult } from "../platform/web/leaderboard";
import { dailyDay, dailyIndex, fmtCountdown, msToNextDaily, nextStreak, shareText, silhouette, traceRun, RUN_ID } from "../share/daily";
import { basicCards, cardBody, cubeCards, type HowToCard } from "../ui/HowToPlay";
import { InputRecorder, InputPlayer, resimulate } from "../sim/Replay";
import { NO_INPUT, type FrameInput } from "../sim/types";
import type { SimEvent } from "../sim/Events";
import { STAGES, stageById, ACTS, FINALE } from "../data/hundred";
import { runeById, type RuneId } from "../data/runes";
import { TUNING } from "../data/tuning";
import { WorldView } from "../render/three/View";
import type { SkyKind } from "../render/three/Scene";
import { ETCHINGS, etchingArt, observe as observeEtchings, type EtchingId, type EtchingClip } from "./Etchings";
import { Devices } from "../input/Devices";
import { AudioEngine } from "../audio/Engine";
import { Music } from "../audio/Music";
import { Sfx } from "../audio/Sfx";
import { Ui, type MenuItem } from "../ui/Ui";
import { ProfileStore, type TesseraSettings } from "../platform/web/profile";
import { BrowserHaptics, BrowserShare } from "@slu/web-shell";
import { renderShareCard, canvasToFile } from "../ui/ShareCard";
import { Bot, type BotLevel } from "../dev/bot";

export type Phase = "boot" | "title" | "menu" | "playing" | "paused" | "runes" | "replay" | "results";

/** Solver witnesses, lazily loaded only when hint sigils are needed. */
const WITNESSES = import.meta.glob("../../tests/witness/*.json");

/** Watch a solution (DECISIONS #89): half speed by default, each mark previewed ~0.5 s ahead, a beat after each kill. */
const WATCH = { speed: 0.5, leadFrames: 30, holdAfterKill: 0.45 };

const LINES = { tessera: "Tessera.", beautiful: "Beautiful.", holdOn: "Hold on.", purified: "Purified.", again: "Again.", noPath: "No path remains." } as const;

/**
 * Mobile vibration only; gamepad rumble comes from the Feel Kit impact bundles (weak/strong 0 here).
 * Detonation feel: a single kill is a 10 ms tick (tessera.feel.vibrateKillMs), a Blast a strong 150 ms pulse.
 */
const HAPTICS = {
  kill: { mobile: 10, duration: 10, weak: 0, strong: 0 },
  chain: { mobile: 24, duration: 24, weak: 0, strong: 0 },
  blast: { mobile: [150], duration: 150, weak: 0, strong: 0 },
  crush: { mobile: 180, duration: 180, weak: 0, strong: 0 },
  crumble: { mobile: 400, duration: 400, weak: 0, strong: 0 }
};

export interface UrlFlags {
  stage: number | null;
  sector: number | null;
  seed: string | null;
  quick: boolean;
  daily: string | null;
  playtest: boolean;
  headless: boolean;
}

export function readFlags(search: string): UrlFlags {
  const q = new URLSearchParams(search);
  const num = (k: string) => (q.has(k) ? Number(q.get(k)) : null);
  return { stage: num("stage"), sector: num("sector"), seed: q.get("seed"), quick: q.has("quick"), daily: q.get("daily"), playtest: q.has("playtest"), headless: q.has("headless") };
}

type PadAction = "padMark" | "padDetonate" | "padBlast";
/** Standard-mapping button names (Xbox labels; PlayStation in brackets). */
export function padButtonName(i: number): string {
  return ["A (✕)", "B (○)", "X (□)", "Y (△)", "LB (L1)", "RB (R1)", "LT (L2)", "RT (R2)", "View", "Menu", "L3", "R3"][i] ?? `Button ${i}`;
}

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Owns the loop and the screen flow (GDD §20). The sim is stepped at a fixed 60 Hz; render interpolates. */
export class Game {
  phase: Phase = "boot";
  world: World | null = null;
  readonly view: WorldView;
  readonly devices: Devices;
  readonly audio = new AudioEngine();
  readonly music: Music;
  readonly sfx: Sfx;
  readonly ui: Ui;
  readonly profile = new ProfileStore();
  readonly haptics = new BrowserHaptics(HAPTICS);
  readonly recorder = new InputRecorder();
  private acc = 0;
  private last = 0;
  private alpha = 0;
  private config: WorldConfig | null = null;
  private replay: { world: World; player: InputPlayer; end: number; speed: number; acc: number; cause: string; link?: RunRow; watch?: boolean; hold?: number; etch?: EtchingId } | null = null;
  /** Etchings earned this run, awaiting their clip (finalized when the run ends or is left). */
  private etchPending: Array<{ id: EtchingId; frame: number }> = [];
  private runEtched: EtchingId[] = [];
  private pendingPick = -1;
  private formationsSeen = 0;
  private ranked = false;
  private fps = { frames: 0, t: 0, value: 0, worst: 0 };
  private bot: Bot | null = null;
  private stepsThisRun = 0;
  touch = false;
  private vibration = false;
  readonly flags: UrlFlags;
  /** Paused externally for deterministic stepping (window.__GAME.stepFrames). */
  manual = false;
  /** Dev/evidence: the realtime loop stops rendering; `__GAME.advance()` renders instead. */
  viewFrozen = false;
  /** Dev/E2E: drive the live run from an input log (same path as devices). */
  scripted: InputPlayer | null = null;
  get hasBot(): boolean {
    return this.bot !== null;
  }
  lastEvents: SimEvent[] = [];
  /** Every cell the run has held ground on (share card silhouette; presentation-side). */
  trail = new Map<number, { x: number; z: number; start?: boolean }>();
  private readonly sharer = new BrowserShare();

  constructor(canvas: HTMLCanvasElement, uiRoot: HTMLElement, flags: UrlFlags) {
    this.flags = flags;
    this.touch = matchMedia("(pointer: coarse)").matches;
    this.view = new WorldView(canvas, this.touch);
    this.ui = new Ui(uiRoot);
    this.music = new Music(this.audio);
    this.sfx = new Sfx(this.audio);
    this.ui.onNav = (k) => this.sfx.ui(k);
    this.devices = new Devices(canvas, {
      pick: (x, y) => this.view.pick(x, y),
      player: () => (this.world ? { x: this.world.player.x, z: this.world.player.z, facing: this.world.player.facing } : { x: 3, z: 1, facing: 1 }),
      reach: () => this.world?.reach ?? TUNING.reach.radius
    });
    this.devices.enabled = false;
    this.devices.onPause = () => this.togglePause();
    this.devices.onAny = (f) => {
      const touch = f === "touch";
      if (touch !== this.touch) {
        this.touch = touch;
        this.ui.showHud(this.phase === "playing", this.touch);
      }
    };
    this.ui.detBtn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this.devices.pressDetonate();
    });
    this.ui.onGlyph = (i) => this.devices.pressPick(i);
    this.ui.blastBtn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this.devices.pressBlast();
    });
    window.addEventListener("resize", () => this.resize());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.suspend();
        if (this.phase === "playing") this.pause();
      }
    });
    window.addEventListener("pagehide", () => this.suspend());
    window.addEventListener("gamepaddisconnected", () => {
      if (this.phase === "playing") this.pause();
    });
    window.addEventListener("blur", () => {
      if (this.phase === "playing" && !this.flags.headless && !this.manual) this.pause();
    });
    this.resize();
  }

  async boot(): Promise<void> {
    await this.profile.load();
    this.applySettings(this.profile.settings.snapshot());
    this.profile.settings.events.on("changed", (s) => this.applySettings(s));
    if (this.profile.notice) this.ui.notice(this.profile.notice);
    if (!this.profile.data.playerId) {
      Object.assign(this.profile.data, newIdentity());
      void this.profile.save();
    }
    window.addEventListener("online", () => void this.flushSubmissions());
    void this.flushSubmissions();
    // idle world behind the title: the slab floats in the fog
    this.world = new World({ mode: "sandbox", seed: 1 });
    this.view.attach(this.world);
    this.loop();
    const f = this.flags;
    const unlockOnGesture = () => this.audio.unlock();
    window.addEventListener("pointerdown", unlockOnGesture, { once: true });
    window.addEventListener("keydown", unlockOnGesture, { once: true });
    const qs = new URLSearchParams(location.search);
    const route = /^\/(r|d)\/([0-9a-z]+)\/?$/.exec(location.pathname) ?? (qs.get("r") ? [null, "r", qs.get("r")!] : qs.get("d") ? [null, "d", qs.get("d")!] : null);
    if (route) {
      this.audio.unlock();
      if (route[1] === "r") void this.openReplayLink(route[2]!);
      else {
        const n = Number(route[2]);
        const day = Number.isInteger(n) && n >= 1 ? dailyDay(n) : utcDay();
        this.startDaily(day <= utcDay() ? day : utcDay());
      }
      return;
    }
    if (f.quick || f.stage || f.sector || f.daily) {
      if (f.stage) this.startStage(f.stage);
      else if (f.daily) this.startDaily(f.daily, false);
      else this.startEndless(f.sector ?? 1, f.seed ?? undefined);
      return;
    }
    this.showTitle();
  }

  private applySettings(s: TesseraSettings): void {
    this.audio.setVolumes({ master: s.masterVolume, music: s.musicVolume, sfx: s.sfxVolume, voice: s.voiceVolume, ui: s.uiVolume, muted: s.muted });
    this.view.configure({ reducedMotion: s.reducedMotion, reduceFlashes: s.reduceFlashes, shake: s.screenShake, ghosts: s.hintSigils && !this.profile.data.onboarding.retired, vibration: s.vibration });
    this.vibration = s.vibration;
    if (s.vibration) this.haptics.setEnabled(true);
    this.ui.setScale(s.uiScale);
    this.devices.padBindings = { mark: s.padMark, detonate: s.padDetonate, blast: s.padBlast };
    document.body.classList.toggle("hc", s.highContrast);
  }

  private resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.view.scene.resize(w, h);
    this.view.feel.portrait = h > w;
  }

  // ───────────────────────────────── loop ─────────────────────────────────

  private loop = (): void => {
    const now = performance.now();
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    this.tick(dt);
    if (this.flags.headless) window.setTimeout(this.loop, 16);
    else requestAnimationFrame(this.loop);
  };

  private tick(dt: number): void {
    this.ui.pollPad();
    if (this.phase === "runes" && this.bot && !this.manual) this.pickRune(0);
    if (this.phase === "playing" && this.world && !this.manual) {
      this.acc += dt;
      let steps = 0;
      while (this.acc >= 1 / 60 && steps < 6) {
        this.acc -= 1 / 60;
        this.stepOnce();
        steps++;
        if (this.phase !== "playing") break;
      }
      if (steps === 6) this.acc = 0;
      this.alpha = Math.max(0, Math.min(1, this.acc * 60));
    } else if (this.phase === "replay") this.stepReplay(dt);
    this.view.cursor = this.phase === "playing" ? this.devices.visibleCursor() : null;
    this.view.feel.orbit = this.phase === "title" || this.phase === "results"; // slow drift, never in play
    if (!this.viewFrozen) this.view.frame(this.phase === "playing" ? this.alpha : 0, dt);
    const w = this.phase === "replay" ? this.replay?.world : this.world;
    if (w && (this.phase === "playing" || this.phase === "replay")) {
      this.music.update({ frame: w.frame, alpha: this.alpha, tick: w.tick, f: w.f, tickLen: w.tickLen, formationsSeen: this.formationsSeen, groundRows: this.groundRows(w), ground: w.connected().length, lastStand: w.lastStand.active });
      this.updateHud(w);
    }
    this.sampleFps(dt);
  }

  /** One fixed sim step with the live input (or the bot's). */
  stepOnce(): void {
    const w = this.world;
    if (!w) return;
    let input: FrameInput = this.scripted ? this.scripted.next(w.frame) : this.bot ? this.bot.think(w) : this.devices.frame();
    if (this.pendingPick >= 0) {
      input = { ...input, pick: this.pendingPick };
      this.pendingPick = -1;
    }
    this.recorder.record(w.frame, input);
    w.step(input);
    this.stepGhost(w.frame);
    this.stepsThisRun++;
    const events = w.events.drain();
    this.lastEvents = events;
    this.onEvents(events, w);
    if (!this.bot && !this.scripted) this.etch(events, w);
    if (w.runeOffers && this.phase === "playing") this.openRunes();
    if (w.ended) this.onRunEnded();
  }

  // ───────────────────────────────── ghost (brief §3.3) ─────────────────────────────────
  /** A validated run raced as a ghost; armed for the next Daily of its seed. Off unless the player chooses it. */
  private ghostSrc: RunRow | null = null;
  private ghost: { world: World; player: InputPlayer } | null = null;

  private stepGhost(frame: number): void {
    const g = this.ghost;
    if (!g) return;
    while (g.world.frame < frame && !g.world.ended) {
      g.world.step(g.player.next(g.world.frame));
      g.world.events.drain();
    }
  }

  private armGhost(config: WorldConfig): void {
    const src = this.ghostSrc;
    this.ghost = null;
    if (src && config.mode === "daily" && config.seed === src.seed) this.ghost = { world: new World({ mode: "daily", seed: src.seed }), player: new InputPlayer(src.entries) };
    this.view.ghostWorld = this.ghost?.world ?? null;
  }

  private onEvents(events: SimEvent[], w: World): void {
    this.view.handle(events);
    this.sfx.handle(events, { frame: w.frame, alpha: this.alpha, f: w.f, tickLen: w.tickLen });
    const s = this.profile.settings.snapshot();
    for (const e of events) {
      if (e.t === "TileRise") this.trail.set(e.z * 8 + e.x, { x: e.x, z: e.z });
      if (e.t === "Announce") {
        this.ui.subtitle(LINES[e.line], s.subtitles, e.line === "again");
      } else if (e.t === "CubeSpawn" && e.id && events.indexOf(e) === events.findIndex((x) => x.t === "CubeSpawn")) this.formationsSeen++;
      else if (e.t === "Kill") this.buzz(e.chain >= 3 ? "chain" : "kill");
      else if (e.t === "Chain") this.music.onChain();
      else if (e.t === "Blast") this.buzz("blast");
      else if (e.t === "Crush") this.buzz("crush");
      else if (e.t === "Crumble") this.buzz("crumble");
      else if (e.t === "MarkPlaced") this.profile.data.onboarding.markSuccess++;
      else if (e.t === "Detonate" && e.marks > 0) this.profile.data.onboarding.detonateSuccess++;
      else if (e.t === "SectorStart" && e.sector > 1) this.music.resetClock();
      else if (e.t === "ChamberStart") {
        this.music.setState("chamber");
        this.view.scene.setSky("puzzle");
      } else if (e.t === "ChamberEnd") {
        this.music.setState("play");
        this.view.scene.setSky(this.baseSky());
      }
    }
    const ob = this.profile.data.onboarding;
    if (!ob.retired && ob.markSuccess >= 2 * TUNING.onboarding.ghostRetireSuccesses && ob.detonateSuccess >= TUNING.onboarding.ghostRetireSuccesses && this.world?.config.stage && this.world.config.stage.id > 3) {
      ob.retired = true;
    }
  }

  // ───────────────────────────────── etchings (GDD §21.4) ─────────────────────────────────
  private etch(events: readonly SimEvent[], w: World): void {
    const st = this.profile.data.etchings;
    const got = observeEtchings(st, events, w);
    for (const id of got) {
      st.earned[id] = { at: new Date().toISOString(), clip: null };
      this.etchPending.push({ id, frame: w.frame });
      this.runEtched.push(id);
      const def = ETCHINGS.find((d) => d.id === id)!;
      this.ui.etched(def.name, etchingArt(id));
    }
    if (got.length) void this.profile.save();
  }

  /** Attach each pending etching's moment: config + the input log up to 1 s after the earning frame. */
  private finalizeEtchings(): void {
    if (!this.etchPending.length || !this.config) return;
    const { stage, ...rest } = this.config;
    for (const p of this.etchPending) {
      const rec = this.profile.data.etchings.earned[p.id];
      if (!rec) continue;
      const clip: EtchingClip = { config: { ...rest, stageId: stage?.id }, entries: this.recorder.entries.filter((e) => e[0] <= p.frame + 60), frame: p.frame };
      rec.clip = clip;
    }
    this.etchPending = [];
    void this.profile.save();
  }

  showEtchings(focusId?: EtchingId): void {
    this.finalizeEtchings();
    this.phase = "menu";
    const earned = this.profile.data.etchings.earned;
    const n = ETCHINGS.filter((d) => earned[d.id]).length;
    this.ui.show({
      id: "etchings",
      title: "ETCHINGS",
      subtitle: `${n} / ${ETCHINGS.length}`,
      layout: "grid",
      className: "t-etchings",
      items: ETCHINGS.map((d) => ({ id: d.id, label: `<span class="t-medal${earned[d.id] ? " on" : ""}"><img src="${etchingArt(d.id)}" alt="" draggable="false"></span><span class="n">${d.name}</span>` })),
      onPick: (id) => this.showEtching(id as EtchingId),
      onBack: () => this.showMenu()
    });
    if (focusId) this.ui.setFocus(ETCHINGS.findIndex((d) => d.id === focusId));
  }

  private showEtching(id: EtchingId): void {
    const def = ETCHINGS.find((d) => d.id === id)!;
    const rec = this.profile.data.etchings.earned[id];
    const when = rec ? new Date(rec.at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
    this.ui.show({
      id: "etching",
      title: def.name.toUpperCase(),
      className: "t-etching",
      body: `<span class="t-medal big${rec ? " on" : ""}"><img src="${etchingArt(id)}" alt="" draggable="false"></span><p class="t-etch-line">${def.line}</p>${rec ? `<div class="t-sub">Etched ${when}</div>` : `<div class="t-sub">Not yet etched</div>`}`,
      items: [...(rec?.clip ? [{ id: "watch", label: "Watch the moment" }] : []), { id: "back", label: "Back" }],
      onPick: (k) => (k === "watch" ? this.watchEtching(id) : this.showEtchings(id)),
      onBack: () => this.showEtchings(id)
    });
  }

  /** Re-simulates the run and plays the 3 s before the etching and 1 s after, at full speed. */
  private watchEtching(id: EtchingId): void {
    const clip = this.profile.data.etchings.earned[id]?.clip;
    if (!clip) return;
    const stage = clip.config.stageId ? stageById(clip.config.stageId) : undefined;
    const cfg = { ...(clip.config as unknown as WorldConfig), stage };
    let rw: World;
    try {
      rw = resimulate(cfg, clip.entries, Math.max(0, clip.frame - 180));
    } catch {
      return;
    }
    rw.events.drain();
    this.view.attach(rw);
    this.view.scene.setSky((stage?.id ?? 0) >= FINALE.first ? "finale" : "void");
    this.replay = { world: rw, player: new InputPlayer(clip.entries.filter((e) => e[0] >= rw.frame)), end: clip.frame + 60, speed: 1, acc: 0, cause: "", etch: id };
    this.phase = "replay";
    this.replayLast = 0;
    this.ui.showHud(false, false);
    const def = ETCHINGS.find((d) => d.id === id)!;
    this.ui.show({ id: "etch-watch", className: "clear bottom", body: `<div class="why">${def.name}</div>`, items: [{ id: "back", label: "Back" }], onPick: () => this.skipReplay(), onBack: () => this.skipReplay() });
  }

  private buzz(id: keyof typeof HAPTICS): void {
    if (this.vibration) this.haptics.pulse(id);
  }

  private groundRows(w: World): number {
    const rows = new Set(w.connected().map((t) => t.z));
    return rows.size;
  }

  private updateHud(w: World): void {
    const mode = w.config.mode;
    const depth = Math.max(0, w.depthRow);
    const sector = mode === "hundred" ? `${String(w.config.stage?.id ?? 0).padStart(3, "0")} · ${w.config.stage?.name.toUpperCase() ?? ""}` : `SECTOR ${w.sector} · DEPTH ${depth}`;
    this.ui.setHud({ sector, score: w.score.total, runes: w.run.runes.map((r) => runeById(r).glyph), glyphs: w.run.glyphs.length, objective: this.objectiveLine(w) });
    this.ui.chamber(w.chamber ? { marksLeft: w.chamber.def.marks - w.marks.count, armed: w.chamber.armed } : null);
    if (this.flags.playtest) {
      const fair = w.lastFairness ? `${w.lastFairness.id} ${w.lastFairness.reason} ×${w.lastFairness.attempts}` : "-";
      this.ui.overlay(`fps ${this.fps.value.toFixed(0)} (worst ${this.fps.worst.toFixed(1)} ms)\nframe ${w.frame} tick ${w.tick}.${w.f}/${w.tickLen}\ncubes ${w.cubes.count} ground ${w.connected().length}\ncrumble ${w.crumble.counter}/${w.crumbleInterval()}\nfair ${fair}\nhash ${w.stateHash().slice(0, 8)}`);
    }
  }

  /** The stage objective, always on screen in the Hundred (DECISIONS #84). */
  private objectiveLine(w: World): string {
    const o = w.config.mode === "hundred" ? w.config.stage?.objective : undefined;
    if (!o || w.outcome) return "";
    if (o.type === "exit") {
      const rows = Math.max(0, o.z - w.player.z);
      return rows ? `▲ REACH THE LIGHT · ${rows} ${rows === 1 ? "ROW" : "ROWS"}` : "▲ REACH THE LIGHT";
    }
    if (o.type === "clear") return `STANDARDS LEFT · ${w.standardsLeft()}`;
    return `HOLD · ${Math.max(0, o.ticks - w.tick)}`;
  }

  private sampleFps(dt: number): void {
    this.fps.frames++;
    this.fps.t += dt;
    this.fps.worst = Math.max(this.fps.worst, dt * 1000);
    if (this.fps.t >= 1) {
      this.fps.value = this.fps.frames / this.fps.t;
      this.fps.frames = 0;
      this.fps.t = 0;
      this.fps.worst = 0;
    }
  }

  // ───────────────────────────────── runs ─────────────────────────────────

  /** Painted void per mode (art pack v1): the Turn (81–100) gets the finale sky, everything else the cold void. */
  private baseSky(): SkyKind {
    return (this.config?.stage?.id ?? 0) >= FINALE.first ? "finale" : "void";
  }

  private begin(config: WorldConfig, ranked = false): void {
    this.config = config;
    this.ranked = ranked;
    this.boardStatus = "idle";
    this.world = new World(config);
    this.view.attach(this.world);
    this.view.scene.setSky(this.baseSky());
    this.armGhost(config);
    this.scripted = null;
    this.recorder.reset();
    this.trail = new Map(this.world.grid.list().map((t) => [t.z * 8 + t.x, { x: t.x, z: t.z, start: true }]));
    this.finalizeEtchings();
    this.runEtched = [];
    this.formationsSeen = 0;
    this.stepsThisRun = 0;
    this.acc = 0;
    this.pendingPick = -1;
    this.devices.clear();
    this.devices.enabled = true;
    this.ui.hide();
    this.ui.showHud(true, this.touch);
    this.phase = "playing";
    this.music.resetClock();
    this.music.setState("play");
    if (config.mode === "hundred" && config.stage?.id === 1) this.ui.subtitle(LINES.tessera, this.profile.settings.snapshot().subtitles, true);
  }

  /** Session failures per stage (hint sigils after 3, GDD §22). */
  private failures = new Map<number, number>();

  /** Hint sigils: after 3 failures of a stage, the solver witness's marks become faint ghost sigils (lazy chunk). */
  private async loadHints(id: number): Promise<void> {
    this.view.overlay.hints = [];
    if ((this.failures.get(id) ?? 0) < TUNING.onboarding.hintAfterFailures || !this.profile.settings.snapshot().hintSigils) return;
    const loader = WITNESSES[`../../tests/witness/${String(id).padStart(3, "0")}.json`];
    if (!loader) return;
    const mod = (await loader()) as { default: { entries: Array<[number, number, number, number, number, number, number, number]> } };
    if (this.world?.config.stage?.id !== id) return;
    this.view.overlay.hints = mod.default.entries.filter((e) => e[3] >= 0).map((e) => ({ frame: e[0], x: e[3], z: e[4] }));
  }

  startStage(id: number): void {
    const stage = stageById(id) ?? STAGES[0]!;
    void this.loadHints(stage.id);
    this.begin({ mode: "hundred", seed: `stage-${stage.id}`, stage, assist: this.profile.settings.snapshot().assistSpeed });
  }

  startEndless(sector = 1, seed?: string): void {
    const s = seed ?? `${Date.now() % 1e9}`;
    this.begin({ mode: "endless", seed: s, sector, assist: this.profile.settings.snapshot().assistSpeed, unlockedAct: this.actsCleared() });
  }

  startDaily(day = utcDay(), allowRanked = true): void {
    const ranked = allowRanked && day === utcDay() && !this.profile.data.dailyRanked[day];
    this.begin({ mode: "daily", seed: `DAILY-${day}` }, ranked);
  }

  /** Dev/test: let a bot drive through the same input layer. */
  setBot(level: BotLevel | null): void {
    this.bot = level ? new Bot(level, 11) : null;
  }

  private onRunEnded(): void {
    const w = this.world!;
    this.finalizeEtchings();
    this.devices.enabled = false;
    this.profile.data.suspended = null;
    if (w.outcome?.kind === "clear") {
      this.recordStage(w);
      void this.profile.save();
      window.setTimeout(() => this.showResults(), 500);
      this.phase = "results";
      return;
    }
    this.recordBest(w);
    void this.profile.save();
    const sid = w.config.stage?.id;
    if (sid) this.failures.set(sid, (this.failures.get(sid) ?? 0) + 1);
    this.music.setState("fall");
    this.startLossReplay(w);
  }

  private recordStage(w: World): void {
    const s = w.config.stage;
    if (!s) return;
    const prev = this.profile.data.hundred[s.id];
    const rating = w.rating();
    this.profile.data.hundred[s.id] = { rating: Math.max(prev?.rating ?? 0, rating), bestMarks: Math.min(prev?.bestMarks ?? Infinity, w.marksPlaced) };
  }

  /** Endless ranks only the full cube set, unassisted, from Sector 1 (same rules for everyone; DECISIONS #67). */
  private endlessRanked(w: World): boolean {
    const c = w.config;
    return c.mode === "endless" && !c.assist && (c.unlockedAct ?? 5) >= 5 && (c.sector ?? 1) === 1 && !this.flags.quick && !this.flags.sector && !this.flags.seed;
  }

  private boardStatus: "idle" | "pending" | "offline" | SubmitResult = "idle";
  private flushing = false;

  get playerName(): string {
    return composeName(this.profile.data.nameA, this.profile.data.nameB);
  }

  /** Send queued runs oldest-first; keep them on network trouble, drop on a permanent rejection. */
  private async flushSubmissions(): Promise<void> {
    if (this.flushing || this.flags.headless || navigator.webdriver) return; // automation (E2E) never touches live boards
    this.flushing = true;
    try {
      const q = this.profile.data.pendingSubmissions;
      while (q.length) {
        const r = await submit(q[0]!, this.profile.data.playerId, this.playerName);
        if (r === null) {
          if (this.boardStatus === "pending") this.boardStatus = "offline";
          break;
        }
        const sent = q.shift()!;
        if (r !== "rejected") {
          this.boardStatus = r;
          if (r.run && sent.mode === "daily") this.profile.data.dailyRuns[sent.seed.replace("DAILY-", "")] = r.run;
        }
        await this.profile.save();
      }
    } finally {
      this.flushing = false;
      this.paintBoardStatus();
    }
  }

  private boardLine(): string {
    const b = this.boardStatus;
    if (b === "idle") return "";
    if (b === "pending") return "Verifying run…";
    if (b === "offline") return "Run saved · will rank when online";
    const what = b.board === "endless" ? "Endless" : "Daily";
    return `${what} rank #${b.rank} of ${b.of}${b.recorded ? "" : ` · best ${b.best.toLocaleString("en-US")} stands`}`;
  }

  private paintBoardStatus(): void {
    const el = document.querySelector<HTMLElement>("[data-board-status]");
    if (el) el.textContent = this.boardLine();
  }

  private showBoards(which: "daily" | "endless" = "daily"): void {
    const board = which === "daily" ? `daily:${utcDay()}` : "endless";
    const render = (data: { rows: BoardRow[]; mine: BoardRow | null } | null | "loading") => {
      const fmt = (r: BoardRow) => `<span class="k${r.me ? " me" : ""}">${String(r.rank).padStart(2, "0")} ${r.name}</span><span class="v${r.me ? " me" : ""}">${r.score.toLocaleString("en-US")}</span>`;
      const body =
        data === "loading" ? `<div class="t-sub">·  ·  ·</div>`
        : !data ? `<div class="t-sub">Offline</div>`
        : !data.rows.length ? `<div class="t-sub">Empty</div>`
        : `<div class="t-stats t-board">${data.rows.map(fmt).join("")}${data.mine && !data.rows.some((r) => r.me) ? `<span class="k sep">···</span><span class="v sep"></span>${fmt(data.mine)}` : ""}</div>`;
      const rules = which === "daily" ? `${utcDay()} · first attempt counts` : "All acts unlocked · no assist";
      this.ui.show({
        id: "boards",
        title: which === "daily" ? "DAILY TESSERA" : "ENDLESS",
        subtitle: rules,
        body,
        items: [
          { id: "switch", label: which === "daily" ? "Endless board" : "Daily board" },
          { id: "a", label: "Name", detail: `<span class="adj">◂ ${NAME_A[this.profile.data.nameA]} ▸</span>`, adjust: (d) => this.cycleName("A", d, which) },
          { id: "b", label: "", detail: `<span class="adj">◂ ${NAME_B[this.profile.data.nameB]} ▸</span>`, adjust: (d) => this.cycleName("B", d, which) },
          { id: "back", label: "Back" }
        ],
        onPick: (id) => (id === "switch" ? this.showBoards(which === "daily" ? "endless" : "daily") : id === "back" ? this.showMenu() : undefined),
        onBack: () => this.showMenu()
      });
    };
    render(this.boardCache.get(board) ?? "loading");
    void fetchBoard(board, this.profile.data.playerId).then((d) => {
      if (d) this.boardCache.set(board, d);
      if (this.ui.currentId === "boards") render(d);
    });
  }

  private boardCache = new Map<string, { rows: BoardRow[]; mine: BoardRow | null }>();

  /** Rename takes effect on boards at the next submission (handles are curated words: nothing to moderate). */
  private cycleName(part: "A" | "B", d: -1 | 1, which: "daily" | "endless"): void {
    const p = this.profile.data;
    if (part === "A") p.nameA = (p.nameA + d + NAME_A.length) % NAME_A.length;
    else p.nameB = (p.nameB + d + NAME_B.length) % NAME_B.length;
    void this.profile.save();
    const keepFocus = part === "A" ? 1 : 2;
    this.showBoards(which);
    this.ui.setFocus(keepFocus);
  }

  private recordBest(w: World): void {
    const p = this.profile.data;
    if (w.config.mode === "endless" || w.config.mode === "daily") {
      p.bestDepth = Math.max(p.bestDepth, w.depthRow);
      p.bestScore = Math.max(p.bestScore, w.score.total);
      for (const [d, name] of [[100, "dawn"], [250, "rust"], [500, "abyssal"]] as const) if (w.depthRow >= d && !p.palettes.includes(name)) p.palettes.push(name);
    }
    if (w.config.mode === "daily") {
      const day = String(w.config.seed).replace("DAILY-", "");
      if (day === utcDay()) p.dailyStreak = nextStreak(p.dailyStreak, day);
    }
    if (w.config.mode === "daily" && this.ranked) {
      const day = String(w.config.seed).replace("DAILY-", "");
      p.dailyRanked[day] = { score: w.score.total, depth: w.depthRow };
      // offline-first queue; the server re-simulates the input log and ranks only what the replay reproduces
      p.pendingSubmissions.push({ mode: "daily", seed: String(w.config.seed), score: w.score.total, depth: w.depthRow, frames: w.frame, entries: [...this.recorder.entries] });
    }
    const queued = (w.config.mode === "daily" && this.ranked) || this.endlessRanked(w);
    if (this.endlessRanked(w)) p.pendingSubmissions.push({ mode: "endless", seed: String(w.config.seed), score: w.score.total, depth: w.depthRow, frames: w.frame, entries: [...this.recorder.entries] });
    if (queued) {
      this.boardStatus = "pending";
      void this.flushSubmissions();
    }
  }

  // ───────────────────────────────── loss replay ─────────────────────────────────

  /** 3 s slow-motion, high-angle replay of the moments before the fall, cause highlighted, skippable (GDD §22). */
  private startLossReplay(w: World): void {
    const end = w.outcome?.frame ?? w.frame;
    // 3 s of wall time at 0.4× covers the last 72 frames: 60 before the fall, 12 after (GDD §22)
    const start = Math.max(0, end - 60);
    const cfg = this.config!;
    let rw: World;
    try {
      rw = resimulate(cfg, this.recorder.entries, start);
    } catch {
      this.showResults();
      return;
    }
    const player = new InputPlayer(this.recorder.entries.filter((e) => e[0] >= rw.frame));
    rw.events.drain();
    this.view.attach(rw);
    this.view.feel.extraUp = 0;
    this.replay = { world: rw, player, end: end + 12, speed: 0.4, acc: 0, cause: this.describeCause(w) };
    const o = w.outcome;
    this.view.overlay.cause = o?.kind === "fall" || (o?.kind === "fail" && o.cause === "noPath") ? { x: o.x, z: o.z } : w.lastCause ? { x: w.lastCause.x, z: w.lastCause.z } : null;
    this.lastReplayCause = this.view.overlay.cause;
    this.phase = "replay";
    this.replayLast = 0;
    this.ui.showHud(false, false);
    this.ui.show({
      id: "replay",
      className: "clear",
      items: [],
      body: `<div class="why">${this.replay.cause}</div>`,
      onPick: () => this.skipReplay(),
      onBack: () => this.skipReplay()
    });
    const skip = () => this.skipReplay();
    window.addEventListener("keydown", skip, { once: true });
    window.addEventListener("pointerdown", skip, { once: true });
    this.replaySkip = () => {
      window.removeEventListener("keydown", skip);
      window.removeEventListener("pointerdown", skip);
    };
  }

  private replaySkip: (() => void) | null = null;
  private replayLast = 0;
  /** The cell the last loss replay highlighted (verification). */
  lastReplayCause: { x: number; z: number } | null = null;

  private describeCause(w: World): string {
    const o = w.outcome;
    if (!o) return "";
    if (o.kind === "fail" && o.cause === "noPath") return "No path remains";
    if (o.kind === "fail") return "A pale cube slipped past";
    if (o.kind !== "fall") return "";
    switch (o.cause) {
      case "shoved":
        return "Crushed off the edge";
      case "crumble":
        return w.lastCause?.kind === "escape" ? "A pale cube slipped past · the ground gave way" : "The ground behind fell away";
      case "glass":
        return "The glass shattered";
      case "scar":
        return "A scar opened beneath";
      default:
        return "Nothing beneath";
    }
  }

  private stepReplay(_dt: number): void {
    const r = this.replay;
    if (!r) return;
    // wall-clock driven so the replay is always 3 s, whatever the render framerate
    const now = performance.now();
    const real = this.replayLast ? (now - this.replayLast) / 1000 : 0;
    this.replayLast = now;
    // Watch a solution: a short beat after each Detonate so the new ground can be read
    if (r.hold && r.hold > 0) {
      r.hold -= real;
      this.alpha = r.acc;
      return;
    }
    r.acc += real * 60 * r.speed;
    while (r.acc >= 1) {
      r.acc -= 1;
      if (r.world.frame >= r.end || r.world.ended) {
        this.skipReplay();
        return;
      }
      r.world.step(r.player.next(r.world.frame));
      const ev = r.world.events.drain().filter((e) => e.t !== "Announce");
      this.view.handle(ev);
      if (r.watch && ev.some((e) => e.t === "Kill")) {
        r.hold = WATCH.holdAfterKill;
        r.acc = 0;
        break;
      }
    }
    this.alpha = r.acc;
    this.view.feel.extraUp = r.link || r.watch ? 0 : 8;
  }

  skipReplay(): void {
    if (this.phase !== "replay") return;
    const etch = this.replay?.etch;
    if (etch) {
      this.replay = null;
      if (this.world) this.view.attach(this.world);
      this.showEtching(etch);
      return;
    }
    if (this.replay?.watch) {
      this.view.overlay.hints = [];
      this.view.overlay.hintLead = 150;
      this.view.overlay.hintBold = false;
    }
    const link = this.replay?.link;
    if (link) {
      this.replaySkip?.();
      this.replaySkip = null;
      this.lastLinkFinal = { hash: this.replay!.world.stateHash(), score: this.replay!.world.score.total, frame: this.replay!.world.frame };
      this.replay = null;
      this.showLinkEnd(link);
      return;
    }
    this.view.overlay.cause = null;
    this.replaySkip?.();
    this.replaySkip = null;
    this.replay = null;
    this.view.feel.extraUp = 0;
    if (this.world) this.view.attach(this.world);
    this.showResults();
  }

  /**
   * "Watch a solution" (DECISIONS #85): the stage's solver witness plays in the real sim. Watching never counts as a
   * clear — it runs in a separate World and returns to the same failed results.
   */
  async watchSolution(id: number): Promise<void> {
    const loader = WITNESSES[`../../tests/witness/${String(id).padStart(3, "0")}.json`];
    const stage = stageById(id);
    if (!loader || !stage) return;
    const wit = ((await loader()) as { default: { entries: Array<[number, number, number, number, number, number, number, number]>; frames: number } }).default;
    const rw = new World({ mode: "hundred", seed: `stage-${id}`, stage });
    this.view.attach(rw);
    // every mark appears as a sigil just before it lands (the move you're about to see)
    this.view.overlay.hints = wit.entries.filter((e) => e[3] >= 0).map((e) => ({ frame: e[0], x: e[3], z: e[4] }));
    this.view.overlay.hintLead = WATCH.leadFrames;
    this.view.overlay.hintBold = true;
    this.replay = { world: rw, player: new InputPlayer(wit.entries), end: wit.frames + 90, speed: WATCH.speed, acc: 0, cause: "", watch: true };
    this.phase = "replay";
    this.replayLast = 0;
    this.ui.showHud(false, false);
    this.paintWatchUi();
  }

  private paintWatchUi(): void {
    const r = this.replay;
    if (!r?.watch) return;
    this.ui.show({
      id: "watch",
      className: "clear bottom",
      body: `<div class="why">A solution · ${r.speed === 1 ? "1×" : "½×"}</div>`,
      items: [
        { id: "speed", label: r.speed === 1 ? "½×" : "1×" },
        { id: "skip", label: "Back" }
      ],
      onPick: (k) => {
        if (k === "speed" && this.replay) {
          this.replay.speed = this.replay.speed === 1 ? WATCH.speed : 1;
          this.paintWatchUi();
          this.ui.setFocus(0);
        } else this.skipReplay();
      },
      onBack: () => this.skipReplay()
    });
  }

  watching(): boolean {
    return !!this.replay?.watch;
  }

  // ───────────────────────────────── replay links (brief §3.2) ─────────────────────────────────
  /** Verification of the last opened link: did the log reproduce the server's hash and score? */
  lastLinkVerdict: { ok: boolean; reason: string; hash?: string; score?: number } | null = null;
  /** Final state of the last link playback (E2E compares it with the original run). */
  lastLinkFinal: { hash: string; score: number; frame: number } | null = null;

  /** `/r/<id>`: fetch the validated log, verify it in the real sim, then play it back at 1× / 2×. */
  async openReplayLink(id: string): Promise<void> {
    const fail = (reason: string) => {
      this.lastLinkVerdict = { ok: false, reason };
      this.ui.notice(reason);
      this.showMenu();
    };
    if (!RUN_ID.test(id)) return fail("Unknown run.");
    this.phase = "menu";
    this.ui.show({ id: "link", title: "TESSERA", items: [], body: `<div class="t-sub">·  ·  ·</div>`, onPick: () => undefined });
    const row = await fetchRun(id);
    if (!row || row.id !== id) return fail("Run not found.");
    let ok = false;
    try {
      const t = traceRun({ mode: "daily", seed: row.seed }, row.entries, row.frames);
      ok = t.hash === row.hash && t.world.score.total === row.score && t.world.ended;
    } catch {
      ok = false;
    }
    if (!ok) return fail("This run doesn't verify.");
    this.lastLinkVerdict = { ok: true, reason: "", hash: row.hash, score: row.score };
    const rw = new World({ mode: "daily", seed: row.seed });
    this.view.attach(rw);
    this.replay = { world: rw, player: new InputPlayer(row.entries), end: row.frames, speed: 1, acc: 0, cause: "", link: row };
    this.phase = "replay";
    this.replayLast = 0;
    this.music.resetClock();
    this.music.setState("play");
    this.ui.showHud(false, false);
    this.paintLinkUi(row);
  }

  private paintLinkUi(row: RunRow): void {
    const r = this.replay;
    if (!r) return;
    const idx = dailyIndex(row.day || row.seed.replace("DAILY-", ""));
    this.ui.show({
      id: "replay-link",
      className: "clear bottom",
      body: `<div class="why">${row.name} · Daily #${idx}</div>`,
      items: [
        { id: "speed", label: r.speed === 1 ? "2×" : "1×" },
        { id: "skip", label: "Skip" }
      ],
      onPick: (k) => {
        this.audio.unlock();
        if (k === "speed" && this.replay) {
          this.replay.speed = this.replay.speed === 1 ? 2 : 1;
          this.paintLinkUi(row);
        } else if (k === "skip") this.finishLink();
      },
      onBack: () => this.finishLink()
    });
  }

  /** Skip runs the remaining frames instantly, so the end state is always the real final state. */
  private finishLink(): void {
    const r = this.replay;
    if (!r) return;
    while (r.world.frame < r.end && !r.world.ended) {
      r.world.step(r.player.next(r.world.frame));
      r.world.events.drain();
    }
    this.skipReplay();
  }

  private showLinkEnd(row: RunRow): void {
    const day = row.day || row.seed.replace("DAILY-", "");
    const today = utcDay();
    this.phase = "results";
    this.music.setState("results");
    const stats = `<div class="t-stats"><span class="k">Depth</span><span class="v">${row.depth}</span><span class="k">Score</span><span class="v">${row.score.toLocaleString("en-US")}</span></div>`;
    this.ui.show({
      id: "link-end",
      title: `DAILY #${dailyIndex(day)}`,
      subtitle: row.name,
      body: stats,
      items: [
        { id: "play", label: "Play today's Daily" },
        ...(day === today ? [{ id: "race", label: "Race this run", detail: "ghost" }] : []),
        { id: "menu", label: "Menu" }
      ],
      onPick: (k) => {
        this.audio.unlock();
        if (k === "play") {
          this.ghostSrc = null;
          this.startDaily();
        } else if (k === "race") {
          this.ghostSrc = row;
          this.startDaily();
        } else this.showMenu();
      },
      onBack: () => this.showMenu()
    });
  }

  /** Daily menu: race the day's #1 validated run as a ghost (off unless chosen). */
  private async raceTopRun(): Promise<void> {
    const row = await fetchTopRun(utcDay());
    if (!row) {
      this.ui.notice("No run to race yet.");
      return;
    }
    this.ghostSrc = row;
    this.startDaily();
  }

  // ───────────────────────────────── pause / suspend ─────────────────────────────────

  togglePause(): void {
    if (this.phase === "playing") this.pause();
    else if (this.phase === "paused") this.resume();
  }

  pause(): void {
    if (this.phase !== "playing") return;
    this.phase = "paused";
    this.devices.enabled = false;
    this.audio.suspend();
    this.showPause();
  }

  resume(): void {
    if (this.phase !== "paused") return;
    this.audio.unlock();
    this.ui.hide();
    this.phase = "playing";
    this.devices.clear();
    this.devices.enabled = true;
    this.audio.resume();
    this.last = performance.now();
  }

  /** Mobile suspend: the run is (seed, input log, frame) — re-simulation restores it exactly (GDD §20, decision 23). */
  suspend(): void {
    const w = this.world;
    if (!w || !this.config || w.ended || !(this.phase === "playing" || this.phase === "paused" || this.phase === "runes")) return;
    const { stage, ...rest } = this.config;
    this.profile.data.suspended = { config: { ...rest, stageId: stage?.id }, entries: this.recorder.entries.slice(), frame: w.frame, hash: w.stateHash(), savedAt: new Date().toISOString() };
    void this.profile.save();
  }

  resumeSuspended(): boolean {
    const s = this.profile.data.suspended;
    if (!s) return false;
    const stage = s.config.stageId ? stageById(s.config.stageId) : undefined;
    const config: WorldConfig = { ...s.config, stage };
    const w = resimulate(config, s.entries, s.frame);
    const ok = w.stateHash() === s.hash;
    this.config = config;
    this.world = w;
    w.events.drain();
    this.view.attach(w);
    this.recorder.reset();
    this.recorder.entries = s.entries.slice();
    this.formationsSeen = 3;
    this.ui.showHud(true, this.touch);
    this.music.resetClock();
    this.music.setState("play");
    this.phase = "playing";
    this.pause();
    if (!ok) this.ui.notice("Resumed (state check mismatch logged).");
    return ok;
  }

  // ───────────────────────────────── screens ─────────────────────────────────

  private showTitle(): void {
    this.phase = "title";
    this.view.feel.holdIntro(26);
    this.ui.showHud(false, false);
    this.ui.show({ id: "title", title: "TESSERA", items: [], body: `<div class="t-press">Press any key</div>`, onPick: () => this.leaveTitle() });
    const go = (e: Event) => {
      if (e instanceof KeyboardEvent && (e.repeat || e.code === "F12")) return;
      window.removeEventListener("keydown", go);
      window.removeEventListener("pointerdown", go);
      this.leaveTitle();
    };
    window.addEventListener("keydown", go);
    window.addEventListener("pointerdown", go);
  }

  private leaveTitle(): void {
    if (this.phase !== "title") return;
    this.view.feel.releaseIntro();
    this.audio.unlock();
    this.music.setState("title");
    this.sfx.ui("confirm");
    if (this.profile.data.suspended) {
      this.showMenu();
      return;
    }
    if (!this.profile.data.firstLaunchDone) {
      // first launch → the five basics, then The Hundred, stage 1 (GDD §20, decisions 21 + 72)
      this.profile.data.firstLaunchDone = true;
      void this.profile.save();
      this.showHowToPlay(basicCards(this.inputFamily(), this.padNames()), 0, () => this.startStage(1), "Play");
      return;
    }
    this.showMenu();
  }

  /** The device in hand: a phone that hasn't been touched yet still reads as touch. */
  private inputFamily(): "keyboard" | "gamepad" | "touch" {
    const f = this.devices.family;
    return f === "keyboard" && this.touch ? "touch" : f;
  }

  private padNames(): { mark: string; det: string; blast: string } {
    const s = this.profile.settings.snapshot();
    const short = (i: number) => padButtonName(i).split(" ")[0]!;
    return { mark: short(s.padMark), det: short(s.padDetonate), blast: short(s.padBlast) };
  }

  private showHowToMenu(): void {
    const fam = this.inputFamily();
    const act = this.actsCleared();
    this.ui.show({
      id: "howto-menu",
      title: "HOW TO PLAY",
      items: [
        { id: "basics", label: "The basics", detail: "5 cards" },
        { id: "cubes", label: "Cubes", detail: `${cubeCards(fam, act, this.padNames()).length} met` },
        { id: "back", label: "Back" }
      ],
      onPick: (id) => {
        if (id === "basics") this.showHowToPlay(basicCards(fam, this.padNames()), 0, () => this.showHowToMenu());
        else if (id === "cubes") this.showHowToPlay(cubeCards(fam, act, this.padNames()), 0, () => this.showHowToMenu());
        else this.showMenu();
      },
      onBack: () => this.showMenu()
    });
  }

  /** Paged cards: one idea per screen; ◂ ▸ / Next to page, Back steps back, the last card's button finishes. */
  private showHowToPlay(cards: HowToCard[], i: number, done: () => void, doneLabel = "Done"): void {
    this.phase = "menu";
    this.devices.enabled = false;
    this.ui.showHud(false, false);
    const card = cards[i]!;
    const last = i === cards.length - 1;
    const dots = cards.length > 1 ? `<div class="t-dots">${cards.map((_, j) => `<i class="${j === i ? "on" : ""}"></i>`).join("")}</div>` : "";
    const go = (n: number) => this.showHowToPlay(cards, Math.max(0, Math.min(cards.length - 1, n)), done, doneLabel);
    this.ui.show({
      id: "howto",
      title: card.title,
      body: dots + cardBody(card),
      items: [
        { id: "next", label: last ? doneLabel : "Next", detail: last ? "" : `${i + 1} / ${cards.length}`, adjust: (d) => (d > 0 && last ? done() : go(i + d)) }, // Ui confirms adjust rows via adjust(+1)
        ...(i > 0 ? [{ id: "prev", label: "Back" }] : []),
        ...(!last ? [{ id: "skip", label: doneLabel === "Play" ? "Skip" : "Close" }] : [])
      ],
      onPick: (id) => (id === "next" ? (last ? done() : go(i + 1)) : id === "prev" ? go(i - 1) : done()),
      onBack: () => (i > 0 ? go(i - 1) : done())
    });
  }

  showMenu(): void {
    this.phase = "menu";
    this.devices.enabled = false;
    this.ui.showHud(false, false);
    this.music.setState("title");
    const unlocked = this.profile.actOneCleared;
    const items: MenuItem[] = [];
    if (this.profile.data.suspended) items.push({ id: "resume", label: "Resume" });
    items.push(
      { id: "hundred", label: "The Hundred", detail: `${Object.keys(this.profile.data.hundred).length} / 100` },
      { id: "endless", label: "Endless", detail: unlocked ? (this.profile.data.bestDepth ? `depth ${this.profile.data.bestDepth}` : "") : "after Act I", disabled: !unlocked },
      { id: "daily", label: "Daily Tessera", detail: unlocked ? utcDay() : "after Act I", disabled: !unlocked },
      ...(unlocked ? [{ id: "race", label: "Race the #1 Daily", detail: "ghost" }] : []),
      { id: "boards", label: "Boards", detail: unlocked ? this.playerName : "after Act I", disabled: !unlocked },
      { id: "etchings", label: "Etchings", detail: `${ETCHINGS.filter((d) => this.profile.data.etchings.earned[d.id]).length} / ${ETCHINGS.length}` },
      { id: "howto", label: "How to Play" },
      { id: "settings", label: "Settings" },
      { id: "credits", label: "Credits" }
    );
    this.ui.show({
      id: "menu",
      title: "TESSERA",
      items,
      onPick: (id) => {
        if (id === "resume") this.resumeSuspended();
        else if (id === "hundred") this.showHundred();
        else if (id === "endless") this.startEndless();
        else if (id === "daily") {
          this.ghostSrc = null;
          this.startDaily();
        } else if (id === "race") void this.raceTopRun();
        else if (id === "boards") this.showBoards();
        else if (id === "howto") this.showHowToMenu();
        else if (id === "etchings") this.showEtchings();
        else if (id === "settings") this.showSettings(() => this.showMenu());
        else if (id === "credits") this.showCredits();
      }
    });
  }

  /** Highest Hundred act fully cleared (≥ 1 once Endless is open; ?quick / dev runs see everything). */
  actsCleared(): number {
    if (this.flags.quick || this.flags.sector) return 5;
    let act = 1;
    for (const a of ACTS) if (STAGES.filter((s) => s.id >= a.first && s.id <= a.last).every((s) => this.profile.data.hundred[s.id] || this.profile.data.skipped.includes(s.id))) act = a.act;
    return act;
  }

  /** Stage n is open when n = 1 or stage n − 1 was cleared or skipped (sequential unlock, GDD §18). */
  private stageOpen(n: number): boolean {
    const p = this.profile.data;
    return n === 1 || !!p.hundred[n - 1] || p.skipped.includes(n - 1);
  }

  private showHundred(actIndex?: number): void {
    const done = this.profile.data.hundred;
    const glyph = ["", "◇", "◆", "✦"];
    // default page: the act holding the first open, uncleared stage
    const frontier = STAGES.find((s) => this.stageOpen(s.id) && !done[s.id])?.id ?? 1;
    const ai = actIndex ?? Math.max(0, ACTS.findIndex((a) => frontier >= a.first && frontier <= a.last));
    const act = ACTS[ai]!;
    const roman = ["I", "II", "III", "IV", "V"][ai];
    const stages = STAGES.filter((s) => s.id >= act.first && s.id <= act.last);
    const items: MenuItem[] = stages.map((s) => {
      const open = this.stageOpen(s.id);
      // the first locked stage past the frontier can be reached by spending a skip
      const skippable = !open && this.stageOpen(s.id - 1) && this.profile.data.skips > 0;
      return { id: String(s.id), label: String(s.id).padStart(3, "0"), detail: done[s.id] ? glyph[done[s.id]!.rating] : skippable ? "skip" : open ? "·" : "", disabled: !open && !skippable };
    });
    if (ai > 0) items.push({ id: "prev", label: "◂", detail: ["I", "II", "III", "IV", "V"][ai - 1] });
    if (ai < ACTS.length - 1) items.push({ id: "next", label: "▸", detail: ["I", "II", "III", "IV", "V"][ai + 1] });
    this.ui.show({
      id: "hundred",
      title: `${roman} · ${act.name.toUpperCase()}`,
      subtitle: `${act.first}–${act.last} · ${this.profile.data.skips} skips`,
      layout: "grid",
      items,
      onPick: (id) => {
        if (id === "prev") return this.showHundred(ai - 1);
        if (id === "next") return this.showHundred(ai + 1);
        const n = Number(id);
        if (!this.stageOpen(n)) {
          if (this.profile.data.skips <= 0 || !this.stageOpen(n - 1)) return;
          this.profile.data.skips -= 1;
          this.profile.data.skipped.push(n - 1);
          void this.profile.save();
        }
        this.startStage(n);
      },
      onBack: () => this.showMenu()
    });
  }

  private showPause(): void {
    this.ui.show({
      id: "pause",
      title: "PAUSED",
      subtitle: this.world?.run.runes.length ? this.world.run.runes.map((r) => `${runeById(r).glyph} ${runeById(r).name}: ${runeById(r).effect}`).join("  ·  ") : undefined,
      items: [
        { id: "resume", label: "Resume" },
        { id: "restart", label: "Restart" },
        { id: "settings", label: "Settings" },
        { id: "quit", label: "Quit" }
      ],
      onPick: (id) => {
        if (id === "resume") this.resume();
        else if (id === "restart") this.confirm("Restart this run?", () => this.retry(), () => this.showPause());
        else if (id === "settings") this.showSettings(() => this.showPause());
        else if (id === "quit") this.confirm("Leave this run?", () => {
          this.profile.data.suspended = null;
          void this.profile.save();
          this.audio.resume();
          this.showMenu();
        }, () => this.showPause());
      },
      onBack: () => this.resume()
    });
  }

  private confirm(question: string, yes: () => void, no: () => void): void {
    this.ui.show({ id: "confirm", title: question, items: [{ id: "no", label: "No" }, { id: "yes", label: "Yes" }], onPick: (id) => (id === "yes" ? yes() : no()), onBack: no });
  }

  /** Gamepad remapping (DECISIONS #74): pick an action, press a button; a taken button swaps. */
  private showControls(back: () => void, listening?: PadAction): void {
    const s = this.profile.settings.snapshot();
    const bound: Record<PadAction, number> = { padMark: s.padMark, padDetonate: s.padDetonate, padBlast: s.padBlast };
    const row = (key: PadAction, label: string): MenuItem => ({ id: key, label, detail: listening === key ? `<span class="adj">press a button…</span>` : `<span class="adj">${padButtonName(bound[key])}</span>` });
    this.ui.show({
      id: "controls",
      title: "CONTROLS",
      body: `<div class="t-keys"><span class="k">Move</span><span class="v">Left stick</span><span class="k">Aim</span><span class="v">Right stick</span><span class="k">Recentre</span><span class="v">R3</span></div>`,
      items: [row("padMark", "Mark"), row("padDetonate", "Detonate"), row("padBlast", "Blast"), { id: "defaults", label: "Defaults" }, { id: "back", label: "Back" }],
      onPick: (id) => {
        if (id === "back") back();
        else if (id === "defaults") void this.profile.settings.patch({ padMark: 0, padDetonate: 2, padBlast: 3 }).then(() => this.showControls(back));
        else {
          const key = id as PadAction;
          const focus = ["padMark", "padDetonate", "padBlast"].indexOf(key);
          this.showControls(back, key);
          this.ui.setFocus(focus);
          // d-pad navigates, Start pauses, R3 recentres the cursor: never bindable
          this.ui.captureButton((b) => {
            if (this.ui.currentId !== "controls") return; // left the screen while listening
            if (b !== null) {
              const other = (Object.keys(bound) as PadAction[]).find((k) => k !== key && bound[k] === b);
              void this.profile.settings.patch({ [key]: b, ...(other ? { [other]: bound[key] } : {}) } as Partial<TesseraSettings>);
            }
            this.showControls(back);
            this.ui.setFocus(focus);
          }, [8, 9, 11, 12, 13, 14, 15, 16]);
        }
      },
      onBack: back
    });
  }

  /** Settings, in tabs (Q / E, LB / RB, or click): Audio · Display · Play · Controls · Data. */
  private settingsTab = 0;
  private showSettings(back: () => void, tab = this.settingsTab, focus = 0): void {
    this.settingsTab = tab;
    const st = this.profile.settings;
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    // re-render in place after a change, keeping the tab and the focused row
    const again = (id: string) => {
      this.showSettings(back, tab, items.filter((i) => !i.disabled).findIndex((i) => i.id === id));
    };
    const slider = (key: "masterVolume" | "musicVolume" | "sfxVolume" | "voiceVolume", label: string): MenuItem => ({
      id: key,
      label,
      detail: `<span class="adj">◂ ${pct(st.snapshot()[key])} ▸</span>`,
      adjust: (d) => {
        void st.patch({ [key]: Math.max(0, Math.min(1, Math.round((st.snapshot()[key] + d * 0.1) * 10) / 10)) } as Partial<TesseraSettings>);
        again(key);
      }
    });
    const toggle = (key: "reducedMotion" | "reduceFlashes" | "subtitles" | "hintSigils" | "assistSpeed" | "vibration" | "highContrast" | "muted", label: string): MenuItem => ({
      id: key,
      label,
      detail: `<span class="adj">${st.snapshot()[key] ? "On" : "Off"}</span>`,
      adjust: () => {
        void st.patch({ [key]: !st.snapshot()[key] } as Partial<TesseraSettings>);
        again(key);
      }
    });
    const s = st.snapshot();
    const TABS = ["Audio", "Display", "Play", "Controls", "Data"];
    const pages: MenuItem[][] = [
      [slider("masterVolume", "Master"), slider("musicVolume", "Music"), slider("sfxVolume", "Effects"), slider("voiceVolume", "Voice"), toggle("subtitles", "Subtitles")],
      [
        toggle("reducedMotion", "Reduced motion"),
        toggle("reduceFlashes", "Reduce flashes"),
        { id: "shake", label: "Screen shake", detail: `<span class="adj">◂ ${pct(s.screenShake)} ▸</span>`, adjust: (d) => { void st.patch({ screenShake: Math.max(0, Math.min(1, s.screenShake + d * 0.25)) }); again("shake"); } },
        toggle("highContrast", "High contrast"),
        { id: "scale", label: "UI scale", detail: `<span class="adj">◂ ${s.uiScale}% ▸</span>`, adjust: (d) => { const o = [100, 125, 150] as const; const i = Math.max(0, Math.min(2, o.indexOf(s.uiScale) + d)); void st.patch({ uiScale: o[i] }); again("scale"); } }
      ],
      [toggle("hintSigils", "Hint sigils"), toggle("assistSpeed", "Assist speed"), toggle("vibration", "Vibration")],
      [{ id: "controls", label: "Gamepad buttons", detail: `${padButtonName(s.padMark).split(" ")[0]} · ${padButtonName(s.padDetonate).split(" ")[0]} · ${padButtonName(s.padBlast).split(" ")[0]}` }],
      [{ id: "reset", label: "Reset progress" }]
    ];
    const items: MenuItem[] = [...pages[tab]!, { id: "back", label: "Back" }];
    this.ui.show({
      id: "settings",
      title: "SETTINGS",
      tabs: { labels: TABS, active: tab, onTab: (i) => this.showSettings(back, i) },
      items,
      onPick: (id) => {
        if (id === "back") back();
        else if (id === "controls") this.showControls(() => this.showSettings(back, 3));
        else if (id === "reset")
          this.confirm("Erase all progress?", () => this.confirm("This cannot be undone. Erase?", () => {
            void this.profile.saves.delete().then(() => this.profile.load()).then(() => back());
          }, () => this.showSettings(back, 4)), () => this.showSettings(back, 4));
      },
      onBack: back
    });
    if (focus > 0) this.ui.setFocus(focus);
  }

  private showCredits(): void {
    this.ui.show({
      id: "credits",
      title: "TESSERA",
      subtitle: "Wavelength Game Design",
      body: "Design · Michael<br>Built with Claude on the SLU Web Shell<br>Three.js · Cinzel · Jost",
      items: [{ id: "back", label: "Back" }],
      onPick: () => this.showMenu(),
      onBack: () => this.showMenu()
    });
  }

  private openRunes(): void {
    const w = this.world!;
    const offers = w.runeOffers;
    if (!offers) return;
    this.phase = "runes";
    this.devices.enabled = false;
    this.ui.showHud(true, false);
    this.ui.show({
      id: "runes",
      title: `SECTOR ${w.sector} · CLEAR`,
      subtitle: w.pendingPicks > 1 ? "Choose two" : "Choose one",
      layout: "cards",
      className: "clear",
      items: offers.map((id: RuneId, i) => {
        const r = runeById(id);
        return { id: String(i), label: `<span class="g">${r.glyph}</span>${r.name}`, detail: r.effect };
      }),
      onPick: (id) => this.pickRune(Number(id))
    });
  }

  /** Results lead with something done well before the score (GDD §22). */
  private showResults(): void {
    const w = this.world!;
    this.phase = "results";
    this.devices.enabled = false;
    this.ui.showHud(false, false);
    this.music.setState("results");
    const stats = (rows: Array<[string, string | number]>) => `<div class="t-stats">${rows.map(([k, v]) => `<span class="k">${k}</span><span class="v">${v}</span>`).join("")}</div>`;
    if (w.config.mode === "hundred") {
      const s = w.config.stage!;
      const cleared = w.outcome?.kind === "clear";
      const r = w.rating();
      const next = s.id < 80 ? stageById(s.id + 1) : undefined;
      this.ui.show({
        id: "results",
        title: `${String(s.id).padStart(3, "0")} · ${s.name.toUpperCase()}`,
        body: `${cleared ? `<div class="t-rating">${["", "◇", "◆", "✦"][r]}</div>` : ""}${stats([["Marks", `${w.marksPlaced}${cleared && r === 1 ? `<span class="t-next"> ◆ ${s.par}</span>` : ""}`], ["Score", w.score.total.toLocaleString("en-US")]])}${this.etchedLine()}`,
        items: [
          ...(cleared && next ? [{ id: "next", label: "Next" }] : []),
          { id: "retry", label: "Retry" },
          ...(!cleared && (this.failures.get(s.id) ?? 0) >= TUNING.onboarding.hintAfterFailures ? [{ id: "watch", label: "Watch a solution" }] : []),
          ...(cleared && !next && this.profile.actOneCleared ? [{ id: "endless", label: "Endless" }] : []),
          { id: "stages", label: "Stages" }
        ],
        onPick: (id) => {
          if (id === "next" && next) this.startStage(next.id);
          else if (id === "retry") this.retry();
          else if (id === "watch") void this.watchSolution(s.id);
          else if (id === "endless") this.startEndless();
          else this.showHundred();
        },
        onBack: () => this.showHundred()
      });
      return;
    }
    const daily = w.config.mode === "daily";
    const day = String(w.config.seed).replace("DAILY-", "");
    const streak = this.profile.data.dailyStreak;
    const dailyLine = daily
      ? `<div class="t-sub t-daily">${streak && streak.last === utcDay() ? `Streak <b>${streak.count}</b> · ` : ""}Next Daily <span data-countdown>${fmtCountdown(msToNextDaily())}</span></div>`
      : "";
    this.ui.show({
      id: "results",
      title: daily ? `DAILY #${dailyIndex(day)} · ${day}` : "THE FALL",
      body: `${stats([["Depth", w.depthRow], ["Score", w.score.total.toLocaleString("en-US")], ["Sector", w.sector], ...(w.score.bestChain > 2 ? [["Chain", w.score.bestChain] as [string, number]] : []), ...(w.perfectSectors ? [["Perfect", w.perfectSectors] as [string, number]] : []), ...(w.beaconsCollected ? [["Beacons", w.beaconsCollected] as [string, number]] : []), ...(w.config.assist ? [["Assist", "on"] as [string, string]] : [])])}${this.boardStatus !== "idle" ? `<div class="t-sub" data-board-status>${this.boardLine()}</div>` : ""}${dailyLine}${this.etchedLine()}`,
      items: [
        { id: "retry", label: "Retry" },
        { id: "share", label: "Share" },
        ...(daily ? [{ id: "card", label: "Share card" }] : []),
        { id: "menu", label: "Menu" }
      ],
      onPick: (id) => (id === "retry" ? this.retry() : id === "share" ? void (daily ? this.shareDailyText() : this.share()) : id === "card" ? void this.share() : this.showMenu()),
      onBack: () => this.showMenu()
    });
    if (daily) this.tickCountdown();
  }

  private etchedLine(): string {
    if (!this.runEtched.length) return "";
    return `<div class="t-etched">${this.runEtched.map((id) => `<span><img src="${etchingArt(id)}" alt="">${ETCHINGS.find((d) => d.id === id)!.name}</span>`).join("")}</div>`;
  }

  private countdownTimer = 0;
  private tickCountdown(): void {
    window.clearInterval(this.countdownTimer);
    this.countdownTimer = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>("[data-countdown]");
      if (!el) return window.clearInterval(this.countdownTimer);
      el.textContent = fmtCountdown(msToNextDaily());
    }, 1000);
  }

  /** Wordle-style text block for the finished Daily (brief §3.1); copied first, image is the secondary option. */
  dailyShareText(): string | null {
    const w = this.world;
    if (!w || w.config.mode !== "daily") return null;
    const day = String(w.config.seed).replace("DAILY-", "");
    const earned = [...this.trail.values()].filter((c) => !c.start);
    const b = this.boardStatus;
    const validated = typeof b === "object" && b.board === `daily:${day}`;
    const run = this.profile.data.dailyRuns[day];
    const origin = location.origin;
    return shareText({
      index: dailyIndex(day),
      depth: w.depthRow,
      perfect: w.perfectSectors,
      rank: validated ? b.rank : null,
      grid: silhouette(earned),
      url: run ? `${origin}/r/${run}` : `${origin}/d/${dailyIndex(day)}`
    });
  }

  private async shareDailyText(): Promise<void> {
    const text = this.dailyShareText();
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      /* clipboard blocked: fall back to the native sheet */
    }
    if (!ok) {
      const r = await this.sharer.share({ title: "Tessera", text });
      ok = r.shared;
    }
    this.lastSharedText = text;
    this.ui.notice(ok ? "Copied." : "Couldn't copy.");
  }
  /** Last text the Share button produced (verification). */
  lastSharedText = "";

  /** The run's share card (Daily: date; Endless: depth). */
  shareCard(): HTMLCanvasElement | null {
    const w = this.world;
    if (!w) return null;
    const label = w.config.mode === "daily" ? `Daily · ${String(w.config.seed).replace("DAILY-", "")}` : `Endless · Sector ${w.sector}`;
    return renderShareCard({ cells: [...this.trail.values()], depth: w.depthRow, score: w.score.total, label });
  }

  private async share(): Promise<void> {
    await document.fonts.ready; // the card is drawn on a canvas: make sure Jost/Cinzel are in
    const card = this.shareCard();
    const w = this.world;
    if (!card || !w) return;
    const file = await canvasToFile(card, "tessera.png");
    const r = await this.sharer.share({ title: "Tessera", text: `TESSERA · depth ${w.depthRow} · ${w.score.total.toLocaleString("en-US")}`, files: file ? [file] : [] });
    if (!r.shared && file) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = "tessera.png";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }
    this.ui.notice(r.method === "native" ? "Shared." : "Card saved.");
  }

  retry(): void {
    const c = this.config;
    this.audio.resume();
    if (!c) return this.startEndless();
    if (c.mode === "hundred" && c.stage) this.startStage(c.stage.id);
    else if (c.mode === "daily") this.startDaily(String(c.seed).replace("DAILY-", ""), false);
    else this.startEndless(c.sector ?? 1, this.flags.seed ?? undefined);
  }

  /** Deterministic manual stepping for tests/dev. */
  stepFrames(n: number): void {
    for (let i = 0; i < n; i++) {
      if (this.phase === "runes" && this.bot) this.pickRune(0);
      if (this.phase !== "playing") break;
      this.stepOnce();
    }
  }

  /** Resolve the open Rune pick (UI card or dev). */
  pickRune(i: number): void {
    if (this.phase !== "runes") return;
    this.pendingPick = i;
    this.ui.hide();
    this.phase = "playing";
    this.devices.clear();
    this.devices.enabled = true;
    this.last = performance.now();
  }

  get noInput(): FrameInput {
    return NO_INPUT;
  }
}
