import { readFileSync } from "node:fs";

/** Pixel size of a PNG, GIF, WebP or SVG file, read from its header. */
export function imageSize(file: string) {
  const data = readFileSync(file);
  const tag = (from: number, to: number) => data.toString("latin1", from, to);
  if (tag(1, 4) === "PNG")
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (tag(0, 3) === "GIF")
    return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  if (tag(8, 12) === "WEBP") {
    const format = tag(12, 16);
    if (format === "VP8X")
      return {
        width: data.readUIntLE(24, 3) + 1,
        height: data.readUIntLE(27, 3) + 1,
      };
    if (format === "VP8 ")
      return {
        width: data.readUInt16LE(26) & 0x3fff,
        height: data.readUInt16LE(28) & 0x3fff,
      };
    const bits = data.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  const svg = /<svg[^>]*\bviewBox="[\d.-]+ [\d.-]+ ([\d.]+) ([\d.]+)"/.exec(
    data.toString("utf8", 0, 2000),
  );
  if (svg) return { width: Number(svg[1]), height: Number(svg[2]) };
  throw new Error(`Unknown image format: ${file}`);
}

// Reserve the image's space before it loads, and load it only when the
// reader gets near it: most of them sit in closed sections far down a page.
export const sizeImages = (html: string, root: string) =>
  html.replace(
    /<img src="(assets\/[^"]+)"(?: width="(\d+)")?(?! height)/g,
    (_, source: string, declared?: string) => {
      const size = imageSize(`${root}/${source}`);
      const width = Number(declared ?? size.width);
      const height = Math.round((width * size.height) / size.width);
      return `<img src="${source}" width="${width}" height="${height}" loading="lazy" decoding="async"`;
    },
  );
