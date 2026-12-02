// Editor-independent core: phase detection, history and the estimate.
// Mirrors the Dart package `flutter_build_progress` and shares its history
// file (~/.flutter_build_progress/history.json), so the CLI and the editor
// learn from each other's builds.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type PhaseId =
  | 'launch' | 'resolve' | 'pod' | 'gradle' | 'xcode' | 'windows' | 'linux'
  | 'web' | 'built' | 'ipa' | 'install' | 'sync';

export const PHASE_LABELS: Record<PhaseId, string> = {
  launch: 'Launching',
  resolve: 'Resolving dependencies',
  pod: 'pod install',
  gradle: 'Gradle',
  xcode: 'Xcode',
  windows: 'Windows build',
  linux: 'Linux build',
  web: 'Compiling for the web',
  built: 'Built',
  ipa: 'Exporting IPA',
  install: 'Installing',
  sync: 'Syncing files',
};

const ANSI = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g;
const VERBOSE_PREFIX = /^\[\s*[+0-9a-z ]*(?:ms|s)?\s*\]\s?/;

/** Removes ANSI escapes, spinner frames and flutter's `-v` prefix. */
export function cleanLine(raw: string): string {
  let s = raw.replace(ANSI, '');
  const cr = s.lastIndexOf('\r');
  if (cr >= 0 && cr < s.length - 1) s = s.substring(cr + 1);
  s = s.replace(/[\b\r]/g, '');
  return s.replace(VERBOSE_PREFIX, '').trimEnd();
}

export function isVerboseLine(raw: string): boolean {
  return VERBOSE_PREFIX.test(raw.replace(ANSI, ''));
}

const PHASES: [PhaseId, RegExp][] = [
  ['launch', /^Launching .+ in (debug|profile|release) mode/],
  ['resolve', /^(Resolving dependencies|Got dependencies|Downloading packages|Running "flutter pub get")/],
  ['pod', /^Running pod install/],
  ['gradle', /^Running Gradle task '/],
  ['xcode', /^(Running Xcode build|Archiving \S|Building macOS application|Building \S+ for (device|simulator))/],
  ['windows', /^Building Windows application/],
  ['linux', /^Building Linux application/],
  ['web', /^Compiling .+ for the Web/],
  ['built', /^✓ Built /],
  ['ipa', /^Building .*IPA/],
  ['install', /^Installing \S/],
  ['sync', /^Syncing files to device/],
];

export function detectPhase(line: string): PhaseId | undefined {
  for (const [id, re] of PHASES) if (re.test(line)) return id;
  return undefined;
}

const LAUNCH = /^Launching .+ on (.+?) in (debug|profile|release) mode/;
export function parseLaunch(line: string): { device: string; mode: string } | undefined {
  const m = LAUNCH.exec(line);
  return m ? { device: m[1], mode: m[2] } : undefined;
}

const READY = /^(Flutter run key commands|A Dart VM Service on .+ is available|The Flutter DevTools debugger and profiler)/;
export function isRunReady(line: string): boolean {
  return READY.test(line);
}

const STEPS: Partial<Record<PhaseId, RegExp>> = {
  gradle: /^> Task :/,
  xcode: new RegExp(
    '^(CompileSwift|SwiftCompile|CompileC|Ld|CodeSign|ProcessInfoPlistFile|' +
      'CopySwiftLibs|PhaseScriptExecution|SwiftDriver\\w*|SwiftEmitModule|' +
      'GenerateDSYMFile|CompileAssetCatalog\\w*|CompileStoryboard|CompileXIB|' +
      'Copy|MkDir|Touch|Libtool|ProcessProductPackaging\\w*|' +
      'SwiftExplicitDependency\\w*|ScanDependencies|Validate\\w*|' +
      'RegisterExecutionPolicyException|WriteAuxiliaryFile|' +
      'CreateBuildDirectory|ExtractAppIntentsMetadata|LinkStoryboards|' +
      'SwiftMergeGeneratedHeaders) ',
  ),
};
export function isStepLine(phase: PhaseId, line: string): boolean {
  return STEPS[phase]?.test(line) ?? false;
}

const PROBLEM = /(^FAILURE|^BUILD FAILED|^\* What went wrong|^Error|^error:|: error:|^e: |Exception|^Target \S+ failed|failed with exit code|^Could not|^> (?!Task |Configure ))/;
export function isProblemLine(line: string): boolean {
  return PROBLEM.test(line);
}

// ─── Targets ────────────────────────────────────────────────────────────────

export interface BuildTarget {
  kind: 'build' | 'run';
  target: string; // apk, ipa, web… or the device for run
  mode: string; // debug | profile | release
}

export function targetLabel(t: BuildTarget): string {
  return t.kind === 'run' ? `run ${t.target} ${t.mode}` : `${t.target} ${t.mode}`;
}

/** Parses arguments after `flutter`. */
export function parseArgs(args: string[]): BuildTarget | undefined {
  const rest = args.filter((a) => a !== '-v' && a !== '--verbose');
  const i = rest.findIndex((a) => !a.startsWith('-'));
  if (i < 0) return undefined;
  let mode: string | undefined;
  for (const a of rest) {
    if (a === '--release') mode = 'release';
    if (a === '--profile') mode = 'profile';
    if (a === '--debug') mode = 'debug';
  }
  if (rest[i] === 'build') {
    const target = rest.slice(i + 1).find((a) => !a.startsWith('-'));
    return target ? { kind: 'build', target, mode: mode ?? 'release' } : undefined;
  }
  if (rest[i] === 'run') {
    let device = 'device';
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j];
      if ((a === '-d' || a === '--device-id') && j + 1 < rest.length) device = rest[j + 1];
      else if (a.startsWith('--device-id=')) device = a.substring('--device-id='.length);
    }
    return { kind: 'run', target: device, mode: mode ?? 'debug' };
  }
  return undefined;
}

