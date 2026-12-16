export type PlacementNotes = {
  readonly log: (line: string) => void;
  readonly clear: (name: string) => void;
  readonly panesUnavailable: () => string | undefined;
  readonly fallback: (name: string) => string | undefined;
};

const scrub = (text: string): string => text.replace(/(DORI_[A-Z0-9_]*(?:TOKEN|KEY|SECRET))\S*/gi, "$1=<redacted>");
export function placementNotes(onChange: () => void): PlacementNotes {
  let panesUnavailable: string | undefined;
  const fallbacks = new Map<string, string>();
  return {
    log: (line) => {
      const paneFallback = /^SUPERVISED (\S+)_pane_fallback reason=(.*)$/.exec(line);
      if (paneFallback?.[1] !== undefined && paneFallback[2] !== undefined) {
        fallbacks.set(paneFallback[1], scrub(paneFallback[2]));
        onChange();
      } else if (line.startsWith("SUPERVISED panes_unavailable")) {
        panesUnavailable = scrub(line.slice("SUPERVISED panes_unavailable".length).trim());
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
