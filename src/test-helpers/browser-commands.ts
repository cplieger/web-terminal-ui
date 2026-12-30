// What a test asks the real browser for; vitest.config.ts owns each.
import { commands } from "vitest/browser";

declare module "vitest/browser" {
  interface BrowserCommands {
    move: (at: { x: number; y: number }) => Promise<void>;
    press: (state: "down" | "up") => Promise<void>;
    gc: () => Promise<void>;
    reducedMotion: (on: boolean) => Promise<void>;
  }
}

export { commands };
