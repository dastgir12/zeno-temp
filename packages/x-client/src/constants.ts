/**
 * GraphQL `features` and `fieldToggles` payloads, mirrored from Scweet and
 * twikit. X validates these against its bundle; missing or wrong toggles
 * return 404 on the timeline endpoints.
 */
const SCWEET_WEB_FEATURES = {
  rweb_video_screen_enabled: false,
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: false,
  rweb_tipjar_consumption_enabled: false,
  verified_phone_label_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_timeline_navigation_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  premium_content_api_read_enabled: false,
  communities_web_enable_tweet_community_results_fetch: true,
  c9s_tweet_anatomy_moderator_badge_enabled: true,
  responsive_web_grok_analyze_button_fetch_trends_enabled: false,
  responsive_web_grok_analyze_post_followups_enabled: true,
  responsive_web_jetfuel_frame: true,
  responsive_web_grok_share_attachment_enabled: true,
  responsive_web_grok_annotations_enabled: false,
  articles_preview_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
  view_counts_everywhere_api_enabled: true,
  longform_notetweets_consumption_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  tweet_awards_web_tipping_enabled: false,
  responsive_web_grok_show_grok_translated_post: false,
  responsive_web_grok_analysis_button_from_backend: true,
  post_ctas_fetch_enabled: true,
  creator_subscriptions_quote_tweet_preview_enabled: false,
  freedom_of_speech_not_reach_fetch_enabled: true,
  standardized_nudges_misinfo: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  longform_notetweets_rich_text_read_enabled: true,
  longform_notetweets_inline_media_enabled: true,
  responsive_web_grok_image_annotation_enabled: true,
  responsive_web_grok_imagine_annotation_enabled: true,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  responsive_web_enhance_cards_enabled: false,
};

export const USER_BY_SCREEN_NAME_FEATURES = JSON.stringify({
  ...SCWEET_WEB_FEATURES,
  hidden_profile_subscriptions_enabled: true,
  subscriptions_verification_info_is_identity_verified_enabled: true,
  subscriptions_verification_info_verified_since_enabled: true,
  highlights_tweets_tab_ui_enabled: true,
  responsive_web_twitter_article_notes_tab_enabled: true,
  subscriptions_feature_can_gift_premium: true,
});

// Matches twikit's USER_FEATURES verbatim. Used for UserByRestId and kept
// distinct so drift on one set does not silently break the other.
export const USER_FEATURES = JSON.stringify({
  hidden_profile_likes_enabled: true,
  hidden_profile_subscriptions_enabled: true,
  responsive_web_graphql_exclude_directive_enabled: true,
  verified_phone_label_enabled: false,
  subscriptions_verification_info_is_identity_verified_enabled: true,
  subscriptions_verification_info_verified_since_enabled: true,
  highlights_tweets_tab_ui_enabled: true,
  responsive_web_twitter_article_notes_tab_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  responsive_web_graphql_timeline_navigation_enabled: true,
});

export const USER_BY_SCREEN_NAME_FIELD_TOGGLES = JSON.stringify({
  withPayments: false,
  withAuxiliaryUserLabels: true,
});

/**
 * Required by Followers, BlueVerifiedFollowers, community members and
 * SearchTimeline. Without this parameter those endpoints return HTTP 404.
 */
export const TIMELINE_FIELD_TOGGLES = JSON.stringify({
  withPayments: false,
  withAuxiliaryUserLabels: true,
  withArticleRichContentState: false,
  withArticlePlainText: false,
  withArticleSummaryText: false,
  withArticleVoiceOver: false,
  withGrokAnalyze: false,
  withDisallowedReplyControls: false,
});

export const FOLLOWERS_FEATURES = JSON.stringify({
  ...SCWEET_WEB_FEATURES,
  responsive_web_grok_annotations_enabled: true,
  tweetypie_unmention_optimization_enabled: true,
  responsive_web_twitter_blue_verified_badge_is_enabled: true,
  vibe_api_enabled: false,
  responsive_web_graphql_exclude_directive_enabled: true,
  longform_notetweets_richtext_consumption_enabled: true,
});

export const SEARCH_TIMELINE_FEATURES = JSON.stringify({
  ...SCWEET_WEB_FEATURES,
});
