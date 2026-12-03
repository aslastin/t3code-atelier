import type { HostPluginDefinitionData } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  makeSourceControlDefinitionRegistry,
  recognizeRemoteWith,
  type ChangeRequestProjectIdentity,
  type SourceControlDefinition,
} from "./definition.ts";
import {
  changeRequestUrlReadsBack,
  definitionFromManifest,
  hostPluginLinkIconSvg,
  makeHostPluginDefinitionRegistry,
} from "./hostPlugin.ts";

const ICON = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
const CHANGE_REQUEST_ICON = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';

const data = (
  fields: Partial<Omit<HostPluginDefinitionData, "id">> & { readonly id?: string } = {},
): HostPluginDefinitionData =>
  ({
    id: "perch",
    label: "Perch",
    vcs: ["kite"],
    remoteMatch: "^kite://(?<repository>.+)$",
    webUrl: "https://perch.example/",
    changeRequestUrl: "{webUrl}/{repository}/review/{number}",
    changeRequest: { singular: "merge request", plural: "merge requests", shortLabel: "MR" },
    iconSvg: ICON,
    changeRequestIconSvg: CHANGE_REQUEST_ICON,
    ...fields,
  }) as HostPluginDefinitionData;

const identity = (canonicalKey: string): ChangeRequestProjectIdentity => ({
  canonicalKey,
  displayName: canonicalKey.split("/").slice(1).join("/"),
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: "kite://team/app" },
});

