// The signals that abort a review: a detached reviewer must be stopped before this process dies with the signal.

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Installs the abort handlers and returns the cleanup. A signal stops the reviewer, then re-raises (or exits). */
export function stopOnSignals(onStop: () => void): () => void {
  const onSignal = (signal: NodeJS.Signals): void => {
    onStop();
    for (const name of SIGNALS) process.removeListener(name, onSignal);
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(1);
    }
  };
  for (const signal of SIGNALS) {
    try {
      process.on(signal, onSignal);
    } catch {
      // The platform does not deliver this signal.
    }
  }
  return () => {
    for (const signal of SIGNALS) process.removeListener(signal, onSignal);
  };
}
