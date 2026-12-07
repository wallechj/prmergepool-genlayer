"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Wallet,
  RefreshCw,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  ArrowUpRight,
} from "lucide-react";
import {
  connectInjectedWallet,
  createTempRole,
  formatError,
  formatGen,
  fundStudioAccount,
  getNativeBalanceWei,
  parseGenToWei,
  readContractView,
  RoleSigner,
  TxLifecycleState,
  writeWithSigner,
} from "@/lib/genlayer";

const ORACLE_ADDRESS = "0xD7D04579E1654Bb0060eAc4Dad96a83394EaE1A0" as const;
const POOL_ADDRESS = "0x52eC5fddC9aB8e9e758Ce7e770CB5A20fa00f67a" as const;
const EXPLORER = "https://explorer-studio.genlayer.com";

interface BountyRecord {
  bounty_id: string;
  sponsor: string;
  repo: string;
  issue_number: number;
  deadline_epoch: number;
  require_payout_tag: boolean;
  coauthor_bps: number;
  coauthor_address: string;
  reward_wei: string | number;
  status: string;
  winner: string;
  winner_payout_wei: string | number;
  coauthor_payout_wei: string | number;
  verification_id: string;
  pr_number: number;
  merge_commit_sha: string;
}

interface VerificationRecord {
  verification_id: string;
  repo: string;
  pr_number: number;
  expected_issue_number: number;
  expected_recipient: string;
  require_payout_tag: boolean;
  status: string;
  reason: string;
  author_login: string;
  merge_commit_sha: string;
  title: string;
}

interface AccountingInvariant {
  bounty_count: number;
  total_deposited_wei: string | number;
  total_withdrawn_wei: string | number;
  total_locked_wei: string | number;
  total_withdrawable_wei: string | number;
  invariant_balanced: boolean;
}

interface PrPreview {
  repo: string;
  number: number;
  title: string;
  merged: boolean;
  merge_commit_sha: string | null;
  author: string;
  html_url: string;
  declared_payout: string | null;
  error?: string;
}

type WorkbenchTab = "fund" | "verify";
type LedgerTab = "bounties" | "proofs";

function formatStatusLabel(status: string): string {
  switch (status) {
    case "PAID_OUT":
      return "Paid out";
    case "OPEN":
      return "Open";
    case "RECLAIMED":
      return "Reclaimed";
    case "MERGED_VERIFIED":
      return "Merged verified";
    case "PENDING":
      return "Pending check";
    default:
      return status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  }
}

function statusCellClasses(status: string): string {
  if (status === "PAID_OUT" || status === "MERGED_VERIFIED") {
    return "bg-[var(--accent-soft)] text-[var(--accent)]";
  }
  if (status === "OPEN") {
    return "bg-[var(--status-open-bg)] text-[var(--status-open-fg)]";
  }
  if (status === "PENDING") {
    return "bg-[var(--status-warn-bg)] text-[var(--status-warn-fg)]";
  }
  return "bg-[var(--status-err-bg)] text-[var(--status-err-fg)]";
}

