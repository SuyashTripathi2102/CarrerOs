import { render, screen } from '@testing-library/react';
import { FreshnessBadge } from '@/components/freshness-badge';

/**
 * The freshness badge renders the API's state in plain words, plus the API's
 * own last-seen text. It computes nothing, and renders nothing for a missing or
 * unknown state.
 */
describe('FreshnessBadge', () => {
  it.each([
    ['RECENTLY_SEEN', 'Recently seen', 'not that the employer is still accepting applications'],
    ['UNVERIFIED', 'Not recently verified', 'check the posting before you apply'],
    ['CLOSED', 'Removed from source', 'no longer lists this job'],
    ['EXPIRED', 'Marked expired by source', 'marked this job as closed'],
  ])('%s: shows "%s" and explains it, never the internal name', (state, label, explains) => {
    render(<FreshnessBadge freshness={state} lastSeenLabel="last seen 5 days ago" />);

    const badge = screen.getByTestId('freshness-badge');
    expect(badge).toHaveTextContent(label);
    expect(badge).toHaveTextContent('last seen 5 days ago');
    expect(badge).not.toHaveTextContent(state);
    expect(badge).toHaveAttribute('title', expect.stringContaining(explains));
    expect(badge).toHaveAttribute('aria-label', expect.stringContaining(label));
  });

  it('shows the state alone when the API sends no last-seen text', () => {
    render(<FreshnessBadge freshness="UNVERIFIED" />);
    const badge = screen.getByTestId('freshness-badge');
    expect(badge).toHaveTextContent('Not recently verified');
    expect(badge).not.toHaveTextContent('last seen');
  });

  it('ignores a blank last-seen text', () => {
    render(<FreshnessBadge freshness="RECENTLY_SEEN" lastSeenLabel="   " />);
    expect(screen.getByTestId('freshness-badge')).toHaveTextContent(/^Recently seen$/);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['unknown', 'DRAFT'],
    ['an inherited property name', 'toString'],
  ])('renders nothing for a %s state', (_label, value) => {
    const { container } = render(<FreshnessBadge freshness={value} lastSeenLabel="last seen 2 h ago" />);
    expect(container).toBeEmptyDOMElement();
  });
});