describe("definitionFromManifest", () => {
  const definition = definitionFromManifest(data());

  it("claims the remotes its pattern matches and keys them under the web host", () => {
    expect(recognizeRemoteWith(definition, "kite://team/app")).toEqual({
      kind: "perch",
      name: "Perch",
      baseUrl: "https://perch.example",
    });
    expect(recognizeRemoteWith(definition, "https://github.com/team/app")).toBeNull();
    expect(definition.repositoryKeyFromRemoteUrl?.("kite://Team/App")).toBe(
      "perch.example/team/app",
    );
    expect(definition.repositoryKeyFromRemoteUrl?.("https://github.com/team/app")).toBeNull();
    // Without a `repository` group, what follows the scheme names the repository.
    expect(
      definitionFromManifest(data({ remoteMatch: "^kite://" })).repositoryKeyFromRemoteUrl?.(
        "kite://nest",
      ),
    ).toBe("perch.example/nest");
    // A URL and `user@host:path` name one repository there, as Git writes both for a remote.
    const anyGit = definitionFromManifest(data({ vcs: ["git"], remoteMatch: "git\\.example" }));
    for (const spelling of [
      "https://git.example/team/app.git",
      "ssh://git@git.example:2222/team/app.git",
      "git@git.example:team/app.git",
      "git@git.example:/team/app.git",
    ])
      expect(anyGit.repositoryKeyFromRemoteUrl?.(spelling)).toBe(
        "perch.example/git.example/team/app",
      );
    expect(definition.vcs).toEqual(["kite"]);
    expect(definition.changeRequestsOpenInBrowser).toBe(true);
    expect(definition.changeRequest.shortLabelWithArticle).toBe("an MR");
  });

  it("builds a change request's link from the web address and reads it back", () => {
    const url = definition.changeRequestUrl({
      host: "ignored.example",
      repository: "team/app",
      number: 12,
      remoteUrl: "kite://team/app",
    });
    expect(url).toBe("https://perch.example/team/app/review/12");
    expect(definition.parseChangeRequestUrl(new URL(`${url}/files?tab=1#top`))).toEqual({
      host: "perch.example",
      repository: "team/app",
      number: 12,
      repositoryUrl: "https://perch.example/team/app",
    });
    // A repository whose path holds the template's own words still reads back whole.
    const nested = definition.changeRequestUrl({
      host: "",
      repository: "team/review/7/app",
      number: 12,
    });
    expect(definition.parseChangeRequestUrl(new URL(`${nested}?tab=1`))).toMatchObject({
      repository: "team/review/7/app",
      number: 12,
    });
    // A name with a URL delimiter in it is written so the link still reads back.
    const delimited = definition.changeRequestUrl({ host: "", repository: "team/a#b", number: 3 });
    expect(delimited).toBe("https://perch.example/team/a%23b/review/3");
    expect(definition.parseChangeRequestUrl(new URL(delimited!))).toMatchObject({
      repository: "team/a%23b",
      number: 3,
    });
    // A name the host would read as another repository or change request gets no link.
    expect(
      definition.changeRequestUrl({ host: "", repository: "team/%2E%2E/app", number: 3 }),
    ).toBeNull();
    const query = definitionFromManifest(
      data({ changeRequestUrl: "{webUrl}/review?repo={repository}&id={number}" }),
    );
    expect(query.changeRequestUrl({ host: "", repository: "team/a&id=2", number: 17 })).toBeNull();
    const built = query.changeRequestUrl({ host: "", repository: "team/app", number: 17 });
    expect(built).toBe("https://perch.example/review?repo=team/app&id=17");
    expect(query.parseChangeRequestUrl(new URL(`${built}&tab=1`))).toMatchObject({
      repository: "team/app",
      number: 17,
    });
    // Its repository ends at the next field, whichever comes first.
    expect(
      definitionFromManifest(
        data({ changeRequestUrl: "{webUrl}/review?id={number}&repo={repository}" }),
      ).parseChangeRequestUrl(new URL("https://perch.example/review?id=17&repo=team/app&tab=1")),
    ).toMatchObject({ repository: "team/app", number: 17 });
    // Only digits between the number and the repository: 17 in 30team/app reads as 1703.
    expect(
      changeRequestUrlReadsBack(data({ changeRequestUrl: "{webUrl}/{number}0{repository}" })),
    ).toBe(false);
    expect(changeRequestUrlReadsBack(data())).toBe(true);
    for (const other of [
      // A sibling file, not a query of the link: this template has no query of its own.
      "https://perch.example/team/app/review/12&notes.pdf",
      "https://perch.example/team/app/review/12x",
      "https://perch.example/team/app/reviews/12",
      "https://perch.example/review/12",
      "https://other.example/team/app/review/12",
      "http://perch.example/team/app/review/12",
    ])
      expect(definition.parseChangeRequestUrl(new URL(other))).toBeNull();
    expect(
      definition.isChangeRequestInRepository(identity("perch.example/team/app"), {
        host: "perch.example",
        repository: "team/app",
        number: 12,
      }),
    ).toBe(true);
    expect(
      definition.isChangeRequestInRepository(identity("perch.example/team/other"), {
        host: "perch.example",
        repository: "team/app",
        number: 12,
      }),
    ).toBe(false);
  });

  it("keeps one namespace for a host that numbers change requests across repositories", () => {
    const global = definitionFromManifest(data({ changeRequestUrl: "{webUrl}/review/{number}" }));
    expect(global.changeRequestUrl({ host: "", repository: "", number: 7 })).toBe(
      "https://perch.example/review/7",
    );
    const link = global.parseChangeRequestUrl(new URL("https://perch.example/review/7"))!;
    expect(link).toMatchObject({ repository: "perch", number: 7 });
    // Every repository on the host answers for the link, and compares equal to its key.
    expect(global.isChangeRequestInRepository(identity("perch.example/team/app"), link)).toBe(true);
    const registry = makeSourceControlDefinitionRegistry([global]);
    expect(registry.canonicalRepositoryKey("perch.example/team/app")).toBe(
      registry.canonicalRepositoryKey(`${link.host}/${link.repository}`),
    );
    expect(registry.canonicalRepositoryKey("github.com/team/app")).toBe("github.com/team/app");
  });

  it("gives a change request link the second icon, and other links on the host the first", () => {
    const changeRequest = "https://perch.example/team/app/review/12";
    expect(hostPluginLinkIconSvg(definition, changeRequest)).toBe(CHANGE_REQUEST_ICON);
    expect(hostPluginLinkIconSvg(definition, "https://perch.example/team/app/tree")).toBe(ICON);
    expect(hostPluginLinkIconSvg(definition, null)).toBe(ICON);
    // Without a second icon, change requests use the host's own.
    const single = definitionFromManifest(data({ changeRequestIconSvg: null }));
    expect(hostPluginLinkIconSvg(single, changeRequest)).toBe(ICON);
    expect(
      hostPluginLinkIconSvg(definitionFromManifest(data({ iconSvg: null })), changeRequest),
    ).toBe(CHANGE_REQUEST_ICON);
  });

  it("builds a published file's link at a revision, with the line only when one is known", () => {
    const { fileUrl, indexSearch } = definitionFromManifest(
      data({ fileUrl: "{webUrl}/{repository}/files/{ref}/{path}#L{line}", search: ["entries"] }),
    );
    expect(indexSearch).toEqual(new Set(["entries"]));
    const file = { repository: "team/app", path: "src/a b/#1.ts", ref: "r41" };
    expect(fileUrl?.({ ...file, line: 12 })).toBe(
      "https://perch.example/team/app/files/r41/src/a%20b/%231.ts#L12",
    );
    // A path-only hit, or an indexed line that may have moved, links to the file alone.
    expect(fileUrl?.(file)).toBe("https://perch.example/team/app/files/r41/src/a%20b/%231.ts");
    // A named ref is one segment, and no part of a link climbs out of its place.
    expect(fileUrl?.({ ...file, ref: "users/wren/main" })).toContain("/files/users%2Fwren%2Fmain/");
    for (const outside of [
      { ...file, path: "../secrets.ts" },
      { ...file, path: "/etc/passwd" },
      { ...file, repository: "team/../other" },
      { path: file.path, ref: file.ref },
    ])
      expect(fileUrl?.(outside)).toBeNull();
    expect(definitionFromManifest(data()).fileUrl).toBeUndefined();
  });
});

