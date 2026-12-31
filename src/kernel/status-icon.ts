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
  const width = Number.parseFloat(own.getAttribute("width") ?? "");
  const height = Number.parseFloat(own.getAttribute("height") ?? "");
  if (!own.hasAttribute("viewBox") && width > 0 && height > 0) {
    own.setAttribute("viewBox", `0 0 ${String(width)} ${String(height)}`);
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
  dot.style.setProperty("fill", color, "important");
  dot.style.setProperty("stroke", "none", "important");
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
 *  the system has kept that one since the app was installed. An icon that cannot be loaded, or
 *  a policy that lets no `data:` picture in, leaves the page's own icon where it is. */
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
  let wanted: string | null = null;

  function restore(): void {
    for (const { link, href, type } of icons) {
      link.setAttribute("href", href);
      if (type !== null) {
        link.type = type;
      }
    }
  }
  async function load(source: string): Promise<string> {
    const known = loaded.get(source);
    if (known !== undefined) {
      return known;
    }
    const answer = await fetch(source);
    if (!answer.ok) {
      throw new Error(`the icon answers ${String(answer.status)}`);
    }
    const text = await answer.text();
    loaded.set(source, text);
    return text;
  }
  async function draw(color: string): Promise<void> {
    const drawn = new Map<string, string>();
    for (const source of new Set(icons.map((icon) => icon.source))) {
      const address = withDot(await load(source), color);
      if (address === null) {
        throw new Error("the icon is no SVG");
      }
      const picture = doc.createElement("img");
      picture.src = address;
      await picture.decode();
      drawn.set(source, address);
    }
    if (wanted !== color) {
      return;
    }
    for (const { link, type, source } of icons) {
      if (type !== null) {
        link.type = "image/svg+xml";
      }
      link.href = drawn.get(source) ?? link.href;
    }
  }

  return (color) => {
    wanted = color;
    if (color === null) {
      restore();
      return;
    }
    draw(color).catch(() => {
      // Not the dot of the status before.
      if (wanted === color) {
        restore();
      }
    });
  };
}
