export interface PublicationFailureReasonInput {
  failureCategory?: string | null;
  failureCode?: string | null;
  provider?: string | null;
}

const DEFAULT_GENERIC_FAILURE_REASON =
  'Please check your settings and try again.';

function formatPlatformName(provider?: string | null): string {
  switch ((provider || '').toUpperCase()) {
    case 'INSTAGRAM':
      return 'Instagram';
    case 'FACEBOOK':
      return 'Facebook';
    case 'LINKEDIN':
      return 'LinkedIn';
    case 'YOUTUBE':
      return 'YouTube';
    case 'TWITTER':
      return 'X';
    case 'TIKTOK':
      return 'TikTok';
    default:
      return 'the platform';
  }
}

/**
 * Maps internal publication failure categories and codes into safe,
 * plain-language copy for UI display without exposing provider internals.
 */
export function getPublicationFailureReason(
  input: PublicationFailureReasonInput,
): string {
  const code = (input.failureCode || '').trim().toUpperCase();
  const category = (input.failureCategory || '').trim().toUpperCase();
  const platform = formatPlatformName(input.provider);

  switch (code) {
    case 'IMAGE_ASPECT_RATIO_UNSUPPORTED':
      return platform === 'Instagram'
        ? "This image doesn't meet Instagram's format requirements — Instagram needs 4:5 to 1.91:1 with at least 320px on the short side."
        : `This image doesn't match ${platform}'s supported aspect ratio or minimum 320px size.`;
    case 'IMAGE_FORMAT_UNRECOGNIZED':
      return 'This image file could not be read or uses an unsupported format. Export it as a standard JPEG or PNG and try again.';
    case 'NETWORK_ERROR':
      return `The connection to ${platform} dropped — please try again.`;
    case 'GRAPH_SERVER_ERROR':
    case 'SERVER_ERROR':
    case 'VIDEO_PROCESSING_TIMEOUT':
    case 'DOCUMENT_PROCESSING_TIMEOUT':
      return `${platform} had a temporary server error — please try again shortly.`;
    case 'RATE_LIMIT_EXCEEDED':
    case 'TOO_MANY_REQUESTS':
    case 'YOUTUBE_RATE_LIMITED':
    case 'YOUTUBE_QUOTA_EXHAUSTED':
      return `${platform} rate limit reached — please wait a few minutes and try again.`;
    case 'OAUTH_EXCEPTION':
    case 'MISSING_PERMISSION':
    case 'ACCOUNT_DISCONNECTED':
    case 'ACCOUNT_REAUTH_REQUIRED':
    case 'ACCOUNT_NOT_ACTIVE':
    case 'CREDENTIALS_UNAVAILABLE':
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
    case 'PROVIDER_SCOPE_REQUIRED':
    case 'YOUTUBE_AUTH_REQUIRED':
    case 'YOUTUBE_UPLOAD_FORBIDDEN':
      return `Your ${platform} connection needs to be reauthorized in Accounts before publishing.`;
    case 'MEDIA_TOO_LARGE':
      return `The attached media file exceeds ${platform}'s maximum size limit.`;
    case 'MEDIA_TYPE_UNSUPPORTED':
    case 'UNSUPPORTED_MEDIA_TYPE':
    case 'CONTENT_TYPE_UNSUPPORTED':
    case 'CONTENT_SHAPE_UNSUPPORTED':
    case 'MULTI_IMAGE_UNSUPPORTED':
    case 'VIDEO_UNSUPPORTED':
    case 'MEDIA_COUNT_INVALID':
    case 'MEDIA_COUNT_EXCEEDED':
    case 'MEDIA_REQUIRED':
    case 'TOO_MANY_MEDIA':
    case 'MULTIPLE_MEDIA_UNSUPPORTED':
      return `This post's media type or attachment count isn't supported by ${platform}.`;
    case 'MEDIA_NOT_READY':
    case 'SIGNED_URL_FAILED':
    case 'NO_SIGNED_URL_SUPPORT':
    case 'NO_OBJECT_WRITE_SUPPORT':
    case 'DERIVED_MEDIA_UPLOAD_FAILED':
    case 'STORAGE_UNAVAILABLE':
    case 'MEDIA_STORAGE_UNAVAILABLE':
    case 'MEDIA_STORAGE_BLOCKER':
    case 'MEDIA_OBJECT_NOT_FOUND':
      return 'Could not load or prepare the attached media file. Re-upload it and try again.';
    case 'WORKSPACE_READ_ONLY':
      return 'Publishing is paused while your workspace billing or trial needs attention.';
    case 'GRAPH_ERROR':
    case 'PROVIDER_PROCESSING_FAILED':
    case 'PROCESSING_FAILED':
    case 'PROVIDER_PREPARATION_FAILED':
    case 'UNEXPECTED_REDIRECT':
    case 'YOUTUBE_PROCESSING_FAILED':
    case 'YOUTUBE_INVALID_METADATA':
    case 'YOUTUBE_VIDEO_DELETED_OR_MISSING':
      return `${platform} rejected this post. Check your content, media, and account permissions, then try again.`;
    default:
      break;
  }

  switch (category) {
    case 'AUTH_REQUIRED':
      return `Your ${platform} connection has expired or lacks permissions. Reconnect the account and try again.`;
    case 'RATE_LIMITED':
      return `${platform} is temporarily rate-limiting requests. Wait a few minutes and try again.`;
    case 'TRANSIENT':
      return `A temporary error occurred while contacting ${platform} — please try again.`;
    case 'VALIDATION':
      return `This post doesn't meet ${platform}'s publishing requirements. Review the content or media and try again.`;
    case 'PERMANENT':
      return `${platform} could not publish this post. Review the post content and account status.`;
    case 'UNKNOWN_RESULT':
      return `The publishing result from ${platform} could not be confirmed. Check the platform before retrying.`;
    default:
      return DEFAULT_GENERIC_FAILURE_REASON;
  }
}
