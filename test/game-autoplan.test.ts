import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callClaude } from '../scripts/game-autoplan/call-claude';
import { generateDashboard } from '../scripts/game-autoplan/dashboard';
import { runPipeline } from '../scripts/game-autoplan/runner';
import type { PipelineConfig } from '../scripts/game-autoplan/types';

// Only replace the model boundary. Run the real prompts, parsing, files and dashboard.
const original = callClaude;
let scores: number[];
const calls = mock(async (prompt: string) => {
  let text: string;
  if (prompt.includes('## Document to Score')) {
    text = JSON.stringify({
      dimensions: scores.map((score, i) => ({ dimension: String(i), score })),
      average: 10, pass: true, // The model's verdict is deliberately wrong.
    });
  } else if (prompt.includes('## Gap Analysis')) {
    text = 'Revised draft';
  } else {
    text = '{"weakest_section":"scope"}';
  }
  return { text, input_tokens: 1, output_tokens: 1, duration_ms: 0, cost_usd: 0 };
});
mock.module('../scripts/game-autoplan/call-claude', () => ({ callClaude: calls }));
afterAll(() => {
  mock.module('../scripts/game-autoplan/call-claude', () => ({ callClaude: original }));
});

let root: string;
let config: PipelineConfig;
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'autoplan-'));
  scores = [8, 8, 8, 7, 7, 7];
  fs.writeFileSync(join(root, 'demo.md'), 'Original draft');
  config = {
    input_dir: root, output_dir: join(root, 'out'), model: 'fixture', concurrency: 1,
    max_loops: 2, pass_threshold: 8, budget: 1, dry_run: false, resume: false,
  };
  calls.mockClear();
  log = spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  log.mockRestore();
  fs.rmSync(root, { recursive: true, force: true });
});

function savedScore(round: number) {
  return JSON.parse(fs.readFileSync(join(config.output_dir, 'demo', 'score-v' + round + '.json'), 'utf8'));
}

for (const [threshold, status, rounds] of [
  [7, 'pass', 1], [7.5, 'pass', 1], [8, 'max_loops', 2],
] as const) {
  test('7.5 at threshold ' + threshold + ' agrees across every stage', async () => {
    const { results, costSummary } = await runPipeline({ ...config, pass_threshold: threshold });
    const passed = status === 'pass';
    expect(results[0].error).toBeUndefined();
    expect(results[0].status).toBe(status);
    expect(results[0].rounds).toHaveLength(rounds);
    expect(calls).toHaveBeenCalledTimes(1 + 2 * rounds);
    expect(log).toHaveBeenCalledWith('  [demo] Round 1 score: 7.5 ' + (passed ? '✓' : '✗'));
    for (let i = 1; i <= rounds; i++) {
      expect(savedScore(i)).toMatchObject({ average: 7.5, pass: passed });
    }
    generateDashboard(results, costSummary, config.output_dir);
    const dashboard = JSON.parse(fs.readFileSync(join(config.output_dir, 'dashboard.json'), 'utf8'));
    expect(dashboard.results[0]).toMatchObject({ status, rounds, final_score: 7.5 });
    expect(fs.readFileSync(join(config.output_dir, 'dashboard.md'), 'utf8')).toContain(' ' + status + ' |');
  });
}

test('resume rechecks saved scores when the threshold changes, including the best round', async () => {
  await runPipeline({ ...config, pass_threshold: 7 });
  expect(savedScore(1).pass).toBe(true);
  calls.mockClear();
  const higher = await runPipeline({ ...config, resume: true });
  expect(higher.results[0].status).toBe('max_loops');
  expect(higher.results[0].rounds.map(r => r.score.pass)).toEqual([false, false]);
  expect(calls).toHaveBeenCalledTimes(2);
  expect(savedScore(1).pass).toBe(false);

  calls.mockClear();
  const lower = await runPipeline({ ...config, pass_threshold: 7.5, resume: true });
  expect(lower.results[0].status).toBe('pass');
  expect(lower.results[0].rounds.map(r => r.score.pass)).toEqual([true]);
  expect(calls).not.toHaveBeenCalled();
  expect(savedScore(1).pass).toBe(true);
  expect(savedScore(2).pass).toBe(true);

  const expanded = await runPipeline({ ...config, max_loops: 3, resume: true });
  expect(expanded.results[0].rounds.map(r => r.score.pass)).toEqual([false, false, false]);
  expect(calls).toHaveBeenCalledTimes(2);
});

