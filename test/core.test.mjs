import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const core = createRequire(import.meta.url)('../out/core.js');

test('detects phases of real flutter output', () => {
  assert.equal(core.detectPhase(core.cleanLine("[  +99 ms] Running Gradle task 'assembleRelease'...")), 'gradle');
  assert.equal(core.detectPhase('Running Xcode build...'), 'xcode');
  assert.equal(core.detectPhase('Compiling lib/main.dart for the Web...'), 'web');
  assert.equal(core.detectPhase('✓ Built build/web'), 'built');
  assert.equal(core.detectPhase('Font asset was tree-shaken'), undefined);
});

test('counts the 75 gradle tasks of a real verbose apk build', () => {
  const lines = readFileSync(new URL('./apk_release_verbose.txt', import.meta.url), 'utf8').split('\n');
  assert.equal(lines.filter((l) => core.isStepLine('gradle', core.cleanLine(l))).length, 75);
});

test('parses typed commands', () => {
  assert.deepEqual(core.parseCommandLine('fvm flutter build ipa --release'), { kind: 'build', target: 'ipa', mode: 'release' });
  assert.deepEqual(core.parseCommandLine('flutter run -d macos && echo done'), { kind: 'run', target: 'macos', mode: 'debug' });
  assert.deepEqual(core.parseCommandLine('fbp --plain build web'), { kind: 'build', target: 'web', mode: 'release' });
  assert.equal(core.parseCommandLine('flutter pub get'), undefined);
  assert.equal(core.parseCommandLine('ls -la'), undefined);
});

test('problem lines skip gradle task noise', () => {
  assert.equal(core.isProblemLine('> Task :app:compileReleaseKotlin'), false);
  assert.equal(core.isProblemLine('> Could not resolve all files'), true);
});

test('estimate: learning, phases, overrun', () => {
  const t = { kind: 'build', target: 'apk', mode: 'release' };
  const fallback = core.profileFrom([], t);
  assert.equal(core.estimate(fallback, 90000, {}, {}).percent, 50);
  const recs = [1, 2, 3].map(() => ({ at: '', totalMs: 100000, phases: { resolve: 0, gradle: 10000, built: 95000 }, steps: { gradle: 80 } }));
  const p = core.profileFrom(recs, t);
  const e = core.estimate(p, 40000, { resolve: 0, gradle: 10000 }, { gradle: 40 }, 'gradle');
  assert.equal(e.confidence, 'good');
  assert.ok(e.percent >= 45 && e.percent <= 52, String(e.percent));
  const over = core.estimate(p, 400000, {}, {});
  assert.ok(over.percent <= 99);
  assert.equal(over.overrun, true);
  assert.equal(over.remainingMs, undefined);
});

test('tracker learns into a history file the Dart CLI can read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fbp-ts'));
  try {
    const h = new core.BuildHistory(join(dir, 'history.json'));
    let now = 1_000_000;
    const tr = new core.BuildTracker('/p', { kind: 'build', target: 'apk', mode: 'release' }, h, () => now);
    tr.addChunk("Running Gradle task 'assembleRelease'...\n");
    now += 50_000;
    tr.addChunk('✓ Built build/app/outputs/flutter-apk/app-release.apk\n');
    tr.finish(true);
    const json = JSON.parse(readFileSync(join(dir, 'history.json'), 'utf8'));
    assert.equal(json.version, 1);
    const rec = json.entries['/p|build apk|release'][0];
    assert.equal(rec.totalMs, 50000);
    assert.deepEqual(rec.phases, { gradle: 0, built: 50000 });

    // monotonic
    const t2 = new core.BuildTracker('/p', { kind: 'build', target: 'apk', mode: 'release' }, h, () => now);
    now += 25_000;
    const a = t2.estimate().fraction;
    now -= 20_000;
    assert.ok(t2.estimate().fraction >= a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spinner lines without newline still start a phase', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fbp-ts'));
  try {
    const h = new core.BuildHistory(join(dir, 'h.json'));
    const tr = new core.BuildTracker('/p', { kind: 'run', target: 'device', mode: 'debug' }, h);
    tr.addChunk('Launching lib/main.dart on iPhone 16 in debug mode...\n');
    assert.equal(tr.target.target, 'iPhone 16');
    const started = tr.addChunk('\x1b[1mRunning Xcode build...');
    assert.deepEqual(started, ['xcode']);
    tr.addChunk('\nFlutter run key commands.\n');
    assert.equal(tr.ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt history is ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fbp-ts'));
  try {
    const file = join(dir, 'h.json');
    writeFileSync(file, '{oops');
    const h = new core.BuildHistory(file);
    assert.deepEqual(h.all(), {});
    h.add('k', { at: '', totalMs: 5, phases: {}, steps: {} });
    assert.equal(h.recordsFor('k').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
