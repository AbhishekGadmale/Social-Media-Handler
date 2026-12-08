import { render, screen } from '@testing-library/react';
import RefundCancellationPage from './page';
import { describe, it, expect } from 'vitest';

describe('RefundCancellationPage', () => {
  it('renders published effective date, first heading, and no draft markers', () => {
    const { container } = render(<RefundCancellationPage />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'Agency OS — Refund & Cancellation Policy' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Effective 8 December 2026. Last updated 8 December 2026.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Not legal advice; reviewed against Indian law by Muse (not a lawyer). Effective 8 December 2026.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 2, name: '1. Free trial — no charge, no refund needed' }),
    ).toBeInTheDocument();

    const text = container.textContent ?? '';
    expect(text).not.toMatch(/draft|hostinger|\[effective date\]|\[last updated\]|\[to confirm\]|\[lawyer/i);
  });
});
