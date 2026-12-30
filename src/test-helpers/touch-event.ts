// A desktop Safari has touch events but makes neither a touch nor one of these events with
// touches for a script, so there the lists are put on a plain event.

let illegal = false;
try {
  new Touch({ identifier: 0, target: document.body });
} catch {
  illegal = true;
}

export function fingerAt(init: TouchInit): Touch {
  return illegal ? (init as unknown as Touch) : new Touch(init);
}

export function touchEvent(type: string, init: TouchEventInit): TouchEvent {
  if (!illegal) {
    return new TouchEvent(type, init);
  }
  const ev = new Event(type, init) as TouchEvent;
  for (const name of ["touches", "targetTouches", "changedTouches"] as const) {
    Object.defineProperty(ev, name, { value: init[name] ?? [] });
  }
  return ev;
}
