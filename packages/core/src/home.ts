/**
 * Where codegraph keeps its own files: the clones cache (`repos/`) and the index databases
 * (`index/`). Never inside the user's repos.
 */
import os from "node:os";
import path from "node:path";

/** The `CODEGRAPH_HOME` environment variable, or ~/.codegraph. */
export function codegraphHome(): string {
  return process.env.CODEGRAPH_HOME ?? path.join(os.homedir(), ".codegraph");
}