test('resume after the last round ignores a stale pass without running the model', async () => {
  await runPipeline({ ...config, pass_threshold: 7 });
  calls.mockClear();
  const { results } = await runPipeline({ ...config, resume: true, max_loops: 1 });
  expect(results[0].status).toBe('max_loops');
  expect(savedScore(1).pass).toBe(false);
  expect(calls).not.toHaveBeenCalled();
});

test('incomplete scores cannot pass even when the model says they do', async () => {
  scores = [];
  const { results } = await runPipeline(config);
  expect(results[0].status).toBe('error');
  expect(results[0].error).toContain('six dimension scores');
  expect(fs.existsSync(join(config.output_dir, 'demo', 'score-v1.json'))).toBe(false);
});

test('invalid thresholds are rejected before calling the model', async () => {
  for (const threshold of [-1, 11, NaN, Infinity]) {
    await expect(runPipeline({ ...config, pass_threshold: threshold })).rejects.toThrow('--threshold');
  }
  expect(calls).not.toHaveBeenCalled();
});

function response(text: string) {
  return { text, input_tokens: 1, output_tokens: 1, duration_ms: 0, cost_usd: 0 };
}

test('missing playtests prompt for an observation plan, including on later revisions', async () => {
  const plan = '待驗證的試玩計畫：觀察玩家會不會自行衝刺。';
  calls.mockResolvedValueOnce(response('{"findings":[]}'))
    .mockResolvedValueOnce(response(plan));
  await runPipeline(config);
  const [interrogate, fix, score, nextFix] = calls.mock.calls.map(([prompt]) => prompt);
  expect(interrogate).toMatch(/Q5[^]*evidence_found[^]*empty string/i);
  for (const prompt of [fix, nextFix]) {
    expect(prompt).toMatch(/playtest plan \(unverified\)/i);
    expect(prompt).toMatch(/observe[^.]*without hints/i);
    expect(prompt).toMatch(/never invent[^.]*observations[^.]*counts[^.]*quotes/i);
    expect(prompt).not.toMatch(/describe a realistic observation|watched 5 players|add specific numbers|do not flag anything/i);
  }
  expect(nextFix).toContain(plan);
  expect(score).toContain(plan);
  expect(score).toMatch(/0-2:[^.]*plan/i);
  expect(score).toMatch(/no credit[^.]*plan/i);
  expect(score).toContain('Source excerpts for Q5\n\n[]');
});

test('only original Q5 excerpts reach the independent scorer, even on resume', async () => {
  const observation = '兩人未發現衝刺按鈕，其中一人說「我以為那是裝飾」。';
  const missing = '未記錄試玩時長。';
  const invented = '試玩 30 分鐘後，5 人全部發現按鈕。';
  fs.writeFileSync(join(root, 'demo.md'), ['Unrelated draft content', '', observation, missing].join('\r\n'));
  const analysis = { findings: [
    { question_id: 'Q1', evidence_found: 'Unrelated draft content' },
    { question_id: 'Q5', evidence_found: [observation, missing, invented].join('\n'), push_back: 'Private critique' },
  ] };
  calls.mockResolvedValueOnce(response(JSON.stringify(analysis)))
    .mockResolvedValueOnce(response('Revised draft <!-- REVISED: Q5 - Private rationale -->'));
  await runPipeline({ ...config, max_loops: 1 });
  await runPipeline({ ...config, resume: true });
  const [, fix, score, resumedFix, resumedScore] = calls.mock.calls.map(([prompt]) => prompt);
  for (const prompt of [fix, resumedFix]) {
    expect(prompt).toContain(observation);
    expect(prompt).toContain(missing);
    expect(prompt).not.toContain(invented);
    expect(prompt).toMatch(/preserve[^.]*observations/i);
  }
  for (const prompt of [score, resumedScore]) {
    expect(prompt).toContain(JSON.stringify([observation + '\n' + missing]));
    expect(prompt).not.toContain(invented);
    expect(prompt).not.toMatch(/Unrelated draft content|Private critique|Private rationale|previous round scored/);
    expect(prompt).toMatch(/credit only[^.]*source excerpts/i);
  }
});

