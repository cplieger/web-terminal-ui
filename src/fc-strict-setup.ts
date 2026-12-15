// Strict global fast-check defaults, loaded via vitest setupFiles.
//
// numRuns 1000: 10x default; a property that needs a different budget sets its own.
// verbose VeryVerbose: a failure also prints every run as a status tree.
// No wall-clock interrupt: a property's budget is its run count, so a loaded
// host slows a run instead of failing it; vitest fails a property that returns
// past its timeout.
// endOnFailure false: always shrink to the minimal counter-example.
// No fixed seed: a newly-discovered counter-example is a bug report, not flake.

import fc from "fast-check";

fc.configureGlobal({
  numRuns: 1000,
  verbose: fc.VerbosityLevel.VeryVerbose,
  endOnFailure: false,
});
