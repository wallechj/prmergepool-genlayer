# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }

from genlayer import *
from datetime import datetime, timezone
import hashlib
import json
import re
import typing

GITHUB_API_BASE = "https://api.github.com/repos"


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
        raise ValueError(f"Invalid GitHub repo (expected owner/name): {repo}")
    return cleaned.lower()


def normalize_eth_address(addr: str) -> str:
    cleaned = addr.strip()
    if not re.match(r"^0x[0-9a-fA-F]{40}$", cleaned):
        raise ValueError(f"Invalid EVM address: {addr}")
    return cleaned.lower()


def parse_github_pr_verdict(
    raw_json: str,
    expected_repo: str,
    expected_pr_number: int,
    expected_issue_number: int,
    expected_recipient: str,
    require_payout_tag: bool,
) -> dict:
    """
    Deterministically evaluate a GitHub Pull Request API JSON payload:
    - Fail-safe API_UNAVAILABLE on malformed JSON or unexpected payload shape.
    - Checks base repo match, merged == True, non-empty merge_commit_sha, optional #issue reference,
      and anti-frontrun payout address binding (GenLayer-Payout: 0x...) when require_payout_tag=True.
    """
    try:
        pr = json.loads(raw_json)
    except Exception:
        return {"status": "API_UNAVAILABLE", "reason": "github_malformed_json"}
    if not isinstance(pr, dict) or "number" not in pr:
        return {"status": "API_UNAVAILABLE", "reason": "github_unexpected_payload"}

    if int(pr.get("number", -1)) != expected_pr_number:
        return {"status": "PR_MISMATCH", "reason": "pr_number_mismatch"}

    base_obj = pr.get("base") if isinstance(pr.get("base"), dict) else {}
    base_repo = base_obj.get("repo") if isinstance(base_obj.get("repo"), dict) else {}
    full_name = str(base_repo.get("full_name", "")).strip().lower()
    if full_name != expected_repo:
        return {"status": "PR_MISMATCH", "reason": f"repo_mismatch:{full_name}"}

    merged = pr.get("merged") is True
    merge_sha = str(pr.get("merge_commit_sha") or "").strip().lower()
    merged_at = str(pr.get("merged_at") or "").strip()
    user_obj = pr.get("user") if isinstance(pr.get("user"), dict) else {}
    author_login = str(user_obj.get("login", "")).strip()
    title = str(pr.get("title") or "")[:200]
    body = str(pr.get("body") or "")[:4000]

    base_meta = {
        "author_login": author_login,
        "merge_commit_sha": merge_sha[:64],
        "merged_at": merged_at[:40],
        "title": title,
    }

    if not merged or not merge_sha:
        return {**base_meta, "status": "NOT_MERGED", "reason": "pr_not_merged"}

    combined = f"{title}\n{body}"
    if expected_issue_number > 0:
        if not re.search(rf"(?:^|\W)#{expected_issue_number}(?:\D|$)", combined):
            return {**base_meta, "status": "ISSUE_NOT_REFERENCED", "reason": f"missing_ref_#{expected_issue_number}"}

    if require_payout_tag:
        # Anti-frontrun cryptographic binding: PR body must explicitly declare GenLayer-Payout: <recipient>
        tag_match = re.search(r"genlayer-payout\s*:\s*(0x[0-9a-fA-F]{40})", body, flags=re.IGNORECASE)
        if not tag_match:
            return {**base_meta, "status": "PAYOUT_TAG_MISSING", "reason": "missing_genlayer_payout_tag"}
        declared = tag_match.group(1).lower()
        if declared != expected_recipient.lower():
            return {**base_meta, "status": "PAYOUT_MISMATCH", "reason": f"declared_{declared[:10]}_mismatch"}

    return {**base_meta, "status": "MERGED_VERIFIED", "reason": "pr_merged_and_verified"}


