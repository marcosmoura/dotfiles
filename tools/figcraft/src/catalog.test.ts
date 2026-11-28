import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createCatalogStore,
  findComponent,
  findPage,
  suggest,
  toCatalog,
  variableValues,
  type Catalog,
} from "./catalog";
import type { Command, Engine, RunResult } from "./engine";
import { testConfig } from "./testing";

let directory = "";

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "figkit-catalog-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

const empty: Catalog = { variables: [], styles: [], components: [], pages: [], collections: [] };

/** An engine that answers each command from a table and records every run. */
function fakeEngine(
  answer: (command: Command) => unknown,
  options: { mode?: Engine["mode"]; fail?: (commands: Command[]) => string | null } = {},
): Engine & { runs: Command[][] } {
  const runs: Command[][] = [];

  return {
    mode: options.mode ?? "headless",
    runs,
    async run(commands): Promise<RunResult> {
      runs.push(commands);

      const error = options.fail?.(commands) ?? null;

      if (error) {
        return { ok: false, error, failedStep: 0 };
      }

      return {
        ok: true,
        steps: commands.map((command) => ({ command: command.command, result: answer(command) })),
      };
    },
    async close() {},
  };
}

const PAGES = [
  { id: 1, name: "Cover" },
  { id: 2, name: "---", divider: true },
  { id: 3, name: "Components" },
];

/** A document with one component set and one component on page 3, found by `node.find`. */
function documentAnswers(command: Command): unknown {
  const params = command.params ?? {};

  switch (command.command) {
    case "variable.list":
      return { collections: [], variables: [] };
    case "style.list":
      return [];
    case "page.list":
      return PAGES;
    case "node.find":
      if (params.root !== 3) {
        return { ids: [], total: 0 };
      }

      return params.type === "COMPONENT_SET" ? { ids: [10], total: 1 } : { ids: [11], total: 1 };
    case "node.get":
      return params.id === 10
        ? { id: 10, name: "Button", type: "COMPONENT_SET" }
        : { id: 11, name: "Icon", type: "COMPONENT" };
    case "component.list":
      return [{ id: 20, name: "Listed", type: "COMPONENT" }];
    default:
      throw new Error(`unexpected command ${command.command}`);
  }
}

async function designFile(name: string, content = "design"): Promise<string> {
  const file = join(directory, name);

  await writeFile(file, content);

  return file;
}

describe("toCatalog", () => {
  test("turns missing or malformed listings into empty lists", () => {
    expect(toCatalog([])).toEqual(empty);
    expect(toCatalog([null, "nope", { not: "a list" }, 42])).toEqual(empty);
  });

  test("lists a variable's values in its collection's mode order, skipping modes without one", () => {
    const catalog = toCatalog([
      {
        collections: [
          {
            id: "C:1",
            name: "Color",
            modes: [
              { id: "m1", name: "Light" },
              { id: "m2", name: "Dark" },
              { id: "m3", name: "Contrast" },
            ],
          },
        ],
        variables: [
          {
            id: "V:1",
            name: "bg",
            resolvedType: "color",
            collection: "C:1",
            values: {
              m2: { type: "color", value: { r: 0, g: 0, b: 0 } },
              m1: { type: "color", value: { r: 1, g: 1, b: 1, a: 0.5 } },
            },
          },
          { id: "V:2", name: "orphan", collection: "C:9" },
        ],
      },
    ]);

    expect(catalog.variables[0]).toEqual({
      id: "V:1",
      name: "bg",
      type: "color",
      collection: "Color",
      values: { Light: { value: "#FFFFFF80" }, Dark: { value: "#000000" } },
    });
    expect(Object.keys(catalog.variables[0]!.values)).toEqual(["Light", "Dark"]);
    expect(catalog.variables[1]).toEqual({
      id: "V:2",
      name: "orphan",
      type: "",
      collection: "",
      values: {},
    });
  });

  test("writes colours as upper-case hex, clamps channels and shows other values as text", () => {
    const catalog = toCatalog([
      {
        collections: [{ id: "C:1", name: "All", modes: [{ id: "m", name: "Value" }] }],
        variables: [
          {
            id: "V:1",
            name: "out of range",
            collection: "C:1",
            values: { m: { type: "color", value: { r: 2, g: -1, b: 0.2 } } },
          },
          {
            id: "V:2",
            name: "number",
            collection: "C:1",
            values: { m: { type: "float", value: 52 } },
          },
          {
            id: "V:3",
            name: "alias",
            collection: "C:1",
            values: { m: { type: "alias", value: "V:2" } },
          },
          { id: "V:4", name: "broken", collection: "C:1", values: { m: null } },
        ],
      },
    ]);

    expect(catalog.variables.map((variable) => variable.values.Value)).toEqual([
      { value: "#FF0033" },
      { value: "52" },
      { alias: "V:2" },
      { value: "undefined" },
    ]);
  });

  test("keeps the index of a page among all pages and leaves dividers out", () => {
    const catalog = toCatalog([null, null, null, PAGES]);

    expect(catalog.pages).toEqual([
      { id: 1, name: "Cover", index: 0 },
      { id: 3, name: "Components", index: 2 },
    ]);
  });
});

