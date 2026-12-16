export function judge(
  ctx: { pkg: { version: string } },
  expect: {
    serve?: boolean;
    source?: string;
    npm?: number;
    noFaults?: boolean;
    faults?: readonly string[];
  },
  run: {
    version?: string;
    exitCode?: number | null;
    timedOut?: boolean;
    spawnError?: string;
    pipeHeld?: boolean;
    stdout: string;
    stderr: string;
  },
  world: {
    xdg: string;
    staleGlobal?: boolean;
    logs: { npm: string; global: string };
  },
): string[];
