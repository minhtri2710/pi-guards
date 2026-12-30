/** Where the fixtures stand that play a user's own files. */
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";

const holds = (folder: string, path: string) => (path + "/").startsWith(folder.replace(/\/$/, "") + "/");
const tmp = realpathSync("/tmp"),
  system = realpathSync(tmpdir()),
  home = realpathSync(homedir());
if (holds(tmp, home) || holds(system, home))
  throw new Error(`These tests need a HOME outside every temp folder, as the guards let anything in one be deleted. HOME is ${home}.`);

/** Outside every folder the guards take for a temp one, once a test took the system's out of TMPDIR: that one, or HOME where it is /tmp itself. */
export const OUTSIDE = holds(tmp, system) ? home : system;
