import { describe, expect, test } from "bun:test";

import { byteLength, truncateToBytes } from "./bytes";

describe("byteLength", () => {
  test("counts UTF-8 bytes, not characters", () => {
    expect(byteLength("")).toBe(0);
    expect(byteLength("abc")).toBe(3);
    expect(byteLength("é")).toBe(2);
    expect(byteLength("→")).toBe(3);
    expect(byteLength("😀")).toBe(4);
  });
});

describe("truncateToBytes", () => {
  test("keeps text that already fits", () => {
    expect(truncateToBytes("hello", 5)).toBe("hello");
    expect(truncateToBytes("hello", 100)).toBe("hello");
  });

  test("returns nothing for a budget of zero or less", () => {
    expect(truncateToBytes("hello", 0)).toBe("");
    expect(truncateToBytes("hello", -3)).toBe("");
  });

  test("cuts plain text at the budget", () => {
    expect(truncateToBytes("hello world", 5)).toBe("hello");
  });

  test("never splits a code point", () => {
    // "a" + "é" (2 bytes) + "😀" (4 bytes) = 7 bytes.
    const text = "aé😀";

    expect(truncateToBytes(text, 1)).toBe("a");
    expect(truncateToBytes(text, 2)).toBe("a");
    expect(truncateToBytes(text, 3)).toBe("aé");
    expect(truncateToBytes(text, 4)).toBe("aé");
    expect(truncateToBytes(text, 6)).toBe("aé");
    expect(truncateToBytes(text, 7)).toBe(text);
  });

  test("drops a first character wider than the budget", () => {
    expect(truncateToBytes("😀", 3)).toBe("");
  });

  test("stays within the budget for every cut", () => {
    const text = "Ação → 😀 ok";

    for (let budget = 0; budget <= byteLength(text); budget += 1) {
      const cut = truncateToBytes(text, budget);

      expect(byteLength(cut)).toBeLessThanOrEqual(budget);
      expect(text.startsWith(cut)).toBe(true);
    }
  });
});
