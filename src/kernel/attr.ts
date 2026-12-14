/** Set an attribute only when its value differs. An equal write still queues a
 *  MutationObserver record and reruns the attribute-changed steps, and in Blink a
 *  `tabindex` write on the focused element forces a style update each time
 *  (Element::AttributeChanged, third_party/blink/renderer/core/dom/element.cc).
 *  Compares the attribute, never a reflecting getter: `tabIndex` answers -1 for a
 *  `div` with no `tabindex`, which is not focusable at all. */
export function setAttr(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}
