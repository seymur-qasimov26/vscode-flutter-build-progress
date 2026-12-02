import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  BuildHistory,
  BuildTarget,
  BuildTracker,
  PHASE_LABELS,
  finishedText,
  formatDuration,
  parseCommandLine,
  profileFrom,
  targetLabel,
} from './core';

type Source = 'terminal' | 'debug';

interface ActiveBuild {
  tracker: BuildTracker;
  source: Source;
  /** false for `fbp …` in a terminal: the CLI records the build itself. */
  learn: boolean;
  /** Debug sessions stay hidden until something Flutter-like shows up. */
  visible: boolean;
  terminal?: vscode.Terminal;
  execution?: vscode.TerminalShellExecution;
  session?: vscode.DebugSession;
  notification?: { report: (percent: number, message: string) => void; done: () => void };
  done: boolean;
}

const history = new BuildHistory();
const active: ActiveBuild[] = [];
let status: vscode.StatusBarItem;
let hideTimer: NodeJS.Timeout | undefined;

function config() {
  const c = vscode.workspace.getConfiguration('flutterBuildProgress');
  return {
    trackTerminal: c.get<boolean>('trackTerminal', true),
    trackDebugSessions: c.get<boolean>('trackDebugSessions', true),
    notification: c.get<'progress' | 'finish' | 'off'>('notification', 'progress'),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  status = vscode.window.createStatusBarItem('flutterBuildProgress.status', vscode.StatusBarAlignment.Left, 100);
  status.name = 'Flutter Build Progress';
  status.command = 'flutterBuildProgress.focus';
  context.subscriptions.push(status);

  const timer = setInterval(render, 500);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });

  context.subscriptions.push(
    vscode.commands.registerCommand('flutterBuildProgress.build', buildCommand),
    vscode.commands.registerCommand('flutterBuildProgress.showHistory', showHistory),
    vscode.commands.registerCommand('flutterBuildProgress.clearHistory', async () => {
      const ok = await vscode.window.showWarningMessage('Forget all learned Flutter build times?', { modal: true }, 'Clear');
      if (ok === 'Clear') history.clear();
    }),
    vscode.commands.registerCommand('flutterBuildProgress.focus', () => {
      const b = current();
      if (b?.terminal) b.terminal.show();
      else if (b?.session) vscode.commands.executeCommand('workbench.debug.action.toggleRepl');
      else showHistory();
    }),
  );

  // ── Terminal: flutter build / flutter run typed by the user ──
  context.subscriptions.push(
    vscode.window.onDidStartTerminalShellExecution(async (e) => {
      if (!config().trackTerminal) return;
      const commandLine = e.execution.commandLine.value;
      const target = parseCommandLine(commandLine);
      if (!target) return;
      const cwd = e.execution.cwd?.fsPath ?? e.shellIntegration.cwd?.fsPath ?? defaultProjectDir();
      if (!cwd) return;
      const b: ActiveBuild = {
        tracker: new BuildTracker(projectRoot(cwd), target, history),
        source: 'terminal',
        learn: !/(^|\s|\/)fbp(\s|$)/.test(commandLine),
        visible: true,
        terminal: e.terminal,
        execution: e.execution,
        done: false,
      };
      startBuild(b);
      try {
        for await (const chunk of e.execution.read()) {
          if (b.done) break;
          b.tracker.addChunk(chunk);
          if (b.tracker.target.kind === 'run' && b.tracker.ready) {
            endBuild(b, true);
            break;
          }
        }
      } catch {
        // Stream closed; the end event decides the outcome.
      }
    }),
    vscode.window.onDidEndTerminalShellExecution((e) => {
      const b = active.find((x) => x.execution === e.execution);
      if (b) endBuild(b, e.exitCode === 0, e.exitCode);
    }),
    vscode.window.onDidCloseTerminal((t) => {
      for (const b of active.filter((x) => x.terminal === t)) endBuild(b, false);
    }),
  );

  // ── Debug sessions: F5 / Run through the Dart & Flutter extension ──
  context.subscriptions.push(
    vscode.debug.registerDebugAdapterTrackerFactory('dart', {
      createDebugAdapterTracker(session) {
        if (!config().trackDebugSessions) return undefined;
        if (session.configuration.request === 'attach') return undefined;
        const cfg = session.configuration;
        const dir = cfg.cwd ?? session.workspaceFolder?.uri.fsPath ?? defaultProjectDir();
        if (!dir) return undefined;
        const target: BuildTarget = {
          kind: 'run',
          target: String(cfg.deviceId ?? 'device'),
          mode: String(cfg.flutterMode ?? 'debug'),
        };
        const b: ActiveBuild = {
          tracker: new BuildTracker(projectRoot(dir), target, history),
          source: 'debug',
          learn: true,
          visible: false,
          session,
          done: false,
        };
        startBuild(b);
        const show = () => {
          if (!b.visible) {
            b.visible = true;
            render();
          }
        };
        return {
          onDidSendMessage(m: any) {
            if (b.done || m?.type !== 'event') return;
            const body = m.body ?? {};
            switch (m.event) {
              case 'output':
                if (typeof body.output === 'string' && b.tracker.addChunk(body.output).length) show();
                break;
              case 'progressStart':
              case 'progressUpdate':
                for (const t of [body.title, body.message]) {
                  if (typeof t === 'string' && b.tracker.addLine(t.replace(/…$/, '...'))) show();
                }
                break;
              case 'flutter.appStart':
                b.tracker.refine({
                  target: String(body.deviceId ?? b.tracker.target.target),
                  mode: String(body.mode ?? b.tracker.target.mode),
                });
                show();
                break;
              case 'flutter.appStarted':
                endBuild(b, true);
                break;
            }
          },
          onWillStopSession() {
            endBuild(b, false);
          },
          onExit() {
            endBuild(b, false);
          },
        };
      },
    }),
  );
}

