// The icon of the browser tab with a dot on it, in the color of a status.

const SVG = "http://www.w3.org/2000/svg";

/** The SVG at `href` with a dot in `color` at its upper right, as an address of its own, or
 *  null when there is no SVG. It becomes a part of the drawing and no picture in it, which
 *  Firefox would leave out. */
async function withDot(href: string, color: string): Promise<string | null> {
  try {
    const answer = await fetch(href);
    const icon = new DOMParser().parseFromString(await answer.text(), "image/svg+xml");
    const picture = icon.documentElement;
    if (!answer.ok || picture.localName !== "svg") {
      return null;
    }
    picture.setAttribute("width", "32");
    picture.setAttribute("height", "32");
    const dot = icon.createElementNS(SVG, "circle");
    for (const [name, value] of Object.entries({ cx: "23.5", cy: "8.5", r: "5.5", fill: color })) {
      dot.setAttribute(name, value);
    }
    const drawing = icon.createElementNS(SVG, "svg");
    for (const [name, value] of Object.entries({
      width: "64",
      height: "64",
      viewBox: "0 0 32 32",
    })) {
      drawing.setAttribute(name, value);
    }
    drawing.append(picture, dot);
    return `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(drawing))}`;
  } catch {
    return null;
  }
}

/** Puts a dot onto the first SVG among the icons of `doc`, in the color it is called with, and
 *  takes it away with null. Undefined where the page has no such icon. Every link gets it, because browsers
 *  differ in the one they show. `rel~="icon"` leaves the icon of a home screen out: the system
 *  has kept that one since the app was installed. */
export function statusIcon(doc: Document): ((color: string | null) => void) | undefined {
  const links = [...doc.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')].map((link) => ({
    link,
    href: link.getAttribute("href") ?? "",
    type: link.getAttribute("type"),
  }));
  const own = links.find(
    ({ href, type }) => type === "image/svg+xml" || /\.svg$|^data:image.svg/.test(href),
  )?.link.href;
  if (own === undefined) {
    return undefined;
  }
  const drawn = new Map<string, Promise<string | null>>();
  let wanted: string | null = null;

  return (color) => {
    wanted = color;
    if (color === null) {
      for (const { link, href, type } of links) {
        link.setAttribute("href", href);
        if (type !== null) {
          link.type = type;
        }
      }
      return;
    }
    const picture = drawn.get(color) ?? withDot(own, color);
    drawn.set(color, picture);
    void picture.then((address) => {
      if (address === null || wanted !== color) {
        return;
      }
      for (const { link, type } of links) {
        if (type !== null) {
          link.type = "image/svg+xml";
        }
        link.href = address;
      }
    });
  };
}