/** Recognises `flutter build …` / `fvm flutter run …` typed in a shell. */
export function parseCommandLine(commandLine: string): BuildTarget | undefined {
  // Only the first command of `a && b`, and not our own `fbp` wrapper twice.
  const words = commandLine.trim().split(/\s+/);
  const i = words.findIndex((w) => w === 'flutter' || w.endsWith('/flutter') || w === 'flutter.bat' || w === 'fbp');
  if (i < 0) return undefined;
  let rest = words.slice(i + 1);
  if (words[i] === 'fbp') rest = rest.filter((w) => !w.startsWith('--json') && w !== '--plain' && w !== '--raw' && w !== '--no-steps' && !w.startsWith('--flutter='));
  const end = rest.findIndex((w) => w === '&&' || w === '||' || w === ';' || w === '|');
  return parseArgs(end < 0 ? rest : rest.slice(0, end));
}

// ─── History ────────────────────────────────────────────────────────────────

export interface BuildRecord {
  at: string;
  totalMs: number;
  phases: Record<string, number>;
  steps: Record<string, number>;
}

export const KEEP = 10;

export function defaultHistoryPath(): string {
  const home = process.env.FLUTTER_BUILD_PROGRESS_HOME ?? path.join(os.homedir(), '.flutter_build_progress');
  return path.join(home, 'history.json');
}

export function historyKey(projectDir: string, t: BuildTarget): string {
  return `${projectDir}|${t.kind} ${t.target}|${t.mode}`;
}

export class BuildHistory {
  constructor(readonly file: string = defaultHistoryPath()) {}

  all(): Record<string, BuildRecord[]> {
    try {
      const json = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const out: Record<string, BuildRecord[]> = {};
      for (const [k, v] of Object.entries(json.entries ?? {})) {
        if (!Array.isArray(v)) continue;
        out[k] = v.filter((r) => r && typeof r.totalMs === 'number' && r.totalMs > 0).map((r) => ({
          at: String(r.at),
          totalMs: Math.round(r.totalMs),
          phases: r.phases ?? {},
          steps: r.steps ?? {},
        }));
      }
      return out;
    } catch {
      return {};
    }
  }

  recordsFor(key: string): BuildRecord[] {
    return this.all()[key] ?? [];
  }

  add(key: string, record: BuildRecord): void {
    const all = this.all();
    const list = [...(all[key] ?? []), record];
    all[key] = list.length > KEEP ? list.slice(list.length - KEEP) : list;
    this.write(all);
  }

