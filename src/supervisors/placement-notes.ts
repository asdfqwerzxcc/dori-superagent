export type PlacementNotes = {
  readonly log: (line: string) => void;
  readonly clear: (name: string) => void;
  readonly panesUnavailable: () => string | undefined;
  readonly fallback: (name: string) => string | undefined;
};

export function placementNotes(onChange: () => void): PlacementNotes {
  let panesUnavailable: string | undefined;
  const fallbacks = new Map<string, string>();
  return {
    log: (line) => {
      const paneFallback = /^SUPERVISED (\S+)_pane_fallback reason=(.*)$/.exec(line);
      if (paneFallback?.[1] !== undefined && paneFallback[2] !== undefined) {
        fallbacks.set(paneFallback[1], paneFallback[2]);
        onChange();
      } else if (line.startsWith("SUPERVISED panes_unavailable")) {
        panesUnavailable = line.slice("SUPERVISED panes_unavailable".length).trim();
        onChange();
      }
    },
    panesUnavailable: () => panesUnavailable,
    clear: (name) => {
      if (fallbacks.delete(name)) onChange();
    },
    fallback: (name) => fallbacks.get(name),
  };
}
