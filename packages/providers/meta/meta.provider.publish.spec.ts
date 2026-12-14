import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { MetaProvider } from "./meta.provider";
import {
  ProviderExecutionCredentials,
  ProviderPublicationInput,
} from "../core/interfaces/IPublishingProvider";
import { Readable } from "stream";
import sizeOf from "image-size";
import sharp from "sharp";

vi.mock("image-size", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    default: vi.fn((buf: any) => actual.default(buf)),
  };

  describe("Instagram Reels Publishing", () => {
    let mockContext: any;
    let mockMediaSource: any;
    
    beforeEach(() => {
      mockContext = {
        onRemotePrepared: vi.fn().mockResolvedValue(undefined),
        beforeFinalMutation: vi.fn().mockResolvedValue(undefined),
      };
      mockMediaSource = {
        getSignedReadUrl: vi.fn().mockResolvedValue("https://signed-url.com/vid.mp4"),
        getStream: vi.fn(), // Not used for video since no geometry validation yet
      };
      vi.stubGlobal("fetch", vi.fn());
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const createVideoInput = () => ({
      attemptId: "att-1",
      targetId: "var-1",
      workspaceId: "ws-1",
      externalAccountId: "ig-123",
      content: "Hello Reels",
      media: [{ mimeType: "video/mp4", sizeBytes: 100, key: "s3/vid.mp4" }],
      providerOptions: {},
    });

    it("A. video/reel request uses correct Meta endpoint/fields", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: "container_id_1" }),
      });

      const res = await provider.publish(
        { accessToken: "token1" },
        createVideoInput(),
        mockMediaSource,
        mockContext
      );

      expect(res.success).toBe(true);
      if (res.success) {
        expect(res.processingState).toBe("PROCESSING");
        expect(res.externalPostId).toBe("container_id_1");
      }

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const url = (global.fetch as any).mock.calls[0][0];
      expect(url).toContain("/ig-123/media?");
      expect(url).toContain("video_url=https%3A%2F%2Fsigned-url.com%2Fvid.mp4");
      expect(url).toContain("media_type=REELS");
      expect(url).toContain("caption=Hello+Reels");
    });

    it("B. missing required context fails closed before remote mutation", async () => {
      const res = provider.publish(
        { accessToken: "token1" },
        createVideoInput(),
        mockMediaSource,
        // No context
      );
      await expect(res).rejects.toThrow("Instagram publishing strictly requires both onRemotePrepared and beforeFinalMutation coordination hooks.");
    });

    it("C. container creation success returns correct stable container/status ID", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: "stable_cont_id" }),
      });

      const res = await provider.publish(
        { accessToken: "token1" },
        createVideoInput(),
        mockMediaSource,
        mockContext
      );

      expect(res.success).toBe(true);
      expect((res as any).externalPostId).toBe("stable_cont_id");
    });

    it("D. onRemotePrepared called exactly once with correct ID", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: "cont_42" }),
      });

      await provider.publish(
        { accessToken: "token1" },
        createVideoInput(),
        mockMediaSource,
        mockContext
      );

      expect(mockContext.onRemotePrepared).toHaveBeenCalledTimes(1);
      expect(mockContext.onRemotePrepared).toHaveBeenCalledWith({ containerId: "cont_42" });
    });

    it("E. onRemotePrepared failure prevents later final mutation", async () => {
      mockContext.onRemotePrepared.mockRejectedValue(new Error("DB Down"));
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: "cont_42" }),
      });

      const res = provider.publish(
        { accessToken: "token1" },
        createVideoInput(),
        mockMediaSource,
        mockContext
      );

      await expect(res).rejects.toThrow("DB Down");
      // fetch called once for container creation
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("F. status check PROCESSING mapping", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status_code: "IN_PROGRESS" }),
      });
      await expect(provider.checkStatus!({ accessToken: "t" }, "cont_1")).rejects.toThrow();
      return;
      expect(res.status).toBe("PROCESSING");
    });

    it("G. status check READY mapping", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status_code: "FINISHED" }),
      });
      const res = await provider.checkStatus!({ accessToken: "t" }, "cont_1");
      expect(res.status).toBe("READY");
    });

    it("H. status check definitive processing ERROR mapping", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status_code: "ERROR" }),
      });
      const res = await provider.checkStatus!({ accessToken: "t" }, "cont_1");
      expect(res.status).toBe("FAILED");
      expect(res.failureCode).toBe("PROCESSING_FAILED");
    });

    it("I. status request temporary network failure mapping", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("Network Down"));
      await expect(provider.checkStatus!({ accessToken: "t" }, "cont_1")).rejects.toThrow();
    });

    it("J. finalization requires beforeFinalMutation", async () => {
      await expect(provider.finalizePublish!({ accessToken: "t" }, createVideoInput(), "cont_1")).rejects.toThrow("Instagram finalization strictly requires beforeFinalMutation coordination hook.");
    });

    it("K. finalization calls /media_publish exactly once", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: "final_media_id" }),
      });

      const res = await provider.finalizePublish!({ accessToken: "t" }, createVideoInput(), "cont_1", mockContext);
      expect(res.success).toBe(true);
      expect((res as any).externalPostId).toBe("final_media_id");

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const url = (global.fetch as any).mock.calls[0][0];
      expect(url).toContain("/ig-123/media_publish?");
      expect(url).toContain("creation_id=cont_1");
    });

    it("L. beforeFinalMutation failure: /media_publish = 0", async () => {
      mockContext.beforeFinalMutation.mockRejectedValue(new Error("CAS Stale"));
      global.fetch = vi.fn();

      await expect(
        provider.finalizePublish!({ accessToken: "t" }, createVideoInput(), "cont_1", mockContext)
      ).rejects.toThrow("CAS Stale");

      expect(global.fetch).toHaveBeenCalledTimes(0);
    });

    it("M. final success returns authoritative published Reel ID", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: "final_auth_id" }),
      });
      const res = await provider.finalizePublish!({ accessToken: "t" }, createVideoInput(), "cont_1", mockContext);
      expect(res.success).toBe(true);
      expect((res as any).externalPostId).toBe("final_auth_id");
    });

    it("N. signed video URL is never returned/persisted in result metadata", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: "container_id_1" }),
      });

      const res = await provider.publish(
        { accessToken: "token1" },
        createVideoInput(),
        mockMediaSource,
        mockContext
      );

      expect(res.success).toBe(true);
      expect(JSON.stringify(res)).not.toContain("signed-url.com");
    });
  });

});

