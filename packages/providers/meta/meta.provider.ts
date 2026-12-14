import { z } from "zod";
import {
  AuthUrlInput,
  OAuthCredentials,
  CapabilityContext,
  ProviderCapabilities,
  ProviderProfileResult,
} from "../core/types/index";
import { ISocialProvider } from "../core/interfaces/ISocialProvider";
import {
  ProviderApiError,
  ProviderCoordinationError,
} from "../core/errors/index";
import {
  IPublishingProvider,
  ProviderStatusCheckResult,
  ProviderPublishContext,
  ProviderPreparationContext,
  PublishingCapabilities,
  ProviderOptionsValidationResult,
  ProviderExecutionCredentials,
  ProviderPublicationInput,
  ProviderPublishResult,
  ProviderPublishFailure,
  ProviderJsonObject,
} from "../core/interfaces/IPublishingProvider";
import { IMediaContentSource } from "../core/interfaces/IMediaContentSource";
import sizeOf from "image-size";
import sharp from "sharp";

const InstagramCarouselProviderStateSchema = z.object({
  kind: z.literal("INSTAGRAM_CAROUSEL"),
  step: z.enum(["CHILD_CREATION", "CHILD_PROCESSING", "PARENT_PROCESSING"]),
  completedChildren: z.array(
    z.object({
      sortOrder: z.number(),
      containerId: z.string(),
      mediaType: z.enum(["IMAGE", "VIDEO"]),
    }),
  ),
  pendingChildrenIndices: z.array(z.number()),
  parentContainerId: z.string().optional(),
});
type InstagramCarouselProviderState = z.infer<
  typeof InstagramCarouselProviderStateSchema
>;

export class MetaProvider implements ISocialProvider, IPublishingProvider {
  private readonly version = "v20.0";
  private readonly baseUrl = "https://graph.facebook.com";
  private readonly INSTAGRAM_SIGNED_URL_TTL_SECONDS = 300;

  constructor(private readonly providerAlias: string = "meta") {}

