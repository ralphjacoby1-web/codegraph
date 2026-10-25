/**
 * Public API of @codegraph/eval (phase 10): measures how well the agent answers, so changes to the
 * model, the prompt, the tools or the map are decided with numbers.
 *
 * Depends on the agent (`askRepo`, the model clients, the transcripts) and on core (indexes,
 * tools). The CLI (`codegraph eval …`) is a thin adapter over these functions.
 */
export { aggregate, summarizeCases, type CaseSummary, type GroupSummary, type RunAggregate } from "./aggregate.ts";
export { agreement, answerId, calibrationKey, readCalibrationFile, selectForCalibration, writeCalibrationFile, type Agreement, type CalibrationCandidate, type CalibrationItem, type CalibrationKey, type HumanGrade } from "./calibrate.ts";
export {
  classifyCase,
  compareRuns,
  EFFICIENCY_METRICS,
  efficiencyValue,
  fewCases,
  metricValue,
  MIN_DELTA,
  type CaseComparison,
  type DeltaInterval,
  type EfficiencyMetric,
  type MetricName,
  type RunComparison,
} from "./compare.ts";
export {
  DatasetError,
  LANGUAGES,
  loadDataset,
  QUESTION_TYPES,
  selectCases,
  SETS,
  type Dataset,
  type EvalCase,
  type EvalSet,
  type ExpectedLocation,
  type Fact,
  type QuestionType,
  type RepoSpec,
} from "./dataset.ts";
export { estimateRun, type CostEstimate, type CostRange, type PastCost } from "./estimate.ts";
export {
  inferProvider,
  JUDGE_PROMPT_HASH,
  JUDGE_SYSTEM_PROMPT,
  judgeAnswer,
  judgeUserMessage,
  parseVerdict,
  ruleScore,
  type JudgeConfig,
  type JudgeResult,
  type Verdict,
} from "./judge.ts";
export { citedLocations, covered, overlaps, resolveExpected, toolLocations, type ResolvedLocation, type SeenLocation } from "./locations.ts";
export { caseMetrics, type CaseMetrics } from "./metrics.ts";
export { checkoutDir, checkoutState, prepareRepo } from "./prepare.ts";
export { rejudgeRun, type RejudgeEvent } from "./rejudge.ts";
export { clientForProvider, closeAll, EvalSetupError, prepareRun, runEval, type PreparedRun, type RunEvalOptions, type RunEvent } from "./runner.ts";
export {
  allPreviousResults,
  newRunId,
  openRun,
  readResults,
  readSummary,
  resumeKey,
  runsDir,
  type CaseResult,
  type RunConfig,
  type RunFingerprint,
  type RunHandle,
  type RunMeta,
  type RunState,
} from "./runStore.ts";
export { bootstrapMeanDiff, cohenKappa, mean, quantile, sd, seededRandom, signTest } from "./stats.ts";
