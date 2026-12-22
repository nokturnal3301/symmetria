// Build-time only: the browser bundles must not import this module.
// The Markdown sources link to the first published address. Moving the site
// to a custom domain is `SITE_URL=https://example.dev/` for one build, or a
// new value here; the old address keeps resolving to local pages.
const published = "https://nokturnal3301.github.io/symmetria/";

export const siteUrl = new URL(process.env.SITE_URL || published).href.replace(
  /\/?$/,
  "/",
);
export const basePath = new URL(siteUrl).pathname;
export const siteAliases = [...new Set([siteUrl, published])];

/** Strip a known site address from a URL, or return undefined for others. */
export function sitePath(url: string) {
  const alias = siteAliases.find((address) => url.startsWith(address));
  return alias === undefined ? undefined : url.slice(alias.length);
}

/** Search Console's HTML tag method; absent unless the build provides it. */
export const googleVerification = process.env.GOOGLE_SITE_VERIFICATION?.trim();
