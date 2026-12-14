/** Set an attribute only when its value differs. Re-setting an equal value still
 *  queues a MutationObserver record and runs the element's attribute-changed
 *  work: in Blink a `tabindex` write on the focused element forces a style update
 *  (tens of ms on a large document), and `aria-*`/`data-*` writes invalidate the
 *  accessibility tree and attribute selectors. Compares the attribute, never a
 *  reflecting getter: `tabIndex` answers -1 for a `div` with no `tabindex`, which
 *  is not focusable at all. For a class, `classList.toggle(token, force)` is the
 *  change-only form; `add` and `remove` always rewrite the `class` attribute. */
export function setAttr(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}
