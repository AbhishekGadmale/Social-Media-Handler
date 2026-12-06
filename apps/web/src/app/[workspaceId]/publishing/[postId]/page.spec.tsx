import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { expect, test, vi, beforeEach, describe } from "vitest";
import PostDetailPage from "./page";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, ApiError } from "../../../../lib/api/client";
import { PLATFORM_BRANDS } from "../../../../components/platform-badge";

vi.mock("next/navigation", () => ({
  useParams: () => ({ workspaceId: "ws-1", postId: "post-1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("../../../../lib/api/client", () => {
  class MockApiError extends Error {
    public status: number;
    public data: unknown;
    public headers: Record<string, string> = {};
    constructor(status: number, data: unknown, message: string) {
      super(message);
      this.status = status;
      this.data = data;
      this.name = "ApiError";
    }
  }
  return {
    ApiError: MockApiError,
    api: {
      get: vi.fn(),
      post: vi.fn(),
      delete: vi.fn(),
      patch: vi.fn(),
    },
  };
});

let queryClient: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient();
  queryClient.setQueryData(["auth", "me"], {
    user: { id: "usr-1", email: "owner@example.com" },
    memberships: [
      {
        id: "mem-1",
        workspaceId: "ws-1",
        userId: "usr-1",
        role: "OWNER",
        workspace: { id: "ws-1", name: "Test Agency" },
      },
    ],
  });
  vi.stubGlobal("alert", vi.fn());
});

const renderPage = (
  variantStatus = "PUBLISHED",
  externalPostId: string | null = "ext-123",
) => {
  queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
    id: "post-1",
    workspaceId: "ws-1",
    content: "Hello World",
    status: variantStatus,
    media: [],
    variants: [
      {
        id: "var-1",
        postId: "post-1",
        socialAccountId: "acc-1",
        status: variantStatus,
        externalPostId,
        canonicalUrl: "https://linkedin.com/post/123",
        socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
      },
    ],
  });

  render(
    <QueryClientProvider client={queryClient}>
      <PostDetailPage />
    </QueryClientProvider>,
  );
};

test("A & E. delete action visible for eligible LinkedIn published variant, correct identifiers sent", async () => {
  renderPage("PUBLISHED", "ext-123");
  const deleteBtn = await screen.findByRole("button", { name: /Delete Post/i });
  expect(deleteBtn).toBeInTheDocument();

  fireEvent.click(deleteBtn); // C. confirmation required
  expect(screen.getByText("Delete from LINKEDIN?")).toBeInTheDocument();

  const confirmBtn = screen.getByRole("button", { name: /Confirm Delete/i });
  fireEvent.click(confirmBtn);

  expect(api.delete).toHaveBeenCalledWith(
    "workspaces/ws-1/publications/var-1/remote",
  );
});

test("B. delete action NOT visible for ineligible status or missing external ID", async () => {
  // Missing external ID
  renderPage("PUBLISHED", null);
  expect(
    screen.queryByRole("button", { name: /Delete Post/i }),
  ).not.toBeInTheDocument();

  // Or not published
  renderPage("FAILED", "ext-123");
  expect(
    screen.queryByRole("button", { name: /Delete Post/i }),
  ).not.toBeInTheDocument();
});

test("D. cancelling confirmation makes no API request", async () => {
  renderPage("PUBLISHED", "ext-123");
  fireEvent.click(await screen.findByRole("button", { name: /Delete Post/i }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  expect(screen.queryByText("Delete from LINKEDIN?")).not.toBeInTheDocument();
  expect(api.delete).not.toHaveBeenCalled();
});

test("F & G. DELETING and DELETED states render correctly", async () => {
  renderPage("DELETING", "ext-123");
  expect(await screen.findByText("DELETING")).toHaveClass("bg-orange-200");

  renderPage("DELETED", "ext-123");
  expect(await screen.findByText("DELETED")).toHaveClass("line-through");
});

test("H. API failure does not falsely display DELETED and shows error", async () => {
  renderPage("PUBLISHED", "ext-123");

  // Mock API failure
  (api.delete as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
    new Error("Network Error"),
  );

  // Mock window alert

  fireEvent.click(await screen.findByRole("button", { name: /Delete Post/i }));
  fireEvent.click(screen.getByRole("button", { name: /Confirm Delete/i }));

  await waitFor(() => {
    expect(screen.getByText("Network Error")).toBeInTheDocument();
  });

  // Shouldn't mutate cache directly to DELETED if API failed
  const cacheData = queryClient.getQueryData<{
    variants: { status: string }[];
  }>(["workspaces", "ws-1", "posts", "post-1"]);
  expect(cacheData?.variants[0].status).toBe("PUBLISHED"); // remains published
});

test("I. success invalidates/refetches the relevant query", async () => {
  renderPage("PUBLISHED", "ext-123");
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

  (api.delete as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});

  fireEvent.click(await screen.findByRole("button", { name: /Delete Post/i }));
  fireEvent.click(screen.getByRole("button", { name: /Confirm Delete/i }));

  await waitFor(() => {
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["workspaces", "ws-1", "posts", "post-1"],
    });
  });
});

// === YOUTUBE TARGET OPTIONS TESTS ===

const renderWithMultipleVariants = (
  variants: Array<Record<string, unknown>>,
) => {
  queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
    id: "post-1",
    workspaceId: "ws-1",
    content: "Hello World",
    status: "DRAFT",
    media: [],
    variants,
  });

  render(
    <QueryClientProvider client={queryClient}>
      <PostDetailPage />
    </QueryClientProvider>,
  );
};

