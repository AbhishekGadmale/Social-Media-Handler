import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MetaProvider } from './meta.provider';
import { ProviderApiError } from '../core/errors/index';

describe('MetaProvider OAuth', () => {
  let provider: MetaProvider;
  
  beforeEach(() => {
    provider = new MetaProvider();
    process.env.META_CLIENT_ID = 'test_client';
    process.env.META_CLIENT_SECRET = 'test_secret';
    global.fetch = vi.fn();
  });

  describe('AUTH', () => {
    it('generates an authorization url with expected scopes', () => {
      const url = provider.getAuthorizationUrl({
        workspaceId: '123',
        redirectUri: 'http://localhost/callback',
        state: 'my_state',
      });
  
      expect(url).toContain('https://www.facebook.com/v20.0/dialog/oauth');
      expect(url).toContain('client_id=test_client');
      expect(url).toContain('redirect_uri=http%3A%2F%2Flocalhost%2Fcallback');
      expect(url).toContain('state=my_state');
      expect(url).toContain('scope=pages_show_list%2Cpages_read_engagement%2Cpages_manage_posts%2Cinstagram_basic%2Cinstagram_content_publish%2Cbusiness_management');
      expect(url).toContain('response_type=code');
      // Secret never appears
      expect(url).not.toContain('test_secret');
    });

    it('fails safely if client id missing', () => {
      delete process.env.META_CLIENT_ID;
      expect(() => provider.getAuthorizationUrl({ workspaceId: '1', redirectUri: 'x', state: 'y' }))
        .toThrow('META_CLIENT_ID is not configured');
    });
  });

  describe('TOKEN', () => {
    it('code exchange success (short-lived then long-lived)', async () => {
      // Mock short-lived exchange
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'short_token' }),
      });
      // Mock long-lived exchange
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'long_token', expires_in: 3600 }),
      });

      const creds = await provider.exchangeAuthorizationCode({
        code: 'valid_code',
        redirectUri: 'http://cb',
      });

      expect(creds.accessToken).toBe('long_token');
      expect(creds.expiresAt).toBeDefined();
      expect(creds.scopes).toContain('pages_manage_posts');
    });

    it('malformed code exchange rejected safely', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: { message: 'Invalid code' } }),
      });

      await expect(provider.exchangeAuthorizationCode({
        code: 'invalid_code',
        redirectUri: 'http://cb',
      })).rejects.toThrow(ProviderApiError);
    });

    it('long-lived exchange failure handled', async () => {
      // Mock short-lived exchange
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'short_token' }),
      });
      // Mock long-lived exchange failure
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: { message: 'App secret invalid' } }),
      });

      await expect(provider.exchangeAuthorizationCode({
        code: 'valid_code',
        redirectUri: 'http://cb',
      })).rejects.toThrow('Failed to exchange for long-lived token: App secret invalid');
    });
  });

  describe('PAGES & INSTAGRAM', () => {
    it('discovers multiple accounts with proper ids and providers', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              id: 'page1',
              name: 'FB Page 1',
              access_token: 'page1_token',
              picture: { data: { url: 'pic1' } }
            },
            {
              id: 'page2',
              name: 'FB Page 2',
              access_token: 'page2_token',
              picture: { data: { url: 'pic2' } },
              instagram_business_account: {
                id: 'ig1',
                name: 'IG Name',
                username: 'ig_user',
                profile_picture_url: 'ig_pic'
              }
            }
          ]
        }),
      });

      const profiles = await provider.getProfiles({ accessToken: 'long_token', scopes: ['pages_manage_posts'] });
      
      // Should result in THREE profiles (Page 1, Page 2, IG 1)
      expect(profiles).toHaveLength(3);

      expect(profiles[0].profile.id).toBe('page1');
      expect(profiles[0].profile.provider).toBe('FACEBOOK');
      expect(profiles[0].credentials?.accessToken).toBe('page1_token');

      expect(profiles[1].profile.id).toBe('page2');
      expect(profiles[1].profile.provider).toBe('FACEBOOK');
      
      expect(profiles[2].profile.id).toBe('ig1');
      expect(profiles[2].profile.provider).toBe('INSTAGRAM');
      expect(profiles[2].credentials?.accessToken).toBe('page2_token'); // Uses page2's token!
    });

    it('handles empty Page list safely', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [] }),
      });

      const profiles = await provider.getProfiles({ accessToken: 'long_token' });
      expect(profiles).toHaveLength(0);
    });

    it('skips pages missing credentials safely', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { id: 'page1', name: 'FB Page 1' }, // Missing token
            { id: 'page2', name: 'FB Page 2', access_token: 'valid' }
          ]
        }),
      });

      const profiles = await provider.getProfiles({ accessToken: 'long_token' });
      expect(profiles).toHaveLength(1);
      expect(profiles[0].profile.id).toBe('page2');
    });
  });

  describe('PAGINATION', () => {
    it('discovers profiles across multiple pages', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [
              { id: 'page1', name: 'Page 1', access_token: 'tok1' }
            ],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc&access_token=long_token' }
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [
              { id: 'page2', name: 'Page 2', access_token: 'tok2' }
            ],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=def&access_token=long_token' }
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [
              { id: 'page3', name: 'Page 3', access_token: 'tok3' }
            ]
          }),
        });

      const profiles = await provider.getProfiles({ accessToken: 'long_token', scopes: [] });
      expect(profiles).toHaveLength(3);
      expect(profiles[0].profile.id).toBe('page1');
      expect(profiles[1].profile.id).toBe('page2');
      expect(profiles[2].profile.id).toBe('page3');

      // Assert redirect: 'error' was passed
      const fetchCalls = (global.fetch as any).mock.calls;
      expect(fetchCalls[0][1].redirect).toBe('error');
    });

    it('rejects external/SSRF URLs in paging.next', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
          paging: { next: 'https://evil.com/accounts' }
        }),
      });

      await expect(provider.getProfiles({ accessToken: 'long_token', scopes: [] }))
        .rejects.toThrow('Invalid pagination URL');
    });

    it('detects and aborts pagination loops', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=loop&access_token=long_token' }
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'page2', name: 'Page 2', access_token: 'tok2' }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=loop&access_token=long_token' }
          }),
        });

      await expect(provider.getProfiles({ accessToken: 'long_token', scopes: [] }))
        .rejects.toThrow('Pagination loop detected');
    });

    it('respects maximum page limits', async () => {
      (global.fetch as any).mockImplementation((url: string) => {
        const u = new URL(url);
        const count = u.searchParams.get('c') ? parseInt(u.searchParams.get('c')!) : 1;
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: [{ id: `page${count}`, name: `Page ${count}`, access_token: `tok${count}` }],
            paging: { next: `https://graph.facebook.com/v20.0/me/accounts?c=${count + 1}&access_token=long_token` }
          })
        });
      });

      await expect(provider.getProfiles({ accessToken: 'long_token', scopes: [] }))
        .rejects.toThrow('Maximum pagination limit reached');
    });

    it('deduplicates profiles by external id', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [
              { id: 'page1', name: 'Page 1', access_token: 'tok1' }
            ],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc&access_token=long_token' }
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [
              { id: 'page1', name: 'Page 1 Updated', access_token: 'tok1' },
              { id: 'page2', name: 'Page 2', access_token: 'tok2' }
            ]
          }),
        });

      const profiles = await provider.getProfiles({ accessToken: 'long_token', scopes: [] });
      expect(profiles).toHaveLength(2);
      expect(profiles[0].profile.name).toBe('Page 1');
    });

    it('fails the entire request if a later page fails', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc&access_token=long_token' }
          }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          json: async () => ({ error: { message: 'Graph failed' } })
        });

      await expect(provider.getProfiles({ accessToken: 'long_token', scopes: [] }))
        .rejects.toThrow('Failed to fetch user accounts: Graph failed');
    });

    it('runtime SocialProfile object contains no accessToken or refreshToken', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }]
        })
      });

      const profiles = await provider.getProfiles({ accessToken: 'long_token', scopes: [] });
      const p = profiles[0].profile as any;
      expect(p.accessToken).toBeUndefined();
      expect(p.access_token).toBeUndefined();
      expect(p.refreshToken).toBeUndefined();
      expect(p.paging).toBeUndefined();
    });

    it('discovers Instagram accounts from later pages', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc&access_token=long_token' }
          })
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{
              id: 'page2', name: 'Page 2', access_token: 'tok2',
              instagram_business_account: { id: 'ig1', name: 'IG1', username: 'ig1', profile_picture_url: 'pic' }
            }]
          })
        });

      const profiles = await provider.getProfiles({ accessToken: 'long_token', scopes: [] });
      expect(profiles).toHaveLength(3); // page1, page2, ig1
      expect(profiles[2].profile.id).toBe('ig1');
    });

    it('deduplicates Instagram profiles by external id', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{
              id: 'page1', name: 'Page 1', access_token: 'tok1',
              instagram_business_account: { id: 'ig1', name: 'IG1', username: 'ig1', profile_picture_url: 'pic' }
            }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc&access_token=long_token' }
          })
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{
              id: 'page2', name: 'Page 2', access_token: 'tok2',
              instagram_business_account: { id: 'ig1', name: 'IG1', username: 'ig1', profile_picture_url: 'pic' }
            }]
          })
        });

      const profiles = await provider.getProfiles({ accessToken: 'long_token', scopes: [] });
      expect(profiles).toHaveLength(3); // page1, ig1, page2
      const igProfiles = profiles.filter(p => p.profile.provider === 'INSTAGRAM');
      expect(igProfiles).toHaveLength(1);
    });

    it('rejects first-page missing data', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({})
      });
      await expect(provider.getProfiles({ accessToken: 'tok', scopes: [] }))
        .rejects.toThrow('Malformed Meta response: data is missing or not an array');
    });

    it('rejects second-page missing data', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: '1', name: 'N', access_token: 'T' }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc' }
          })
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({})
        });
      await expect(provider.getProfiles({ accessToken: 'tok', scopes: [] }))
        .rejects.toThrow('Malformed Meta response: data is missing or not an array');
    });

    it('rejects data non-array', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: 'not-an-array' })
      });
      await expect(provider.getProfiles({ accessToken: 'tok', scopes: [] }))
        .rejects.toThrow('Malformed Meta response: data is missing or not an array');
    });

    it('rejects paging non-object', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [], paging: 'not-an-object' })
      });
      await expect(provider.getProfiles({ accessToken: 'tok', scopes: [] }))
        .rejects.toThrow('Malformed Meta response: paging is not an object');
    });

    it('rejects paging.next non-string', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [], paging: { next: 123 } })
      });
      await expect(provider.getProfiles({ accessToken: 'tok', scopes: [] }))
        .rejects.toThrow('Malformed Meta response: paging.next is not a string');
    });

    it('valid page without paging succeeds normally', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: '1', name: 'N', access_token: 'T' }] })
      });
      const profiles = await provider.getProfiles({ accessToken: 'tok', scopes: [] });
      expect(profiles).toHaveLength(1);
    });

    it('rejects malformed second-page response', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc&access_token=long_token' }
          })
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          json: async () => ({ error: { message: 'Bad request' } })
        });

      await expect(provider.getProfiles({ accessToken: 'long_token', scopes: [] }))
        .rejects.toThrow('Failed to fetch user accounts: Bad request');
    });

    it('rejects malformed paging.next URL safely', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
          paging: { next: 'not-a-url' }
        })
      });

      await expect(provider.getProfiles({ accessToken: 'long_token', scopes: [] }))
        .rejects.toThrow('Invalid pagination URL format');
    });

    it('token-bearing paging.next does not appear in error text', async () => {
      (global.fetch as any)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
            paging: { next: 'https://graph.facebook.com/v20.0/me/accounts?cursor=abc&access_token=secret_token' }
          })
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          json: async () => ({ error: { message: 'Graph failed with token secret_token' } })
        });

      await expect(provider.getProfiles({ accessToken: 'secret_token', scopes: [] }))
        .rejects.toThrow('Failed to fetch user accounts: Graph failed with token ***');
    });
  });

  describe('CAPABILITIES', () => {
    it('Facebook POST_PUBLISH with verified permissions', async () => {
      const caps = await provider.getCapabilities({
        provider: 'FACEBOOK',
        grantedScopes: ['pages_manage_posts', 'pages_read_engagement'],
      });
      expect(caps).toContain('POST_PUBLISH');
      expect(caps).toContain('ACCOUNT_READ');
    });

    it('Facebook missing permission -> no POST_PUBLISH', async () => {
      const caps = await provider.getCapabilities({
        provider: 'FACEBOOK',
        grantedScopes: ['pages_read_engagement'],
      });
      expect(caps).not.toContain('POST_PUBLISH');
    });

    it('Instagram POST_PUBLISH with verified permissions', async () => {
      const caps = await provider.getCapabilities({
        provider: 'INSTAGRAM',
        grantedScopes: ['instagram_content_publish'],
      });
      expect(caps).toContain('POST_PUBLISH');
    });
  });
  describe('revokeToken', () => {
    it('calls DELETE /me/permissions with Bearer token on Meta Graph API', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });

      await provider.revokeToken({ accessToken: 'meta_user_token_123', scopes: [] });

      expect(global.fetch).toHaveBeenCalledWith(
        'https://graph.facebook.com/v20.0/me/permissions',
        expect.objectContaining({
          method: 'DELETE',
          headers: expect.objectContaining({
            Authorization: 'Bearer meta_user_token_123',
          }),
        }),
      );
    });

    it('throws ProviderApiError with sanitized error message on failed revoke', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => 'Invalid token: meta_user_token_123',
      });

      await expect(
        provider.revokeToken({ accessToken: 'meta_user_token_123', scopes: [] }),
      ).rejects.toThrow('Failed to revoke Meta permissions: Invalid token: ***');
    });

    it('gracefully no-ops if accessToken is missing', async () => {
      await provider.revokeToken({ accessToken: '', scopes: [] });
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('fetchWithTimeout GET retry', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries GET requests up to 3 attempts (500ms, 1000ms backoff) and succeeds on 3rd attempt', async () => {
      vi.useFakeTimers();

      (global.fetch as any)
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            data: [{ id: 'page1', name: 'Page 1', access_token: 'tok1' }],
          }),
        });

      const promise = provider.getProfiles({
        accessToken: 'long_token',
        scopes: [],
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(499);
      expect(global.fetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(global.fetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(999);
      expect(global.fetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      const profiles = await promise;

      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(profiles).toHaveLength(1);
      expect(profiles[0].profile.id).toBe('page1');
    });

    it('treats absent options.method as GET and retries on network failure', async () => {
      vi.useFakeTimers();
      const mockResponse = { ok: true, status: 200 };

      (global.fetch as any)
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(mockResponse);

      const promise = (provider as any).fetchWithTimeout(
        'https://graph.facebook.com/v20.0/me',
        {},
      );

      await vi.advanceTimersByTimeAsync(1500);
      const response = await promise;

      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(response).toBe(mockResponse);
    });

    it('throws exact ProviderApiError (message + status 0) after 3 failed GET attempts', async () => {
      vi.useFakeTimers();

      (global.fetch as any).mockRejectedValue(new TypeError('fetch failed'));

      const promise = provider.getProfiles({
        accessToken: 'long_token',
        scopes: [],
      });
      const expectation = expect(promise).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ProviderApiError);
        const apiErr = err as ProviderApiError;
        expect(apiErr.statusCode).toBe(0);
        expect(apiErr.message).toBe(
          'Network error during Meta API request: fetch failed',
        );
        return true;
      });

      await vi.advanceTimersByTimeAsync(1500);
      await expectation;

      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('does not retry POST requests on network failure (exactly 1 attempt)', async () => {
      const fbProvider = new MetaProvider('facebook');
      (global.fetch as any).mockRejectedValue(new TypeError('fetch failed'));

      const result = await fbProvider.publish(
        { accessToken: 'page_tok' },
        {
          attemptId: 'att-1',
          targetId: 'var-1',
          workspaceId: 'ws-1',
          externalAccountId: 'page-1',
          content: 'Hello',
          providerOptions: {},
        },
        undefined,
        {
          onRemotePrepared: vi.fn().mockResolvedValue(undefined),
          beforeFinalMutation: vi.fn().mockResolvedValue(undefined),
        },
      );

      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.failureCode).toBe('NETWORK_ERROR');
      }

      (global.fetch as any).mockClear();
      await expect(
        (provider as any).fetchWithTimeout(
          'https://graph.facebook.com/v20.0/page-1/feed',
          { method: 'POST' },
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ProviderApiError);
        expect((err as ProviderApiError).statusCode).toBe(0);
        return true;
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('does not retry DELETE requests on network failure (exactly 1 attempt)', async () => {
      (global.fetch as any).mockRejectedValue(new TypeError('fetch failed'));

      await expect(
        provider.revokeToken({ accessToken: 'tok_123', scopes: [] }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ProviderApiError);
        expect((err as ProviderApiError).statusCode).toBe(0);
        return true;
      });

      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('does not retry GET requests when Meta returns an HTTP 4xx response (exactly 1 attempt)', async () => {
      (global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: { message: 'Invalid OAuth code' } }),
      });

      await expect(
        provider.exchangeAuthorizationCode({
          code: 'bad_code',
          redirectUri: 'http://localhost/cb',
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ProviderApiError);
        expect((err as ProviderApiError).statusCode).toBe(400);
        return true;
      });

      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('uses a fresh non-aborted AbortSignal on each GET retry attempt', async () => {
      vi.useFakeTimers();

      const seenSignals: AbortSignal[] = [];
      (global.fetch as any)
        .mockImplementationOnce((_url: string, init: RequestInit) => {
          seenSignals.push(init.signal as AbortSignal);
          return Promise.reject(new DOMException('Aborted', 'AbortError'));
        })
        .mockImplementationOnce((_url: string, init: RequestInit) => {
          seenSignals.push(init.signal as AbortSignal);
          return Promise.resolve({ ok: true, status: 200 });
        });

      const promise = (provider as any).fetchWithTimeout(
        'https://graph.facebook.com/v20.0/me',
        { method: 'GET' },
      );

      await vi.advanceTimersByTimeAsync(500);
      const response = await promise;

      expect(response).toEqual({ ok: true, status: 200 });
      expect(seenSignals).toHaveLength(2);
      expect(seenSignals[0]).not.toBe(seenSignals[1]);
      expect(seenSignals[1].aborted).toBe(false);
    });
  });
});
