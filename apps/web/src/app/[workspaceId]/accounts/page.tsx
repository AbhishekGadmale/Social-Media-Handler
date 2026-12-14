"use client";

import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Suspense, useState } from "react";
import { accountQueries } from "../../../lib/query/accounts";
import { authQueries } from "../../../lib/query/auth";
import { clientQueries, clientMutations } from "../../../lib/query/clients";
import { canManageAccounts, canViewClients } from "../../../lib/permissions";
import { AccountCard } from "../../../components/account-card";
import { ApiError, api } from "../../../lib/api/client";
import { AlertCircle, RefreshCw, Link as LinkIcon, Plus } from "lucide-react";
import { Button } from "../../../components/ui/button";

function AccountsConflictBanner({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlError = searchParams?.get("error");
  const [dismissedError, setDismissedError] = useState<string | null>(null);

  if (
    urlError !== "account_already_connected" ||
    dismissedError === "account_already_connected"
  ) {
    return null;
  }

  return (
    <div
      role="alert"
      className="mb-6 flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800"
    >
      <div className="flex items-start gap-3">
        <AlertCircle
          className="mt-0.5 h-5 w-5 shrink-0 text-red-600"
          aria-hidden="true"
        />
        <div>
          <p className="font-semibold text-red-900">
            Account already connected
          </p>
          <p className="mt-1 text-red-700">
            This social account is already connected to another workspace.
            Disconnect it there first, or choose a different account.
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => {
          setDismissedError("account_already_connected");
          router.replace(`/${workspaceId}/accounts`);
        }}
        className="shrink-0 rounded-md px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
        aria-label="Dismiss alert"
      >
        Dismiss
      </button>
    </div>
  );
}