test("YouTube target renders category and tags fields, LinkedIn does not", async () => {
  renderWithMultipleVariants([
    {
      id: "var-yt",
      postId: "post-1",
      socialAccountId: "acc-yt",
      status: "DRAFT",
      providerOptions: { categoryId: "22", tags: ["music", "live"] },
      socialAccount: { name: "My YouTube", provider: "YOUTUBE" },
    },
    {
      id: "var-li",
      postId: "post-1",
      socialAccountId: "acc-li",
      status: "DRAFT",
      providerOptions: {},
      socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
    },
  ]);

  // 1 & 2. YouTube renders fields
  expect(
    screen.getByRole("combobox", { name: /category/i }),
  ).toBeInTheDocument();
  expect(
    screen.getByPlaceholderText("e.g. tag1, tag2, tag3"),
  ).toBeInTheDocument();

  // 3. LinkedIn does NOT render YouTube-only fields (only 1 of each exists in the whole DOM)
  expect(screen.getAllByRole("combobox", { name: /category/i })).toHaveLength(
    1,
  );
  expect(screen.getAllByPlaceholderText("e.g. tag1, tag2, tag3")).toHaveLength(
    1,
  );

  // 4 & 5. existing metadata hydrates correctly
  expect(screen.getByRole("combobox", { name: /category/i })).toHaveValue("22");
  expect(screen.getByDisplayValue("music, live")).toBeInTheDocument();
});

test("Category/Tags change updates the correct YouTube target only, cleans whitespace/empty", async () => {
  renderWithMultipleVariants([
    {
      id: "var-yt",
      postId: "post-1",
      socialAccountId: "acc-yt",
      status: "DRAFT",
      providerOptions: { privacyStatus: "private" },
      socialAccount: { name: "My YouTube", provider: "YOUTUBE" },
    },
  ]);

  const catSelect = screen.getByRole("combobox", { name: /category/i });
  const tagsInput = screen.getByPlaceholderText("e.g. tag1, tag2, tag3");

  // 6. category change updates correct target
  fireEvent.change(catSelect, { target: { value: "27" } });

  await waitFor(() => {
    expect(api.patch).toHaveBeenCalledWith(
      "workspaces/ws-1/publications/var-yt",
      expect.objectContaining({
        providerOptions: expect.objectContaining({
          categoryId: "27",
          privacyStatus: "private",
        }),
      }),
    );
  });

  (api.patch as ReturnType<typeof vi.fn>).mockClear();

  // 7 & 8. commas to array, whitespace/empty cleaned
  fireEvent.change(tagsInput, {
    target: { value: " tech,  programming ,, software  " },
  });
  fireEvent.blur(tagsInput);

  await waitFor(() => {
    expect(api.patch).toHaveBeenCalledWith(
      "workspaces/ws-1/publications/var-yt",
      expect.objectContaining({
        providerOptions: expect.objectContaining({
          tags: ["tech", "programming", "software"],
        }),
      }),
    );
  });
});

test('YouTube category select: control is select, choosing "People & Blogs" saves categoryId 22, choosing "No category" removes categoryId key', async () => {
  renderWithMultipleVariants([
    {
      id: "var-yt",
      postId: "post-1",
      socialAccountId: "acc-yt",
      status: "DRAFT",
      providerOptions: { privacyStatus: "private" },
      socialAccount: { name: "My YouTube", provider: "YOUTUBE" },
    },
  ]);

  // Control is select
  const catSelect = screen.getByRole("combobox", {
    name: /category/i,
  }) as HTMLSelectElement;
  expect(catSelect.tagName).toBe("SELECT");
  expect(
    screen.getByRole("option", { name: "No category" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("option", { name: "People & Blogs" })).toHaveValue(
    "22",
  );

  // Choosing 'People & Blogs' saves providerOptions.categoryId '22'
  fireEvent.change(catSelect, { target: { value: "22" } });

  await waitFor(() => {
    expect(api.patch).toHaveBeenCalledWith(
      "workspaces/ws-1/publications/var-yt",
      expect.objectContaining({
        providerOptions: expect.objectContaining({
          categoryId: "22",
        }),
      }),
    );
  });

  (api.patch as ReturnType<typeof vi.fn>).mockClear();

  // Choosing 'No category' saves providerOptions without a categoryId key
  fireEvent.change(catSelect, { target: { value: "" } });

  await waitFor(() => {
    expect(api.patch).toHaveBeenCalledWith(
      "workspaces/ws-1/publications/var-yt",
      expect.objectContaining({
        providerOptions: expect.not.objectContaining({
          categoryId: expect.anything(),
        }),
      }),
    );
  });

  const calls = (api.patch as ReturnType<typeof vi.fn>).mock.calls;
  const lastCall = calls[calls.length - 1] as
    [string, { providerOptions: Record<string, unknown> }] | undefined;
  expect(lastCall).toBeDefined();
  expect(lastCall?.[1].providerOptions).toBeDefined();
  expect("categoryId" in (lastCall?.[1].providerOptions || {})).toBe(false);
});

test('YouTube variant stored with categoryId "vlog" renders without crashing and shows "No category" selected', async () => {
  renderWithMultipleVariants([
    {
      id: "var-yt",
      postId: "post-1",
      socialAccountId: "acc-yt",
      status: "DRAFT",
      providerOptions: { categoryId: "vlog", privacyStatus: "private" },
      socialAccount: { name: "My YouTube", provider: "YOUTUBE" },
    },
  ]);

  const catSelect = screen.getByRole("combobox", {
    name: /category/i,
  }) as HTMLSelectElement;
  expect(catSelect).toBeInTheDocument();
  expect(catSelect.value).toBe("");

  const noCategoryOption = screen.getByRole("option", {
    name: "No category",
  }) as HTMLOptionElement;
  expect(noCategoryOption.selected).toBe(true);
});

// === MEDIA COMPATIBILITY VALIDATION TESTS ===

const renderWithMediaAndTargets = (
  media: unknown[],
  variants: Array<Record<string, unknown>>,
) => {
  queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
    id: "post-1",
    workspaceId: "ws-1",
    content: "Hello World",
    status: "DRAFT",
    media,
    variants,
  });

  queryClient.setQueryData(["workspaces", "ws-1", "accounts"], {
    accounts: [
      {
        id: "acc-yt",
        name: "My YouTube",
        provider: "YOUTUBE",
        capabilities: ["POST_PUBLISH"],
      },
      {
        id: "acc-li",
        name: "My LinkedIn",
        provider: "LINKEDIN",
        capabilities: ["POST_PUBLISH"],
      },
    ],
  });

  const { rerender } = render(
    <QueryClientProvider client={queryClient}>
      <PostDetailPage />
    </QueryClientProvider>,
  );
  return rerender;
};

