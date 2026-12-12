export interface RelationshipCountsSource {
  relationship_counts?: {
    followers?: number;
    following?: number;
    followers_count?: number;
    following_count?: number;
    friends_count?: number;
  };
  legacy?: {
    followers_count?: number;
    friends_count?: number;
  };
}

function pickFiniteCount(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Extracts follower and following counts from modern `relationship_counts`
 * (2026 X GraphQL payload) with fallback to `legacy` counts.
 */
export function extractRelationshipCounts(source: RelationshipCountsSource): {
  followerCount: number | undefined;
  followingCount: number | undefined;
} {
  return {
    followerCount: pickFiniteCount(
      source.relationship_counts?.followers,
      source.relationship_counts?.followers_count,
      source.legacy?.followers_count,
    ),
    followingCount: pickFiniteCount(
      source.relationship_counts?.following,
      source.relationship_counts?.following_count,
      source.relationship_counts?.friends_count,
      source.legacy?.friends_count,
    ),
  };
}
