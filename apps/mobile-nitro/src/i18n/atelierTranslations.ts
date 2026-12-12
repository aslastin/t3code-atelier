type LoadTranslations = (locale: string) => Promise<unknown>;

// apps/mobile's fork catalogs, as messages.ts loads apps/mobile's catalogs of upstream.
const ATELIER_CATALOGS: Readonly<Record<string, () => Promise<{ readonly default: object }>>> = {
  es: () =>
    import("../../../mobile/src/i18n/translations/atelier/es.json", { with: { type: "json" } }),
  zh: () =>
    import("../../../mobile/src/i18n/translations/atelier/zh.json", { with: { type: "json" } }),
  "pt-BR": () =>
    import("../../../mobile/src/i18n/translations/atelier/pt-BR.json", { with: { type: "json" } }),
  fr: () =>
    import("../../../mobile/src/i18n/translations/atelier/fr.json", { with: { type: "json" } }),
  de: () =>
    import("../../../mobile/src/i18n/translations/atelier/de.json", { with: { type: "json" } }),
  ja: () =>
    import("../../../mobile/src/i18n/translations/atelier/ja.json", { with: { type: "json" } }),
  ko: () =>
    import("../../../mobile/src/i18n/translations/atelier/ko.json", { with: { type: "json" } }),
  pl: () =>
    import("../../../mobile/src/i18n/translations/atelier/pl.json", { with: { type: "json" } }),
  ru: () =>
    import("../../../mobile/src/i18n/translations/atelier/ru.json", { with: { type: "json" } }),
  sv: () =>
    import("../../../mobile/src/i18n/translations/atelier/sv.json", { with: { type: "json" } }),
};

/**
 * Adds the fork's strings to a locale's catalog. They live in `translations/atelier/`, apart from
 * upstream's catalogs, so a merge with upstream never conflicts in a catalog (see ATELIER.md).
 */
export function withAtelierTranslations(loadUpstream: LoadTranslations): LoadTranslations {
  return async (locale) => {
    const [upstream, atelier] = await Promise.all([
      loadUpstream(locale),
      ATELIER_CATALOGS[locale]?.(),
    ]);
    return atelier ? { ...(upstream as object), ...atelier.default } : upstream;
  };
}
