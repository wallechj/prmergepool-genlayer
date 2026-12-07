# PRMergePool — GitHub PR Merge-Verified Bounty & Co-Author Split Hub on GenLayer

**PRMergePool** is a dual-contract GenLayer application (`GitHubMergeOracle` + `PRBountyPool`) with an interactive Next.js frontend that verifies real GitHub Pull Request merges under `gl.eq_principle.strict_eq`, enforces cryptographic anti-frontrun payout address binding (`GenLayer-Payout: 0x...`), splits native `GEN` payouts between primary contributor and co-author/reviewer, and settles via a pull-payment ledger.

## Two-Contract Architecture

1. **`contracts/github_merge_oracle.py` (`GitHubMergeOracle`)**:
   - Registers a PR merge check (`PRV-0001`, ...) bound to `(owner/repo, pr_number, expected_issue_number, expected_recipient, require_payout_tag)`.
   - Independent validators query `api.github.com/repos/{owner}/{repo}/pulls/{pr_number}` under `gl.eq_principle.strict_eq` (zero LLM nondeterminism).
   - Deterministically checks `merged == true`, non-empty `merge_commit_sha`, `base.repo.full_name` match, optional `#issue` reference, and optional `GenLayer-Payout: 0x...` tag inside the PR body to eliminate front-running.
   - Fail-safe `API_UNAVAILABLE` on non-200 HTTP responses or malformed HTTP-200 JSON payloads.
2. **`contracts/pr_bounty_pool.py` (`PRBountyPool`)**:
   - Reads finalized verifications synchronously via `gl.get_contract_at(self.oracle).view().get_verification_json(verification_id)`.
   - Sponsors lock native `GEN` bounties (`create_bounty`) with a trusted chain-time deadline (`deadline_epoch`) and optional co-author/reviewer split (`coauthor_bps` 0..5000).
   - `claim_bounty()` enforces caller == verified recipient, repo/issue/tag parity, deadline bound, and cross-bounty PR replay protection (`claimed_prs["repo#pr"]`).
   - `reclaim_expired_bounty()` strictly requires `gl.message_raw["datetime"] > deadline_epoch` so sponsors cannot rug-pull contributors before deadline while never permanently locking funds.
   - Pull-payment withdrawals via `@gl.evm.contract_interface class _Wallet` (`emit_transfer`) and `get_accounting_invariant()`.

## Live Deployment (GenLayer StudioNet · Chain ID 61999)

- **Live Web App (Vercel)**: https://prmergepool-genlayer.vercel.app/
- **GitHubMergeOracle**: `0xD7D04579E1654Bb0060eAc4Dad96a83394EaE1A0` ([Explorer](https://explorer-studio.genlayer.com/address/0xD7D04579E1654Bb0060eAc4Dad96a83394EaE1A0))
- **PRBountyPool**: `0x52eC5fddC9aB8e9e758Ce7e770CB5A20fa00f67a` ([Explorer](https://explorer-studio.genlayer.com/address/0x52eC5fddC9aB8e9e758Ce7e770CB5A20fa00f67a))

### Verified Live StudioNet Runs (14/14 `MAJORITY_AGREE`)
- **Live Merged PR Verification (`PRV-0001`)**: Verified real merged PR `genlayerlabs/genlayer-project-boilerplate#115` (`79f62c48...`) as `MERGED_VERIFIED` (`0x9f397575...`); strict payout-tag mode (`PRV-0002`) sealed `PAYOUT_TAG_MISSING` (`0x28a63767...`).
- **80/20 Co-Author Split Payout (`PRB-0001`, 1.0 GEN)**: Blocked pre-deadline sponsor rug-pull (`0x0d5ba176...`, `ERROR`) and non-recipient front-run claim (`0x26c405bf...`, `ERROR`); contributor claimed `PRB-0001` (`0x6826c5e4...`), withdrawing `0.8000 GEN` (`0xbdb6eeb2...`) and co-author withdrawing `0.2000 GEN` (`0x9ae964d8...`).
- **Interactive Open Bounty (`PRB-0002`, 0.5 GEN)**: Left `OPEN` on StudioNet for live frontend testing; replay/tag-mismatch claim reverted (`0x99aa07e8...`, `ERROR`).
- **Final Invariant**: `invariant_balanced: true` (`1.5 GEN` deposited = `1.0 GEN` withdrawn + `0.5 GEN` active bounty locked).

## Local Tests & Frontend

```bash
python3 tests/test_pr_merge_pool.py
npm install && npm run build
```

## License
MIT
