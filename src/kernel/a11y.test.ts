import { describe, it, expect } from "vitest";
import { createPaneTablist, createTablist } from "./a11y.js";
import type { PaneTablist } from "./a11y.js";

/** A row over one pane, whichever side a tab names: the direct-root topology. */
function oneRow(panel: HTMLElement): ReturnType<typeof createTablist> {
  const pane = createPaneTablist(panel);
  return createTablist(() => pane);
}

describe("a11y: tablist", () => {
  it("marks the panel a tabpanel and returns its id", () => {
    const panel = document.createElement("div");
    panel.id = "mypanel";
    const ctl = oneRow(panel);
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(ctl.panelId()).toBe("mypanel");
  });

  it("generates a fallback id for a panel/tab with none set", () => {
    const panel = document.createElement("div");
    const ctl = oneRow(panel);
    expect(panel.id).toMatch(/^wt-panel-\d+$/);
    expect(ctl.panelId()).toBe(panel.id);
    const tab = document.createElement("div");
    ctl.registerTab(tab);
    expect(tab.id).toMatch(/^wt-tab-\d+$/);
    expect(tab.getAttribute("aria-controls")).toBe(panel.id);
  });

  it("registerTab wires role=tab, aria-controls=panel, aria-selected=false", () => {
    const panel = document.createElement("div");
    panel.id = "pnl";
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    tab.id = "tb1";
    ctl.registerTab(tab);
    expect(tab.getAttribute("role")).toBe("tab");
    expect(tab.getAttribute("aria-controls")).toBe("pnl");
    expect(tab.getAttribute("aria-selected")).toBe("false");
  });

  it("manages a roving tabindex: -1 on register, 0 when selected, cleared on remove", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    tab.id = "t";
    const handle = ctl.registerTab(tab);
    // Only the selected tab sits in the Tab sequence (WAI-ARIA APG Tabs).
    expect(tab.tabIndex).toBe(-1);
    handle.setSelected(true);
    expect(tab.tabIndex).toBe(0);
    handle.setSelected(false);
    expect(tab.tabIndex).toBe(-1);
    handle.remove();
    expect(tab.hasAttribute("tabindex")).toBe(false);
  });

  it("setLabel sets the tab's aria-label", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    tab.id = "t";
    const handle = ctl.registerTab(tab);
    handle.setLabel("Session 1");
    expect(tab.getAttribute("aria-label")).toBe("Session 1");
  });

  it("setEditing(true) takes the chip out of the roving sequence, so Tab reaches the field", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    tab.id = "t";
    const handle = ctl.registerTab(tab);
    handle.setSelected(true);
    expect(tab.tabIndex).toBe(0);
    handle.setEditing(true, true);
    // -1, not a positive index: a positive tabindex would put the role-less
    // container ahead of the textbox inside it in the document's Tab order.
    expect(tab.tabIndex).toBe(-1);
    expect(tab.hasAttribute("role")).toBe(false);
  });

  it("leaving edit mode restores an unselected chip to programmatic focus only", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    tab.id = "t";
    const handle = ctl.registerTab(tab);
    handle.setEditing(true, false);
    handle.setEditing(false, false);
    expect(tab.getAttribute("role")).toBe("tab");
    expect(tab.getAttribute("aria-selected")).toBe("false");
    expect(tab.tabIndex).toBe(-1);
  });

  it("leaving edit mode puts the selected chip back in the Tab sequence", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    tab.id = "t";
    const handle = ctl.registerTab(tab);
    handle.setEditing(true, true);
    handle.setEditing(false, true);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.tabIndex).toBe(0);
  });

  it("setSelected(true) labels the panel by the tab; deselecting a tab never relabels it", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tabA = document.createElement("div");
    tabA.id = "ta";
    const handleA = ctl.registerTab(tabA);
    const tabB = document.createElement("div");
    tabB.id = "tb";
    const handleB = ctl.registerTab(tabB);
    handleA.setSelected(true);
    expect(tabA.getAttribute("aria-selected")).toBe("true");
    expect(panel.getAttribute("aria-labelledby")).toBe("ta");
    handleB.setSelected(true);
    expect(panel.getAttribute("aria-labelledby")).toBe("tb");
    handleA.setSelected(false);
    // Deselecting ta must NOT relabel the panel back to ta (the `if (selected)` guard).
    expect(tabA.getAttribute("aria-selected")).toBe("false");
    expect(panel.getAttribute("aria-labelledby")).toBe("tb");
  });

  it("remove() clears the panel label when the removed tab currently labels it", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    tab.id = "t";
    const handle = ctl.registerTab(tab);
    handle.setSelected(true);
    expect(panel.getAttribute("aria-labelledby")).toBe("t");
    handle.remove();
    expect(panel.getAttribute("aria-labelledby")).toBeNull();
    expect(tab.hasAttribute("role")).toBe(false);
    expect(tab.hasAttribute("aria-controls")).toBe(false);
    expect(tab.hasAttribute("aria-selected")).toBe(false);
  });

  it("remove() preserves the panel label when a different tab currently labels it", () => {
    const panel = document.createElement("div");
    panel.id = "p";
    const ctl = oneRow(panel);
    const tabA = document.createElement("div");
    tabA.id = "ta";
    const handleA = ctl.registerTab(tabA);
    const tabB = document.createElement("div");
    tabB.id = "tb";
    const handleB = ctl.registerTab(tabB);
    handleA.setSelected(true);
    handleB.remove();
    // Removing the non-labelling tab must not clear the label (the === tabId guard).
    expect(panel.getAttribute("aria-labelledby")).toBe("ta");
  });

  it("setPanel points aria-controls at the named pane's panel, and at the one a click would fill for an unshown tab", () => {
    const left = document.createElement("div");
    left.id = "pl";
    const right = document.createElement("div");
    right.id = "pr";
    const panes: Record<string, PaneTablist> = {
      left: createPaneTablist(left),
      right: createPaneTablist(right),
    };
    let fills = "right";
    const ctl = createTablist((side) => panes[side ?? fills] ?? null);
    const tab = document.createElement("div");
    tab.id = "t";
    const handle = ctl.registerTab(tab);
    expect(tab.getAttribute("aria-controls")).toBe("pr");
    expect(ctl.panelId()).toBe("pr");

    handle.setPanel("left");
    handle.setSelected(true);
    expect(tab.getAttribute("aria-controls")).toBe("pl");
    expect(left.getAttribute("aria-labelledby")).toBe("t");
    expect(right.hasAttribute("aria-labelledby")).toBe(false);

    // The tab moves to the right pane: the left panel loses its label.
    handle.setPanel("right");
    expect(tab.getAttribute("aria-controls")).toBe("pr");
    expect(right.getAttribute("aria-labelledby")).toBe("t");
    expect(left.hasAttribute("aria-labelledby")).toBe(false);

    // Unshown again: it names the pane a click would fill, which follows the row.
    handle.setSelected(false);
    handle.setPanel(null);
    fills = "left";
    handle.setPanel(null);
    expect(tab.getAttribute("aria-controls")).toBe("pl");
    expect(right.hasAttribute("aria-labelledby")).toBe(false);
  });

  it("setExpanded writes aria-expanded and null removes it", () => {
    const panel = document.createElement("div");
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    const handle = ctl.registerTab(tab);
    expect(tab.hasAttribute("aria-expanded")).toBe(false);
    handle.setExpanded(true);
    expect(tab.getAttribute("aria-expanded")).toBe("true");
    handle.setExpanded(false);
    expect(tab.getAttribute("aria-expanded")).toBe("false");
    handle.setExpanded(null);
    expect(tab.hasAttribute("aria-expanded")).toBe(false);
    handle.setExpanded(true);
    handle.remove();
    expect(tab.hasAttribute("aria-expanded")).toBe(false);
  });

  it("setDescription describes the panel through a hidden span beside it, and an empty text removes both", () => {
    const wrap = document.createElement("div");
    const panel = document.createElement("div");
    panel.id = "p";
    wrap.appendChild(panel);
    const pane = createPaneTablist(panel);
    pane.setDescription("Left terminal, selected");
    const id = panel.getAttribute("aria-describedby");
    expect(id).toBe("p-description");
    const span = wrap.querySelector(`#${String(id)}`);
    expect(span?.textContent).toBe("Left terminal, selected");
    expect(span?.parentElement).toBe(wrap);
    expect((span as HTMLElement).style.position).toBe("absolute");

    pane.setDescription("Left terminal");
    expect(wrap.querySelectorAll("span")).toHaveLength(1);
    expect(span?.textContent).toBe("Left terminal");

    pane.setDescription("");
    expect(panel.hasAttribute("aria-describedby")).toBe(false);
    expect(wrap.querySelector("span")).toBeNull();
  });
});