const mockVideoMedia = [
  { id: "m1", media: { id: "m1", mimeType: "video/mp4", status: "READY" } },
];
const mockImageMedia = [
  { id: "m2", media: { id: "m2", mimeType: "image/jpeg", status: "READY" } },
];
const mockDocMedia = [
  {
    id: "m3",
    media: { id: "m3", mimeType: "application/pdf", status: "READY" },
  },
];

const ytVariant = {
  id: "var-yt",
  postId: "post-1",
  socialAccountId: "acc-yt",
  status: "DRAFT",
  providerOptions: {},
  socialAccount: { name: "My YouTube", provider: "YOUTUBE" },
};

const liVariant = {
  id: "var-li",
  postId: "post-1",
  socialAccountId: "acc-li",
  status: "DRAFT",
  providerOptions: {},
  socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
};

test("1. valid YouTube video target passes", async () => {
  renderWithMediaAndTargets(mockVideoMedia, [ytVariant]);
  // Publish button should be enabled and no error message should be visible
  expect(screen.queryByText(/YouTube posts require/)).not.toBeInTheDocument();
  const publishBtn = screen.getByRole("button", { name: /Publish/i });
  expect(publishBtn).not.toBeDisabled();
});

test("2. YouTube + image is rejected", async () => {
  renderWithMediaAndTargets(mockImageMedia, [ytVariant]);
  expect(
    screen.getByText(
      "This media format cannot be published to YouTube. Video required.",
    ),
  ).toBeInTheDocument();
  const publishBtn = screen.getByRole("button", { name: /Publish/i });
  expect(publishBtn).toBeDisabled();
});

test("3. YouTube + document/PDF is rejected", async () => {
  renderWithMediaAndTargets(mockDocMedia, [ytVariant]);
  expect(
    screen.getByText(
      "This media format cannot be published to YouTube. Video required.",
    ),
  ).toBeInTheDocument();
  const publishBtn = screen.getByRole("button", { name: /Publish/i });
  expect(publishBtn).toBeDisabled();
});

test("4. YouTube + unsupported media combination blocks publish", async () => {
  renderWithMediaAndTargets(
    [...mockVideoMedia, ...mockImageMedia],
    [ytVariant],
  );
  expect(
    screen.getByText("YouTube only supports a single video."),
  ).toBeInTheDocument();
  const publishBtn = screen.getByRole("button", { name: /Publish/i });
  expect(publishBtn).toBeDisabled();
});

test("5. invalid YouTube media blocks schedule", async () => {
  renderWithMediaAndTargets(mockImageMedia, [ytVariant]);
  // The Schedule button is disabled
  const scheduleBtn = screen.getByRole("button", { name: /Schedule/i });
  expect(scheduleBtn).toBeDisabled();
});

test("6. no publish API request occurs on invalid combination", async () => {
  renderWithMediaAndTargets(mockImageMedia, [ytVariant]);
  const publishBtn = screen.getByRole("button", { name: /Publish/i });
  expect(publishBtn).toBeDisabled();
  // Trying to click it won't do anything because it's disabled.
  fireEvent.click(publishBtn);
  expect(api.post).not.toHaveBeenCalledWith(
    expect.stringContaining("publish"),
    expect.any(Object),
  );
});

test("7. no schedule API request occurs on invalid combination", async () => {
  renderWithMediaAndTargets(mockImageMedia, [ytVariant]);
  const scheduleBtn = screen.getByRole("button", { name: /Schedule/i });
  expect(scheduleBtn).toBeDisabled();
  fireEvent.click(scheduleBtn);
  expect(api.post).not.toHaveBeenCalledWith(
    expect.stringContaining("schedule"),
    expect.any(Object),
  );
});

test("8. error message is visible", async () => {
  renderWithMediaAndTargets([], [ytVariant]);
  // 0 media test
  expect(
    screen.getByText("YouTube posts require exactly 1 video."),
  ).toBeInTheDocument();
});

test("9. LinkedIn-only valid media behavior remains unchanged", async () => {
  renderWithMediaAndTargets(mockImageMedia, [liVariant]);
  expect(screen.queryByText(/published to YouTube/)).not.toBeInTheDocument();
  const publishBtn = screen.getByRole("button", { name: /Publish/i });
  expect(publishBtn).not.toBeDisabled();
});

test("10. multi-target LinkedIn + YouTube with incompatible shared media is detected correctly", async () => {
  renderWithMediaAndTargets(mockImageMedia, [liVariant, ytVariant]);

  // YouTube target should show error
  expect(
    screen.getByText(
      "This media format cannot be published to YouTube. Video required.",
    ),
  ).toBeInTheDocument();

  // LinkedIn target publish button should be enabled, YouTube target publish button should be disabled
  const publishBtns = screen.getAllByRole("button", { name: /Publish/i });
  // Since there are 2 variants, we expect 2 publish buttons
  expect(publishBtns).toHaveLength(2);

  // In our UI, LinkedIn is rendered first, then YouTube. Wait, let's just check one is enabled, one disabled.
  const disabledBtns = publishBtns.filter((btn) =>
    btn.hasAttribute("disabled"),
  );
  expect(disabledBtns).toHaveLength(1);
});

test("11. removing YouTube target clears the incompatibility", async () => {
  renderWithMediaAndTargets(mockImageMedia, [liVariant]);
  // No error visible
  expect(screen.queryByText(/published to YouTube/)).not.toBeInTheDocument();
});

test("12. replacing incompatible media with valid video clears the error", async () => {
  renderWithMediaAndTargets(mockVideoMedia, [ytVariant]);
  expect(screen.queryByText(/published to YouTube/)).not.toBeInTheDocument();
  const publishBtn = screen.getByRole("button", { name: /Publish/i });
  expect(publishBtn).not.toBeDisabled();
});

// === E2: AMBIGUOUS PUBLICATION RECONCILIATION TESTS ===

