/**
 * Import first in a service's entry file (`import '@tara-agent/kit/log-time';`): every console line
 * starts with its ISO time. launchd writes stdout/stderr to a file as-is, and tara-agent's Health → Logs
 * page reads the time from the start of each line; without one, a line only gets the file's own time.
 */
const STAMPED = Symbol.for('tara-agent.kit.log-time');
const target = console as Console & { [STAMPED]?: true };

if (!target[STAMPED]) {
  target[STAMPED] = true;
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const time = new Date().toISOString();
      // Joined to a string first argument, so a format string (`'%s done', name`) still works.
      if (typeof args[0] === 'string') write(`${time} ${args[0]}`, ...args.slice(1));
      else write(time, ...args);
    };
  }
}

export {};
