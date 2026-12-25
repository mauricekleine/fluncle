import {
  type PlaceholderData,
  renderPlaceholder,
} from "fumadocs-core/mdx-plugins/remark-llms.runtime";

type MarkdownNode = { name?: string | null | undefined; type: string };

const CARD_WRAPPER = "Cards";

const markdownRenderers = {
  Card: ({ attributes, children }: PlaceholderData): string =>
    `- [${String(attributes["title"])}](${String(attributes["href"])}): ${children.trim()}`,
};

export const docsMarkdownComponents = [CARD_WRAPPER, ...Object.keys(markdownRenderers)];

export const docsMarkdownOptions = {
  filterElement: (node: MarkdownNode): "children-only" | true =>
    node.name === CARD_WRAPPER ? "children-only" : true,
  headingIds: false,
  mdxAsPlaceholder: Object.keys(markdownRenderers),
};

export function renderDocsMarkdown(processed: string): Promise<string> {
  return renderPlaceholder(processed, markdownRenderers);
}
