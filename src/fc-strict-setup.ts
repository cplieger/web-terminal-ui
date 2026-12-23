import * as fc from "fast-check";

// The shared budget is the run count, with no fixed seed: a global wall-clock
// interrupt can fail a property with no counterexample on a busy runner, and a
// new counterexample is a bug report. Vitest fails a property that returns past
// its test timeout, so a slow property sets its own.
fc.configureGlobal({
  numRuns: 1000,
  verbose: fc.VerbosityLevel.VeryVerbose,
  endOnFailure: false,
});
