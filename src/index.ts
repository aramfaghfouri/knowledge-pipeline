/**
 * Knowledge Pipeline — commit-driven multi-agent system that maintains
 * an Obsidian vault as a project knowledge base.
 */

export const VERSION = "0.1.0";

export * from "./config.js";
export * from "./models/index.js";
export * from "./pipeline/index.js";
export * from "./renderers/index.js";
export * from "./vault/index.js";
export * as rtk from "./rtk-wrapper.js";
