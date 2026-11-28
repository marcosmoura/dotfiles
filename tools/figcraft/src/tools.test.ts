import { describe, expect, test } from "bun:test";

import type { Catalog } from "./catalog";
import type { Engine } from "./engine";
import { OpError, type Context } from "./ops";
import { testConfig } from "./testing";
import { findTool, render, TOOLS } from "./tools";

const CATALOG: Catalog = {
  variables: [],
  styles: [],
  components: [],
  pages: [{ id: 7, name: "Cover", index: 0 }],
  collections: [],
};

/** A context for calls that never reach FigCraft: the engine fails the test if it is used. */
function context(): Context {
  const engine: Engine = {
    mode: "headless",
    run: () => {
      throw new Error("the engine must not run");
    },
    close: async () => {},
  };

  return {
    config: testConfig(),
    project: {
      root: "/repo",
      file: "/repo/design/test.figcraft",
      writeBlocked: null,
      copy: "main",
      branch: "main",
      mainBranch: "main",
      commonDir: "/repo/.git",
      mainFile: "/repo/design/test.figcraft",
    },
    engine,
    catalog: {
      get: async () => CATALOG,
      invalidate: () => {},
      carry: async () => {},
    },
  };
}

function tool(name: string) {
  const found = findTool(name);

  if (!found) {
    throw new Error(`no tool ${name}`);
  }

  return found;
}

describe("TOOLS", () => {
  test("has unique names", () => {
    const names = TOOLS.map((entry) => entry.name);

    expect(new Set(names).size).toBe(names.length);
  });

  test("describes every input as a closed object whose required and primary keys exist", () => {
    for (const entry of TOOLS) {
      const schema = entry.inputSchema as {
        type: string;
        properties: Record<string, unknown>;
        required: string[];
        additionalProperties: boolean;
      };
      const keys = Object.keys(schema.properties);

      expect(schema.type).toBe("object");
      expect(schema.additionalProperties).toBe(false);
      expect(schema.required.every((key) => keys.includes(key))).toBe(true);

      if (entry.primary) {
        expect(keys).toContain(entry.primary);
      }
    }
  });

  test("marks only the tools that change the document as writing", () => {
    expect(TOOLS.filter((entry) => !entry.readOnly).map((entry) => entry.name)).toEqual([
      "use",
      "build",
      "run",
    ]);
  });
});

describe("findTool", () => {
  test("finds a tool by its exact name", () => {
    expect(findTool("build")?.name).toBe("build");
    expect(findTool("Build")).toBeUndefined();
    expect(findTool("nope")).toBeUndefined();
  });
});

describe("render", () => {
  test("keeps text as it is and writes everything else as compact JSON", () => {
    expect(render("a\tb\nc")).toBe("a\tb\nc");
    expect(render("")).toBe("");
    expect(render({ a: [1, 2], b: "x" })).toBe('{"a":[1,2],"b":"x"}');
    expect(render(3)).toBe("3");
    expect(render(null)).toBe("null");
    expect(render(undefined)).toBe("null");
  });
});

describe("tool calls", () => {
  test("use reports the checkout of a main copy", async () => {
    expect(await tool("use").call(context(), {})).toEqual({
      checkout: "/repo",
      file: "/repo/design/test.figcraft",
      branch: "main",
      copy: "main",
    });
  });

  test("find looks up names in the catalog", async () => {
    expect(await tool("find").call(context(), { kind: "page", name: "cover" })).toContain("Cover");
  });

  test("each tool passes its arguments to its operation", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["find", {}, 'find needs "name", "type" or "text"'],
      ["read", {}, 'give an "id" or a "name"'],
      ["build", {}, 'build needs a "tree"'],
      ["run", {}, 'run needs a non-empty "commands" array'],
      ["shot", {}, 'give an "id" or a "name"'],
      ["help", {}, 'help needs a "query"'],
    ];

    for (const [name, args, message] of cases) {
      const call = tool(name).call(context(), args);

      await expect(call).rejects.toBeInstanceOf(OpError);
      await expect(call).rejects.toThrow(message);
    }
  });
});
