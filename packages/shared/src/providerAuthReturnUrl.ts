import { isLoopbackHost } from "./preview.ts";

export function providerAuthReturnUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const desktop = ["t3code:", "t3code-dev:"].includes(url.protocol) && url.host === "app";
    const web =
      ["http:", "https:"].includes(url.protocol) &&
      (isLoopbackHost(url.hostname) || url.origin === "https://app.t3.codes");
    if (
      url.username ||
      url.password ||
      (!desktop && !web) ||
      (url.pathname !== "/welcome" &&
        url.pathname !== "/settings" &&
        !url.pathname.startsWith("/settings/"))
    )
      return undefined;
    if (url.pathname === "/welcome") {
      const environmentId = url.searchParams.get("environmentId");
      const fromSettings = url.searchParams.getAll("from").includes("settings");
      url.search = "";
      if (environmentId) url.searchParams.set("environmentId", environmentId);
      if (fromSettings) url.searchParams.set("from", "settings");
    } else {
      for (const key of Array.from(url.searchParams.keys())) {
        if (!["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)) {
          url.searchParams.delete(key);
        }
      }
    }
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