export default function AccountsPage() {
  const params = useParams();
  const queryClient = useQueryClient();
  const workspaceId = params.workspaceId as string;

  const { data: authData } = useQuery({
    ...authQueries.me(),
    staleTime: Infinity,
  });
  const currentMembership = authData?.memberships?.find(
    (m) => m.workspaceId === workspaceId,
  );
  const currentRole = currentMembership?.role;
  const canManage = canManageAccounts(currentRole);
  const canSeeClients = canViewClients(currentRole);

  const [isConnectingYt, setIsConnectingYt] = useState(false);
  const [isConnectingLi, setIsConnectingLi] = useState(false);
  const [isConnectingFb, setIsConnectingFb] = useState(false);
  const [isConnectingIg, setIsConnectingIg] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [selectedFilterClient, setSelectedFilterClient] =
    useState<string>("ALL");

  const { data, isLoading, isError, error, refetch } = useQuery(
    accountQueries.list(workspaceId),
  );

  const { data: clientsData } = useQuery({
    ...clientQueries.list(workspaceId),
    enabled: !!workspaceId && canSeeClients,
  });

  const clients = clientsData?.clients || [];

  const assignClientMutation = useMutation({
    mutationFn: ({
      accountId,
      clientId,
    }: {
      accountId: string;
      clientId: string | null;
    }) => clientMutations.assignAccountClient(workspaceId, accountId, clientId),
    onSuccess: () => {
      refetch();
      queryClient.invalidateQueries({
        queryKey: clientQueries.list(workspaceId).queryKey,
      });
    },
  });

  const accounts = data?.accounts || [];
  const filteredAccounts = accounts.filter((account) => {
    if (selectedFilterClient === "ALL") return true;
    if (selectedFilterClient === "UNASSIGNED") return !account.clientId;
    return account.clientId === selectedFilterClient;
  });
  const hasYoutube = accounts.some(
    (a) => a.provider === "YOUTUBE" && a.status !== "DISCONNECTED",
  );
  const hasLinkedin = accounts.some(
    (a) => a.provider === "LINKEDIN" && a.status !== "DISCONNECTED",
  );
  const hasFacebook = accounts.some(
    (a) => a.provider === "FACEBOOK" && a.status !== "DISCONNECTED",
  );
  const hasInstagram = accounts.some(
    (a) => a.provider === "INSTAGRAM" && a.status !== "DISCONNECTED",
  );

  const handleConnectYoutube = async () => {
    try {
      setIsConnectingYt(true);
      setConnectError(null);
      const res = await api.post<{ url: string }>(
        `workspaces/${workspaceId}/oauth/youtube/connect?scopes=${encodeURIComponent("https://www.googleapis.com/auth/youtube.upload")}`,
      );
      if (res.url) {
        window.location.href = res.url;
      } else {
        throw new Error("No authorization URL returned");
      }
    } catch {
      setConnectError(
        "Failed to initiate YouTube connection. Please try again.",
      );
      setIsConnectingYt(false);
    }
  };

  const handleConnectLinkedin = async () => {
    try {
      setIsConnectingLi(true);
      setConnectError(null);
      const res = await api.post<{ url: string }>(
        `workspaces/${workspaceId}/oauth/linkedin/connect?scopes=w_member_social`,
      );
      if (res.url) {
        window.location.href = res.url;
      } else {
        throw new Error("No authorization URL returned");
      }
    } catch {
      setConnectError(
        "Failed to initiate LinkedIn connection. Please try again.",
      );
      setIsConnectingLi(false);
    }
  };

  const handleConnectFacebook = async () => {
    try {
      setIsConnectingFb(true);
      setConnectError(null);
      const res = await api.post<{ url: string }>(
        `workspaces/${workspaceId}/oauth/facebook/connect`,
      );
      if (res.url) {
        window.location.href = res.url;
      } else {
        throw new Error("No authorization URL returned");
      }
    } catch {
      setConnectError(
        "Failed to initiate Facebook connection. Please try again.",
      );
      setIsConnectingFb(false);
    }
  };

  const handleConnectInstagram = async () => {
    try {
      setIsConnectingIg(true);
      setConnectError(null);
      const res = await api.post<{ url: string }>(
        `workspaces/${workspaceId}/oauth/instagram/connect`,
      );
      if (res.url) {
        window.location.href = res.url;
      } else {
        throw new Error("No authorization URL returned");
      }
    } catch {
      setConnectError(
        "Failed to initiate Instagram connection. Please try again.",
      );
      setIsConnectingIg(false);
    }
  };

  return (
    <div className="p-8 max-w-5xl mx-auto">
      <div className="mb-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            Connected Accounts
          </h1>
          <p className="mt-2 text-sm text-gray-600">
            Manage social media accounts connected to this workspace.
          </p>
        </div>

        {!isLoading && !isError && accounts.length > 0 && (
          <div className="w-full sm:w-auto flex flex-col items-stretch sm:items-end gap-2">
            {canManage ? (
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:justify-end gap-2">
                {!hasYoutube && (
                  <Button
                    className="w-full sm:w-auto"
                    onClick={handleConnectYoutube}
                    disabled={
                      isConnectingYt ||
                      isConnectingLi ||
                      isConnectingFb ||
                      isConnectingIg
                    }
                  >
                    {isConnectingYt ? (
                      <RefreshCw
                        className="w-4 h-4 mr-2 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                    )}
                    Connect YouTube
                  </Button>
                )}
                {!hasLinkedin && (
                  <Button
                    className="w-full sm:w-auto"
                    onClick={handleConnectLinkedin}
                    disabled={
                      isConnectingYt ||
                      isConnectingLi ||
                      isConnectingFb ||
                      isConnectingIg
                    }
                  >
                    {isConnectingLi ? (
                      <RefreshCw
                        className="w-4 h-4 mr-2 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                    )}
                    Connect LinkedIn
                  </Button>
                )}
                {!hasFacebook && (
                  <Button
                    className="w-full sm:w-auto"
                    onClick={handleConnectFacebook}
                    disabled={
                      isConnectingYt ||
                      isConnectingLi ||
                      isConnectingFb ||
                      isConnectingIg
                    }
                  >
                    {isConnectingFb ? (
                      <RefreshCw
                        className="w-4 h-4 mr-2 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                    )}
                    Connect Facebook
                  </Button>
                )}
                {!hasInstagram && (
                  <Button
                    className="w-full sm:w-auto"
                    onClick={handleConnectInstagram}
                    disabled={
                      isConnectingYt ||
                      isConnectingLi ||
                      isConnectingFb ||
                      isConnectingIg
                    }
                  >
                    {isConnectingIg ? (
                      <RefreshCw
                        className="w-4 h-4 mr-2 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                    )}
                    Connect Instagram
                  </Button>
                )}
              </div>
            ) : (
              <p className="text-xs text-gray-500">
                Accounts are managed by your agency.
              </p>
            )}
            {connectError && (
              <p className="text-xs text-red-600">{connectError}</p>
            )}
          </div>
        )}
      </div>

      <Suspense fallback={null}>
        <AccountsConflictBanner workspaceId={workspaceId} />
      </Suspense>

      {isLoading ? (
        <div className="space-y-4" role="status" aria-label="Loading accounts">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="bg-white border rounded-lg shadow-sm p-5 animate-pulse flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
            >
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 bg-gray-200 rounded-full flex-shrink-0" />
                <div className="space-y-2">
                  <div className="h-5 w-32 bg-gray-200 rounded" />
                  <div className="h-4 w-20 bg-gray-200 rounded" />
                </div>
              </div>
              <div className="h-6 w-24 bg-gray-200 rounded-full" />
            </div>
          ))}
          <span className="sr-only">Loading accounts...</span>
        </div>
      ) : isError ? (
        <div className="bg-red-50 border border-red-200 rounded-lg p-6 flex flex-col items-center text-center">
          <AlertCircle
            className="w-10 h-10 text-red-500 mb-3"
            aria-hidden="true"
          />
          {error instanceof ApiError && error.status === 403 ? (
            <>
              <h3 className="text-lg font-medium text-red-800">
                Access Denied
              </h3>
              <p className="mt-2 text-sm text-red-700">
                You don&apos;t have permission to view connected accounts in
                this workspace.
              </p>
            </>
          ) : (
            <>
              <h3 className="text-lg font-medium text-red-800">
                Failed to load accounts
              </h3>
              <p className="mt-2 text-sm text-red-700 max-w-md">
                An error occurred while fetching connected accounts. Please try
                again.
              </p>
              <button
                onClick={() => refetch()}
                className="mt-4 inline-flex items-center px-4 py-2 border border-transparent text-sm font-medium rounded-md text-red-700 bg-red-100 hover:bg-red-200 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-red-500 transition-colors"
                aria-label="Retry loading accounts"
              >
                <RefreshCw className="w-4 h-4 mr-2" aria-hidden="true" />
                Retry
              </button>
            </>
          )}
        </div>
      ) : accounts.length === 0 ? (
        <div className="bg-white border border-dashed border-gray-300 rounded-lg p-12 flex flex-col items-center text-center">
          <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center mb-4">
            <LinkIcon className="w-8 h-8 text-gray-400" aria-hidden="true" />
          </div>
          <h3 className="text-lg font-medium text-gray-900">
            No connected accounts
          </h3>
          <p className="mt-2 text-sm text-gray-500 max-w-sm">
            You haven&apos;t connected any social media accounts to this
            workspace yet.
          </p>
          {canManage ? (
            <div className="mt-6 w-full sm:w-auto flex flex-col items-center gap-2">
              <div className="w-full sm:w-auto flex flex-col sm:flex-row sm:flex-wrap sm:justify-center gap-2">
                <Button
                  className="w-full sm:w-auto"
                  onClick={handleConnectYoutube}
                  disabled={
                    isConnectingYt ||
                    isConnectingLi ||
                    isConnectingFb ||
                    isConnectingIg
                  }
                >
                  {isConnectingYt ? (
                    <RefreshCw
                      className="w-4 h-4 mr-2 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                  )}
                  Connect YouTube
                </Button>
                <Button
                  className="w-full sm:w-auto"
                  onClick={handleConnectLinkedin}
                  disabled={
                    isConnectingYt ||
                    isConnectingLi ||
                    isConnectingFb ||
                    isConnectingIg
                  }
                >
                  {isConnectingLi ? (
                    <RefreshCw
                      className="w-4 h-4 mr-2 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                  )}
                  Connect LinkedIn
                </Button>
                <Button
                  className="w-full sm:w-auto"
                  onClick={handleConnectFacebook}
                  disabled={
                    isConnectingYt ||
                    isConnectingLi ||
                    isConnectingFb ||
                    isConnectingIg
                  }
                >
                  {isConnectingFb ? (
                    <RefreshCw
                      className="w-4 h-4 mr-2 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                  )}
                  Connect Facebook
                </Button>
                <Button
                  className="w-full sm:w-auto"
                  onClick={handleConnectInstagram}
                  disabled={
                    isConnectingYt ||
                    isConnectingLi ||
                    isConnectingFb ||
                    isConnectingIg
                  }
                >
                  {isConnectingIg ? (
                    <RefreshCw
                      className="w-4 h-4 mr-2 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                  )}
                  Connect Instagram
                </Button>
              </div>
              {connectError && (
                <p className="text-xs text-red-600">{connectError}</p>
              )}
            </div>
          ) : (
            <p className="mt-4 text-xs text-gray-500">
              Accounts are managed by your agency.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {canSeeClients && clients.length > 0 && (
            <div
              className="flex flex-wrap items-center gap-2 mb-4"
              aria-label="Filter accounts by client"
            >
              <button
                onClick={() => setSelectedFilterClient("ALL")}
                className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                  selectedFilterClient === "ALL"
                    ? "bg-blue-600 text-white"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                }`}
              >
                All Accounts ({accounts.length})
              </button>
              <button
                onClick={() => setSelectedFilterClient("UNASSIGNED")}
                className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                  selectedFilterClient === "UNASSIGNED"
                    ? "bg-blue-600 text-white"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                }`}
              >
                Unassigned ({accounts.filter((a) => !a.clientId).length})
              </button>
              {clients.map((c) => {
                const count = accounts.filter(
                  (a) => a.clientId === c.id,
                ).length;
                return (
                  <button
                    key={c.id}
                    onClick={() => setSelectedFilterClient(c.id)}
                    className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                      selectedFilterClient === c.id
                        ? "bg-blue-600 text-white"
                        : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                    }`}
                  >
                    {c.name} ({count})
                  </button>
                );
              })}
            </div>
          )}

          {filteredAccounts.length === 0 ? (
            <div className="bg-white border border-dashed rounded-lg p-8 text-center text-sm text-gray-500">
              No accounts match the selected client filter.
            </div>
          ) : (
            <div className="space-y-4" aria-label="List of connected accounts">
              {filteredAccounts.map((account) => (
                <AccountCard
                  key={account.id}
                  account={account}
                  clients={clients}
                  onAssignClient={(clientId) =>
                    assignClientMutation.mutate({
                      accountId: account.id,
                      clientId,
                    })
                  }
                  onDisconnect={canManage ? () => refetch() : undefined}
                  canManageAccounts={canManage}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
