// The fonts of this package: the files are the released ones, and the stylesheets name
// them, once by address for a host that serves them itself and once by file for a bundler.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
const sums = read("fonts/SHA256SUMS").trim().split("\n");

describe("the files", () => {
  it("are those of the versions in scripts/fonts.sh", () => {
    const script = read("scripts/fonts.sh");
    const versions = [...script.matchAll(/depName=(\S+)\n\w+=(\S+)/g)].map(
      ([, name, version]) => `# ${name ?? ""} ${version ?? ""}`,
    );
    expect(versions).toHaveLength(2);
    expect(
      sums.filter((line) => line.startsWith("#")),
      "a version moved, so run: bash scripts/fonts.sh",
    ).toEqual(versions);
  });

  it("have the digests written down beside them, each of them", () => {
    const files = readdirSync(path.join(root, "fonts")).filter((name) => name !== "SHA256SUMS");
    const found = files.map((name) => {
      const bytes = readFileSync(path.join(root, "fonts", name));
      return `${createHash("sha256").update(bytes).digest("hex")}  ${name}`;
    });
    expect(found.sort()).toEqual(sums.filter((line) => !line.startsWith("#")).sort());
    expect(files.filter((name) => name.endsWith(".woff2"))).toHaveLength(5);
  });
});

/** The rules of a stylesheet without its comments. */
const rules = (css: string): string =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\n{2,}/g, "\n")
    .trim();

describe("the stylesheets for a bundler", () => {
  it.each([
    ["page", "MANIFEST"],
    ["single", "MANIFEST.single"],
    ["touch", "MANIFEST.touch"],
    ["tabbed", "MANIFEST.tabbed"],
  ])("css/bundles/%s.css imports what css/%s lists, in its order", (name, manifest) => {
    const listed = read(`css/${manifest}`)
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((file) => (file === "fonts.css" ? "./fonts.css" : `../${file}`));
    // The page's toasts are drawn with the stylesheet of @cplieger/ui.
    const before = name === "page" ? ["@cplieger/ui/css/system"] : [];
    expect(rules(read(`css/bundles/${name}.css`)).split("\n")).toEqual(
      [...before, ...listed].map((file) => `@import url("${file}");`),
    );
  });

  it("have the faces of css/fonts.css, with the files of this package", () => {
    const own = rules(read("css/bundles/fonts.css"));
    expect(own.replaceAll("../../fonts/", "/vendor/fonts/")).toBe(rules(read("css/fonts.css")));
    const files = [...own.matchAll(/url\("\.\.\/\.\.\/fonts\/([^"]+)"\)/g)].map(([, name]) => name);
    expect(files).toHaveLength(8);
    expect(readdirSync(path.join(root, "fonts"))).toEqual(expect.arrayContaining(files));
  });
});

it("draws the terminal in the cell that the glyphs were cut for", () => {
  const cell = JSON.parse(read("src/test-helpers/glyphs-cell.json")) as {
    readonly stack: readonly string[];
    readonly cell: { readonly fontSize: number; readonly lineHeight: number };
  };
  const tokens = rules(read("css/00-tokens.css"));
  const token = (name: string): string =>
    new RegExp(`${name}:\\s*([^;]+);`).exec(tokens)?.[1]?.trim() ?? "";
  expect(token("--wt-text-size")).toBe(`${String(cell.cell.fontSize)}px`);
  expect(token("--wt-row-height")).toBe(`${String(cell.cell.lineHeight)}px`);
  expect([...token("--font-mono").matchAll(/"([^"]+)"/g)].map(([, name]) => name)).toEqual(
    cell.stack,
  );
});