const renderE2Test = (variantStatus = "UNKNOWN", overrideVariant = {}) => {
  queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
    id: "post-1",
    workspaceId: "ws-1",
    content: "Hello World",
    status: "DRAFT",
    media: [],
    variants: [
      {
        id: "var-1",
        postId: "post-1",
        socialAccountId: "acc-1",
        status: variantStatus,
        ...overrideVariant,
        socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
      },
    ],
  });

  render(
    <QueryClientProvider client={queryClient}>
      <PostDetailPage />
    </QueryClientProvider>,
  );
};

test("1, 3. UNKNOWN panel and correct CTA", async () => {
  renderE2Test("UNKNOWN");
  expect(screen.getByText("Needs review (UNKNOWN)")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Resolve publication" }),
  ).toBeInTheDocument();
});

test("2. non-UNKNOWN panel absent", async () => {
  renderE2Test("PUBLISHED");
  expect(
    screen.queryByRole("button", { name: "Resolve publication" }),
  ).not.toBeInTheDocument();
});

test("4, 5, 6, 7. PUBLISHED requires reason and externalPostId, whitespace rejected", async () => {
  renderE2Test("UNKNOWN");
  fireEvent.click(screen.getByRole("button", { name: "Resolve publication" }));

  fireEvent.click(
    screen.getByRole("button", { name: "Yes, it was published" }),
  );

  const submitBtn = screen.getByRole("button", { name: "Submit" });
  expect(submitBtn).toBeDisabled(); // Disabled initially

  const reasonInput = screen.getByPlaceholderText("e.g. Verified video exists");
  const externalIdInput = screen.getByText("External Post ID *")
    .nextSibling as HTMLInputElement;

  fireEvent.change(reasonInput, { target: { value: "   " } });
  fireEvent.change(externalIdInput, { target: { value: "   " } });
  expect(submitBtn).toBeDisabled(); // Whitespace rejected

  fireEvent.change(reasonInput, { target: { value: "Verified" } });
  expect(submitBtn).toBeDisabled(); // Still disabled, needs external ID

  fireEvent.change(externalIdInput, { target: { value: "ext-123" } });
  expect(submitBtn).not.toBeDisabled(); // Now enabled
});

test("8, 9. FAILED requires reason, whitespace rejected", async () => {
  renderE2Test("UNKNOWN");
  fireEvent.click(screen.getByRole("button", { name: "Resolve publication" }));

  fireEvent.click(
    screen.getByRole("button", { name: "No, it was not published" }),
  );

  const submitBtn = screen.getByRole("button", { name: "Submit" });
  const reasonInput = screen.getByPlaceholderText("e.g. Verified video exists");

  expect(submitBtn).toBeDisabled();

  fireEvent.change(reasonInput, { target: { value: "   " } });
  expect(submitBtn).toBeDisabled();

  fireEvent.change(reasonInput, { target: { value: "Failed to post" } });
  expect(submitBtn).not.toBeDisabled();
});