test('rejects unsupported claims and a truncated excerpt that drops the original negation', async () => {
  const fragment = 'players discovered dash independently.';
  const stale = 'Everyone passed after five minutes.';
  fs.writeFileSync(join(root, 'demo.md'), 'No evidence that ' + fragment);
  calls.mockResolvedValueOnce(response(JSON.stringify({
    findings: [{ question_id: 'Q5', evidence_found: [stale, fragment].join('\n') }],
  })));
  const { results } = await runPipeline({ ...config, max_loops: 1 });
  expect(results[0].gap_analysis.findings[0].evidence_found).toBe('');
  const [, fix, score] = calls.mock.calls.map(([prompt]) => prompt);
  expect(fix).toContain('No evidence that ' + fragment);
  expect(fix).not.toContain(stale);
  expect(score).not.toContain(fragment);
  expect(score).not.toContain(stale);
  expect(score).toContain('Source excerpts for Q5\n\n[]');
});

test('Q5 keeps the hypothetical heading and paragraph around an exact match', async () => {
  const heading = '## 以下是假設，還沒試玩';
  const text = '3 人錯過提示';
  const paragraph = heading + '\n若僅做以下推測：\n' + text;
  fs.writeFileSync(join(root, 'demo.md'), paragraph + '\n\nOther section.');
  calls.mockResolvedValueOnce(response(JSON.stringify({
    findings: [{ question_id: 'Q5', evidence_found: text }],
  })));
  await runPipeline({ ...config, max_loops: 1 });
  await runPipeline({ ...config, resume: true });
  const [, fix, score, nextFix, nextScore] = calls.mock.calls.map(([prompt]) => prompt);
  for (const prompt of [fix, score, nextFix, nextScore]) {
    expect(prompt).toContain(JSON.stringify(paragraph));
    expect(prompt).toMatch(/exact quote may still be hypothetical/);
  }
  expect(score).not.toContain('Other section.');
});

test('resume cannot select another paragraph through shared Markdown separators', async () => {
  const row = '| Bridge | Missed dash |';
  const table = '## Playtest\n| Scene | Observed |\n| --- | --- |\n' + row;
  const unrelated = '## Ideas\n| Scene | To test |\n| --- | --- |\n| Beach | Untested |';
  fs.writeFileSync(join(root, 'demo.md'), table + '\n\n' + unrelated);
  calls.mockResolvedValueOnce(response(JSON.stringify({
    findings: [{ question_id: 'Q5', evidence_found: row }],
  })));
  await runPipeline({ ...config, max_loops: 1 });
  await runPipeline({ ...config, resume: true });
  const [, , firstScore, nextFix, nextScore] = calls.mock.calls.map(([prompt]) => prompt);
  for (const prompt of [firstScore, nextFix, nextScore]) {
    expect(prompt).toContain(JSON.stringify(table));
    expect(prompt).not.toContain('Untested');
  }
});

test('no model calls or overwrites for old, missing or conflicting output', async () => {
  const dir = join(config.output_dir, 'demo');
  const resume = { ...config, resume: true };
  await expect(runPipeline(resume)).rejects.toThrow('new --output');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'gap-analysis.json'), '{}');
  fs.writeFileSync(join(dir, 'revised-v1.md'), 'Old unsupported claim');
  fs.writeFileSync(join(dir, 'score-v1.json'), '{}');
  await expect(runPipeline(resume)).rejects.toThrow('new --output');
  await expect(runPipeline(config)).rejects.toThrow('new --output');
  expect(fs.readFileSync(join(dir, 'revised-v1.md'), 'utf8')).toBe('Old unsupported claim');
  expect((await runPipeline({ ...resume, dry_run: true })).results).toEqual([]);
  expect(calls).not.toHaveBeenCalled();
});

test('preflight checks the whole batch before paying for another round', async () => {
  fs.writeFileSync(join(root, 'z.md'), 'Another draft');
  await runPipeline({ ...config, max_loops: 1 });
  const dir = join(config.output_dir, 'z');
  const resume = { ...config, resume: true };
  calls.mockClear();
  for (const [file, replacement] of [
    [join(root, 'z.md'), 'Changed source'],
    [join(dir, 'review-state.json'), '{"promptVersion":"old"}'],
    [join(dir, 'gap-analysis.json'), '{}'],
    [join(dir, 'revised-v1.md'), 'Unrelated draft'],
    [join(dir, 'score-v1.json'), JSON.stringify({ ...savedScore(1), dimensions: [] })],
  ]) {
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, replacement);
    await expect(runPipeline(resume)).rejects.toThrow('new --output');
    fs.writeFileSync(file, original);
  }
  await expect(runPipeline({ ...resume, model: 'other' })).rejects.toThrow('new --output');
  fs.copyFileSync(join(dir, 'score-v1.json'), join(dir, 'score-v2.json'));
  await expect(runPipeline(resume)).rejects.toThrow('new --output');
  expect(calls).not.toHaveBeenCalled();
});
