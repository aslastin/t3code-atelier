import { DEFAULT_LOCALE } from "./locales";

type LoadTranslations = (locale: string) => Promise<unknown>;

/**
 * Adds the fork's strings to a locale's catalog. They live in `translations/atelier/`, apart from
 * upstream's catalogs, so a merge with upstream never conflicts in a catalog (see ATELIER.md).
 */
export function withAtelierTranslations(loadUpstream: LoadTranslations): LoadTranslations {
  return async (locale) => {
    // English is the source text, so it never loads a chunk.
    if (locale === DEFAULT_LOCALE) return loadUpstream(locale);
    const [upstream, atelier] = await Promise.all([
      loadUpstream(locale),
      import(`./translations/atelier/${locale}.json`) as Promise<{ default: object }>,
    ]);
    return { ...(upstream as object), ...atelier.default };
  };
}
