import { defineConfig, defineDocs } from "fumadocs-mdx/config";
import { docsMarkdownOptions } from "./src/lib/docs-markdown";

export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    postprocess: {
      includeProcessedMarkdown: docsMarkdownOptions,
    },
  },
});

export default defineConfig();
