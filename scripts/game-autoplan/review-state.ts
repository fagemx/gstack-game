import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GapAnalysis, PipelineConfig, RoundResult, ScoreResult } from './types';
import { grade } from './stage-score';

// Bump when changes to the questions, rewrite instructions or rubric invalidate prior reviews.
const PROMPT_VERSION = 'playtest-evidence-v1';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

interface ReviewState {
  promptVersion: string;
  source: string;
  model: string;
  gap: string;
  rounds: string[];
}

// Derived fields can change when a user resumes with a different threshold.
function roundDigest(draft: string, score: ScoreResult) {
  const { average, pass, ...inputs } = score;
  return digest(JSON.stringify([draft, inputs]));
}

export function checkpoint(outDir: string, state: ReviewState, round?: RoundResult) {
  if (round) state.rounds.push(roundDigest(round.revised_doc, round.score));
  fs.writeFileSync(path.join(outDir, 'review-state.json'), JSON.stringify(state, null, 2));
}

// Preflight the entire batch without writing artifacts or making model calls.
export function prepareReview(config: PipelineConfig, file: string) {
  const docFile = path.join(config.input_dir, file);
  const docId = path.basename(file, '.md');
  const docContent = fs.readFileSync(docFile, 'utf8');
  const outDir = path.join(config.output_dir, docId);
  const state: ReviewState = {
    promptVersion: PROMPT_VERSION, source: digest(docContent), model: config.model, gap: '', rounds: [],
  };
  const completed: RoundResult[] = [];
  let cachedGap: GapAnalysis | undefined;
  let cachedExcerpts: string[] = [];
  const files = fs.existsSync(outDir) ? fs.readdirSync(outDir) : [];
  const guidance = 'Run without --resume in a new --output directory.';
  if (!config.resume && files.length) throw new Error(`${file} already has output. ${guidance}`);
  if (config.resume) {
    const read = (name: string) => fs.readFileSync(path.join(outDir, name), 'utf8');
    try {
      const saved: ReviewState = JSON.parse(read('review-state.json'));
      if (saved.promptVersion !== state.promptVersion || saved.source !== state.source ||
          saved.model !== state.model || !Array.isArray(saved.rounds)) {
        throw new Error('source, prompt version or model mismatch');
      }
      const rawGap = read('gap-analysis.json');
      if (digest(rawGap) !== saved.gap) throw new Error('gap analysis changed');
      // Reusing the expanded text as a new query could match unrelated table separators.
      const { playtestExcerpts, ...gap } = JSON.parse(rawGap);
      if (!Array.isArray(playtestExcerpts) || playtestExcerpts.some(s => typeof s !== 'string')) {
        throw new Error('missing or invalid playtest excerpts');
      }
      cachedGap = gap as GapAnalysis;
      cachedExcerpts = playtestExcerpts;
      if (files.filter(f => /^score-v\d+\.json$/.test(f)).length !== saved.rounds.length) {
        throw new Error('inconsistent round count');
      }
      for (let i = 0; i < saved.rounds.length; i++) {
        const round = i + 1;
        const draft = read(`revised-v${round}.md`);
        const score = grade(JSON.parse(read(`score-v${round}.json`)), config.pass_threshold);
        if (roundDigest(draft, score) !== saved.rounds[i]) throw new Error(`round ${round} changed`);
        completed.push({ round, revised_doc: draft, score });
      }
      state.gap = saved.gap;
      state.rounds = saved.rounds;
    } catch (err: any) {
      throw new Error(`Cannot resume ${file} (${err.message}). ${guidance}`);
    }
  }
  return { docFile, docId, docContent, outDir, state, completed, cachedGap, cachedExcerpts };
}

export function saveGap(outDir: string, state: ReviewState, gap: GapAnalysis, playtestExcerpts: string[]) {
  const text = JSON.stringify({ ...gap, playtestExcerpts }, null, 2);
  fs.writeFileSync(path.join(outDir, 'gap-analysis.json'), text);
  state.gap = digest(text);
  checkpoint(outDir, state);
}