  private sanitizeErrorMessage(msg: string, literalToken?: string): string {
    let safe = (msg || "")
      .replace(/access_token=[^&\s'"]+/g, "access_token=***")
      .replace(/client_secret=[^&\s'"]+/g, "client_secret=***")
      .replace(/appsecret_proof=[^&\s'"]+/g, "appsecret_proof=***")
      .replace(/code=[^&\s'"]+/g, "code=***")
      .replace(/sig=[^&\s'"]+/g, "sig=***")
      .replace(/X-Amz-Signature=[^&\s'"]+/g, "X-Amz-Signature=***")
      .replace(/X-Amz-Credential=[^&\s'"]+/g, "X-Amz-Credential=***");
    if (literalToken) {
      // safely replace literal token
      safe = safe.split(literalToken).join("***");
    }
    return safe;
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit,
    timeoutMs: number = 10000,
  ): Promise<Response> {
    const method = (options?.method ?? "GET").toUpperCase();
    const maxAttempts = method === "GET" ? 3 : 1;
    const retryDelaysMs = [500, 1000];
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(url, {
          ...options,
          signal: controller.signal as any,
        });
        clearTimeout(id);
        return response;
      } catch (err: any) {
        clearTimeout(id);
        lastError = err;
        if (attempt < maxAttempts) {
          const delayMs = retryDelaysMs[attempt - 1] ?? 1000;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    throw new ProviderApiError(
      "Network error during Meta API request: " +
        this.sanitizeErrorMessage((lastError as Error)?.message),
      0,
    );
  }

  getAuthorizationUrl(input: AuthUrlInput): string {
    const scopes = [
      "pages_show_list",
      "pages_read_engagement",
      "pages_manage_posts",
      "instagram_basic",
      "instagram_content_publish",
      "business_management",
    ].join(",");

    const clientId = process.env.META_CLIENT_ID;
    if (!clientId) throw new Error("META_CLIENT_ID is not configured");

    const url = new URL(
      `https://www.facebook.com/${this.version}/dialog/oauth`,
    );
    url.searchParams.append("client_id", clientId);
    url.searchParams.append("redirect_uri", input.redirectUri);
    url.searchParams.append("state", input.state);
    url.searchParams.append("scope", scopes);
    url.searchParams.append("response_type", "code");

    return url.toString();
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    redirectUri: string;
    codeVerifier?: string;
  }): Promise<OAuthCredentials> {
    const clientId = process.env.META_CLIENT_ID;
    const clientSecret = process.env.META_CLIENT_SECRET;
    if (!clientId || !clientSecret)
      throw new Error("Meta credentials are not configured");

    const tokenUrl = new URL(
      `${this.baseUrl}/${this.version}/oauth/access_token`,
    );
    tokenUrl.searchParams.append("client_id", clientId);
    tokenUrl.searchParams.append("client_secret", clientSecret);
    tokenUrl.searchParams.append("redirect_uri", input.redirectUri);
    tokenUrl.searchParams.append("code", input.code);

    const tokenRes = await this.fetchWithTimeout(tokenUrl.toString(), {
      method: "GET",
    });
    const tokenData = await tokenRes.json();

    if (!tokenRes.ok) {
      throw new ProviderApiError(
        "Failed to exchange authorization code: " +
          (tokenData.error?.message || "Unknown error"),
        tokenRes.status,
      );
    }

    const shortLivedToken = tokenData.access_token;
    if (!shortLivedToken)
      throw new ProviderApiError("No access token returned", 500);

    const exchangeUrl = new URL(
      `${this.baseUrl}/${this.version}/oauth/access_token`,
    );
    exchangeUrl.searchParams.append("grant_type", "fb_exchange_token");
    exchangeUrl.searchParams.append("client_id", clientId);
    exchangeUrl.searchParams.append("client_secret", clientSecret);
    exchangeUrl.searchParams.append("fb_exchange_token", shortLivedToken);

    const exchangeRes = await this.fetchWithTimeout(exchangeUrl.toString(), {
      method: "GET",
    });
    const exchangeData = await exchangeRes.json();

    if (!exchangeRes.ok) {
      throw new ProviderApiError(
        "Failed to exchange for long-lived token: " +
          (exchangeData.error?.message || "Unknown error"),
        exchangeRes.status,
      );
    }

    const longLivedToken = exchangeData.access_token;
    if (!longLivedToken)
      throw new ProviderApiError("No long-lived access token returned", 500);

    return {
      accessToken: longLivedToken,
      expiresAt: exchangeData.expires_in
        ? new Date(Date.now() + exchangeData.expires_in * 1000)
        : undefined,
      scopes: [
        "pages_show_list",
        "pages_read_engagement",
        "pages_manage_posts",
        "instagram_basic",
        "instagram_content_publish",
        "business_management",
      ],
    };
  }

  async revokeToken(credentials: OAuthCredentials): Promise<void> {
    if (!credentials.accessToken) return;
    const url = `${this.baseUrl}/${this.version}/me/permissions`;
    const response = await this.fetchWithTimeout(url, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
      },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new ProviderApiError(
        `Failed to revoke Meta permissions: ${this.sanitizeErrorMessage(text, credentials.accessToken)}`,
        response.status,
      );
    }
  }

  async getProfiles(
    credentials: OAuthCredentials,
  ): Promise<ProviderProfileResult[]> {
    if (!credentials.accessToken) {
      throw new Error("Access token required to fetch profiles");
    }

    const fields =
      "id,name,access_token,picture.type(large),instagram_business_account{id,name,username,profile_picture_url}";
    let nextUrl: string | undefined =
      `${this.baseUrl}/${this.version}/me/accounts?fields=${fields}&access_token=${credentials.accessToken}`;

    const profiles: ProviderProfileResult[] = [];
    const seenFacebookIds = new Set<string>();
    const seenInstagramIds = new Set<string>();
    const visitedUrls = new Set<string>();

    let pageCount = 0;
    const MAX_PAGES = 10;

    while (nextUrl) {
      if (pageCount >= MAX_PAGES) {
        throw new ProviderApiError("Maximum pagination limit reached", 400);
      }

      // Domain validation to prevent SSRF
      let urlObj: URL;
      try {
        urlObj = new URL(nextUrl);
      } catch (err) {
        throw new ProviderApiError("Invalid pagination URL format", 400);
      }

      if (urlObj.origin !== this.baseUrl) {
        throw new ProviderApiError("Invalid pagination URL", 400);
      }

      // Detect loops safely without token leakage
      const urlWithoutToken = new URL(nextUrl);
      urlWithoutToken.searchParams.delete("access_token");
      const safeUrlStr = urlWithoutToken.toString();

      if (visitedUrls.has(safeUrlStr)) {
        throw new ProviderApiError("Pagination loop detected", 400);
      }
      visitedUrls.add(safeUrlStr);
      pageCount++;

      const res = await this.fetchWithTimeout(nextUrl, {
        method: "GET",
        redirect: "error",
      });
      const data = await res.json();

      if (!res.ok) {
        let rawMsg = data.error?.message || "Unknown error";
        throw new ProviderApiError(
          "Failed to fetch user accounts: " +
            this.sanitizeErrorMessage(rawMsg, credentials.accessToken),
          res.status,
        );
      }

      if (!data || typeof data !== "object") {
        throw new ProviderApiError(
          "Malformed Meta response: not an object",
          500,
        );
      }
      if (!data.data || !Array.isArray(data.data)) {
        throw new ProviderApiError(
          "Malformed Meta response: data is missing or not an array",
          500,
        );
      }
      if (data.paging && typeof data.paging !== "object") {
        throw new ProviderApiError(
          "Malformed Meta response: paging is not an object",
          500,
        );
      }
      if (
        data.paging?.next !== undefined &&
        typeof data.paging.next !== "string"
      ) {
        throw new ProviderApiError(
          "Malformed Meta response: paging.next is not a string",
          500,
        );
      }

      for (const page of data.data) {
        if (page.id && page.name && page.access_token) {
          if (!seenFacebookIds.has(page.id)) {
            seenFacebookIds.add(page.id);
            profiles.push({
              profile: {
                id: page.id,
                name: page.name,
                avatarUrl: page.picture?.data?.url,
                provider: "FACEBOOK",
              },
              credentials: {
                accessToken: page.access_token,
                scopes: credentials.scopes,
              },
            });
          }

          if (
            page.instagram_business_account &&
            page.instagram_business_account.id
          ) {
            const ig = page.instagram_business_account;
            if (!seenInstagramIds.has(ig.id)) {
              seenInstagramIds.add(ig.id);
              profiles.push({
                profile: {
                  id: ig.id,
                  name: ig.name || ig.username || "Instagram Account",
                  username: ig.username,
                  avatarUrl: ig.profile_picture_url,
                  provider: "INSTAGRAM",
                },
                credentials: {
                  accessToken: page.access_token,
                  scopes: credentials.scopes,
                },
              });
            }
          }
        }
      }

      nextUrl = data.paging?.next;
    }

    return profiles;
  }

  async getCapabilities(
    context: CapabilityContext,
  ): Promise<ProviderCapabilities> {
    const capabilities: ProviderCapabilities = ["ACCOUNT_READ"];
    const scopes = context.grantedScopes || [];

    if (
      context.provider === "FACEBOOK" &&
      scopes.includes("pages_manage_posts")
    ) {
      capabilities.push("POST_PUBLISH");
    }

    if (
      context.provider === "INSTAGRAM" &&
      scopes.includes("instagram_content_publish")
    ) {
      capabilities.push("POST_PUBLISH");
    }

    return capabilities;
  }

  getPublishingCapabilities(): PublishingCapabilities {
    if (this.providerAlias === "facebook") {
      return {
        contentTypes: {
          TEXT_POST: { supported: true },
          IMAGE_POST: {
            supported: true,
            maxCount: 1,
            maxBytes: 8 * 1024 * 1024,
          },
          MULTI_IMAGE_POST: { supported: false },
          VIDEO_POST: { supported: false }, // Deferred due to chunking requirements
          LINK_POST: { supported: false },
          DOCUMENT_POST: { supported: false },
        },
        features: ["MESSAGE"],
      };
    }

    if (this.providerAlias === "instagram") {
      return {
        contentTypes: {
          TEXT_POST: { supported: false },
          IMAGE_POST: {
            supported: true,
            maxCount: 1,
            maxBytes: 8 * 1024 * 1024,
            mimeTypes: ["image/jpeg", "image/png", "image/webp"],
          },
          MULTI_IMAGE_POST: {
            supported: true,
            maxCount: 10,
            maxBytes: 100 * 1024 * 1024,
            mimeTypes: [
              "image/jpeg",
              "image/png",
              "image/webp",
              "video/mp4",
              "video/quicktime",
            ],
          },
          VIDEO_POST: {
            supported: true,
            maxCount: 1,
            maxBytes: 100 * 1024 * 1024,
            mimeTypes: ["video/mp4", "video/quicktime"],
          },
          LINK_POST: { supported: false },
          DOCUMENT_POST: { supported: false },
        },
        features: ["MESSAGE"],
      };
    }

    // Default for META, unknown alias
    return {
      contentTypes: {
        TEXT_POST: { supported: false },
        IMAGE_POST: { supported: false },
        MULTI_IMAGE_POST: { supported: false },
        VIDEO_POST: {
          supported: true,
          maxCount: 1,
          maxBytes: 100 * 1024 * 1024,
          mimeTypes: ["video/mp4", "video/quicktime"],
        },
        LINK_POST: { supported: false },
        DOCUMENT_POST: { supported: false },
      },
      features: [],
    };
  }

  validateProviderOptions(options: unknown): ProviderOptionsValidationResult {
    return { valid: true, issues: [] };
  }

  async publish(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    mediaSource?: IMediaContentSource,
    context?: ProviderPublishContext,
  ): Promise<ProviderPublishResult> {
    if (
      this.providerAlias !== "facebook" &&
      this.providerAlias !== "instagram"
    ) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "UNSUPPORTED_PROVIDER",
        message: `Publishing is not supported for alias ${this.providerAlias}`,
      };
    }

    if (!credentials.accessToken) {
      return {
        success: false,
        failureCategory: "AUTH_REQUIRED",
        failureCode: "NO_ACCESS_TOKEN",
        message: "No access token available",
      };
    }

    if (this.providerAlias === "instagram") {
      return this.publishInstagram(credentials, input, mediaSource, context);
    }

    // --- Facebook Page Publishing ---
    if (!context?.beforeFinalMutation) {
      throw new ProviderCoordinationError(
        "Facebook publishing strictly requires beforeFinalMutation coordination hook.",
      );
    }

    const pageId = input.externalAccountId;
    if (!pageId) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "NO_PAGE_ID",
        message: "No Facebook Page ID provided",
      };
    }

    const hasMedia = input.media && input.media.length > 0;

    try {
      if (hasMedia) {
        if (input.media!.length > 1) {
          return {
            success: false,
            failureCategory: "VALIDATION",
            failureCode: "MULTI_IMAGE_UNSUPPORTED",
            message: "Multiple images are not supported in MVP",
          };
        }

        const asset = input.media![0];
        if (asset.mimeType.startsWith("video/")) {
          return {
            success: false,
            failureCategory: "VALIDATION",
            failureCode: "VIDEO_UNSUPPORTED",
            message: "Video publishing is deferred",
          };
        }

        if (!mediaSource) {
          return {
            success: false,
            failureCategory: "PERMANENT",
            failureCode: "NO_MEDIA_SOURCE",
            message: "Media source required for image upload",
          };
        }

        const stream = await mediaSource.getStream(asset.key!);
        const chunks = [];
        for await (const chunk of stream) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        const buffer = Buffer.concat(chunks);

        const formData = new FormData();
        if (input.content) {
          formData.append("message", input.content);
        }
        formData.append(
          "source",
          new Blob([buffer], { type: asset.mimeType }),
          "image.jpg",
        );

        await context.beforeFinalMutation();

        const postUrl = `${this.baseUrl}/${this.version}/${encodeURIComponent(pageId)}/photos?access_token=${credentials.accessToken}`;
        const res = await this.fetchWithTimeout(postUrl, {
          method: "POST",
          body: formData as any,
          redirect: "error",
        });

        const data = await res.json().catch(() => null);

        if (!res.ok) {
          return this.handleGraphError(
            res.status,
            data,
            credentials.accessToken,
          );
        }

        if (!data || (!data.id && !data.post_id)) {
          return {
            success: false,
            failureCategory: "VALIDATION",
            failureCode: "GRAPH_ERROR",
            message:
              "Malformed response from Facebook Graph API: missing post identifiers",
          };
        }

        return {
          success: true,
          externalPostId: data.post_id || data.id,
          safeMetadata: { photoId: data.id },
          processingState: "PUBLISHED",
        };
      } else {
        if (!input.content) {
          return {
            success: false,
            failureCategory: "VALIDATION",
            failureCode: "NO_CONTENT",
            message: "Content is required for text posts",
          };
        }

        const postUrl = `${this.baseUrl}/${this.version}/${encodeURIComponent(pageId)}/feed`;
        const params = new URLSearchParams();
        params.append("message", input.content);
        params.append("access_token", credentials.accessToken);

        await context.beforeFinalMutation();

        const res = await this.fetchWithTimeout(postUrl, {
          method: "POST",
          body: params.toString(),
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          redirect: "error",
        });

        const data = await res.json().catch(() => null);

        if (!res.ok) {
          return this.handleGraphError(
            res.status,
            data,
            credentials.accessToken,
          );
        }

        if (!data || !data.id) {
          return {
            success: false,
            failureCategory: "VALIDATION",
            failureCode: "GRAPH_ERROR",
            message:
              "Malformed response from Facebook Graph API: missing post identifiers",
          };
        }

        return {
          success: true,
          externalPostId: data.id,
          processingState: "PUBLISHED",
        };
      }
    } catch (err: any) {
      if (err.name === "ProviderCoordinationError") {
        throw err;
      }
      return {
        success: false,
        failureCategory: "UNKNOWN_RESULT",
        failureCode: "NETWORK_ERROR",
        message: this.sanitizeErrorMessage(
          err.message,
          credentials.accessToken,
        ),
      };
    }
  }

  private async publishInstagramCarousel(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    mediaSource?: IMediaContentSource,
    context?: ProviderPreparationContext,
  ): Promise<ProviderPublishResult> {
    if (!context?.onRemotePrepared || !context?.beforeFinalMutation) {
      throw new ProviderCoordinationError(
        "Instagram carousel publishing strictly requires both onRemotePrepared and beforeFinalMutation coordination hooks.",
      );
    }

    const igId = encodeURIComponent(input.externalAccountId);
    if (!igId) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "NO_IG_ID",
        message: "No Instagram ID provided",
      };
    }

    if (!input.media || input.media.length < 2 || input.media.length > 10) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "MEDIA_COUNT_INVALID",
        message: "Instagram carousel requires between 2 and 10 media items",
      };
    }

    if (!mediaSource || !mediaSource.getSignedReadUrl) {
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "NO_SIGNED_URL_SUPPORT",
        message: "Storage does not support getSignedReadUrl",
      };
    }

    let state: InstagramCarouselProviderState = {
      kind: "INSTAGRAM_CAROUSEL",
      step: "CHILD_CREATION",
      completedChildren: [],
      pendingChildrenIndices: input.media.map((_, i) => i),
    };

    if (context.providerState) {
      const parsed = InstagramCarouselProviderStateSchema.safeParse(
        context.providerState,
      );
      if (parsed.success && parsed.data.kind === "INSTAGRAM_CAROUSEL") {
        state = parsed.data;
      }
    }

    if (state.step === "CHILD_CREATION") {
      for (const idx of state.pendingChildrenIndices) {
        const media = input.media[idx];
        const isVideo = media.mimeType.startsWith("video/");
        const mediaType = isVideo ? "VIDEO" : "IMAGE";

        let imageStorageKey = media.key!;
        if (!isVideo && this.isConvertibleToJpegMimeType(media.mimeType)) {
          const prepared = await this.prepareInstagramImageKey(
            media.key!,
            mediaSource,
            credentials.accessToken,
            media.mimeType,
          );
          if ("failure" in prepared) {
            return prepared.failure;
          }
          imageStorageKey = prepared.storageKey;
        }

        let url: string;
        try {
          url = await mediaSource.getSignedReadUrl(
            isVideo ? media.key! : imageStorageKey,
            this.INSTAGRAM_SIGNED_URL_TTL_SECONDS,
          );
        } catch (e: any) {
          return {
            success: false,
            failureCategory: "TRANSIENT",
            failureCode: "SIGNED_URL_FAILED",
            message: `Failed to generate signed URL: ${e.message}`,
          };
        }

        let creationId: string;
        try {
          const createParams = new URLSearchParams();
          createParams.append("access_token", credentials.accessToken);
          createParams.append(isVideo ? "video_url" : "image_url", url);
          createParams.append("is_carousel_item", "true");
          if (isVideo) {
            createParams.append("media_type", "VIDEO");
          }

          const createUrl = `${this.baseUrl}/${this.version}/${igId}/media?${createParams.toString()}`;
          const res = await this.fetchWithTimeout(createUrl, {
            method: "POST",
            redirect: "error",
          });
          const data = await res.json();
          if (!res.ok || !data.id) {
            return this.handleGraphError(
              res.status,
              data,
              credentials.accessToken,
            );
          }
          creationId = data.id;

          state.completedChildren.push({
            sortOrder: idx,
            containerId: creationId,
            mediaType,
          });
          state.pendingChildrenIndices = state.pendingChildrenIndices.filter(
            (i) => i !== idx,
          );

          await context.onRemotePrepared({
            providerState: state,
          });
        } catch (err: any) {
          if (err.name === "ProviderCoordinationError") throw err;
          return {
            success: false,
            failureCategory: "TRANSIENT",
            failureCode: "NETWORK_ERROR",
            message: this.sanitizeErrorMessage(
              err.message,
              credentials.accessToken,
            ),
          };
        }
      }

      state.step = "CHILD_PROCESSING";
      try {
        await context.onRemotePrepared({
          providerState: state,
        });
      } catch (err: any) {
        if (err.name === "ProviderCoordinationError") throw err;
        return {
          success: false,
          failureCategory: "TRANSIENT",
          failureCode: "NETWORK_ERROR",
          message: this.sanitizeErrorMessage(
            err.message,
            credentials.accessToken,
          ),
        };
      }
    }

    if (state.step === "CHILD_PROCESSING") {
      return {
        success: true,
        processingState: "PROCESSING",
        providerState: state,
      };
    }

    return {
      success: false,
      failureCategory: "UNKNOWN_RESULT",
      failureCode: "UNKNOWN_STEP",
      message: "Unknown step",
    };
  }

  private async publishInstagram(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    mediaSource?: IMediaContentSource,
    context?: ProviderPublishContext,
  ): Promise<ProviderPublishResult> {
    if (!context?.onRemotePrepared || !context?.beforeFinalMutation) {
      throw new ProviderCoordinationError(
        "Instagram publishing strictly requires both onRemotePrepared and beforeFinalMutation coordination hooks.",
      );
    }

    if (input.media && input.media.length > 1) {
      return this.publishInstagramCarousel(
        credentials,
        input,
        mediaSource,
        context as any,
      );
    }

    const media = input.media?.[0];
    if (media && media.mimeType && media.mimeType.startsWith("video/")) {
      return this.publishInstagramVideo(
        credentials,
        input,
        mediaSource,
        context,
      );
    }

    return this.publishInstagramImage(credentials, input, mediaSource, context);
  }

  private async publishInstagramVideo(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    mediaSource?: IMediaContentSource,
    context?: ProviderPublishContext,
  ): Promise<ProviderPublishResult> {
    const igId = encodeURIComponent(input.externalAccountId);
    if (!igId) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "NO_IG_ID",
        message: "No Instagram ID provided",
      };
    }

    if (!input.media || input.media.length === 0 || !input.media[0]) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "MEDIA_REQUIRED",
        message: "Instagram video requires exactly one video",
      };
    }
    if (input.media.length > 1) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "TOO_MANY_MEDIA",
        message: "Instagram single-video only",
      };
    }
    if (!mediaSource || !mediaSource.getSignedReadUrl) {
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "NO_SIGNED_URL_SUPPORT",
        message: "Storage does not support getSignedReadUrl",
      };
    }

    const media = input.media[0];
    let videoUrl: string;
    try {
      videoUrl = await mediaSource.getSignedReadUrl(
        media.key!,
        this.INSTAGRAM_SIGNED_URL_TTL_SECONDS,
      );
    } catch (e: any) {
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "SIGNED_URL_FAILED",
        message: `Failed to generate signed URL: ${e.message}`,
      };
    }

    let creationId: string;
    try {
      const createParams = new URLSearchParams();
      createParams.append("access_token", credentials.accessToken);
      createParams.append("video_url", videoUrl);
      createParams.append("media_type", "REELS");
      if (input.content) {
        createParams.append("caption", input.content);
      }
      const createUrl = `${this.baseUrl}/${this.version}/${igId}/media?${createParams.toString()}`;

      const res = await this.fetchWithTimeout(createUrl, {
        method: "POST",
        redirect: "error",
      });
      const data = await res.json();
      if (!res.ok || !data.id) {
        return this.handleGraphError(res.status, data, credentials.accessToken);
      }
      creationId = data.id;

      if (context?.onRemotePrepared) {
        await context.onRemotePrepared({ containerId: creationId });
      }
    } catch (err: any) {
      if (err.name === "ProviderCoordinationError") throw err;
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "NETWORK_ERROR",
        message: this.sanitizeErrorMessage(
          err.message,
          credentials.accessToken,
        ),
      };
    }

    return {
      success: true,
      externalPostId: creationId,
      processingState: "PROCESSING",
    };
  }

  private async uploadDerivedInstagramJpeg(
    derivedKey: string,
    jpegBuffer: Buffer,
    mediaSource: IMediaContentSource,
    accessToken: string,
  ): Promise<{ storageKey: string } | { failure: ProviderPublishFailure }> {
    if (!mediaSource.putObject) {
      return {
        failure: {
          success: false,
          failureCategory: "TRANSIENT",
          failureCode: "NO_OBJECT_WRITE_SUPPORT",
          message: "Storage does not support putObject",
        },
      };
    }

    try {
      await mediaSource.putObject(derivedKey, jpegBuffer, "image/jpeg");
    } catch (e: any) {
      return {
        failure: {
          success: false,
          failureCategory: "TRANSIENT",
          failureCode: "DERIVED_MEDIA_UPLOAD_FAILED",
          message: `Failed to store cropped image: ${this.sanitizeErrorMessage(
            e?.message || "Unknown storage error",
            accessToken,
          )}`,
        },
      };
    }

    return { storageKey: derivedKey };
  }

  private isConvertibleToJpegMimeType(mimeType?: string): boolean {
    const normalized = mimeType?.trim().toLowerCase();
    return normalized === "image/png" || normalized === "image/webp";
  }

  /**
   * Validates single-image geometry, converts PNG/WebP sources to JPEG, and
   * center-crops out-of-range images after EXIF orientation (portrait -> 4:5,
   * landscape -> 1.91:1).
   */
  private async prepareInstagramImageKey(
    mediaKey: string,
    mediaSource: IMediaContentSource,
    accessToken: string,
    mimeType?: string,
  ): Promise<{ storageKey: string } | { failure: ProviderPublishFailure }> {
    const declaredNeedsJpeg = this.isConvertibleToJpegMimeType(mimeType);
    let dims: ReturnType<typeof sizeOf> | null = null;
    let isOutOfRange = false;
    let detectedNeedsJpeg = false;
    const chunks: Buffer[] = [];

    try {
      const stream = await mediaSource.getStream(mediaKey);
      try {
        for await (const chunk of stream) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          if (!dims) {
            const buffer = Buffer.concat(chunks);
            try {
              const parsed = sizeOf(buffer);
              if (parsed && parsed.width && parsed.height) {
                dims = parsed;
                const parsedType = parsed.type?.toLowerCase();
                detectedNeedsJpeg =
                  parsedType === "png" || parsedType === "webp";
                let width = parsed.width;
                let height = parsed.height;

                // EXIF orientation (5-8 means 90/270 degree rotation)
                if (
                  parsed.orientation &&
                  parsed.orientation >= 5 &&
                  parsed.orientation <= 8
                ) {
                  width = parsed.height;
                  height = parsed.width;
                }

                isOutOfRange =
                  width * 100 < height * 80 || width * 100 > height * 191;
                if (!declaredNeedsJpeg && !detectedNeedsJpeg && !isOutOfRange) {
                  break; // Found in-range JPEG dimensions, exit stream early
                }
              }
            } catch {
              // sizeOf throws until enough bytes are buffered
            }
          }
        }
      } finally {
        if (typeof stream.destroy === "function") {
          stream.destroy();
        }
      }
    } catch {
      return {
        failure: {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "IMAGE_FORMAT_UNRECOGNIZED",
          message: "Failed to read image metadata",
        },
      };
    }

    const needsJpegConversion = declaredNeedsJpeg || detectedNeedsJpeg;

    if (!dims || !dims.width || !dims.height) {
      if (!declaredNeedsJpeg || chunks.length === 0) {
        return {
          failure: {
            success: false,
            failureCategory: "VALIDATION",
            failureCode: "IMAGE_FORMAT_UNRECOGNIZED",
            message: "Failed to determine image dimensions",
          },
        };
      }
    }

    if (!needsJpegConversion && !isOutOfRange) {
      return { storageKey: mediaKey };
    }

    let orientedBuffer: Buffer;
    let orientedWidth: number | undefined;
    let orientedHeight: number | undefined;
    try {
      const rotated = await sharp(Buffer.concat(chunks))
        .rotate()
        .toBuffer({ resolveWithObject: true });
      orientedBuffer = rotated.data;
      orientedWidth = rotated.info.width;
      orientedHeight = rotated.info.height;
    } catch {
      return {
        failure: {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "IMAGE_FORMAT_UNRECOGNIZED",
          message: "Failed to read image metadata",
        },
      };
    }

    if (!orientedWidth || !orientedHeight) {
      return {
        failure: {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "IMAGE_FORMAT_UNRECOGNIZED",
          message: "Failed to determine image dimensions",
        },
      };
    }

    const baseKey = mediaKey.replace(/\/+$/, "");
    const encodeJpeg = async (
      pipeline: ReturnType<typeof sharp>,
      derivedFilename: string,
    ): Promise<{ storageKey: string } | { failure: ProviderPublishFailure }> => {
      let jpegBuffer: Buffer;
      try {
        jpegBuffer = await (needsJpegConversion
          ? pipeline.flatten({ background: "#ffffff" })
          : pipeline
        )
          .jpeg({ quality: 90 })
          .toBuffer();
      } catch {
        return {
          failure: {
            success: false,
            failureCategory: "VALIDATION",
            failureCode: "IMAGE_FORMAT_UNRECOGNIZED",
            message: "Failed to read image metadata",
          },
        };
      }
      return this.uploadDerivedInstagramJpeg(
        `${baseKey}/derived/${derivedFilename}`,
        jpegBuffer,
        mediaSource,
        accessToken,
      );
    };

    const isPortraitOut = orientedWidth * 100 < orientedHeight * 80;
    const isLandscapeOut = orientedWidth * 100 > orientedHeight * 191;

    if (!isPortraitOut && !isLandscapeOut) {
      return encodeJpeg(
        sharp(orientedBuffer),
        needsJpegConversion ? "converted.jpg" : "oriented.jpg",
      );
    }

    const actualRatio = orientedWidth / orientedHeight;
    const cropWidth = isPortraitOut
      ? orientedWidth
      : Math.floor((orientedHeight * 191) / 100);
    const cropHeight = isPortraitOut
      ? Math.floor((orientedWidth * 5) / 4)
      : orientedHeight;
    const cropLabel = isPortraitOut ? "4x5" : "1.91x1";

    if (Math.min(cropWidth, cropHeight) < 320) {
      return {
        failure: {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "IMAGE_ASPECT_RATIO_UNSUPPORTED",
          message: `Instagram requires aspect ratio between 4:5 (0.8) and 1.91:1 with a minimum short side of 320px. Got ratio ${actualRatio.toFixed(2)} (${orientedWidth}x${orientedHeight}); cropped dimensions (${cropWidth}x${cropHeight}) are below the 320px minimum.`,
        },
      };
    }

    const left = Math.floor((orientedWidth - cropWidth) / 2);
    const top = Math.floor((orientedHeight - cropHeight) / 2);
    return encodeJpeg(
      sharp(orientedBuffer).extract({
        left,
        top,
        width: cropWidth,
        height: cropHeight,
      }),
      `crop-${cropLabel}.jpg`,
    );
  }

  private async publishInstagramImage(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    mediaSource?: IMediaContentSource,
    context?: ProviderPublishContext,
  ): Promise<ProviderPublishResult> {
    if (!context?.onRemotePrepared || !context?.beforeFinalMutation) {
      throw new ProviderCoordinationError(
        "Instagram single-image publishing strictly requires both onRemotePrepared and beforeFinalMutation coordination hooks.",
      );
    }
    const igId = encodeURIComponent(input.externalAccountId);
    if (!igId) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "NO_IG_ID",
        message: "No Instagram ID provided",
      };
    }
    const hasMedia = input.media && input.media.length > 0;
    if (!hasMedia || !input.media![0]) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "MEDIA_REQUIRED",
        message: "Instagram requires exactly one image",
      };
    }
    if (input.media!.length > 1) {
      return {
        success: false,
        failureCategory: "VALIDATION",
        failureCode: "TOO_MANY_MEDIA",
        message: "Instagram single-image only",
      };
    }
    if (!mediaSource || !mediaSource.getSignedReadUrl) {
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "NO_SIGNED_URL_SUPPORT",
        message: "Storage does not support getSignedReadUrl",
      };
    }

    const media = input.media![0];
    const prepared = await this.prepareInstagramImageKey(
      media.key!,
      mediaSource,
      credentials.accessToken,
      media.mimeType,
    );
    if ("failure" in prepared) {
      return prepared.failure;
    }

    let imageUrl: string;
    try {
      imageUrl = await mediaSource.getSignedReadUrl(
        prepared.storageKey,
        this.INSTAGRAM_SIGNED_URL_TTL_SECONDS,
      );
    } catch (e: any) {
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "SIGNED_URL_FAILED",
        message: `Failed to generate signed URL: ${e.message}`,
      };
    }

    // Step 1: Create Container
    let creationId: string;
    try {
      const createParams = new URLSearchParams();
      createParams.append("access_token", credentials.accessToken);
      createParams.append("image_url", imageUrl);
      if (input.content) {
        createParams.append("caption", input.content);
      }
      const createUrl = `${this.baseUrl}/${this.version}/${igId}/media?${createParams.toString()}`;

      const res = await this.fetchWithTimeout(createUrl, {
        method: "POST",
        redirect: "error",
      });
      const data = await res.json();
      if (!res.ok || !data.id) {
        return this.handleGraphError(res.status, data, credentials.accessToken);
      }
      creationId = data.id;

      if (context?.onRemotePrepared) {
        await context.onRemotePrepared({ containerId: creationId });
      }
    } catch (err: any) {
      if (err.name === "ProviderCoordinationError") {
        throw err;
      }
      if (err.message === "redirect") {
        return {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "UNEXPECTED_REDIRECT",
          message: "Meta returned unexpected redirect",
        };
      }
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "NETWORK_ERROR",
        message: this.sanitizeErrorMessage(
          err.message,
          credentials.accessToken,
        ),
      };
    }

    // Step 2: Publish Container
    try {
      const publishParams = new URLSearchParams();
      publishParams.append("access_token", credentials.accessToken);
      publishParams.append("creation_id", creationId);
      const publishUrl = `${this.baseUrl}/${this.version}/${igId}/media_publish?${publishParams.toString()}`;

      // PRE-MUTATION CHECKPOINT: durably transition to PUBLISH_REQUESTED locally before final POST
      if (context?.beforeFinalMutation) {
        await context.beforeFinalMutation();
      }

      const res = await this.fetchWithTimeout(publishUrl, {
        method: "POST",
        redirect: "error",
      });
      const data = await res.json();
      if (!res.ok || !data.id) {
        return this.handleGraphError(res.status, data, credentials.accessToken);
      }

      return {
        success: true,
        externalPostId: data.id,
        processingState: "PUBLISHED",
      };
    } catch (err: any) {
      if (err.name === "ProviderCoordinationError") {
        throw err;
      }
      if (err.message === "redirect") {
        return {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "UNEXPECTED_REDIRECT",
          message: "Meta returned unexpected redirect",
        };
      }
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "NETWORK_ERROR",
        message: this.sanitizeErrorMessage(
          err.message,
          credentials.accessToken,
        ),
      };
    }
  }

  async continuePreparation(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    context: ProviderPreparationContext,
  ): Promise<import("../core/interfaces/IPublishingProvider").ProviderPreparationResult> {
    if (!context.providerState) {
      return {
        status: "FAILED",
        failureCategory: "PERMANENT",
        failureCode: "MISSING_STATE",
        message: "Missing providerState for continuePreparation",
      };
    }
    const parsed = InstagramCarouselProviderStateSchema.safeParse(
      context.providerState,
    );
    if (!parsed.success || parsed.data.kind !== "INSTAGRAM_CAROUSEL") {
      return {
        status: "FAILED",
        failureCategory: "PERMANENT",
        failureCode: "INVALID_STATE",
        message: "Invalid providerState for continuePreparation",
      };
    }

    const state = parsed.data;

    if (state.step !== "CHILD_PROCESSING") {
      if (state.step === "PARENT_PROCESSING" && state.parentContainerId) {
        return { status: "PROCESSING", providerState: state, delayMs: 15000 };
      }
      return {
        status: "FAILED",
        failureCategory: "PERMANENT",
        failureCode: "INVALID_STEP",
        message: `Cannot continuePreparation from step ${state.step}`,
      };
    }

    if (state.pendingChildrenIndices.length > 0) {
      return {
        status: "FAILED",
        failureCategory: "PERMANENT",
        failureCode: "INCOMPLETE_CHILDREN",
        message: "Cannot continuePreparation while children are pending",
      };
    }

    if (!input.media || state.completedChildren.length !== input.media.length) {
      return {
        status: "FAILED",
        failureCategory: "PERMANENT",
        failureCode: "INCOMPLETE_CHILDREN",
        message: "Completed children count does not match input media count",
      };
    }

    const sortedChildren = [...state.completedChildren].sort((a, b) => a.sortOrder - b.sortOrder);
    const childIds = sortedChildren.map(c => c.containerId);

    const igId = encodeURIComponent(input.externalAccountId);
    const postUrl = `${this.baseUrl}/${this.version}/${igId}/media`;

    const createParams = new URLSearchParams();
    createParams.append("access_token", credentials.accessToken);
    createParams.append("media_type", "CAROUSEL");
    createParams.append("children", childIds.join(","));
    if (input.content) {
      createParams.append("caption", input.content);
    }

    let res: Response;
    try {
      res = await this.fetchWithTimeout(`${postUrl}?${createParams.toString()}`, {
        method: "POST",
        redirect: "error",
      });
    } catch (e: any) {
      throw new ProviderApiError(`Network or timeout error: ${e.message}`, 500);
    }

    const data = await res.json();
    if (!res.ok) {
      if (res.status >= 500) {
        throw new ProviderApiError(`Meta server error: ${res.status}`, 500);
      }
      const fail = this.handleGraphError(res.status, data, credentials.accessToken);
      return {
        status: "FAILED",
        failureCategory: fail.failureCategory,
        failureCode: fail.failureCode,
        message: fail.message,
      };
    }

    if (!data.id) {
      return {
        status: "FAILED",
        failureCategory: "UNKNOWN_RESULT",
        failureCode: "NO_ID_RETURNED",
        message: "Meta returned success but no container ID",
      };
    }

    const newState: InstagramCarouselProviderState = {
      ...state,
      step: "PARENT_PROCESSING",
      parentContainerId: data.id,
    };

    return {
      status: "PROCESSING",
      providerState: newState,
      delayMs: 15000,
    };
  }

  async checkStatus(
    credentials: ProviderExecutionCredentials,
    remoteResourceId: string | undefined,
    context?: ProviderPreparationContext,
  ): Promise<ProviderStatusCheckResult> {
    if (this.providerAlias !== "instagram") {
      return {
        status: "UNKNOWN",
        failureCategory: "UNKNOWN_RESULT",
        message: "Status checks not supported for this provider",
      };
    }
    if (!remoteResourceId && context?.providerState) {
      if (!context?.providerState) {
        return {
          status: "FAILED",
          failureCategory: "PERMANENT",
          failureCode: "MISSING_STATE",
          message: "Missing providerState for carousel checkStatus",
        };
      }
      const parsed = InstagramCarouselProviderStateSchema.safeParse(
        context.providerState,
      );
      if (!parsed.success || parsed.data.kind !== "INSTAGRAM_CAROUSEL") {
        return {
          status: "FAILED",
          failureCategory: "PERMANENT",
          failureCode: "INVALID_STATE",
          message: "Invalid providerState for carousel",
        };
      }

      const state = parsed.data;
      if (state.step === "CHILD_CREATION") {
        return { status: "PROCESSING" };
      }

      if (state.step === "PARENT_PROCESSING") {
        if (!state.parentContainerId) {
          return {
            status: "FAILED",
            failureCategory: "PERMANENT",
            failureCode: "MISSING_PARENT_ID",
            message: "Missing parentContainerId in PARENT_PROCESSING step",
          };
        }

        try {
          const params = new URLSearchParams();
          params.append("access_token", credentials.accessToken);
          params.append("fields", "status_code");
          const url = `${this.baseUrl}/${this.version}/${state.parentContainerId}?${params.toString()}`;
          const res = await this.fetchWithTimeout(url, {
            method: "GET",
            redirect: "error",
          });
          const data = await res.json();

          if (!res.ok) {
            const errCode = data?.error?.code;
            if (errCode === 100) {
              return {
                status: "FAILED",
                failureCategory: "PERMANENT",
                failureCode: "NOT_FOUND",
                message: `Parent container ${state.parentContainerId} not found`,
              };
            }
            return {
              status: "UNKNOWN",
              failureCategory: "UNKNOWN_RESULT",
              failureCode: "GRAPH_ERROR",
              message: data?.error?.message || "Error checking parent status",
            };
          }

          const statusCode = data.status_code;
          if (statusCode === "ERROR") {
            return {
              status: "FAILED",
              failureCategory: "PERMANENT",
              failureCode: "PROCESSING_FAILED",
              message: `Parent ${state.parentContainerId} failed`,
            };
          }
          if (statusCode === "EXPIRED") {
            return {
              status: "FAILED",
              failureCategory: "PERMANENT",
              failureCode: "EXPIRED",
              message: `Parent ${state.parentContainerId} expired`,
            };
          }
          if (statusCode === "IN_PROGRESS") {
            return { status: "PROCESSING" };
          }
          if (statusCode === "FINISHED") {
            return { status: "READY" };
          }

          return {
            status: "UNKNOWN",
            failureCategory: "UNKNOWN_RESULT",
            failureCode: "UNRECOGNIZED_STATUS",
            message: "Unrecognized status: " + statusCode,
          };
        } catch (err: any) {
          if (err.name === "ProviderApiError") throw err;
          throw new ProviderApiError(
            "Network error during parent status check: " +
              this.sanitizeErrorMessage(err.message, credentials.accessToken),
            500,
          );
        }
      }

      let allFinished = true;
      for (const child of state.completedChildren) {
        try {
          const params = new URLSearchParams();
          params.append("access_token", credentials.accessToken);
          params.append("fields", "status_code");
          const url = `${this.baseUrl}/${this.version}/${child.containerId}?${params.toString()}`;
          const res = await this.fetchWithTimeout(url, {
            method: "GET",
            redirect: "error",
          });
          const data = await res.json();

          if (!res.ok) {
            const errCode = data?.error?.code;
            if (errCode === 100) {
              return {
                status: "FAILED",
                failureCategory: "PERMANENT",
                failureCode: "NOT_FOUND",
                message: `Container ${child.containerId} not found`,
              };
            }
            return {
              status: "UNKNOWN",
              failureCategory: "UNKNOWN_RESULT",
              failureCode: "GRAPH_ERROR",
              message: data?.error?.message || "Error checking status",
            };
          }

          const statusCode = data.status_code;
          if (statusCode === "ERROR")
            return {
              status: "FAILED",
              failureCategory: "PERMANENT",
              failureCode: "PROCESSING_FAILED",
              message: `Child ${child.containerId} failed`,
            };
          if (statusCode === "EXPIRED")
            return {
              status: "FAILED",
              failureCategory: "PERMANENT",
              failureCode: "EXPIRED",
              message: `Child ${child.containerId} expired`,
            };
          if (statusCode === "IN_PROGRESS") {
            allFinished = false;
          } else if (statusCode !== "FINISHED") {
            return {
              status: "UNKNOWN",
              failureCategory: "UNKNOWN_RESULT",
              failureCode: "UNRECOGNIZED_STATUS",
              message: "Unrecognized status: " + statusCode,
            };
          }
        } catch (err: any) {
          if (err.name === "ProviderApiError") throw err;
          throw new ProviderApiError(
            "Network error during status check: " +
              this.sanitizeErrorMessage(err.message, credentials.accessToken),
            500,
          );
        }
      }

      if (allFinished) {
        return { status: "PREPARATION_READY" };
      }
      return { status: "PROCESSING" };
    }

    try {
      const params = new URLSearchParams();
      params.append("access_token", credentials.accessToken);
      params.append("fields", "status_code");
      const url = `${this.baseUrl}/${this.version}/${remoteResourceId}?${params.toString()}`;

      const res = await this.fetchWithTimeout(url, {
        method: "GET",
        redirect: "error",
      });
      const data = await res.json();
      if (!res.ok) {
        const errCode = data?.error?.code;
        if (errCode === 100) {
          return {
            status: "FAILED",
            failureCategory: "PERMANENT",
            failureCode: "NOT_FOUND",
            message: "Container not found",
          };
        }
        return {
          status: "UNKNOWN",
          failureCategory: "UNKNOWN_RESULT",
          failureCode: "GRAPH_ERROR",
          message: data?.error?.message || "Error checking status",
        };
      }

      const statusCode = data.status_code;
      if (statusCode === "IN_PROGRESS") return { status: "PROCESSING" };
      if (statusCode === "FINISHED") return { status: "READY" };
      if (statusCode === "ERROR")
        return {
          status: "FAILED",
          failureCategory: "PERMANENT",
          failureCode: "PROCESSING_FAILED",
        };
      if (statusCode === "EXPIRED")
        return {
          status: "FAILED",
          failureCategory: "PERMANENT",
          failureCode: "EXPIRED",
        };
      if (statusCode === "PUBLISHED") return { status: "PUBLISHED" };

      return {
        status: "UNKNOWN",
        failureCategory: "UNKNOWN_RESULT",
        failureCode: "UNRECOGNIZED_STATUS",
        message: "Unrecognized status: " + statusCode,
      };
    } catch (err: any) {
      if (err.name === "ProviderApiError") throw err;
      throw new ProviderApiError(
        "Network error during status check: " +
          this.sanitizeErrorMessage(err.message, credentials.accessToken),
        500,
      );
    }
  }

  async finalizePublish(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    remoteResourceId: string | undefined,
    context?: ProviderPreparationContext,
  ): Promise<ProviderPublishResult> {
    if (!context?.beforeFinalMutation) {
      throw new ProviderCoordinationError(
        "Instagram finalization strictly requires beforeFinalMutation coordination hook.",
      );
    }

    const isCarousel = input.media && input.media.length > 1;

    let creationId = remoteResourceId;

    if (isCarousel) {
      if (!context?.providerState) {
        return {
          success: false,
          failureCategory: "PERMANENT",
          failureCode: "MISSING_PARENT_ID",
          message: "Carousel publishing requires InstagramCarouselProviderState",
        };
      }
      const parsed = InstagramCarouselProviderStateSchema.safeParse(context.providerState);
      if (!parsed.success || parsed.data.kind !== "INSTAGRAM_CAROUSEL") {
        return {
          success: false,
          failureCategory: "PERMANENT",
          failureCode: "MISSING_PARENT_ID",
          message: "Carousel publishing requires INSTAGRAM_CAROUSEL state",
        };
      }
      if (parsed.data.step !== "PARENT_PROCESSING") {
        return {
          success: false,
          failureCategory: "PERMANENT",
          failureCode: "INVALID_STATE",
          message: "Cannot finalize carousel not in PARENT_PROCESSING step",
        };
      }
      if (!parsed.data.parentContainerId) {
        return {
          success: false,
          failureCategory: "PERMANENT",
          failureCode: "MISSING_PARENT_ID",
          message: "Missing parentContainerId in PARENT_PROCESSING step",
        };
      }
      creationId = parsed.data.parentContainerId;
    } else {
      if (context?.providerState) {
        const parsed = InstagramCarouselProviderStateSchema.safeParse(context.providerState);
        if (parsed.success && parsed.data.kind === "INSTAGRAM_CAROUSEL") {
          if (parsed.data.step !== "PARENT_PROCESSING") {
            return {
              success: false,
              failureCategory: "PERMANENT",
              failureCode: "INVALID_STATE",
              message: "Cannot finalize carousel not in PARENT_PROCESSING step",
            };
          }
          if (!parsed.data.parentContainerId) {
            return {
              success: false,
              failureCategory: "PERMANENT",
              failureCode: "MISSING_PARENT_ID",
              message: "Missing parentContainerId in PARENT_PROCESSING step",
            };
          }
          creationId = parsed.data.parentContainerId;
        }
      }
    }

    if (!creationId) {
      return {
        success: false,
        failureCategory: "PERMANENT",
        failureCode: "MISSING_REMOTE_ID",
        message: "Missing remoteResourceId or parentContainerId for finalization",
      };
    }

    try {
      const igId = encodeURIComponent(input.externalAccountId);
      if (!igId) {
        return {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "NO_IG_ID",
          message: "No Instagram ID provided",
        };
      }

      const publishParams = new URLSearchParams();
      publishParams.append("access_token", credentials.accessToken);
      publishParams.append("creation_id", creationId);
      const publishUrl = `${this.baseUrl}/${this.version}/${igId}/media_publish?${publishParams.toString()}`;

      if (context?.beforeFinalMutation) {
        await context.beforeFinalMutation();
      }

      const res = await this.fetchWithTimeout(publishUrl, {
        method: "POST",
        redirect: "error",
      });
      const data = await res.json();
      if (!res.ok || !data.id) {
        return this.handleGraphError(res.status, data, credentials.accessToken);
      }

      return {
        success: true,
        externalPostId: data.id,
        processingState: "PUBLISHED",
      };
    } catch (err: any) {
      if (err.name === "ProviderCoordinationError") throw err;
      if (err.message === "redirect") {
        return {
          success: false,
          failureCategory: "VALIDATION",
          failureCode: "UNEXPECTED_REDIRECT",
          message: "Meta returned unexpected redirect",
        };
      }
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "NETWORK_ERROR",
        message: this.sanitizeErrorMessage(
          err.message,
          credentials.accessToken,
        ),
      };
    }
  }

  private handleGraphError(
    status: number,
    data: any,
    token: string,
  ): ProviderPublishFailure {
    const errorMsg = data?.error?.message || "Unknown Graph API Error";
    const safeErrorMsg = this.sanitizeErrorMessage(errorMsg, token);
    const errorCode = data?.error?.code;

    if (errorCode === 190) {
      return {
        success: false,
        failureCategory: "AUTH_REQUIRED",
        failureCode: "OAUTH_EXCEPTION",
        message: "Invalid or expired token: " + safeErrorMsg,
      };
    }

    if (errorCode === 200) {
      return {
        success: false,
        failureCategory: "AUTH_REQUIRED",
        failureCode: "MISSING_PERMISSION",
        message: "Missing permission to publish: " + safeErrorMsg,
      };
    }

    if (
      errorCode === 4 ||
      errorCode === 17 ||
      errorCode === 32 ||
      errorCode === 613
    ) {
      return {
        success: false,
        failureCategory: "RATE_LIMITED",
        failureCode: "RATE_LIMIT_EXCEEDED",
        message: "Rate limit exceeded: " + safeErrorMsg,
        retryAfterSeconds: data?.error?.error_data?.retry_after,
      };
    }

    if (status >= 500) {
      return {
        success: false,
        failureCategory: "TRANSIENT",
        failureCode: "GRAPH_SERVER_ERROR",
        message: "Facebook server error: " + safeErrorMsg,
      };
    }

    return {
      success: false,
      failureCategory: "VALIDATION",
      failureCode: "GRAPH_ERROR",
      message: safeErrorMsg,
    };
  }
}