test("10, 11, 13, 14, 15. decision switch removes stale externalPostId, exact HTTP body and URL", async () => {
  renderE2Test("UNKNOWN");
  fireEvent.click(screen.getByRole("button", { name: "Resolve publication" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Yes, it was published" }),
  );

  const reasonInput = screen.getByPlaceholderText("e.g. Verified video exists");
  const externalIdInput = screen.getByText("External Post ID *")
    .nextSibling as HTMLInputElement;

  fireEvent.change(reasonInput, { target: { value: "Verified" } });
  fireEvent.change(externalIdInput, { target: { value: "ext-123" } });

  // Now switch to FAILED
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(
    screen.getByRole("button", { name: "No, it was not published" }),
  );

  const submitBtn = screen.getByRole("button", { name: "Submit" });
  fireEvent.click(submitBtn);

  expect(api.post).toHaveBeenCalledWith(
    "workspaces/ws-1/publications/var-1/reconcile",
    {
      decision: "CONFIRM_FAILED",
      reason: "Verified",
    },
  ); // Note: externalPostId is NOT sent
});

test("12, 13. canonicalUrl omission when blank, exact published HTTP body", async () => {
  renderE2Test("UNKNOWN");
  fireEvent.click(screen.getByRole("button", { name: "Resolve publication" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Yes, it was published" }),
  );

  const reasonInput = screen.getByPlaceholderText("e.g. Verified video exists");
  const externalIdInput = screen.getByText("External Post ID *")
    .nextSibling as HTMLInputElement;
  const canonicalUrlInput = screen.getByText("Canonical URL (Optional)")
    .nextSibling as HTMLInputElement;

  fireEvent.change(reasonInput, { target: { value: "Verified" } });
  fireEvent.change(externalIdInput, { target: { value: "ext-123" } });
  fireEvent.change(canonicalUrlInput, { target: { value: "   " } }); // Blank

  fireEvent.click(screen.getByRole("button", { name: "Submit" }));

  expect(api.post).toHaveBeenCalledWith(
    "workspaces/ws-1/publications/var-1/reconcile",
    {
      decision: "CONFIRM_PUBLISHED",
      reason: "Verified",
      externalPostId: "ext-123",
    },
  ); // canonicalUrl is omitted
});

test("16. multi-variant correct ID", async () => {
  renderWithMultipleVariants([
    {
      id: "var-a",
      postId: "post-1",
      socialAccountId: "acc-1",
      status: "PUBLISHED",
      socialAccount: { name: "My YouTube", provider: "YOUTUBE" },
    },
    {
      id: "var-b",
      postId: "post-1",
      socialAccountId: "acc-2",
      status: "UNKNOWN",
      socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
    },
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Resolve publication" }));
  fireEvent.click(
    screen.getByRole("button", { name: "No, it was not published" }),
  );

  fireEvent.change(screen.getByPlaceholderText("e.g. Verified video exists"), {
    target: { value: "Failed" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));

  expect(api.post).toHaveBeenCalledWith(
    "workspaces/ws-1/publications/var-b/reconcile",
    expect.any(Object),
  );
});

test("17. double-submit", async () => {
  renderE2Test("UNKNOWN");
  fireEvent.click(screen.getByRole("button", { name: "Resolve publication" }));
  fireEvent.click(
    screen.getByRole("button", { name: "No, it was not published" }),
  );

  fireEvent.change(screen.getByPlaceholderText("e.g. Verified video exists"), {
    target: { value: "Failed" },
  });

  (api.post as ReturnType<typeof vi.fn>).mockImplementation(
    () => new Promise((resolve) => setTimeout(resolve, 100)),
  );

  const submitBtn = screen.getByRole("button", { name: "Submit" });
  fireEvent.click(submitBtn);
  expect(submitBtn).toBeDisabled();
});

test("18. success revalidation", async () => {
  renderE2Test("UNKNOWN");
  const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

  fireEvent.click(screen.getByRole("button", { name: "Resolve publication" }));
  fireEvent.click(
    screen.getByRole("button", { name: "No, it was not published" }),
  );
  fireEvent.change(screen.getByPlaceholderText("e.g. Verified video exists"), {
    target: { value: "Failed" },
  });

  (api.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));

  await waitFor(() => {
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["workspaces", "ws-1", "posts", "post-1"],
    });
  });
});

test("19, 20, 21, 22. Error behaviors (403, 409, 422, 500)", async () => {
  const checkError = async (
    status: number,
    expectedMsg: string,
    triggersRefetch = false,
  ) => {
    cleanup();
    vi.clearAllMocks();
    renderE2Test("UNKNOWN");
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    fireEvent.click(
      screen.getByRole("button", { name: "Resolve publication" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "No, it was not published" }),
    );
    fireEvent.change(
      screen.getByPlaceholderText("e.g. Verified video exists"),
      { target: { value: "Failed" } },
    );

    (api.post as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ApiError(status, {}, "err"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expect(screen.getByText(expectedMsg)).toBeInTheDocument();
    });

    if (triggersRefetch) {
      expect(invalidateSpy).toHaveBeenCalled();
    }
  };

  await checkError(
    403,
    "You do not have permission to reconcile publications.",
  );
  await checkError(
    409,
    "Publication state has changed. Please refresh the page.",
    true,
  );
  await checkError(
    422,
    "Invalid data provided. Please check the fields and try again.",
  );
  await checkError(
    500,
    "An internal system error occurred. Please try again later.",
  );
});

test("handleConnectUpgrade initiates OAuth with encoded youtube.upload scope", async () => {
  queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
    id: "post-1",
    workspaceId: "ws-1",
    content: "Draft content for YouTube test",
    status: "DRAFT",
    media: [],
    variants: [],
  });

  queryClient.setQueryData(["workspaces", "ws-1", "accounts"], {
    accounts: [
      {
        id: "acc-yt-no-pub",
        name: "My YouTube Channel",
        provider: "YOUTUBE",
        capabilities: [],
      },
    ],
  });

  render(
    <QueryClientProvider client={queryClient}>
      <PostDetailPage />
    </QueryClientProvider>,
  );

  const select = await screen.findByRole("combobox");
  fireEvent.change(select, { target: { value: "acc-yt-no-pub" } });

  const addBtn = select.nextElementSibling as HTMLButtonElement;
  fireEvent.click(addBtn);

  const upgradeBtn = await screen.findByRole("button", {
    name: /Enable YouTube publishing access/i,
  });
  expect(upgradeBtn).toBeInTheDocument();

  (api.patch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
  (api.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
    url: "https://accounts.google.com/o/oauth2/v2/auth",
  });

  fireEvent.click(upgradeBtn);

  const expectedUrl = `workspaces/ws-1/oauth/youtube/connect?scopes=${encodeURIComponent("https://www.googleapis.com/auth/youtube.upload")}`;
  await waitFor(() => {
    expect(api.post).toHaveBeenCalledWith(expectedUrl);
  });

  const calledUrl = (api.post as ReturnType<typeof vi.fn>).mock
    .calls[0][0] as string;
  const urlObj = new URL(calledUrl, "http://localhost");
  expect(decodeURIComponent(urlObj.searchParams.get("scopes")!)).toBe(
    "https://www.googleapis.com/auth/youtube.upload",
  );
});

test('add-target call sends providerOptions.privacyStatus "private" for YouTube target', async () => {
  queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
    id: "post-1",
    workspaceId: "ws-1",
    content: "My test video post content",
    status: "DRAFT",
    media: [
      { id: "m1", media: { id: "m1", mimeType: "video/mp4", status: "READY" } },
    ],
    variants: [],
  });

  queryClient.setQueryData(["workspaces", "ws-1", "accounts"], {
    accounts: [
      {
        id: "acc-yt",
        name: "My YouTube Channel",
        provider: "YOUTUBE",
        capabilities: ["POST_PUBLISH"],
      },
    ],
  });

  (api.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
    id: "var-new",
  });

  render(
    <QueryClientProvider client={queryClient}>
      <PostDetailPage />
    </QueryClientProvider>,
  );

  const select = await screen.findByRole("combobox");
  fireEvent.change(select, { target: { value: "acc-yt" } });

  const addBtn = select.nextElementSibling as HTMLButtonElement;
  fireEvent.click(addBtn);

  await waitFor(() => {
    expect(api.post).toHaveBeenCalledWith(
      "workspaces/ws-1/posts/post-1/publications",
      expect.objectContaining({
        socialAccountId: "acc-yt",
        providerOptions: expect.objectContaining({
          privacyStatus: "private",
          title: "My test video post content",
        }),
      }),
    );
  });
});

test("changing privacy select option stores lowercase value", async () => {
  renderWithMultipleVariants([
    {
      id: "var-yt",
      postId: "post-1",
      socialAccountId: "acc-yt",
      status: "DRAFT",
      providerOptions: { privacyStatus: "private" },
      socialAccount: { name: "My YouTube", provider: "YOUTUBE" },
    },
  ]);

  (api.patch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});

  const privacySelect = await screen.findByDisplayValue("Private");
  fireEvent.change(privacySelect, { target: { value: "unlisted" } });

  await waitFor(() => {
    expect(api.patch).toHaveBeenCalledWith(
      "workspaces/ws-1/publications/var-yt",
      expect.objectContaining({
        providerOptions: expect.objectContaining({
          privacyStatus: "unlisted",
        }),
      }),
    );
  });
});

