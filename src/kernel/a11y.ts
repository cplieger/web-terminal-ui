// Kernel-owned tablist/tabpanel controller wired on the kernel's output surface
// so `tabs` gets the ARIA seam without crossing into kernel-owned DOM.

import { setAttr } from "./attr.js";
import type { PaneSide, TablistController, TabHandle } from "./types.js";

/** Visually-hidden style applied inline so it holds without external CSS
 *  (tests run without the stylesheet). Standard sr-only clip technique. */
export function hideVisually(el: HTMLElement): void {
  const s = el.style;
  s.position = "absolute";
  s.width = "1px";
  s.height = "1px";
  s.margin = "-1px";
  s.padding = "0";
  s.overflow = "hidden";
  s.clipPath = "inset(50%)";
  s.whiteSpace = "nowrap";
  s.border = "0";
}

let panelSeq = 0;
let tabSeq = 0;

/** One pane's tabpanel: labelled by the tab it shows, described by the shell's
 *  selection text. */
export interface PaneTablist {
  panelId(): string;
  labelBy(tabId: string): void;
  /** Drop the label when `tabId` is the tab labelling the panel. */
  unlabel(tabId: string): void;
  /** The panel's `aria-describedby` text; empty removes it. */
  setDescription(text: string): void;
}

/** Wire the tabpanel half of the ARIA seam on a pane's output surface. */
export function createPaneTablist(panel: HTMLElement): PaneTablist {
  panelSeq += 1;
  const panelId = panel.id || `wt-panel-${String(panelSeq)}`;
  panel.id = panelId;
  panel.setAttribute("role", "tabpanel");
  let description: HTMLElement | null = null;

  return {
    panelId: () => panelId,
    labelBy(tabId) {
      panel.setAttribute("aria-labelledby", tabId);
    },
    unlabel(tabId) {
      if (panel.getAttribute("aria-labelledby") === tabId) {
        panel.removeAttribute("aria-labelledby");
      }
    },
    setDescription(text) {
      if (text === "") {
        description?.remove();
        description = null;
        panel.removeAttribute("aria-describedby");
        return;
      }
      if (description === null) {
        description = panel.ownerDocument.createElement("span");
        description.id = `${panelId}-description`;
        hideVisually(description);
        panel.parentElement?.appendChild(description);
        panel.setAttribute("aria-describedby", description.id);
      }
      if (description.textContent !== text) {
        description.textContent = text;
      }
    },
  };
}

/** Wire the tab-row half of the ARIA seam. `panelFor(side)` answers the pane
 *  showing a tab, and `panelFor(null)` the pane a click on an unshown tab would
 *  fill; either may be null before that pane is built. */
export function createTablist(
  panelFor: (side: PaneSide | null) => PaneTablist | null,
): TablistController {
  function registerTab(tab: HTMLElement): TabHandle {
    tabSeq += 1;
    const tabId = tab.id || `wt-tab-${String(tabSeq)}`;
    tab.id = tabId;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", "false");
    // Roving tabindex (WAI-ARIA APG Tabs pattern): only the selected tab is in
    // the Tab sequence; the others are focusable programmatically (arrow keys).
    setAttr(tab, "tabindex", "-1");
    let side: PaneSide | null = null;
    let selected = false;
    let labelled: PaneTablist | null = null;
    function paintPanel(): void {
      const panel = panelFor(side);
      if (panel === null) {
        tab.removeAttribute("aria-controls");
      } else {
        setAttr(tab, "aria-controls", panel.panelId());
      }
      // A panel is labelled by the selected tab that controls it, and by nothing else.
      const labelling = selected ? panel : null;
      if (labelling !== labelled) {
        labelled?.unlabel(tabId);
        labelling?.labelBy(tabId);
        labelled = labelling;
      }
    }
    paintPanel();

    return {
      setSelected(on: boolean): void {
        selected = on;
        setAttr(tab, "aria-selected", on ? "true" : "false");
        setAttr(tab, "tabindex", on ? "0" : "-1");
        paintPanel();
      },
      setPanel(next: PaneSide | null): void {
        side = next;
        paintPanel();
      },
      setExpanded(state: boolean | null): void {
        if (state === null) {
          tab.removeAttribute("aria-expanded");
        } else {
          setAttr(tab, "aria-expanded", state ? "true" : "false");
        }
      },
      setLabel(text: string): void {
        setAttr(tab, "aria-label", text);
      },
      setEditing(editing: boolean, on: boolean): void {
        if (editing) {
          // Drop the tab semantics while a textbox lives inside the chip, and
          // take the chip out of the roving sequence so Tab moves past it to the
          // field rather than onto a role-less container. aria-controls and the
          // panel's aria-labelledby stay: the panel still describes this session,
          // and clearing them would flap the panel's accessible name mid-edit.
          tab.removeAttribute("role");
          tab.removeAttribute("aria-selected");
          setAttr(tab, "tabindex", "-1");
          return;
        }
        selected = on;
        setAttr(tab, "role", "tab");
        setAttr(tab, "aria-selected", on ? "true" : "false");
        setAttr(tab, "tabindex", on ? "0" : "-1");
        paintPanel();
      },
      remove(): void {
        tab.removeAttribute("role");
        tab.removeAttribute("aria-controls");
        tab.removeAttribute("aria-selected");
        tab.removeAttribute("aria-expanded");
        tab.removeAttribute("tabindex");
        labelled?.unlabel(tabId);
        labelled = null;
      },
    };
  }

  return {
    panelId: () => panelFor(null)?.panelId() ?? "",
    registerTab,
  };
}
