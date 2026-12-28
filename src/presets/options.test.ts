import { describe, expect, it, vi } from "vitest";
import { clipboard } from "../features/clipboard.js";
import { presetAgentTabbed } from "./agent-tabbed.js";
import { presetSingle } from "./single.js";
import { presetTabbed } from "./tabbed.js";
import { presetTouch } from "./touch.js";

vi.mock("../features/clipboard.js", { spy: true });

describe("every preset", () => {
  it.each([
    ["presetSingle", presetSingle],
    ["presetTouch", presetTouch],
    ["presetTabbed", presetTabbed],
    ["presetAgentTabbed", presetAgentTabbed],
  ])("%s hands programCopy to its clipboard", (_name, preset) => {
    preset({ programCopy: false });
    expect(vi.mocked(clipboard).mock.calls).toEqual([
      [expect.objectContaining({ programCopy: false })],
    ]);
  });
});
