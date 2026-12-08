import { render, screen } from '@testing-library/react';
import TermsPage from './page';
import { describe, it, expect } from 'vitest';

describe('TermsPage', () => {
  it('renders published effective date, 11.3 hedge without lawyer flag, and no draft markers', () => {
    const { container } = render(<TermsPage />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'Agency OS — Terms of Service' }),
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
      screen.getByRole('heading', { level: 2, name: '1. The service' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/you may qualify as a "consumer" under the Consumer Protection Act, 2019/i),
    ).toBeInTheDocument();

    const text = container.textContent ?? '';
    expect(text).not.toMatch(/draft|hostinger|\[effective date\]|\[last updated\]|\[to confirm\]|\[lawyer/i);
  });

  it('contains the exact operator line Gadmale Technologies', () => {
    render(<TermsPage />);

    expect(screen.getAllByText(/Gadmale Technologies/i).length).toBeGreaterThan(0);
  });

  it('contains the exact string 7 days in the refund summary', () => {
    render(<TermsPage />);

    expect(screen.getAllByText(/7 days/i).length).toBeGreaterThan(0);
  });

  it('contains the correct annual subscription prices matching billing config', () => {
    render(<TermsPage />);

    expect(screen.getByText(/Solo ₹4,990\/year/i)).toBeInTheDocument();
    expect(screen.getByText(/Studio ₹9,990\/year/i)).toBeInTheDocument();
    expect(screen.getByText(/Agency ₹39,990\/year/i)).toBeInTheDocument();
    expect(screen.getAllByText(/₹29,990\/year/i)).toHaveLength(2);
  });
});