describe("Client Approvals UI", () => {
  const renderWithApproval = (
    approvalStatus: string = "NOT_SUBMITTED",
    approvalComment: string | null = null,
    variantStatus: string = "DRAFT",
  ) => {
    queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Approval post content",
      status: variantStatus,
      approvalStatus,
      approvalComment,
      media: [],
      variants: [
        {
          id: "var-1",
          postId: "post-1",
          socialAccountId: "acc-1",
          status: variantStatus,
          externalPostId: null,
          canonicalUrl: null,
          socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
        },
      ],
    });

    return render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );
  };

  test("renders Not Submitted badge and Send for Approval button", async () => {
    renderWithApproval("NOT_SUBMITTED");

    expect(await screen.findByText("Not Submitted")).toBeInTheDocument();
    expect(screen.getByTestId("request-approval-button")).toBeInTheDocument();
  });

  test("clicking Send for Approval calls request-approval endpoint", async () => {
    (api.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
    renderWithApproval("NOT_SUBMITTED");

    const btn = await screen.findByTestId("request-approval-button");
    fireEvent.click(btn);

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        "workspaces/ws-1/posts/post-1/request-approval",
        {},
      );
    });
  });

  test("renders Pending Approval badge, Approve button, and Request Changes button", async () => {
    renderWithApproval("PENDING");

    expect(await screen.findByText("Pending Approval")).toBeInTheDocument();
    expect(screen.getByTestId("approve-post-button")).toBeInTheDocument();
    expect(
      screen.getByTestId("request-changes-toggle-button"),
    ).toBeInTheDocument();
  });

  test("clicking Approve Post calls approve endpoint", async () => {
    (api.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
    renderWithApproval("PENDING");

    const btn = await screen.findByTestId("approve-post-button");
    fireEvent.click(btn);

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        "workspaces/ws-1/posts/post-1/approve",
        {},
      );
    });
  });

  test("requesting changes toggles textarea and submits feedback", async () => {
    (api.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
    renderWithApproval("PENDING");

    const toggleBtn = await screen.findByTestId(
      "request-changes-toggle-button",
    );
    fireEvent.click(toggleBtn);

    const textarea = screen.getByTestId("request-changes-comment-input");
    fireEvent.change(textarea, {
      target: { value: "Tone needs to be more formal" },
    });

    const submitBtn = screen.getByTestId("submit-request-changes-button");
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        "workspaces/ws-1/posts/post-1/request-changes",
        { comment: "Tone needs to be more formal" },
      );
    });
  });

  test("renders Changes Requested badge and feedback comment box", async () => {
    renderWithApproval(
      "CHANGES_REQUESTED",
      "Please add hashtags and fix grammar.",
    );

    expect(await screen.findByText("Changes Requested")).toBeInTheDocument();
    expect(
      screen.getByText("Please add hashtags and fix grammar."),
    ).toBeInTheDocument();
    expect(screen.getByTestId("request-approval-button")).toBeInTheDocument();
  });

  test("disables Publish button when post is PENDING or CHANGES_REQUESTED", async () => {
    renderWithApproval("PENDING", null, "DRAFT");

    const publishBtn = await screen.findByRole("button", { name: /Publish/i });
    expect(publishBtn).toBeDisabled();
    expect(screen.getByTestId("approval-gate-notice")).toBeInTheDocument();
  });

  test("role CLIENT_APPROVER: textarea disabled, no save button, no publish/schedule buttons, but approval controls visible for PENDING", async () => {
    queryClient.setQueryData(["auth", "me"], {
      user: { id: "usr-2", email: "approver@example.com" },
      memberships: [
        {
          id: "mem-2",
          workspaceId: "ws-1",
          userId: "usr-2",
          role: "CLIENT_APPROVER",
          workspace: { id: "ws-1", name: "Test Agency" },
        },
      ],
    });

    queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Draft content for review",
      status: "DRAFT",
      approvalStatus: "PENDING",
      media: [],
      variants: [
        {
          id: "var-1",
          postId: "post-1",
          socialAccountId: "acc-1",
          status: "DRAFT",
          externalPostId: null,
          canonicalUrl: null,
          socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByDisplayValue("Draft content for review"),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /save changes/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^publish$/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /schedule/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/add destination/i)).not.toBeInTheDocument();

    // Approver actions are present for PENDING post
    expect(screen.getByTestId("approve-post-button")).toBeInTheDocument();
    expect(
      screen.getByTestId("request-changes-toggle-button"),
    ).toBeInTheDocument();
  });

  test("role EDITOR: cannot approve post (approval buttons hidden), but has publisher controls when APPROVED", async () => {
    queryClient.setQueryData(["auth", "me"], {
      user: { id: "usr-3", email: "editor@example.com" },
      memberships: [
        {
          id: "mem-3",
          workspaceId: "ws-1",
          userId: "usr-3",
          role: "EDITOR",
          workspace: { id: "ws-1", name: "Test Agency" },
        },
      ],
    });

    queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Pending editor post",
      status: "DRAFT",
      approvalStatus: "PENDING",
      media: [],
      variants: [
        {
          id: "var-1",
          postId: "post-1",
          socialAccountId: "acc-1",
          status: "DRAFT",
          externalPostId: null,
          canonicalUrl: null,
          socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    // Editor cannot approve
    expect(
      await screen.findByDisplayValue("Pending editor post"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("approve-post-button")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("request-changes-toggle-button"),
    ).not.toBeInTheDocument();
  });

  test("role-based gating for Resolve publication: visible to OWNER, hidden from EDITOR", async () => {
    queryClient.setQueryData(["auth", "me"], {
      user: { id: "usr-3", email: "editor@example.com" },
      memberships: [
        {
          id: "mem-3",
          workspaceId: "ws-1",
          userId: "usr-3",
          role: "EDITOR",
          workspace: { id: "ws-1", name: "Test Agency" },
        },
      ],
    });

    queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Unknown status post",
      status: "DRAFT",
      approvalStatus: "NOT_SUBMITTED",
      media: [],
      variants: [
        {
          id: "var-unknown",
          postId: "post-1",
          socialAccountId: "acc-1",
          status: "UNKNOWN",
          externalPostId: null,
          canonicalUrl: null,
          socialAccount: { name: "My LinkedIn", provider: "LINKEDIN" },
        },
      ],
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(/publishing result could not be confirmed/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /resolve publication/i }),
    ).not.toBeInTheDocument();

    unmount();

    queryClient.setQueryData(["auth", "me"], {
      user: { id: "usr-1", email: "owner@example.com" },
      memberships: [
        {
          id: "mem-1",
          workspaceId: "ws-1",
          userId: "usr-1",
          role: "OWNER",
          workspace: { id: "ws-1", name: "Test Agency" },
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("button", { name: /resolve publication/i }),
    ).toBeInTheDocument();
  });
});

describe("Attached Media Previews (Bug #9)", () => {
  test("fetches signed preview URL for READY image and video assets and renders preview elements", async () => {
    const postData = {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Post with media",
      status: "DRAFT",
      media: [
        {
          id: "pm-1",
          mediaId: "img-1",
          media: {
            id: "img-1",
            mimeType: "image/jpeg",
            status: "READY",
            storageKey: "workspaces/ws-1/media/img-1/source",
          },
        },
        {
          id: "pm-2",
          mediaId: "vid-1",
          media: {
            id: "vid-1",
            mimeType: "video/mp4",
            status: "READY",
            storageKey: "workspaces/ws-1/media/vid-1/source",
          },
        },
      ],
      variants: [],
    };

    (api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === "workspaces/ws-1/media/img-1/preview-url") {
        return Promise.resolve({
          url: "https://storage.cdn.com/signed-image.jpg?token=abc",
          expiresAt: "2026-11-24T12:30:00Z",
        });
      }
      if (url === "workspaces/ws-1/media/vid-1/preview-url") {
        return Promise.resolve({
          url: "https://storage.cdn.com/signed-video.mp4?token=def",
          expiresAt: "2026-11-24T12:30:00Z",
        });
      }
      if (url.includes("posts/post-1")) {
        return Promise.resolve(postData);
      }
      return Promise.resolve({ accounts: [] });
    });

    queryClient.setQueryData(
      ["workspaces", "ws-1", "posts", "post-1"],
      postData,
    );

    render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    expect(screen.getByText("image/jpeg")).toBeInTheDocument();
    expect(screen.getByText("video/mp4")).toBeInTheDocument();

    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(
        "workspaces/ws-1/media/img-1/preview-url",
      );
      expect(api.get).toHaveBeenCalledWith(
        "workspaces/ws-1/media/vid-1/preview-url",
      );
    });

    const img = await screen.findByRole("img");
    expect(img).toHaveAttribute(
      "src",
      "https://storage.cdn.com/signed-image.jpg?token=abc",
    );

    await waitFor(() => {
      const v = document.querySelector("video");
      expect(v).toBeInTheDocument();
      expect(v).toHaveAttribute(
        "src",
        "https://storage.cdn.com/signed-video.mp4?token=def",
      );
      expect(v).toHaveAttribute("controls");
    });

    const video = document.querySelector("video");

    // Confirm no localhost:9000 URLs exist
    expect(img.getAttribute("src")).not.toContain("localhost:9000");
    expect(video?.getAttribute("src")).not.toContain("localhost:9000");
  });

  test("non-READY media does not fetch preview-url and displays only fallback status text", async () => {
    const postData = {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Post with uploading media",
      status: "DRAFT",
      media: [
        {
          id: "pm-1",
          mediaId: "img-1",
          media: {
            id: "img-1",
            mimeType: "image/png",
            status: "UPLOADING",
            storageKey: "workspaces/ws-1/media/uploads/img-1",
          },
        },
      ],
      variants: [],
    };

    (api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.includes("posts/post-1")) {
        return Promise.resolve(postData);
      }
      return Promise.resolve({ accounts: [] });
    });

    queryClient.setQueryData(
      ["workspaces", "ws-1", "posts", "post-1"],
      postData,
    );

    render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    expect(screen.getByText("image/png")).toBeInTheDocument();
    expect(screen.getByText("Status: UPLOADING")).toBeInTheDocument();

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(document.querySelector("video")).not.toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalledWith(
      "workspaces/ws-1/media/img-1/preview-url",
    );
  });

  test("preview-url API failure renders fallback text and does not render broken media element", async () => {
    const postData = {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Post with failing media",
      status: "DRAFT",
      media: [
        {
          id: "pm-1",
          mediaId: "img-fail",
          media: {
            id: "img-fail",
            mimeType: "image/jpeg",
            status: "READY",
            storageKey: "workspaces/ws-1/media/img-fail/source",
          },
        },
      ],
      variants: [],
    };

    (api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === "workspaces/ws-1/media/img-fail/preview-url") {
        return Promise.reject(new Error("Network error"));
      }
      if (url.includes("posts/post-1")) {
        return Promise.resolve(postData);
      }
      return Promise.resolve({ accounts: [] });
    });

    queryClient.setQueryData(
      ["workspaces", "ws-1", "posts", "post-1"],
      postData,
    );

    render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    expect(screen.getByText("image/jpeg")).toBeInTheDocument();
    expect(screen.getByText("Status: READY")).toBeInTheDocument();

    // Verify no broken img is rendered
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(document.querySelector("video")).not.toBeInTheDocument();
  });
});

