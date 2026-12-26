/**
 * Stage 3: Independent Game Design Scoring
 * Scores a document on 6 game dimensions (0-10). Does NOT see the fixer's reasoning.
 */

import type { ScoreResult, ApiCallResult } from './types';
import { scorePrompt } from './prompts';
import { callClaude } from './call-claude';

// Only the six dimension scores are inputs. The model and saved rounds may
// have supplied an incorrect average or a verdict for a different threshold.
export function grade(data: Omit<ScoreResult, 'average' | 'pass'>, threshold: number): ScoreResult {
  const dimensions = data?.dimensions;
  if (!Array.isArray(dimensions) || dimensions.length !== 6 ||
      dimensions.some(d => !Number.isFinite(d?.score) || d.score < 0 || d.score > 10)) {
    throw new Error('Expected six dimension scores between 0 and 10');
  }
  const total = dimensions.reduce((sum, d) => sum + d.score, 0);
  const average = Number((total / dimensions.length).toFixed(1));
  return { ...data, average, pass: average >= threshold };
}

export async function score(
  model: string,
  docContent: string,
  docId: string,
  round: number,
  threshold: number,
  playtestExcerpts: string[],
): Promise<ApiCallResult<ScoreResult>> {
  const prompt = scorePrompt(docContent, docId, round, playtestExcerpts);
  const result = await callClaude(prompt, model, 8192);

  const jsonMatch = result.text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Stage 3 returned non-JSON for ${docId}: ${result.text.slice(0, 200)}`);
  }

  return {
    data: grade(JSON.parse(jsonMatch[0]), threshold),
    tokens: { input: result.input_tokens, output: result.output_tokens },
  };
}