  clear(): void {
    this.write({});
  }

  private write(all: Record<string, BuildRecord[]>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: all }, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

// ─── Estimate ───────────────────────────────────────────────────────────────

export type Confidence = 'learning' | 'low' | 'good';

export interface Estimate {
  fraction: number; // 0 – 0.99
  percent: number; // 0 – 99
  remainingMs?: number; // undefined when running longer than usual
  expectedMs: number;
  confidence: Confidence;
  overrun: boolean;
}

export interface Profile {
  totalMs: number;
  phaseAt: Record<string, number>;
  steps: Record<string, number>;
  samples: number;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export function defaultTotalMs(t: BuildTarget): number {
  const s = 1000;
  if (t.kind === 'run') return 90 * s;
  const release = t.mode !== 'debug';
  switch (t.target) {
    case 'ipa':
    case 'ios':
    case 'ios-framework':
      return (release ? 300 : 180) * s;
    case 'apk':
    case 'appbundle':
    case 'aar':
      return (release ? 180 : 90) * s;
    case 'web':
      return 60 * s;
    default:
      return 150 * s;
  }
}

export function profileFrom(records: BuildRecord[], target: BuildTarget, window = 5): Profile {
  if (records.length === 0) return { totalMs: defaultTotalMs(target), phaseAt: {}, steps: {}, samples: 0 };
  const recent = records.slice(-window);
  const collect = (pick: (r: BuildRecord) => Record<string, number>) => {
    const ids = new Set(recent.flatMap((r) => Object.keys(pick(r))));
    const out: Record<string, number> = {};
    for (const id of ids) out[id] = median(recent.map((r) => pick(r)[id]).filter((v) => typeof v === 'number'));
    return out;
  };
  return {
    totalMs: median(recent.map((r) => r.totalMs)),
    phaseAt: collect((r) => r.phases),
    steps: collect((r) => r.steps),
    samples: recent.length,
  };
}

export function estimate(p: Profile, elapsedMs: number, phasesSeen: Record<string, number>, stepsSeen: Record<string, number>, currentPhase?: string): Estimate {
  const total = Math.max(p.totalMs, 1);
  let raw: number;
  const start = currentPhase === undefined ? undefined : p.phaseAt[currentPhase];
  const seenAt = currentPhase === undefined ? undefined : phasesSeen[currentPhase];
  if (start !== undefined && seenAt !== undefined) {
    const next = Object.values(p.phaseAt).filter((v) => v > start).reduce((a, b) => Math.min(a, b), total);
    const span = Math.max(next - start, 1);
    let f = (elapsedMs - seenAt) / span;
    const expectedSteps = p.steps[currentPhase!] ?? 0;
    const steps = stepsSeen[currentPhase!] ?? 0;
    if (expectedSteps >= 10 && steps > 0) f = 0.75 * (steps / expectedSteps) + 0.25 * f;
    raw = (start + Math.min(Math.max(f, 0), 0.98) * span) / total;
    raw = Math.max(raw, Math.min(elapsedMs / total, 0.9) * 0.5);
  } else {
    raw = elapsedMs / total;
  }
  const overrun = raw > 0.9 && elapsedMs > total;
  let fraction = raw <= 0.9 ? Math.max(raw, 0) : 0.9 + 0.09 * (1 - Math.exp(-(raw - 0.9) / 0.1));
  fraction = Math.min(Math.max(fraction, 0), 0.99);
  let remainingMs: number | undefined;
  if (!overrun) {
    const speed = fraction > 0.15 ? Math.min(Math.max(elapsedMs / (fraction * total), 0.5), 3) : 1;
    remainingMs = Math.max(Math.round((1 - fraction) * total * speed), 0);
  }
  return {
    fraction,
    percent: Math.min(Math.max(Math.floor(fraction * 100), 0), 99),
    remainingMs,
    expectedMs: total,
    confidence: p.samples === 0 ? 'learning' : p.samples < 3 ? 'low' : 'good',
    overrun,
  };
}

// ─── Tracker ────────────────────────────────────────────────────────────────

export class BuildTracker {
  readonly startedAt: number;
  private profile: Profile;
  private readonly phases: Record<string, number> = {};
  private readonly steps: Record<string, number> = {};
  private current?: PhaseId;
  private shown = 0;
  private verbose = false;
  private partial = '';
  ready = false;
  readonly problems: string[] = [];