class GitHubMergeOracle(gl.Contract):
    """
    Deterministic GitHub Pull Request Merge & Anti-Frontrun Payout Binding Oracle on GenLayer.

    - Independent validators fetch api.github.com/repos/{owner}/{repo}/pulls/{pr_number} under
      gl.eq_principle.strict_eq (zero LLM nondeterminism).
    - Verifies merged == True, base repo full_name, merge_commit_sha, optional #issue reference,
      and optional GenLayer-Payout: 0x... anti-frontrun recipient binding inside the PR body.
    - Fail-safe API_UNAVAILABLE on HTTP errors / rate limits / malformed HTTP-200 payloads.
    """

    owner: Address
    verification_counter: u256
    verifications: TreeMap[str, str]
    verification_ids: DynArray[str]

    def __init__(self):
        self.owner = gl.message.sender_address
        self.verification_counter = u256(0)

    @gl.public.write
    def register_pr_verification(
        self,
        repo: str,
        pr_number: int,
        expected_issue_number: int,
        expected_recipient: str,
        require_payout_tag: bool = True,
    ) -> str:
        clean_repo = normalize_repo(repo)
        if isinstance(pr_number, bool) or not isinstance(pr_number, int) or pr_number < 1:
            raise ValueError("pr_number must be >= 1")
        if isinstance(expected_issue_number, bool) or not isinstance(expected_issue_number, int) or expected_issue_number < 0:
            raise ValueError("expected_issue_number must be >= 0")
        clean_recipient = normalize_eth_address(expected_recipient)
        now_epoch = parse_chain_datetime_epoch(gl.message_raw["datetime"])

        self.verification_counter = u256(int(self.verification_counter) + 1)
        vid = f"PRV-{int(self.verification_counter):04d}"

        rec = {
            "verification_id": vid,
            "creator": str(gl.message.sender_address),
            "repo": clean_repo,
            "pr_number": pr_number,
            "expected_issue_number": expected_issue_number,
            "expected_recipient": clean_recipient,
            "require_payout_tag": bool(require_payout_tag),
            "created_at_epoch": now_epoch,
            "verified_at_epoch": 0,
            "status": "PENDING",
            "reason": "",
            "author_login": "",
            "merge_commit_sha": "",
            "merged_at": "",
            "title": "",
            "evidence_digest": "",
        }
        self.verifications[vid] = canonical_json(rec)
        self.verification_ids.append(vid)
        return vid

    @gl.public.write
    def verify_pr_merge(self, verification_id: str) -> str:
        raw = self.verifications.get(verification_id, "")
        if not raw:
            raise ValueError(f"Verification not found: {verification_id}")
        rec = json.loads(raw)
        if rec["status"] != "PENDING":
            raise ValueError(f"Verification {verification_id} already sealed ({rec['status']})")

        repo = rec["repo"]
        pr_num = int(rec["pr_number"])
        issue_num = int(rec["expected_issue_number"])
        recipient = rec["expected_recipient"]
        req_tag = bool(rec["require_payout_tag"])
        pr_url = f"{GITHUB_API_BASE}/{repo}/pulls/{pr_num}"

        def fetch_pr() -> str:
            try:
                resp = gl.nondet.web.get(pr_url)
                st = getattr(resp, "status", getattr(resp, "status_code", 0))
                if st != 200:
                    return canonical_json({"status": "API_UNAVAILABLE", "reason": f"github_http_{st}"})
                body = resp.body.decode("utf-8", errors="replace") if isinstance(resp.body, (bytes, bytearray)) else str(resp.body)
                verdict = parse_github_pr_verdict(body, repo, pr_num, issue_num, recipient, req_tag)
                return canonical_json(verdict)
            except Exception as exc:
                return canonical_json({"status": "API_UNAVAILABLE", "reason": f"oracle_error:{type(exc).__name__}"})

        agreed = json.loads(gl.eq_principle.strict_eq(fetch_pr))
        now_epoch = parse_chain_datetime_epoch(gl.message_raw["datetime"])
        rec.update(agreed)
        rec["verified_by"] = str(gl.message.sender_address)
        rec["verified_at_epoch"] = now_epoch
        rec["evidence_digest"] = sha256_hex(canonical_json(rec))
        self.verifications[verification_id] = canonical_json(rec)
        return rec["status"]

    @gl.public.view
    def get_verification_json(self, verification_id: str) -> str:
        return self.verifications.get(verification_id, "")

    @gl.public.view
    def get_verification(self, verification_id: str) -> typing.Any:
        raw = self.verifications.get(verification_id, "")
        return json.loads(raw) if raw else {}

    @gl.public.view
    def list_verifications(self) -> typing.Any:
        out = []
        for vid in self.verification_ids:
            raw = self.verifications.get(vid, "")
            if raw:
                out.append(json.loads(raw))
        return out
