import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { docsMarkdownComponents, docsMarkdownOptions, renderDocsMarkdown } from "./docs-markdown";

const DOCS_DIR = join(import.meta.dirname, "../../content/docs");

function placeholder(title: string, href: string, children: string): string {
  return `\0${JSON.stringify({ attributes: { href, title }, children, name: "Card" })}\0`;
}

describe("the /docs.md Markdown twin", () => {
  it("renders each card as a Markdown list link", async () => {
    const processed = [
      "## The surfaces",
      "",
      placeholder("The Log ID", "/docs/log-id", "A coordinate, `fluncle://XXX.Y.ZZ`."),
      placeholder("The CLI", "/docs/cli", "The archive in your terminal."),
    ].join("\n");

    expect(await renderDocsMarkdown(processed)).toBe(
      [
        "## The surfaces",
        "",
        "- [The Log ID](/docs/log-id): A coordinate, `fluncle://XXX.Y.ZZ`.",
        "- [The CLI](/docs/cli): The archive in your terminal.",
      ].join("\n"),
    );
  });

  it("unwraps the card grid and leaves every other node alone", () => {
    expect(docsMarkdownOptions.filterElement({ name: "Cards", type: "mdxJsxFlowElement" })).toBe(
      "children-only",
    );
    expect(docsMarkdownOptions.filterElement({ name: "Card", type: "mdxJsxFlowElement" })).toBe(
      true,
    );
    expect(docsMarkdownOptions.filterElement({ type: "heading" })).toBe(true);
  });

  it("knows a Markdown form for every component the docs pages use", () => {
    const used = new Set(
      readdirSync(DOCS_DIR)
        .filter((file) => file.endsWith(".mdx"))
        .flatMap((file) =>
          [
            ...readFileSync(join(DOCS_DIR, file), "utf8")
              .replaceAll(/```[\s\S]*?```/g, "")
              .replaceAll(/`[^`\n]*`/g, "")
              .matchAll(/<([A-Z]\w*)/g),
          ].map((match) => match[1]),
        ),
    );

    expect(used.size).toBeGreaterThan(0);
    expect([...used].filter((name) => !docsMarkdownComponents.includes(name ?? ""))).toEqual([]);
  });
});