describe("variableValues", () => {
  const catalog = toCatalog([
    {
      collections: [
        { id: "P", name: "Primitives", modes: [{ id: "p", name: "Value" }] },
        {
          id: "T",
          name: "Theme",
          modes: [
            { id: "l", name: "Light" },
            { id: "d", name: "Dark" },
          ],
        },
        {
          id: "O",
          name: "Other",
          modes: [
            { id: "o1", name: "A" },
            { id: "o2", name: "B" },
          ],
        },
      ],
      variables: [
        {
          id: "blue",
          name: "blue/500",
          collection: "P",
          values: { p: { type: "float", value: 1 } },
        },
        {
          id: "brand",
          name: "brand",
          collection: "T",
          values: { l: { type: "alias", value: "blue" }, d: { type: "alias", value: "gone" } },
        },
        {
          id: "other",
          name: "other",
          collection: "O",
          values: { o1: { type: "float", value: 1 }, o2: { type: "float", value: 2 } },
        },
        {
          id: "mixed",
          name: "mixed",
          collection: "T",
          values: { l: { type: "alias", value: "other" }, d: { type: "float", value: 3 } },
        },
        {
          id: "loop",
          name: "loop",
          collection: "P",
          values: { p: { type: "alias", value: "loop" } },
        },
        ...Array.from({ length: 12 }, (_, step) => ({
          id: `deep${step}`,
          name: `deep${step}`,
          collection: "P",
          values: {
            p:
              step === 11
                ? { type: "float", value: 1 }
                : { type: "alias", value: `deep${step + 1}` },
          },
        })),
      ],
    },
  ]);
  const variable = (id: string) => catalog.variables.find((entry) => entry.id === id)!;

  test("names the variable an alias ends at, and the id of one that is missing", () => {
    expect(variableValues(catalog, variable("brand"))).toBe("Light 1 (blue/500); Dark → gone");
  });

  test("names the target when its value depends on a mode it does not share", () => {
    expect(variableValues(catalog, variable("mixed"))).toBe("Light → other; Dark 3");
  });

  test("stops following an alias that points back to itself", () => {
    expect(variableValues(catalog, variable("loop"))).toBe("Value (alias loop)");
  });

  test("marks an alias chain deeper than ten steps", () => {
    expect(variableValues(catalog, variable("deep0"))).toBe("Value (alias chain too deep)");
    expect(variableValues(catalog, variable("deep1"))).toBe("Value 1 (deep2)");
  });
});

describe("findComponent", () => {
  const catalog = toCatalog([
    null,
    null,
    [
      { id: 1, name: "Card", type: "COMPONENT" },
      { id: 2, name: "card", type: "COMPONENT_SET" },
      { id: 3, name: "Badge", type: "COMPONENT" },
    ],
  ]);

  test("prefers an exact name over a set whose name differs only in case", () => {
    expect(findComponent(catalog, "Card")?.id).toBe(1);
  });

  test("falls back to a name in any case", () => {
    expect(findComponent(catalog, "BADGE")?.id).toBe(3);
    expect(findComponent(catalog, "CARD")?.id).toBe(2);
  });
});