describe("a11y: a repeated paint writes nothing", () => {
  function attributeRecords(el: HTMLElement, run: () => void): string[] {
    const observer = new MutationObserver(() => undefined);
    observer.observe(el, { attributes: true });
    run();
    const names = observer.takeRecords().map((r) => r.attributeName ?? "");
    observer.disconnect();
    return names;
  }

  it("re-selecting, re-labelling and re-expanding a tab with the same values queues no record", () => {
    const panel = document.createElement("div");
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    const handle = ctl.registerTab(tab);
    handle.setSelected(true);
    handle.setPanel("left");
    handle.setExpanded(true);
    handle.setLabel("one");

    const names = attributeRecords(tab, () => {
      handle.setSelected(true);
      handle.setPanel("left");
      handle.setExpanded(true);
      handle.setLabel("one");
      handle.setEditing(false, true);
    });

    expect(names).toEqual([]);
  });

  it("still writes the attributes a real change moves", () => {
    const panel = document.createElement("div");
    const ctl = oneRow(panel);
    const tab = document.createElement("div");
    const handle = ctl.registerTab(tab);
    handle.setSelected(true);

    const names = attributeRecords(tab, () => {
      handle.setSelected(false);
    });

    expect(names).toEqual(expect.arrayContaining(["aria-selected", "tabindex"]));
    expect(tab.getAttribute("aria-selected")).toBe("false");
    expect(tab.tabIndex).toBe(-1);
  });

  it("re-describing a panel with the same text leaves its description untouched", () => {
    const wrap = document.createElement("div");
    const panel = document.createElement("div");
    wrap.appendChild(panel);
    const pane = createPaneTablist(panel);
    pane.setDescription("Left terminal, selected");
    const observer = new MutationObserver(() => undefined);
    observer.observe(wrap, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true,
    });

    pane.setDescription("Left terminal, selected");
    const repeated = observer.takeRecords();
    pane.setDescription("Left terminal");
    const changed = observer.takeRecords();
    observer.disconnect();

    expect(repeated).toEqual([]);
    expect(changed.map((r) => r.type)).toContain("childList");
  });

  it("gives a registered chip an explicit tabindex, so a div is focusable from its first paint", () => {
    const ctl = oneRow(document.createElement("div"));
    const tab = document.createElement("div");
    ctl.registerTab(tab);
    expect(tab.getAttribute("tabindex")).toBe("-1");
  });
});