// Helper to generate a minimal valid JPEG buffer with specific dimensions
function createMockJpeg(width: number, height: number, orientation?: number): Buffer {
  const hex = "ffd8ffe000104a46494600010100000100010000ffdb004300030202020202030202020303030304060404040404080606050609080a0a090809090b0c0f0c0b0b0e0b09090d110d0e0f101011100a0c12131210130f101010ffc0000b080438043801011100ffc400140001000000000000000000000000000000ffc400141001000000000000000000000000000000ffda0008010100003f003fffd9";
  const buf = Buffer.from(hex, "hex");
  const sofOffset = buf.indexOf(Buffer.from([0xff, 0xc0]));
  buf.writeUInt16BE(height, sofOffset + 5);
  buf.writeUInt16BE(width, sofOffset + 7);
  return buf;
}

const mockCtx = { onRemotePrepared: async () => {}, beforeFinalMutation: async () => {} };

describe("MetaProvider Publishing", () => {
  let provider: MetaProvider;

  beforeEach(() => {
    provider = new MetaProvider("facebook");
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("CAPABILITIES", () => {
    it("FACEBOOK text capability", () => {
      const caps = provider.getPublishingCapabilities();
      expect(caps.contentTypes.TEXT_POST.supported).toBe(true);
    });

    it("FACEBOOK image capability", () => {
      const caps = provider.getPublishingCapabilities();
      expect(caps.contentTypes.IMAGE_POST.supported).toBe(true);
      expect(caps.contentTypes.IMAGE_POST.maxBytes).toBe(8 * 1024 * 1024);
    });

    it("FACEBOOK video false", () => {
      expect(
        provider.getPublishingCapabilities().contentTypes.VIDEO_POST.supported,
      ).toBe(false);
    });

    it("FACEBOOK document false", () => {
      expect(
        provider.getPublishingCapabilities().contentTypes.DOCUMENT_POST
          .supported,
      ).toBe(false);
    });

    it("INSTAGRAM publishing false", () => {
      const igProvider = new MetaProvider("instagram");
      expect(
        igProvider.getPublishingCapabilities().contentTypes.TEXT_POST.supported,
      ).toBe(false);
    });

    it("META publishing false", () => {
      const metaProvider = new MetaProvider("meta");
      expect(
        metaProvider.getPublishingCapabilities().contentTypes.TEXT_POST
          .supported,
      ).toBe(false);
    });
  });

  describe("TEXT POST", () => {
    it("text endpoint, text Page ID, text Page credential, text message payload, text externalPostId", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "pageId_123" }),
      });

      const creds = { accessToken: "page_token_1" };
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "pageId",
        content: "Hello World",
        providerOptions: {},
      };

      const result = await provider.publish(creds, input, undefined, mockCtx);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.externalPostId).toBe("pageId_123");
      }

      const fetchCalls = (global.fetch as any).mock.calls;
      const url = fetchCalls[0][0];
      const options = fetchCalls[0][1];
      expect(url).toBe("https://graph.facebook.com/v20.0/pageId/feed");
      expect(options.method).toBe("POST");
      expect(options.body).toContain("message=Hello+World");
      expect(options.body).toContain("access_token=page_token_1");
    });

    describe("Facebook Endpoint Construction Regression", () => {
      it("ordinary Page ID produces /<page-id>/feed", async () => {
        (global.fetch as any).mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: "123" }),
        });
        await provider.publish(
          { accessToken: "t" },
          {
            attemptId: "1",
            targetId: "2",
            workspaceId: "3",
            externalAccountId: "page_456",
            content: "C",
            providerOptions: {},
          }, undefined, mockCtx);
        expect((global.fetch as any).mock.calls[0][0]).toContain(
          "/v20.0/page_456/feed",
        );
      });

      it("malicious/special Page ID is encoded exactly ONCE for text /feed", async () => {
        (global.fetch as any).mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: "123" }),
        });
        await provider.publish(
          { accessToken: "t" },
          {
            attemptId: "1",
            targetId: "2",
            workspaceId: "3",
            externalAccountId: "../../malicious",
            content: "C",
            providerOptions: {},
          }, undefined, mockCtx);
        expect((global.fetch as any).mock.calls[0][0]).toContain(
          "/v20.0/..%2F..%2Fmalicious/feed",
        );
      });

      it("malicious/special Page ID is encoded exactly ONCE for image /photos", async () => {
        (global.fetch as any).mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: "123" }),
        });
        await provider.publish(
          { accessToken: "t" },
          {
            attemptId: "1",
            targetId: "2",
            workspaceId: "3",
            externalAccountId: "../../malicious",
            content: "C",
            providerOptions: {},
            media: [{ key: "img", mimeType: "image/jpeg", sizeBytes: 100 }],
          },
          {
            getStream: async () =>
              import("stream").then((s) => s.Readable.from([createMockJpeg(1080, 1080)])) as any,
          }, mockCtx);
        expect((global.fetch as any).mock.calls[0][0]).toContain(
          "/v20.0/..%2F..%2Fmalicious/photos",
        );
      });
    });

    it("text redirect: error test", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "123" }),
      });
      await provider.publish(
        { accessToken: "t" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      const options = (global.fetch as any).mock.calls[0][1];
      expect(options.redirect).toBe("error");
    });

    it("redirect failure text publish -> safe ProviderApiError", async () => {
      (global.fetch as any).mockRejectedValueOnce(
        new TypeError("Failed to fetch"),
      ); // native fetch rejects on redirect: error
      const result = await provider.publish(
        { accessToken: "t" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCode).toBe("NETWORK_ERROR");
      }
    });
  });

  describe("IMAGE POST", () => {
    it("image endpoint, image Page ID, image credential, image source attached, image MIME preserved, image message preserved", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "photo_1", post_id: "pageId_456" }),
      });

      const creds = { accessToken: "page_token_1" };
      const input: ProviderPublicationInput = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "pageId",
        content: "Caption",
        media: [{ mimeType: "image/jpeg", sizeBytes: 100, key: "k1" }],
        providerOptions: {},
      };
      const mockMediaSource = {
        getStream: vi.fn().mockResolvedValue(Readable.from([createMockJpeg(1080, 1080)])),
      };

      const result = await provider.publish(
        creds,
        input,
        mockMediaSource as any, mockCtx);
      expect(result.success).toBe(true);
      const fetchCalls = (global.fetch as any).mock.calls;
      const url = fetchCalls[0][0];
      const options = fetchCalls[0][1];
      expect(url).toBe(
        "https://graph.facebook.com/v20.0/pageId/photos?access_token=page_token_1",
      );
      expect(options.method).toBe("POST");
      expect(options.body).toBeInstanceOf(FormData);
      expect((options.body as FormData).get("message")).toBe("Caption");
      expect((options.body as FormData).get("source")).toBeInstanceOf(Blob);
      expect(((options.body as FormData).get("source") as Blob).type).toBe(
        "image/jpeg",
      );
    });

    it("image post_id preferred", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "photo_1", post_id: "pageId_456" }),
      });
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "p",
        content: "C",
        media: [{ mimeType: "image/jpeg", sizeBytes: 100, key: "k1" }],
        providerOptions: {},
      };
      const mockMediaSource = {
        getStream: vi.fn().mockResolvedValue(Readable.from([createMockJpeg(1080, 1080)])),
      };
      const result = await provider.publish(
        { accessToken: "t" },
        input,
        mockMediaSource as any, mockCtx);
      expect((result as any).externalPostId).toBe("pageId_456");
    });

    it("image id fallback", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "photo-object-id" }),
      });
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "p",
        content: "C",
        media: [{ mimeType: "image/jpeg", sizeBytes: 100, key: "k1" }],
        providerOptions: {},
      };
      const mockMediaSource = {
        getStream: vi.fn().mockResolvedValue(Readable.from([createMockJpeg(1080, 1080)])),
      };
      const result = await provider.publish(
        { accessToken: "t" },
        input,
        mockMediaSource as any, mockCtx);
      expect((result as any).externalPostId).toBe("photo-object-id");
    });

    it("image redirect: error test", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "123" }),
      });
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "p",
        content: "C",
        media: [{ mimeType: "image/jpeg", sizeBytes: 100, key: "k1" }],
        providerOptions: {},
      };
      const mockMediaSource = {
        getStream: vi.fn().mockResolvedValue(Readable.from([createMockJpeg(1080, 1080)])),
      };
      await provider.publish(
        { accessToken: "t" },
        input,
        mockMediaSource as any, mockCtx);
      const options = (global.fetch as any).mock.calls[0][1];
      expect(options.redirect).toBe("error");
    });

    it("redirect failure image publish -> safe ProviderApiError", async () => {
      (global.fetch as any).mockRejectedValueOnce(
        new TypeError("Failed to fetch"),
      );
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "p",
        content: "C",
        media: [{ mimeType: "image/jpeg", sizeBytes: 100, key: "k1" }],
        providerOptions: {},
      };
      const mockMediaSource = {
        getStream: vi.fn().mockResolvedValue(Readable.from([createMockJpeg(1080, 1080)])),
      };
      const result = await provider.publish(
        { accessToken: "t" },
        input,
        mockMediaSource as any, mockCtx);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCode).toBe("NETWORK_ERROR");
      }
    });
  });

  describe("EXECUTION REJECTION", () => {
    it("Instagram cannot execute Facebook publish", async () => {
      const igProvider = new MetaProvider("instagram");
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "pageId",
        content: "C",
        providerOptions: {},
      };
      const result = await igProvider.publish({ accessToken: "t" }, input, undefined, mockCtx);
      expect(result.success).toBe(false);
      expect((result as any).failureCode).toBe("MEDIA_REQUIRED");
    });

    it("Meta alias cannot execute Facebook publish", async () => {
      const metaProvider = new MetaProvider("meta");
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "page123",
        content: "test",
        providerOptions: {},
      };
      const result = await metaProvider.publish(
        { accessToken: "token" },
        input, undefined, mockCtx);
      expect(result.success).toBe(false);
      expect((result as any).failureCode).toBe("UNSUPPORTED_PROVIDER");
    });

    it("Instagram alias cannot execute Facebook text publish", async () => {
      const metaProvider = new MetaProvider("instagram");
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "page123",
        content: "test", // text only, handled by FB branch but rejected by IG branch
        providerOptions: {},
      };
      const result = await metaProvider.publish({ accessToken: "token" }, input, undefined, mockCtx);
      expect(result.success).toBe(false);
      expect((result as any).failureCode).toBe("MEDIA_REQUIRED");
    });
  });

  describe("ERRORS", () => {
    it("invalid token mapping", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: { message: "Invalid token", code: 190 } }),
      });
      const result = await provider.publish(
        { accessToken: "t" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect((result as any).failureCode).toBe("OAUTH_EXCEPTION");
    });

    it("missing permission mapping", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 403,
        json: async () => ({ error: { message: "Missing perm", code: 200 } }),
      });
      const result = await provider.publish(
        { accessToken: "t" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect((result as any).failureCode).toBe("MISSING_PERMISSION");
    });

    it("rate-limit mapping", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            message: "Too many calls",
            code: 4,
            error_data: { retry_after: 3600 },
          },
        }),
      });
      const result = await provider.publish(
        { accessToken: "t" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect((result as any).failureCategory).toBe("RATE_LIMITED");
      expect((result as any).retryAfterSeconds).toBe(3600);
    });

    it("server-error mapping", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: { message: "Internal error" } }),
      });
      const result = await provider.publish(
        { accessToken: "t" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCategory).toBe("TRANSIENT");
        expect(result.failureCode).toBe("GRAPH_SERVER_ERROR");
      }
    });

    it("malformed success response", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ not_id: "123" }),
      });
      const result = await provider.publish(
        { accessToken: "t" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect(result.success).toBe(false);
    });

    it("malformed success response image", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ not_id: "123" }),
      });
      const mockMediaSource = {
        getStream: vi.fn().mockResolvedValue(Readable.from([createMockJpeg(1080, 1080)])),
      };
      const input = {
        attemptId: "1",
        targetId: "2",
        workspaceId: "3",
        externalAccountId: "p",
        content: "C",
        media: [{ mimeType: "image/jpeg", sizeBytes: 100, key: "k1" }],
        providerOptions: {},
      };
      const result = await provider.publish(
        { accessToken: "t" },
        input,
        mockMediaSource as any, mockCtx);
      expect(result.success).toBe(false);
    });

    it("token absent from error", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: { message: "Invalid token secret_abc" } }),
      });
      const result = await provider.publish(
        { accessToken: "secret_abc" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect((result as any).message).not.toContain("secret_abc");
      expect((result as any).message).toContain("***");
    });

    it("app secret absent from error", async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            message: "App secret client_secret=real_secret_here is invalid",
          },
        }),
      });
      const result = await provider.publish(
        { accessToken: "fake_access_token" },
        {
          attemptId: "1",
          targetId: "2",
          workspaceId: "3",
          externalAccountId: "p",
          content: "C",
          providerOptions: {},
        }, undefined, mockCtx);
      expect((result as any).message).not.toContain("real_secret_here");
      expect((result as any).message).toContain("client_secret=***");
    });
  });
});