describe("findPage", () => {
  const catalog = toCatalog([
    null,
    null,
    null,
    [
      { id: 1, name: "Components Archive" },
      { id: 2, name: "Components" },
      { id: 3, name: "Icons" },
    ],
  ]);

  test("prefers an exact name in any case over a partial match", () => {
    expect(findPage(catalog, " components ")).toMatchObject({ id: 2, name: "Components" });
  });

  test("falls back to the first page whose name contains the query", () => {
    expect(findPage(catalog, "archive")?.id).toBe(1);
    expect(findPage(catalog, "con")?.id).toBe(3);
  });

  test("returns null when no page matches", () => {
    expect(findPage(catalog, "Typography")).toBeNull();
  });
});

describe("suggest", () => {
  test("ranks an exact match in another case first and drops duplicates", () => {
    expect(suggest(["Button", "Buttons", "Button", "Badge"], "button")).toEqual([
      "Button",
      "Buttons",
    ]);
  });

  test("catches swapped letters and keeps at most the limit", () => {
    expect(suggest(["spacing", "spaces", "space"], "sapce", 1)).toEqual(["space"]);
  });

  test("matches one-letter names by edit distance alone", () => {
    expect(suggest(["a", "b"], "A")).toEqual(["a"]);
  });

  test("orders names with the same score alphabetically", () => {
    expect(suggest(["gap/9", "gap/7"], "gap/8")).toEqual(["gap/7", "gap/9"]);
  });
});

