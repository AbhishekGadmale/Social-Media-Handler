import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import BillingPage from './page';
import { vi, describe, it, expect, beforeEach } from 'vitest';

const mockPush = vi.fn();
let mockSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useParams: () => ({ workspaceId: 'ws-test-123' }),
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockSearchParams,
}));

const mockApiGet = vi.fn();
const mockApiPost = vi.fn();

vi.mock('../../../lib/api/client', () => ({
  api: {
    get: (...args: unknown[]) => mockApiGet(...args),
    post: (...args: unknown[]) => mockApiPost(...args),
  },
  ApiError: class ApiError extends Error {
    public headers: Record<string, string>;
    constructor(
      public status: number,
      public data: unknown,
      message?: string,
      headers?: Headers | Record<string, string>,
    ) {
      let resolvedMessage = message;
      if (!resolvedMessage && data && typeof data === 'object') {
        const dataObj = data as Record<string, unknown>;
        const nested = dataObj.error;
        let extracted: unknown;
        if (nested && typeof nested === 'object') {
          extracted = (nested as Record<string, unknown>).message;
        }
        if (extracted === undefined) {
          extracted = dataObj.message;
        }
        if (Array.isArray(extracted)) {
          resolvedMessage = extracted.join(', ');
        } else if (typeof extracted === 'string') {
          resolvedMessage = extracted;
        }
      }
      super(resolvedMessage || 'API Error');
      this.name = 'ApiError';
      this.headers = {};
      if (headers) {
        if (typeof (headers as Headers).forEach === 'function') {
          (headers as Headers).forEach((val, key) => {
            this.headers[key.toLowerCase()] = val;
          });
        } else {
          this.headers = headers as Record<string, string>;
        }
      }
    }
  },
}));

const createWrapper = (role = 'OWNER') => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  queryClient.setQueryData(['auth', 'me'], {
    user: { id: 'usr-1', email: 'owner@example.com' },
    memberships: [
      {
        id: 'mem-1',
        workspaceId: 'ws-test-123',
        userId: 'usr-1',
        role,
        workspace: { id: 'ws-test-123', name: 'Acme Agency' },
      },
    ],
  });
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  Wrapper.displayName = 'QueryClientWrapper';
  return Wrapper;
};