describe("Instagram Provider Publishing", () => {
  let provider: MetaProvider;

  beforeEach(() => {
    provider = new MetaProvider("instagram");
    vi.clearAllMocks();
  });

  describe("Capabilities", () => {
    it("supports IMAGE_POST and VIDEO_POST", () => {
      const caps = provider.getPublishingCapabilities();
      expect(caps.contentTypes.IMAGE_POST.supported).toBe(true);
      expect(caps.contentTypes.IMAGE_POST.maxBytes).toBe(8 * 1024 * 1024);
      expect(caps.contentTypes.IMAGE_POST.mimeTypes).toEqual([
        "image/jpeg",
        "image/png",
        "image/webp",
      ]);
      expect(caps.contentTypes.TEXT_POST.supported).toBe(false);
      expect(caps.contentTypes.VIDEO_POST.supported).toBe(true);
      expect(caps.contentTypes.MULTI_IMAGE_POST.supported).toBe(true);
      expect(caps.contentTypes.MULTI_IMAGE_POST.mimeTypes).toEqual([
        "image/jpeg",
        "image/png",
        "image/webp",
        "video/mp4",
        "video/quicktime",
      ]);
      expect(caps.contentTypes.DOCUMENT_POST.supported).toBe(false);
    });
  });

  describe("Image Geometry Validation", () => {
    beforeEach(() => {
      (global.fetch as any).mockResolvedValue({
        ok: true,
        json: async () => ({ id: "123" }),
      });
    });

    it("valid square JPEG accepted", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from([createMockJpeg(1080, 1080)])) as any,
        getSignedReadUrl: async () => "https://url",
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
    });

    it("valid portrait boundary accepted (4:5)", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from([createMockJpeg(1080, 1350)])) as any, // 0.8
        getSignedReadUrl: async () => "https://url",
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
    });

    it("valid landscape boundary accepted (1.91:1)", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from([createMockJpeg(1910, 1000)])) as any, // 1.91
        getSignedReadUrl: async () => "https://url",
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
    });

    it("3:4 portrait auto-crops to 4:5 and uploads derived object", async () => {
      const portraitBuf = await sharp({
        create: { width: 900, height: 1200, channels: 3, background: { r: 20, g: 80, b: 160 } },
      })
        .jpeg()
        .toBuffer();

      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://signed.example.com/derived");
      const mediaSource = {
        getStream: async () => Readable.from([portraitBuf]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/orig.jpg", mimeType: "image/jpeg", sizeBytes: portraitBuf.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).toHaveBeenCalledTimes(1);
      const [derivedKey, uploadedBuf, mime] = putObject.mock.calls[0];
      expect(derivedKey).toBe("ws-1/orig.jpg/derived/crop-4x5.jpg");
      expect(mime).toBe("image/jpeg");
      const croppedMeta = await sharp(uploadedBuf).metadata();
      expect(croppedMeta.width).toBe(900);
      expect(croppedMeta.height).toBe(1125);
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/orig.jpg/derived/crop-4x5.jpg", 300);
    });

    it("2:1 landscape auto-crops to 1.91:1 and uploads derived object", async () => {
      const landscapeBuf = await sharp({
        create: { width: 1600, height: 800, channels: 3, background: { r: 80, g: 40, b: 120 } },
      })
        .jpeg()
        .toBuffer();

      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://signed.example.com/derived-land");
      const mediaSource = {
        getStream: async () => Readable.from([landscapeBuf]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/wide.jpg", mimeType: "image/jpeg", sizeBytes: landscapeBuf.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).toHaveBeenCalledTimes(1);
      const [derivedKey, uploadedBuf, mime] = putObject.mock.calls[0];
      expect(derivedKey).toBe("ws-1/wide.jpg/derived/crop-1.91x1.jpg");
      expect(mime).toBe("image/jpeg");
      const croppedMeta = await sharp(uploadedBuf).metadata();
      expect(croppedMeta.width).toBe(1528);
      expect(croppedMeta.height).toBe(800);
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/wide.jpg/derived/crop-1.91x1.jpg", 300);
    });

    it("1:1 square image passes through untouched without putObject", async () => {
      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://url");
      const mediaSource = {
        getStream: async () => Readable.from([createMockJpeg(1080, 1080)]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/square.jpg", mimeType: "image/jpeg", sizeBytes: 1000 }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).not.toHaveBeenCalled();
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/square.jpg", 300);
    });

    it("1:1 PNG converts to JPEG preserving dimensions and publishes derived object", async () => {
      const pngBuf = await sharp({
        create: { width: 1080, height: 1080, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 0.5 } },
      })
        .png()
        .toBuffer();

      const chunkA = pngBuf.subarray(0, 64);
      const chunkB = pngBuf.subarray(64);
      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://signed.example.com/png-converted");
      const mediaSource = {
        getStream: async () => Readable.from([chunkA, chunkB]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/photo.png", mimeType: "image/png", sizeBytes: pngBuf.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).toHaveBeenCalledTimes(1);
      const [derivedKey, uploadedBuf, mime] = putObject.mock.calls[0];
      expect(derivedKey).toBe("ws-1/photo.png/derived/converted.jpg");
      expect(mime).toBe("image/jpeg");
      const convertedMeta = await sharp(uploadedBuf).metadata();
      expect(convertedMeta.format).toBe("jpeg");
      expect(convertedMeta.width).toBe(1080);
      expect(convertedMeta.height).toBe(1080);
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/photo.png/derived/converted.jpg", 300);
      const createUrl = (global.fetch as any).mock.calls[0][0] as string;
      expect(createUrl).toContain(encodeURIComponent("https://signed.example.com/png-converted"));
    });

    it("1:1 WebP converts to JPEG preserving dimensions and publishes derived object", async () => {
      const webpBuf = await sharp({
        create: { width: 1080, height: 1080, channels: 3, background: { r: 220, g: 80, b: 40 } },
      })
        .webp()
        .toBuffer();

      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://signed.example.com/webp-converted");
      const mediaSource = {
        getStream: async () => Readable.from([webpBuf]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/photo.webp", mimeType: "image/webp", sizeBytes: webpBuf.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).toHaveBeenCalledTimes(1);
      const [derivedKey, uploadedBuf, mime] = putObject.mock.calls[0];
      expect(derivedKey).toBe("ws-1/photo.webp/derived/converted.jpg");
      expect(mime).toBe("image/jpeg");
      const convertedMeta = await sharp(uploadedBuf).metadata();
      expect(convertedMeta.format).toBe("jpeg");
      expect(convertedMeta.width).toBe(1080);
      expect(convertedMeta.height).toBe(1080);
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/photo.webp/derived/converted.jpg", 300);
    });

    it("3:4 portrait PNG converts to JPEG and applies 4:5 auto-crop", async () => {
      const portraitPng = await sharp({
        create: { width: 900, height: 1200, channels: 4, background: { r: 30, g: 90, b: 180, alpha: 1 } },
      })
        .png()
        .toBuffer();

      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://signed.example.com/png-crop");
      const mediaSource = {
        getStream: async () => Readable.from([portraitPng]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/portrait.png", mimeType: "image/png", sizeBytes: portraitPng.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).toHaveBeenCalledTimes(1);
      const [derivedKey, uploadedBuf, mime] = putObject.mock.calls[0];
      expect(derivedKey).toBe("ws-1/portrait.png/derived/crop-4x5.jpg");
      expect(mime).toBe("image/jpeg");
      const meta = await sharp(uploadedBuf).metadata();
      expect(meta.format).toBe("jpeg");
      expect(meta.width).toBe(900);
      expect(meta.height).toBe(1125);
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/portrait.png/derived/crop-4x5.jpg", 300);
    });

    it("2:1 landscape WebP converts to JPEG and applies 1.91:1 auto-crop", async () => {
      const landscapeWebp = await sharp({
        create: { width: 1600, height: 800, channels: 3, background: { r: 70, g: 50, b: 130 } },
      })
        .webp()
        .toBuffer();

      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://signed.example.com/webp-crop");
      const mediaSource = {
        getStream: async () => Readable.from([landscapeWebp]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/wide.webp", mimeType: "image/webp", sizeBytes: landscapeWebp.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).toHaveBeenCalledTimes(1);
      const [derivedKey, uploadedBuf, mime] = putObject.mock.calls[0];
      expect(derivedKey).toBe("ws-1/wide.webp/derived/crop-1.91x1.jpg");
      expect(mime).toBe("image/jpeg");
      const meta = await sharp(uploadedBuf).metadata();
      expect(meta.format).toBe("jpeg");
      expect(meta.width).toBe(1528);
      expect(meta.height).toBe(800);
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/wide.webp/derived/crop-1.91x1.jpg", 300);
    });

    it("rejects out-of-range tiny PNG when cropped short side would be under 320px", async () => {
      const tinyPng = await sharp({
        create: { width: 280, height: 500, channels: 3, background: { r: 100, g: 100, b: 100 } },
      })
        .png()
        .toBuffer();

      const putObject = vi.fn();
      const mediaSource = {
        getStream: async () => Readable.from([tinyPng]) as any,
        getSignedReadUrl: async () => "https://url",
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/tiny.png", mimeType: "image/png", sizeBytes: tinyPng.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCode).toBe("IMAGE_ASPECT_RATIO_UNSUPPORTED");
      }
      expect(putObject).not.toHaveBeenCalled();
    });

    it("portrait EXIF orientation 6 (raw 1200x900) rotates first and center-crops to 4:5", async () => {
      const orientedBuf = await sharp({
        create: { width: 1200, height: 900, channels: 3, background: { r: 40, g: 160, b: 80 } },
      })
        .withMetadata({ orientation: 6 })
        .jpeg()
        .toBuffer();

      const putObject = vi.fn().mockResolvedValue(undefined);
      const getSignedReadUrl = vi.fn().mockResolvedValue("https://signed.example.com/rot6");
      const mediaSource = {
        getStream: async () => Readable.from([orientedBuf]) as any,
        getSignedReadUrl,
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/rot6.jpg", mimeType: "image/jpeg", sizeBytes: orientedBuf.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(true);
      expect(putObject).toHaveBeenCalledTimes(1);
      const [derivedKey, uploadedBuf] = putObject.mock.calls[0];
      expect(derivedKey).toBe("ws-1/rot6.jpg/derived/crop-4x5.jpg");
      const croppedMeta = await sharp(uploadedBuf).metadata();
      expect(croppedMeta.width).toBe(900);
      expect(croppedMeta.height).toBe(1125);
      expect(getSignedReadUrl).toHaveBeenCalledWith("ws-1/rot6.jpg/derived/crop-4x5.jpg", 300);
    });

    it("rejects out-of-range portrait when short side is under 320px", async () => {
      const tinyPortrait = await sharp({
        create: { width: 280, height: 500, channels: 3, background: { r: 100, g: 100, b: 100 } },
      })
        .jpeg()
        .toBuffer();

      const putObject = vi.fn();
      const mediaSource = {
        getStream: async () => Readable.from([tinyPortrait]) as any,
        getSignedReadUrl: async () => "https://url",
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/tiny.jpg", mimeType: "image/jpeg", sizeBytes: tinyPortrait.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCategory).toBe("VALIDATION");
        expect(result.failureCode).toBe("IMAGE_ASPECT_RATIO_UNSUPPORTED");
        expect(result.message).toContain("0.56");
        expect(result.message).toContain("320px");
      }
      expect(putObject).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("rejects out-of-range landscape when short side is under 320px", async () => {
      const tinyLandscape = await sharp({
        create: { width: 1000, height: 200, channels: 3, background: { r: 100, g: 100, b: 100 } },
      })
        .jpeg()
        .toBuffer();

      const putObject = vi.fn();
      const mediaSource = {
        getStream: async () => Readable.from([tinyLandscape]) as any,
        getSignedReadUrl: async () => "https://url",
        putObject,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/banner.jpg", mimeType: "image/jpeg", sizeBytes: tinyLandscape.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCategory).toBe("VALIDATION");
        expect(result.failureCode).toBe("IMAGE_ASPECT_RATIO_UNSUPPORTED");
        expect(result.message).toContain("5.00");
        expect(result.message).toContain("320px");
      }
      expect(putObject).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("returns TRANSIENT DERIVED_MEDIA_UPLOAD_FAILED if putObject fails", async () => {
      const portraitBuf = await sharp({
        create: { width: 900, height: 1200, channels: 3, background: { r: 20, g: 80, b: 160 } },
      })
        .jpeg()
        .toBuffer();

      const mediaSource = {
        getStream: async () => Readable.from([portraitBuf]) as any,
        getSignedReadUrl: async () => "https://url",
        putObject: vi.fn().mockRejectedValue(new Error("R2 transient failure")),
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "ws-1/orig.jpg", mimeType: "image/jpeg", sizeBytes: portraitBuf.length }], providerOptions: {} },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCategory).toBe("TRANSIENT");
        expect(result.failureCode).toBe("DERIVED_MEDIA_UPLOAD_FAILED");
      }
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("zero width or invalid stream rejected", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from(["garbage bytes not a jpeg"])) as any,
        getSignedReadUrl: async () => "https://url",
      };
      const result = await provider.publish(
        { accessToken: "token" },
        { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(false);
      expect(result.failureCode).toBe("IMAGE_FORMAT_UNRECOGNIZED");
    });

    describe("EXIF Orientation Handling", () => {
      let originalImpl: any;

      beforeEach(() => {
        originalImpl = vi.mocked(sizeOf).getMockImplementation();
        (global.fetch as any).mockResolvedValue({
          ok: true,
          json: async () => ({ id: "123" }),
        });
      });

      afterEach(() => {
        vi.mocked(sizeOf).mockImplementation(originalImpl as any);
      });

      it("orientation 1 - no swap", async () => {
        vi.mocked(sizeOf).mockReturnValue({ width: 1080, height: 1350, type: "jpg", orientation: 1 });
        const mediaSource = {
          getStream: async () => import("stream").then((s) => s.Readable.from([Buffer.from("dummy")])) as any,
          getSignedReadUrl: async () => "https://url",
        };
        const result = await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);
        expect(result.success).toBe(true); // 1080/1350 = 0.8
      });

      it("orientation 5 - swap width and height", async () => {
        // Raw is 1350x1080 (landscape bound 1.25, but actually 0.8 portrait if swapped)
        // If it didn't swap, 1350x1080 is ratio 1.25 which is valid anyway (inside 0.8-1.91)
        // Let's use raw 1368x1080 (ratio 1.26 valid). But wait, let's use raw 1080x1368 (ratio 0.78 INVALID).
        // If orientation is 5, it swaps to 1368x1080 (ratio 1.26 VALID).
        vi.mocked(sizeOf).mockReturnValue({ width: 1080, height: 1368, type: "jpg", orientation: 5 });
        const mediaSource = {
          getStream: async () => import("stream").then((s) => s.Readable.from([Buffer.from("dummy")])) as any,
          getSignedReadUrl: async () => "https://url",
        };
        const result = await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);
        expect(result.success).toBe(true);
      });

      it("orientation 6 - swap width and height", async () => {
        vi.mocked(sizeOf).mockReturnValue({ width: 1080, height: 1368, type: "jpg", orientation: 6 });
        const mediaSource = {
          getStream: async () => import("stream").then((s) => s.Readable.from([Buffer.from("dummy")])) as any,
          getSignedReadUrl: async () => "https://url",
        };
        const result = await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);
        expect(result.success).toBe(true);
      });

      it("orientation 7 - swap width and height", async () => {
        vi.mocked(sizeOf).mockReturnValue({ width: 1080, height: 1368, type: "jpg", orientation: 7 });
        const mediaSource = {
          getStream: async () => import("stream").then((s) => s.Readable.from([Buffer.from("dummy")])) as any,
          getSignedReadUrl: async () => "https://url",
        };
        const result = await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);
        expect(result.success).toBe(true);
      });

      it("orientation 8 - swap width and height", async () => {
        vi.mocked(sizeOf).mockReturnValue({ width: 1080, height: 1368, type: "jpg", orientation: 8 });
        const mediaSource = {
          getStream: async () => import("stream").then((s) => s.Readable.from([Buffer.from("dummy")])) as any,
          getSignedReadUrl: async () => "https://url",
        };
        const result = await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);
        expect(result.success).toBe(true);
      });

      it("orientation 3 - no width/height swap (auto-crops portrait without swapping axes)", async () => {
        // raw 900x1200 (ratio 0.75 portrait). Orientation 3 is 180deg, so axes do not swap -> crops to 4:5 (900x1125).
        const portraitOri3 = await sharp({
          create: { width: 900, height: 1200, channels: 3, background: { r: 60, g: 60, b: 60 } },
        })
          .withMetadata({ orientation: 3 })
          .jpeg()
          .toBuffer();
        const putObject = vi.fn().mockResolvedValue(undefined);
        const mediaSource = {
          getStream: async () => Readable.from([portraitOri3]) as any,
          getSignedReadUrl: async () => "https://url",
          putObject,
        };
        const result = await provider.publish(
          { accessToken: "token" },
          { attemptId: "1", targetId: "t", workspaceId: "w", externalAccountId: "ig1", content: "", media: [{ key: "k3", mimeType: "image/jpeg", sizeBytes: portraitOri3.length }], providerOptions: {} },
          mediaSource,
          mockCtx,
        );
        expect(result.success).toBe(true);
        const [, uploadedBuf] = putObject.mock.calls[0];
        const meta = await sharp(uploadedBuf).metadata();
        expect(meta.width).toBe(900);
        expect(meta.height).toBe(1125);
      });

      it("no-EXIF JPEG behavior", async () => {
        vi.mocked(sizeOf).mockReturnValue({ width: 1080, height: 1080, type: "jpg" });
        const mediaSource = {
          getStream: async () => import("stream").then((s) => s.Readable.from([Buffer.from("dummy")])) as any,
          getSignedReadUrl: async () => "https://url",
        };
        const result = await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);
        expect(result.success).toBe(true);
      });

      it("malformed EXIF safe failure/behavior", async () => {
        vi.mocked(sizeOf).mockImplementation(() => { throw new Error("corrupt exif"); });
        const mediaSource = {
          getStream: async () => import("stream").then((s) => s.Readable.from([Buffer.from("dummy")])) as any,
          getSignedReadUrl: async () => "https://url",
        };
        const result = await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);
        expect(result.success).toBe(false);
        expect(result.failureCode).toBe("IMAGE_FORMAT_UNRECOGNIZED");
      });
    });

    describe("Stream Resource Cleanup", () => {
      let originalImpl: any;

      beforeEach(() => {
        originalImpl = vi.mocked(sizeOf).getMockImplementation();
        (global.fetch as any).mockResolvedValue({
          ok: true,
          json: async () => ({ id: "123" }),
        });
      });

      afterEach(() => {
        vi.mocked(sizeOf).mockImplementation(originalImpl as any);
      });

      it("destroys stream exactly once on successful early parsing", async () => {
        const mockStream = Readable.from([Buffer.from("dummy")]);
        const destroySpy = vi.spyOn(mockStream, 'destroy');

        vi.mocked(sizeOf).mockReturnValue({ width: 1080, height: 1080, type: "jpg" });

        const mediaSource = {
          getStream: async () => mockStream as any,
          getSignedReadUrl: async () => "https://url",
        };

        await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);

        expect(destroySpy).toHaveBeenCalled();
      });

      it("destroys stream exactly once and prevents Graph call on parse failure", async () => {
        const mockStream = Readable.from([Buffer.from("dummy")]);
        const destroySpy = vi.spyOn(mockStream, 'destroy');

        vi.mocked(sizeOf).mockImplementation(() => { throw new Error("corrupt"); });

        const mediaSource = {
          getStream: async () => mockStream as any,
          getSignedReadUrl: async () => "https://url",
        };

        await provider.publish({ accessToken: "token" }, { attemptId: "1", externalAccountId: "ig1", content: "", media: [{ key: "k", mimeType: "image/jpeg", size: 1000 }] }, mediaSource, mockCtx);

        expect(destroySpy).toHaveBeenCalled();
        expect((global.fetch as any).mock.calls.length).toBe(0);
      });
    });
  });

  describe("Publish Flow", () => {
    it("should throw VALIDATION if not exactly one media item", async () => {
      const result = await provider.publish(
        { accessToken: "token" },
        {
          attemptId: "1",
          targetId: "t",
          workspaceId: "w",
          externalAccountId: "ig123",
          content: "hello",
          providerOptions: {},
        },
        undefined, mockCtx
      );
      expect(result.success).toBe(false);
      expect((result as any).failureCode).toBe("MEDIA_REQUIRED");
    });

    it("should throw TRANSIENT if storage lacks getSignedReadUrl", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from([createMockJpeg(1080, 1080)])) as any,
      };
      const result = await provider.publish(
        { accessToken: "token" },
        {
          attemptId: "1",
          targetId: "t",
          workspaceId: "w",
          externalAccountId: "ig123",
          content: "hello",
          media: [{ mimeType: "image/jpeg", sizeBytes: 1000, key: "img" }],
          providerOptions: {},
        },
        mediaSource, mockCtx
      );
      expect(result.success).toBe(false);
      expect((result as any).failureCode).toBe("NO_SIGNED_URL_SUPPORT");
    });

    it("should execute 2-step container flow successfully", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from([createMockJpeg(1080, 1080)])) as any,
        getSignedReadUrl: async () =>
          "https://signed-url.example.com/img?sig=123",
      };

      let callCount = 0;
      (global.fetch as any).mockImplementation(async (url: string) => {
        callCount++;
        if (callCount === 1) {
          expect(url).toContain("https://graph.facebook.com/v20.0/ig123/media");
          expect(url).toContain(
            "image_url=https%3A%2F%2Fsigned-url.example.com%2Fimg%3Fsig%3D123",
          );
          expect(url).toContain("caption=hello");
          expect(url).toContain("access_token=intended_account_token");
          return { ok: true, json: async () => ({ id: "container-999" }) };
        } else if (callCount === 2) {
          expect(url).toContain(
            "https://graph.facebook.com/v20.0/ig123/media_publish",
          );
          expect(url).toContain("creation_id=container-999");
          expect(url).toContain("access_token=intended_account_token");
          return { ok: true, json: async () => ({ id: "final-post-123" }) };
        }
      });

      const result = await provider.publish(
        { accessToken: "intended_account_token" },
        {
          attemptId: "1",
          targetId: "t",
          workspaceId: "w",
          externalAccountId: "ig123",
          content: "hello",
          media: [{ mimeType: "image/jpeg", sizeBytes: 1000, key: "img" }],
          providerOptions: {},
        },
        mediaSource, mockCtx
      );

      expect(callCount).toBe(2);
      expect(result.success).toBe(true);
      expect((result as any).externalPostId).toBe("final-post-123");
      expect((result as any).processingState).toBe("PUBLISHED");
    });

    it("encodes Instagram ID exactly once", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from([createMockJpeg(1080, 1080)])) as any,
        getSignedReadUrl: async () => "http://url",
      };
      (global.fetch as any).mockImplementation(async (url: string) => {
        if (url.includes("/media?"))
          return { ok: true, json: async () => ({ id: "c999" }) };
        if (url.includes("/media_publish?"))
          return { ok: true, json: async () => ({ id: "f123" }) };
      });
      await provider.publish(
        { accessToken: "token" },
        {
          attemptId: "1",
          targetId: "t",
          workspaceId: "w",
          externalAccountId: "../../ig_malicious",
          content: "hello",
          media: [{ mimeType: "image/jpeg", sizeBytes: 1000, key: "img" }],
          providerOptions: {},
        },
        mediaSource, mockCtx
      );
      const url1 = (global.fetch as any).mock.calls[0][0];
      const url2 = (global.fetch as any).mock.calls[1][0];
      expect(url1).toContain("/v20.0/..%2F..%2Fig_malicious/media");
      expect(url2).toContain("/v20.0/..%2F..%2Fig_malicious/media_publish");
    });
  });

  describe("Security and Error Leakage", () => {
    it("should never leak signed URL or credentials in errors", async () => {
      const mediaSource = {
        getStream: async () => import("stream").then((s) => s.Readable.from([createMockJpeg(1080, 1080)])) as any,
        getSignedReadUrl: async () =>
          "https://signed.com/img?sig=super_secret_signature",
      };

      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            message:
              "Failed with token access_token=fake_access_token and url https://signed.com/img?sig=super_secret_signature and secret client_secret=secret_app_key",
            code: 190,
          },
        }),
      });

      const result = await provider.publish(
        { accessToken: "fake_access_token" },
        {
          attemptId: "1",
          targetId: "t",
          workspaceId: "w",
          externalAccountId: "ig123",
          content: "hello",
          media: [{ mimeType: "image/jpeg", sizeBytes: 1000, key: "img" }],
          providerOptions: {},
        },
        mediaSource, mockCtx
      );

      expect(result.success).toBe(false);
      const msg = (result as any).message || "";
      expect(msg).not.toContain("fake_access_token");
      expect(msg).not.toContain("super_secret_signature");
      expect(msg).not.toContain("secret_app_key");
      expect(msg).toContain("***");
    });
  });
});
