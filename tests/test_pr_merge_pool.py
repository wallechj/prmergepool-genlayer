from contextlib import contextmanager
import importlib.util
import json
import sys
import types
from pathlib import Path


@contextmanager
def raises(expected_exc):
    try:
        yield
    except expected_exc:
        return
    raise AssertionError(f"Expected {expected_exc.__name__} to be raised")


def load_pr_env(pr_resp=(200, "{}"), chain_datetime="2026-12-07T02:00:00Z"):
    genlayer_mod = types.ModuleType("genlayer")

    class _MockContract:
        pass

    class _MockTreeMap(dict):
        def __class_getitem__(cls, item):
            return cls

    class _MockDynArray(list):
        def __class_getitem__(cls, item):
            return cls

    class _MockAddress(str):
        pass

    class _MockU256(int):
        pass

    class _MockResponse:
        def __init__(self, status, body_str):
            self.status = status
            self.body = body_str.encode("utf-8")

    state = {
        "sender": "0x1111111111111111111111111111111111111111",
        "pr_resp": pr_resp,
        "contracts": {},
        "transfers": [],
        "datetime": chain_datetime,
    }

    class _ContractProxy:
        def __init__(self, addr):
            self.addr = str(addr)

        def view(self):
            return state["contracts"][self.addr]

        def emit_transfer(self, value, on="finalized"):
            state["transfers"].append((self.addr, int(value), on))

    class _PublicNs:
        def __init__(self):
            self.view = lambda fn: fn

        @property
        def write(self):
            def _dec(fn):
                return fn
            _dec.payable = lambda fn: fn
            return _dec

    gl_ns = types.SimpleNamespace()
    gl_ns.Contract = _MockContract
    gl_ns.public = _PublicNs()
    gl_ns.message = types.SimpleNamespace(sender_address=_MockAddress(state["sender"]), value=_MockU256(0))
    gl_ns.message_raw = {"datetime": state["datetime"]}
    gl_ns.nondet = types.SimpleNamespace(web=types.SimpleNamespace(get=lambda url: _MockResponse(*state["pr_resp"])))
    gl_ns.eq_principle = types.SimpleNamespace(strict_eq=lambda fn: fn())
    gl_ns.get_contract_at = lambda addr: _ContractProxy(addr)
    gl_ns.evm = types.SimpleNamespace(contract_interface=lambda cls: (lambda addr: _ContractProxy(addr)))

    genlayer_mod.gl = gl_ns
    genlayer_mod.TreeMap = _MockTreeMap
    genlayer_mod.DynArray = _MockDynArray
    genlayer_mod.Address = _MockAddress
    genlayer_mod.u256 = _MockU256
    sys.modules["genlayer"] = genlayer_mod

    root = Path(__file__).resolve().parents[1] / "contracts"
    so = importlib.util.spec_from_file_location("github_merge_oracle_mod", root / "github_merge_oracle.py")
    o_mod = importlib.util.module_from_spec(so)
    so.loader.exec_module(o_mod)

    sv = importlib.util.spec_from_file_location("pr_bounty_pool_mod", root / "pr_bounty_pool.py")
    v_mod = importlib.util.module_from_spec(sv)
    sv.loader.exec_module(v_mod)

    oracle = o_mod.GitHubMergeOracle()
    oracle.verifications = {}
    oracle.verification_ids = []
    o_addr = "0x00000000000000000000000000000000000000D1"
    state["contracts"][o_addr] = oracle

    pool = v_mod.PRBountyPool(o_addr)
    pool.bounties = {}
    pool.claimed_prs = {}
    pool.bounty_ids = []
    pool.withdrawable = {}

    def set_caller(addr, value_wei=0):
        gl_ns.message.sender_address = _MockAddress(addr)
        gl_ns.message.value = _MockU256(value_wei)

    def set_chain_time(dt_str):
        state["datetime"] = dt_str
        gl_ns.message_raw["datetime"] = dt_str

    return o_mod, v_mod, oracle, pool, state, set_caller, set_chain_time


SPONSOR = "0x1111111111111111111111111111111111111111"
DEV = "0x2222222222222222222222222222222222222222"
COAUTHOR = "0x3333333333333333333333333333333333333333"
ATTACKER = "0x4444444444444444444444444444444444444444"