describe('BillingPage', () => {
  const mockPlansResponse = {
    plans: [
      {
        id: 'plan-solo',
        code: 'SOLO',
        name: 'Solo',
        monthlyPricePaise: 49900,
        annualPricePaise: 499000,
        seats: 1,
        isFounding: false,
      },
      {
        id: 'plan-studio',
        code: 'STUDIO',
        name: 'Studio',
        monthlyPricePaise: 99900,
        annualPricePaise: 999000,
        seats: 3,
        isFounding: false,
      },
      {
        id: 'plan-agency',
        code: 'AGENCY',
        name: 'Agency',
        monthlyPricePaise: 399900,
        annualPricePaise: 3999000,
        seats: 10,
        isFounding: false,
      },
      {
        id: 'plan-founding',
        code: 'AGENCY_FOUNDING',
        name: 'Agency (Founding 50)',
        monthlyPricePaise: 299900,
        annualPricePaise: 2999000,
        seats: 10,
        isFounding: true,
      },
    ],
    foundingAvailable: true,
  };

  const mockBillingResponse = {
    workspaceId: 'ws-test-123',
    trialEndsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    subscription: null,
  };

  const mockInvoicesResponse = [
    {
      id: 'inv-1',
      workspaceId: 'ws-test-123',
      invoiceNumber: 'INV-2026-00001',
      amountPaise: 49900,
      baseAmountPaise: 42288,
      gstAmountPaise: 7612,
      gstRate: 18,
      gstin: '27TESTGSTIN0001',
      status: 'PAID',
      createdAt: '2026-11-01T10:00:00Z',
      subscription: {
        plan: {
          name: 'Solo',
        },
      },
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchParams = new URLSearchParams();

    mockApiGet.mockImplementation((url: string) => {
      if (url.includes('billing/plans')) {
        return Promise.resolve(mockPlansResponse);
      }
      if (url.includes('billing/invoices')) {
        return Promise.resolve(mockInvoicesResponse);
      }
      if (url.endsWith('billing')) {
        return Promise.resolve(mockBillingResponse);
      }
      return Promise.resolve({});
    });
  });

  it('renders all 4 plans with correct monthly prices', async () => {
    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText('Choose Your Plan')).toBeInTheDocument();
    });

    expect(screen.getByTestId('card-plan-SOLO')).toBeInTheDocument();
    expect(screen.getByTestId('card-plan-STUDIO')).toBeInTheDocument();
    expect(screen.getByTestId('card-plan-AGENCY')).toBeInTheDocument();
    expect(screen.getByTestId('card-plan-AGENCY_FOUNDING')).toBeInTheDocument();

    const soloCard = screen.getByTestId('card-plan-SOLO');
    const studioCard = screen.getByTestId('card-plan-STUDIO');
    const agencyCard = screen.getByTestId('card-plan-AGENCY');
    const foundingCard = screen.getByTestId('card-plan-AGENCY_FOUNDING');

    expect(within(soloCard).getByText('₹499')).toBeInTheDocument();
    expect(within(studioCard).getByText('₹999')).toBeInTheDocument();
    expect(within(agencyCard).getByText('₹3,999')).toBeInTheDocument();
    expect(within(foundingCard).getByText('₹2,999')).toBeInTheDocument();
  });

  it('toggles to Annual billing and updates prices (2 months free)', async () => {
    const user = userEvent.setup();
    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText('Choose Your Plan')).toBeInTheDocument();
    });

    const annualButton = screen.getByRole('button', { name: /annual/i });
    await user.click(annualButton);

    // Annual prices (10x monthly)
    expect(screen.getByText('₹4,990')).toBeInTheDocument();
    expect(screen.getByText('₹9,990')).toBeInTheDocument();
    expect(screen.getByText('₹39,990')).toBeInTheDocument();
    expect(screen.getByText('₹29,990')).toBeInTheDocument();
  });

  it('disables founding plan card when foundingAvailable is false', async () => {
    mockApiGet.mockImplementation((url: string) => {
      if (url.includes('billing/plans')) {
        return Promise.resolve({
          ...mockPlansResponse,
          foundingAvailable: false,
        });
      }
      if (url.includes('billing/invoices')) {
        return Promise.resolve([]);
      }
      return Promise.resolve(mockBillingResponse);
    });

    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText('Sold Out')).toBeInTheDocument();
    });

    const soldOutButton = screen.getByRole('button', { name: /sold out/i });
    expect(soldOutButton).toBeDisabled();
  });

  it('renders payment processing banner when returning from Razorpay', async () => {
    mockSearchParams = new URLSearchParams('payment=processing');

    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(
        screen.getByTestId('banner-payment-processing'),
      ).toBeInTheDocument();
    });

    expect(
      screen.getByText('Payment processing — awaiting gateway confirmation'),
    ).toBeInTheDocument();
  });

  it('renders trial countdown banner when in trial', async () => {
    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByTestId('banner-trial')).toBeInTheDocument();
    });

    expect(
      screen.getByText(/14-Day Free Trial \(Agency Tier\)/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/remaining in your full-featured trial/i)).toBeInTheDocument();
  });

  it('renders invoice table with download link', async () => {
    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText('INV-2026-00001')).toBeInTheDocument();
    });

    const invoiceTable = screen.getByRole('table');
    expect(within(invoiceTable).getByText('Solo')).toBeInTheDocument();
    expect(within(invoiceTable).getByText('PAID')).toBeInTheDocument();
    const downloadLink = screen.getByRole('link', { name: /download pdf/i });
    expect(downloadLink).toHaveAttribute(
      'href',
      expect.stringContaining('/billing/invoices/inv-1/pdf'),
    );
  });

  it('opens cancel dialog for active subscriptions and confirms cancellation', async () => {
    const user = userEvent.setup();
    mockApiGet.mockImplementation((url: string) => {
      if (url.endsWith('billing')) {
        return Promise.resolve({
          workspaceId: 'ws-test-123',
          subscription: {
            id: 'sub-active',
            status: 'ACTIVE',
            billingInterval: 'MONTHLY',
            isFounding: false,
            currentPeriodEnd: '2026-12-01T00:00:00Z',
            plan: {
              code: 'STUDIO',
              name: 'Studio',
            },
          },
        });
      }
      if (url.includes('billing/plans')) {
        return Promise.resolve(mockPlansResponse);
      }
      if (url.includes('billing/invoices')) {
        return Promise.resolve(mockInvoicesResponse);
      }
      return Promise.resolve({});
    });

    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByTestId('banner-active')).toBeInTheDocument();
    });

    const cancelButton = screen.getByRole('button', {
      name: /cancel subscription/i,
    });
    await user.click(cancelButton);

    // Cancel modal appears
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Cancel Subscription?')).toBeInTheDocument();

    mockApiPost.mockResolvedValueOnce({ success: true });

    const confirmButton = screen.getByRole('button', {
      name: /confirm cancellation/i,
    });
    await user.click(confirmButton);

    expect(mockApiPost).toHaveBeenCalledWith(
      'workspaces/ws-test-123/billing/cancel',
      { cancelAtPeriodEnd: true },
    );
  });

  it('shows cancelling banner, hides Cancel button, and shows "Ends on" text when cancelAtPeriodEnd is true on ACTIVE', async () => {
    const periodEndIso = '2026-12-31T00:00:00Z';
    const expectedDate = new Date(periodEndIso).toLocaleDateString();

    mockApiGet.mockImplementation((url: string) => {
      if (url.endsWith('billing')) {
        return Promise.resolve({
          workspaceId: 'ws-test-123',
          subscription: {
            id: 'sub-cancelling',
            status: 'ACTIVE',
            billingInterval: 'MONTHLY',
            isFounding: false,
            cancelAtPeriodEnd: true,
            currentPeriodEnd: periodEndIso,
            plan: {
              code: 'STUDIO',
              name: 'Studio',
            },
          },
        });
      }
      if (url.includes('billing/plans')) {
        return Promise.resolve(mockPlansResponse);
      }
      if (url.includes('billing/invoices')) {
        return Promise.resolve(mockInvoicesResponse);
      }
      return Promise.resolve({});
    });

    render(<BillingPage />, { wrapper: createWrapper() });

    const activeBanner = await screen.findByTestId('banner-active');
    const cancellingBanner = screen.getByTestId('banner-cancelling');

    expect(activeBanner).toBeInTheDocument();
    expect(cancellingBanner).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /cancel subscription/i }),
    ).not.toBeInTheDocument();
    expect(
      within(activeBanner).getByText(`Billed monthly • Ends on ${expectedDate}`),
    ).toBeInTheDocument();
    expect(within(activeBanner).queryByText(/Renews on/i)).not.toBeInTheDocument();
    expect(
      within(cancellingBanner).getByText('Subscription Cancelling'),
    ).toBeInTheDocument();
    expect(
      within(cancellingBanner).getByText(
        new RegExp(expectedDate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      ),
    ).toBeInTheDocument();
    expect(
      within(cancellingBanner).getByText(/access is retained until/i),
    ).toBeInTheDocument();
    expect(
      within(cancellingBanner).getByText(/no further charges/i),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('banner-cancelled')).not.toBeInTheDocument();
  });

  it('shows cancelling banner when cancelAtPeriodEnd is true on PAST_DUE without showing CANCELLED banner', async () => {
    const periodEndIso = '2026-12-31T00:00:00Z';

    mockApiGet.mockImplementation((url: string) => {
      if (url.endsWith('billing')) {
        return Promise.resolve({
          workspaceId: 'ws-test-123',
          subscription: {
            id: 'sub-past-due-cancelling',
            status: 'PAST_DUE',
            billingInterval: 'MONTHLY',
            isFounding: false,
            cancelAtPeriodEnd: true,
            currentPeriodEnd: periodEndIso,
            plan: {
              code: 'STUDIO',
              name: 'Studio',
            },
          },
        });
      }
      if (url.includes('billing/plans')) {
        return Promise.resolve(mockPlansResponse);
      }
      if (url.includes('billing/invoices')) {
        return Promise.resolve(mockInvoicesResponse);
      }
      return Promise.resolve({});
    });

    render(<BillingPage />, { wrapper: createWrapper() });

    expect(await screen.findByTestId('banner-cancelling')).toBeInTheDocument();
    expect(screen.getByTestId('banner-readonly')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /cancel subscription/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('banner-cancelled')).not.toBeInTheDocument();
  });

  it('keeps existing CANCELLED banner unchanged without showing banner-cancelling', async () => {
    mockApiGet.mockImplementation((url: string) => {
      if (url.endsWith('billing')) {
        return Promise.resolve({
          workspaceId: 'ws-test-123',
          subscription: {
            id: 'sub-cancelled',
            status: 'CANCELLED',
            billingInterval: 'MONTHLY',
            isFounding: false,
            cancelAtPeriodEnd: true,
            currentPeriodEnd: '2026-12-31T00:00:00Z',
            plan: {
              code: 'STUDIO',
              name: 'Studio',
            },
          },
        });
      }
      if (url.includes('billing/plans')) {
        return Promise.resolve(mockPlansResponse);
      }
      if (url.includes('billing/invoices')) {
        return Promise.resolve(mockInvoicesResponse);
      }
      return Promise.resolve({});
    });

    render(<BillingPage />, { wrapper: createWrapper() });

    expect(await screen.findByTestId('banner-cancelled')).toBeInTheDocument();
    expect(screen.queryByTestId('banner-cancelling')).not.toBeInTheDocument();
  });

  it('renders specific error message when subscribe call fails', async () => {
    const user = userEvent.setup();
    const { ApiError } = await import('../../../lib/api/client');
    mockApiPost.mockRejectedValueOnce(
      new ApiError(
        400,
        {
          error: {
            code: 'BAD_REQUEST',
            message: 'Unable to initiate checkout session for selected plan',
          },
        },
        'Unable to initiate checkout session for selected plan',
      ),
    );

    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByText('Choose Your Plan')).toBeInTheDocument();
    });

    const soloCard = screen.getByTestId('card-plan-SOLO');
    const subscribeButton = within(soloCard).getByRole('button', {
      name: /subscribe/i,
    });
    await user.click(subscribeButton);

    await waitFor(() => {
      expect(
        screen.getByText('Unable to initiate checkout session for selected plan'),
      ).toBeInTheDocument();
    });
  });

  it('renders specific error message when cancel subscription fails', async () => {
    const user = userEvent.setup();
    const { ApiError } = await import('../../../lib/api/client');
    mockApiGet.mockImplementation((url: string) => {
      if (url.endsWith('billing')) {
        return Promise.resolve({
          workspaceId: 'ws-test-123',
          subscription: {
            id: 'sub-active',
            status: 'ACTIVE',
            billingInterval: 'MONTHLY',
            isFounding: false,
            currentPeriodEnd: '2026-12-01T00:00:00Z',
            plan: {
              code: 'STUDIO',
              name: 'Studio',
            },
          },
        });
      }
      if (url.includes('billing/plans')) {
        return Promise.resolve(mockPlansResponse);
      }
      if (url.includes('billing/invoices')) {
        return Promise.resolve(mockInvoicesResponse);
      }
      return Promise.resolve({});
    });

    render(<BillingPage />, { wrapper: createWrapper() });

    await waitFor(() => {
      expect(screen.getByTestId('banner-active')).toBeInTheDocument();
    });

    const cancelButton = screen.getByRole('button', {
      name: /cancel subscription/i,
    });
    await user.click(cancelButton);

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Cancel Subscription?')).toBeInTheDocument();

    mockApiPost.mockRejectedValueOnce(
      new ApiError(
        400,
        {
          error: {
            code: 'BAD_REQUEST',
            message: 'Subscription cancellation failed due to pending invoice',
          },
        },
        'Subscription cancellation failed due to pending invoice',
      ),
    );

    const confirmButton = screen.getByRole('button', {
      name: /confirm cancellation/i,
    });
    await user.click(confirmButton);

    await waitFor(() => {
      expect(
        screen.getByText('Subscription cancellation failed due to pending invoice'),
      ).toBeInTheDocument();
    });
  });

  it('renders Access Denied state for CLIENT_APPROVER without querying billing', async () => {
    render(<BillingPage />, { wrapper: createWrapper('CLIENT_APPROVER') });

    expect(await screen.findByRole('heading', { name: 'Access Denied' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'You do not have permission to view billing information for this workspace.',
      ),
    ).toBeInTheDocument();
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('renders Access Denied state for VIEWER without querying billing', async () => {
    render(<BillingPage />, { wrapper: createWrapper('VIEWER') });

    expect(await screen.findByRole('heading', { name: 'Access Denied' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'You do not have permission to view billing information for this workspace.',
      ),
    ).toBeInTheDocument();
    expect(mockApiGet).not.toHaveBeenCalled();
  });
});
