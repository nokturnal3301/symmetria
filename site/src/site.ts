// Build-time only: the browser bundles must not import this module.
// The Markdown sources link to the published address. Building for another
// one is `SITE_URL=https://example.dev/` for one build, or a new value here.
// The site was first published under github.io, which now redirects; links
// to that address keep resolving to local pages.
const published = "https://symmetria.nokturnal.dev/";
const firstPublished = "https://nokturnal3301.github.io/symmetria/";

export const siteUrl = new URL(process.env.SITE_URL || published).href.replace(
  /\/?$/,
  "/",
);
export const basePath = new URL(siteUrl).pathname;
export const siteAliases = [...new Set([siteUrl, published, firstPublished])];

/** Strip a known site address from a URL, or return undefined for others. */
export function sitePath(url: string) {
  const alias = siteAliases.find((address) => url.startsWith(address));
  return alias === undefined ? undefined : url.slice(alias.length);
}

/** Search Console's HTML tag method; absent unless the build provides it. */
export const googleVerification = process.env.GOOGLE_SITE_VERIFICATION?.trim();
