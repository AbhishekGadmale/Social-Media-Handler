import { render, screen } from '@testing-library/react';
import PrivacyPage from './page';
import { describe, it, expect } from 'vitest';

describe('PrivacyPage', () => {
  it('renders published effective date, Getwebup hosting, grievance-first 12.3, and no draft markers', () => {
    const { container } = render(<PrivacyPage />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'Agency OS — Privacy Policy' }),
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
      screen.getByRole('heading', { level: 2, name: '1. Who we are and what this policy covers' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Getwebup VPS \(Noida, India\)/)).toBeInTheDocument();
    expect(
      screen.getByText(/raise your grievance with us first at hello@gadmaletechnologies\.com/i),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/13 May 2027/).length).toBeGreaterThan(0);
    expect(
      screen.getByText(/30 days read-only\/export grace period after cancellation/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Indian cookie banner does not satisfy GDPR\./i),
    ).toBeInTheDocument();

    const text = container.textContent ?? '';
    expect(text).not.toMatch(/draft|hostinger|\[effective date\]|\[last updated\]|\[to confirm\]|\[lawyer/i);
  });
});
