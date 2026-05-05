/**
 * YAML frontmatter helpers.
 *
 * Round-tripping is symmetric: parse(render(text)) === text for valid frontmatter.
 */

import yaml from "js-yaml";

/** Render a plain object as a YAML frontmatter block, with leading and trailing `---`. */
export function renderFrontmatter(data: Record<string, unknown>): string {
  const body = yaml.dump(data, {
    sortKeys: false,
    lineWidth: -1,
    noRefs: true,
    quotingType: "'",
    forceQuotes: false,
  });
  return `---\n${body}---\n`;
}

/**
 * Parse a Markdown file with YAML frontmatter.
 *
 * Returns `[frontmatter, body]`. If the file has no frontmatter, returns
 * `[{}, originalText]`.
 */
export function parseFrontmatter(text: string): [Record<string, unknown>, string] {
  if (!text.startsWith("---\n")) {
    return [{}, text];
  }
  const endIdx = text.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return [{}, text];
  }
  const fmText = text.slice(4, endIdx);
  const body = text.slice(endIdx + 5); // skip past '\n---\n'
  const parsed = yaml.load(fmText);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [{}, text];
  }
  return [parsed as Record<string, unknown>, body];
}
