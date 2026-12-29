import { lstatSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "./workspace.ts";

export const instructionFiles = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"];

export function instructions(directory: string, legacy = false) {
  const names = legacy ? [...instructionFiles, "persona.md"] : instructionFiles;
  for (const name of names) {
    if (lstatSync(join(directory, name), { throwIfNoEntry: false })) {
      return { name, text: workspace(directory, "read").read(name).trim() };
    }
  }
}