export function deactivate(): void {
  for (const b of [...active]) endBuild(b, false);
}

// ── Build lifecycle ──────────────────────────────────────────────────────────

function startBuild(b: ActiveBuild): void {
  active.push(b);
  if (hideTimer) clearTimeout(hideTimer);
  const mode = config().notification;
  if (b.source === 'terminal' && mode === 'progress') {
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Flutter ${targetLabel(b.tracker.target)}`, cancellable: false },
      (progress) =>
        new Promise<void>((resolve) => {
          let last = 0;
          b.notification = {
            report(percent, message) {
              progress.report({ increment: Math.max(percent - last, 0), message });
              last = Math.max(last, percent);
            },
            done: resolve,
          };
        }),
    );
  }
  render();
}

function endBuild(b: ActiveBuild, success: boolean, exitCode?: number): void {
  if (b.done) return;
  b.done = true;
  const t = b.tracker;
  const usual = t.usualMs;
  const took = t.elapsedMs;
  if (b.learn) {
    try {
      t.finish(success);
    } catch {
      // History is best effort; never break the build UI.
    }
  }
  b.notification?.done();
  active.splice(active.indexOf(b), 1);
  if (!b.visible) {
    render();
    return;
  }
  const label = targetLabel(t.target);
  const mode = config().notification;
  if (b.source === 'terminal' && mode !== 'off') {
    if (success && t.target.kind === 'build') {
      vscode.window.showInformationMessage(`✓ Flutter ${label} — ${finishedText(took, usual)}`);
    } else if (!success && exitCode !== undefined) {
      vscode.window.showErrorMessage(`✗ Flutter ${label} failed after ${formatDuration(took)}`, 'Show terminal').then((a) => {
        if (a) b.terminal?.show();
      });
    }
  }
  if (active.some((x) => x.visible)) {
    render();
    return;
  }
  status.text = success
    ? `$(check) ${label} ${formatDuration(took)}`
    : `$(error) ${label} ${exitCode === undefined ? 'stopped' : 'failed'}`;
  status.tooltip = success ? finishedText(took, usual) : `Stopped after ${formatDuration(took)}`;
  status.backgroundColor = success ? undefined : new vscode.ThemeColor('statusBarItem.errorBackground');
  status.show();
  hideTimer = setTimeout(() => status.hide(), 15000);
}

function current(): ActiveBuild | undefined {
  return [...active].reverse().find((b) => b.visible);
}

function render(): void {
  const b = current();
  if (!b) {
    if (!hideTimer) status.hide();
    return;
  }
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = undefined;
  }
  const t = b.tracker;
  const e = t.estimate();
  const left = e.overrun ? 'longer than usual' : `~${formatDuration(e.remainingMs ?? 0)} left`;
  const others = active.filter((x) => x.visible).length - 1;
  status.text = `$(loading~spin) ${targetLabel(t.target)} ${e.percent}% · ${left}${others > 0 ? ` (+${others})` : ''}`;
  status.backgroundColor = undefined;
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**Flutter ${targetLabel(t.target)}** — ${e.percent}%\n\n`);
  md.appendMarkdown(`Phase: ${t.phase ? PHASE_LABELS[t.phase] : 'starting'}  \n`);
  md.appendMarkdown(`Elapsed: ${formatDuration(t.elapsedMs)} · ${left}  \n`);
  md.appendMarkdown(
    e.confidence === 'learning'
      ? `First build of this target here — learning its timing.`
      : `Based on ${t.samples} earlier build(s), usually ${formatDuration(e.expectedMs)}.`,
  );
  status.tooltip = md;
  status.show();
  b.notification?.report(e.percent, `${e.percent}% · ${formatDuration(t.elapsedMs)} · ${left}${t.phase ? ` · ${PHASE_LABELS[t.phase]}` : ''}`);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Nearest folder with a pubspec.yaml, so `cd android && …` still matches. */
function projectRoot(dir: string): string {
  let d = path.resolve(dir);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(d, 'pubspec.yaml'))) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return path.resolve(dir);
}

