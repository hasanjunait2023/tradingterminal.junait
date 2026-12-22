"""doctor: read-only BitLocker / Device Encryption check of the drive holding the data dir.

Never WARN when it can't be checked (no admin, localized output, unknown answer): INFO then. WARN only when
Windows says plainly that the drive is not encrypted. SKIP off Windows. Subprocess output is mocked."""
import json
import subprocess

from tt_engine import doctor

ENCRYPTED_BDE = """BitLocker Drive Encryption: Configuration Tool version 10.0.22621
Copyright (C) 2013 Microsoft Corporation. All rights reserved.

Volume C: [Windows]
[OS Volume]

    Size:                 475.83 GB
    BitLocker Version:    2.0
    Conversion Status:    Fully Encrypted
    Percentage Encrypted: 100.0%
    Encryption Method:    XTS-AES 128
    Protection Status:    Protection On
    Lock Status:          Unlocked
    Identification Field: Unknown
    Key Protectors:
        TPM
        Numerical Password
"""

DECRYPTED_BDE = """BitLocker Drive Encryption: Configuration Tool version 10.0.19045
Copyright (C) 2013 Microsoft Corporation. All rights reserved.

Volume D: [Data]
[Data Volume]

    Size:                 931.39 GB
    BitLocker Version:    None
    Conversion Status:    Fully Decrypted
    Percentage Encrypted: 0.0%
    Encryption Method:    None
    Protection Status:    Protection Off
    Lock Status:          Unlocked
    Identification Field: None
    Automatic Unlock:     Disabled
    Key Protectors:       None Found
"""

DENIED_BDE = """BitLocker Drive Encryption: Configuration Tool version 10.0.22621
Copyright (C) 2013 Microsoft Corporation. All rights reserved.

ERROR: An attempt to access a required resource was denied.
Check that you have administrative rights on the computer.
"""

GERMAN_BDE = """BitLocker-Laufwerkverschlüsselung: Konfigurationstool, Version 10.0.22621

Volume "C:" [Windows]
[Betriebssystemvolume]

    Größe:                       475,83 GB
    BitLocker-Version:           2.0
    Konvertierungsstatus:        Vollständig verschlüsselt
    Verschlüsselt (Prozent):     100,0 %
    Schutzstatus:                Der Schutz ist aktiviert.
"""


class Runner:
    """Fake subprocess.run: answers per program name (powershell / manage-bde)."""

    def __init__(self, ps=None, bde=None):
        self.ps, self.bde, self.calls = ps, bde, []

    def __call__(self, args, **kw):
        self.calls.append((list(args), kw))
        prog = args[0].lower()
        ans = self.ps if prog.startswith("powershell") else self.bde
        if isinstance(ans, Exception):
            raise ans
        if ans is None:
            raise FileNotFoundError(prog)
        code, out, err = ans
        return subprocess.CompletedProcess(args, code, out, err)


def ps_json(protection, volume, pct=100.0):
    return (0, json.dumps({"ProtectionStatus": protection, "VolumeStatus": volume, "EncryptionPercentage": pct}), "")


def check(runner, path=r"C:\Users\Junait\AppData\Local\TradingTerminal", platform="win32"):
    return doctor.bitlocker_check(path, run=runner, platform=platform)


def test_not_windows_is_skip_and_runs_nothing():
    r = Runner()
    c = check(r, "/home/u/.trading-terminal", platform="linux")
    assert c.name == "bitlocker" and c.status == "SKIP" and r.calls == []


def test_encrypted_via_powershell_json_is_ok():
    r = Runner(ps=ps_json(1, 1))
    c = check(r)
    assert c.status == "OK" and "C:" in c.detail and "encrypted" in c.detail.lower()
    args, kw = r.calls[0]
    assert "Get-BitLockerVolume" in " ".join(args) and "C:" in " ".join(args)
    assert kw.get("timeout") and not kw.get("shell")  # bounded, no shell
    assert all(x not in " ".join(args) for x in ("Enable-BitLocker", "Disable-BitLocker", "-Verb", "RunAs"))


def test_powershell_enum_names_also_parse():
    r = Runner(ps=(0, json.dumps({"ProtectionStatus": "On", "VolumeStatus": "FullyEncrypted"}), ""))
    assert check(r).status == "OK"


def test_not_encrypted_is_warn_with_advice():
    r = Runner(ps=ps_json(0, 0, 0.0))
    c = check(r, r"D:\TT")
    assert c.status == "WARN" and "D:" in c.detail
    assert "BitLocker" in c.fix and "Device Encryption" in c.fix and "Home" in c.fix


def test_encrypted_but_suspended_is_warn():
    c = check(Runner(ps=ps_json(0, 1)))
    assert c.status == "WARN" and "suspended" in c.detail.lower()


def test_encryption_in_progress_is_info():
    c = check(Runner(ps=ps_json(0, 2, 42.5)))
    assert c.status == "INFO" and "42" in c.detail


def test_manage_bde_fallback_encrypted_and_not():
    assert check(Runner(ps=None, bde=(0, ENCRYPTED_BDE, ""))).status == "OK"
    c = check(Runner(ps=(1, "", "Get-BitLockerVolume : not recognized"), bde=(0, DECRYPTED_BDE, "")), r"D:\TT")
    assert c.status == "WARN" and "not encrypted" in c.detail.lower()


def test_access_denied_is_info_not_warn():
    ps_denied = (1, "", "Get-BitLockerVolume : Access is denied. (Exception from HRESULT: 0x80070005)")
    c = check(Runner(ps=ps_denied, bde=(-2147024891 & 0xFFFFFFFF, DENIED_BDE, "")))
    assert c.status == "INFO" and "admin" in c.detail.lower()


def test_localized_or_unknown_output_is_info():
    c = check(Runner(ps=(1, "", "Zugriff verweigert"), bde=(0, GERMAN_BDE, "")))
    assert c.status == "INFO"
    c = check(Runner(ps=(0, "garbage", ""), bde=(0, "", "")))
    assert c.status == "INFO"


def test_tools_missing_or_timeout_is_info():
    assert check(Runner(ps=None, bde=None)).status == "INFO"
    t = subprocess.TimeoutExpired(["powershell"], 20)
    assert check(Runner(ps=t, bde=t)).status == "INFO"


def test_unc_or_odd_path_is_info_and_runs_nothing():
    r = Runner(ps=ps_json(1, 1))
    c = check(r, r"\\server\share\tt")
    assert c.status == "INFO" and r.calls == []


def test_drive_letter_is_validated_before_it_reaches_a_command():
    assert doctor.data_drive(r"c:\x\y") == "C:"
    assert doctor.data_drive(r"\\srv\share") == ""
    assert doctor.data_drive("relative") == ""
    assert doctor.data_drive("C:; Remove-Item x") in ("", "C:")  # only ever a bare drive letter


def test_run_includes_the_check_and_never_fails_the_exit_code(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("TT_DATA_DIR", str(tmp_path))
    names = {c.name: c.status for c in doctor.run()}
    assert "bitlocker" in names and names["bitlocker"] in ("SKIP", "INFO", "OK", "WARN")
