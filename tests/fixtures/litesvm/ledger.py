"""Banco BPF efêmero. O único transporte é stdin/stdout do processo de teste."""
import base64
import hashlib
import json
import sys
import traceback
from importlib.metadata import version

from artifacts import HERE, PROGRAMS, read_program
from solders.account import Account
from solders.clock import Clock
from solders.litesvm import LiteSVM
from solders.pubkey import Pubkey
from solders.transaction import Transaction
from solders.transaction_metadata import FailedTransactionMetadata

pk = Pubkey.from_string
if version("solders") != "0.29.0":
    raise RuntimeError("instale tests/fixtures/litesvm/requirements.txt")
bank = LiteSVM().with_mainnet_features().with_sigverify(True)
loader = pk("BPFLoaderUpgradeab1e11111111111111111111111")
for name, info in PROGRAMS.items():
    bank.add_program_with_loader(pk(info["address"]), read_program(name, info), loader)
for name, a in json.loads((HERE / "accounts.json").read_text(encoding="utf-8"))["accounts"].items():
    data = base64.b64decode(a["data"], validate=True)
    if hashlib.sha256(data).hexdigest() != a["sha256"]:
        raise ValueError(f"{name}: SHA-256 da conta não confere")
    if name == "clock":
        bank.set_clock(Clock.from_bytes(data))
    else:
        bank.set_account(pk(a["address"]), Account(a["lamports"], data, pk(a["owner"]), a["executable"], a["rentEpoch"]))


def encode(a):
    return None if a is None else dict(owner=str(a.owner), lamports=a.lamports,
                                       data=base64.b64encode(a.data).decode(), executable=a.executable)


def run(op, arg):
    if op == "fund":
        bank.set_account(pk(arg[0]), Account(arg[1], b"", Pubkey.default()))
    elif op == "genesis":
        for role, sol in [("creator", 5), ("trader", 120), ("keeper", 2), ("treasury", 1)]:
            if bank.get_account(pk(arg[role])) is not None:
                raise ValueError("conta de teste já existe")
            run("fund", [arg[role], sol * 10**9])
        clock = bank.get_clock()
        return dict(slot=clock.slot, epoch=clock.epoch, clock=clock.unix_timestamp, sigverify=bank.get_sigverify())
    elif op == "account":
        return encode(bank.get_account(pk(arg)))
    elif op == "owned":
        return [[str(k), encode(a)] for k, a in bank.get_program_accounts(pk(arg))]
    elif op == "epoch":
        return dict(epoch=bank.get_clock().epoch, absoluteSlot=bank.get_clock().slot, blockHeight=1)
    elif op == "rent":
        return bank.minimum_balance_for_rent_exemption(arg)
    elif op == "hash":
        bank.expire_blockhash()
        return str(bank.latest_blockhash())
    elif op in ("simulate", "process"):
        tx = Transaction.from_bytes(base64.b64decode(arg, validate=True))
        if op == "simulate":
            bank.with_sigverify(False)
            try:
                result = bank.simulate_transaction(tx)
            finally:
                bank.with_sigverify(True)
            return str(result.err()) if isinstance(result, FailedTransactionMetadata) else None
        if not bank.get_sigverify():
            raise RuntimeError("verificação de assinatura desativada")
        tx.verify()
        result = bank.send_transaction(tx)
        bad = isinstance(result, FailedTransactionMetadata)
        meta = result.meta() if bad else result
        return dict(ok=not bad, error=str(result.err()) if bad else None, logs=meta.logs(), fee=meta.fee())
    else:
        raise ValueError(op)


for line in sys.stdin:
    req = json.loads(line)
    try:
        reply = dict(result=run(req["op"], req.get("arg")))
    except Exception:
        reply = dict(error=traceback.format_exc())
    print(json.dumps({**reply, "id": req["id"]}), flush=True)
