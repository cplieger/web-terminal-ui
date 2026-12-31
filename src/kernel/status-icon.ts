// The icon of the browser tab with a dot on it, in the color of a status.

const SVG = "http://www.w3.org/2000/svg";

/** Puts `text`, an SVG, and a dot in `color` at its upper right into one drawing and answers
 *  its address, or null when `text` is no SVG. The icon becomes a part of the drawing and no
 *  picture in it, which Firefox would leave out. */
function withDot(text: string, color: string): string | null {
  const icon = new DOMParser().parseFromString(text, "image/svg+xml");
  const own = icon.documentElement;
  if (!(own instanceof SVGSVGElement)) {
    return null;
  }
  // Without a viewBox the size below would cut the icon and not scale it.
  if (!own.hasAttribute("viewBox")) {
    const [width, height] = [own.width.baseVal, own.height.baseVal];
    if ([width, height].every((one) => one.unitType !== SVGLength.SVG_LENGTHTYPE_PERCENTAGE)) {
      own.setAttribute("viewBox", `0 0 ${String(width.value)} ${String(height.value)}`);
    }
  }
  own.removeAttribute("x");
  own.removeAttribute("y");
  own.style.width = "";
  own.style.height = "";
  own.setAttribute("width", "32");
  own.setAttribute("height", "32");
  const dot = icon.createElementNS(SVG, "circle");
  for (const [name, value] of Object.entries({ cx: "23.5", cy: "8.5", r: "5.5" })) {
    dot.setAttribute(name, value);
  }
  // A rule in the icon's own stylesheet would win over attributes.
  for (const [name, value] of Object.entries({
    display: "inline",
    visibility: "visible",
    opacity: "1",
    fill: color,
    "fill-opacity": "1",
    stroke: "none",
  })) {
    dot.style.setProperty(name, value, "important");
  }
  const drawing = icon.createElementNS(SVG, "svg");
  for (const [name, value] of Object.entries({ width: "64", height: "64", viewBox: "0 0 32 32" })) {
    drawing.setAttribute(name, value);
  }
  drawing.append(own, dot);
  return `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(drawing))}`;
}

interface Icon {
  readonly link: HTMLLinkElement;
  readonly href: string;
  readonly type: string | null;
  /** The SVG that this link gets a dot on: its own, or the first of the page. */
  readonly source: string;
}

/** Puts a dot onto the icon links of `doc`, in the color it is called with, and takes it away
 *  with null. Undefined where the page has no SVG among its icons. Every link gets it, because
 *  browsers differ in the one they show. `rel~="icon"` leaves the icon of a home screen out:
 *  the system has kept that one since the app was installed. A link whose icon cannot be
 *  loaded, or a policy that lets no `data:` picture in, keeps the page's own. */
export function statusIcon(doc: Document): ((color: string | null) => void) | undefined {
  const links = [...doc.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')];
  const isDrawing = (link: HTMLLinkElement): boolean =>
    link.type === "image/svg+xml" || /\.svg(?:[?#]|$)/i.test(link.href);
  const first = links.find(isDrawing);
  if (first === undefined) {
    return undefined;
  }
  const icons = links.map((link): Icon => ({
    link,
    href: link.getAttribute("href") ?? "",
    type: link.getAttribute("type"),
    source: (isDrawing(link) ? link : first).href,
  }));
  const loaded = new Map<string, string>();
  /** Counts the calls: only the last one may still change a link. */
  let calls = 0;

  function restore({ link, href, type }: Icon): void {
    link.setAttribute("href", href);
    if (type !== null) {
      link.type = type;
    }
  }
  /** The address of the icon at `source` with a dot, or null when there is none. */
  async function draw(source: string, color: string): Promise<string | null> {
    try {
      let text = loaded.get(source);
      if (text === undefined) {
        const answer = await fetch(source);
        text = answer.ok ? await answer.text() : "";
      }
      const address = withDot(text, color);
      if (address === null) {
        return null;
      }
      const picture = doc.createElement("img");
      picture.src = address;
      await picture.decode();
      loaded.set(source, text);
      return address;
    } catch {
      return null;
    }
  }

  return (color) => {
    const call = ++calls;
    if (color === null) {
      icons.forEach(restore);
      return;
    }
    for (const source of new Set(icons.map((icon) => icon.source))) {
      void draw(source, color).then((address) => {
        if (call !== calls) {
          return;
        }
        for (const icon of icons.filter((one) => one.source === source)) {
          if (address === null) {
            restore(icon); // no dot, and not that of the status before
            continue;
          }
          if (icon.type !== null) {
            icon.link.type = "image/svg+xml";
          }
          icon.link.href = address;
        }
      });
    }
  };
}
