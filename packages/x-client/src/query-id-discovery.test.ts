import { describe, expect, it } from 'vitest';
import { extractBundleUrls, extractOperationFeatures, extractQueryId } from './query-id-discovery.js';

describe('extractQueryId', () => {
  it('pulls the id that precedes the operation name in the bundle', () => {
    const bundle = 'x={queryId:"Enf9DNUZYiT037aersI5gg",operationName:"Followers",operationType:"query"}';
    expect(extractQueryId(bundle, 'Followers')).toBe('Enf9DNUZYiT037aersI5gg');
    expect(extractQueryId(bundle, 'Following')).toBeNull();
  });
});

describe('extractOperationFeatures', () => {
  it('collects the featureSwitches array near the operation', () => {
    const bundle =
      'a={queryId:"abc12345",operationName:"SearchTimeline",metadata:{featureSwitches:["one_flag","two_flag"]}}';
    expect(extractOperationFeatures(bundle, 'SearchTimeline')).toEqual(['one_flag', 'two_flag']);
    expect(extractOperationFeatures(bundle, 'Followers')).toEqual([]);
  });
});

describe('extractBundleUrls', () => {
  it('returns the unique client-web bundle urls from the homepage', () => {
    const html = `
      <link rel="preload" href="https://abs.twimg.com/responsive-web/client-web/main.abc.js" as="script">
      <script src="https://abs.twimg.com/responsive-web/client-web/vendor.def.js?x=1"></script>
      <script src="https://abs.twimg.com/responsive-web/client-web/main.abc.js"></script>
      <script src="https://example.com/other.js"></script>
    `;
    expect(extractBundleUrls(html)).toEqual([
      'https://abs.twimg.com/responsive-web/client-web/main.abc.js',
      'https://abs.twimg.com/responsive-web/client-web/vendor.def.js?x=1',
    ]);
  });
});
