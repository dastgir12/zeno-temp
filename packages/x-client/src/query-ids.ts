/**
 * GraphQL operation ids bundled as defaults. They mirror Altimis/Scweet's
 * manifest and are refreshed at runtime by query-id-discovery.ts when X
 * rotates its web bundle. Override per client through XClientOptions.
 */
export interface XQueryIds {
  userByScreenName: string;
  userByRestId: string;
  followers: string;
  following: string;
  blueVerifiedFollowers: string;
  communityMembers: string;
  searchTimeline: string;
}

export const DEFAULT_QUERY_IDS: Readonly<XQueryIds> = Object.freeze({
  userByScreenName: 'IGgvgiOx4QZndDHuD3x9TQ',
  userByRestId: 'tD8zKvQzwY3kdx5yz6YmOw',
  followers: 'Enf9DNUZYiT037aersI5gg',
  following: 'ntIPnH1WMBKW--4Tn1q71A',
  blueVerifiedFollowers: '4zBtcnE_c0v8wn1Zx0yF5Q',
  communityMembers: 'WSbJGJjZaVasSj9bnqSZSA',
  searchTimeline: 'rkp6b4vtR9u7v3naGoOzUQ',
});

/**
 * The public bearer token the x.com web client ships in its own JavaScript
 * bundle. It identifies the web app, not a user; every cookie-auth request
 * the real site makes carries it. Not a secret, but overridable.
 */
export const DEFAULT_X_BEARER_TOKEN =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