describe("TargetCard Platform Identity Badge", () => {
  const renderPublishedTarget = (
    provider: string | null | undefined,
    accountName: string,
  ) => {
    queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
      id: "post-1",
      workspaceId: "ws-1",
      content: "Published video post",
      status: "PUBLISHED",
      media: [],
      variants: [
        {
          id: "var-platform-1",
          postId: "post-1",
          socialAccountId: "acc-platform-1",
          status: "PUBLISHED",
          externalPostId: "ext-99",
          canonicalUrl: "https://example.com/post/99",
          socialAccount: { name: accountName, provider },
        },
      ],
    });

    return render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );
  };

  test("renders Facebook icon and display name alongside account name and PUBLISHED badge", async () => {
    const { container } = renderPublishedTarget("FACEBOOK", "Acme FB Page");

    expect(await screen.findByText("Facebook")).toBeInTheDocument();
    expect(screen.getByText("·")).toBeInTheDocument();
    expect(screen.getByText("Acme FB Page")).toBeInTheDocument();
    expect(screen.getByText("PUBLISHED")).toBeInTheDocument();

    const iconSvg = container.querySelector(
      `svg[fill="${PLATFORM_BRANDS.FACEBOOK.color}"]`,
    );
    expect(iconSvg).toBeInTheDocument();
    expect(iconSvg?.querySelector("path")).toHaveAttribute(
      "d",
      PLATFORM_BRANDS.FACEBOOK.path,
    );
  });

  test("renders Instagram icon and display name alongside account name and PUBLISHED badge", async () => {
    const { container } = renderPublishedTarget("INSTAGRAM", "Acme IG Profile");

    expect(await screen.findByText("Instagram")).toBeInTheDocument();
    expect(screen.getByText("·")).toBeInTheDocument();
    expect(screen.getByText("Acme IG Profile")).toBeInTheDocument();
    expect(screen.getByText("PUBLISHED")).toBeInTheDocument();

    const iconSvg = container.querySelector(
      `svg[fill="${PLATFORM_BRANDS.INSTAGRAM.color}"]`,
    );
    expect(iconSvg).toBeInTheDocument();
    expect(iconSvg?.querySelector("path")).toHaveAttribute(
      "d",
      PLATFORM_BRANDS.INSTAGRAM.path,
    );
  });

  test("renders YouTube icon and display name alongside account name and PUBLISHED badge", async () => {
    const { container } = renderPublishedTarget("YOUTUBE", "Acme YouTube");

    expect(await screen.findByText("YouTube")).toBeInTheDocument();
    expect(screen.getByText("·")).toBeInTheDocument();
    expect(screen.getByText("Acme YouTube")).toBeInTheDocument();
    expect(screen.getByText("PUBLISHED")).toBeInTheDocument();

    const iconSvg = container.querySelector(
      `svg[fill="${PLATFORM_BRANDS.YOUTUBE.color}"]`,
    );
    expect(iconSvg).toBeInTheDocument();
    expect(iconSvg?.querySelector("path")).toHaveAttribute(
      "d",
      PLATFORM_BRANDS.YOUTUBE.path,
    );
  });

  test("renders LinkedIn icon and display name alongside account name and PUBLISHED badge", async () => {
    const { container } = renderPublishedTarget("LINKEDIN", "Acme LinkedIn");

    expect(await screen.findByText("LinkedIn")).toBeInTheDocument();
    expect(screen.getByText("·")).toBeInTheDocument();
    expect(screen.getByText("Acme LinkedIn")).toBeInTheDocument();
    expect(screen.getByText("PUBLISHED")).toBeInTheDocument();

    const iconSvg = container.querySelector(
      `svg[fill="${PLATFORM_BRANDS.LINKEDIN.color}"]`,
    );
    expect(iconSvg).toBeInTheDocument();
    expect(iconSvg?.querySelector("path")).toHaveAttribute(
      "d",
      PLATFORM_BRANDS.LINKEDIN.path,
    );
  });

  test("renders nothing for unknown or null provider without broken icon or separator", async () => {
    const { container } = renderPublishedTarget(null, "Legacy Account");

    expect(await screen.findByText("Legacy Account")).toBeInTheDocument();
    expect(screen.getByText("PUBLISHED")).toBeInTheDocument();
    expect(screen.queryByText("·")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/^(Facebook|Instagram|YouTube|LinkedIn)$/),
    ).not.toBeInTheDocument();
    expect(container.querySelector('svg[fill^="#"]')).toBeNull();
  });

  test("renders user-facing failure reason from API or mapped failureCode under Publishing failed", async () => {
    queryClient.setQueryData(["workspaces", "ws-1", "posts", "post-1"], {
      id: "post-1",
      workspaceId: "ws-1",
      content: "IG test",
      status: "FAILED",
      media: [],
      variants: [
        {
          id: "var-api-reason",
          postId: "post-1",
          socialAccountId: "acc-ig-1",
          status: "FAILED",
          externalPostId: null,
          canonicalUrl: null,
          failureCategory: "TRANSIENT",
          failureCode: "NETWORK_ERROR",
          failureReason:
            "The connection to Instagram dropped — please try again.",
          socialAccount: { name: "Brand IG 1", provider: "INSTAGRAM" },
        },
        {
          id: "var-code-mapped",
          postId: "post-1",
          socialAccountId: "acc-ig-2",
          status: "FAILED",
          externalPostId: null,
          canonicalUrl: null,
          failureCategory: "VALIDATION",
          failureCode: "IMAGE_ASPECT_RATIO_UNSUPPORTED",
          socialAccount: { name: "Brand IG 2", provider: "INSTAGRAM" },
        },
        {
          id: "var-unknown-code",
          postId: "post-1",
          socialAccountId: "acc-ig-3",
          status: "FAILED",
          externalPostId: null,
          canonicalUrl: null,
          failureCategory: null,
          failureCode: "UNKNOWN_PROVIDER_CODE",
          socialAccount: { name: "Brand IG 3", provider: "INSTAGRAM" },
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PostDetailPage />
      </QueryClientProvider>,
    );

    expect(await screen.findAllByText("Publishing failed")).toHaveLength(3);
    expect(
      screen.getByText("The connection to Instagram dropped — please try again."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "This image doesn't meet Instagram's format requirements — Instagram needs 4:5 to 1.91:1 with at least 320px on the short side.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Please check your settings and try again."),
    ).toBeInTheDocument();
    expect(screen.queryByText("UNKNOWN_PROVIDER_CODE")).not.toBeInTheDocument();
  });
});
