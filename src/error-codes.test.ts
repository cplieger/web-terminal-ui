// The UI words each code the engine documents itself, so its tables must name
// exactly the codes the installed engine ships: a code missing here would fall to
// the generic wording, and one the engine dropped is dead copy.
import { describe, it, expect } from "vitest";
import errorCodes from "@cplieger/web-terminal-engine/error-codes.json" with { type: "json" };
import { SESSION_ERROR_CODES } from "./features/tabs/model.js";
import { END_REASON_WORDING } from "./kernel/pane.js";

describe("the engine's error-codes.json", () => {
  it("names exactly the session refusal codes the UI knows", () => {
    expect(errorCodes.refusals.map((r) => r.code).sort()).toEqual(
      Object.keys(SESSION_ERROR_CODES).sort(),
    );
  });

  it("names exactly the end reasons the UI words", () => {
    expect([...errorCodes.endReasons].sort()).toEqual(Object.keys(END_REASON_WORDING).sort());
  });
});
