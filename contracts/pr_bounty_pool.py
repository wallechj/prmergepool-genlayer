# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from datetime import datetime, timezone
import hashlib
import json
import re
import typing


@gl.evm.contract_interface
class _Wallet:
    class View:
        pass

    class Write:
        pass


def canonical_json(data: typing.Any) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_chain_datetime_epoch(raw_dt: str) -> int:
    s = str(raw_dt or "").strip()
    if not s:
        raise ValueError("Missing trusted chain timestamp in gl.message_raw['datetime']")
    if s.endswith("Z") or s.endswith("z"):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return int(dt.timestamp())


def normalize_repo(repo: str) -> str:
    cleaned = repo.strip().strip("/")
    if not re.match(r"^[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+$", cleaned):
        raise ValueError(f"Invalid GitHub repo: {repo}")
    return cleaned.lower()


class PRBountyPool(gl.Contract):
    """
    Autonomous GitHub PR Merge-Verified Bounty & Co-Author Split Hub on GenLayer.

    - Sponsor funds a native GEN bounty for a target (owner/repo, issue_number, deadline_epoch)
      with optional reviewer/co-author split (coauthor_bps in 0..5000).
    - Contributors claim payout by supplying a sealed MERGED_VERIFIED record from GitHubMergeOracle
      matching repo, issue_number, require_payout_tag, and expected_recipient == caller.
    - Replay guard (claimed_prs) prevents claiming multiple bounties with the exact same merged PR.
    - Sponsor cannot rug-pull before deadline_epoch; strictly after deadline_epoch in trusted chain
      time (gl.message_raw['datetime'] > deadline_epoch), sponsor can safely reclaim an unclaimed
      bounty via reclaim_expired_bounty() so funds are never permanently locked.
    - Pull-payment withdrawals via _Wallet.emit_transfer with auditable wei conservation invariant.
    """

    owner: Address
    oracle: Address
    bounty_counter: u256
    total_deposited_wei: u256
    total_withdrawn_wei: u256
    total_locked_wei: u256
    total_withdrawable_wei: u256
    bounties: TreeMap[str, str]
    claimed_prs: TreeMap[str, str]
    bounty_ids: DynArray[str]
    withdrawable: TreeMap[Address, u256]

    def __init__(self, oracle_address: str):
        self.owner = gl.message.sender_address
        self.oracle = Address(oracle_address)
        self.bounty_counter = u256(0)
        self.total_deposited_wei = u256(0)
        self.total_withdrawn_wei = u256(0)
        self.total_locked_wei = u256(0)
        self.total_withdrawable_wei = u256(0)

    def _read_verification(self, verification_id: str) -> dict:
        raw = gl.get_contract_at(self.oracle).view().get_verification_json(verification_id)
        if not raw:
            raise ValueError(f"GitHubMergeOracle verification not found: {verification_id}")
        return json.loads(raw)

    def _chain_epoch(self) -> int:
        return parse_chain_datetime_epoch(gl.message_raw["datetime"])

    def _credit(self, recipient: Address, amount_wei: int) -> None:
        if amount_wei <= 0:
            return
        prev = int(self.withdrawable.get(recipient, u256(0)))
        self.withdrawable[recipient] = u256(prev + amount_wei)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) + amount_wei)

    @gl.public.write.payable
    def create_bounty(
        self,
        repo: str,
        issue_number: int,
        deadline_epoch: int,
        require_payout_tag: bool = True,
        coauthor_bps: int = 0,
        coauthor_address: str = "",
    ) -> str:
        clean_repo = normalize_repo(repo)
        if isinstance(issue_number, bool) or not isinstance(issue_number, int) or issue_number < 0:
            raise ValueError("issue_number must be >= 0")
        now_epoch = self._chain_epoch()
        if deadline_epoch <= now_epoch:
            raise ValueError("deadline_epoch must be strictly in the future relative to trusted chain time")
        if coauthor_bps < 0 or coauthor_bps > 5000:
            raise ValueError("coauthor_bps must be 0..5000")

        clean_coauthor = ""
        if coauthor_bps > 0:
            if not re.match(r"^0x[0-9a-fA-F]{40}$", coauthor_address.strip()):
                raise ValueError("Valid coauthor_address required when coauthor_bps > 0")
            clean_coauthor = coauthor_address.strip()

        reward_wei = int(gl.message.value)
        if reward_wei <= 0:
            raise ValueError("Sponsor must attach strictly positive GEN bounty reward")

        self.bounty_counter = u256(int(self.bounty_counter) + 1)
        bid = f"PRB-{int(self.bounty_counter):04d}"

        bounty = {
            "bounty_id": bid,
            "sponsor": str(gl.message.sender_address),
            "repo": clean_repo,
            "issue_number": issue_number,
            "deadline_epoch": int(deadline_epoch),
            "require_payout_tag": bool(require_payout_tag),
            "coauthor_bps": int(coauthor_bps),
            "coauthor_address": clean_coauthor,
            "reward_wei": reward_wei,
            "status": "OPEN",
            "winner": "",
            "winner_payout_wei": 0,
            "coauthor_payout_wei": 0,
            "verification_id": "",
            "pr_number": 0,
            "merge_commit_sha": "",
            "settlement_digest": "",
        }
        self.bounties[bid] = canonical_json(bounty)
        self.bounty_ids.append(bid)

        self.total_deposited_wei = u256(int(self.total_deposited_wei) + reward_wei)
        self.total_locked_wei = u256(int(self.total_locked_wei) + reward_wei)
        return bid

    @gl.public.write
    def claim_bounty(self, bounty_id: str, verification_id: str) -> str:
        """
        Claim an OPEN bounty with a sealed MERGED_VERIFIED record from GitHubMergeOracle.
        Enforces caller == expected_recipient, repo/issue/tag parity, deadline bound, and PR replay protection.
        """
        raw = self.bounties.get(bounty_id, "")
        if not raw:
            raise ValueError(f"Bounty not found: {bounty_id}")
        bounty = json.loads(raw)
        if bounty["status"] != "OPEN":
            raise ValueError(f"Bounty {bounty_id} is not OPEN ({bounty['status']})")

        caller = str(gl.message.sender_address)
        if caller.lower() == bounty["sponsor"].lower():
            raise ValueError("Sponsor cannot claim own bounty")

        now_epoch = self._chain_epoch()
        if now_epoch > int(bounty["deadline_epoch"]):
            raise ValueError(f"Bounty {bounty_id} expired at {bounty['deadline_epoch']} (chain_epoch={now_epoch})")

        ver = self._read_verification(verification_id)
        if ver.get("status") != "MERGED_VERIFIED":
            raise ValueError(f"Verification {verification_id} is not MERGED_VERIFIED ({ver.get('status')})")
        if ver.get("repo") != bounty["repo"]:
            raise ValueError("Repo mismatch between verification and bounty")
        if int(ver.get("expected_issue_number", -1)) != int(bounty["issue_number"]):
            raise ValueError("Issue number mismatch between verification and bounty")
        if bool(bounty["require_payout_tag"]) and not bool(ver.get("require_payout_tag", False)):
            raise ValueError("Bounty requires anti-frontrun GenLayer-Payout tag verification")
        if str(ver.get("expected_recipient", "")).lower() != caller.lower():
            raise ValueError("Caller does not match verified PR payout recipient")

        pr_key = f"{bounty['repo']}#{ver['pr_number']}"
        if self.claimed_prs.get(pr_key, ""):
            raise ValueError(f"PR {pr_key} has already been used to claim a bounty")

        reward = int(bounty["reward_wei"])
        co_bps = int(bounty["coauthor_bps"])
        co_addr = bounty["coauthor_address"]
        co_pay = (reward * co_bps) // 10_000 if (co_bps > 0 and co_addr) else 0
        win_pay = reward - co_pay

        bounty["status"] = "PAID_OUT"
        bounty["winner"] = caller
        bounty["winner_payout_wei"] = win_pay
        bounty["coauthor_payout_wei"] = co_pay
        bounty["verification_id"] = verification_id
        bounty["pr_number"] = int(ver["pr_number"])
        bounty["merge_commit_sha"] = ver.get("merge_commit_sha", "")
        bounty["oracle_digest"] = ver.get("evidence_digest", "")
        bounty["settlement_digest"] = sha256_hex(canonical_json(bounty))
        self.bounties[bounty_id] = canonical_json(bounty)
        self.claimed_prs[pr_key] = bounty_id

        self.total_locked_wei = u256(int(self.total_locked_wei) - reward)
        self._credit(Address(caller), win_pay)
        if co_pay > 0:
            self._credit(Address(co_addr), co_pay)
        return "PAID_OUT"

    @gl.public.write
    def reclaim_expired_bounty(self, bounty_id: str) -> str:
        """
        Strictly after deadline_epoch in trusted chain time, sponsor reclaims an unclaimed OPEN bounty.
        Prevents pre-deadline sponsor rug-pulling while ensuring funds are never permanently locked.
        """
        raw = self.bounties.get(bounty_id, "")
        if not raw:
            raise ValueError(f"Bounty not found: {bounty_id}")
        bounty = json.loads(raw)
        if bounty["status"] != "OPEN":
            raise ValueError(f"Bounty {bounty_id} is not OPEN ({bounty['status']})")

        caller = str(gl.message.sender_address)
        if caller.lower() != bounty["sponsor"].lower():
            raise ValueError("Only the sponsor can reclaim an expired bounty")

        now_epoch = self._chain_epoch()
        if now_epoch <= int(bounty["deadline_epoch"]):
            raise ValueError(
                f"Cannot reclaim before deadline_epoch ({bounty['deadline_epoch']}) passes (chain_epoch={now_epoch})"
            )

        reward = int(bounty["reward_wei"])
        bounty["status"] = "EXPIRED_REFUNDED"
        bounty["settlement_digest"] = sha256_hex(canonical_json(bounty))
        self.bounties[bounty_id] = canonical_json(bounty)

        self.total_locked_wei = u256(int(self.total_locked_wei) - reward)
        self._credit(Address(bounty["sponsor"]), reward)
        return "EXPIRED_REFUNDED"

    @gl.public.write
    def withdraw(self) -> int:
        caller = gl.message.sender_address
        amount_wei = int(self.withdrawable.get(caller, u256(0)))
        if amount_wei <= 0:
            raise ValueError("No withdrawable balance")
        self.withdrawable[caller] = u256(0)
        self.total_withdrawable_wei = u256(int(self.total_withdrawable_wei) - amount_wei)
        self.total_withdrawn_wei = u256(int(self.total_withdrawn_wei) + amount_wei)
        _Wallet(caller).emit_transfer(value=u256(amount_wei))
        return amount_wei

    @gl.public.view
    def get_bounty(self, bounty_id: str) -> typing.Any:
        raw = self.bounties.get(bounty_id, "")
        return json.loads(raw) if raw else {}

    @gl.public.view
    def list_bounties(self) -> typing.Any:
        out = []
        for bid in self.bounty_ids:
            raw = self.bounties.get(bid, "")
            if raw:
                out.append(json.loads(raw))
        return out

    @gl.public.view
    def get_withdrawable(self, account: str) -> int:
        return int(self.withdrawable.get(Address(account), u256(0)))

    @gl.public.view
    def get_accounting_invariant(self) -> typing.Any:
        deposited = int(self.total_deposited_wei)
        withdrawn = int(self.total_withdrawn_wei)
        locked = int(self.total_locked_wei)
        pending = int(self.total_withdrawable_wei)
        return {
            "oracle": str(self.oracle),
            "bounty_count": int(self.bounty_counter),
            "total_deposited_wei": deposited,
            "total_withdrawn_wei": withdrawn,
            "total_locked_wei": locked,
            "total_withdrawable_wei": pending,
            "invariant_balanced": (deposited - withdrawn) == (locked + pending),
        }