function defaultProjectDir(): string | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  return (folders.find((f) => fs.existsSync(path.join(f.uri.fsPath, 'pubspec.yaml'))) ?? folders[0])?.uri.fsPath;
}

async function flutterProjects(): Promise<string[]> {
  const files = await vscode.workspace.findFiles('**/pubspec.yaml', '**/{.dart_tool,build,node_modules,.symlinks,ephemeral}/**', 50);
  const dirs: string[] = [];
  for (const f of files) {
    try {
      const text = fs.readFileSync(f.fsPath, 'utf8');
      if (/^\s*flutter:\s*$/m.test(text) && /sdk:\s*flutter/.test(text)) dirs.push(path.dirname(f.fsPath));
    } catch {
      // ignore unreadable files
    }
  }
  return dirs.sort();
}

async function buildCommand(): Promise<void> {
  const projects = await flutterProjects();
  if (projects.length === 0) {
    vscode.window.showWarningMessage('No Flutter project (pubspec.yaml with the Flutter SDK) found in this workspace.');
    return;
  }
  const dir =
    projects.length === 1
      ? projects[0]
      : (await vscode.window.showQuickPick(projects.map((p) => ({ label: path.basename(p), description: p, p })), { placeHolder: 'Which project?' }))?.p;
  if (!dir) return;
  const targets = ['apk', 'appbundle', 'ipa', 'ios', 'web', 'macos', 'windows', 'linux'].filter((t) => {
    const folder = { apk: 'android', appbundle: 'android', ipa: 'ios', ios: 'ios' }[t as 'apk'] ?? t;
    return fs.existsSync(path.join(dir, folder));
  });
  const items = targets.map((t) => {
    const recs = history.recordsFor(`${dir}|build ${t}|release`);
    return {
      label: t,
      description: recs.length ? `release usually ${formatDuration(profileFrom(recs, { kind: 'build', target: t, mode: 'release' }).totalMs)}` : undefined,
    };
  });
  const target = await vscode.window.showQuickPick(items, { placeHolder: 'Build target' });
  if (!target) return;
  const mode = await vscode.window.showQuickPick(['release', 'profile', 'debug'], { placeHolder: 'Build mode' });
  if (!mode) return;
  const command = `flutter build ${target.label} --${mode}`;
  const terminal = vscode.window.createTerminal({ name: `Flutter ${target.label} ${mode}`, cwd: dir });
  terminal.show();
  const integration = terminal.shellIntegration ?? (await waitForShellIntegration(terminal, 4000));
  if (integration) {
    integration.executeCommand(command);
  } else {
    terminal.sendText(command);
    vscode.window.showWarningMessage(
      'Terminal shell integration is not active, so progress cannot be tracked for this terminal. Enable "terminal.integrated.shellIntegration.enabled".',
    );
  }
}

function waitForShellIntegration(terminal: vscode.Terminal, ms: number): Promise<vscode.TerminalShellIntegration | undefined> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      sub.dispose();
      resolve(undefined);
    }, ms);
    const sub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
      if (e.terminal !== terminal) return;
      clearTimeout(timeout);
      sub.dispose();
      resolve(e.shellIntegration);
    });
  });
}

async function showHistory(): Promise<void> {
  const all = history.all();
  const items = Object.entries(all).map(([key, recs]) => {
    const [dir, what, mode] = key.split('|');
    const [kind, target] = [what.split(' ')[0], what.split(' ').slice(1).join(' ')];
    const p = profileFrom(recs, { kind: kind as 'build' | 'run', target, mode });
    return {
      label: `${kind === 'run' ? `run ${target}` : target} ${mode}`,
      description: `usually ${formatDuration(p.totalMs)} · ${recs.length} build(s)`,
      detail: dir,
    };
  });
  if (items.length === 0) {
    vscode.window.showInformationMessage(`No Flutter builds learned yet (${history.file}).`);
    return;
  }
  await vscode.window.showQuickPick(items, { placeHolder: `Learned build times — ${history.file}` });
}
