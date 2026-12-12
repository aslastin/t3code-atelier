type LoadTranslations = (locale: string) => Promise<unknown>;

// Required on demand, like upstream's catalogs in I18nProvider.tsx.
const ATELIER_CATALOGS: Readonly<Record<string, () => object>> = {
  es: () => require("./translations/atelier/es.json"),
  zh: () => require("./translations/atelier/zh.json"),
  "pt-BR": () => require("./translations/atelier/pt-BR.json"),
  fr: () => require("./translations/atelier/fr.json"),
  de: () => require("./translations/atelier/de.json"),
  ja: () => require("./translations/atelier/ja.json"),
  ko: () => require("./translations/atelier/ko.json"),
  pl: () => require("./translations/atelier/pl.json"),
  ru: () => require("./translations/atelier/ru.json"),
  sv: () => require("./translations/atelier/sv.json"),
};

/**
 * Adds the fork's strings to a locale's catalog. They live in `translations/atelier/`, apart from
 * upstream's catalogs, so a merge with upstream never conflicts in a catalog (see ATELIER.md).
 */
export function withAtelierTranslations(loadUpstream: LoadTranslations): LoadTranslations {
  return async (locale) => {
    const upstream = await loadUpstream(locale);
    const atelier = ATELIER_CATALOGS[locale]?.();
    return atelier ? { ...(upstream as object), ...atelier } : upstream;
  };
}