describe("makeHostPluginDefinitionRegistry", () => {
  const { vcs: _vcs, ...builtIn } = definitionFromManifest(data({ id: "builtin" }));
  const make = () => {
    const conflicts: Array<{ id: string; source: string }> = [];
    const registry = makeHostPluginDefinitionRegistry(
      (plugins: ReadonlyArray<SourceControlDefinition>) =>
        makeSourceControlDefinitionRegistry([builtIn, ...plugins]),
    );
    const set = (source: string, plugins: ReadonlyArray<HostPluginDefinitionData>) => {
      conflicts.push(...registry.setHostPlugins(source, plugins));
    };
    return { registry, set, conflicts };
  };

  it("adds each environment's hosts and takes them away with the environment", () => {
    const { registry, set, conflicts } = make();
    const versions: number[] = [];
    const unsubscribe = registry.subscribe(() => versions.push(registry.version()));
    expect(registry.find("perch")).toBeUndefined();

    set("laptop", [data()]);
    set("server", [data({ id: "roost", label: "Roost", webUrl: "https://roost.example" })]);
    expect(registry.definitions.map((definition) => definition.kind)).toEqual([
      "builtin",
      "perch",
      "roost",
    ]);
    expect(registry.findByChangeRequestUrl("https://roost.example/a/review/3")?.label).toBe(
      "Roost",
    );
    // The same list again is no change.
    set("laptop", [data()]);
    expect(versions).toEqual([1, 2]);

    set("laptop", []);
    expect(registry.find("perch")).toBeUndefined();
    expect(registry.find("roost")?.label).toBe("Roost");
    expect(versions).toEqual([1, 2, 3]);
    expect(conflicts).toEqual([]);
    unsubscribe();

    // A listener that subscribes again while it is told, as an atom rebuilt by the change does,
    // is told once.
    let told = 0;
    let again = () => {};
    const resubscribe = () => {
      told += 1;
      again();
      again = registry.subscribe(resubscribe);
    };
    again = registry.subscribe(resubscribe);
    set("laptop", [data()]);
    expect(told).toBe(1);
    again();
  });

  it("keys a Git remote without a host plugin that does not serve Git", () => {
    const { registry, set } = make();
    const remoteMatch = "^https://github\\.com/(?<repository>.+?)(?:\\.git)?$";
    set("laptop", [data({ remoteMatch })]);
    expect(registry.repositoryKeyFromRemote("https://github.com/Acme/App.git")).toBe(
      "github.com/acme/app",
    );
    set("laptop", [data({ remoteMatch, vcs: ["git"] })]);
    expect(registry.repositoryKeyFromRemote("https://github.com/Acme/App.git")).toBe(
      "perch.example/acme/app",
    );
    // A VCS plugin's remote is what its plugin prints: it need not name a host as Git's does.
    set("laptop", [data({ remoteMatch: "^file:///srv/kite/(?<repository>.+)$" })]);
    const local = "file:///srv/kite/nest";
    expect(registry.recognizeRemote(local, { kind: "kite", plugin: true })?.kind).toBe("perch");
    expect(registry.recognizeRemote(local, { kind: "git", plugin: false })).toBeNull();
  });

  it("keeps the first environment's definition when two send one id", () => {
    const { registry, set, conflicts } = make();
    set("laptop", [data()]);
    // The same plugin installed on two environments is one host.
    set("server", [data()]);
    expect(conflicts).toEqual([]);
    set("server", [data({ label: "Other Perch" })]);
    set("server", [data({ label: "Other Perch" }), data({ id: "builtin" })]);
    expect(registry.find("perch")?.label).toBe("Perch");
    expect(conflicts).toEqual([
      { id: "perch", source: "server" },
      { id: "builtin", source: "server" },
    ]);
    // Once the first environment goes, the next one's definition stands.
    set("laptop", []);
    expect(registry.find("perch")?.label).toBe("Other Perch");
    // An environment that connected earlier does not take an id another one sent first.
    set("laptop", [data({ id: "alpha" })]);
    set("tablet", [data({ label: "Tablet Perch" })]);
    set("laptop", [data({ id: "alpha" }), data({ label: "Late Perch" })]);
    expect(registry.find("perch")?.label).toBe("Other Perch");
    expect(conflicts.at(-1)).toEqual({ id: "perch", source: "laptop" });
    // Among those left, the one that sent the id first has it, not the one connected longest.
    set("server", []);
    expect(registry.find("perch")?.label).toBe("Tablet Perch");
  });
});
