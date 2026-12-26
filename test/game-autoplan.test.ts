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
