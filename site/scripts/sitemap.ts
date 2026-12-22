import { indexed, pageUrl } from "../src/seo";
import { siteUrl } from "../src/site";

const built = new Date().toISOString().replace(/\.\d+Z$/, "Z");
const dates = new Map<string, string>();

/**
 * The date of the last commit that touched any of the paths (relative to the
 * repository root), or the build time outside a Git checkout. A shallow clone
 * reports its only commit for every file, so CI fetches the full history.
 */
export function lastModified(...paths: string[]) {
  const key = paths.join("\n");
  let date = dates.get(key);
  if (!date) {
    const log = Bun.spawnSync(
      ["git", "log", "-1", "--format=%cI", "--", ...paths],
      { cwd: "..", stderr: "ignore" },
    );
    date = (log.success && log.stdout.toString().trim()) || built;
    dates.set(key, date);
  }
  return date;
}

/** `sitemap.xml` from the pages the build described, and `robots.txt`. */
export async function writeSitemap() {
  const pages = indexed();
  const urls = pages.map(
    (page) =>
      `  <url><loc>${pageUrl(page.id)}</loc><lastmod>${page.modified ?? built}</lastmod></url>`,
  );
  await Bun.write(
    "dist/sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`,
  );
  // Crawlers only read robots.txt at the root of a host. Under a project path
  // such as github.io/symmetria/ nobody requests this copy; it takes effect
  // once SITE_URL is a domain of its own.
  await Bun.write(
    "dist/robots.txt",
    `User-agent: *
Allow: /

Sitemap: ${siteUrl}sitemap.xml
`,
  );
  return pages.length;
}