MERGED_PR = json.dumps({
    "number": 42,
    "merged": True,
    "merge_commit_sha": "abc123def456",
    "merged_at": "2026-12-07T02:10:00Z",
    "title": "Fix consensus replay (#17)",
    "body": f"Fixes #17 cleanly.\nGenLayer-Payout: {DEV}",
    "user": {"login": "alice-dev"},
    "base": {"repo": {"full_name": "acme/genlayer-core"}},
})


def test_merged_pr_coauthor_split_and_anti_frontrun_and_replay_guard():
    _, _, oracle, pool, state, set_caller, _ = load_pr_env((200, MERGED_PR))
    t0 = 1796608800

    # Sponsor funds 1.0 GEN with 20% (2000 bps) reviewer/co-author split
    set_caller(SPONSOR, 10**18)
    b1 = pool.create_bounty("acme/genlayer-core", 17, t0 + 3600, True, 2000, COAUTHOR)
    b2 = pool.create_bounty("acme/genlayer-core", 17, t0 + 3600, True, 0, "")

    # Attacker tries to register verification with their own wallet -> PAYOUT_MISMATCH
    set_caller(ATTACKER)
    v_atk = oracle.register_pr_verification("acme/genlayer-core", 42, 17, ATTACKER, True)
    assert oracle.verify_pr_merge(v_atk) == "PAYOUT_MISMATCH"
    with raises(ValueError):
        pool.claim_bounty(b1, v_atk)

    # Legitimate dev verifies PR #42 -> MERGED_VERIFIED
    set_caller(DEV)
    v_ok = oracle.register_pr_verification("acme/genlayer-core", 42, 17, DEV, True)
    assert oracle.verify_pr_merge(v_ok) == "MERGED_VERIFIED"

    # Attacker cannot claim using Dev's verification
    set_caller(ATTACKER)
    with raises(ValueError):
        pool.claim_bounty(b1, v_ok)

    # Dev claims b1 -> 0.8 GEN to Dev, 0.2 GEN to Co-Author
    set_caller(DEV)
    assert pool.claim_bounty(b1, v_ok) == "PAID_OUT"
    assert pool.get_withdrawable(DEV) == 8 * 10**17
    assert pool.get_withdrawable(COAUTHOR) == 2 * 10**17

    # Replay guard: same PR #42 cannot claim second bounty b2
    with raises(ValueError):
        pool.claim_bounty(b2, v_ok)

    assert pool.withdraw() == 8 * 10**17
    with raises(ValueError):
        pool.withdraw()
    set_caller(COAUTHOR)
    assert pool.withdraw() == 2 * 10**17
    assert len(state["transfers"]) == 2
    assert pool.get_accounting_invariant()["invariant_balanced"] is True


def test_sponsor_reclaim_strictly_gated_by_deadline_and_malformed_payload_safe():
    _, _, oracle, pool, _, set_caller, set_time = load_pr_env((200, "<html>502</html>"))
    t0 = 1796608800

    set_caller(SPONSOR, 5 * 10**17)
    bid = pool.create_bounty("acme/genlayer-core", 17, t0 + 3600, True, 0, "")

    # Malformed HTTP-200 seals API_UNAVAILABLE cleanly
    set_caller(DEV)
    v_bad = oracle.register_pr_verification("acme/genlayer-core", 42, 17, DEV, True)
    assert oracle.verify_pr_merge(v_bad) == "API_UNAVAILABLE"

    # Sponsor cannot rug-pull before deadline_epoch
    set_caller(SPONSOR)
    set_time("2026-12-07T03:00:00Z")  # exact deadline -> still rejected
    with raises(ValueError):
        pool.reclaim_expired_bounty(bid)

    # 1 second past deadline_epoch -> EXPIRED_REFUNDED
    set_time("2026-12-07T03:00:01Z")
    assert pool.reclaim_expired_bounty(bid) == "EXPIRED_REFUNDED"
    assert pool.get_withdrawable(SPONSOR) == 5 * 10**17
    assert pool.withdraw() == 5 * 10**17
    assert pool.get_accounting_invariant()["invariant_balanced"] is True


if __name__ == "__main__":
    passed = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print(f"PASS {name}")
            passed += 1
    print(f"\nAll {passed} PRMergePool tests passed.")
