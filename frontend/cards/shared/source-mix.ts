/** How one source contributed to a single bucket. */
export type SourceContribution = { power: number; color: string };

/** The per-source split of one bucket, keyed by source id. */
export type BucketSourceMix = { [sourceId: string]: SourceContribution };
