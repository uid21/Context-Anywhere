import assert from "node:assert/strict";
import test from "node:test";
import { searchMatch, searchObject } from "../src/mirror-index.js";

test("streamed large-note search agrees with whole-string folding and snippet offsets", async () => {
  const texts = [
    ["İ".repeat(300), "αΣ", "\u0301".repeat(1800), "a EN", "D👩‍💻", "keyword", "x".repeat(800)],
    ["İ".repeat(300), "αΣ", "\u0301".repeat(1800), ".", "suffix", "z".repeat(800)],
    ["prefix ", "Σ", "Σ", "\u0301".repeat(2200), "Σ", "Σ", " suffix."],
    ["x".repeat(166), "中", "英文😀需", "要找", "😀", "y".repeat(901)],
  ];
  for (const pieces of texts) {
    const content = pieces.join("");
    for (const query of ["i\u0307α", "d👩‍💻", "keyword", "ας", "ασ", "σ", "ς", "σ\u0301", "ς\u0301", "σσ", "a end", "suffix", "中文", "英文😀需", "要找😀", "example", "missing"]) {
      // Force the large-object branch and explicit UTF-8 cuts at each marker.
      const object = {
        size: 2 * 1024 * 1024, text: async () => content, customMetadata: { mtime: "321" },
        body: new ReadableStream({
          start(controller) {
            for (const piece of pieces) {
              const bytes = new TextEncoder().encode(piece);
              for (let i = 0; i < bytes.length; i += 173) controller.enqueue(bytes.slice(i, i + 173));
            }
            controller.close();
          },
        }),
      };
      assert.deepEqual(await searchObject("Example.md", object, query), searchMatch("Example.md", content, 321, query), query);
    }
  }
});