  constructor(
    readonly projectDir: string,
    public target: BuildTarget,
    readonly history: BuildHistory,
    private readonly clock: () => number = Date.now,
  ) {
    this.startedAt = clock();
    this.profile = profileFrom(history.recordsFor(this.key), target);
  }

  get key(): string {
    return historyKey(this.projectDir, this.target);
  }
  get phase(): PhaseId | undefined {
    return this.current;
  }
  get samples(): number {
    return this.profile.samples;
  }
  get usualMs(): number | undefined {
    return this.profile.samples === 0 ? undefined : this.profile.totalMs;
  }
  get elapsedMs(): number {
    return this.clock() - this.startedAt;
  }

  /** Changes the device / mode once known (re-reads the history). */
  refine(t: Partial<BuildTarget>): void {
    this.target = { ...this.target, ...t };
    this.profile = profileFrom(this.history.recordsFor(this.key), this.target);
  }

  /** Feeds a chunk of output (may hold several or partial lines). */
  addChunk(chunk: string): PhaseId[] {
    const text = this.partial + chunk;
    const lines = text.split('\n');
    this.partial = lines.pop() ?? '';
    const started: PhaseId[] = [];
    for (const l of lines) {
      const p = this.addLine(l);
      if (p) started.push(p);
    }
    // Spinner lines never end with \n; look at the pending part too.
    const p = this.peek(this.partial);
    if (p) started.push(p);
    return started;
  }

  private peek(raw: string): PhaseId | undefined {
    const line = cleanLine(raw);
    const p = detectPhase(line);
    if (p && this.phases[p] === undefined) {
      this.phases[p] = this.elapsedMs;
      this.current = p;
      return p;
    }
    return undefined;
  }

  addLine(raw: string): PhaseId | undefined {
    if (!this.verbose && isVerboseLine(raw)) this.verbose = true;
    const line = cleanLine(raw);
    if (!line) return undefined;
    if (isProblemLine(line)) {
      this.problems.push(line);
      if (this.problems.length > 60) this.problems.shift();
    }
    const launch = parseLaunch(line);
    if (launch && this.target.kind === 'run' && this.target.target === 'device') {
      this.refine({ target: launch.device, mode: launch.mode });
    }
    if (this.target.kind === 'run' && isRunReady(line)) this.ready = true;
    if (this.current && isStepLine(this.current, line)) {
      this.steps[this.current] = (this.steps[this.current] ?? 0) + 1;
    }
    const p = detectPhase(line);
    if (p && this.phases[p] === undefined) {
      this.phases[p] = this.elapsedMs;
      this.current = p;
      return p;
    }
    return undefined;
  }

  estimate(): Estimate {
    const e = estimate(this.profile, this.elapsedMs, this.phases, this.verbose ? this.steps : {}, this.current);
    if (e.fraction < this.shown) {
      return { ...e, fraction: this.shown, percent: Math.min(Math.floor(this.shown * 100), 99) };
    }
    this.shown = e.fraction;
    return e;
  }

  /** Ends the build; successful ones are learned. */
  finish(success: boolean): BuildRecord | undefined {
    if (!success) return undefined;
    const record: BuildRecord = {
      at: new Date(this.clock()).toISOString(),
      totalMs: this.elapsedMs,
      phases: { ...this.phases },
      steps: this.verbose ? { ...this.steps } : {},
    };
    this.history.add(this.key, record);
    return record;
  }
}

// ─── Formatting ─────────────────────────────────────────────────────────────

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const two = (v: number) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}

export function finishedText(tookMs: number, usualMs?: number): string {
  const base = `Done in ${formatDuration(tookMs)}`;
  if (usualMs === undefined) return `${base} (first build of this target — learned)`;
  const diff = Math.round(tookMs / 1000) - Math.round(usualMs / 1000);
  if (Math.abs(diff) < 5) return `${base} (as usual)`;
  return `${base} (${formatDuration(Math.abs(diff) * 1000)} ${diff < 0 ? 'faster' : 'slower'} than usual)`;
}
