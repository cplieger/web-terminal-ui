// Strict global fast-check defaults, loaded via vitest setupFiles.
//
// numRuns 1000: 10x default, still <1s per property at typical <100ms runtime.
// verbose VeryVerbose: a failure also prints every run as a status tree.
// No wall-clock interrupt: a property's budget is its run count, so a loaded
// host slows a run instead of failing it; the vitest timeout guards a hang.
// endOnFailure false: always shrink to the minimal counter-example.
// No fixed seed: a newly-discovered counter-example is a bug report, not flake.

import fc from "fast-check";

fc.configureGlobal({
  numRuns: 1000,
  verbose: fc.VerbosityLevel.VeryVerbose,
  endOnFailure: false,
});
