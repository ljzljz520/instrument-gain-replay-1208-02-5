import { ReplayEngine } from './replay-engine.js';
import { buildStaircaseBytes } from './staircase.js';
import { ACCURACY_TOLERANCE } from './staircase.js';

export function evaluateStaircaseGroup(group, options = {}) {
  const engine = new ReplayEngine({ now: options.now });
  engine.feed(buildStaircaseBytes(group, options.frameOptions ?? {}));

  const checks = [];
  const boundaryChecks = [];
  let maxError = 0;

  for (const channel of group.channels) {
    const state = engine.instruments.get(channel.instrumentId);
    if (!state) throw new Error(`engine missing instrument ${channel.instrumentId}`);
    const expectedPoints = channel.blocks.flatMap((block) =>
      block.points.map((point) => ({ ...point, gear: block.gear })));
    if (state.samples.length !== expectedPoints.length) {
      throw new Error(
        `group ${group.id} instrument ${channel.code}: expected ${expectedPoints.length} samples, got ${state.samples.length}`,
      );
    }

    expectedPoints.forEach((expected, index) => {
      const actual = state.samples[index];
      const error = Math.abs(actual.calibrated - expected.standard);
      maxError = Math.max(maxError, error);
      checks.push({
        groupId: group.id,
        instrumentId: channel.instrumentId,
        instrumentCode: channel.code,
        gear: expected.gear,
        step: expected.step,
        tsMs: expected.tsMs,
        raw: expected.raw,
        standard: expected.standard,
        calibrated: actual.calibrated,
        error,
        withinTolerance: error <= ACCURACY_TOLERANCE + Number.EPSILON,
      });
    });

    for (let transitionIndex = 0; transitionIndex < group.transitions.length; transitionIndex += 1) {
      const transition = group.transitions[transitionIndex];
      const oldBlock = channel.blocks[transitionIndex];
      const newBlock = channel.blocks[transitionIndex + 1];
      const oldExpected = oldBlock.points[oldBlock.points.length - 1];
      const newExpected = newBlock.points[0];
      const oldIndex = channel.blocks.slice(0, transitionIndex + 1)
        .reduce((sum, block) => sum + block.points.length, 0) - 1;
      const newIndex = oldIndex + 1;
      const oldActual = state.samples[oldIndex];
      const newActual = state.samples[newIndex];
      const beforeError = Math.abs(oldActual.calibrated - oldExpected.standard);
      const afterError = Math.abs(newActual.calibrated - newExpected.standard);
      boundaryChecks.push({
        groupId: group.id,
        instrumentId: channel.instrumentId,
        instrumentCode: channel.code,
        transition,
        before: {
          gear: transition.fromGear,
          raw: oldExpected.raw,
          standard: oldExpected.standard,
          calibrated: oldActual.calibrated,
          error: beforeError,
        },
        after: {
          gear: transition.toGear,
          raw: newExpected.raw,
          standard: newExpected.standard,
          calibrated: newActual.calibrated,
          error: afterError,
        },
        withinTolerance: beforeError <= ACCURACY_TOLERANCE && afterError <= ACCURACY_TOLERANCE,
      });
      maxError = Math.max(maxError, beforeError, afterError);
    }
  }

  return {
    groupId: group.id,
    tolerance: ACCURACY_TOLERANCE,
    sampleCount: checks.length,
    boundaryCount: boundaryChecks.length,
    maxError,
    passed: maxError <= ACCURACY_TOLERANCE + Number.EPSILON,
    checks,
    boundaryChecks,
    engineStats: engine.getStats(),
    switches: engine.switches.length,
  };
}

export function evaluateAllStaircaseGroups(groups, options = {}) {
  const results = groups.map((group) => evaluateStaircaseGroup(group, options));
  const maxError = Math.max(...results.map((result) => result.maxError));
  const boundaryFailures = results.flatMap((result) =>
    result.boundaryChecks.filter((check) => !check.withinTolerance));
  return {
    groupCount: groups.length,
    passedGroupCount: results.filter((result) => result.passed).length,
    maxError,
    tolerance: ACCURACY_TOLERANCE,
    passed: results.every((result) => result.passed) && boundaryFailures.length === 0,
    results,
    boundaryFailures,
  };
}
