import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsScopeEnvironmentLabels,
} from "./settingsScopeAxis";

describe("settings scope axes", () => {
  it("distinguishes environments with identical names and addresses", () => {
    const first = {
      environmentId: EnvironmentId.make("first"),
      label: "Ready",
      displayUrl: "dev@gateway:22",
    };
    const second = { ...first, environmentId: EnvironmentId.make("second") };
    const environments = [first, second];
    expect(settingsScopeEnvironmentLabels(first, environments).secondary).toBe(
      "dev@gateway:22 · first",
    );
    expect(settingsScopeEnvironmentLabels(second, environments).secondary).toBe(
      "dev@gateway:22 · second",
    );
  });

  it("drops a checkout narrowing from older links when either axis changes", () => {
    const checkout = { project: "app", checkout: "app@first", machine: "first" };
    expect(selectEnvironmentAxis(checkout, "second")).toEqual({
      project: "app",
      machine: "second",
    });
    expect(selectProjectAxis(checkout, "app")).toEqual({ project: "app", machine: "first" });
  });
});