export default function PRMergePoolPage() {
  const [roles, setRoles] = useState<RoleSigner[]>([]);
  const [activeRoleIdx, setActiveRoleIdx] = useState(0);
  const [balanceWei, setBalanceWei] = useState<bigint>(0n);
  const [withdrawableWei, setWithdrawableWei] = useState<string>("0");

  const [bounties, setBounties] = useState<BountyRecord[]>([]);
  const [verifications, setVerifications] = useState<VerificationRecord[]>([]);
  const [invariant, setInvariant] = useState<AccountingInvariant | null>(null);
  const [loading, setLoading] = useState(false);

  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("fund");
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>("bounties");

  // Live GitHub PR inspector state
  const [previewRepo, setPreviewRepo] = useState("genlayerlabs/genlayer-project-boilerplate");
  const [previewPr, setPreviewPr] = useState("115");
  const [prPreview, setPrPreview] = useState<PrPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Create Bounty form
  const [newRepo, setNewRepo] = useState("genlayerlabs/genlayer-project-boilerplate");
  const [newIssue, setNewIssue] = useState("0");
  const [newRewardGen, setNewRewardGen] = useState("0.25");
  const [newDays, setNewDays] = useState("7");
  const [newRequireTag, setNewRequireTag] = useState(true);
  const [newCoBps, setNewCoBps] = useState("2000");
  const [newCoAddr, setNewCoAddr] = useState("");

  // Verify PR & Claim forms
  const [verRepo, setVerRepo] = useState("genlayerlabs/genlayer-project-boilerplate");
  const [verPrNum, setVerPrNum] = useState("115");
  const [verIssueNum, setVerIssueNum] = useState("0");
  const [verRequireTag, setVerRequireTag] = useState(false);
  const [claimBountyId, setClaimBountyId] = useState("PRB-0002");
  const [claimVerId, setClaimVerId] = useState("PRV-0001");

  const [txState, setTxState] = useState<TxLifecycleState>({ stage: "idle", action: "", message: "" });

  useEffect(() => {
    const sponsorRole = createTempRole("sponsor", "Sponsor", "prmergepool");
    const devRole = createTempRole("dev", "Contributor", "prmergepool");
    const coRole = createTempRole("coauthor", "Reviewer", "prmergepool");
    setRoles([sponsorRole, devRole, coRole]);
    setNewCoAddr(coRole.address);
  }, []);

  const activeSigner = roles[activeRoleIdx] || null;

  const refreshChain = useCallback(async () => {
    setLoading(true);
    try {
      const [bList, vList, inv] = await Promise.all([
        readContractView<BountyRecord[]>("studionet", POOL_ADDRESS, "list_bounties"),
        readContractView<VerificationRecord[]>("studionet", ORACLE_ADDRESS, "list_verifications"),
        readContractView<AccountingInvariant>("studionet", POOL_ADDRESS, "get_accounting_invariant"),
      ]);
      setBounties(Array.isArray(bList) ? [...bList].reverse() : []);
      setVerifications(Array.isArray(vList) ? [...vList].reverse() : []);
      setInvariant(inv || null);

      if (activeSigner) {
        const [bal, wd] = await Promise.all([
          getNativeBalanceWei(activeSigner.address),
          readContractView<string | number>("studionet", POOL_ADDRESS, "get_withdrawable", [activeSigner.address]),
        ]);
        setBalanceWei(bal);
        setWithdrawableWei(String(wd ?? 0));
      }
    } catch (err) {
      console.error("Refresh failed:", err);
    } finally {
      setLoading(false);
    }
  }, [activeSigner]);

  const fetchPreview = useCallback(async () => {
    setPreviewLoading(true);
    try {
      const r = await fetch(
        `/api/pr-preview?repo=${encodeURIComponent(previewRepo)}&pr=${encodeURIComponent(previewPr)}`
      );
      const j = await r.json();
      setPrPreview(j);
    } catch {
      setPrPreview(null);
    } finally {
      setPreviewLoading(false);
    }
  }, [previewRepo, previewPr]);

  useEffect(() => {
    refreshChain();
  }, [refreshChain]);

  useEffect(() => {
    fetchPreview();
  }, [fetchPreview]);

  const handleConnectWallet = async () => {
    try {
      const walletRole = await connectInjectedWallet();
      setRoles((prev) => {
        const filtered = prev.filter((r) => r.mode !== "wallet");
        return [walletRole, ...filtered];
      });
      setActiveRoleIdx(0);
    } catch (err) {
      setTxState({ stage: "error", action: "Connect wallet", message: formatError(err) });
    }
  };

  const handleFaucet = async () => {
    if (!activeSigner) return;
    try {
      setTxState({ stage: "preparing", action: "Faucet", message: "Requesting 25 Test GEN on StudioNet..." });
      const bal = await fundStudioAccount(activeSigner.address, 25);
      setBalanceWei(bal);
      setTxState({ stage: "finalized", action: "Faucet", message: `Funded signer balance to ${formatGen(bal)}` });
    } catch (err) {
      setTxState({ stage: "error", action: "Faucet", message: formatError(err) });
    }
  };

  const runWrite = async (
    contractAddress: `0x${string}`,
    functionName: string,
    args: unknown[],
    actionLabel: string,
    valueWei = 0n
  ) => {
    if (!activeSigner) return;
    try {
      await writeWithSigner({
        network: "studionet",
        contractAddress,
        signer: activeSigner,
        functionName,
        args,
        valueWei,
        actionLabel,
        onProgress: setTxState,
      });
      await refreshChain();
    } catch (err) {
      setTxState({ stage: "error", action: actionLabel, message: formatError(err) });
    }
  };

  const splitPreview = useMemo(() => {
    const reward = Number.parseFloat(newRewardGen);
    const bps = Math.max(0, Math.min(5000, Number.parseInt(newCoBps || "0", 10) || 0));
    const safeReward = Number.isFinite(reward) && reward > 0 ? reward : 0;
    const reviewerPct = bps / 100;
    const contributorPct = 100 - reviewerPct;
    return {
      reviewerPct,
      contributorPct,
      contributorGen: (safeReward * contributorPct) / 100,
      reviewerGen: (safeReward * reviewerPct) / 100,
    };
  }, [newRewardGen, newCoBps]);

  const pendingVerification = verifications.find((v) => v.status === "PENDING");
  const hasWithdrawable = BigInt(withdrawableWei || "0") > 0n;

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Single-line sticky navigation bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <img src="/logo.svg" alt="PRMergePool logo" className="h-8 w-8 shrink-0" />
            <a
              href="#top"
              className="text-[20px] font-bold tracking-[-0.03em] text-[var(--text-primary)] whitespace-nowrap"
            >
              PRMergePool
            </a>
            <nav aria-label="Primary sections" className="hidden md:flex items-center gap-5 pl-4 text-[13px] font-medium text-[var(--text-muted)]">
              <a href="#inspector" className="ui-transition hover:text-[var(--text-primary)]">
                PR inspector
              </a>
              <a href="#workbench" className="ui-transition hover:text-[var(--text-primary)]">
                Workbench
              </a>
              <a href="#ledger" className="ui-transition hover:text-[var(--text-primary)]">
                On-chain ledger
              </a>
            </nav>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {/* Connected segmented control for signer roles */}
            <div
              role="tablist"
              aria-label="Active signer role"
              className="hidden sm:inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5"
            >
              {roles.map((r, i) => (
                <button
                  key={r.id}
                  role="tab"
                  aria-selected={i === activeRoleIdx}
                  onClick={() => setActiveRoleIdx(i)}
                  className={`ui-transition rounded-md px-2.5 py-1 text-[13px] font-medium cursor-pointer ${
                    i === activeRoleIdx
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>

            <button
              onClick={handleConnectWallet}
              className="ui-transition inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)] cursor-pointer"
            >
              <Wallet className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span className="hidden sm:inline">MetaMask</span>
            </button>

            <button
              onClick={handleFaucet}
              className="ui-transition rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[13px] font-medium text-white hover:bg-[var(--accent-hover)] cursor-pointer whitespace-nowrap"
            >
              +25 GEN
            </button>

            <button
              onClick={refreshChain}
              aria-label="Refresh on-chain state"
              className="ui-transition rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10 space-y-10">
        {/* Compact mobile signer selector */}
        <div className="sm:hidden">
          <label className="block text-[13px] font-medium text-[var(--text-muted)] mb-1.5">
            Active signer role
          </label>
          <select
            value={activeRoleIdx}
            onChange={(e) => setActiveRoleIdx(Number(e.target.value))}
            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[15px] text-[var(--text-primary)]"
          >
            {roles.map((r, i) => (
              <option key={r.id} value={i}>
                {r.label} ({r.address.slice(0, 8)}...)
              </option>
            ))}
          </select>
        </div>

        {/* Direct operational masthead */}
        <section className="space-y-6 border-b border-[var(--border-hairline)] pb-8">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-2xl space-y-2.5">
              <h1 className="text-[clamp(2rem,3.6vw,3rem)] font-bold leading-[1.04] tracking-[-0.035em] text-[var(--text-primary)]">
                Settle GitHub pull requests on merge
              </h1>
              <p className="text-[15px] text-[var(--text-muted)] max-w-[60ch]">
                Lock native GEN for open-source repositories, bind payout wallets against front-running, and release co-author splits automatically once validators verify the merge commit.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[13px] text-[var(--text-muted)]">
              <a
                href={`${EXPLORER}/address/${ORACLE_ADDRESS}`}
                target="_blank"
                rel="noreferrer"
                className="ui-transition inline-flex items-center gap-1 font-mono text-[var(--text-primary)] hover:text-[var(--accent)]"
              >
                Oracle {ORACLE_ADDRESS.slice(0, 8)}...{ORACLE_ADDRESS.slice(-4)}
                <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
              <a
                href={`${EXPLORER}/address/${POOL_ADDRESS}`}
                target="_blank"
                rel="noreferrer"
                className="ui-transition inline-flex items-center gap-1 font-mono text-[var(--text-primary)] hover:text-[var(--accent)]"
              >
                Pool {POOL_ADDRESS.slice(0, 8)}...{POOL_ADDRESS.slice(-4)}
                <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>

          {/* Live account & conservation strip separated cleanly by 1px rules */}
          <div className="grid grid-cols-1 divide-y divide-[var(--border-hairline)] border-y border-[var(--border-hairline)] bg-[var(--bg-surface)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            <div className="p-4">
              <div className="text-[13px] text-[var(--text-muted)]">Active signer</div>
              <div className="mt-1 font-mono text-[13px] text-[var(--text-primary)] truncate">
                {activeSigner ? activeSigner.address : "Initializing signer..."}
              </div>
              <div className="mt-1 text-[15px] font-semibold text-[var(--accent)]">
                {formatGen(balanceWei)}
              </div>
            </div>

            <div className="p-4 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[13px] text-[var(--text-muted)]">Pull-payment balance</div>
                <div className="mt-1 text-[15px] font-semibold text-[var(--text-primary)]">
                  {formatGen(withdrawableWei)}
                </div>
                <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">Ready to claim</div>
              </div>
              <button
                onClick={() => runWrite(POOL_ADDRESS, "withdraw", [], "Withdraw GEN")}
                disabled={!hasWithdrawable}
                className="ui-transition shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
              >
                Withdraw
              </button>
            </div>

            <div className="p-4">
              <div className="text-[13px] text-[var(--text-muted)]">Locked in open bounties</div>
              <div className="mt-1 text-[15px] font-semibold text-[var(--text-primary)]">
                {invariant ? formatGen(invariant.total_locked_wei) : "Loading..."}
              </div>
              <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">
                {invariant ? `${invariant.bounty_count} total bounties` : "StudioNet chain 61999"}
              </div>
            </div>

            <div className="p-4">
              <div className="text-[13px] text-[var(--text-muted)]">Wei conservation invariant</div>
              <div className="mt-1 text-[15px] font-semibold text-[var(--accent)]">
                {invariant?.invariant_balanced ? "Balanced (0 dust)" : "Verifying ledger..."}
              </div>
              <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">
                Deposited {invariant ? formatGen(invariant.total_deposited_wei) : "..."}
              </div>
            </div>
          </div>
        </section>

        {/* Live transaction feedback banner */}
        {txState.stage !== "idle" && (
          <div
            role="status"
            className={`flex flex-wrap items-center justify-between gap-3 border-l-4 px-4 py-3 text-[15px] ${
              txState.stage === "error"
                ? "border-[var(--status-err-fg)] bg-[var(--status-err-bg)] text-[var(--status-err-fg)]"
                : txState.stage === "finalized"
                ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[#045d40]"
                : "border-[var(--status-open-fg)] bg-[var(--status-open-bg)] text-[var(--status-open-fg)]"
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {txState.stage === "error" ? (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              )}
              <span className="break-words">
                <strong className="font-semibold mr-1.5">{txState.action}:</strong>
                {txState.message}
              </span>
            </div>
            {txState.hash && (
              <a
                href={`${EXPLORER}/tx/${txState.hash}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[13px] font-semibold underline underline-offset-2 shrink-0"
              >
                Inspect transaction <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
          </div>
        )}

        {/* Section 1: Live GitHub PR Merge Inspector + Custom Pipeline SVG */}
        <section id="inspector" className="space-y-5">
          <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
            <div className="space-y-1">
              <h2 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                Inspect live GitHub merge state
              </h2>
              <p className="text-[15px] text-[var(--text-muted)]">
                Preview the exact GitHub REST payload and anti-frontrun payout header before submitting an oracle check.
              </p>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                fetchPreview();
              }}
              className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0"
            >
              <input
                aria-label="Repository owner and name"
                value={previewRepo}
                onChange={(e) => setPreviewRepo(e.target.value)}
                className="w-full sm:w-64 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                placeholder="owner/repository"
              />
              <input
                aria-label="Pull request number"
                value={previewPr}
                onChange={(e) => setPreviewPr(e.target.value)}
                className="w-20 shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                placeholder="PR #"
              />
              <button
                type="submit"
                className="ui-transition shrink-0 whitespace-nowrap rounded-lg bg-[var(--text-primary)] px-4 py-2 text-[13px] font-medium text-white hover:bg-[#1e293b] cursor-pointer"
              >
                {previewLoading ? "Checking..." : "Inspect PR"}
              </button>
            </form>
          </div>

          {/* Bespoke SVG Verification Pipeline + Live Readout */}
          <div className="border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
            <div className="border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/60 px-5 py-4 overflow-x-auto">
              <svg
                viewBox="0 0 880 76"
                className="w-full min-w-[640px] h-[72px]"
                role="img"
                aria-label="Pull request settlement verification pipeline"
              >
                <line x1="90" y1="30" x2="790" y2="30" stroke="#c8d1de" strokeWidth="2" />
                <line
                  x1="90"
                  y1="30"
                  x2={prPreview?.merged ? "790" : prPreview && !prPreview.error ? "323" : "90"}
                  y2="30"
                  stroke="#057a55"
                  strokeWidth="2.5"
                />

                {[
                  { x: 90, title: "GitHub REST fetch", active: Boolean(prPreview && !prPreview.error) },
                  { x: 323, title: "Merge commit sealed", active: Boolean(prPreview?.merged) },
                  {
                    x: 556,
                    title: prPreview?.declared_payout ? "Payout tag bound" : "Optional tag",
                    active: Boolean(prPreview?.declared_payout || prPreview?.merged),
                  },
                  { x: 790, title: "Co-author GEN split", active: Boolean(prPreview?.merged) },
                ].map((node) => (
                  <g key={node.title} transform={`translate(${node.x}, 30)`}>
                    <circle
                      r="11"
                      fill={node.active ? "#057a55" : "#ffffff"}
                      stroke={node.active ? "#057a55" : "#9aa6b8"}
                      strokeWidth="2"
                    />
                    {node.active && (
                      <path
                        d="M-4 0.5 L-1 3.5 L4.5 -3"
                        fill="none"
                        stroke="#ffffff"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                    <text
                      y="32"
                      textAnchor="middle"
                      fill={node.active ? "#0d1520" : "#5c6a7d"}
                      fontSize="13"
                      fontWeight={node.active ? "600" : "500"}
                    >
                      {node.title}
                    </text>
                  </g>
                ))}
              </svg>
            </div>

            {prPreview && !prPreview.error ? (
              <div className="grid grid-cols-1 divide-y divide-[var(--border-hairline)] md:grid-cols-4 md:divide-y-0 md:divide-x">
                <div className="p-4 min-w-0">
                  <div className="text-[13px] text-[var(--text-muted)]">Pull request</div>
                  <a
                    href={prPreview.html_url}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1 block truncate text-[15px] font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
                  >
                    #{prPreview.number} {prPreview.title}
                  </a>
                  <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">Author @{prPreview.author}</div>
                </div>

                <div className="p-4">
                  <div className="text-[13px] text-[var(--text-muted)]">GitHub merge status</div>
                  <div
                    className={`mt-1 text-[15px] font-semibold ${
                      prPreview.merged ? "text-[var(--accent)]" : "text-[var(--status-warn-fg)]"
                    }`}
                  >
                    {prPreview.merged ? "Merged on GitHub" : "Not merged yet"}
                  </div>
                  <div className="mt-0.5 font-mono text-[13px] text-[var(--text-muted)] truncate">
                    {prPreview.merge_commit_sha ? prPreview.merge_commit_sha.slice(0, 14) : "No merge SHA"}
                  </div>
                </div>

                <div className="p-4 min-w-0">
                  <div className="text-[13px] text-[var(--text-muted)]">Declared payout header</div>
                  <div className="mt-1 font-mono text-[13px] text-[var(--text-primary)] truncate">
                    {prPreview.declared_payout || "None in PR body"}
                  </div>
                  <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">
                    {prPreview.declared_payout ? "Strict tag mode ready" : "Open claim mode ready"}
                  </div>
                </div>

                <div className="p-4 flex items-center md:justify-end">
                  <button
                    onClick={() => {
                      setVerRepo(prPreview.repo);
                      setVerPrNum(String(prPreview.number));
                      setVerRequireTag(Boolean(prPreview.declared_payout));
                      setWorkbenchTab("verify");
                    }}
                    className="ui-transition rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-3.5 py-2 text-[13px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white cursor-pointer"
                  >
                    Load into oracle check
                  </button>
                </div>
              </div>
            ) : (
              <div className="p-5 text-[15px] text-[var(--text-muted)]">
                {prPreview?.error || "Enter a public GitHub repository and pull request number to inspect its merge state."}
              </div>
            )}
          </div>
        </section>

        {/* Section 2: Segmented Operational Workbench */}
        <section id="workbench" className="space-y-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-1">
              <h2 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {workbenchTab === "fund" ? "Fund a repository bounty" : "Verify a merged pull request"}
              </h2>
              <p className="text-[15px] text-[var(--text-muted)]">
                {workbenchTab === "fund"
                  ? "Deposit native GEN into escrow with an optional reviewer split and expiry deadline."
                  : "Register a GitHub pull request check, run validator strict_eq consensus, and claim the split payout."}
              </p>
            </div>

            <div
              role="tablist"
              aria-label="Workbench mode"
              className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5 self-start sm:self-auto"
            >
              <button
                role="tab"
                aria-selected={workbenchTab === "fund"}
                onClick={() => setWorkbenchTab("fund")}
                className={`ui-transition rounded-md px-3.5 py-1.5 text-[13px] font-medium cursor-pointer ${
                  workbenchTab === "fund"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Fund bounty
              </button>
              <button
                role="tab"
                aria-selected={workbenchTab === "verify"}
                onClick={() => setWorkbenchTab("verify")}
                className={`ui-transition rounded-md px-3.5 py-1.5 text-[13px] font-medium cursor-pointer ${
                  workbenchTab === "verify"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Verify &amp; claim
              </button>
            </div>
          </div>

          {workbenchTab === "fund" ? (
            <div className="grid grid-cols-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] lg:grid-cols-12">
              <div className="p-6 lg:col-span-7 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <label className="space-y-1.5 sm:col-span-2">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                      Target repository (owner/name)
                    </span>
                    <input
                      value={newRepo}
                      onChange={(e) => setNewRepo(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1.5">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                      Issue number (0 accepts any PR)
                    </span>
                    <input
                      value={newIssue}
                      onChange={(e) => setNewIssue(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1.5">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                      Reward amount (GEN)
                    </span>
                    <input
                      value={newRewardGen}
                      onChange={(e) => setNewRewardGen(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1.5">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                      Expiry window (days)
                    </span>
                    <input
                      value={newDays}
                      onChange={(e) => setNewDays(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1.5">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                      Reviewer split (basis points, max 5000)
                    </span>
                    <input
                      value={newCoBps}
                      onChange={(e) => setNewCoBps(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>

                  <label className="space-y-1.5 sm:col-span-2">
                    <span className="block text-[13px] font-medium text-[var(--text-muted)]">
                      Reviewer payout wallet
                    </span>
                    <input
                      value={newCoAddr}
                      onChange={(e) => setNewCoAddr(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>
                </div>

                <label className="flex items-center gap-2.5 text-[15px] text-[var(--text-primary)] pt-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newRequireTag}
                    onChange={(e) => setNewRequireTag(e.target.checked)}
                    className="h-4 w-4 accent-[var(--accent)]"
                  />
                  <span>
                    Require <code className="font-mono text-[13px] text-[var(--accent)]">GenLayer-Payout: 0x...</code> in PR description
                  </span>
                </label>
              </div>

              {/* Right rail: Live split preview + single primary CTA */}
              <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-6 lg:col-span-5 lg:border-t-0 lg:border-l flex flex-col justify-between gap-6">
                <div className="space-y-4">
                  <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                    Settlement split preview
                  </h3>
                  <div className="h-3 w-full overflow-hidden rounded-full bg-[var(--border-hairline)] flex">
                    <div
                      className="bar-transition h-full bg-[var(--accent)]"
                      style={{ width: `${splitPreview.contributorPct}%` }}
                    />
                    <div
                      className="bar-transition h-full bg-[var(--text-primary)]"
                      style={{ width: `${splitPreview.reviewerPct}%` }}
                    />
                  </div>
                  <dl className="space-y-2.5 text-[15px]">
                    <div className="flex items-center justify-between">
                      <dt className="text-[var(--text-muted)]">PR author ({splitPreview.contributorPct.toFixed(0)}%)</dt>
                      <dd className="font-semibold text-[var(--text-primary)]">
                        {splitPreview.contributorGen.toFixed(4)} GEN
                      </dd>
                    </div>
                    <div className="flex items-center justify-between">
                      <dt className="text-[var(--text-muted)]">Co-author / reviewer ({splitPreview.reviewerPct.toFixed(0)}%)</dt>
                      <dd className="font-semibold text-[var(--text-primary)]">
                        {splitPreview.reviewerGen.toFixed(4)} GEN
                      </dd>
                    </div>
                    <div className="flex items-center justify-between border-t border-[var(--border-hairline)] pt-2.5">
                      <dt className="text-[var(--text-muted)]">Front-run protection</dt>
                      <dd className="font-medium text-[var(--text-primary)]">
                        {newRequireTag ? "PR header bound" : "Open claim"}
                      </dd>
                    </div>
                  </dl>
                  <p className="text-[13px] text-[var(--text-muted)]">
                    Funds stay locked in PRBountyPool until a matching merged PR passes validator consensus, or until the sponsor reclaims after expiry using trusted chain time.
                  </p>
                </div>

                <button
                  onClick={() => {
                    const deadline = Math.floor(Date.now() / 1000) + Math.max(1, Number(newDays || 7)) * 86400;
                    const coBps = Number(newCoBps || 0);
                    runWrite(
                      POOL_ADDRESS,
                      "create_bounty",
                      [newRepo, Number(newIssue || 0), deadline, newRequireTag, coBps, coBps > 0 ? newCoAddr : ""],
                      "Create PR bounty",
                      parseGenToWei(newRewardGen)
                    );
                  }}
                  className="ui-transition w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-[15px] font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
                >
                  Lock {newRewardGen} GEN into escrow
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] lg:grid-cols-12">
              {/* Oracle registration & verification */}
              <div className="p-6 lg:col-span-7 space-y-5">
                <div className="space-y-4">
                  <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                    Oracle proof parameters
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <label className="space-y-1.5 sm:col-span-3">
                      <span className="block text-[13px] font-medium text-[var(--text-muted)]">GitHub repository</span>
                      <input
                        value={verRepo}
                        onChange={(e) => setVerRepo(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-muted)]">Pull request #</span>
                      <input
                        value={verPrNum}
                        onChange={(e) => setVerPrNum(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-muted)]">Expected issue #</span>
                      <input
                        value={verIssueNum}
                        onChange={(e) => setVerIssueNum(e.target.value)}
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </label>
                    <label className="flex items-end pb-2.5 gap-2 text-[15px] text-[var(--text-primary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={verRequireTag}
                        onChange={(e) => setVerRequireTag(e.target.checked)}
                        className="h-4 w-4 accent-[var(--accent)]"
                      />
                      <span>Require tag</span>
                    </label>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-[var(--border-hairline)]">
                  <button
                    onClick={() =>
                      activeSigner &&
                      runWrite(
                        ORACLE_ADDRESS,
                        "register_pr_verification",
                        [verRepo, Number(verPrNum), Number(verIssueNum || 0), activeSigner.address, verRequireTag],
                        "Register PR verification"
                      )
                    }
                    className="ui-transition rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--text-primary)] hover:border-[var(--text-primary)] cursor-pointer"
                  >
                    1. Register oracle check
                  </button>
                  <button
                    onClick={() => {
                      const target = pendingVerification?.verification_id || claimVerId;
                      runWrite(ORACLE_ADDRESS, "verify_pr_merge", [target], `Verify ${target} on GitHub`);
                    }}
                    className="ui-transition rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-4 py-2 text-[13px] font-semibold text-[var(--accent)] hover:bg-[var(--accent)] hover:text-white cursor-pointer"
                  >
                    2. Run strict_eq check ({pendingVerification?.verification_id || claimVerId})
                  </button>
                </div>
              </div>

              {/* Claim verified bounty rail */}
              <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 p-6 lg:col-span-5 lg:border-t-0 lg:border-l flex flex-col justify-between gap-5">
                <div className="space-y-4">
                  <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                    Claim settled bounty
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-muted)]">Bounty ID</span>
                      <input
                        value={claimBountyId}
                        onChange={(e) => setClaimBountyId(e.target.value)}
                        placeholder="PRB-0002"
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="block text-[13px] font-medium text-[var(--text-muted)]">Verification ID</span>
                      <input
                        value={claimVerId}
                        onChange={(e) => setClaimVerId(e.target.value)}
                        placeholder="PRV-0001"
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-[15px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </label>
                  </div>
                  <p className="text-[13px] text-[var(--text-muted)]">
                    Each merged PR can only settle one bounty. Payouts credit both contributor and reviewer balances for pull-payment withdrawal.
                  </p>
                </div>

                <button
                  onClick={() =>
                    runWrite(POOL_ADDRESS, "claim_bounty", [claimBountyId, claimVerId], `Claim ${claimBountyId}`)
                  }
                  className="ui-transition w-full rounded-lg bg-[var(--accent)] px-4 py-2.5 text-[15px] font-semibold text-white hover:bg-[var(--accent-hover)] cursor-pointer"
                >
                  Claim {claimBountyId} split payout
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Section 3: Tabular On-Chain Ledgers (no nested card cages) */}
        <section id="ledger" className="space-y-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-1">
              <h2 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                On-chain bounty and oracle ledger
              </h2>
              <p className="text-[15px] text-[var(--text-muted)]">
                Live state read directly from GenLayer StudioNet contracts.
              </p>
            </div>

            <div
              role="tablist"
              aria-label="Ledger view"
              className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-0.5 self-start sm:self-auto"
            >
              <button
                role="tab"
                aria-selected={ledgerTab === "bounties"}
                onClick={() => setLedgerTab("bounties")}
                className={`ui-transition rounded-md px-3.5 py-1.5 text-[13px] font-medium cursor-pointer ${
                  ledgerTab === "bounties"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Bounties ({bounties.length})
              </button>
              <button
                role="tab"
                aria-selected={ledgerTab === "proofs"}
                onClick={() => setLedgerTab("proofs")}
                className={`ui-transition rounded-md px-3.5 py-1.5 text-[13px] font-medium cursor-pointer ${
                  ledgerTab === "proofs"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Oracle proofs ({verifications.length})
              </button>
            </div>
          </div>

          <div className="overflow-x-auto border border-[var(--border-hairline)] bg-[var(--bg-surface)]">
            {ledgerTab === "bounties" ? (
              <table className="w-full min-w-[740px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 text-[13px] font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-3">Bounty</th>
                    <th className="px-4 py-3">Repository</th>
                    <th className="px-4 py-3">Reward &amp; split</th>
                    <th className="px-4 py-3">Deadline (UTC)</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] text-[15px]">
                  {bounties.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-[var(--text-muted)]">
                        {loading ? "Loading StudioNet bounties..." : "No bounties recorded yet."}
                      </td>
                    </tr>
                  ) : (
                    bounties.map((b) => (
                      <tr key={b.bounty_id} className="ui-transition hover:bg-[var(--bg-canvas)]">
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                            {b.bounty_id}
                          </div>
                          <div className="text-[13px] text-[var(--text-muted)]">
                            {b.require_payout_tag ? "Strict tag" : "Open claim"}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-mono text-[13px] text-[var(--text-primary)]">{b.repo}</div>
                          {b.merge_commit_sha ? (
                            <div className="mt-0.5 font-mono text-[13px] text-[var(--accent)]">
                              PR #{b.pr_number} · {b.merge_commit_sha.slice(0, 10)}
                            </div>
                          ) : (
                            <div className="mt-0.5 text-[13px] text-[var(--text-muted)]">
                              {b.issue_number > 0 ? `Issue #${b.issue_number}` : "Any merged PR"}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-semibold text-[var(--text-primary)]">{formatGen(b.reward_wei)}</div>
                          <div className="text-[13px] text-[var(--text-muted)]">
                            {(10000 - b.coauthor_bps) / 100}% / {b.coauthor_bps / 100}% split
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top font-mono text-[13px] text-[var(--text-muted)]">
                          {new Date(b.deadline_epoch * 1000).toISOString().slice(0, 16).replace("T", " ")}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <span
                            className={`inline-block whitespace-nowrap rounded px-2 py-0.5 text-[13px] font-medium ${statusCellClasses(
                              b.status
                            )}`}
                          >
                            {formatStatusLabel(b.status)}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 align-top text-right">
                          {b.status === "OPEN" ? (
                            <div className="inline-flex items-center gap-3 text-[13px] font-medium">
                              <button
                                onClick={() => {
                                  setClaimBountyId(b.bounty_id);
                                  setWorkbenchTab("verify");
                                }}
                                className="ui-transition text-[var(--accent)] hover:underline cursor-pointer"
                              >
                                Claim
                              </button>
                              <button
                                onClick={() =>
                                  runWrite(
                                    POOL_ADDRESS,
                                    "reclaim_expired_bounty",
                                    [b.bounty_id],
                                    `Reclaim ${b.bounty_id}`
                                  )
                                }
                                className="ui-transition text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                              >
                                Reclaim
                              </button>
                            </div>
                          ) : (
                            <span className="text-[13px] text-[var(--text-muted)]">
                              {b.winner_payout_wei ? formatGen(b.winner_payout_wei) : "Settled"}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : (
              <table className="w-full min-w-[740px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 text-[13px] font-medium text-[var(--text-muted)]">
                    <th className="px-4 py-3">Proof ID</th>
                    <th className="px-4 py-3">Pull request</th>
                    <th className="px-4 py-3">Recipient &amp; commit</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-hairline)] text-[15px]">
                  {verifications.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-[var(--text-muted)]">
                        {loading ? "Loading oracle verifications..." : "No oracle checks submitted yet."}
                      </td>
                    </tr>
                  ) : (
                    verifications.map((v) => (
                      <tr key={v.verification_id} className="ui-transition hover:bg-[var(--bg-canvas)]">
                        <td className="px-4 py-3.5 align-top font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                          {v.verification_id}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-mono text-[13px] text-[var(--text-primary)]">
                            {v.repo}#{v.pr_number}
                          </div>
                          <div className="mt-0.5 text-[13px] text-[var(--text-muted)] max-w-xs truncate">
                            {v.title || v.reason || "Awaiting strict_eq verification"}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top font-mono text-[13px] text-[var(--text-muted)]">
                          <div>{v.expected_recipient.slice(0, 10)}...{v.expected_recipient.slice(-4)}</div>
                          {v.merge_commit_sha && (
                            <div className="text-[var(--accent)]">SHA {v.merge_commit_sha.slice(0, 12)}</div>
                          )}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <span
                            className={`inline-block rounded px-2 py-0.5 text-[13px] font-medium ${statusCellClasses(
                              v.status
                            )}`}
                          >
                            {formatStatusLabel(v.status)}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 align-top text-right text-[13px] font-medium">
                          {v.status === "PENDING" ? (
                            <button
                              onClick={() =>
                                runWrite(
                                  ORACLE_ADDRESS,
                                  "verify_pr_merge",
                                  [v.verification_id],
                                  `Verify ${v.verification_id}`
                                )
                              }
                              className="ui-transition text-[var(--accent)] hover:underline cursor-pointer"
                            >
                              Verify on GitHub
                            </button>
                          ) : (
                            <button
                              onClick={() => {
                                setClaimVerId(v.verification_id);
                                setWorkbenchTab("verify");
                              }}
                              className="ui-transition text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              Use proof
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </main>

      <footer className="border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] mt-12">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-5 text-[13px] text-[var(--text-muted)] sm:px-6">
          <span>PRMergePool on GenLayer StudioNet (Chain ID 61999)</span>
          <div className="flex items-center gap-5">
            <a
              href="https://github.com/wallechj/prmergepool-genlayer"
              target="_blank"
              rel="noreferrer"
              className="ui-transition hover:text-[var(--text-primary)]"
            >
              Source repository
            </a>
            <a
              href={`${EXPLORER}/address/${POOL_ADDRESS}`}
              target="_blank"
              rel="noreferrer"
              className="ui-transition hover:text-[var(--text-primary)]"
            >
              Pool explorer
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
