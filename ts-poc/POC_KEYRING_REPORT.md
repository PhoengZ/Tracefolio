# Tracefolio Phase 2–3 PoC Report: OS Keyring & GitHub OAuth Interop (R3)

- **วันที่ทดสอบ:** 2026-12-29
- **Worktree / Branch:** `.worktrees/poc-ts-parity` (`poc/ts-parity`)
- **สภาพแวดล้อมทดสอบ:** Windows (`WinVaultKeyring`), Node.js `v24.19.0`, Python `3.12.3`
- **ขอบเขตความปลอดภัย:** ใช้อีโซเลต `home_namespace` เฉพาะรอบทดสอบ (`tracefolio-github-oauth-<12hex>`) + Synthetic Fake Token เท่านั้น และลบออกจาก Windows Credential Manager ใน `try...finally` ทุกครั้ง (ไม่แตะ entry `tracefolio-github-oauth` จริงและไม่แตะ `~/.tracefolio/` จริง)

---

## 1. สรุปผลการทดสอบ (7/7 PASSED — 100%)

| Test ID | หัวข้อที่ทดสอบ | ผลลัพธ์ | หลักฐานจากการรันจริง |
| :---: | :--- | :---: | :--- |
| **K1** | **Python เขียน → TS อ่าน** (`WinVaultKeyring` compound target `access_token@<service>` + UTF-16LE) | **PASS** | `sha256_match=True`, `scopes=['public_repo', 'read:user', 'user:email']` ตรง 100% |
| **K2** | **TS เขียน → Python อ่าน** (`get_github_token()` & `get_stored_scopes()`) | **PASS** | `py_src="keyring"`, `token_match=True`, `scopes=['read:user', 'repo', 'user:email']` |
| **K3** | **Cross-Runtime Logout / Delete** (ทั้ง TS→Py และ Py→TS) | **PASS** | `ts_removed=True`, `py_empty=True`, `py_removed=True`, `ts_empty=True` ไม่เหลือ credential ค้าง |
| **K4** | **Env Precedence (`GITHUB_TOKEN`) & Graceful `keyring_unavailable` Fallback** | **PASS** | `env_source="env"`, เมื่อ keyring พัง `authStatus` คืน `authenticated=False` และ `saveToken` โยน `keyring_unavailable` อย่างปลอดภัย |
| **K5** | **Security & Zero-Leak Audit** | **PASS** | ไม่พบ raw token ใน `argv`, `stdout`, `stderr`, หรือ `workspace.json` — Windows ใช้ `[Console]::In.ReadToEnd()` รับ payload ผ่าน `stdin` เท่านั้น |
| **K6** | **End-to-End Mock Device Flow → Keyring + `workspace.json` Sync (TS → Py)** | **PASS** | Python `auth_status()` เห็น `authenticated=True`, `github_login="poc-octocat"`, `github_user_id=987654`, `author_email_count=3` ตรง 100% |
| **K7** | **macOS (`security -i`) / Linux (`secret-tool`) Stdin Contracts + Windows Latency Benchmark** | **PASS** | ผ่าน contract ครบ 6/6 ข้อ (secret ไม่อยู่ใน `argv`); Windows `keyring-get` เฉลี่ย **2,406.8 ms** (5 runs) |

---

## 2. ปัญหาจริงที่ค้นพบและแก้ระหว่างทำ PoC (Key Engineering Findings)

### 2.1 WinVaultKeyring Compound Target (`access_token@<service>`) + UTF-16LE
- Python `WinVaultKeyring` จะย้าย credential ตัวแรกไปเก็บใต้ `TargetName = "<username>@<service>"` ทันทีที่มีการเขียน key ที่ 2 (`token_scopes`) ใต้ `service` เดียวกัน และเข้ารหัส `CredentialBlob` เป็น **UTF-16LE**
- TS Adapter (`ts-poc/src/keyring.ts`) จำลองกลไก `_compound_name` + UTF-16LE ผ่าน Win32 `advapi32.dll` (`CredReadW`/`CredWriteW`/`CredDeleteW`) ทำให้ **Python ↔ TS ใช้งาน token เดิมร่วมกันได้ 100% โดยผู้ใช้ไม่ต้องล็อกอินใหม่**

### 2.2 PowerShell 5.1 `-Command -` EOF Buffering Gotcha (พบบั๊กจริงระหว่างรันครั้งแรก)
- ในการรันครั้งแรก `powershell.exe -Command -` ปิด process ด้วย exit code `0` พร้อม `stdout` ว่างโดยไม่รันบล็อก `if (...) { ... }` ที่ส่งผ่าน stdin
- **วิธีแก้ที่ผ่านทดสอบ 100%:** ใช้ `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))"` เพื่ออ่าน script + Base64 JSON payload ทั้งก้อนจาก `stdin` จนถึง EOF แบบ atomic โดยที่ **secret ยังไม่เคยโผล่ใน `argv` หรือไฟล์บนดิสก์**

### 2.3 Windows Latency Benchmark (`2,406.8 ms`) และแนวทาง Optimize สำหรับ Production
- ค่าเฉลี่ย **2,406.8 ms** ใน K7 เกิดจาก 2 สาเหตุ:
  1. `keyring-get` เรียก PowerShell **2 ครั้งติดกัน** (อ่าน `access_token` 1 ครั้ง + อ่าน `token_scopes` 1 ครั้ง)
  2. `Add-Type` คอมไพล์ C# ผ่าน `csc.exe` ใหม่ทุกครั้งที่เปิด PowerShell (~1.1 วินาที/ครั้ง)
- **ข้อแนะนำเชิงสถาปัตยกรรมสำหรับ Phase 2 Production:**
  1. **Batch Read ใน PowerShell call เดียว:** อ่านทั้ง `access_token` และ `token_scopes` ในรอบเดียว (ลดจาก ~2.4s เหลือ ~1.1s)
  2. **In-Memory Session Cache ใน MCP Server:** เนื่องจาก `tracefolio-mcp` รันเป็น long-lived `stdio` process อยู่แล้ว ให้อ่านจาก Windows Credential Manager **ครั้งเดียวตอนเรียก GitHub tool ครั้งแรกของ session** แล้ว cache ใน memory (clear cache ทันทีเมื่อเรียก `saveToken`, `deleteToken`, `logout`, หรือเจอ HTTP `401`) จะลด latency รอบถัดไปเหลือ **< 0.1 ms**

---

## 3. ขนาด Single-File Bundle หลังรวม Keyring + OAuth
- **ขนาด `ts-poc/dist/poc-cli.mjs`:** **67,383 bytes (~65.8 KB)** (เพิ่มจากเดิม 44.9 KB เพียง ~20.9 KB)
- **Native Addons (`.node`):** **0 ไฟล์** (คงความเป็น Pure-JS Single-File Bundle ของแนวทาง A ได้สมบูรณ์)
- **Build Time (`esbuild`):** **30 ms**, **Typecheck (`tsc --noEmit`):** **0 errors**

---

## 4. ข้อสรุป (Go / No-Go Verdict สำหรับ Phase 2–3 OS Keyring)

- **Verdict:** **GO (ผ่านพร้อมคำแนะนำ Batch Read + In-Memory Session Cache)**
- **สิ่งที่ควรยืนยันเพิ่มใน CI (Phase 2):** รัน `run_poc_keyring.py` บน **GitHub Actions Matrix (`macos-latest` และ `ubuntu-latest`)** เพื่อยืนยัน `/usr/bin/security -i` และ `secret-tool` กับ OS จริงนอกเหนือจาก contract test
