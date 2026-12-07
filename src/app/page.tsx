"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  GitPullRequest,
  ShieldCheck,
  Wallet,
  RefreshCw,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  Coins,
  ArrowUpRight,
  Clock,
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

export default function PRMergePoolPage() {
  const [roles, setRoles] = useState<RoleSigner[]>([]);
  const [activeRoleIdx, setActiveRoleIdx] = useState(0);
  const [balanceWei, setBalanceWei] = useState<bigint>(0n);
  const [withdrawableWei, setWithdrawableWei] = useState<string>("0");

  const [bounties, setBounties] = useState<BountyRecord[]>([]);
  const [verifications, setVerifications] = useState<VerificationRecord[]>([]);
  const [invariant, setInvariant] = useState<AccountingInvariant | null>(null);
  const [loading, setLoading] = useState(false);

  // Live GitHub PR inspector state
  const [previewRepo, setPreviewRepo] = useState("genlayerlabs/genlayer-project-boilerplate");
  const [previewPr, setPreviewPr] = useState("115");
  const [prPreview, setPrPreview] = useState<PrPreview | null>(null);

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
    const sponsorRole = createTempRole("sponsor", "Sponsor (Temp)", "prmergepool");
    const devRole = createTempRole("dev", "Contributor (Temp)", "prmergepool");
    const coRole = createTempRole("coauthor", "Reviewer (Temp)", "prmergepool");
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
    try {
      const r = await fetch(`/api/pr-preview?repo=${encodeURIComponent(previewRepo)}&pr=${encodeURIComponent(previewPr)}`);
      const j = await r.json();
      setPrPreview(j);
    } catch {
      setPrPreview(null);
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
      setTxState({ stage: "error", action: "Connect Wallet", message: formatError(err) });
    }
  };

  const handleFaucet = async () => {
    if (!activeSigner) return;
    try {
      setTxState({ stage: "preparing", action: "Faucet", message: "Requesting 25 Test GEN on StudioNet..." });
      const bal = await fundStudioAccount(activeSigner.address, 25);
      setBalanceWei(bal);
      setTxState({ stage: "finalized", action: "Faucet", message: `Funded! Balance: ${formatGen(bal)}` });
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

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Header */}
      <header className="border-b border-slate-800/80 bg-slate-950/90 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <img src="/logo.svg" alt="PRMergePool" className="w-10 h-10 rounded-xl shadow-lg shadow-emerald-950/60" />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold tracking-tight text-white">PRMergePool</h1>
                <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  GenLayer StudioNet
                </span>
              </div>
              <p className="text-xs text-slate-400">
                GitHub PR Merge-Verified Bounty & Co-Author Split Hub · strict_eq Oracle Consensus
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {roles.map((r, i) => (
              <button
                key={r.id}
                onClick={() => setActiveRoleIdx(i)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition border ${
                  i === activeRoleIdx
                    ? "bg-emerald-500/20 border-emerald-400/60 text-emerald-200"
                    : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                {r.label}
              </button>
            ))}
            <button
              onClick={handleConnectWallet}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 flex items-center gap-1.5"
            >
              <Wallet className="w-3.5 h-3.5 text-emerald-400" /> MetaMask
            </button>
            <button
              onClick={handleFaucet}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white flex items-center gap-1"
            >
              <Sparkles className="w-3.5 h-3.5" /> +25 GEN
            </button>
            <button
              onClick={refreshChain}
              className="p-1.5 rounded-lg bg-slate-900 border border-slate-800 hover:border-slate-600 text-slate-300"
              title="Refresh on-chain state"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-8">
        {/* Status / TX Banner */}
        {txState.stage !== "idle" && (
          <div
            className={`p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-sm ${
              txState.stage === "error"
                ? "bg-rose-950/40 border-rose-500/40 text-rose-200"
                : txState.stage === "finalized"
                ? "bg-emerald-950/40 border-emerald-500/40 text-emerald-200"
                : "bg-sky-950/40 border-sky-500/40 text-sky-200"
            }`}
          >
            <div className="flex items-center gap-2.5">
              {txState.stage === "error" ? (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              )}
              <span>
                <strong className="mr-1.5">[{txState.action}]</strong>
                {txState.message}
              </span>
            </div>
            {txState.hash && (
              <a
                href={`${EXPLORER}/tx/${txState.hash}`}
                target="_blank"
                rel="noreferrer"
                className="text-xs underline flex items-center gap-1 hover:text-white"
              >
                View TX <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        )}

        {/* Active Account & Accounting Invariant Bar */}
        <section className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800">
            <div className="text-xs text-slate-400">Active Signer</div>
            <div className="mt-1 font-mono text-xs text-slate-200 truncate">
              {activeSigner ? activeSigner.address : "Loading..."}
            </div>
            <div className="mt-1.5 text-sm font-semibold text-emerald-300">{formatGen(balanceWei)}</div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between">
            <div>
              <div className="text-xs text-slate-400">Pull-Payment Withdrawable</div>
              <div className="mt-1 text-lg font-bold text-white">{formatGen(withdrawableWei)}</div>
            </div>
            <button
              onClick={() => runWrite(POOL_ADDRESS, "withdraw", [], "Withdraw GEN")}
              disabled={BigInt(withdrawableWei || "0") === 0n}
              className="px-3 py-2 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white"
            >
              Withdraw
            </button>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800">
            <div className="text-xs text-slate-400">Pool Ledger Conservation</div>
            <div className="mt-1 flex items-center gap-2">
              <span className="text-lg font-bold text-white">
                {invariant ? formatGen(invariant.total_locked_wei) : "—"}
              </span>
              <span className="text-xs text-slate-400">locked</span>
            </div>
            <div className="mt-1 text-xs text-emerald-400 flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5" />
              {invariant?.invariant_balanced ? "Wei Invariant Balanced" : "Checking..."} · {invariant?.bounty_count ?? 0} Bounties
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1.5">
            <div className="text-xs text-slate-400">Live StudioNet Contracts</div>
            <a
              href={`${EXPLORER}/address/${ORACLE_ADDRESS}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-between text-xs text-emerald-300 hover:underline font-mono"
            >
              <span>Oracle: {ORACLE_ADDRESS.slice(0, 10)}...</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </a>
            <a
              href={`${EXPLORER}/address/${POOL_ADDRESS}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-between text-xs text-sky-300 hover:underline font-mono"
            >
              <span>Pool: {POOL_ADDRESS.slice(0, 10)}...</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </a>
          </div>
        </section>

        {/* Live GitHub PR Telemetry Preview */}
        <section className="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <GitPullRequest className="w-5 h-5 text-emerald-400" />
              <h2 className="text-base font-semibold text-white">Live GitHub PR Merge Inspector</h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={previewRepo}
                onChange={(e) => setPreviewRepo(e.target.value)}
                className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-slate-200 w-72"
                placeholder="owner/repo"
              />
              <input
                value={previewPr}
                onChange={(e) => setPreviewPr(e.target.value)}
                className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-slate-200 w-20"
                placeholder="PR #"
              />
              <button
                onClick={fetchPreview}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-white"
              >
                Inspect PR
              </button>
            </div>
          </div>

          {prPreview && !prPreview.error && (
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs bg-slate-950/70 p-4 rounded-xl border border-slate-800">
              <div>
                <div className="text-slate-400">Pull Request</div>
                <a
                  href={prPreview.html_url}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1 font-semibold text-emerald-300 hover:underline block truncate"
                >
                  #{prPreview.number} · {prPreview.title}
                </a>
                <div className="text-slate-400 mt-0.5">by @{prPreview.author}</div>
              </div>
              <div>
                <div className="text-slate-400">Merge Consensus State</div>
                <div className={`mt-1 font-semibold ${prPreview.merged ? "text-emerald-400" : "text-amber-400"}`}>
                  {prPreview.merged ? "MERGED ON GITHUB" : "NOT MERGED"}
                </div>
                <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate">
                  SHA: {prPreview.merge_commit_sha?.slice(0, 14) || "—"}
                </div>
              </div>
              <div>
                <div className="text-slate-400">Anti-Frontrun Payout Tag</div>
                <div className="mt-1 font-mono text-slate-200 truncate">
                  {prPreview.declared_payout || "No GenLayer-Payout: 0x... tag"}
                </div>
              </div>
              <div className="flex items-center justify-end">
                <button
                  onClick={() => {
                    setVerRepo(prPreview.repo);
                    setVerPrNum(String(prPreview.number));
                    setVerRequireTag(Boolean(prPreview.declared_payout));
                  }}
                  className="px-3 py-2 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/30 font-medium"
                >
                  Load into Oracle Form
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Action Grid: 1) Create Bounty, 2) Verify PR & Claim */}
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Create Bounty */}
          <div className="p-6 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-4">
            <div className="flex items-center gap-2">
              <Coins className="w-5 h-5 text-emerald-400" />
              <h2 className="text-base font-semibold text-white">1. Fund a GitHub PR Bounty</h2>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <label className="space-y-1 sm:col-span-2">
                <span className="text-slate-400">Target Repository (owner/name)</span>
                <input
                  value={newRepo}
                  onChange={(e) => setNewRepo(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Issue # (0 = any merged PR)</span>
                <input
                  value={newIssue}
                  onChange={(e) => setNewIssue(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Reward (Native GEN)</span>
                <input
                  value={newRewardGen}
                  onChange={(e) => setNewRewardGen(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Deadline (Days from now)</span>
                <input
                  value={newDays}
                  onChange={(e) => setNewDays(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Co-Author / Reviewer Split (bps)</span>
                <input
                  value={newCoBps}
                  onChange={(e) => setNewCoBps(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-slate-400">Co-Author Payout Wallet (when bps &gt; 0)</span>
                <input
                  value={newCoAddr}
                  onChange={(e) => setNewCoAddr(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="sm:col-span-2 flex items-center gap-2 text-slate-300 pt-1">
                <input
                  type="checkbox"
                  checked={newRequireTag}
                  onChange={(e) => setNewRequireTag(e.target.checked)}
                  className="rounded border-slate-700"
                />
                Require anti-frontrun <code className="text-emerald-300">GenLayer-Payout: 0x...</code> tag in PR body
              </label>
            </div>
            <button
              onClick={() => {
                const deadline = Math.floor(Date.now() / 1000) + Math.max(1, Number(newDays || 7)) * 86400;
                const coBps = Number(newCoBps || 0);
                runWrite(
                  POOL_ADDRESS,
                  "create_bounty",
                  [newRepo, Number(newIssue || 0), deadline, newRequireTag, coBps, coBps > 0 ? newCoAddr : ""],
                  "Create PR Bounty",
                  parseGenToWei(newRewardGen)
                );
              }}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 font-semibold text-sm text-white transition"
            >
              Lock {newRewardGen} GEN into PRBountyPool
            </button>
          </div>

          {/* Verify PR & Claim */}
          <div className="p-6 rounded-2xl bg-slate-900/70 border border-slate-800 space-y-4">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-sky-400" />
              <h2 className="text-base font-semibold text-white">2. Verify Merged PR & Claim Split Payout</h2>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <label className="space-y-1 sm:col-span-3">
                <span className="text-slate-400">GitHub Repo</span>
                <input
                  value={verRepo}
                  onChange={(e) => setVerRepo(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">PR Number</span>
                <input
                  value={verPrNum}
                  onChange={(e) => setVerPrNum(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Issue # (0=any)</span>
                <input
                  value={verIssueNum}
                  onChange={(e) => setVerIssueNum(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
                />
              </label>
              <label className="flex items-end pb-2 gap-2 text-slate-300">
                <input
                  type="checkbox"
                  checked={verRequireTag}
                  onChange={(e) => setVerRequireTag(e.target.checked)}
                />
                Require Tag
              </label>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                onClick={() =>
                  activeSigner &&
                  runWrite(
                    ORACLE_ADDRESS,
                    "register_pr_verification",
                    [verRepo, Number(verPrNum), Number(verIssueNum || 0), activeSigner.address, verRequireTag],
                    "Register PR Verification"
                  )
                }
                className="py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 font-semibold text-xs text-white"
              >
                Step A: Register Oracle Check
              </button>
              <button
                onClick={() => {
                  const latestPending = verifications.find((v) => v.status === "PENDING");
                  const target = latestPending?.verification_id || claimVerId;
                  runWrite(ORACLE_ADDRESS, "verify_pr_merge", [target], `Verify ${target} on GitHub`);
                }}
                className="py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 font-semibold text-xs text-white"
              >
                Step B: Run strict_eq Verification
              </button>
            </div>

            <div className="pt-3 border-t border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
              <input
                value={claimBountyId}
                onChange={(e) => setClaimBountyId(e.target.value)}
                placeholder="PRB-0002"
                className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
              />
              <input
                value={claimVerId}
                onChange={(e) => setClaimVerId(e.target.value)}
                placeholder="PRV-0001"
                className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 font-mono text-slate-100"
              />
              <button
                onClick={() =>
                  runWrite(POOL_ADDRESS, "claim_bounty", [claimBountyId, claimVerId], `Claim ${claimBountyId}`)
                }
                className="py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 font-semibold text-white"
              >
                Step C: Claim Bounty
              </button>
            </div>
          </div>
        </section>

        {/* On-Chain Bounties & Verifications Tables */}
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
            <h3 className="text-sm font-semibold text-white">On-Chain Bounties ({bounties.length})</h3>
            <div className="space-y-3">
              {bounties.map((b) => (
                <div key={b.bounty_id} className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-xs space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-bold text-white">{b.bounty_id} · {b.repo}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        b.status === "PAID_OUT"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : b.status === "OPEN"
                          ? "bg-sky-500/20 text-sky-300"
                          : "bg-slate-700 text-slate-300"
                      }`}
                    >
                      {b.status}
                    </span>
                  </div>
                  <div className="text-slate-400 flex flex-wrap gap-3">
                    <span>Reward: <strong className="text-slate-200">{formatGen(b.reward_wei)}</strong></span>
                    <span>Split: <strong className="text-slate-200">{(10000 - b.coauthor_bps) / 100}% / {b.coauthor_bps / 100}%</strong></span>
                    <span>Tag Guard: <strong className="text-slate-200">{b.require_payout_tag ? "Strict" : "Open"}</strong></span>
                  </div>
                  {b.merge_commit_sha && (
                    <div className="font-mono text-[11px] text-emerald-400 truncate">
                      Merged PR #{b.pr_number} · SHA {b.merge_commit_sha.slice(0, 14)} · Split {formatGen(b.winner_payout_wei)} / {formatGen(b.coauthor_payout_wei)}
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-1 text-[11px] text-slate-500">
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3" /> Deadline UTC {new Date(b.deadline_epoch * 1000).toISOString().slice(0, 16)}
                    </span>
                    {b.status === "OPEN" && (
                      <button
                        onClick={() => runWrite(POOL_ADDRESS, "reclaim_expired_bounty", [b.bounty_id], `Reclaim ${b.bounty_id}`)}
                        className="text-amber-300 hover:underline"
                      >
                        Reclaim After Expiry
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
            <h3 className="text-sm font-semibold text-white">GitHubMergeOracle Proofs ({verifications.length})</h3>
            <div className="space-y-3">
              {verifications.map((v) => (
                <div key={v.verification_id} className="p-4 rounded-xl bg-slate-950/70 border border-slate-800 text-xs space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-bold text-white">
                      {v.verification_id} · {v.repo}#{v.pr_number}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        v.status === "MERGED_VERIFIED"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : v.status === "PENDING"
                          ? "bg-amber-500/20 text-amber-300"
                          : "bg-rose-500/20 text-rose-300"
                      }`}
                    >
                      {v.status}
                    </span>
                  </div>
                  <div className="text-slate-300 truncate">{v.title || v.reason || "Awaiting strict_eq verification"}</div>
                  <div className="text-[11px] font-mono text-slate-400 flex flex-wrap gap-3">
                    <span>Recipient: {v.expected_recipient.slice(0, 10)}...</span>
                    {v.merge_commit_sha && <span>SHA: {v.merge_commit_sha.slice(0, 12)}</span>}
                    {v.author_login && <span>@{v.author_login}</span>}
                  </div>
                  {v.status === "PENDING" && (
                    <button
                      onClick={() => runWrite(ORACLE_ADDRESS, "verify_pr_merge", [v.verification_id], `Verify ${v.verification_id}`)}
                      className="mt-1 px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium"
                    >
                      Verify Live on GitHub
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
