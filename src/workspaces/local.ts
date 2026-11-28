import { realpath, stat } from "node:fs/promises";
import { delimiter, dirname } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import type { ShellExecOptions } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

class LocalWorkspace extends NodeExecutionEnv {
  override exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context) {
    // Pi's default shell inherits the controller's credentials. Only hand it the build environment.
    return super.exec(command, {
      ...options,
      inheritEnv: false,
      env: {
        PATH: [dirname(process.execPath), process.env.PATH ?? "/usr/bin:/bin"].join(delimiter),
        HOME: this.cwd,
        LANG: "C",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...options?.env,
      },
    }, context);
  }
}

export async function localWorkspace(checkout: string) {
  const cwd = await realpath(checkout);
  if (!(await stat(cwd)).isDirectory()) throw new Error("The local checkout must be a directory");
  return new LocalWorkspace({ cwd });
}
