// The events a review's supervision reports, shaped like a duty event so `dori duty` prints them with every other line.

export type ReviewRunEvent = {
  readonly lane?: string;
  readonly pr?: string;
  readonly action:
    | "review-starting"
    | "review-running"
    | "review-slow"
    | "review-done"
    | "review-failed"
    | "review-retried"
    | "review-record-dropped";
  readonly detail?: string;
};