describe("createCatalogStore", () => {
  test("finds components by searching each page and reads only their names", async () => {
    const engine = fakeEngine(documentAnswers, { mode: "live" });
    const store = createCatalogStore(engine, testConfig({ tempDir: directory }), "/nowhere");
    const catalog = await store.get();

    expect(catalog.components).toEqual([
      { id: 10, name: "Button", set: true },
      { id: 11, name: "Icon", set: false },
    ]);
    expect(catalog.pages.map((page) => page.id)).toEqual([1, 3]);
    expect(engine.runs.flat().map((command) => command.command)).not.toContain("component.list");
    expect(engine.runs[1]?.map((command) => [command.params?.root, command.params?.type])).toEqual([
      [1, "COMPONENT_SET"],
      [1, "COMPONENT"],
      [3, "COMPONENT_SET"],
      [3, "COMPONENT"],
    ]);
  });

  test("keeps the names in memory until they are invalidated or refreshed", async () => {
    const engine = fakeEngine(documentAnswers, { mode: "live" });
    const store = createCatalogStore(engine, testConfig({ tempDir: directory }), "/nowhere");

    const first = await store.get();

    expect(await store.get()).toBe(first);

    const reads = engine.runs.length;

    store.invalidate();
    await store.get();
    expect(engine.runs.length).toBeGreaterThan(reads);

    const again = engine.runs.length;

    await store.get(true);
    expect(engine.runs.length).toBeGreaterThan(again);
  });

  test("has no components without asking for any names when no page holds one", async () => {
    const engine = fakeEngine((command) =>
      command.command === "node.find" ? { ids: [], total: 0 } : documentAnswers(command),
    );
    const store = createCatalogStore(engine, testConfig({ tempDir: directory }), "/nowhere");

    expect((await store.get()).components).toEqual([]);
    expect(engine.runs).toHaveLength(2);
  });

  test("falls back to component.list when a page has more components than one search returns", async () => {
    const engine = fakeEngine((command) =>
      command.command === "node.find" ? { ids: [1], total: 20_000 } : documentAnswers(command),
    );
    const store = createCatalogStore(engine, testConfig({ tempDir: directory }), "/nowhere");

    expect((await store.get()).components).toEqual([{ id: 20, name: "Listed", set: false }]);
  });

  test("falls back to component.list when the search fails", async () => {
    const engine = fakeEngine(documentAnswers, {
      fail: (commands) => (commands[0]?.command === "node.find" ? "no such command" : null),
    });
    const store = createCatalogStore(engine, testConfig({ tempDir: directory }), "/nowhere");

    expect((await store.get()).components).toEqual([{ id: 20, name: "Listed", set: false }]);
  });

  test("falls back to component.list when reading the names fails", async () => {
    const engine = fakeEngine(documentAnswers, {
      fail: (commands) => (commands[0]?.command === "node.get" ? "gone" : null),
    });
    const store = createCatalogStore(engine, testConfig({ tempDir: directory }), "/nowhere");

    expect((await store.get()).components).toEqual([{ id: 20, name: "Listed", set: false }]);
  });

  test("reports a failed listing of the document's names", async () => {
    const listing = createCatalogStore(
      fakeEngine(documentAnswers, {
        fail: (commands) => (commands[0]?.command === "variable.list" ? "broken file" : null),
      }),
      testConfig({ tempDir: directory }),
      "/nowhere",
    );
    const components = createCatalogStore(
      fakeEngine(documentAnswers, {
        fail: (commands) =>
          ["node.find", "component.list"].includes(commands[0]?.command ?? "") ? "broken" : null,
      }),
      testConfig({ tempDir: directory }),
      "/nowhere",
    );

    await expect(listing.get()).rejects.toThrow("could not list the document's names: broken file");
    await expect(components.get()).rejects.toThrow(
      "could not list the document's components: broken",
    );
  });

  test("caches a headless read on disk, keyed by the state of the file", async () => {
    const tempDir = join(directory, "cache-a");
    const file = await designFile("a.figcraft");
    const first = fakeEngine(documentAnswers);

    await createCatalogStore(first, testConfig({ tempDir }), file).get();

    const cached = readdirSync(tempDir).filter((name) => name.startsWith("catalog"));

    expect(cached).toHaveLength(1);

    // Another store (another process) reads the cache instead of the file.
    const second = fakeEngine(documentAnswers);
    const catalog = await createCatalogStore(second, testConfig({ tempDir }), file).get();

    expect(second.runs).toHaveLength(0);
    expect(catalog.components.map((component) => component.name)).toEqual(["Button", "Icon"]);

    // A changed file is read again.
    await writeFile(file, "a longer design");

    const third = fakeEngine(documentAnswers);

    await createCatalogStore(third, testConfig({ tempDir }), file).get();
    expect(third.runs.length).toBeGreaterThan(0);
  });

  test("rebuilds a damaged cache", async () => {
    const tempDir = join(directory, "cache-b");
    const file = await designFile("b.figcraft");

    await createCatalogStore(fakeEngine(documentAnswers), testConfig({ tempDir }), file).get();

    const [name] = readdirSync(tempDir).filter((entry) => entry.startsWith("catalog"));

    await writeFile(join(tempDir, name!), "{not json");

    const engine = fakeEngine(documentAnswers);
    const catalog = await createCatalogStore(engine, testConfig({ tempDir }), file).get();

    expect(engine.runs.length).toBeGreaterThan(0);
    expect(catalog.pages).toHaveLength(2);
    expect(await Bun.file(join(tempDir, name!)).json()).toEqual(catalog);
  });

  test("does not cache a live read or a file that does not exist", async () => {
    const live = join(directory, "cache-live");
    const missing = join(directory, "cache-missing");

    await createCatalogStore(
      fakeEngine(documentAnswers, { mode: "live" }),
      testConfig({ tempDir: live }),
      await designFile("c.figcraft"),
    ).get();
    await createCatalogStore(
      fakeEngine(documentAnswers),
      testConfig({ tempDir: missing }),
      join(directory, "missing.figcraft"),
    ).get();

    expect(existsSync(live)).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  test("carry keeps the names across a write by caching them under the new state of the file", async () => {
    const tempDir = join(directory, "cache-carry");
    const file = await designFile("d.figcraft");
    const engine = fakeEngine(documentAnswers);
    const store = createCatalogStore(engine, testConfig({ tempDir }), file);

    await store.carry();
    expect(existsSync(tempDir)).toBe(false);

    const before = await store.get();
    const reads = engine.runs.length;

    await writeFile(file, "design after a write");
    await store.carry();

    expect(await store.get()).toBe(before);
    expect(engine.runs).toHaveLength(reads);
    expect(readdirSync(tempDir).filter((name) => name.startsWith("catalog"))).toHaveLength(2);
  });

  test("reads the file again when it changed outside the store", async () => {
    const tempDir = join(directory, "cache-outside");
    const file = await designFile("e.figcraft");
    const engine = fakeEngine(documentAnswers);
    const store = createCatalogStore(engine, testConfig({ tempDir }), file);

    await store.get();

    const reads = engine.runs.length;

    await writeFile(file, "changed by the app");
    await store.get();

    expect(engine.runs.length).toBeGreaterThan(reads);
  });
});
