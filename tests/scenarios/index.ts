/**
 * Scenario factory barrel.
 *
 * Per architecture decision #12A, tests compose commit history from these
 * pure scenario builders rather than depending on a single shared opaque
 * fixture. Each scenario is a small function from typed inputs to one or
 * more git operations, returning the resulting SHA(s). Tests stay readable
 * because the history a test depends on is right there in the test body.
 *
 * To add a new scenario: create a new file in this directory, export a
 * function that takes `(repo: string, options: <typed>)`, performs the
 * git operations, and returns the SHA. Add it to the re-exports below.
 */

export * from "./addDependency.js";
export * from "./addNewModule.js";
export * from "./breakingSignatureChange.js";
export * from "./renameFile.js";
